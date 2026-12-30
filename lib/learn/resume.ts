/**
 * CX-RAPID-09 S2-17 — where « Commencer » and « Continuer » go.
 *
 * ── THE DEFECT ────────────────────────────────────────────────────────────
 *
 * On a fresh course « Commencer » opened module 2, lesson 2 instead of the
 * Introduction. After leaving module 1, lesson 2 at 1:02, « Continuer » went
 * to module 2, lesson 2 at 0:00; on another course it opened the Conclusion.
 *
 * Two causes, both fixed here:
 *
 *   1. The dashboard embedded `courses(*, modules(id, lessons(id)))` with no
 *      ordering, so "the first incomplete lesson" followed whatever order the
 *      database returned rows in. The target is now taken from the SAME
 *      sequence the player's sidebar renders (`buildLessonSequence`): modules
 *      and lessons by `order_index`, ties broken by id, and the Introduction
 *      hoisted first.
 *   2. Nothing recorded where a learner left off, so the "resume point" could
 *      only ever be a guess from completions. Openings are recorded once
 *      migration 070 is applied, and the most recent one is the resume point.
 *
 * ── THE RULE ──────────────────────────────────────────────────────────────
 *
 *   a. Every lesson completed         → the first module quiz not passed, in
 *                                       module order, then the final exam if
 *                                       not passed, then the certificate page.
 *                                       First, so that re-reading a lesson never
 *                                       hides the exam or the certificate.
 *   b. A recorded opening exists      → that lesson (the player restores the
 *                                       saved position itself), unless it is
 *                                       complete and was watched to the end,
 *                                       in which case the step after it.
 *   c. No opening, nothing completed  → the first lesson of the sequence
 *                                       (the Introduction when there is one).
 *   d. No opening, some completed     → the first incomplete lesson, in order.
 *
 * While openings are not recorded, `opens` is null and rules a, c and d apply: the
 * ordered fallback, never a crash and never a reset. Nothing here writes anything.
 *
 * Pure and framework-free so the dashboard, the course page and the tests run
 * the same code.
 */
import { buildLessonSequence, type StructureModule, type StructureLesson } from '@/components/lms/sidebarStructure'
import { coursePageHref, finalExamHref, learnEntryHref, lessonHref, moduleQuizHref } from '@/lib/learn/routes'

export interface OutlineLesson extends StructureLesson {
  /** Used only to recognise "watched to the end". Approximate, may be null. */
  duration_minutes?: number | null
}
export interface OutlineModule extends StructureModule {
  slug?: string | null
  lessons: OutlineLesson[]
}

/** One recorded opening of a lesson by this learner. */
export interface LessonOpenRow {
  lesson_id:             string
  course_id?:            string | null
  last_opened_at:        string
  last_position_seconds: number | null
}

export type CourseEntryKind =
  | 'start'        // nothing done, nothing opened: the first step
  | 'resume'       // the lesson the learner last left
  | 'lesson'       // the next lesson, derived from completions
  | 'module-quiz'
  | 'final-exam'
  | 'certificate'

export interface CourseEntry {
  kind: CourseEntryKind
  href: string
  /** For 'resume': the saved position, when one is known. Display only. */
  positionSeconds?: number
}

export interface CourseEntryInput {
  courseSlug: string
  modules:    readonly OutlineModule[]
  completedLessonIds: ReadonlySet<string>
  /** Null when openings are not recorded, or could not be read. */
  opens:      readonly LessonOpenRow[] | null
  /** Module id → id of its module-scoped quiz. */
  moduleQuizByModule: ReadonlyMap<string, string>
  finalExamId:   string | null
  passedQuizIds: ReadonlySet<string>
}

/**
 * Seconds from the end of a lesson within which it counts as watched to the
 * end. Generous on purpose: `duration_minutes` is an authored estimate.
 */
export const END_MARGIN_SECONDS = 30

interface SequenceEntry { lesson: OutlineLesson; module: OutlineModule }

/** The lesson order the learner travels, identical to the player's sidebar. */
export function orderedLessons(modules: readonly OutlineModule[]): SequenceEntry[] {
  return buildLessonSequence([...modules]).map(l => ({ lesson: l, module: l.module }))
}

/**
 * The most recent opening among the given lessons, or null.
 *
 * Rows for lessons that are no longer in the outline (deleted, moved, or not
 * readable) are ignored rather than trusted: a resume target must be a lesson
 * the learner can actually open from this course.
 */
export function latestOpen(
  opens: readonly LessonOpenRow[] | null,
  lessonIds: ReadonlySet<string>,
): LessonOpenRow | null {
  let best: LessonOpenRow | null = null
  for (const row of opens ?? []) {
    if (!lessonIds.has(row.lesson_id)) continue
    if (!best || Date.parse(row.last_opened_at) > Date.parse(best.last_opened_at)) best = row
  }
  return best
}

// The module segment is the id, as the player's own links use, so a resumed URL
// is byte-identical to the one the sidebar would have produced.
function moduleRef(m: OutlineModule): string { return m.id }

/** The assessment steps once every lesson is done, in journey order. */
function afterAllLessons(i: CourseEntryInput, ordered: SequenceEntry[]): CourseEntry {
  const seen = new Set<string>()
  for (const { module } of ordered) {
    if (seen.has(module.id)) continue
    seen.add(module.id)
    const quizId = i.moduleQuizByModule.get(module.id)
    if (quizId && !i.passedQuizIds.has(quizId)) {
      const href = moduleQuizHref(i.courseSlug, moduleRef(module))
      if (href) return { kind: 'module-quiz', href }
    }
  }
  if (i.finalExamId && !i.passedQuizIds.has(i.finalExamId)) {
    const href = finalExamHref(i.courseSlug)
    if (href) return { kind: 'final-exam', href }
  }
  return { kind: 'certificate', href: `/certificate/${i.courseSlug}` }
}

function lessonEntry(i: CourseEntryInput, e: SequenceEntry, kind: CourseEntryKind, pos?: number): CourseEntry | null {
  const href = lessonHref(i.courseSlug, moduleRef(e.module), e.lesson.id)
  if (!href) return null
  return pos && pos > 0 ? { kind, href, positionSeconds: pos } : { kind, href }
}

/** The step that follows a finished lesson: its module quiz, else the next lesson. */
function stepAfter(i: CourseEntryInput, ordered: SequenceEntry[], at: number): CourseEntry | null {
  const here = ordered[at]
  const next = ordered[at + 1]
  const leavesModule = !next || next.module.id !== here.module.id
  if (leavesModule) {
    const quizId = i.moduleQuizByModule.get(here.module.id)
    if (quizId && !i.passedQuizIds.has(quizId)) {
      const href = moduleQuizHref(i.courseSlug, moduleRef(here.module))
      if (href) return { kind: 'module-quiz', href }
    }
  }
  // The next lesson the learner has not finished yet, in order; when none is
  // left after this one, fall back to the course-wide rule.
  for (let k = at + 1; k < ordered.length; k++) {
    if (!i.completedLessonIds.has(ordered[k].lesson.id)) return lessonEntry(i, ordered[k], 'lesson')
  }
  return null
}

function watchedToTheEnd(lesson: OutlineLesson, position: number): boolean {
  if (position <= 0) return true
  const d = lesson.duration_minutes
  if (!d || d <= 0) return false
  return position >= d * 60 - END_MARGIN_SECONDS
}

/** Where the course's primary learner CTA should go. Never returns a broken route. */
export function resolveCourseEntry(i: CourseEntryInput): CourseEntry {
  const ordered = orderedLessons(i.modules)
  if (ordered.length === 0) return { kind: 'start', href: coursePageHref(i.courseSlug) }

  // a. Every lesson done: the assessments, then the certificate.
  if (ordered.every(e => i.completedLessonIds.has(e.lesson.id))) return afterAllLessons(i, ordered)

  // b. The resume point.
  const ids  = new Set(ordered.map(e => e.lesson.id))
  const last = latestOpen(i.opens, ids)
  if (last) {
    const at  = ordered.findIndex(e => e.lesson.id === last.lesson_id)
    const pos = Math.max(0, Math.floor(last.last_position_seconds ?? 0))
    const finished = i.completedLessonIds.has(last.lesson_id) && watchedToTheEnd(ordered[at].lesson, pos)
    if (!finished) {
      const e = lessonEntry(i, ordered[at], 'resume', pos)
      if (e) return e
    } else {
      const e = stepAfter(i, ordered, at)
      if (e) return e
    }
  }

  // c / d. The first incomplete lesson, in the order the player renders.
  const anyDone = ordered.some(e => i.completedLessonIds.has(e.lesson.id))
  const first   = ordered.find(e => !i.completedLessonIds.has(e.lesson.id))!
  return lessonEntry(i, first, anyDone || last ? 'lesson' : 'start')
    ?? { kind: 'start', href: coursePageHref(i.courseSlug) }
}

/**
 * Where « Revoir » goes: the first lesson, in the player's order.
 *
 * Not `resolveCourseEntry`: that is the NEXT step, which for a finished course
 * is a quiz or the certificate. A learner who re-reads during their access
 * needs the lessons themselves.
 */
export function reviewHref(courseSlug: string, modules: readonly OutlineModule[]): string {
  const first = orderedLessons(modules)[0]
  return learnEntryHref(courseSlug, null, first ? lessonHref(courseSlug, moduleRef(first.module), first.lesson.id) : null)
}

/** The French label of the CTA for an entry. One place, so pages cannot disagree. */
export function courseEntryLabel(kind: CourseEntryKind): string {
  switch (kind) {
    case 'start':       return 'Commencer'
    case 'module-quiz': return 'Passer le quiz'
    case 'final-exam':  return 'Passer l’examen final'
    case 'certificate': return 'Obtenir le certificat'
    default:            return 'Continuer'
  }
}

/** "1:02", "12:30", "1:05:09". Display only. */
export function formatPosition(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = String(s % 60).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${r}` : `${m}:${r}`
}
