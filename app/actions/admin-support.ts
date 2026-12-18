'use server'
/**
 * Admin support actions — CX-RAPID-09.
 *
 * QUI-14: after three failed attempts at a final exam the learner is told to
 * contact us. This is what the administrator does next: allow N more attempts
 * at THAT exam for THAT learner, with a reason. Same pipeline as every other
 * privileged action here: platform-admin authorization → validation → rate
 * limit → write as service_role → audit.
 *
 * ── THE INVARIANT ─────────────────────────────────────────────────────────
 * Nothing here deletes or edits an attempt or a score. They are the evidence of
 * what the learner sat. A grant only raises the ceiling, and the database
 * function behind it (migration 072) can do nothing else.
 */
import { z } from 'zod'
import { headers } from 'next/headers'
import { revalidatePath } from 'next/cache'
import { requirePlatformAdmin } from '@/lib/auth/session'
import { createAdminClient } from '@/lib/supabase/admin'
import { rateLimitDb } from '@/lib/rate-limit'
import { logAuditEvent } from '@/lib/audit/log'
import { UuidSchema } from '@/lib/validation/schemas'
import { isMissingFunction } from '@/lib/supabase/missing-object'
import { createLogger } from '@/lib/logger'

const log = createLogger('actions/admin-support')

// Unblocking is a support gesture, a handful a day at most. Tight enough to
// bound a compromised admin session.
const GRANT_LIMIT = { limit: 30, windowMs: 60 * 60 * 1000 }

const GrantSchema = z.object({
  userId:        UuidSchema,
  quizId:        UuidSchema,
  extraAttempts: z.coerce.number().int().min(1).max(3),
  reason:        z.string().trim().min(5).max(500),
})

export interface AdminSupportResult {
  ok:      boolean
  message: string
}

/** The database refusals of admin_grant_quiz_attempts(), in words an administrator can act on. */
const REFUSALS: Record<string, string> = {
  attempt_grant_not_final_exam:    "Ce quiz n'est pas un examen final : ses tentatives ne sont pas limitées.",
  attempt_grant_quiz_not_found:    'Examen introuvable.',
  attempt_grant_learner_not_found: 'Apprenant introuvable.',
  attempt_grant_actor_not_admin:   "Votre compte administrateur n'est pas actif. Rien n'a été modifié.",
  attempt_grant_count_invalid:     'Nombre de tentatives invalide (1 à 3).',
  attempt_grant_reason_required:   'Indiquez un motif (5 caractères minimum).',
}

// Not exported: a 'use server' module may export async functions only.
const NOT_ENABLED_MESSAGE =
  "Le déblocage des tentatives n'est pas encore activé (migration 072 non appliquée). Rien n'a été modifié."

async function actorContext() {
  const h = await headers()
  return {
    ip: h.get('x-forwarded-for')?.split(',')[0].trim() ?? h.get('x-real-ip') ?? 'unknown',
    userAgent: (h.get('user-agent') ?? '').slice(0, 256),
  }
}

/** Allow a learner 1 to 3 more attempts at one final exam. Never deletes an attempt. */
export async function grantFinalExamAttempts(input: unknown): Promise<AdminSupportResult> {
  const admin = await requirePlatformAdmin()
  const { ip, userAgent } = await actorContext()

  const raw = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>
  const subject = typeof raw.userId === 'string' && UuidSchema.safeParse(raw.userId).success ? raw.userId : null

  const audit = (outcome: 'success' | 'failure', reason: string | null, metadata: Record<string, unknown>) =>
    logAuditEvent({
      eventType:     'assessment.attempts_granted',
      actorType:     'admin',
      actorId:       admin.id,
      actorEmail:    admin.email,
      subjectUserId: subject,
      method:        'admin_panel',
      outcome,
      reason,
      ip, userAgent,
      metadata,
    })

  const parsed = GrantSchema.safeParse(input)
  if (!parsed.success) {
    await audit('failure', 'invalid input', { quizId: typeof raw.quizId === 'string' ? raw.quizId.slice(0, 64) : null })
    const reasonIssue = parsed.error.issues.some(i => i.path[0] === 'reason')
    return { ok: false, message: reasonIssue ? REFUSALS.attempt_grant_reason_required : 'Demande invalide.' }
  }
  const { userId, quizId, extraAttempts, reason } = parsed.data

  const rl = await rateLimitDb(`attempt-grant:${admin.id}`, GRANT_LIMIT)
  if (!rl.success) {
    await audit('failure', 'rate limit exceeded', { quizId, extraAttempts })
    return { ok: false, message: 'Trop de demandes. Réessayez dans quelques minutes.' }
  }

  // The administrator is the verified session's, never the form's; the database
  // re-checks that this profile is an active platform administrator.
  const { data, error } = await createAdminClient().rpc('admin_grant_quiz_attempts', {
    p_user_id:     userId,
    p_quiz_id:     quizId,
    p_extra:       extraAttempts,
    p_reason:      reason,
    p_actor_id:    admin.id,
    p_actor_email: admin.email ?? null,
  })

  if (error) {
    if (isMissingFunction(error)) {
      await audit('failure', 'migration 072 not applied', { quizId, extraAttempts })
      return { ok: false, message: NOT_ENABLED_MESSAGE }
    }
    const text = `${(error as { message?: string }).message ?? ''}`
    const code = Object.keys(REFUSALS).find(k => text.includes(k))
    log.warn({ quizId, code: code ?? 'unexpected' }, 'attempt grant refused')
    await audit('failure', code ?? 'database error', { quizId, extraAttempts })
    return { ok: false, message: code ? REFUSALS[code] : "Le déblocage n'a pas pu être enregistré. Rien n'a été modifié." }
  }

  const result = (data ?? {}) as { grantId?: string; totalExtra?: number }
  await audit('success', reason, {
    quizId,
    extraAttempts,
    grantId:            result.grantId ?? null,
    totalExtraAttempts: result.totalExtra ?? null,
    // Stated so an investigator does not have to infer it: nothing was deleted.
    attemptsPreserved:  true,
  })

  revalidatePath(`/admin/users/${userId}`)
  return {
    ok: true,
    message: `${extraAttempts} tentative${extraAttempts > 1 ? 's' : ''} supplémentaire${extraAttempts > 1 ? 's' : ''} accordée${extraAttempts > 1 ? 's' : ''}. Les tentatives et les scores précédents sont conservés.`,
  }
}
