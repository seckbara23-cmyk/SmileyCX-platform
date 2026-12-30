'use server'
/**
 * QUI-14 — more tries at a final exam, for one learner.
 *
 * After three failed tries the learner is told to contact us. This is what the
 * administrator does next: allow 1 to 3 more tries at THAT exam for THAT
 * learner, with a reason. Same steps as every other privileged action:
 * administrator check, validation, rate limit, write as service_role, audit.
 *
 * Nothing here deletes or edits an attempt or a score: they are the evidence of
 * what was sat. A grant only raises the ceiling, and the database function
 * behind it (migration 072) can do nothing else. That function also writes the
 * audit entry, in the same transaction, so no grant exists without one; this
 * file records the refusals.
 */
import { z } from 'zod'
import { headers } from 'next/headers'
import { revalidatePath } from 'next/cache'
import { requirePlatformAdmin } from '@/lib/auth/session'
import { createAdminClient } from '@/lib/supabase/admin'
import { isMissingObject } from '@/lib/supabase/missing-object'
import { rateLimitDb } from '@/lib/rate-limit'
import { logAuditEvent } from '@/lib/audit/log'
import { UuidSchema } from '@/lib/validation/schemas'
import { createLogger } from '@/lib/logger'

const log = createLogger('actions/admin-support')

// A support gesture, a handful a day. Tight enough to bound a stolen session.
const GRANT_LIMIT = { limit: 30, windowMs: 60 * 60 * 1000 }

const GrantSchema = z.object({
  userId:        UuidSchema,
  quizId:        UuidSchema,
  extraAttempts: z.number().int().min(1).max(3),
  reason:        z.string().trim().min(5).max(500),
})

export interface AdminSupportResult { ok: boolean; message: string }

/** The database's refusals, in words an administrator can act on. */
const REFUSALS: Record<string, string> = {
  attempt_grant_not_final_exam:    "Ce quiz n'est pas un examen final : ses tentatives ne sont pas limitées.",
  attempt_grant_quiz_not_found:    'Examen introuvable.',
  attempt_grant_learner_not_found: 'Apprenant introuvable.',
  attempt_grant_actor_not_admin:   "Votre compte administrateur n'est pas actif. Rien n'a été modifié.",
  attempt_grant_count_invalid:     'Nombre de tentatives invalide (1 à 3).',
  attempt_grant_reason_required:   'Indiquez un motif (5 à 500 caractères).',
  attempt_grant_duplicate:         "Cette même décision vient d'être enregistrée. Rechargez la page pour la voir.",
}

const NOT_ENABLED = "Le déblocage des tentatives n'est pas encore activé. Rien n'a été modifié."

/** Allow a learner 1 to 3 more tries at one final exam. Never deletes an attempt. */
export async function grantFinalExamAttempts(input: unknown): Promise<AdminSupportResult> {
  const admin = await requirePlatformAdmin()

  const h         = await headers()
  const ip        = h.get('x-forwarded-for')?.split(',')[0].trim() ?? h.get('x-real-ip') ?? 'unknown'
  const userAgent = (h.get('user-agent') ?? '').slice(0, 256)

  const raw     = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const subject = UuidSchema.safeParse(raw.userId)

  const refuse = async (message: string, why: string, metadata: Record<string, unknown> = {}): Promise<AdminSupportResult> => {
    await logAuditEvent({
      eventType:     'assessment.attempts_granted',
      actorType:     'admin',
      actorId:       admin.id,
      actorEmail:    admin.email,
      subjectUserId: subject.success ? subject.data : null,
      method:        'admin_panel',
      outcome:       'failure',
      reason:        why,
      ip, userAgent, metadata,
    })
    return { ok: false, message }
  }

  const parsed = GrantSchema.safeParse(input)
  if (!parsed.success) {
    const field = parsed.error.issues[0]?.path[0]
    return refuse(
      field === 'reason' ? REFUSALS.attempt_grant_reason_required
        : field === 'extraAttempts' ? REFUSALS.attempt_grant_count_invalid
        : 'Demande invalide.',
      'invalid input')
  }
  const { userId, quizId, extraAttempts, reason } = parsed.data
  const asked = { quizId, extraAttempts }

  const rl = await rateLimitDb(`attempt-grant:${admin.id}`, GRANT_LIMIT)
  if (!rl.success) return refuse('Trop de demandes. Réessayez dans quelques minutes.', 'rate limit exceeded', asked)

  // The administrator is the verified session's, never the form's, and the
  // database checks again that this profile is an active administrator.
  const { error } = await createAdminClient().rpc('admin_grant_quiz_attempts', {
    p_user_id:     userId,
    p_quiz_id:     quizId,
    p_extra:       extraAttempts,
    p_reason:      reason,
    p_actor_id:    admin.id,
    p_actor_email: admin.email ?? null,
    p_ip:          ip,
    p_user_agent:  userAgent,
  })

  if (error) {
    if (isMissingObject(error)) return refuse(NOT_ENABLED, 'not enabled', asked)
    const code = Object.keys(REFUSALS).find(k => `${error.message ?? ''}`.includes(k))
    log.warn({ quizId, code: code ?? error.code ?? 'unexpected' }, 'attempt grant refused')
    return refuse(
      code ? REFUSALS[code] : "Le déblocage n'a pas pu être confirmé. Rechargez la page avant de recommencer.",
      code ?? 'database error', asked)
  }

  revalidatePath(`/admin/users/${userId}`)
  const s = extraAttempts > 1 ? 's' : ''
  return {
    ok: true,
    message: `${extraAttempts} tentative${s} supplémentaire${s} accordée${s}. Les tentatives et les scores précédents sont conservés.`,
  }
}
