'use client'
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'
import { recordLessonOpen, recordLessonPosition } from '@/app/actions/lesson-opens'

/**
 * CX-RAPID-09 S2-17 — the player's half of the resume point.
 *
 *   - On showing a lesson: record the opening, and resume the video where the
 *     learner left it last time (on any device: the position is server-side).
 *   - While playing: save the position every SAVE_EVERY_MS, on pause, and when
 *     the learner leaves (another lesson, tab hidden, page closed).
 *
 * Everything is fire-and-forget. Nothing here awaits before the player renders
 * or plays, a failed call is swallowed, and when migration 070 is absent every
 * call is a silent no-op on the server. Tracking cannot block a lesson.
 *
 * Positions are taken from what the player last OBSERVED for this lesson, not
 * read from the video element at save time: when the learner moves to the next
 * lesson the element is replaced, and reading it then would save the NEW
 * video's 0:00 against the lesson just left.
 *
 * Resuming is conservative: it never moves a video the learner has already
 * started watching (past RESUME_IF_BEFORE_S), and it ignores a position in the
 * last END_MARGIN_S seconds, where "resume" would only replay the ending.
 */
export const SAVE_EVERY_MS = 15_000
const RESUME_IF_BEFORE_S   = 2
const END_MARGIN_S         = 10
const MIN_RESUME_S         = 5

interface Options {
  lessonId: string | null
  /** Only signed-in learners are tracked; anonymous browsing records nothing. */
  enabled:  boolean
  videoRef: RefObject<HTMLVideoElement | null>
}

export interface LessonOpenTracking {
  /** Position the video was resumed at, for the "reprise à …" notice. */
  resumedAt: number | null
  /** Restart from 0:00 after a resume. */
  restart: () => void
  onLoadedMetadata: () => void
  onTimeUpdate: () => void
  onPause: () => void
}

export function useLessonOpenTracking({ lessonId, enabled, videoRef }: Options): LessonOpenTracking {
  const [resumedAt, setResumedAt] = useState<number | null>(null)
  const pendingResume = useRef<number | null>(null)
  const active        = useRef<string | null>(null)
  /** Last position seen for the active lesson, and the last one saved. */
  const observed      = useRef<{ id: string | null; pos: number }>({ id: null, pos: -1 })
  const saved         = useRef<{ id: string | null; pos: number; at: number }>({ id: null, pos: -1, at: 0 })

  const flush = useCallback((id: string, force: boolean) => {
    const o = observed.current
    if (o.id !== id || o.pos < 0) return
    const now = Date.now()
    if (saved.current.id === id && saved.current.pos === o.pos) return
    if (!force && saved.current.id === id && now - saved.current.at < SAVE_EVERY_MS) return
    saved.current = { id, pos: o.pos, at: now }
    void recordLessonPosition(id, o.pos).catch(() => {})
  }, [])

  const observe = useCallback(() => {
    const id = active.current
    const v  = videoRef.current
    if (!id || !v) return false
    const pos = Math.floor(v.currentTime || 0)
    if (!Number.isFinite(pos) || pos < 0) return false
    observed.current = { id, pos }
    return true
  }, [videoRef])

  const applyResume = useCallback(() => {
    const target = pendingResume.current
    const v = videoRef.current
    if (target === null || !v || v.readyState < 1) return // wait for metadata
    pendingResume.current = null
    if (v.currentTime > RESUME_IF_BEFORE_S) return       // already watching
    const d = v.duration
    if (Number.isFinite(d) && d > 0 && target >= d - END_MARGIN_S) return
    try { v.currentTime = target } catch { return }
    const id = active.current
    if (id) saved.current = { id, pos: Math.floor(target), at: Date.now() }
    setResumedAt(target)
  }, [videoRef])

  useEffect(() => {
    setResumedAt(null)
    pendingResume.current = null
    active.current = enabled && lessonId ? lessonId : null
    if (!active.current) return

    const id = active.current
    observed.current = { id, pos: -1 }
    saved.current    = { id, pos: -1, at: Date.now() }
    let live = true
    recordLessonOpen(id)
      .then(r => {
        if (!live || active.current !== id || !r?.resumeAt || r.resumeAt < MIN_RESUME_S) return
        pendingResume.current = r.resumeAt
        applyResume()
      })
      .catch(() => {})

    const onHide = () => {
      if (document.visibilityState === 'hidden' && observe()) flush(id, true)
    }
    const onPageHide = () => { if (observe()) flush(id, true) }
    document.addEventListener('visibilitychange', onHide)
    window.addEventListener('pagehide', onPageHide)
    return () => {
      live = false
      document.removeEventListener('visibilitychange', onHide)
      window.removeEventListener('pagehide', onPageHide)
      flush(id, true) // leaving this lesson: its last OBSERVED position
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
    onTimeUpdate: () => { const id = active.current; if (id && observe()) flush(id, false) },
    onPause:      () => { const id = active.current; if (id && observe()) flush(id, true) },
  }
}
