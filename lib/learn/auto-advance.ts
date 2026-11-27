import { finalExamHref, lessonQuizHref, moduleQuizHref } from '@/lib/learn/routes'

/**
 * Where the lesson player goes when a video finishes.
 *
 * ── WHY THIS IS A PURE FUNCTION ────────────────────────────────────────────
 *
 * QUIZ-1A shipped this decision inline in the lesson player and proved it with
 * source-string assertions. Those assertions passed while the deployed
 * behaviour was wrong, because they could see that a branch EXISTED but not
 * that it was UNREACHABLE. The decision is data-in / data-out so it can be
 * exercised directly.
 *
 * ── CX-RAPID-09 S2-13: THE MODULE QUIZ IS A STEP, IN EVERY MODE ───────────
 *
 * At the end of a module's last lesson the countdown opened the NEXT MODULE
 * and skipped the module quiz. The module-quiz branch carried `!pilotMode`,
 * production runs `PLATFORM_MODE=pilot`, so the branch was dead on the
 * deployed build — the same shape of defect QUIZ-1A removed for the warm-up,
 * left behind one branch higher. A second `if (pilotMode)` short-cut also
 * stopped the countdown at the course's last lesson instead of offering the
 * final exam.
 *
 * Both are gone. An operating mode is not an academic authority (B-2.6), and
 * the journey is now the same everywhere:
 *
 *   lesson → (its warm-up, once) → … → last lesson of the module
 *          → module quiz (until passed) → next module → … → final exam
 *          → certificate page
 *
 * The module quiz is a STEP, not a gate: module quizzes are formative
 * (lib/learn/assessment.ts) and a score never blocks the way forward. The quiz
 * page says so; nothing here or in the navigation locks anything.
 *
 * ── THE ORDER, AND WHY ─────────────────────────────────────────────────────
 *
 *   1. module quiz      the module's own assessment, at the module boundary
 *   2. formative offer  the lesson's warm-up, once, never blocking
 *   3. final exam / certificate at the last lesson; otherwise the next lesson
 */

export interface AdvanceTarget {
  href:  string
  label: string
}

export interface AutoAdvanceInput {
  courseSlug: string
  /** The module the current lesson belongs to. Null until resolved. */
  module: { id: string } | null
  /** The lesson that follows in sidebar order, with its owning module. */
  nextLesson: { moduleId: string; lessonId: string } | null
  isLastLesson:         boolean
  isLastLessonInModule: boolean
  /** A MODULE-scoped quiz exists for this module. */
  moduleHasQuiz:    boolean
  moduleQuizPassed: boolean
  /** A LESSON-scoped formative quiz hangs off the current lesson. */
  lessonQuizId:        string | null
  lessonQuizAttempted: boolean
  hasFinalExam:    boolean
  finalExamPassed: boolean
}

/** What « Suivante » needs: everything but the warm-up offer. */
export type NextStepInput = Omit<AutoAdvanceInput, 'lessonQuizId' | 'lessonQuizAttempted'>

const nextLessonTarget = (i: NextStepInput): AdvanceTarget | null =>
  i.nextLesson
    ? {
        href:  `/learn/${i.courseSlug}/${i.nextLesson.moduleId}/${i.nextLesson.lessonId}`,
        label: 'Leçon suivante',
      }
    : null

/**
 * The structural next step after this lesson — what « Suivante » points at.
 * The formative warm-up is not part of it: it is offered by the countdown and
 * by its own card, and a learner who chooses to move on is not sent back.
 */
export function resolveNextStep(i: NextStepInput): AdvanceTarget | null {
  // 1. The module quiz, at the module boundary, until it is passed.
  if (i.isLastLessonInModule && i.moduleHasQuiz && !i.moduleQuizPassed) {
    const href = moduleQuizHref(i.courseSlug, i.module)
    if (href) return { href, label: 'Quiz du module' }
  }

  // 3. The end of the course: the final exam, then the certificate page.
  if (i.isLastLesson) {
    if (i.hasFinalExam && !i.finalExamPassed) {
      const href = finalExamHref(i.courseSlug)
      if (href) return { href, label: 'Examen final' }
    }
    return { href: `/certificate/${i.courseSlug}`, label: 'Vers votre certificat' }
  }
  return nextLessonTarget(i)
}

export function resolveAutoAdvanceTarget(i: AutoAdvanceInput): AdvanceTarget | null {
  const step = resolveNextStep(i)

  // 1. The module quiz outranks the warm-up offer at a module boundary.
  if (step?.label === 'Quiz du module') return step

  // 2. Formative offer. Blocks nothing: a learner who ignores or fails it still
  //    advances, keeps course access and keeps certificate eligibility.
  //    Suppressed once attempted, which is what makes lesson -> quiz -> lesson
  //    terminate rather than cycle. It has its OWN route (LIV-01): the module
  //    quiz route served the module quiz first, so a module with both never
  //    showed its warm-up at all.
  if (i.lessonQuizId && !i.lessonQuizAttempted) {
    const href = lessonQuizHref(i.courseSlug, i.module, i.lessonQuizId)
    if (href) return { href, label: 'Faire le quiz' }
  }

  return step
}
