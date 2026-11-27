/**
 * CX-RAPID-09 S2-17 — reading `lesson_opens` safely before migration 070 exists.
 *
 * Every reader of the table must survive its absence: production has
 * migrations up to 067, and 070 is applied only on the owner's authorization.
 * Until then a read returns an error, and that error means "no opening known",
 * never "something is broken" — the resume rule falls back to the ordered
 * first incomplete lesson (lib/learn/resume.ts).
 */
import type { LessonOpenRow } from '@/lib/learn/resume'

/** The columns a learner-facing reader needs. Own rows only (RLS). */
export const LESSON_OPENS_COLUMNS = 'lesson_id, course_id, last_opened_at, last_position_seconds'

/**
 * Error codes that mean "the table or function is not there yet":
 *   42P01     undefined_table (Postgres)
 *   42883     undefined_function (Postgres)
 *   PGRST205  table not found in the schema cache (PostgREST)
 *   PGRST202  function not found in the schema cache (PostgREST)
 */
const MISSING = new Set(['42P01', '42883', 'PGRST205', 'PGRST202'])

export function isMissingObjectError(error: { code?: string | null } | null | undefined): boolean {
  return !!error && !!error.code && MISSING.has(error.code)
}

/**
 * Normalise a `lesson_opens` read result. Null means "unknown" — table absent,
 * read refused or failed — and every consumer must treat it as "no opening
 * known" rather than as an empty history it can reason from.
 */
export function lessonOpensFromResult(
  result: { data: unknown; error?: { code?: string | null } | null } | null | undefined,
): LessonOpenRow[] | null {
  if (!result || result.error || !Array.isArray(result.data)) return null
  return result.data as LessonOpenRow[]
}
