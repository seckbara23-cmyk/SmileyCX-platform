import 'server-only'
import { createHash } from 'node:crypto'
import { createLogger } from '@/lib/logger'
import { rateLimitDb } from '@/lib/rate-limit'
import { withinInputBounds } from '@/lib/validation/input-bounds'
import { sendProspectRequestEmail, type SendReceipt } from '@/lib/email'
import { CONTACT_EMAIL, CONTACT_PHONE } from '@/lib/brand'
import { finishProspectRequest, openProspectRequest, waitForProspectOutcome } from '@/lib/prospects/store'
import {
  HONEYPOT_FIELD,
  MIN_FILL_MS,
  ProspectRequestSchema,
  ELAPSED_FIELD,
  fieldErrorsOf,
  type ProspectKind,
  type ProspectRequest,
} from '@/lib/prospects/request'

const log = createLogger('prospects')

/**
 * A contact or quote request, from the form to the academy's mailbox — CX-RAPID-09 (ADM-17).
 *
 * The defect this replaces: the action awaited the provider without reading its
 * answer (the SDK returns errors, it does not throw them), and it delivered to a
 * mailbox whose domain no longer resolves. Every visitor was told « Message
 * envoyé » and every message was lost.
 *
 * Now the visitor is told it was sent only when the provider ACCEPTED the message
 * and returned its id. Anything else is a plain French error that names another
 * way to reach the academy, and never the provider's own words.
 *
 * In order, each step cheaper than the next:
 *   1. a hidden field a person never fills (honeypot);
 *   2. a minimum time between the form appearing and being sent;
 *   3. a size bound before Zod (zod 3 does not stop early), then Zod;
 *   4. the shared rate limiter, per address and per network address;
 *   5. one send per identical request within a short window, so a double click
 *      or a re-submission cannot send twice — in this process's memory, and across
 *      instances through the stored request (migration 068);
 *   6. store, send, record the outcome (lib/prospects/store.ts); without 068 the
 *      request is still sent.
 *
 * The log line carries the kind, the outcome and a code. Never the visitor's
 * name, address, phone, company or message.
 */

export type ProspectSubmitResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string; readonly fieldErrors?: Readonly<Record<string, string>> }

export interface ProspectSubmitContext {
  /** Where the request goes. Resolved by the caller from CONTACT_RECIPIENT_EMAIL. */
  readonly recipient: string
  /** The verified sender (EMAIL_FROM). Missing means nothing can be sent, and the visitor is told so. */
  readonly sender: string | undefined
  readonly ip: string
  readonly now?: number
}

/** A tab left open longer than this is reloaded first; more is not a measurement. */
const MAX_FORM_AGE_MS = 7 * 24 * 60 * 60 * 1000
/** Identical requests within this window are one request. */
export const DUPLICATE_WINDOW_MS = 10 * 60 * 1000
export const PROSPECT_IP_LIMIT = { limit: 10, windowMs: 60 * 60 * 1000 }
export const PROSPECT_EMAIL_LIMIT = { limit: 5, windowMs: 60 * 60 * 1000 }
/** More than every field at its maximum, so only an oversized post is refused here. */
const INPUT_BOUNDS = { maxNodes: 20, maxDepth: 1, maxChars: 16_000 }
/** How long a second identical submission waits for the first one's answer. */
const DUPLICATE_WAIT_MS = 8_000

const elsewhere = `écrivez-nous directement à ${CONTACT_EMAIL} ou sur WhatsApp au ${CONTACT_PHONE}`

export function notSentMessage(kind: ProspectKind | null): string {
  const what = kind === 'quote' ? 'Votre demande de devis n’a pas pu être envoyée' : 'Votre message n’a pas pu être envoyé'
  return `${what}. Réessayez dans quelques minutes, ou ${elsewhere}.`
}

export const TOO_FAST_MESSAGE =
  'Merci de prendre quelques secondes pour relire votre demande, puis envoyez-la à nouveau.'
export const RATE_LIMITED_MESSAGE =
  `Trop de demandes ont été envoyées en peu de temps. Réessayez dans une heure, ou ${elsewhere}.`
export const INVALID_MESSAGE = 'Veuillez corriger les champs indiqués.'
/** An identical request is still being sent by another click; neither success nor failure is known yet. */
export const IN_PROGRESS_MESSAGE =
  `Une demande identique est en cours d’envoi. Si vous n’avez pas de réponse sous 48 heures ouvrées, ${elsewhere}.`

// ── duplicate protection, within this process ──────────────────────────────

interface Recent { at: number; pending: Promise<SendReceipt> | null; accepted: boolean }
const recent = new Map<string, Recent>()

/** For tests only: forget what this process has sent. */
export function resetProspectDuplicateMemory(): void { recent.clear() }

/** The same request, however it is spaced or cased, gives the same key. */
export function prospectContentKey(request: ProspectRequest): string {
  const norm = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().toLowerCase() : v)
  const ordered = Object.keys(request).sort().map(k => [k, norm((request as Record<string, unknown>)[k])])
  return createHash('sha256').update(JSON.stringify(ordered), 'utf8').digest('hex')
}

function hashed(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 32)
}

function receivedAt(now: number): string {
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Africa/Dakar' })
    .format(new Date(now))
}

// ── the procedure ───────────────────────────────────────────────────────────

export async function submitProspectRequest(
  raw: Readonly<Record<string, unknown>>,
  ctx: ProspectSubmitContext,
): Promise<ProspectSubmitResult> {
  const now = ctx.now ?? Date.now()
  const claimedKind: ProspectKind | null = raw.kind === 'quote' ? 'quote' : raw.kind === 'contact' ? 'contact' : null

  // 1. A person never sees this field. Whatever filled it gets the ordinary failure.
  const trap = raw[HONEYPOT_FIELD]
  if (typeof trap === 'string' && trap.trim() !== '') {
    log.warn({ kind: claimedKind, outcome: 'blocked', code: 'honeypot' }, 'prospect request refused')
    return { ok: false, error: notSentMessage(claimedKind) }
  }

  // 2. The page measures how long the form was open. Missing or absurd is not a person.
  const elapsed = Number(raw[ELAPSED_FIELD])
  if (raw[ELAPSED_FIELD] === undefined || raw[ELAPSED_FIELD] === '' || !Number.isFinite(elapsed)
      || elapsed < 0 || elapsed > MAX_FORM_AGE_MS) {
    log.warn({ kind: claimedKind, outcome: 'blocked', code: 'no_form_timer' }, 'prospect request refused')
    return { ok: false, error: notSentMessage(claimedKind) }
  }
  if (elapsed < MIN_FILL_MS) {
    log.warn({ kind: claimedKind, outcome: 'blocked', code: 'too_fast' }, 'prospect request refused')
    return { ok: false, error: TOO_FAST_MESSAGE }
  }

  // 3. Bounded, then validated.
  const fields = Object.fromEntries(
    Object.entries(raw).filter(([k]) => k !== HONEYPOT_FIELD && k !== ELAPSED_FIELD))
  if (!withinInputBounds(fields, INPUT_BOUNDS)) {
    log.warn({ kind: claimedKind, outcome: 'blocked', code: 'oversized' }, 'prospect request refused')
    return { ok: false, error: INVALID_MESSAGE }
  }
  const parsed = ProspectRequestSchema.safeParse(fields)
  if (!parsed.success) {
    return { ok: false, error: INVALID_MESSAGE, fieldErrors: fieldErrorsOf(parsed.error) }
  }
  const request = parsed.data

  // 4. Per network address and per e-mail address. The address is hashed in the key.
  const [byIp, byEmail] = await Promise.all([
    rateLimitDb(`prospect:ip:${ctx.ip}`, PROSPECT_IP_LIMIT),
    rateLimitDb(`prospect:email:${hashed(request.email)}`, PROSPECT_EMAIL_LIMIT),
  ])
  if (!byIp.success || !byEmail.success) {
    log.warn({ kind: request.kind, outcome: 'blocked', code: 'rate_limited' }, 'prospect request refused')
    return { ok: false, error: RATE_LIMITED_MESSAGE }
  }

  // 5. One send per identical request in the window.
  const key = prospectContentKey(request)
  for (const [k, v] of recent) if (now - v.at > DUPLICATE_WINDOW_MS && !v.pending) recent.delete(k)
  const seen = recent.get(key)
  if (seen?.pending) {
    const receipt = await seen.pending
    return finish(request.kind, receipt, true)
  }
  if (seen?.accepted && now - seen.at <= DUPLICATE_WINDOW_MS) {
    log.info({ kind: request.kind, outcome: 'accepted', deduplicated: true }, 'prospect request already sent')
    return { ok: true }
  }

  const entry: Recent = { at: now, pending: null, accepted: false }
  entry.pending = deliver(request, key, ctx, now).catch((): SendReceipt => ({ accepted: false, code: 'send_threw' }))
  recent.set(key, entry)
  const receipt = await entry.pending
  entry.pending = null
  entry.accepted = receipt.accepted
  return finish(request.kind, receipt, receipt.accepted ? false : receipt.code === 'in_progress')
}

/**
 * Store first, then send, then record the outcome (migration 068). The store also
 * catches duplicates across server instances: an identical request already sent is
 * answered « sent » without a second e-mail; one being sent elsewhere is waited for.
 * Without 068 the request is sent unstored, and the e-mail says so.
 */
async function deliver(request: ProspectRequest, key: string, ctx: ProspectSubmitContext, now: number): Promise<SendReceipt> {
  const stored = await openProspectRequest(request, key, Math.round(DUPLICATE_WINDOW_MS / 1000))
  if (stored.kind === 'stored' && !stored.claimed) {
    const status = stored.status === 'pending'
      ? await waitForProspectOutcome(stored.id, DUPLICATE_WAIT_MS)
      : stored.status
    log.info({ kind: request.kind, requestId: stored.id, deduplicated: true, status }, 'identical prospect request already opened')
    if (status === 'sent') return { accepted: true, messageId: 'already_sent' }
    return { accepted: false, code: status === 'failed' ? 'duplicate_failed' : 'in_progress' }
  }

  const reference = stored.kind === 'stored' ? stored.id : null
  const receipt = await sendProspectRequestEmail({
    from:    ctx.sender,
    to:      ctx.recipient,
    replyTo: request.email,
    data:    { request, reference, receivedAt: receivedAt(now) },
  })
  if (reference) await finishProspectRequest(reference, receipt)
  log.info({ kind: request.kind, requestId: reference, stored: reference !== null }, 'prospect request attempt recorded')
  return receipt
}

function finish(kind: ProspectKind, receipt: SendReceipt, deduplicated: boolean): ProspectSubmitResult {
  if (receipt.accepted) {
    log.info({ kind, outcome: 'accepted', deduplicated }, 'prospect request handed to the provider')
    return { ok: true }
  }
  log.error({ kind, outcome: 'not_sent', code: receipt.code, deduplicated }, 'prospect request NOT sent')
  return { ok: false, error: receipt.code === 'in_progress' ? IN_PROGRESS_MESSAGE : notSentMessage(kind) }
}
