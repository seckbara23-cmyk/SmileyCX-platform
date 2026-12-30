/**
 * The resume point: reading `lesson_opens` (migration 070), and the address the
 * player reports to.
 *
 * Null means « unknown »: the table is not there yet, or the read failed. Every
 * reader then does what it did before openings were recorded, and resumes at the
 * first incomplete lesson (lib/learn/resume.ts). It is never an empty history.
 */
import type { LessonOpenRow } from '@/lib/learn/resume'

/** The columns a learner-facing reader needs. Own rows only (RLS). */
export const LESSON_OPENS_COLUMNS = 'lesson_id, course_id, last_opened_at, last_position_seconds'

export const LESSON_OPENS_ENDPOINT = '/api/learn/lesson-opens'

export function lessonOpensFromResult(
  result: { data: unknown; error?: unknown } | null | undefined,
): LessonOpenRow[] | null {
  if (!result || result.error || !Array.isArray(result.data)) return null
  return result.data as LessonOpenRow[]
}
