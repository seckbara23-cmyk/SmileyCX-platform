'use client'
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { LESSON_OPENS_ENDPOINT } from '@/lib/learn/lesson-opens'

/**
 * S2-17 — the player's half of the resume point.
 *
 *   - On showing a lesson: report the opening, and resume the video where the
 *     learner left it, on any device (the position is kept on the server).
 *   - While playing: save the position every SAVE_EVERY_MS, on pause, and when
 *     the learner leaves (another lesson, hidden tab, closed page).
 *
 * Nothing waits for it. The player renders and plays without an answer, and a
 * failed or refused report is ignored. When the server says recording is not
 * enabled, nothing more is sent until the page is reloaded.
 *
 * Positions come from what the player last OBSERVED for this lesson, not from
 * the video element at save time: moving to the next lesson replaces the
 * element, and reading it then would file the new video's 0:00 under the lesson
 * just left.
 */
export const SAVE_EVERY_MS = 30_000
/** Below this the learner has not really started: not saved, and still resumable. */
const STARTED_AFTER_S = 2
/** This close to the end there is nothing left to resume: the video starts over. */
const END_MARGIN_S    = 10
const MIN_RESUME_S    = 5

/** The server said migration 070 is not applied: stop asking until a reload. */
let enabledOnServer = true
/** Tests only: a module-level answer would leak from one case to the next. */
export function forgetServerAnswer() { enabledOnServer = true }

interface Reply { ok?: boolean; resumeAt?: number; enabled?: boolean }

async function report(body: { lessonId: string; position?: number }): Promise<Reply | null> {
  if (!enabledOnServer) return null
  try {
    const res = await fetch(LESSON_OPENS_ENDPOINT, {
      method:      'POST',
      headers:     { 'content-type': 'application/json' },
      body:        JSON.stringify(body),
      credentials: 'same-origin',
      keepalive:   true, // the last position still leaves when the page closes
    })
    const reply = await res.json() as Reply
    if (reply?.enabled === false) enabledOnServer = false
    return reply
  } catch {
    return null
  }
}

interface Options {
  lessonId: string | null
  /** Only signed-in learners are recorded; anonymous browsing records nothing. */
  enabled:  boolean
  videoRef: RefObject<HTMLVideoElement | null>
}

export interface LessonOpenTracking {
  /** Where the video was resumed, for the « Lecture reprise à … » notice. */
  resumedAt: number | null
  /** Back to 0:00 after a resume. */
  restart: () => void
  onLoadedMetadata: () => void
  onTimeUpdate: () => void
  onPause: () => void
}

export function useLessonOpenTracking({ lessonId, enabled, videoRef }: Options): LessonOpenTracking {
  const [resumedAt, setResumedAt] = useState<number | null>(null)
  const pendingResume = useRef<number | null>(null)
  const active        = useRef<string | null>(null)
  /** Last position seen for the active lesson (-1: none), and the last one sent. */
  const observed      = useRef(-1)
  const sent          = useRef({ pos: -1, at: 0 })

  const flush = useCallback((force: boolean) => {
    const id  = active.current
    const pos = observed.current
    if (!id || pos < 0 || sent.current.pos === pos) return
    const now = Date.now()
    if (!force && now - sent.current.at < SAVE_EVERY_MS) return
    sent.current = { pos, at: now }
    void report({ lessonId: id, position: pos })
  }, [])

  const observe = useCallback(() => {
    const v = videoRef.current
    // A resume not applied yet: the video is at 0:00 only because it is still
    // loading, and saving that would erase the position it is about to restore.
    if (!active.current || !v || pendingResume.current !== null) return
    const pos = v.currentTime
    if (!Number.isFinite(pos) || pos <= STARTED_AFTER_S) return
    const d = v.duration
    observed.current = Number.isFinite(d) && d > 0 && pos >= d - END_MARGIN_S ? 0 : Math.floor(pos)
  }, [videoRef])

  const applyResume = useCallback(() => {
    const target = pendingResume.current
    const v = videoRef.current
    if (target === null || !v || v.readyState < 1) return // wait for the metadata
    pendingResume.current = null
    if (v.currentTime > STARTED_AFTER_S) return           // already watching
    const d = v.duration
    if (Number.isFinite(d) && d > 0 && target >= d - END_MARGIN_S) return
    try { v.currentTime = target } catch { return }
    sent.current = { pos: target, at: Date.now() }
    setResumedAt(target)
  }, [videoRef])

  useEffect(() => {
    setResumedAt(null)
    pendingResume.current = null
    active.current = enabled && lessonId ? lessonId : null
    if (!active.current) return

    const id = active.current
    observed.current = -1
    sent.current     = { pos: -1, at: Date.now() }
    let live = true
    void report({ lessonId: id }).then(r => {
      if (!live || !r?.ok || typeof r.resumeAt !== 'number' || r.resumeAt < MIN_RESUME_S) return
      pendingResume.current = r.resumeAt
      applyResume()
    })

    const leave  = () => { observe(); flush(true) }
    const onHide = () => { if (document.visibilityState === 'hidden') leave() }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', leave)
    return () => {
      live = false
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', leave)
      flush(true) // the last OBSERVED position of the lesson being left
      active.current = null
    }
  }, [lessonId, enabled, applyResume, flush, observe])

  return {
    resumedAt,
    restart: () => {
      const v = videoRef.current
      if (v) { try { v.currentTime = 0 } catch {} }
      setResumedAt(null)
    },
    onLoadedMetadata: applyResume,
    onTimeUpdate: () => { observe(); flush(false) },
    onPause:      () => { observe(); flush(true) },
  }
}
