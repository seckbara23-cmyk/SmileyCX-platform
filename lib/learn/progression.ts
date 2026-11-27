/**
 * CX-RAPID-09 S2-10 / D5 — the ONE progression rule.
 *
 * ── THE DEFECT ────────────────────────────────────────────────────────────
 *
 * Three screens, three totals, for the same course. On C1-F1 (18 lessons,
 * 3 module quizzes, 1 final exam) the dashboard said 18 steps and 17 %, the
 * player's sidebar 22 "lessons" and 14 %, and the course card 18 lessons. The
 * client's guess was right: 22 = 18 lessons + 3 quizzes + 1 exam, counted as
 * "lessons" in one place and left out in another, and the dashboard switched
 * between the two by operating mode.
 *
 * ── THE RULE ──────────────────────────────────────────────────────────────
 *
 *   PEDAGOGICAL PROGRESS = completed lessons ÷ lessons of the course.
 *
 * Assessments are reported BESIDE that figure, never folded into it:
 *
 *   - module quizzes passed ÷ module quizzes (formative, they validate a module)
 *   - the final exam: none, to take, or passed
 *
 * Certificate eligibility is a THIRD, separate indicator. It is decided on the
 * server by `resolveCertificateEligibility` (lib/learn/assessment.ts), which
 * the certificates workstream owns; this module neither computes nor implies
 * it. `CourseProgressSummary` renders it only when a caller passes it in.
 *
 * Pass marks are deliberately absent: whether an attempt passed is the
 * grader's verdict (`quiz_attempts.passed`), read as a fact, so this file
 * cannot drift from the real thresholds.
 *
 * The same function feeds the dashboard, the course page and the player, so
 * the three screens show the same numbers by construction.
 */

export interface ProgressionInput {
  /** Every lesson of the course. */
  lessonIds: readonly string[]
  completedLessonIds: ReadonlySet<string>
  /** Module-scoped quizzes of the course (lesson warm-ups are NOT included). */
  moduleQuizIds: readonly string[]
  /** The course-scoped quiz, when the course has one. */
  finalExamId: string | null
  /** Quizzes with at least one passing attempt by this learner. */
  passedQuizIds: ReadonlySet<string>
}

export type FinalExamStatus = 'none' | 'pending' | 'passed'

export interface CourseProgression {
  lessons:       { completed: number; total: number; percent: number }
  moduleQuizzes: { passed: number; total: number }
  finalExam:     FinalExamStatus
  /** Every lesson completed. */
  lessonsComplete: boolean
  /** Every lesson, every module quiz and the final exam (if any) done. */
  journeyComplete: boolean
}

/**
 * A percentage that never claims 100 % before the last lesson is done
 * (199 of 200 rounds to 100 otherwise) and never shows a non-zero figure for
 * zero work.
 */
export function progressPercent(completed: number, total: number): number {
  if (total <= 0 || completed <= 0) return 0
  if (completed >= total) return 100
  return Math.max(1, Math.min(99, Math.round((completed / total) * 100)))
}

export function summariseProgression(i: ProgressionInput): CourseProgression {
  const lessonsDone = i.lessonIds.filter(id => i.completedLessonIds.has(id)).length
  const total       = i.lessonIds.length
  const quizzesDone = i.moduleQuizIds.filter(id => i.passedQuizIds.has(id)).length
  const finalExam: FinalExamStatus = !i.finalExamId
    ? 'none'
    : i.passedQuizIds.has(i.finalExamId) ? 'passed' : 'pending'

  const lessonsComplete = total > 0 && lessonsDone === total
  return {
    lessons:       { completed: lessonsDone, total, percent: progressPercent(lessonsDone, total) },
    moduleQuizzes: { passed: quizzesDone, total: i.moduleQuizIds.length },
    finalExam,
    lessonsComplete,
    journeyComplete: lessonsComplete && quizzesDone === i.moduleQuizIds.length && finalExam !== 'pending',
  }
}

/** "18 leçons", "1 leçon". */
export function lessonCountLabel(n: number): string {
  return `${n} leçon${n > 1 ? 's' : ''}`
}

/** "3 / 18 leçons terminées". */
export function lessonProgressLabel(p: CourseProgression): string {
  const { completed, total } = p.lessons
  return `${completed} / ${total} leçon${total > 1 ? 's' : ''} terminée${completed > 1 ? 's' : ''}`
}

/** "Quiz de module : 1 / 3 réussis", or null when the course has none. */
export function moduleQuizLabel(p: CourseProgression): string | null {
  const { passed, total } = p.moduleQuizzes
  if (total === 0) return null
  return `Quiz de module : ${passed} / ${total} réussi${passed > 1 ? 's' : ''}`
}

/** "Examen final : à passer" / "réussi", or null when the course has none. */
export function finalExamLabel(p: CourseProgression): string | null {
  if (p.finalExam === 'none') return null
  return p.finalExam === 'passed' ? 'Examen final : réussi' : 'Examen final : à passer'
}

/**
 * Group a course's quizzes by role. Lesson-scoped warm-ups (module_id and
 * course_id null) are formative exercises and belong to neither group.
 */
export function classifyCourseQuizzes(
  quizzes: readonly { id: string; module_id?: string | null; course_id?: string | null }[],
  moduleIds: ReadonlySet<string>,
  courseId: string,
): { moduleQuizByModule: Map<string, string>; finalExamId: string | null } {
  const moduleQuizByModule = new Map<string, string>()
  let finalExamId: string | null = null
  // Deterministic: the smallest id wins when a module (or course) carries more
  // than one, whatever order the rows arrived in.
  const sorted = [...quizzes].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  for (const q of sorted) {
    if (q.module_id && moduleIds.has(q.module_id)) {
      if (!moduleQuizByModule.has(q.module_id)) moduleQuizByModule.set(q.module_id, q.id)
    } else if (!q.module_id && q.course_id === courseId) {
      finalExamId ??= q.id
    }
  }
  return { moduleQuizByModule, finalExamId }
}
