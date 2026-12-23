import 'server-only'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { isValidBictorysId } from '@/lib/payments/bictorys/client'
import type { SettlementHint } from '@/lib/payments/reconcile-core'

/**
 * Bictorys webhook authentication and parsing — CX-BICTORYS-02.
 *
 * Documented authentication (docs.bictorys.com: setup-webhook,
 * how-to-validate-webhooks): every notification carries the header
 * `X-Secret-Key` with the secret configured on the dashboard webhook. That is
 * a static shared secret, not a signature: it proves the sender knows the
 * secret, not that the body is genuine or fresh. So it is NECESSARY, NOT
 * SUFFICIENT. A notification never settles anything: the route re-reads the
 * order's transactions from the Bictorys API, and only that answer decides.
 *
 * An HMAC signature (X-Webhook-Signature / X-Webhook-Timestamp) appears only in
 * the integration guide, marked optional. It must be enabled per webhook, by an id
 * whose lookup is not documented, so it could not be tried and is not implemented.
 * Once enabled it REPLACES X-Secret-Key, and every notification would be refused here:
 * leave it off. Replay is already harmless (completion is idempotent and decided by the API).
 *
 * The payment is found by OUR reference: the notification's `id` is a transaction id,
 * which did not exist when the checkout was opened. The `amount` is not read here; the
 * API's is the one compared with the price.
 */

export const BICTORYS_WEBHOOK_SECRET_HEADER = 'x-secret-key'
export const BICTORYS_WEBHOOK_MAX_BYTES = 64 * 1024

const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest()

/** Constant-time comparison of the X-Secret-Key header with the configured secret. */
export function webhookSecretMatches(presented: string | null, expected: string): boolean {
  if (typeof presented !== 'string' || presented.length === 0 || presented.length > 512) return false
  if (typeof expected !== 'string' || expected.length === 0) return false
  // Hash both sides first: timingSafeEqual needs equal lengths, and the length
  // of the secret must not leak through an early return.
  return timingSafeEqual(sha256(presented), sha256(expected))
}

export interface BictorysNotification {
  readonly transactionId: string
  /** Our order reference, which finds the payment. */
  readonly reference: string
  /** `merchantReference` and `paymentReference` both came back, and disagree. */
  readonly referencesDisagree: boolean
  /** Upper-cased currency, when present. */
  readonly currency: string | null
  /** What the notification claims. A hint for the exception record, never proof. */
  readonly hint: SettlementHint | null
  /** It names a type, and not a payment: a refund, for one. It never claims that money came in. */
  readonly notAPayment: boolean
}

/**
 * Read only what the route needs. `null` when the body is not a usable
 * notification (not a JSON object, no transaction id, or no order reference).
 */
export function parseBictorysNotification(raw: string): BictorysNotification | null {
  let body: unknown
  try { body = JSON.parse(raw) } catch { return null }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null
  const b = body as Record<string, unknown>
  const id = typeof b.id === 'string' ? b.id.trim() : ''
  if (!isValidBictorysId(id)) return null
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null)
  const merchantReference = text(b.merchantReference)
  const paymentReference = text(b.paymentReference)
  const reference = merchantReference ?? paymentReference
  if (reference === null || reference.length > 64) return null
  const currency = typeof b.currency === 'string' && b.currency.trim() ? b.currency.trim().toUpperCase() : null
  const status = typeof b.status === 'string' ? b.status.trim().toLowerCase() : ''
  const type = text(b.type)
  const notAPayment = type !== null && type !== 'payment'
  const hint: SettlementHint | null =
    notAPayment ? null
    : status === 'succeeded' ? 'paid'
    : status === 'failed' || status === 'cancelled' ? 'cancelled'
    : null
  return { transactionId: id, reference, currency, hint, notAPayment,
    referencesDisagree: merchantReference !== null && paymentReference !== null && merchantReference !== paymentReference }
}

/**
 * A keyed digest of exactly what was delivered, so a repeat is recognised and
 * counted rather than acted on. Keyed with the webhook secret: it cannot be
 * computed by anyone who does not hold it.
 */
export function bictorysNotificationFingerprint(raw: string, webhookSecret: string): string {
  return createHmac('sha256', webhookSecret).update(raw, 'utf8').digest('hex')
}
