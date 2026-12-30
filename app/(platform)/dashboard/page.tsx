import { redirect } from 'next/navigation'
import Link from 'next/link'
import { BookOpen, Award, ArrowRight, Play, CheckCircle, ClipboardList, Star, ExternalLink, Mail, AlertTriangle } from 'lucide-react'
import { createClient } from '@/lib/supabase/server'
import ResendVerificationButton from './ResendVerificationButton'
import { learnerAccessEndDates } from '@/lib/entitlements/access-end-dates'
import { createAdminClient } from '@/lib/supabase/admin'
import { evaluateCertificateEligibility, type CertificateVerdict } from '@/lib/certificates/eligibility'
import IssueCertificateButton from '@/components/certificates/IssueCertificateButton'
import CourseProgressSummary from '@/components/learn/CourseProgressSummary'
import { classifyCourseQuizzes, summariseProgression, type CourseProgression } from '@/lib/learn/progression'
import { courseEntryLabel, resolveCourseEntry, orderedLessons, reviewHref, type CourseEntryKind, type OutlineModule } from '@/lib/learn/resume'
import { LESSON_OPENS_COLUMNS, lessonOpensFromResult } from '@/lib/learn/lesson-opens'
import type { Metadata } from 'next'

/** One row of the learner-safe `my_course_access` view (migration 037). */
interface CourseAccessRow {
  course_id:    string
  has_access:   boolean
  access_ended: boolean
}

/** The course embedded in an enrollment row, with only what progress needs. */
interface DashboardCourse {
  id:         string
  slug:       string
  title:      string
  cover_url?: string
  modules:    OutlineModule[]
}

/** One `enrollments` row as the dashboard reads it. */
interface DashboardEnrollment {
  id:          string
  course_id:   string
  enrolled_at: string
  courses:     DashboardCourse | null
}

export const metadata: Metadata = { title: 'Mon Espace' }

function formatDateFR(dateStr: string) {
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'medium' }).format(new Date(dateStr))
}

/** XP-LAUNCH-FINAL-18 — the access end date on each course card. Nothing when unknown. */
function AccessEndNote({ end }: { end: string | null | undefined }) {
  if (end === undefined) return null
  return (
    <p className="text-[11px] text-cx-gray -mt-1 mb-2.5">
      {end ? `Accès jusqu’au ${formatDateFR(end)}` : 'Accès sans limite de durée'}
    </p>
  )
}


export default async function DashboardPage() {
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  // XPA-6A: the dashboard is a learner's own space and always requires a
  // session. It previously sent anonymous visitors to /courses in pilot mode,
  // which quietly turned "you are not signed in" into "here is the catalogue".
  if (!user) redirect('/login?next=/dashboard')

  // ── XPA-6B: "Mes formations" is driven by ENTITLEMENTS ─────────────────
  // Q-L: an enrollment is an academic transcript, not a key. Listing
  // enrollments here would show a learner courses they can no longer open —
  // which is precisely the confusion the separation exists to prevent. The
  // enrollment is still what carries their progress; it is simply not what
  // decides whether the course appears.
  //
  // ── XP-PERF-01: one round trip after the identity check ──────────────
  //
  // This page used to wait five times in a row: the session, these reads, the
  // access end dates, then one progress query per course, then the
  // certificates. Each wait is a full trip to the database and back, and those
  // trips, not the queries themselves, dominated the page. None of the reads
  // below depends on another, so they now leave together and the page waits
  // once. Progress is computed per course in memory from the learner's own
  // completed lessons — the same rows the per-course queries returned, filtered
  // here instead of in the URL. Nothing is read that was not read before.
  //
  // CX-RAPID-09 S2-17 / S2-10: the same single wait, one more read in it.
  // The outline now carries `order_index` (the embed had no ordering, so "the
  // first incomplete lesson" followed database order: « Commencer » opened
  // module 2, lesson 2). The learner's quizzes and passing attempts are read in
  // EVERY mode, because the module quiz is a step of the journey and the
  // assessments are shown beside the progress. « Continuer » opens the first
  // incomplete lesson in that order. The quiz read is unfiltered on purpose: RLS returns only quizzes of courses this learner may open, and
  // each course picks its own rows in memory, so no second wait is needed.
  const [
    { data: profile },
    { data: accessRows },
    { data: enrollments },
    accessEnds,
    { data: certs },
    { data: completedRows },
    { data: attemptRows },
    { data: finalExamRows },
    { data: quizRows },
    opensResult,
  ] = await Promise.all([
    supabase.from('profiles').select('*').eq('id', user.id).single(),
    // The learner-safe view, NOT the entitlements table — that one is revoked
    // from every app role and would return 42501. The view carries no
    // provenance, no dates and no revocation reasons; it answers "may I open
    // this course, and did an access of mine end?" and nothing more.
    supabase.from('my_course_access').select('course_id, has_access, access_ended'),
    supabase
      .from('enrollments')
      .select('*, courses(*, modules(id, slug, title, order_index, lessons(id, slug, title, order_index, duration_minutes)))')
      .eq('user_id', user.id)
      .order('enrolled_at', { ascending: false }),
    // XP-LAUNCH-FINAL-18 — when each open course closes (six months for a
    // purchase). Display only, the learner's own rows, read on the server.
    learnerAccessEndDates(user.id),
    supabase
      .from('certificates')
      .select('id, certificate_number, issued_at, courses(title, slug)')
      .eq('user_id', user.id)
      .order('issued_at', { ascending: false }),
    supabase
      .from('lesson_progress')
      .select('lesson_id')
      .eq('user_id', user.id)
      .eq('is_completed', true),
    // CX-RAPID-09 (CER-06): the learner's attempts, in EVERY mode, with their
    // scores: the final exam is judged by the shared certificate rule on the
    // stored score, module quizzes keep their stored verdict.
    supabase.from('quiz_attempts').select('quiz_id, score, max_score, passed').eq('user_id', user.id),
    // Every course's final exam, in the same round trip. Structural data, read
    // with the service role so RLS on quizzes cannot hide an exam and turn
    // "not passed" into "no certificate offered".
    createAdminClient()
      .from('quizzes')
      .select('id, course_id, passing_score, created_at')
      .is('module_id', null)
      .is('lesson_id', null)
      .order('created_at', { ascending: true })
      .order('id', { ascending: true }),
    // CX-RAPID-09 (S2-10): the module quizzes of the courses this learner may
    // open (RLS-scoped); each course picks its own in memory.
    supabase.from('quizzes').select('id, module_id, course_id'),
    // S2-17: the lessons this learner opened, for « Continuer ». Optional: when
    // it cannot be read, the page resumes at the first incomplete lesson.
    supabase.from('lesson_opens').select(LESSON_OPENS_COLUMNS).eq('user_id', user.id)
      .then(r => r, () => null),
  ])

  if (!profile) redirect('/login')

  const access = (accessRows ?? []) as CourseAccessRow[]
  const accessibleCourseIds = new Set(access.filter(a => a.has_access).map(a => a.course_id))
  // Surfaced separately rather than silently vanishing: access disappearing
  // with no explanation reads as a bug.
  const lapsed = access.filter(a => !a.has_access && a.access_ended)

  // Progress is computed only for courses the learner may currently open.
  const activeEnrollments = ((enrollments ?? []) as DashboardEnrollment[]).filter(
    e => accessibleCourseIds.has(e.course_id),
  )

  const completedLessonIds = new Set((completedRows ?? []).map(r => r.lesson_id as string))
  // Null while openings are not recorded, or when they could not be read.
  const opens = lessonOpensFromResult(opensResult)

  type AttemptRow = { quiz_id: string; score: number | null; max_score: number | null; passed: boolean | null }
  const attempts     = (attemptRows ?? []) as AttemptRow[]
  // Stored verdicts. Module quizzes use them; the final exam is re-judged below.
  const passedByFlag = new Set(attempts.filter(a => a.passed === true).map(a => a.quiz_id))
  const allQuizzes    = (quizRows ?? []) as { id: string; module_id: string | null; course_id: string | null }[]

  type ProgressRow = {
    enrollment:  DashboardEnrollment
    progression: CourseProgression | null
    reviewUrl:   string
    continueUrl: string
    entryKind:   CourseEntryKind
    certificate: CertificateVerdict | null
  }
  // ── CX-RAPID-09 (CER-06): the certificate verdict asks the shared rule ──
  // The same evaluateCertificateEligibility the issuance action applies, fed
  // from rows already in hand: no extra wait.
  const finalExamOf = new Map<string, { id: string; passingScore: number | null }>()
  for (const q of (finalExamRows ?? []) as { id: string; course_id: string | null; passing_score: number | null }[]) {
    if (q.course_id && !finalExamOf.has(q.course_id)) finalExamOf.set(q.course_id, { id: q.id, passingScore: q.passing_score })
  }
  const certificateVerdict = (courseId: string, totalLessons: number, completedLessons: number): CertificateVerdict => {
    const exam = finalExamOf.get(courseId) ?? null
    return evaluateCertificateEligibility({
      // Only courses the learner may open reach this point.
      hasAccess: true,
      totalLessons,
      completedLessons,
      finalExam: exam,
      attempts: exam
        ? attempts.filter(a => a.quiz_id === exam.id).map(a => ({ score: a.score, maxScore: a.max_score }))
        : [],
    })
  }

  const progressData: ProgressRow[] = activeEnrollments.map(e => {
    const course = e.courses
    if (!course) {
      return { enrollment: e, progression: null, continueUrl: '/courses', reviewUrl: '/courses', entryKind: 'start' as const, certificate: null }
    }
    const modules   = course.modules ?? []
    const lessonIds = orderedLessons(modules).map(x => x.lesson.id)
    const { moduleQuizByModule } =
      classifyCourseQuizzes(allQuizzes, new Set(modules.map(m => m.id)), course.id)
    // The final exam named by the certificate rule (service role, created_at
    // then id), so progress and certificate judge the same quiz.
    const finalExamId = finalExamOf.get(course.id)?.id ?? null

    // CER-06: the final exam counts as passed only when the shared certificate
    // rule says so (score against max(80, passing_score)), never on `passed`.
    const certificate   = certificateVerdict(course.id, lessonIds.length, lessonIds.filter(id => completedLessonIds.has(id)).length)
    const passedQuizIds = new Set(passedByFlag)
    if (finalExamId) {
      passedQuizIds.delete(finalExamId)
      if (certificate.examPassed) passedQuizIds.add(finalExamId)
    }

    const progression = summariseProgression({
      lessonIds,
      completedLessonIds: completedLessonIds,
      moduleQuizIds:      Array.from(moduleQuizByModule.values()),
      finalExamId,
      passedQuizIds,
    })
    const entry = resolveCourseEntry({
      courseSlug: course.slug,
      modules,
      completedLessonIds,
      opens, // rows of other courses are ignored: their lessons are not in this outline
      moduleQuizByModule,
      finalExamId,
      passedQuizIds,
    })
    return { enrollment: e, progression, continueUrl: entry.href, entryKind: entry.kind, reviewUrl: reviewHref(course.slug, modules), certificate }
  })

  const courseSlugById = new Map(
    (enrollments ?? [])
      .filter((e: { courses: { slug: string } | null }) => e.courses)
      .map((e: { course_id: string; courses: { slug: string } }) => [e.course_id, e.courses.slug]),
  )

  const courseTitleById = new Map(
    (enrollments ?? [])
      .filter((e: { courses: { title: string } | null }) => e.courses)
      .map((e: { course_id: string; courses: { title: string } }) => [e.course_id, e.courses.title]),
  )

  const firstName         = (profile.first_name || profile.full_name || profile.email).split(' ')[0]
  const emailVerified     = Boolean(user.email_confirmed_at)
  const accountStatus     = (profile.account_status as string | undefined) ?? 'active'
  // « Terminée » = the whole journey (every lesson, every module quiz, the
  // final exam passed under the shared rule), or a certificate already held.
  // Lessons alone are 100 % progress, not a finished course.
  const hasCertificate = (slug: string | undefined) => (certs ?? []).some(ct =>
    (ct.courses as unknown as { slug: string } | null)?.slug === slug)
  const isFinished = (p: ProgressRow) => !!p.progression?.journeyComplete
    || (!!p.progression?.lessonsComplete && hasCertificate(p.enrollment.courses?.slug))
  const inProgress        = progressData.filter(p => !isFinished(p))
  const completedCourses  = progressData.filter(isFinished)
  const totalLessonsDone  = progressData.reduce((n, p) => n + (p.progression?.lessons.completed ?? 0), 0)

  return (
    <div className="bg-light min-h-screen py-8 md:py-10">
      <div className="cx-container max-w-5xl">

        {/* Welcome */}
        <div className="mb-6">
          <h1 className="text-xl md:text-2xl font-extrabold text-dark">Bonjour, {firstName} 👋</h1>
          <p className="text-sm text-cx-gray mt-0.5">Votre espace d&apos;apprentissage XP Client Academy</p>
        </div>

        {/* ── Account status (XPA-6A) ───────────────────────────────────────
            Stated plainly rather than inferred from an empty screen. A learner
            whose email is unverified or whose account is suspended should be
            told so, not left wondering why nothing works. */}
        {!emailVerified && (
          <div className="cx-card p-4 mb-4 border-amber-300 bg-amber-50/60">
            <div className="flex items-start gap-3">
              <Mail className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
              <div className="flex-1 min-w-0">
                <p className="font-bold text-dark text-sm mb-1">Confirmez votre adresse email</p>
                <p className="text-xs text-cx-gray leading-relaxed mb-2">
                  Votre adresse <strong className="text-dark">{profile.email}</strong> n&apos;a pas
                  encore été confirmée. La confirmation est nécessaire pour accéder au contenu des
                  formations.
                </p>
                <ResendVerificationButton email={profile.email} />
              </div>
            </div>
          </div>
        )}

        {accountStatus !== 'active' && (
          <div className="cx-card p-4 mb-4 border-red-300 bg-red-50/60">
            <div className="flex items-start gap-3">
              <AlertTriangle className="w-5 h-5 text-red-600 shrink-0 mt-0.5" />
              <div>
                <p className="font-bold text-dark text-sm mb-1">Compte {accountStatus === 'suspended' ? 'suspendu' : 'désactivé'}</p>
                <p className="text-xs text-cx-gray leading-relaxed">
                  Votre compte n&apos;est pas actif. <Link href="/contact" className="underline">Contactez-nous</Link> pour rétablir votre accès.
                </p>
              </div>
            </div>
          </div>
        )}

        {/* Stats strip */}
        {/* Two by two on a phone: four side by side left room for « Fo… », « Ce… ». */}
        <div className="cx-card grid grid-cols-2 sm:grid-cols-4 gap-px bg-black/[0.06] mb-7 overflow-hidden">
          {([
            { Icon: BookOpen,    value: enrollments?.length ?? 0, label: 'Formation(s)',      color: 'text-primary' },
            { Icon: Play,        value: totalLessonsDone,          label: 'Leçons terminées',  color: 'text-secondary' },
            { Icon: Award,       value: certs?.length ?? 0,        label: 'Certificat(s)',     color: 'text-amber-500' },
            { Icon: CheckCircle, value: completedCourses.length,   label: 'Terminée(s)',       color: 'text-success' },
          ] as const).map(({ Icon, value, label, color }) => (
            <div key={label} className="bg-white flex items-center gap-2.5 px-3 sm:px-5 py-4 min-w-0">
              <Icon className={`w-4 h-4 shrink-0 ${color}`} />
              <div className="min-w-0">
                <p className="text-base font-extrabold text-dark leading-none">{value}</p>
                <p className="text-[11px] text-cx-gray mt-0.5">{label}</p>
              </div>
            </div>
          ))}
        </div>

        {/* ── In Progress ────────────────────────────────────────── */}
        {inProgress.length > 0 && (
          <section className="mb-7">
            <div className="flex items-center justify-between mb-3">
              <h2 className="text-sm font-extrabold text-dark flex items-center gap-1.5">
                <Play className="w-3.5 h-3.5 text-primary" /> En cours
              </h2>
              <Link href="/courses" className="text-xs text-primary font-semibold hover:underline flex items-center gap-1">
                Voir les formations <ArrowRight className="w-3 h-3" />
              </Link>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {inProgress.map(({ enrollment, progression, continueUrl, entryKind, certificate }) => {
                const c = enrollment.courses
                if (!c || !progression) return null

                const CtaIcon = entryKind === 'module-quiz' ? ClipboardList
                              : entryKind === 'final-exam'  ? Star
                              : entryKind === 'certificate' ? Award
                              : Play
                const ctaClass = entryKind === 'module-quiz' ? 'bg-secondary'
                               : entryKind === 'final-exam'  ? 'bg-gradient-to-r from-amber-600 to-amber-400'
                               : entryKind === 'certificate' ? 'bg-success'
                               : 'bg-primary'
                const stepChip = entryKind === 'module-quiz' ? { label: 'Quiz du module',  cls: 'text-secondary-ink bg-secondary/10' }
                               : entryKind === 'final-exam'  ? { label: 'Examen final',    cls: 'text-amber-700 bg-amber-100' }
                               : entryKind === 'certificate' ? { label: 'Certificat',      cls: 'text-success-ink bg-green-50' }
                               : entryKind === 'start'       ? { label: 'Non commencée',   cls: 'text-cx-gray bg-light border border-black/[0.08]' }
                               :                               { label: 'En cours',        cls: 'text-primary bg-primary/10' }

                return (
                  <div key={enrollment.id} className="cx-card p-4">
                    <div className="flex items-start gap-2 mb-2.5">
                      <p className="font-bold text-dark text-sm leading-snug flex-1 min-w-0">{c.title}</p>
                      <span className={`shrink-0 text-[10px] font-bold px-2 py-0.5 rounded-full ${stepChip.cls}`}>
                        {stepChip.label}
                      </span>
                    </div>
                    <AccessEndNote end={accessEnds.get(enrollment.course_id)} />
                    <CourseProgressSummary
                      className="mb-3"
                      progression={progression}
                      /* CER-06, in the certificate slot: say why the certificate is not there yet. */
                      certificate={entryKind === 'final-exam' && certificate && !certificate.examPassed ? (
                        <p className="text-[11px] text-amber-700 mt-1">
                          {certificate.messages.find(m => m.startsWith('Examen final'))}
                        </p>
                      ) : null}
                    />
                    <Link
                      href={continueUrl}
                      className={`flex items-center justify-center gap-2 px-4 py-2 text-white font-semibold rounded-cx hover:opacity-90 transition-opacity text-sm w-full ${ctaClass}`}
                    >
                      <CtaIcon className="w-3.5 h-3.5" />
                      {courseEntryLabel(entryKind)}
                    </Link>
                  </div>
                )
              })}
            </div>
          </section>
        )}

        {/* ── Completed ──────────────────────────────────────────── */}
        {completedCourses.length > 0 && (
          <section className="mb-7">
            <h2 className="text-sm font-extrabold text-dark flex items-center gap-1.5 mb-3">
              <CheckCircle className="w-3.5 h-3.5 text-success" /> Formations terminées
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {completedCourses.map(({ enrollment, progression, reviewUrl, certificate }) => {
                const c = enrollment.courses
                if (!c) return null
                const cert = (certs ?? []).find(ct => {
                  const ctCourses = ct.courses as unknown as { slug: string } | null
                  return ctCourses?.slug === c.slug
                })
                return (
                  <div key={enrollment.id} className="cx-card p-4 border-success/25">
                    <div className="flex items-start gap-2 mb-2.5">
                      <p className="font-bold text-dark text-sm leading-snug flex-1">{c.title}</p>
                      <span className="shrink-0 text-[10px] font-bold px-2 py-0.5 rounded-full text-success-ink bg-green-50">
                        Terminée
                      </span>
                    </div>
                    <AccessEndNote end={accessEnds.get(enrollment.course_id)} />
                    {progression && <CourseProgressSummary className="mb-3" progression={progression} />}
                    <div className="flex gap-2">
                      <Link
                        href={reviewUrl}
                        className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 bg-light border border-black/[0.08] text-cx-gray font-semibold rounded-cx hover:bg-white transition-colors text-sm"
                      >
                        Revoir
                      </Link>
                      {cert ? (
                        <Link
                          href={`/certificates/${cert.id}`}
                          className="flex items-center gap-1.5 px-3 py-2 bg-success/10 text-success-ink font-semibold rounded-cx hover:bg-success/20 transition-colors text-sm"
                        >
                          <Award className="w-3.5 h-3.5" /> Certificat
                        </Link>
                      ) : certificate?.eligible ? (
                        // CER-01: a POST that answers on the spot, then opens the certificate.
                        <IssueCertificateButton
                          courseId={c.id}
                          label="Obtenir"
                          className="flex items-center gap-1.5 px-3 py-2 bg-success-ink text-white font-semibold rounded-cx hover:opacity-90 transition-colors text-sm disabled:opacity-60"
                        />
                      ) : null}
                    </div>
                  </div>
                )
              })}
            </div>
          </section>
        )}

        {/* ── Empty state (XPA-6A) ───────────────────────────────────────────
            Honest and commercial. It says "you are not enrolled", not "browse
            the catalogue", because a published course is NOT an accessible one:
            having an account and having access are separate facts, and a
            dashboard that blurs them sets up a support ticket. */}
        {progressData.length === 0 && (
          <div className="cx-card p-8 text-center mb-7">
            <BookOpen className="w-10 h-10 text-primary/30 mx-auto mb-3" />
            <h3 className="font-bold text-dark mb-1.5">
              Vous n&apos;êtes inscrit à aucune formation
            </h3>
            <p className="text-sm text-cx-gray mb-1.5 max-w-md mx-auto leading-relaxed">
              Votre compte est créé. L&apos;accès à chaque formation s&apos;ouvre séparément.
            </p>
            <p className="text-xs text-cx-gray/80 mb-5 max-w-md mx-auto leading-relaxed">
              Choisissez une formation dans le catalogue&nbsp;: sa page indique comment y accéder.
              Une question&nbsp;? <Link href="/contact" className="underline">Contactez-nous</Link>.
            </p>
            <div className="flex flex-wrap gap-2 justify-center">
              <Link
                href="/courses"
                className="inline-flex items-center gap-2 px-5 py-2.5 bg-secondary text-footer font-bold rounded-cx hover:bg-secondary-dark transition-all text-sm"
              >
                Voir les formations <ArrowRight className="w-4 h-4" />
              </Link>
            </div>
          </div>
        )}

        {/* ── Lapsed access (XPA-6B) ──────────────────────────────────────
            An expired or revoked access disappearing without explanation reads
            as a bug. Naming it — and saying the progress is kept — is the whole
            point of separating the two lifecycles (Q-L). */}
        {lapsed.length > 0 && (
          <section className="mb-7">
            <h2 className="text-sm font-extrabold text-dark mb-3">Accès terminés</h2>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {lapsed.map(a => (
                <div key={a.course_id} className="cx-card p-4 border-black/[0.08]">
                  <p className="font-bold text-dark text-sm leading-snug mb-1">
                    {courseTitleById.get(a.course_id) ?? 'Formation'}
                  </p>
                  <p className="text-xs text-cx-gray leading-relaxed mb-2">
                    Votre accès à cette formation n&apos;est plus actif.
                  </p>
                  <p className="text-[11px] text-cx-gray/80 leading-relaxed">
                    Votre progression, vos résultats et vos certificats sont conservés.{' '}
                    <Link href="/contact" className="underline">Contactez-nous</Link> pour rétablir votre accès.
                  </p>
                  {courseSlugById.get(a.course_id) && (
                    <Link
                      href={`/courses/${courseSlugById.get(a.course_id)}`}
                      className="inline-flex mt-2 text-xs font-semibold text-primary hover:underline"
                    >
                      Renouveler mon accès (6 mois)
                    </Link>
                  )}
                </div>
              ))}
            </div>
          </section>
        )}

        {/* Certificates empty state — shown only once there is nothing else to
            report, so the page never looks empty AND silent at the same time. */}
        {progressData.length === 0 && (certs ?? []).length === 0 && (
          <div className="cx-card p-5 text-center">
            <Award className="w-7 h-7 text-amber-500/30 mx-auto mb-2" />
            <p className="text-sm font-bold text-dark mb-0.5">Aucun certificat</p>
            <p className="text-xs text-cx-gray">
              Vos certificats apparaîtront ici une fois une formation terminée.
            </p>
          </div>
        )}

        {/* ── Certificates ───────────────────────────────────────── */}
        {(certs ?? []).length > 0 && (
          <section>
            <h2 className="text-sm font-extrabold text-dark mb-3 flex items-center gap-1.5">
              <Award className="w-3.5 h-3.5 text-amber-500" /> Mes certificats
            </h2>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
              {(certs ?? []).map((certRaw) => {
                const cert = certRaw as unknown as {
                  id: string; certificate_number: string; issued_at: string
                  courses: { title: string; slug: string }
                }
                return (
                  <div key={cert.id} className="cx-card p-4">
                    <div className="flex items-start gap-3 mb-3">
                      <div className="w-9 h-9 rounded-xl bg-gradient-to-br from-amber-400 to-amber-600 flex items-center justify-center shrink-0">
                        <Award className="w-4 h-4 text-white" />
                      </div>
                      <div className="flex-1 min-w-0">
                        <p className="font-semibold text-dark text-sm leading-tight">{cert.courses?.title}</p>
                        <p className="text-[11px] text-cx-gray mt-0.5 font-mono">{cert.certificate_number}</p>
                        <p className="text-[11px] text-cx-gray">Délivré le {formatDateFR(cert.issued_at)}</p>
                      </div>
                    </div>
                    <div className="flex gap-1.5">
                      <Link
                        href={`/certificates/${cert.id}`}
                        className="flex-1 flex items-center justify-center gap-1.5 px-3 py-1.5 bg-primary text-white text-xs font-semibold rounded-lg hover:bg-primary/90 transition-colors"
                      >
                        <Award className="w-3 h-3" /> Voir
                      </Link>
                      <Link
                        href={`/verify-certificate/${cert.id}`}
                        target="_blank"
                        className="flex items-center gap-1 px-3 py-1.5 bg-light border border-black/[0.08] text-cx-gray text-xs font-semibold rounded-lg hover:bg-white transition-colors"
                      >
                        <ExternalLink className="w-3 h-3" /> Vérifier
                      </Link>
                      {/* CER-03: always a real download, rendered on request. */}
                      <a
                        href={`/api/certificates/${cert.id}/download`}
                        download
                        className="flex items-center gap-1 px-3 py-1.5 bg-success/10 text-success-ink text-xs font-semibold rounded-lg hover:bg-success/20 transition-colors"
                      >
                        PDF
                      </a>
                    </div>
                  </div>
                )
              })}
            </div>
          </section>
        )}

      </div>
    </div>
  )
}
