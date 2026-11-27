'use server'
/**
 * CX-RAPID-09 S2-17 — the lesson player reports where the learner is.
 *
 * Two calls, both fire-and-forget from the player's point of view:
 *
 *   recordLessonOpen      when a lesson is shown. Returns the position saved
 *                         for that lesson earlier, so the player can resume.
 *   recordLessonPosition  every ~15 s of playback, on pause and on leave.
 *
 * Neither decides anything. Both go through `record_lesson_open()` (migration
 * 070), which runs as the learner's own session, takes the learner from
 * `auth.uid()`, derives the course from the lesson and asks `has_course_access()`
 * — the existing access seam — before it writes. A caller without access writes
 * nothing. The input is validated here so a malformed payload never reaches the
 * database.
 *
 * Until 070 is applied the function does not exist; both calls then return
 * `{ ok: false }` silently. They never throw: the player must not be able to
 * notice that tracking failed.
 */
import { z } from 'zod'
import { createClient } from '@/lib/supabase/server'
import { createLogger } from '@/lib/logger'
import { UuidSchema } from '@/lib/validation/schemas'
import { isMissingObjectError } from '@/lib/learn/lesson-opens'

const log = createLogger('actions/lesson-opens')

/** A day of video is far beyond any lesson; the database clamps to the same bound. */
const PositionSchema = z.number().finite().min(0).max(86_400)

export interface LessonOpenResult {
  ok: boolean
  /** The position (seconds) saved for this lesson before this opening. */
  resumeAt?: number
}

async function callRecord(lessonId: string, position: number | null): Promise<{ ok: boolean; previous?: number }> {
  try {
    const supabase = await createClient()
    const { data, error } = await supabase.rpc('record_lesson_open', {
      p_lesson_id:        lessonId,
      p_position_seconds: position,
    })
    if (error) {
      // 070 not applied yet: an expected, silent state. 42501 is an anonymous
      // caller, whom the player never tracks; anything else is worth a line.
      if (!isMissingObjectError(error) && error.code !== '42501') {
        log.warn({ code: error.code, lessonId }, 'record_lesson_open failed')
      }
      return { ok: false }
    }
    // Null means refused: no session, no access, or an unknown lesson.
    if (data === null || data === undefined) return { ok: false }
    return { ok: true, previous: typeof data === 'number' ? data : Number(data) || 0 }
  } catch (err) {
    log.warn({ err: (err as Error).message, lessonId }, 'record_lesson_open threw')
    return { ok: false }
  }
}

/** Record that the current learner opened a lesson. */
export async function recordLessonOpen(lessonId: string): Promise<LessonOpenResult> {
  const parsed = UuidSchema.safeParse(lessonId)
  if (!parsed.success) return { ok: false }

  const r = await callRecord(parsed.data, null)
  if (!r.ok) return { ok: false }
  return r.previous && r.previous > 0 ? { ok: true, resumeAt: r.previous } : { ok: true }
}

/** Save the current learner's video position in a lesson. */
export async function recordLessonPosition(lessonId: string, positionSeconds: number): Promise<{ ok: boolean }> {
  const id  = UuidSchema.safeParse(lessonId)
  const pos = PositionSchema.safeParse(positionSeconds)
  if (!id.success || !pos.success) return { ok: false }

  const r = await callRecord(id.data, Math.floor(pos.data))
  return { ok: r.ok }
}
