/**
 * CX-RAPID-09 (CER-06 / QUI-13) — the ONE rule that decides a certificate.
 *
 * ── WHAT WENT WRONG ─────────────────────────────────────────────────────────
 *
 * The previous resolver asked for a final exam only when
 * `courses.requires_final_exam` was true. That flag was introduced as an
 * opt-in and never turned on, so every course certified on lessons alone: a
 * learner who skipped through the videos of a paid course, sat no exam and
 * passed no quiz received a certificate. The dashboard, which in pilot mode
 * counts lessons only, offered « Obtenir » to exactly that learner.
 *
 * ── THE RULE, RATIFIED BY THE OWNER ─────────────────────────────────────────
 *
 * A course OFFERS a certificate when it has a final exam: a quiz attached to
 * the course itself (migration 022's single-parent CHECK makes that structural,
 * never a flag a client sets). A course without one never issues a certificate,
 * which is the case of the free C1-F4. `requires_final_exam` is no longer
 * consulted: it stays in the schema with its documented meaning, but the
 * existence of the exam is now the authority.
 *
 * A learner may receive that certificate only when ALL of these hold:
 *
 *   1. every lesson of the course is completed;
 *   2. one attempt on the final exam scored at least the threshold, which is
 *      max(80, quizzes.passing_score) — 79 % fails, 80 % passes;
 *   3. the learner currently holds access through the entitlement seam.
 *
 * Formative quizzes, lesson- or module-scoped, never appear here. They are
 * practice, and failing one blocks nothing.
 *
 * ── WHY THE SCORE IS RE-JUDGED INSTEAD OF READING `passed` ─────────────────
 *
 * `quiz_attempts.passed` was written with whatever threshold applied at the
 * time, and every final exam in production carries `passing_score = 70`. The
 * stored score is the fact; the threshold is today's rule. So an attempt counts
 * when `score / max_score >= threshold`, computed by cross-multiplication so a
 * rounding artefact can never turn 79.99 into a pass. The best attempt counts:
 * a later failed retry never takes back a pass already earned.
 *
 * ── WHERE IT IS ENFORCED ────────────────────────────────────────────────────
 *
 * This module is pure: it decides from facts and reads nothing. The issuance
 * action, the certificate page, the dashboard CTA, the course page and the
 * exam result all call it, so they cannot disagree. Migration 069's
 * `public.certificate_eligibility()` states the same rule in SQL and a BEFORE
 * INSERT trigger enforces it on every new row, so a caller that bypasses the
 * application still meets it.
 */

/** The client's floor: a certificate needs at least 80 % on the final exam. */
export const CERTIFICATE_MIN_EXAM_PERCENT = 80

/** Why a learner may not (yet) receive a certificate. */
export type CertificateDenial =
  | 'no_certificate_offer'
  | 'no_access'
  | 'lessons_incomplete'
  | 'final_exam_not_attempted'
  | 'final_exam_below_threshold'
  | 'lookup_failed'

/** One recorded attempt on the final exam, as stored. */
export interface ExamAttemptScore {
  score:    number | null
  maxScore: number | null
}

/** Everything the rule needs, and nothing else. */
export interface CertificateFacts {
  /** The entitlement seam's answer for this learner and course. */
  hasAccess:        boolean
  totalLessons:     number
  completedLessons: number
  /** The course's final exam, or null when the course has none. */
  finalExam:        { id: string; passingScore: number | null } | null
  /** The learner's attempts on THAT exam. Attempts on other quizzes never belong here. */
  attempts:         readonly ExamAttemptScore[]
}

export interface CertificateVerdict {
  eligible:          boolean
  /** Every reason that applies, in the order a learner should address them. */
  reasons:           CertificateDenial[]
  /** French, one short line per reason. Empty when eligible. */
  messages:          string[]
  /** False when the course issues no certificate at all. */
  offersCertificate: boolean
  totalLessons:      number
  completedLessons:  number
  remainingLessons:  number
  /** The score the final exam requires, in percent. */
  threshold:         number
  /** The learner's best final-exam score in percent, or null with no attempt. */
  bestExamPercent:   number | null
  examPassed:        boolean
  examQuizId?:       string
}

/** max(80, passing_score), capped at 100. A missing or absurd value never lowers the floor. */
export function certificateExamThreshold(passingScore: number | null | undefined): number {
  const authored = typeof passingScore === 'number' && Number.isFinite(passingScore)
    ? Math.ceil(passingScore)
    : 0
  return Math.min(100, Math.max(CERTIFICATE_MIN_EXAM_PERCENT, authored))
}

/** An attempt's score in percent, or null when it cannot be read as one. */
export function attemptPercent(a: ExamAttemptScore): number | null {
  if (typeof a.score !== 'number' || typeof a.maxScore !== 'number') return null
  if (!Number.isFinite(a.score) || !Number.isFinite(a.maxScore) || a.maxScore <= 0 || a.score < 0) return null
  return (a.score * 100) / a.maxScore
}

/**
 * Does this attempt reach the threshold?
 *
 * Cross-multiplied rather than divided, the same comparison the SQL function
 * makes, so the two can never disagree on a boundary score.
 */
export function attemptMeetsThreshold(a: ExamAttemptScore, threshold: number): boolean {
  if (attemptPercent(a) === null) return false
  return (a.score as number) * 100 >= threshold * (a.maxScore as number)
}

/** The learner-facing line for each reason. Short, French, never internal. */
export function certificateDenialMessage(
  reason: CertificateDenial,
  ctx: { remainingLessons?: number; bestExamPercent?: number | null; threshold?: number } = {},
): string {
  const threshold = ctx.threshold ?? CERTIFICATE_MIN_EXAM_PERCENT
  switch (reason) {
    case 'no_certificate_offer':
      return 'Cette formation ne délivre pas de certificat'
    case 'no_access':
      return 'Votre accès à cette formation n’est pas actif'
    case 'lessons_incomplete':
      return `Leçons restantes : ${ctx.remainingLessons ?? 0}`
    case 'final_exam_not_attempted':
      return `Examen final non passé (${threshold} % requis)`
    case 'final_exam_below_threshold': {
      // Floored for display, so a failing 79.6 is never shown as « 80 % ».
      const best = typeof ctx.bestExamPercent === 'number' ? Math.floor(ctx.bestExamPercent) : null
      return best === null
        ? `Examen final non réussi (${threshold} % requis)`
        : `Examen final non réussi : meilleur score ${best} %, ${threshold} % requis`
    }
    case 'lookup_failed':
    default:
      return 'Vérification impossible pour le moment. Réessayez dans quelques instants.'
  }
}

/** Decide. Pure: the same facts always give the same verdict. */
export function evaluateCertificateEligibility(f: CertificateFacts): CertificateVerdict {
  const totalLessons     = Math.max(0, f.totalLessons | 0)
  const completedLessons = Math.min(totalLessons, Math.max(0, f.completedLessons | 0))
  const remainingLessons = totalLessons - completedLessons

  const base = {
    totalLessons,
    completedLessons,
    remainingLessons,
    threshold: certificateExamThreshold(f.finalExam?.passingScore),
  }

  // No final exam: the course issues no certificate. Nothing else is worth
  // saying, and no other fact can change that.
  if (!f.finalExam) {
    return {
      ...base,
      eligible: false,
      reasons: ['no_certificate_offer'],
      messages: [certificateDenialMessage('no_certificate_offer')],
      offersCertificate: false,
      bestExamPercent: null,
      examPassed: false,
    }
  }

  const percents = f.attempts.map(attemptPercent).filter((p): p is number => p !== null)
  const bestExamPercent = percents.length > 0 ? Math.max(...percents) : null
  const examPassed = f.attempts.some(a => attemptMeetsThreshold(a, base.threshold))

  const reasons: CertificateDenial[] = []
  if (!f.hasAccess) reasons.push('no_access')
  // A course with no lessons cannot be completed, so it cannot be certified.
  if (totalLessons === 0 || completedLessons < totalLessons) reasons.push('lessons_incomplete')
  if (!examPassed) {
    reasons.push(bestExamPercent === null ? 'final_exam_not_attempted' : 'final_exam_below_threshold')
  }

  return {
    ...base,
    eligible: reasons.length === 0,
    reasons,
    messages: reasons.map(r => certificateDenialMessage(r, { ...base, bestExamPercent })),
    offersCertificate: true,
    bestExamPercent,
    examPassed,
    examQuizId: f.finalExam.id,
  }
}

/** The verdict when the facts could not be read. Fails closed. */
export function certificateLookupFailed(): CertificateVerdict {
  return {
    eligible: false,
    reasons: ['lookup_failed'],
    messages: [certificateDenialMessage('lookup_failed')],
    offersCertificate: true,
    totalLessons: 0,
    completedLessons: 0,
    remainingLessons: 0,
    threshold: CERTIFICATE_MIN_EXAM_PERCENT,
    bestExamPercent: null,
    examPassed: false,
  }
}
