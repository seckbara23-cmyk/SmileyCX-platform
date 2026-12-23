import 'server-only'
import { resolveBictorysConfig, type BictorysConfig } from '@/lib/payments/bictorys/config'
import {
  BICTORYS_SETTLEMENT_CONTRACT,
  bictorysContractProblems,
  type BictorysSettlementContract,
} from '@/lib/payments/bictorys/settlement-contract'
import type { EnvLike, ProviderMode } from '@/lib/payments/paytech-config'

/**
 * Bictorys transport — CX-BICTORYS-02, corrected against the sandbox (CX-BICTORYS-03).
 *
 * Two calls, both documented on docs.bictorys.com, and nothing else:
 *   POST /pay/v1/charges                            (createcharge; no payment_type → hosted checkout)
 *   GET  /pay/v1/transactions?payment_reference=…   (gettransactions)
 * Header `X-API-Key`. The public key opens charges and is refused (403) on
 * transactions; the secret key reads them. No key ever reaches a log or an error.
 *
 * What the sandbox showed, and the documentation does not say:
 *   * a hosted charge answers 202 with a `chargeId` and a `link`, and NO transaction
 *     id: the transaction exists only once the customer chooses a payment method;
 *   * one link can carry SEVERAL transactions. It stays payable after a declined
 *     card, and even after a successful payment;
 *   * a mobile payment that is still pending is absent from the list;
 *   * a link answers « Already expired » 30 minutes after it was created.
 * So a payment is judged on every transaction carrying our reference, never on one.
 */

export const BICTORYS_CURRENCY = 'XOF'
export const BICTORYS_COUNTRY = 'SN'
export const BICTORYS_CHARGES_PATH = '/pay/v1/charges'
export const BICTORYS_TRANSACTIONS_PATH = '/pay/v1/transactions'
export const BICTORYS_TIMEOUT_MS = 15_000
/** Documented minimum (integration §3): 100 FCFA. */
export const BICTORYS_MIN_AMOUNT = 100

/** Far more transactions than one order can carry; a full page is refused, never half-read. */
export const BICTORYS_LIST_PAGE_SIZE = 50
/** How long a hosted link works (observed in the sandbox: open at 29.8 min, expired at 30.9). */
export const BICTORYS_LINK_LIFETIME_MS = 30 * 60 * 1000
/** The same link is offered again only while there is time left to pay on it. */
export const BICTORYS_RESUME_WINDOW_MS = BICTORYS_LINK_LIFETIME_MS - 2 * 60 * 1000
/**
 * When an unpaid attempt is over. Until the link expires the customer can still pay on
 * it, even after a declined card, so nothing closes at the first decline. A mobile
 * payment started in its last minute may then be pending, unlisted, for the two hours
 * after which Bictorys documents a transaction as expired. In the sandbox it can no longer be
 * confirmed once the link has expired. Live is not confirmed, so the two hours stay.
 */
export const BICTORYS_CLOSE_AFTER_MS = BICTORYS_LINK_LIFETIME_MS + 2 * 60 * 60 * 1000

/** May the learner be sent back to the hosted page of an attempt opened at this time? */
export function bictorysLinkResumable(openedAt: string, now: number = Date.now()): boolean {
  const opened = Date.parse(openedAt)
  return Number.isFinite(opened) && now - opened < BICTORYS_RESUME_WINDOW_MS
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const REFERENCE_RE = /^[A-Za-z0-9_-]{6,64}$/

export const BICTORYS_ERROR_REASONS = [
  'config_invalid', 'invalid_input', 'network_error', 'timeout', 'http_error',
  'non_json_response', 'malformed_json', 'unexpected_response',
] as const
export type BictorysErrorReason = (typeof BICTORYS_ERROR_REASONS)[number]

export class BictorysApiError extends Error {
  readonly reason: BictorysErrorReason
  readonly httpStatus: number | null
  constructor(reason: BictorysErrorReason, message: string, httpStatus: number | null = null) {
    super(message)
    this.name = 'BictorysApiError'
    this.reason = reason
    this.httpStatus = httpStatus
  }
}

/** Bictorys identifiers (charges and transactions) are UUIDs. */
export function isValidBictorysId(id: unknown): id is string {
  return typeof id === 'string' && UUID_RE.test(id)
}

/** The hosted payment page: HTTPS on bictorys.com or one of its subdomains, nothing else. */
export function isValidBictorysRedirectUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string' || raw.length > 2048) return false
  let u: URL
  try { u = new URL(raw) } catch { return false }
  if (u.protocol !== 'https:' || u.username || u.password || u.port) return false
  const host = u.hostname.toLowerCase()
  return host === 'bictorys.com' || host.endsWith('.bictorys.com')
}

export interface BictorysRequestOptions {
  readonly env?: EnvLike
  /** Injected for tests only. */
  readonly fetchImpl?: typeof fetch
  readonly timeoutMs?: number
}

function declaresNonJson(contentType: string | null): boolean {
  if (contentType === null || contentType.trim().length === 0) return false
  return !/\bapplication\/json\b|\b\+json\b/i.test(contentType)
}

function configOrThrow(env?: EnvLike): BictorysConfig {
  try {
    return env ? resolveBictorysConfig(env) : resolveBictorysConfig()
  } catch {
    throw new BictorysApiError('config_invalid', 'Bictorys is not configured. Refusing to make a provider request.')
  }
}

// ── Hosted checkout ─────────────────────────────────────────────────────────

export interface HostedChargeInput {
  /** Whole XOF, from the server-side price only. */
  readonly amount: number
  /** Our unique order reference: sent as paymentReference (shown) and merchantReference (echoed). */
  readonly reference: string
  readonly successUrl: string
  readonly errorUrl: string
}

export interface HostedCharge {
  /** Bictorys charge id: our provider_token. Transactions are found by our reference. */
  readonly chargeId: string
  readonly redirectUrl: string
  readonly providerMode: ProviderMode
}

/**
 * Open a hosted checkout. NOT IDEMPOTENT: Bictorys documents no idempotency key
 * for charges, so the caller persists the charge id BEFORE redirecting and
 * never calls this twice for one attempt. A timeout is indeterminate.
 */
export async function createHostedCharge(
  input: HostedChargeInput,
  opts: BictorysRequestOptions = {},
): Promise<HostedCharge> {
  if (!Number.isInteger(input.amount) || input.amount < BICTORYS_MIN_AMOUNT) {
    throw new BictorysApiError('invalid_input', 'amount must be a whole number of XOF of at least 100')
  }
  if (!REFERENCE_RE.test(input.reference)) throw new BictorysApiError('invalid_input', 'reference is not usable')
  for (const u of [input.successUrl, input.errorUrl]) {
    let parsed: URL | null = null
    try { parsed = new URL(u) } catch { /* refused below */ }
    if (!parsed || parsed.protocol !== 'https:') {
      throw new BictorysApiError('invalid_input', 'redirect URLs must be absolute https URLs')
    }
  }
  const config = configOrThrow(opts.env)
  const doFetch = opts.fetchImpl ?? fetch

  let res: Response
  try {
    res = await doFetch(`${config.baseUrl}${BICTORYS_CHARGES_PATH}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-API-Key': config.publicKey },
      body: JSON.stringify({
        amount: input.amount,
        currency: BICTORYS_CURRENCY,
        country: BICTORYS_COUNTRY,
        paymentReference: input.reference,
        merchantReference: input.reference,
        successRedirectUrl: input.successUrl,
        errorRedirectUrl: input.errorUrl,
      }),
      signal: AbortSignal.timeout(opts.timeoutMs ?? BICTORYS_TIMEOUT_MS),
      cache: 'no-store',
    })
  } catch (err) {
    const name = (err as { name?: string } | null)?.name ?? ''
    throw name === 'TimeoutError' || name === 'AbortError'
      ? new BictorysApiError('timeout', 'Bictorys did not answer in time')
      : new BictorysApiError('network_error', 'Bictorys could not be reached')
  }
  if (!res.ok) throw new BictorysApiError('http_error', `Bictorys refused the charge (HTTP ${res.status})`, res.status)
  if (declaresNonJson(res.headers.get('content-type'))) {
    throw new BictorysApiError('non_json_response', 'Bictorys answered with a non-JSON body')
  }
  let body: unknown
  try { body = await res.json() } catch { throw new BictorysApiError('malformed_json', 'Bictorys answered with invalid JSON') }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new BictorysApiError('malformed_json', 'Bictorys answered with a non-object body')
  }
  const b = body as Record<string, unknown>
  // The 202 CheckoutLinkObject (observed in the sandbox). The 201 shape belongs to a
  // charge made with a payment_type, which we never send, so it is refused.
  const { chargeId, link } = b
  if (!isValidBictorysId(chargeId) || !isValidBictorysRedirectUrl(link)) {
    throw new BictorysApiError('unexpected_response', `Bictorys answered HTTP ${res.status} without a usable charge id and payment link`)
  }
  return { chargeId, redirectUrl: link, providerMode: config.providerMode }
}

// ── Authoritative status ────────────────────────────────────────────────────

export const BICTORYS_SETTLEMENT_UNKNOWN_REASONS = [
  'contract_unconfirmed', 'contract_invalid', 'invalid_target', 'config_invalid',
  'network_error', 'timeout', 'http_error', 'non_json_response', 'malformed_json',
  'status_missing', 'status_unrecognised', 'reference_mismatch', 'amount_unreadable',
  'too_many_transactions',
] as const
export type BictorysUnknownReason = (typeof BICTORYS_SETTLEMENT_UNKNOWN_REASONS)[number]

export interface BictorysSettlement {
  /** `expired`: the link is dead and nobody paid or tried to. */
  readonly outcome: 'paid' | 'failed' | 'cancelled' | 'expired' | 'pending' | 'unknown'
  readonly reason: BictorysUnknownReason | null
  /**
   * Gross amount per the contract, when readable: the TOTAL of every succeeded
   * transaction. An order paid twice therefore never matches its price.
   */
  readonly amount: number | null
  readonly currency: string | null
  /** Key paths (never values) of an unrecognised answer, for the operator. */
  readonly shape: readonly string[] | null
}

export interface ConfirmBictorysTarget {
  readonly reference: string
  /** When the attempt was opened (payments.created_at): says when an unpaid one is over. */
  readonly openedAt: string
}

export interface ConfirmBictorysOptions extends BictorysRequestOptions {
  /** Tests inject a contract; production uses BICTORYS_SETTLEMENT_CONTRACT. */
  readonly contract?: BictorysSettlementContract | null
  readonly now?: number
}

function readPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj
  for (const part of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur)) return undefined
    cur = (cur as Record<string, unknown>)[part]
  }
  return cur
}

function amountAt(obj: unknown, path: string): number | null {
  const v = readPath(obj, path)
  if (typeof v === 'number' && Number.isFinite(v) && v >= 0) return v
  if (typeof v === 'string' && /^\d{1,12}(\.\d{1,2})?$/.test(v.trim())) return Number(v.trim())
  return null
}

function shapeOf(v: unknown, prefix = '', out: string[] = [], depth = 0): string[] {
  if (depth > 4 || out.length > 80) return out
  if (v !== null && typeof v === 'object' && !Array.isArray(v)) {
    for (const k of Object.keys(v as object)) shapeOf((v as Record<string, unknown>)[k], prefix ? `${prefix}.${k}` : k, out, depth + 1)
  } else {
    out.push(prefix)
  }
  return out
}

/**
 * Ask Bictorys for every transaction carrying our reference, and read them through
 * the confirmed contract only. With no contract in force it makes no request.
 *
 *   anything that is not a payment   → unknown (a refund, say: a person looks)
 *   any succeeded                    → paid, for the total of the succeeded ones
 *   a word the contract does not map → unknown (a person looks)
 *   any pending                      → pending
 *   none, or only failed / cancelled → pending until the attempt is over
 *                                      (BICTORYS_CLOSE_AFTER_MS), then expired or that
 */
export async function confirmBictorysStatus(
  target: ConfirmBictorysTarget,
  opts: ConfirmBictorysOptions = {},
): Promise<BictorysSettlement> {
  const unknown = (reason: BictorysUnknownReason, shape: readonly string[] | null = null): BictorysSettlement =>
    ({ outcome: 'unknown', reason, amount: null, currency: null, shape })

  const contract = 'contract' in opts ? opts.contract ?? null : BICTORYS_SETTLEMENT_CONTRACT
  if (contract === null) return unknown('contract_unconfirmed')
  if (bictorysContractProblems(contract).length > 0) return unknown('contract_invalid')
  if (typeof target.reference !== 'string' || !REFERENCE_RE.test(target.reference)) return unknown('invalid_target')
  const openedAt = Date.parse(target.openedAt)
  if (!Number.isFinite(openedAt)) return unknown('invalid_target')

  let config: BictorysConfig
  try { config = opts.env ? resolveBictorysConfig(opts.env) : resolveBictorysConfig() } catch { return unknown('config_invalid') }

  let res: Response
  try {
    res = await (opts.fetchImpl ?? fetch)(
      `${config.baseUrl}${BICTORYS_TRANSACTIONS_PATH}?payment_reference=${encodeURIComponent(target.reference)}&page_size=${BICTORYS_LIST_PAGE_SIZE}`,
      {
        method: 'GET',
        headers: { Accept: 'application/json', 'X-API-Key': config.secretKey },
        signal: AbortSignal.timeout(opts.timeoutMs ?? BICTORYS_TIMEOUT_MS),
        cache: 'no-store',
      },
    )
  } catch (err) {
    const name = (err as { name?: string } | null)?.name ?? ''
    return unknown(name === 'TimeoutError' || name === 'AbortError' ? 'timeout' : 'network_error')
  }
  if (!res.ok) return unknown('http_error')
  if (declaresNonJson(res.headers.get('content-type'))) return unknown('non_json_response')
  let body: unknown
  try { body = await res.json() } catch { return unknown('malformed_json') }
  if (!Array.isArray(body)) return unknown('malformed_json')
  if (body.length >= BICTORYS_LIST_PAGE_SIZE) return unknown('too_many_transactions')

  const read = []
  let notAPayment: { tx: unknown } | null = null
  for (const tx of body as unknown[]) {
    // The filter is Bictorys'. A transaction that is not ours means it did not do what we
    // rely on, so nothing in the answer is trusted. One that states another type (a refund)
    // may name no order: it was listed under ours, so a person must see it.
    const reference = readPath(tx, contract.referencePath)
    const kind = readPath(tx, contract.typePath)
    const isPayment = kind === contract.paymentType
    const namesNoOrder = reference === undefined || reference === null || reference === ''
    const statesAnotherType = typeof kind === 'string' && !isPayment
    if (reference !== target.reference && !(statesAnotherType && namesNoOrder)) return unknown('reference_mismatch')
    if (!isPayment) { notAPayment ??= { tx }; continue }
    const raw = readPath(tx, contract.statusPath)
    if (typeof raw !== 'string' || raw.trim().length === 0) return unknown('status_missing', shapeOf(tx))
    const parts = contract.grossAmountPaths.map(p => amountAt(tx, p))
    const currencyRaw = readPath(tx, contract.currencyPath)
    read.push({
      tx,
      word: raw.trim().toLowerCase(),
      amount: parts.some(p => p === null) ? null : parts.reduce<number>((sum, p) => sum + (p as number), 0),
      currency: typeof currencyRaw === 'string' && currencyRaw.trim() ? currencyRaw.trim().toUpperCase() : null,
    })
  }

  if (notAPayment !== null) return unknown('status_unrecognised', shapeOf(notAPayment.tx))

  const paid = read.filter(t => contract.paid.includes(t.word))
  if (paid.length > 0) {
    // A payment that names no currency is not one we can accept: the check would be skipped.
    if (paid.some(t => t.amount === null || t.currency === null)) return unknown('amount_unreadable')
    const amount = paid.reduce((sum, t) => sum + (t.amount as number), 0)
    // Any currency that is not ours is the one reported, so that it cannot hide behind another.
    const currency = (paid.find(t => t.currency !== BICTORYS_CURRENCY) ?? paid[0]).currency
    return { outcome: 'paid', reason: null, amount, currency, shape: null }
  }

  const known = [...contract.failed, ...contract.cancelled, ...contract.pending]
  const strange = read.find(t => !known.includes(t.word))
  if (strange) return unknown('status_unrecognised', shapeOf(strange.tx))

  const unpaid = (outcome: 'failed' | 'cancelled' | 'expired' | 'pending'): BictorysSettlement =>
    ({ outcome, reason: null, amount: null, currency: null, shape: null })
  if (read.some(t => contract.pending.includes(t.word))) return unpaid('pending')
  if ((opts.now ?? Date.now()) - openedAt < BICTORYS_CLOSE_AFTER_MS) return unpaid('pending')
  if (read.length === 0) return unpaid('expired')
  return unpaid(read.every(t => contract.cancelled.includes(t.word)) ? 'cancelled' : 'failed')
}
