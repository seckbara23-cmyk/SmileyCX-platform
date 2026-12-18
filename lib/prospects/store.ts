import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { createLogger } from '@/lib/logger'
import type { SendReceipt } from '@/lib/email'
import { ProspectRequestSchema, type ProspectKind, type ProspectRequest } from '@/lib/prospects/request'

const log = createLogger('prospects/store')

/**
 * Where contact and quote requests are kept — migration 068, CX-RAPID-09 (ADM-17).
 *
 * Service role only, through 068's functions. Every function here NEVER throws.
 *
 * ── WHEN 068 IS NOT APPLIED ───────────────────────────────────────────────
 * A missing table or function answers `unavailable`, and the caller carries on
 * without it: the request is still e-mailed, duplicate protection falls back to
 * this process's memory, and the admin page says storage is not active. Nothing
 * a visitor does depends on this module succeeding.
 */

export type StoredStatus = 'pending' | 'sent' | 'failed'

export type OpenResult =
  | { readonly kind: 'stored'; readonly id: string; readonly status: StoredStatus; readonly claimed: boolean; readonly deduplicated: boolean }
  | { readonly kind: 'unavailable' }

/** 068 not applied: PostgreSQL or PostgREST says the table or function is not there. */
export function isMissingObject(error: unknown): boolean {
  const e = error as { code?: unknown; message?: unknown } | null
  const code = typeof e?.code === 'string' ? e.code : ''
  if (['42P01', '42883', 'PGRST202', 'PGRST205'].includes(code)) return true
  const message = typeof e?.message === 'string' ? e.message : ''
  return /does not exist|could not find the (function|table)/i.test(message)
}

function note(error: unknown, what: string): void {
  if (isMissingObject(error)) log.warn({ what }, 'prospect storage is not available (migration 068 not applied)')
  else log.error({ what, code: (error as { code?: unknown } | null)?.code ?? null }, 'prospect storage call failed')
}

const isUuid = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)

export async function openProspectRequest(request: ProspectRequest, contentHash: string, windowSeconds: number): Promise<OpenResult> {
  try {
    const { data, error } = await createAdminClient().rpc('prospect_request_open', {
      p_kind:           request.kind,
      p_fields:         request,
      p_content_hash:   contentHash,
      p_window_seconds: windowSeconds,
    })
    if (error) { note(error, 'open'); return { kind: 'unavailable' } }
    const r = (data ?? {}) as { id?: unknown; status?: unknown; claimed?: unknown; deduplicated?: unknown }
    const status = r.status === 'sent' || r.status === 'failed' || r.status === 'pending' ? r.status : null
    if (!isUuid(r.id) || !status) { log.error('prospect_request_open answered an unexpected shape'); return { kind: 'unavailable' } }
    return { kind: 'stored', id: r.id, status, claimed: r.claimed === true, deduplicated: r.deduplicated === true }
  } catch {
    log.error('prospect_request_open threw')
    return { kind: 'unavailable' }
  }
}

/** Records one attempt's outcome. False when the row was not pending (someone else finished it). */
export async function finishProspectRequest(id: string, receipt: SendReceipt): Promise<boolean> {
  try {
    const { data, error } = await createAdminClient().rpc('prospect_request_finish', {
      p_id:         id,
      p_message_id: receipt.accepted ? receipt.messageId : null,
      p_error_code: receipt.accepted ? null : receipt.code,
    })
    if (error) { note(error, 'finish'); return false }
    return data === true
  } catch {
    log.error('prospect_request_finish threw')
    return false
  }
}

/** The status of one request, or null when it cannot be read. */
export async function prospectRequestStatus(id: string): Promise<StoredStatus | null> {
  try {
    const { data, error } = await createAdminClient()
      .from('prospect_requests').select('delivery_status').eq('id', id).maybeSingle()
    if (error || !data) return null
    const s = (data as { delivery_status?: unknown }).delivery_status
    return s === 'pending' || s === 'sent' || s === 'failed' ? s : null
  } catch {
    return null
  }
}

/** Waits a little for another submission of the same request to finish. */
export async function waitForProspectOutcome(id: string, timeoutMs: number, stepMs = 400): Promise<StoredStatus | null> {
  const until = Date.now() + timeoutMs
  let status = await prospectRequestStatus(id)
  while (status === 'pending' && Date.now() < until) {
    await new Promise(r => setTimeout(r, stepMs))
    status = await prospectRequestStatus(id)
  }
  return status
}

export type RetryClaim =
  | { readonly kind: 'claimed'; readonly id: string; readonly request: ProspectRequest | null; readonly createdAt: string | null }
  | { readonly kind: 'not_retryable' }
  | { readonly kind: 'unavailable' }

/** An operator's « Renvoyer »: one caller wins a failed (or stuck) request. */
export async function claimProspectRetry(id: string): Promise<RetryClaim> {
  try {
    const { data, error } = await createAdminClient().rpc('prospect_request_claim_retry', { p_id: id })
    if (error) { note(error, 'claim_retry'); return { kind: 'unavailable' } }
    if (!data) return { kind: 'not_retryable' }
    const r = data as { id?: unknown; kind?: unknown; fields?: unknown; created_at?: unknown }
    if (!isUuid(r.id)) return { kind: 'not_retryable' }
    return {
      kind: 'claimed',
      id: r.id,
      request: requestFromStored(r.kind, r.fields),
      createdAt: typeof r.created_at === 'string' ? r.created_at : null,
    }
  } catch {
    log.error('prospect_request_claim_retry threw')
    return { kind: 'unavailable' }
  }
}

/** A stored request, re-validated with the form's own schema. Null when it no longer passes. */
export function requestFromStored(kind: unknown, fields: unknown): ProspectRequest | null {
  if ((kind !== 'contact' && kind !== 'quote') || !fields || typeof fields !== 'object') return null
  const f = fields as Record<string, unknown>
  const parsed = ProspectRequestSchema.safeParse({
    ...f,
    kind,
    headcount: typeof f.headcount === 'number' ? String(f.headcount) : f.headcount,
    offer: typeof f.offer === 'string' ? f.offer : undefined,
  })
  return parsed.success ? parsed.data : null
}

// ── the admin list ──────────────────────────────────────────────────────────

export interface ProspectRequestView {
  readonly id: string
  readonly kind: ProspectKind
  readonly request: ProspectRequest | null
  readonly status: StoredStatus
  readonly attempts: number
  readonly lastErrorCode: string | null
  readonly deliveryEvent: string | null
  readonly createdAt: string
  readonly sentAt: string | null
  readonly updatedAt: string
}

/** The newest requests, or null when storage is not available (068 not applied, or an error). */
export async function listProspectRequests(limit = 200): Promise<ProspectRequestView[] | null> {
  try {
    const { data, error } = await createAdminClient()
      .from('prospect_requests')
      .select('id, kind, fields, delivery_status, attempts, last_error_code, delivery_event, created_at, sent_at, updated_at')
      .order('created_at', { ascending: false })
      .limit(limit)
    if (error) { note(error, 'list'); return null }
    return ((data ?? []) as Record<string, unknown>[]).map(r => ({
      id: String(r.id),
      kind: r.kind === 'quote' ? 'quote' : 'contact',
      request: requestFromStored(r.kind, r.fields),
      status: r.delivery_status === 'sent' || r.delivery_status === 'failed' ? r.delivery_status : 'pending',
      attempts: Number(r.attempts ?? 0),
      lastErrorCode: typeof r.last_error_code === 'string' ? r.last_error_code : null,
      deliveryEvent: typeof r.delivery_event === 'string' ? r.delivery_event : null,
      createdAt: String(r.created_at),
      sentAt: typeof r.sent_at === 'string' ? r.sent_at : null,
      updatedAt: String(r.updated_at),
    }))
  } catch {
    log.error('listing prospect requests threw')
    return null
  }
}
