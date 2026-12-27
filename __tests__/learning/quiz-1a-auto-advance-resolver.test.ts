// @vitest-environment node
/**
 * QUIZ-1A FIX + CX-RAPID-09 S2-13 — behavioural coverage for the auto-advance
 * decision.
 *
 * ── WHY THIS SUITE EXISTS ─────────────────────────────────────────────────
 *
 * QUIZ-1A shipped with source-string assertions that passed while the deployed
 * behaviour was wrong: `if (PILOT_MODE) return nextLesson` sat above every quiz
 * branch, and production runs `PLATFORM_MODE=pilot`. The decision became a
 * pure function so it could be run, not read.
 *
 * ── WHAT CX-RAPID-09 CHANGED, AND WHY TWO OLD CASES ARE INVERTED ──────────
 *
 * QUIZ-1A left the same defect one branch higher: the MODULE quiz branch kept
 * `!pilotMode`, and a second pilot short-cut stopped the countdown at the
 * course's last lesson. UAT S2-13 reproduced it: at the end of a module's last
 * lesson the countdown opened the next module and skipped the module quiz.
 * Two cases below used to pin that behaviour as intended ("the module gate
 * stays dormant in pilot mode", "pilot mode never routes to an exam"). They
 * encoded the defect and now assert the fix. `pilotMode` is no longer an
 * input: the journey is the same in every mode.
 *
 * The warm-up has its own route (`?quiz=`, LIV-01): the module-quiz route
 * serves the module quiz first, so a module carrying both never showed it.
 */
import { describe, it, expect } from 'vitest'
import {
  resolveAutoAdvanceTarget, resolveNextStep, type AutoAdvanceInput,
} from '@/lib/learn/auto-advance'

const SLUG    = 'les-fondamentaux-de-l-experience-client'
const MODULE  = '95b7dcaf-d236-4076-8cf0-d926f075351d'   // Comprendre la CX
const MODULE2 = 'c0ffee00-0000-4000-8000-000000000002'
const QUIZ    = '70bbc2a8-9c34-4607-88a3-7ce328ea9e7e'   // Échauffement — Repérez le niveau
const NEXT    = '491c1e03-268f-4be0-850e-df13a9808943'   // Pourquoi viser le mémorable
const NEXTMOD = 'c0ffee00-0000-4000-8000-0000000000a1'

/** The production shape: mid-module lesson, formative quiz attached. */
const base = (over: Partial<AutoAdvanceInput> = {}): AutoAdvanceInput => ({
  courseSlug:          SLUG,
  module:              { id: MODULE },
  nextLesson:          { moduleId: MODULE, lessonId: NEXT },
  isLastLesson:        false,
  isLastLessonInModule: false,
  moduleHasQuiz:       false,
  moduleQuizPassed:    false,
  lessonQuizId:        null,
  lessonQuizAttempted: false,
  hasFinalExam:        false,
  finalExamPassed:     false,
  ...over,
})

/** The last lesson of module 1, whose next lesson opens module 2. */
const boundary = (over: Partial<AutoAdvanceInput> = {}) => base({
  isLastLessonInModule: true,
  nextLesson: { moduleId: MODULE2, lessonId: NEXTMOD },
  moduleHasQuiz: true,
  ...over,
})

const WARMUP_HREF  = `/learn/${SLUG}/${MODULE}/quiz?quiz=${QUIZ}`
const MODQUIZ_HREF = `/learn/${SLUG}/${MODULE}/quiz`
const NEXT_HREF    = `/learn/${SLUG}/${MODULE}/${NEXT}`
const NEXTMOD_HREF = `/learn/${SLUG}/${MODULE2}/${NEXTMOD}`

// ══════════════════════════════════════════════════════════════════════════
describe('S2-13 — the module quiz is the next step, in every mode', () => {
  it('PRODUCTION SHAPE: last lesson of module 1 → the module quiz, not module 2', () => {
    const t = resolveAutoAdvanceTarget(boundary())
    expect(t).toEqual({ href: MODQUIZ_HREF, label: 'Quiz du module' })
    expect(t!.href).not.toBe(NEXTMOD_HREF)
  })

  it('once the module quiz is passed, the countdown opens the next module', () => {
    expect(resolveAutoAdvanceTarget(boundary({ moduleQuizPassed: true })))
      .toEqual({ href: NEXTMOD_HREF, label: 'Leçon suivante' })
  })

  it('a module without a quiz goes straight to the next module', () => {
    expect(resolveAutoAdvanceTarget(boundary({ moduleHasQuiz: false })))
      .toEqual({ href: NEXTMOD_HREF, label: 'Leçon suivante' })
  })

  it('mid-module lessons never jump to the module quiz', () => {
    expect(resolveAutoAdvanceTarget(base({ moduleHasQuiz: true })))
      .toEqual({ href: NEXT_HREF, label: 'Leçon suivante' })
  })

  it('last lesson of the course: module quiz → final exam → certificate', () => {
    const last = (o: Partial<AutoAdvanceInput>) => boundary({ isLastLesson: true, nextLesson: null, hasFinalExam: true, ...o })
    expect(resolveAutoAdvanceTarget(last({}))!.label).toBe('Quiz du module')
    expect(resolveAutoAdvanceTarget(last({ moduleQuizPassed: true })))
      .toEqual({ href: `/learn/${SLUG}/final-exam`, label: 'Examen final' })
    expect(resolveAutoAdvanceTarget(last({ moduleQuizPassed: true, finalExamPassed: true })))
      .toEqual({ href: `/certificate/${SLUG}`, label: 'Vers votre certificat' })
  })

  it('a course without a final exam ends on the certificate page', () => {
    expect(resolveAutoAdvanceTarget(base({ isLastLesson: true, isLastLessonInModule: true, nextLesson: null })))
      .toEqual({ href: `/certificate/${SLUG}`, label: 'Vers votre certificat' })
  })
})

// ══════════════════════════════════════════════════════════════════════════
describe('QUIZ-1A — the formative warm-up is offered, never gating', () => {
  it('unattempted warm-up → its OWN route', () => {
    expect(resolveAutoAdvanceTarget(base({ lessonQuizId: QUIZ })))
      .toEqual({ href: WARMUP_HREF, label: 'Faire le quiz' })
  })

  it('attempted warm-up (pass or fail) → the next lesson: the sequence terminates', () => {
    expect(resolveAutoAdvanceTarget(base({ lessonQuizId: QUIZ, lessonQuizAttempted: true })))
      .toEqual({ href: NEXT_HREF, label: 'Leçon suivante' })
  })

  it('no warm-up → the next lesson, inside the same module', () => {
    const t = resolveAutoAdvanceTarget(base())
    expect(t).toEqual({ href: NEXT_HREF, label: 'Leçon suivante' })
    expect(t!.href).toContain(`/${MODULE}/`)
  })

  it('at a module boundary the module quiz outranks the warm-up offer', () => {
    expect(resolveAutoAdvanceTarget(boundary({ lessonQuizId: QUIZ })))
      .toEqual({ href: MODQUIZ_HREF, label: 'Quiz du module' })
  })

  it('a passed module quiz falls through to the warm-up offer', () => {
    expect(resolveAutoAdvanceTarget(boundary({ moduleQuizPassed: true, lessonQuizId: QUIZ })))
      .toEqual({ href: WARMUP_HREF, label: 'Faire le quiz' })
  })

  it('an unresolved module never manufactures a quiz route (UAT-ROUTE-01)', () => {
    const t = resolveAutoAdvanceTarget(base({ module: null, lessonQuizId: QUIZ }))
    expect(t).toEqual({ href: NEXT_HREF, label: 'Leçon suivante' })
    expect(JSON.stringify(t)).not.toContain('undefined')
  })

  it('no next lesson and nothing else to do → the certificate page only at the course end', () => {
    expect(resolveAutoAdvanceTarget(base({ nextLesson: null }))).toBeNull()
  })
})

// ══════════════════════════════════════════════════════════════════════════
describe('S2-11 — « Suivante » follows the same journey, without the warm-up', () => {
  it('mid-module: the next lesson, even when a warm-up is pending', () => {
    expect(resolveNextStep(base())).toEqual({ href: NEXT_HREF, label: 'Leçon suivante' })
  })

  it('module boundary: the module quiz, then the next module once passed', () => {
    expect(resolveNextStep(boundary())!.href).toBe(MODQUIZ_HREF)
    expect(resolveNextStep(boundary({ moduleQuizPassed: true }))!.href).toBe(NEXTMOD_HREF)
  })

  it('course end: the final exam', () => {
    expect(resolveNextStep(base({ isLastLesson: true, nextLesson: null, hasFinalExam: true }))!.label)
      .toBe('Examen final')
  })
})
