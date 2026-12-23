import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveBictorysConfig } from '@/lib/payments/bictorys/config'
import { bictorysProcessingAvailability } from '@/lib/payments/providers'
import { paymentDatabaseAuthority } from '@/lib/payments/payment-database-guard'
import {
  BICTORYS_WEBHOOK_MAX_BYTES,
  BICTORYS_WEBHOOK_SECRET_HEADER,
  bictorysNotificationFingerprint,
  parseBictorysNotification,
  webhookSecretMatches,
} from '@/lib/payments/bictorys/webhook'
import { touchIpnReceipt } from '@/lib/payments/payment-completion'
import { reportPaymentException } from '@/lib/payments/payment-exceptions'
import { reconcileBictorysPayment } from '@/lib/payments/bictorys/reconcile'
import { PAYMENT_COLUMNS, type PaymentRow, type ReconcileResult } from '@/lib/payments/reconcile-core'
import { createLogger } from '@/lib/logger'

/**
 * Bictorys payment notification — CX-BICTORYS-02.
 *
 * A NOTIFICATION, NEVER A PROOF. The order of checks:
 *
 *   1. may this deployment process Bictorys payments?         else 503
 *   2. a body of at most 64 KB                                 else 400
 *   3. the X-Secret-Key header, BEFORE any database read       else 401
 *   4. a usable body, and a payment carrying our reference    else 400 / 404
 *   5. its references must agree and its currency be ours       else kept for a person, 200
 *   6. the transactions are RE-READ from the Bictorys API and the shared
 *      reconciliation procedure decides. The notification's claimed status is
 *      only a hint for the exception record.
 *
 * Bictorys appends `?status=…` to the configured URL. It is not authenticated apart from
 * the header and says no more than the body, so it is never read.
 *
 * Seen in the sandbox: a 503 is retried, three attempts in all within about seven
 * seconds, and a 404 never is. So a 503 covers a hiccup, not an outage. The sweep, the
 * admin « Vérifier » and the learner's own return to checkout settle the rest.
 */

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const log = createLogger('api/payments/bictorys/webhook')

function ack(detail: string) {
  return NextResponse.json({ received: true, detail }, { status: 200 })
}

function retry(detail: string) {
  return NextResponse.json({ error: 'retry', detail }, { status: 503, headers: { 'Retry-After': '300' } })
}

/** How a reconciliation result is answered to the provider. Same mapping as the PayTech IPN. */
function respond(result: ReconcileResult, claimedPaid: boolean) {
  switch (result.kind) {
    case 'completed':            return ack('completed')
    case 'already_completed':    return ack('already_completed')
    case 'failed':               return ack('failed')
    case 'cancelled':            return ack('cancelled')
    case 'expired':              return ack('expired')
    case 'already_terminal':     return ack('already_terminal')
    case 'pending':              // It says paid and the API does not show it yet: ask for the retry, not the hourly sweep.
                                 return claimedPaid ? retry('unsettled:pending') : ack('unsettled:pending')
    case 'unknown':              return retry(`unsettled:${result.reason}`)
    case 'refused':              return result.retryable ? retry(`refused:${result.reason}`) : ack(`refused:${result.reason}`)
    case 'conflict':             return ack(`conflict:${result.reason}`)
    case 'ineligible':           return ack(`ineligible:${result.reason}`)
    case 'exception_unrecorded': return retry('exception_unrecorded')
  }
}

export async function POST(req: Request) {
  // ── 1. may this deployment process Bictorys payments? ──
  const availability = bictorysProcessingAvailability()
  if (!availability.available) {
    log.warn({ blockedBy: availability.blockedBy }, 'Bictorys webhook received but processing is unavailable')
    return NextResponse.json({ error: 'unavailable' }, { status: 503 })
  }
  let webhookSecret: string
  try {
    webhookSecret = resolveBictorysConfig().webhookSecret
  } catch {
    log.error('Bictorys webhook could not resolve configuration')
    return NextResponse.json({ error: 'unavailable' }, { status: 503 })
  }

  // ── 2. a bounded body ──
  const declared = Number(req.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > BICTORYS_WEBHOOK_MAX_BYTES) {
    return NextResponse.json({ error: 'bad_request' }, { status: 400 })
  }
  const raw = await req.text()
  if (raw.length === 0 || raw.length > BICTORYS_WEBHOOK_MAX_BYTES) {
    return NextResponse.json({ error: 'bad_request' }, { status: 400 })
  }

  // ── 3. the documented secret, BEFORE any database read ──
  if (!webhookSecretMatches(req.headers.get(BICTORYS_WEBHOOK_SECRET_HEADER), webhookSecret)) {
    log.warn('Bictorys webhook failed the secret check')
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  const notification = parseBictorysNotification(raw)
  if (!notification) {
    log.warn('Bictorys webhook body was not a usable notification')
    return NextResponse.json({ error: 'bad_request' }, { status: 400 })
  }

  // After the secret check, so an unauthenticated request reads nothing.
  if (!(await paymentDatabaseAuthority()).allowed) {
    return NextResponse.json({ error: 'unavailable' }, { status: 503 })
  }

  // ── 4. correlate on OUR reference, UNIQUE and minted when the checkout was opened ──
  const { data, error: lookupError } = await createAdminClient()
    .from('payments')
    .select(PAYMENT_COLUMNS)
    .eq('reference', notification.reference)
    .maybeSingle()
  if (lookupError) {
    log.error('Bictorys webhook could not read the payment row')
    return NextResponse.json({ error: 'unavailable' }, { status: 503 })
  }
  const payment = data as PaymentRow | null
  if (!payment) {
    log.warn('Bictorys webhook referenced an order no payment carries')
    return NextResponse.json({ error: 'unknown_reference' }, { status: 404 })
  }

  if (payment.provider !== 'bictorys') {
    log.error({ paymentId: payment.id }, 'Bictorys webhook matched a payment from another provider')
    return ack('provider_mismatch')
  }
  if (!payment.provider_token) {
    // No link was ever handed out for this attempt, so nothing can have been paid on it.
    log.error({ paymentId: payment.id }, 'Bictorys webhook names an attempt that was never opened')
    return ack('ineligible:never_opened')
  }
  const providerToken = payment.provider_token

  // Every notification is recorded, settled or not.
  await touchIpnReceipt({ providerToken })

  const fingerprint = bictorysNotificationFingerprint(raw, webhookSecret)

  // ── 5. what it claims must be ours. A mismatch grants nothing and is kept for a person. ──
  const referenceOff = notification.referencesDisagree
  const currencyOff = notification.currency !== null && notification.currency !== payment.currency
  if (referenceOff || currencyOff) {
    const detail = referenceOff ? 'webhook_reference_mismatch' : 'webhook_currency_mismatch'
    log.error({ paymentId: payment.id, detail }, 'Bictorys webhook does not describe this payment')
    await touchIpnReceipt({ providerToken, failureReason: detail })
    const kept = await reportPaymentException({
      paymentId: payment.id,
      signal: referenceOff ? 'unverified_report' : 'currency_mismatch',
      source: 'ipn',
      detail,
      fingerprint,
    })
    if (!kept.recorded) return retry('exception_unrecorded')
    return ack(detail)
  }

  // ── 6. the provider decides, through the API — not the notification ──
  // A refund says nothing about money coming in, but it questions a completed payment: ask now.
  const result = await reconcileBictorysPayment(payment, {
    source: 'ipn', hint: notification.hint, fingerprint, recheck: notification.notAPayment,
  })
  log.info({ paymentId: payment.id, hint: notification.hint, result: result.kind }, 'Bictorys webhook reconciled')
  return respond(result, notification.hint === 'paid')
}

/** Everything that is not POST: a GET to this path can never fulfil anything. */
export async function GET() {
  return NextResponse.json({ error: 'method_not_allowed' }, { status: 405 })
}
export const HEAD = GET
export const PUT = GET
export const PATCH = GET
export const DELETE = GET
