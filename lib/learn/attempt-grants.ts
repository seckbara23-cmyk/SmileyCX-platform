import 'server-only'
/**
 * Administrator-granted final-exam attempts — CX-RAPID-09 QUI-14, migration 072.
 *
 * The budget of a final exam is FINAL_EXAM_MAX_ATTEMPTS plus what an
 * administrator has granted to THIS learner for THIS exam. A grant only ever
 * raises the budget: no attempt and no score is deleted, because they are the
 * evidence of what was sat.
 *
 * ── WHILE 072 IS NOT APPLIED ──────────────────────────────────────────────
 * A missing table reads as 0 granted: the budget is exactly what it was before
 * the migration. Any OTHER error returns null and the caller refuses, so a
 * database that cannot answer never hands out an attempt nobody granted.
 */
import { createAdminClient } from '@/lib/supabase/admin'
import { isMissingRelation } from '@/lib/supabase/missing-object'
import { createLogger } from '@/lib/logger'

const log = createLogger('learn/attempt-grants')

/** Attempts granted on top of the base budget, 0 when none (or 072 absent), null on failure. */
export async function grantedExamAttempts(userId: string, quizId: string): Promise<number | null> {
  const { data, error } = await createAdminClient()
    .from('quiz_attempt_grants')
    .select('extra_attempts')
    .eq('user_id', userId)
    .eq('quiz_id', quizId)

  if (error) {
    if (isMissingRelation(error)) return 0 // migration 072 not applied: no grant can exist
    log.error({ err: (error as { message?: string }).message, userId, quizId }, 'attempt grant lookup failed')
    return null
  }
  return sumGranted(data)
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
