import 'server-only'
/**
 * XPA-8 B-2.3A — the assessment contract.
 *
 * ── WHAT THIS FILE IS FOR ─────────────────────────────────────────────────
 *
 * B-2.3's audit found the machinery built and the assessments absent: scoring,
 * five question types, three attachment scopes, randomization flags and an
 * authoring UI, with exactly one 3-question warm-up quiz sitting on top and
 * zero attempts ever recorded. This file adds the missing *contract* — what an
 * assessment is, who may take it, how many times, and what a pass entitles you
 * to — without authoring a single question.
 *
 * ── THE FOUR CONCEPTS, KEPT APART ─────────────────────────────────────────
 *
 *   LESSON COMPLETION   this lesson is done.              Secured by B-2.6.
 *   ASSESSMENT PASSED   this exam was passed.             Here.
 *   COURSE COMPLETED    every required lesson is done.    Derived.
 *   CERTIFICATE ELIGIBLE  completion + final exam at 80 % + access.
 *                         lib/certificates/eligibility.ts (CX-RAPID-09).
 *
 * The audit's finding was that the last three collapse today, because no
 * assessment exists and the certificate gate skipped its quiz checks whenever
 * `PLATFORM_MODE=pilot`. **`PLATFORM_MODE` is consulted nowhere in this file or
 * in the gate that uses it.** An operating mode is not an academic authority —
 * the same rule B-2.6 established for completion.
 *
 * CX-RAPID-09 retired the per-course `requires_final_exam` opt-in as the
 * certificate authority: it was never turned on, so every course certified on
 * lessons alone. A course now offers a certificate exactly when a final exam is
 * attached to it.
 *
 * ── FINAL EXAM VERSUS FORMATIVE QUIZ ──────────────────────────────────────
 *
 * The distinction is STRUCTURAL and server-derived, never client-supplied: a
 * quiz attached to a COURSE (`course_id`) is a final exam; a quiz attached to a
 * module or a lesson is formative. Migration 022's `quizzes_single_parent`
 * CHECK guarantees exactly one parent, so the test is total and unambiguous.
 *
 * That matters for C1-F1's warm-up, "Échauffement — Repérez le niveau". It is
 * lesson-scoped, therefore formative, therefore ungated — it keeps its full
 * pedagogical feedback and gates nothing.
 */

import { createAdminClient } from '@/lib/supabase/admin'
import { createLogger } from '@/lib/logger'
import {
  evaluateCertificateEligibility,
  certificateLookupFailed,
  type CertificateVerdict,
} from '@/lib/certificates/eligibility'

const log = createLogger('learn/assessment')

/**
 * Attempts allowed on a final exam.
 *
 * Ratified as 3. Deliberately NOT accompanied by an automatic reset or a
 * fourth-attempt escape hatch: once the budget is spent, remediation is an
 * administrative workflow, which is a separate decision nobody has taken.
 *
 * No schema was added for this. `quiz_attempts` already stores one row per
 * submission with `user_id`, `quiz_id` and `created_at`, so the count is a
 * `count(*)` — the smallest possible change being none at all.
 */
export { FINAL_EXAM_MAX_ATTEMPTS } from '@/lib/learn/exam-attempts'

/** Formative quizzes are unlimited; only exams carry a budget. */
export type AssessmentKind = 'final_exam' | 'formative'

export interface QuizContext {
  quizId:       string
  /** Resolved server-side from the quiz's parent, never from the caller. */
  courseId:     string
  kind:         AssessmentKind
  passingScore: number
}

/**
 * Resolve a quiz to its course and its kind.
 *
 * Uses the service-role client for the lookup and only for the lookup: a
 * learner whose access has lapsed can no longer read `quizzes` through RLS, and
 * we need the course id in order to refuse them for the right reason rather
 * than reporting "quiz not found" for an access failure. The authorization
 * decision belongs to the caller, through the normal seam.
 *
 * Returns null when the quiz does not exist or is orphaned. Throws nothing —
 * a lookup FAILURE is distinguished from a missing row by the `failed` flag, so
 * a broken database cannot masquerade as "no such quiz" (the XPA-8 W3 lesson).
 */
export async function resolveQuizContext(
  quizId: string,
): Promise<{ context: QuizContext | null; failed: boolean }> {
  if (!quizId) return { context: null, failed: false }

  const admin = createAdminClient()

  const { data: quiz, error } = await admin
    .from('quizzes')
    .select('id, course_id, module_id, lesson_id, passing_score')
    .eq('id', quizId)
    .maybeSingle()

  if (error) {
    log.error({ err: error.message, quizId }, 'quiz lookup failed')
    return { context: null, failed: true }
  }
  if (!quiz) return { context: null, failed: false }

  // A course-scoped quiz IS the final exam. Structural, not a flag a client can
  // set, and mutually exclusive by migration 022's CHECK constraint.
  const kind: AssessmentKind = quiz.course_id ? 'final_exam' : 'formative'

  // For module/lesson-scoped quizzes the owning course comes from the parent.
  // `course_of_quiz()` (migration 036) already coalesces all three arms and is
  // SECURITY DEFINER, so it resolves past RLS exactly as the policies do.
  let courseId = quiz.course_id as string | null
  if (!courseId) {
    const { data: rpc, error: rpcErr } = await admin
      .rpc('course_of_quiz', { p_quiz_id: quizId })
    if (rpcErr) {
      log.error({ err: rpcErr.message, quizId }, 'course_of_quiz failed')
      return { context: null, failed: true }
    }
    courseId = rpc as string | null
  }

  if (!courseId) return { context: null, failed: false } // orphaned quiz

  return {
    context: {
      quizId,
      courseId,
      kind,
      passingScore: (quiz.passing_score as number | null) ?? 0,
    },
    failed: false,
  }
}

/** How many attempts this learner has already spent on this quiz. */
export async function countAttempts(userId: string, quizId: string): Promise<number | null> {
  const admin = createAdminClient()
  const { count, error } = await admin
    .from('quiz_attempts')
    .select('id', { count: 'exact', head: true })
    .eq('user_id', userId)
    .eq('quiz_id', quizId)

  if (error) {
    log.error({ err: error.message, userId, quizId }, 'attempt count failed')
    return null
  }
  return count ?? 0
}

/**
 * The facts a certificate decision needs, read for one learner and one course.
 *
 * ── CX-RAPID-09 (CER-06 / QUI-13) ─────────────────────────────────────────
 *
 * This used to ask for a final exam only when `courses.requires_final_exam`
 * was true. The flag was never turned on for any course, so every course
 * certified on lessons alone and a learner who sat no exam received a
 * certificate. The flag is no longer read here. A course offers a certificate
 * when a final exam is attached to it, and the decision itself is made by
 * `evaluateCertificateEligibility` (lib/certificates/eligibility.ts), the one
 * rule every caller shares.
 *
 * Access is deliberately NOT decided here. Whether the learner may open the
 * course is the entitlement seam's question; the caller asks it first and
 * passes the answer in as `hasAccess`. Collapsing the two is what made the
 * gate wrong in both directions before UAT-ACCESS-01.
 *
 * Any read failure fails CLOSED with `lookup_failed`: a database that cannot
 * answer must never be read as "eligible".
 */
export async function resolveCertificateEligibility(
  userId:   string,
  courseId: string,
  opts:     { hasAccess: boolean },
): Promise<CertificateVerdict> {
  const admin = createAdminClient()

  // The course outline and its final exam do not depend on each other.
  // A quiz whose `course_id` is set IS the final exam (022's single-parent
  // CHECK). Ordered like the exam page, so both name the same exam.
  const [{ data: modules, error: modErr }, { data: exam, error: examErr }] = await Promise.all([
    admin.from('modules').select('id, lessons(id)').eq('course_id', courseId),
    admin
      .from('quizzes')
      .select('id, passing_score')
      .eq('course_id', courseId)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true })
      .limit(1)
      .maybeSingle(),
  ])

  if (modErr || examErr) {
    log.error({ err: (modErr ?? examErr)?.message, courseId }, 'certificate facts lookup failed')
    return certificateLookupFailed()
  }

  const lessonIds = (modules ?? []).flatMap(
    m => ((m.lessons ?? []) as { id: string }[]).map(l => l.id),
  )

  const [progress, attempts] = await Promise.all([
    lessonIds.length > 0
      ? admin
          .from('lesson_progress')
          .select('lesson_id')
          .eq('user_id', userId)
          .eq('is_completed', true)
          .in('lesson_id', lessonIds)
      : Promise.resolve({ data: [] as { lesson_id: string }[], error: null }),
    exam
      ? admin
          .from('quiz_attempts')
          .select('score, max_score')
          .eq('user_id', userId)
          .eq('quiz_id', exam.id as string)
      : Promise.resolve({ data: [] as { score: number; max_score: number }[], error: null }),
  ])

  if (progress.error || attempts.error) {
    log.error({ err: (progress.error ?? attempts.error)?.message, userId, courseId },
      'certificate progress lookup failed')
    return certificateLookupFailed()
  }

  // Distinct lessons: a duplicated progress row must never count twice.
  const completed = new Set(((progress.data ?? []) as { lesson_id: string }[]).map(r => r.lesson_id))

  return evaluateCertificateEligibility({
    hasAccess:        opts.hasAccess,
    totalLessons:     lessonIds.length,
    completedLessons: lessonIds.filter(id => completed.has(id)).length,
    finalExam:        exam
      ? { id: exam.id as string, passingScore: (exam.passing_score as number | null) ?? null }
      : null,
    attempts: ((attempts.data ?? []) as { score: number | null; max_score: number | null }[])
      .map(a => ({ score: a.score, maxScore: a.max_score })),
  })
}
