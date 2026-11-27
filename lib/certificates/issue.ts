import 'server-only'
/**
 * CX-RAPID-09 (CER-06 / CER-01) — issuing a certificate, once.
 *
 * ── WHAT THIS REPLACES ──────────────────────────────────────────────────────
 *
 * Certificates were minted as a side effect of a GET: opening
 * `/certificate/<slug>` inserted the row with the learner's own client, after
 * a lessons-only check. A prefetch, a reload or a crawler could issue one, the
 * learner saw nothing happen, and the insert itself rested on an RLS policy
 * that let any signed-in user POST a certificate row straight to the API.
 *
 * Issuance is now an explicit server action, and this is its core:
 *
 *   1. an existing VALID certificate for the pair is returned as is
 *      (idempotent: a second click, a retry or a reload never mints a second);
 *   2. otherwise the shared rule decides, from facts read on the server;
 *   3. the row is written with the service role, never the learner's client;
 *   4. every decision is audited.
 *
 * ── ONE CERTIFICATE, EVEN UNDER CONCURRENT REQUESTS ────────────────────────
 *
 * Three layers, from strongest to weakest:
 *
 *   * Migration 069 adds a unique index on (user_id, course_id) for valid rows
 *     and a BEFORE INSERT trigger that re-applies the rule. Once applied, a
 *     second insert fails with 23505 and the winner is returned.
 *   * Before 069 is applied, the database has no such index. Two requests that
 *     both pass the check may both insert. Each then re-reads the pair, and the
 *     request whose row is not the earliest marks ITS OWN row 'duplicate' — the
 *     status migration 019 created for exactly this — and returns the earliest.
 *     Both requests pick the same winner, so exactly one valid row survives.
 *     Only the row this request just created is ever modified; no existing
 *     certificate is touched.
 *   * Concurrent calls for the same pair on one server instance share a single
 *     in-flight promise, so a double click never even reaches the database twice.
 */

import { randomInt } from 'node:crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { createLogger } from '@/lib/logger'
import { logAuditEvent } from '@/lib/audit/log'
import { resolveCertificateEligibility } from '@/lib/learn/assessment'
import {
  certificateDenialMessage,
  type CertificateDenial,
} from '@/lib/certificates/eligibility'

const log = createLogger('certificates/issue')

export type IssueCertificateResult =
  | { ok: true; certificateId: string; certificateNumber: string; alreadyIssued: boolean }
  | { ok: false; error: string; reasons?: CertificateDenial[]; messages?: string[] }

const UNAVAILABLE = 'Le certificat n’a pas pu être délivré pour le moment. Réessayez dans quelques instants.'

/** XPC-YYYY-NNNNNN, the format every existing certificate carries. */
export function newCertificateNumber(now = new Date()): string {
  return `XPC-${now.getUTCFullYear()}-${randomInt(100000, 1000000)}`
}

interface CertRow { id: string; certificate_number: string }

/** The authoritative certificate of a pair: the earliest valid row. */
async function earliestValid(userId: string, courseId: string): Promise<{ row: CertRow | null; failed: boolean }> {
  const { data, error } = await createAdminClient()
    .from('certificates')
    .select('id, certificate_number')
    .eq('user_id', userId)
    .eq('course_id', courseId)
    .eq('status', 'valid')
    .order('issued_at', { ascending: true })
    .order('id', { ascending: true })
    .limit(1)
    .maybeSingle()
  if (error) {
    log.error({ err: error.message, code: error.code, courseId }, 'certificate lookup failed')
    return { row: null, failed: true }
  }
  return { row: (data as CertRow | null) ?? null, failed: false }
}

async function auditRefusal(userId: string, courseId: string, reasons: string[]) {
  await logAuditEvent({
    eventType:     'certificate.issuance_refused',
    actorType:     'self',
    actorId:       userId,
    subjectUserId: userId,
    method:        'learner_action',
    outcome:       'failure',
    reason:        reasons.join(','),
    metadata:      { courseId, reasons },
  })
}

/** What a client page may be told about a learner's certificate for a course. */
export type CertificateStatus =
  | { state: 'issued'; certificateId: string }
  | { state: 'eligible' | 'not_eligible' | 'signed_out' | 'unavailable'; messages: string[] }

/**
 * CX-RAPID-09 (CER-01) — read-only status for pages that cannot run the rule
 * themselves (the exam result is a client component). Writes nothing.
 */
export async function certificateStatusFor(p: {
  userId:    string
  courseId:  string
  hasAccess: boolean
}): Promise<CertificateStatus> {
  const existing = await earliestValid(p.userId, p.courseId)
  if (existing.failed) return { state: 'unavailable', messages: [certificateDenialMessage('lookup_failed')] }
  if (existing.row) return { state: 'issued', certificateId: existing.row.id }
  const verdict = await resolveCertificateEligibility(p.userId, p.courseId, { hasAccess: p.hasAccess })
  return { state: verdict.eligible ? 'eligible' : 'not_eligible', messages: verdict.messages }
}

const inFlight = new Map<string, Promise<IssueCertificateResult>>()

/**
 * Issue (or return) the learner's certificate for a course.
 *
 * `userId` and `hasAccess` come from the entitlement seam the caller already
 * consulted with the learner's own session, never from client input.
 */
export function issueCertificateFor(p: {
  userId:    string
  courseId:  string
  hasAccess: boolean
}): Promise<IssueCertificateResult> {
  const key = `${p.userId}:${p.courseId}`
  const pending = inFlight.get(key)
  if (pending) return pending
  const run = issueOnce(p).finally(() => inFlight.delete(key))
  inFlight.set(key, run)
  return run
}

async function issueOnce(p: { userId: string; courseId: string; hasAccess: boolean }): Promise<IssueCertificateResult> {
  const { userId, courseId, hasAccess } = p

  // ── 1. Idempotent: an existing valid certificate is the answer ──────────
  const existing = await earliestValid(userId, courseId)
  if (existing.failed) return { ok: false, error: UNAVAILABLE }
  if (existing.row) {
    return {
      ok: true,
      certificateId:     existing.row.id,
      certificateNumber: existing.row.certificate_number,
      alreadyIssued:     true,
    }
  }

  // ── 2. The rule, from server-side facts ─────────────────────────────────
  const verdict = await resolveCertificateEligibility(userId, courseId, { hasAccess })
  if (!verdict.eligible) {
    await auditRefusal(userId, courseId, verdict.reasons)
    return {
      ok: false,
      error:    verdict.reasons.includes('lookup_failed') ? UNAVAILABLE : 'Certificat non disponible.',
      reasons:  verdict.reasons,
      messages: verdict.messages,
    }
  }

  // ── 3. Write, with the service role ─────────────────────────────────────
  const admin = createAdminClient()
  let mine: CertRow | null = null
  for (let attempt = 0; attempt < 3 && !mine; attempt++) {
    const { data, error } = await admin
      .from('certificates')
      .insert({
        user_id:            userId,
        course_id:          courseId,
        certificate_number: newCertificateNumber(),
        status:             'valid',
      })
      .select('id, certificate_number')
      .single()

    if (!error) { mine = data as CertRow; break }

    if (error.code === '23505') {
      // Either the one-valid-certificate index (069) — a concurrent request
      // won, return its row — or a certificate-number collision: try again.
      const winner = await earliestValid(userId, courseId)
      if (winner.row) {
        return {
          ok: true,
          certificateId:     winner.row.id,
          certificateNumber: winner.row.certificate_number,
          alreadyIssued:     true,
        }
      }
      continue
    }

    if (error.code === 'P0001' && /certificate_not_eligible/.test(error.message ?? '')) {
      // Migration 069's trigger disagreed with the application. The database
      // is the stricter authority: refuse, and record that it happened.
      log.warn({ courseId, detail: error.details }, 'certificate refused by the database rule')
      await auditRefusal(userId, courseId, ['database_rule'])
      return {
        ok: false,
        error:    'Certificat non disponible.',
        reasons:  ['lookup_failed'],
        messages: [certificateDenialMessage('lookup_failed')],
      }
    }

    log.error({ err: error.message, code: error.code, courseId }, 'certificate insert failed')
    return { ok: false, error: UNAVAILABLE }
  }
  if (!mine) return { ok: false, error: UNAVAILABLE }

  // ── 4. Without 069: keep exactly one valid row per pair ─────────────────
  const winner = await earliestValid(userId, courseId)
  if (winner.row && winner.row.id !== mine.id) {
    // Only OUR row is ever modified.
    const { error: dupErr } = await admin
      .from('certificates')
      .update({ status: 'duplicate' })
      .eq('id', mine.id)
    if (dupErr) log.error({ err: dupErr.message, courseId }, 'could not mark a concurrent duplicate')
    else log.warn({ courseId }, 'concurrent issuance: kept the earliest certificate')
    return {
      ok: true,
      certificateId:     winner.row.id,
      certificateNumber: winner.row.certificate_number,
      alreadyIssued:     true,
    }
  }

  await logAuditEvent({
    eventType:     'certificate.issued',
    actorType:     'self',
    actorId:       userId,
    subjectUserId: userId,
    method:        'learner_action',
    outcome:       'success',
    metadata: {
      courseId,
      certificateId:     mine.id,
      certificateNumber: mine.certificate_number,
      bestExamPercent:   verdict.bestExamPercent,
      threshold:         verdict.threshold,
    },
  })

  return { ok: true, certificateId: mine.id, certificateNumber: mine.certificate_number, alreadyIssued: false }
}
