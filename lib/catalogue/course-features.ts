import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'

/**
 * What a course really contains, for its public page — CX-RAPID-09 CON-08.
 *
 * The page used to promise « Quiz par module » and « Certificat inclus » for
 * every course, including the free C1-F4, which has neither a quiz, nor an
 * exam, nor a certificate. Each claim is now derived from the course's rows.
 *
 * ── WHY THE SERVICE-ROLE CLIENT ───────────────────────────────────────────
 * `quizzes` is closed to visitors by RLS (anon reads 0 rows), so the visitor's
 * own client cannot tell whether a quiz exists. Only EXISTENCE is read here —
 * head-only counts, never a title, a question or an answer — and only three
 * booleans leave this module. Same shape as `courseRequiresFinalExam`.
 *
 * ── FAILS QUIET, NEVER LOUD ───────────────────────────────────────────────
 * Any lookup failure returns NO_CLAIMED_FEATURES: the page then promises
 * nothing it could not verify, rather than everything.
 */
export interface CourseFeatures {
  /** At least one quiz is attached to one of the course's modules. */
  readonly moduleQuizzes: boolean
  /** A course-scoped quiz (no module) exists: the final exam. */
  readonly finalExam: boolean
  /** The course leads to a certificate (see `offersCertificate`). */
  readonly certificate: boolean
}

export const NO_CLAIMED_FEATURES: CourseFeatures = Object.freeze({
  moduleQuizzes: false, finalExam: false, certificate: false,
})

/**
 * Whether the page may say a certificate is included.
 *
 * The single seam for the rule. A course with a final exam leads to a
 * certificate; a course without one (C1-F4) is presented as offering none,
 * which is what the client's catalogue says of it. If the certificate rules
 * gain an explicit per-course setting, read it here and nowhere else.
 */
export function offersCertificate(f: { finalExam: boolean }): boolean {
  return f.finalExam
}

export async function getCourseFeatures(courseId: string): Promise<CourseFeatures> {
  // No service-role client (a build or a test without secrets): nothing can be
  // verified, so nothing is claimed. A configuration fact, not a failure, so
  // it is not logged; the key itself is read by lib/supabase/admin alone.
  let admin: ReturnType<typeof createAdminClient>
  try {
    admin = createAdminClient()
  } catch {
    return NO_CLAIMED_FEATURES
  }
  try {
    const { data: modules, error: modErr } = await admin
      .from('modules')
      .select('id')
      .eq('course_id', courseId)
    if (modErr) throw new Error(`modules: ${modErr.message}`)
    const moduleIds = ((modules ?? []) as { id: string }[]).map(m => m.id)

    const [moduleQuizzes, exam] = await Promise.all([
      moduleIds.length > 0
        ? admin.from('quizzes').select('id', { count: 'exact', head: true }).in('module_id', moduleIds)
        : Promise.resolve({ count: 0, error: null }),
      admin.from('quizzes').select('id', { count: 'exact', head: true })
        .eq('course_id', courseId).is('module_id', null),
    ])
    if (moduleQuizzes.error) throw new Error(`module quizzes: ${moduleQuizzes.error.message}`)
    if (exam.error) throw new Error(`final exam: ${exam.error.message}`)

    const finalExam = (exam.count ?? 0) > 0
    return {
      moduleQuizzes: (moduleQuizzes.count ?? 0) > 0,
      finalExam,
      certificate: offersCertificate({ finalExam }),
    }
  } catch (err) {
    // The logger is loaded only here: it is heavy, and the public course page
    // should not pay for it on every render.
    const { createLogger } = await import('@/lib/logger')
    createLogger('catalogue/course-features').warn(
      { err: err instanceof Error ? err.message : String(err), courseId },
      'course features lookup failed — the page claims no quiz, exam or certificate')
    return NO_CLAIMED_FEATURES
  }
}

/**
 * The « Ce qui est inclus » list, from the facts above. Pure, so the page and
 * its tests share one definition of what each course may promise.
 */
export function includedItems(input: {
  modules: number
  lessons: number
  features: CourseFeatures
  isFree: boolean
}): string[] {
  const { modules, lessons, features, isFree } = input
  const items = [
    `${modules} module${modules > 1 ? 's' : ''}`,
    `${lessons} leçon${lessons > 1 ? 's' : ''}`,
  ]
  if (features.moduleQuizzes) items.push('Quiz par module')
  if (features.finalExam) items.push('Examen final')
  if (features.certificate) items.push('Certificat de réussite')
  items.push('Accès sur mobile et ordinateur')
  items.push(isFree ? 'Accès sans limite de durée' : 'Accès 6 mois')
  return items
}
