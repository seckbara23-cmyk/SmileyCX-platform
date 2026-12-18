import 'server-only'
import { PUBLIC_SITE_URL } from '@/lib/brand'
import type { EnvLike, ProviderMode } from '@/lib/payments/paytech-config'

/**
 * Bictorys credential boundary — CX-BICTORYS-02.
 *
 * Everything here is server-only. No value ever leaves this module through a
 * log, a toString or JSON: the resolved config redacts itself.
 *
 * Variables (names only; values are set in the Vercel dashboard, or in a local
 * secrets file for the sandbox, never in the repository):
 *
 *   BICTORYS_MODE                     'test' | 'live', no default
 *   BICTORYS_{TEST,LIVE}_PUBLIC_KEY   opens hosted checkouts (POST /pay/v1/charges)
 *   BICTORYS_{TEST,LIVE}_SECRET_KEY   reads transactions (GET /pay/v1/transactions/{id})
 *   BICTORYS_{TEST,LIVE}_WEBHOOK_SECRET  the secret configured on the dashboard webhook,
 *                                     sent back by Bictorys in the X-Secret-Key header
 *
 * Documented environments (docs.bictorys.com, test-vs-live-environment):
 *   test → https://api.test.bictorys.com, live → https://api.bictorys.com.
 * The base URL follows the mode and is not configurable: a misdirected base URL
 * would send our keys elsewhere.
 *
 * A partial credential set for the selected mode is never usable: it fails closed.
 */

export const BICTORYS_MODES = ['test', 'live'] as const
export type BictorysMode = (typeof BICTORYS_MODES)[number]

const CREDENTIAL_SUFFIXES = ['PUBLIC_KEY', 'SECRET_KEY', 'WEBHOOK_SECRET'] as const
type CredentialSuffix = (typeof CREDENTIAL_SUFFIXES)[number]

/** The webhook secret is ours to choose; a short one is refused. */
export const BICTORYS_WEBHOOK_SECRET_MIN_LENGTH = 24

export const BICTORYS_BASE_URLS: Readonly<Record<BictorysMode, string>> = Object.freeze({
  test: 'https://api.test.bictorys.com',
  live: 'https://api.bictorys.com',
})

export function bictorysEnvName(mode: BictorysMode, suffix: CredentialSuffix): string {
  return `BICTORYS_${mode.toUpperCase()}_${suffix}`
}

/** Every credential variable name, for the deploy gate and the operator report. */
export function bictorysEnvNames(): string[] {
  return [
    'BICTORYS_MODE',
    ...BICTORYS_MODES.flatMap(m => CREDENTIAL_SUFFIXES.map(s => bictorysEnvName(m, s))),
  ]
}

export interface BictorysConfig {
  readonly mode: BictorysMode
  readonly providerMode: ProviderMode
  readonly baseUrl: string
  readonly publicKey: string
  readonly secretKey: string
  readonly webhookSecret: string
  readonly isLive: boolean
}

export class BictorysConfigError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BictorysConfigError'
  }
}

function value(env: EnvLike, name: string): string | undefined {
  const raw = env[name]
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

/** Why the configuration is unusable, or null. Names variables, never values. */
export function bictorysConfigError(env: EnvLike = process.env): string | null {
  const rawMode = env.BICTORYS_MODE
  if (typeof rawMode !== 'string' || rawMode.trim().length === 0) {
    return "BICTORYS_MODE is not set. There is deliberately no default: set it to exactly 'test' or 'live'."
  }
  const mode = rawMode as BictorysMode
  if (!(BICTORYS_MODES as readonly string[]).includes(mode)) {
    return "BICTORYS_MODE must be exactly 'test' or 'live'. Refusing to interpret the configured "
         + `value (${rawMode.length} characters, not an exact match).`
  }
  const missing = CREDENTIAL_SUFFIXES
    .map(s => bictorysEnvName(mode, s))
    .filter(name => value(env, name) === undefined)
  if (missing.length > 0) {
    return `BICTORYS_MODE='${mode}' but ${missing.length} of ${CREDENTIAL_SUFFIXES.length} credentials for that `
         + `mode are missing: ${missing.join(', ')}. A partial credential set is never usable.`
  }
  const secret = value(env, bictorysEnvName(mode, 'WEBHOOK_SECRET'))!
  if (secret.length < BICTORYS_WEBHOOK_SECRET_MIN_LENGTH) {
    return `${bictorysEnvName(mode, 'WEBHOOK_SECRET')} is shorter than ${BICTORYS_WEBHOOK_SECRET_MIN_LENGTH} `
         + 'characters. Generate a long random value and set the same one on the Bictorys dashboard.'
  }
  if (value(env, bictorysEnvName(mode, 'PUBLIC_KEY')) === value(env, bictorysEnvName(mode, 'SECRET_KEY'))) {
    return `${bictorysEnvName(mode, 'PUBLIC_KEY')} and ${bictorysEnvName(mode, 'SECRET_KEY')} are identical. `
         + 'They are two different keys.'
  }
  return null
}

/** How many of a mode's credentials are present. Counts, never values. */
export function bictorysCredentialsPresent(mode: BictorysMode, env: EnvLike = process.env): number {
  return CREDENTIAL_SUFFIXES.filter(s => value(env, bictorysEnvName(mode, s)) !== undefined).length
}

export function resolveBictorysConfig(env: EnvLike = process.env): BictorysConfig {
  const error = bictorysConfigError(env)
  if (error) throw new BictorysConfigError(error)
  const mode = (env.BICTORYS_MODE as string).trim() as BictorysMode
  const redacted = `[BictorysConfig mode=${mode} credentials=redacted]`
  return Object.freeze({
    mode,
    providerMode: mode,
    baseUrl: BICTORYS_BASE_URLS[mode],
    publicKey: value(env, bictorysEnvName(mode, 'PUBLIC_KEY'))!,
    secretKey: value(env, bictorysEnvName(mode, 'SECRET_KEY'))!,
    webhookSecret: value(env, bictorysEnvName(mode, 'WEBHOOK_SECRET'))!,
    isLive: mode === 'live',
    toJSON:   () => ({ mode, credentials: 'redacted' }),
    toString: () => redacted,
    [Symbol.for('nodejs.util.inspect.custom')]: () => redacted,
  }) as BictorysConfig
}

// ── Payment methods shown to the customer ───────────────────────────────────
//
// The hosted page shows whatever the merchant account allows. What WE promise
// in our own pages must be a subset of what Bictorys has confirmed for the
// account, so it is an explicit list, never a default. Free Money is not
// accepted: Bictorys neither prices nor lists it for Senegal, and the payments
// table cannot record it (method CHECK: orange_money, wave, card).

export const BICTORYS_DISPLAYABLE_METHODS = ['wave', 'orange_money', 'card'] as const
export type BictorysDisplayMethod = (typeof BICTORYS_DISPLAYABLE_METHODS)[number]

export const BICTORYS_METHOD_LABELS: Readonly<Record<BictorysDisplayMethod, string>> = Object.freeze({
  wave: 'Wave',
  orange_money: 'Orange Money',
  card: 'carte bancaire',
})

/**
 * The confirmed methods to name on our pages, from BICTORYS_PAYMENT_METHODS
 * (comma-separated). Unset, empty or invalid → an empty list, and the pages
 * name no method at all rather than a wrong one.
 */
export function confirmedPaymentMethods(env: EnvLike = process.env): BictorysDisplayMethod[] {
  const raw = (env.BICTORYS_PAYMENT_METHODS ?? '').trim()
  if (raw.length === 0) return []
  const parts = raw.split(',').map(p => p.trim().toLowerCase())
  if (parts.some(p => !(BICTORYS_DISPLAYABLE_METHODS as readonly string[]).includes(p))) return []
  if (new Set(parts).size !== parts.length) return []
  return BICTORYS_DISPLAYABLE_METHODS.filter(m => parts.includes(m))
}

// ── Where the learner's browser returns ────────────────────────────────────
//
// Bictorys documents no parameters on its success/error redirects, so our own
// order reference is carried in the URL we give it. The pages it lands on are
// read-only and filtered by the session user: a forged return URL can show
// nothing that is not the learner's own, and settles nothing.

/**
 * The site the browser returns to. Production: the canonical domain, always.
 * Elsewhere: BICTORYS_CALLBACK_BASE_URL (an https URL), else the deployment's
 * own host, else the canonical domain.
 */
export function bictorysReturnBaseUrl(env: EnvLike = process.env): string {
  if ((env.VERCEL_ENV ?? '').trim() === 'production') return PUBLIC_SITE_URL
  const pinned = (env.BICTORYS_CALLBACK_BASE_URL ?? '').trim()
  if (pinned.length > 0) return pinned
  const host = (env.VERCEL_URL ?? '').trim()
  if (host.length > 0) return `https://${host}`
  return PUBLIC_SITE_URL
}

export function bictorysReturnUrls(reference: string, env: EnvLike = process.env): { successUrl: string; errorUrl: string } {
  const base = bictorysReturnBaseUrl(env).replace(/\/+$/, '')
  const ref = encodeURIComponent(reference)
  return {
    successUrl: `${base}/payment/success?ref=${ref}`,
    errorUrl:   `${base}/payment/cancel?ref=${ref}`,
  }
}
