/**
 * The player reports the lesson it shows, and where the video was left.
 *
 *   { lessonId }            the lesson was opened; answers the position saved
 *                           earlier, so the player can resume there
 *   { lessonId, position }  the video is at `position` seconds
 *
 * ── WHY A ROUTE AND NOT A SERVER ACTION ───────────────────────────────────
 *
 * Next sends server actions one at a time. A position save would then stand in
 * front of the completion of a lesson and of the access check of the next one,
 * and a slow one would hold the lesson itself. A plain request travels beside
 * them, and with `keepalive` it also survives the page being closed.
 *
 * ── AUTHORITY ─────────────────────────────────────────────────────────────
 *
 * None here. `record_lesson_open()` (migration 070) runs under the learner's own
 * session: it takes the learner from `auth.uid()`, derives the course from the
 * lesson and asks `has_course_access()` before writing. It never touches
 * progress.
 *
 * Always 200 with `ok`: the player ignores a failure, and `enabled: false` tells
 * it to stop asking because the migration is not applied.
 */
import { NextResponse, type NextRequest } from 'next/server'
import { z } from 'zod'
import { createClient } from '@/lib/supabase/server'
import { createLogger } from '@/lib/logger'
import { isMissingObject } from '@/lib/supabase/missing-object'
import { UuidSchema } from '@/lib/validation/schemas'

export const dynamic = 'force-dynamic'

const log = createLogger('api/lesson-opens')

const MAX_BODY_CHARS = 256
const BodySchema = z.object({
  lessonId: UuidSchema,
  position: z.number().finite().min(0).max(86_400).optional(),
})

const answer = (body: { ok: boolean; resumeAt?: number; enabled?: false }, status = 200) =>
  NextResponse.json(body, { status, headers: { 'Cache-Control': 'no-store' } })

export async function POST(req: NextRequest) {
  // JSON only: a form on another site cannot send it.
  if (!/^application\/json\b/i.test(req.headers.get('content-type') ?? '')) return answer({ ok: false }, 415)

  let body: unknown
  try {
    const text = await req.text()
    if (text.length > MAX_BODY_CHARS) return answer({ ok: false }, 413)
    body = JSON.parse(text)
  } catch {
    return answer({ ok: false }, 400)
  }
  const parsed = BodySchema.safeParse(body)
  if (!parsed.success) return answer({ ok: false }, 400)
  const { lessonId, position } = parsed.data

  try {
    const supabase = await createClient()
    const { data, error } = await supabase.rpc('record_lesson_open', {
      p_lesson_id:        lessonId,
      p_position_seconds: position === undefined ? null : Math.floor(position),
    })
    if (error) {
      if (isMissingObject(error)) return answer({ ok: false, enabled: false })
      // 42501 is a caller without a session: nothing to record.
      if (error.code !== '42501') log.warn({ code: error.code, lessonId }, 'record_lesson_open failed')
      return answer({ ok: false })
    }
    // Null means refused: no session, no access, or an unknown lesson.
    if (typeof data !== 'number') return answer({ ok: false })
    return answer(position === undefined && data > 0 ? { ok: true, resumeAt: data } : { ok: true })
  } catch (e) {
    log.warn({ err: (e as Error).message, lessonId }, 'record_lesson_open threw')
    return answer({ ok: false })
  }
}
