import 'server-only'
import { resolveBictorysConfig, type BictorysConfig } from '@/lib/payments/bictorys/config'
import {
  BICTORYS_SETTLEMENT_CONTRACT,
  bictorysContractProblems,
  type BictorysSettlementContract,
} from '@/lib/payments/bictorys/settlement-contract'
import type { EnvLike, ProviderMode } from '@/lib/payments/paytech-config'

/**
 * Bictorys transport — CX-BICTORYS-02.
 *
 * Two calls, both documented on docs.bictorys.com, and nothing else:
 *   POST /pay/v1/charges                       (createcharge; no payment_type → hosted checkout)
 *   GET  /pay/v1/transactions/{transactionId}  (gettransactiondetails)
 * Header `X-API-Key` (getting-started, integration §2). No key ever reaches a
 * log or an error message.
 */

export const BICTORYS_CURRENCY = 'XOF'
export const BICTORYS_COUNTRY = 'SN'
export const BICTORYS_CHARGES_PATH = '/pay/v1/charges'
export const BICTORYS_TRANSACTIONS_PATH = '/pay/v1/transactions'
export const BICTORYS_TIMEOUT_MS = 15_000
/** Documented minimum (integration §3): 100 FCFA. */
export const BICTORYS_MIN_AMOUNT = 100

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

export function isValidBictorysTransactionId(id: unknown): id is string {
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
  /** Bictorys transaction id: our provider_token, and the key every status read uses. */
  readonly transactionId: string
  readonly redirectUrl: string
  readonly providerMode: ProviderMode
}

/**
 * Open a hosted checkout. NOT IDEMPOTENT: Bictorys documents no idempotency key
 * for charges, so the caller persists the transaction id BEFORE redirecting and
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
  // Documented 201 ConfirmationLinkObject: transactionId + redirectUrl (link for some methods).
  // A 202 CheckoutLinkObject carries only chargeId/opToken; how its transaction id is
  // obtained is not documented, so it is refused rather than guessed.
  const transactionId = b.transactionId
  const redirectUrl = typeof b.redirectUrl === 'string' ? b.redirectUrl : b.link
  if (!isValidBictorysTransactionId(transactionId) || !isValidBictorysRedirectUrl(redirectUrl)) {
    throw new BictorysApiError('unexpected_response', `Bictorys answered HTTP ${res.status} without a usable transaction id and payment link`)
  }
  if (b.merchantReference !== undefined && b.merchantReference !== input.reference) {
    throw new BictorysApiError('unexpected_response', 'Bictorys echoed another order reference')
  }
  return { transactionId, redirectUrl, providerMode: config.providerMode }
}

// ── Authoritative status ────────────────────────────────────────────────────

export const BICTORYS_SETTLEMENT_UNKNOWN_REASONS = [
  'contract_unconfirmed', 'contract_invalid', 'invalid_target', 'config_invalid',
  'network_error', 'timeout', 'http_error', 'non_json_response', 'malformed_json',
  'status_missing', 'status_unrecognised', 'reference_mismatch', 'amount_unreadable',
] as const
export type BictorysUnknownReason = (typeof BICTORYS_SETTLEMENT_UNKNOWN_REASONS)[number]

export interface BictorysSettlement {
  readonly outcome: 'paid' | 'failed' | 'cancelled' | 'pending' | 'unknown'
  readonly reason: BictorysUnknownReason | null
  /** Gross amount per the contract, when readable. Cross-checked by the caller. */
  readonly amount: number | null
  readonly currency: string | null
  /** Key paths (never values) of an unrecognised answer, for the operator. */
  readonly shape: readonly string[] | null
}

export interface ConfirmBictorysTarget {
  readonly transactionId: string | null
  readonly reference: string
}

export interface ConfirmBictorysOptions extends BictorysRequestOptions {
  /** Tests inject a contract; production uses BICTORYS_SETTLEMENT_CONTRACT. */
  readonly contract?: BictorysSettlementContract | null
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
 * Ask Bictorys what happened to one transaction, and read the answer through
 * the confirmed contract only. With no contract in force it makes no request.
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
  if (!isValidBictorysTransactionId(target.transactionId)) return unknown('invalid_target')
  if (typeof target.reference !== 'string' || target.reference.trim().length === 0) return unknown('invalid_target')

  let config: BictorysConfig
  try { config = opts.env ? resolveBictorysConfig(opts.env) : resolveBictorysConfig() } catch { return unknown('config_invalid') }

  let res: Response
  try {
    res = await (opts.fetchImpl ?? fetch)(
      `${config.baseUrl}${BICTORYS_TRANSACTIONS_PATH}/${encodeURIComponent(target.transactionId)}`,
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
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return unknown('malformed_json')

  const echoed = readPath(body, contract.referencePath)
  if (typeof echoed !== 'string' || echoed.trim() !== target.reference.trim()) return unknown('reference_mismatch')

  const raw = readPath(body, contract.statusPath)
  if (typeof raw !== 'string' || raw.trim().length === 0) return unknown('status_missing', shapeOf(body))
  const word = raw.trim().toLowerCase()

  const parts = contract.grossAmountPaths.map(p => amountAt(body, p))
  const amount = parts.some(p => p === null) ? null : parts.reduce<number>((s, p) => s + (p as number), 0)
  const currencyRaw = readPath(body, contract.currencyPath)
  const currency = typeof currencyRaw === 'string' && currencyRaw.trim() ? currencyRaw.trim().toUpperCase() : null
  const facts = { reason: null, amount, currency, shape: null }

  if (contract.paid.includes(word)) {
    if (amount === null) return unknown('amount_unreadable')
    return { outcome: 'paid', ...facts }
  }
  if (contract.failed.includes(word)) return { outcome: 'failed', ...facts }
  if (contract.cancelled.includes(word)) return { outcome: 'cancelled', ...facts }
  if (contract.pending.includes(word)) return { outcome: 'pending', ...facts }
  return unknown('status_unrecognised', shapeOf(body))
}
