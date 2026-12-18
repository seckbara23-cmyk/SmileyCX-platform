import { NextResponse } from 'next/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolvePaytechConfig } from '@/lib/payments/paytech-config'
import { paytechProcessingAvailability } from '@/lib/payments/providers'
import { paymentDatabaseAuthority } from '@/lib/payments/payment-database-guard'
import { verifyPaytechIpn, verifySharedSecretOnly, VERIFIED_STRENGTH } from '@/lib/payments/paytech-ipn'
import { ENTERPRISE_PAYMENT_REFERENCE_RE, isSchemaMissing } from '@/lib/enterprise'
import {
  ENTERPRISE_PAYMENT_COLUMNS,
  reconcileEnterprisePayment,
  type EnterprisePaymentRow,
  type EnterpriseReconcileResult,
} from '@/lib/enterprise/payments'
import { createLogger } from '@/lib/logger'

/**
 * PayTech IPN for ENTERPRISE orders — CX-RAPID-09 B2B.
 *
 * `POST /api/payments/paytech/enterprise-ipn`, the `ipn_url` of every
 * enterprise payment link. The learner IPN (`/api/payments/paytech/ipn`) is
 * untouched and never sees an enterprise payment: they live in different
 * tables, with different references (`XPENT-` here, `SCX-` there).
 *
 * The same order of checks as the learner route, for the same reasons:
 *   1. processing available here (not the sales switch: a paid link must never
 *      be stranded by closing sales);
 *   2. the shared-secret check BEFORE any database read;
 *   3. correlate on the stored, UNIQUE provider token;
 *   4. the HMAC, built from OUR stored amount and reference;
 *   5. the payload's own amount and currency must be ours, or nothing happens;
 *   6. reconcile: PayTech's status answer decides, and only for the exact
 *      amount. Duplicate notifications are idempotent (`already_completed`).
 *
 * 200 handled · 401 not authentic · 404 unknown token · 503 retry later.
 * Logs carry no token, no amount claimed by the payer, no personal data.
 */

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

const log = createLogger('api/payments/paytech/enterprise-ipn')
const MAX_BODY_BYTES = 64 * 1024

const ack = (detail: string) => NextResponse.json({ received: true, detail }, { status: 200 })
const retry = (detail: string) =>
  NextResponse.json({ error: 'retry', detail }, { status: 503, headers: { 'Retry-After': '300' } })

async function parseBody(req: Request): Promise<Record<string, unknown> | null> {
  const declared = Number(req.headers.get('content-length') ?? '0')
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return null
  const raw = await req.text()
  if (raw.length === 0 || raw.length > MAX_BODY_BYTES) return null
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) return parsed as Record<string, unknown>
  } catch { /* form-encoded */ }
  const form = Object.fromEntries(new URLSearchParams(raw))
  return Object.keys(form).length > 0 ? form : null
}

function claimedAmount(payload: Record<string, unknown>): number | null {
  for (const key of ['final_item_price', 'item_price_xof', 'item_price']) {
    const v = payload[key]
    const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v.trim()) : NaN
    if (Number.isFinite(n)) return n
  }
  return null
}

function respond(r: EnterpriseReconcileResult) {
  switch (r.kind) {
    case 'unknown': return retry(`unsettled:${r.reason}`)
    case 'refused': return ack(`refused:${r.reason}`)
    case 'ineligible': return ack(`ineligible:${r.reason}`)
    case 'already_terminal': return ack('already_terminal')
    default: return ack(r.kind)
  }
}

async function note(paymentId: string, reason: string | null) {
  await createAdminClient().rpc('enterprise_payment_note', { p_payment_id: paymentId, p_reason: reason, p_ipn: true })
}

export async function POST(req: Request) {
  if (!paytechProcessingAvailability().available) return NextResponse.json({ error: 'unavailable' }, { status: 503 })
  let config
  try { config = resolvePaytechConfig() } catch { return NextResponse.json({ error: 'unavailable' }, { status: 503 }) }

  const payload = await parseBody(req)
  if (payload === null) return NextResponse.json({ error: 'bad_request' }, { status: 400 })
  if (!verifySharedSecretOnly(payload, config)) {
    log.warn('enterprise IPN failed the shared-secret check')
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }
  if (!(await paymentDatabaseAuthority()).allowed) return NextResponse.json({ error: 'unavailable' }, { status: 503 })

  const token = typeof payload.token === 'string' ? payload.token.trim() : ''
  if (!token) return NextResponse.json({ error: 'bad_request' }, { status: 400 })

  const { data, error } = await createAdminClient()
    .from('enterprise_order_payments').select(ENTERPRISE_PAYMENT_COLUMNS).eq('provider_token', token).maybeSingle()
  if (error) {
    // No 071 here means no enterprise link was ever handed out: nothing to find.
    if (isSchemaMissing(error)) return NextResponse.json({ error: 'unknown_transaction' }, { status: 404 })
    log.error('enterprise IPN could not read the payment row')
    return NextResponse.json({ error: 'unavailable' }, { status: 503 })
  }
  const payment = data as EnterprisePaymentRow | null
  if (!payment || !ENTERPRISE_PAYMENT_REFERENCE_RE.test(payment.reference)) {
    return NextResponse.json({ error: 'unknown_transaction' }, { status: 404 })
  }

  const verification = verifyPaytechIpn({
    payload, config, expected: { amount: Number(payment.amount), refCommand: payment.reference },
  })
  if (!verification.authenticated || verification.strength !== VERIFIED_STRENGTH || verification.refCommand !== payment.reference) {
    log.error({ paymentId: payment.id, reason: verification.reason }, 'enterprise IPN is not authentic for this payment')
    await note(payment.id, `ipn_${verification.reason ?? 'reference_mismatch'}`)
    return ack('unverified')
  }

  const claimed = claimedAmount(payload)
  if (claimed !== null && claimed !== Number(payment.amount)) {
    log.error({ paymentId: payment.id }, 'enterprise IPN claimed an amount that is not the order amount')
    await note(payment.id, 'ipn_amount_mismatch')
    return ack('amount_mismatch')
  }
  const currency = typeof payload.currency === 'string' ? payload.currency.trim().toUpperCase() : null
  if (currency !== null && currency !== payment.currency) {
    await note(payment.id, 'ipn_currency_mismatch')
    return ack('currency_mismatch')
  }

  // Records the receipt time only; the reason stays what the last check found.
  await note(payment.id, null)
  const result = await reconcileEnterprisePayment(payment, { source: 'ipn' })
  log.info({ paymentId: payment.id, hint: verification.event, result: result.kind }, 'enterprise IPN reconciled')
  return respond(result)
}

export async function GET() {
  return NextResponse.json({ error: 'method_not_allowed' }, { status: 405 })
}
export const HEAD = GET
export const PUT = GET
export const PATCH = GET
export const DELETE = GET
