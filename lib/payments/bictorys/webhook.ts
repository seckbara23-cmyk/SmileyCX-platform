import 'server-only'
import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { isValidBictorysTransactionId } from '@/lib/payments/bictorys/client'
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
 * transaction from the Bictorys API, and only that answer decides.
 *
 * An HMAC signature (X-Webhook-Signature / X-Webhook-Timestamp) appears only in
 * the integration guide, marked optional, with no documented key or way to
 * enable it. It is not implemented: inventing its key would be guessing, and
 * replay is already harmless (completion is idempotent and decided by the API).
 *
 * The payload's `amount` is not cross-checked here: whether it is gross or net
 * of fees is not established (see settlement-contract.ts). Currency and
 * reference, which are unambiguous, are.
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
  /** The Bictorys transaction id: our provider_token. */
  readonly transactionId: string
  /** Our order reference as echoed, when present. */
  readonly merchantReference: string | null
  /** Upper-cased currency, when present. */
  readonly currency: string | null
  /** What the notification claims. A hint for the exception record, never proof. */
  readonly hint: SettlementHint | null
}

/**
 * Read only what the route needs. `null` when the body is not a usable
 * notification (not a JSON object, or no transaction id).
 */
export function parseBictorysNotification(raw: string): BictorysNotification | null {
  let body: unknown
  try { body = JSON.parse(raw) } catch { return null }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null
  const b = body as Record<string, unknown>
  const id = typeof b.id === 'string' ? b.id.trim() : ''
  if (!isValidBictorysTransactionId(id)) return null
  const ref = typeof b.merchantReference === 'string' && b.merchantReference.trim() ? b.merchantReference.trim() : null
  const currency = typeof b.currency === 'string' && b.currency.trim() ? b.currency.trim().toUpperCase() : null
  const status = typeof b.status === 'string' ? b.status.trim().toLowerCase() : ''
  const hint: SettlementHint | null =
    status === 'succeeded' ? 'paid'
    : status === 'failed' || status === 'cancelled' ? 'cancelled'
    : null
  return { transactionId: id, merchantReference: ref, currency, hint }
}

/**
 * A keyed digest of exactly what was delivered, so a repeat is recognised and
 * counted rather than acted on. Keyed with the webhook secret: it cannot be
 * computed by anyone who does not hold it.
 */
export function bictorysNotificationFingerprint(raw: string, webhookSecret: string): string {
  return createHmac('sha256', webhookSecret).update(raw, 'utf8').digest('hex')
}
