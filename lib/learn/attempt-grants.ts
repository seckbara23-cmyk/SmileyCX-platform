import 'server-only'
/**
 * QUI-14 — final-exam tries an administrator added (migration 072).
 *
 * The budget of a final exam is FINAL_EXAM_MAX_ATTEMPTS plus what was granted
 * to THIS learner for THIS exam. A grant only raises the budget: no attempt and
 * no score is ever deleted, because they are the evidence of what was sat.
 *
 * While 072 is not applied, no grant can exist: a missing table reads as 0 and
 * the budget is exactly what it was. Any OTHER error returns null (unknown), so
 * the caller decides knowingly and nobody gets a try that was not granted.
 */
import { createAdminClient } from '@/lib/supabase/admin'
import { isMissingObject } from '@/lib/supabase/missing-object'
import { createLogger } from '@/lib/logger'

const log = createLogger('learn/attempt-grants')

/** Tries granted on top of the base budget: 0 when none (or 072 absent), null on failure. */
export async function grantedExamAttempts(userId: string, quizId: string): Promise<number | null> {
  try {
    const { data, error } = await createAdminClient()
      .from('quiz_attempt_grants')
      .select('extra_attempts')
      .eq('user_id', userId)
      .eq('quiz_id', quizId)

    if (!error) return sumGranted(data)
    if (isMissingObject(error)) return 0
    log.error({ code: error.code, userId, quizId }, 'attempt grant lookup failed')
  } catch {
    log.error({ userId, quizId }, 'attempt grant lookup failed')
  }
  return null
}

/** Sum of `extra_attempts`, ignoring anything that is not a positive whole number. */
export function sumGranted(rows: unknown): number {
  if (!Array.isArray(rows)) return 0
  let total = 0
  for (const r of rows) {
    const n = Number((r as { extra_attempts?: unknown } | null)?.extra_attempts)
    if (Number.isInteger(n) && n > 0) total += n
  }
  return total
}
