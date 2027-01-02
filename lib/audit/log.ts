import { createAdminClient } from '@/lib/supabase/admin'
import { createLogger } from '@/lib/logger'

const log = createLogger('audit')

/**
 * Identity audit trail (SEC-2 / F-3).
 *
 * Writes append-only records to public.audit_log via the service-role client.
 * Server-side only: it is imported exclusively from `'use server'` modules and
 * route handlers, and depends on createAdminClient(), which reads the
 * server-only SUPABASE_SERVICE_ROLE_KEY.
 *
 * NEVER pass passwords, tokens, session cookies, API keys or invitation secrets
 * in `metadata` or `reason` — audit records are readable by every platform admin
 * and are retained after the subject account is deleted.
 */

export type AuditEventType =
  | 'user.created'
  | 'user.deleted'
  | 'user.role_changed'
  | 'user.registration_blocked'
  // XPA-6A — public learner registration lifecycle. `event_type` is free text
  // in the table (no check constraint), so extending this union needs no
  // migration; the union exists to keep call sites honest.
  | 'user.registered'
  | 'user.email_verified'
  | 'user.verification_resent'
  | 'user.password_reset_requested'
  | 'user.password_recovery_opened'
  | 'user.legal_accepted'
  // XPA-6B — entitlement lifecycle. These are the ONLY events that change who
  // can read a course, so they are the first place to look when access is
  // disputed.
  | 'entitlement.granted'
  | 'entitlement.suspended'
  | 'entitlement.reinstated'
  | 'entitlement.revoked'
  | 'entitlement.cancelled'
  // ADM-04: a later end date on a live access. Metadata carries both dates.
  | 'entitlement.extended'
  // The whole payment list, with names and addresses, left as a file.
  | 'payments.exported'
  | 'entitlement.expired'
  // UAT-ACCESS-01 — the ACADEMIC record being initialised for a learner the
  // entitlement seam has already authorized. Deliberately named apart from the
  // entitlement events above: this one changes NOTHING about who can read a
  // course, and an investigator reading the log should be able to tell that at
  // a glance rather than by checking what `enrollments` means this month.
  | 'enrollment.initialized'
  // XPA-8 B-2.6 — a lesson completion that was REFUSED. Successes are not
  // audited: `lesson_progress` already records them and a finished course would
  // write ~17 rows of noise. A refusal is the one worth keeping — it is either
  // a learner whose access lapsed mid-course, or an account asserting progress
  // in a course it does not hold. This event changes nothing about access.
  | 'progress.completion_denied'
  // XPA-7 — organization structure and roster. NONE of these change who can
  // read a course: `has_course_access()` reads entitlements alone. They are
  // named apart from the entitlement events so an investigator can tell a
  // roster change from an access change without inspecting the metadata.
  | 'organization.created'
  | 'organization.member_invited'
  | 'organization.member_added'
  | 'organization.member_activated'
  | 'organization.member_removed'
  // XPA-8 F-5 — course PUBLICATION lifecycle. Publication decides whether a
  // course is DISCOVERABLE by the public; it decides nothing about ACCESS,
  // because `has_course_access()` has no `is_published` arm and an entitled
  // learner keeps a withdrawn course. Named apart from the entitlement events
  // for exactly that reason: an investigator must be able to tell a catalogue
  // change from an access change at a glance.
  //
  // They exist because three re-publications of withdrawn courses had to be
  // attributed forensically from `updated_at`, and the actor could never be
  // established. Only TRANSITIONS are recorded — a save that leaves publication
  // unchanged is not a publication event, and logging it would bury the ones
  // that are. See lib/admin/publication-audit.ts.
  | 'course.published'
  | 'course.unpublished'
  // XP-PAYTECH-04 — operator reconciliation of PayTech payments. Neither grants
  // access by itself: "verification requested" asks the provider, and only a
  // provider-confirmed payment completes (through 062); "manually closed"
  // records an operator's attestation that an attempt was NOT paid, which
  // grants nothing and only frees the learner to try again.
  | 'payment.verification_requested'
  | 'payment.manual_close_attested'
  | 'payment.manually_closed'
  // XP-PAYTECH-05 — a decision on a payment exception that the database REFUSED.
  // Accepted decisions are audited by migration 064 in the same transaction, as
  // `payment.exception_*`. None of them grants access or moves money.
  | 'payment.exception_decision_refused'
  // A sweep that stops cannot report itself, so each finished run leaves this row, and
  // the admin page warns when the last one is too old. Counts only.
  | 'payment.reconciliation_sweep_finished'
  // CX-RAPID-09 (ADM-17) — an operator re-sent a stored contact or quote request that
  // the provider had not accepted. It concerns mail only: no access, no payment.
  | 'prospect.request_resent'
  // CX-RAPID-09 — certificate issuance by the learner's explicit action. A
  // refusal records the rule's reasons; neither event changes course access.
  // An administrator's override is audited by migration 069 in the database.
  | 'certificate.issued'
  | 'certificate.issuance_refused'
  // Company orders. Migration 071 records every step in enterprise_license_events,
  // and writes `payment_recorded` / `payment_reversed` here in the same transaction
  // as the change; the application writes the refusals and the other steps.
  | 'enterprise.order_created'
  | 'enterprise.order_cancelled'
  | 'enterprise.billing_updated'
  | 'enterprise.payment_recorded'
  | 'enterprise.payment_record_refused'
  | 'enterprise.payment_reversed'
  | 'enterprise.payment_reversal_refused'
  | 'enterprise.import_previewed'
  | 'enterprise.import_committed'
  | 'enterprise.license_transferred'
  | 'enterprise.license_transfer_refused'
  | 'enterprise.licenses_expired'
  | 'enterprise.followup_exported'
  // QUI-14 — extra final-exam tries. Migration 072 writes the success in the
  // same transaction as the grant; the application writes refusals only.
  | 'assessment.attempts_granted'

export type AuditActorType = 'admin' | 'self' | 'system' | 'anonymous'
export type AuditOutcome   = 'success' | 'failure'

export interface AuditEvent {
  eventType:     AuditEventType
  actorType:     AuditActorType
  actorId?:      string | null
  actorEmail?:   string | null
  subjectUserId?: string | null
  subjectEmail?: string | null
  /** How the action was performed, e.g. 'admin_panel', 'self_signup', 'api'. */
  method?:       string | null
  invitationId?: string | null
  outcome:       AuditOutcome
  /** Human-readable failure reason. Must not contain secrets. */
  reason?:       string | null
  ip?:           string | null
  userAgent?:    string | null
  metadata?:     Record<string, unknown>
}

/**
 * Record an identity event. Never throws: a failure to audit must not break the
 * user-facing action, but it is always logged at error level so the gap is
 * visible in runtime logs. Says whether the row was written, for the one action
 * that rests on it.
 */
export async function logAuditEvent(event: AuditEvent): Promise<boolean> {
  try {
    const admin = createAdminClient()
    const { error } = await admin.from('audit_log').insert({
      event_type:      event.eventType,
      actor_type:      event.actorType,
      actor_id:        event.actorId        ?? null,
      actor_email:     event.actorEmail     ?? null,
      subject_user_id: event.subjectUserId  ?? null,
      subject_email:   event.subjectEmail   ?? null,
      method:          event.method         ?? null,
      invitation_id:   event.invitationId   ?? null,
      outcome:         event.outcome,
      reason:          event.reason         ?? null,
      ip:              event.ip             ?? null,
      user_agent:      event.userAgent      ?? null,
      metadata:        event.metadata       ?? {},
    })

    if (error) {
      // Most likely cause: migration 027 not yet applied.
      log.error(
        { eventType: event.eventType, outcome: event.outcome, error: error.message },
        'Failed to write audit_log record'
      )
      return false
    }
    return true
  } catch (e) {
    log.error(
      { eventType: event.eventType, error: (e as Error).message },
      'Unexpected failure writing audit_log record'
    )
    return false
  }
}

/**
 * When an event last succeeded, for an operator's page. Through the service role only:
 * no browser role reads this table. `readable: false` means it could not be told, which
 * is not the same as "never". Never throws.
 */
export async function lastSuccessfulAuditEventAt(
  eventType: AuditEventType,
): Promise<{ readonly readable: boolean; readonly at: string | null }> {
  try {
    const { data, error } = await createAdminClient()
      .from('audit_log')
      .select('created_at')
      .eq('event_type', eventType)
      .eq('outcome', 'success')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()
    if (error) return { readable: false, at: null }
    const at = (data as { created_at?: unknown } | null)?.created_at
    return { readable: true, at: at === null || at === undefined ? null : String(at) }
  } catch {
    return { readable: false, at: null }
  }
}

export interface AccessExtension {
  id: string | number
  created_at: string
  actor_email: string | null
  reason: string | null
  metadata: { entitlementId?: string; newExpiresAt?: string } | null
}

/**
 * The extensions of these accesses, newest first, for the history of a company
 * order. Null when they cannot be read. Callers show it to administrators only.
 */
export async function readAccessExtensions(accessIds: string[], holderIds: string[]): Promise<AccessExtension[] | null> {
  if (accessIds.length === 0 || holderIds.length === 0) return []
  const { data, error } = await createAdminClient()
    .from('audit_log')
    .select('id, created_at, actor_email, reason, metadata')
    .eq('event_type', 'entitlement.extended')
    .eq('outcome', 'success')
    .in('subject_user_id', holderIds.slice(0, 200))
    .order('created_at', { ascending: false })
    .limit(200)
  if (error) return null
  return ((data ?? []) as AccessExtension[]).filter(x => accessIds.includes(x.metadata?.entitlementId ?? ''))
}
