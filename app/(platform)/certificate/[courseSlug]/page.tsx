import { redirect } from 'next/navigation'
import Link from 'next/link'
import { Award, AlertTriangle, ArrowLeft, Star } from 'lucide-react'
import { createClient } from '@/lib/supabase/server'
import { PILOT_MODE } from '@/lib/pilot'
import { resolveCourseAccess } from '@/lib/auth/course-access'
import { resolveCertificateEligibility } from '@/lib/learn/assessment'
import IssueCertificateButton from '@/components/certificates/IssueCertificateButton'
import type { Metadata } from 'next'
import type { ReactNode } from 'react'

export const metadata: Metadata = { title: 'Certificat de réussite' }

interface Props { params: Promise<{ courseSlug: string }> }

/**
 * Where a learner learns whether they can have their certificate.
 *
 * ── CX-RAPID-09 (CER-06 / CER-01): THIS PAGE NO LONGER WRITES ─────────────
 *
 * It used to INSERT the certificate while rendering — a GET with a side
 * effect, behind a lessons-only check. It now only reads and explains:
 *
 *   * a learner who already holds a valid certificate is taken to it;
 *   * an eligible learner gets a button that POSTs the issuance action;
 *   * anyone else is told, in words, what is missing (« Leçons restantes : 3 »,
 *     « Examen final non réussi … ») with a link to the next step.
 *
 * ACCESS (the entitlement seam) and ELIGIBILITY (the shared rule) remain two
 * separate questions, asked in that order (UAT-ACCESS-01). The action asks
 * both again on the server; this page never decides anything on its own.
 */
export default async function CertificatePage({ params }: Props) {
  const { courseSlug } = await params
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) redirect(PILOT_MODE ? '/courses' : '/login')

  const { data: course } = await supabase
    .from('courses')
    .select('id, title, slug')
    .eq('slug', courseSlug)
    .maybeSingle()

  if (!course) redirect('/dashboard')

  // Read-only: a certificate already issued is simply shown. It stays the
  // learner's after their access ends, so this comes before the access gate.
  const { data: existingCert } = await supabase
    .from('certificates')
    .select('id')
    .eq('user_id', user.id)
    .eq('course_id', course.id)
    .eq('status', 'valid')
    .order('issued_at', { ascending: true })
    .limit(1)
    .maybeSingle()

  if (existingCert) redirect(`/certificates/${existingCert.id}`)

  const access = await resolveCourseAccess(courseSlug)
  if (!access.allowed) redirect(`/courses/${courseSlug}`)

  const eligibility = await resolveCertificateEligibility(user.id, course.id as string, {
    hasAccess: access.allowed,
  })

  const examHref   = `/learn/${courseSlug}/final-exam`
  const courseHref = `/courses/${courseSlug}`

  // The learner is told what is missing, with the next step. Nothing is written.
  if (!eligibility.eligible) {
    return (
      <CertificateFrame title={course.title as string} courseHref={courseHref}>
        <div className="flex items-start gap-2 p-3 rounded-lg bg-amber-50 border border-amber-200 mb-4">
          <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
          <div>
            <p className="text-sm font-semibold text-dark mb-1">Certificat pas encore disponible</p>
            <ul className="text-sm text-dark space-y-0.5">
              {eligibility.messages.map(m => <li key={m}>{m}</li>)}
            </ul>
          </div>
        </div>
        {eligibility.offersCertificate && (
          <p className="text-xs text-cx-gray mb-4">
            Le certificat est délivré lorsque toutes les leçons sont terminées et que
            l&apos;examen final est réussi avec au moins {eligibility.threshold}&nbsp;%.
            Les quiz de module sont des entraînements : ils ne bloquent pas le certificat.
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {eligibility.remainingLessons > 0 && (
            <Link href={courseHref} className="inline-flex items-center gap-2 px-4 py-2 bg-primary text-white text-sm font-semibold rounded-cx hover:bg-primary/90">
              Reprendre les leçons
            </Link>
          )}
          {eligibility.offersCertificate && !eligibility.examPassed && (
            <Link href={examHref} className="inline-flex items-center gap-2 px-4 py-2 bg-amber-500 text-white text-sm font-semibold rounded-cx hover:bg-amber-600">
              <Star className="w-4 h-4" /> Passer l&apos;examen final
            </Link>
          )}
        </div>
      </CertificateFrame>
    )
  }

  return (
    <CertificateFrame title={course.title as string} courseHref={courseHref}>
      <p className="text-sm text-dark mb-4">
        Toutes les leçons sont terminées et l&apos;examen final est réussi
        {eligibility.bestExamPercent !== null && <> ({Math.floor(eligibility.bestExamPercent)}&nbsp;%)</>}.
        Votre certificat peut être délivré.
      </p>
      <IssueCertificateButton courseId={course.id as string} />
    </CertificateFrame>
  )
}

function CertificateFrame({ title, courseHref, children }: { title: string; courseHref: string; children: ReactNode }) {
  return (
    <div className="bg-light min-h-screen py-10">
      <div className="cx-container max-w-xl">
        <Link href={courseHref} className="inline-flex items-center gap-1.5 text-sm text-cx-gray hover:text-dark mb-5">
          <ArrowLeft className="w-4 h-4" /> Retour à la formation
        </Link>
        <div className="cx-card p-6">
          <div className="flex items-start gap-3 mb-4">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-amber-400 to-amber-600 flex items-center justify-center shrink-0">
              <Award className="w-5 h-5 text-white" />
            </div>
            <div className="min-w-0">
              <h1 className="text-lg font-extrabold text-dark leading-snug">Certificat de réussite</h1>
              <p className="text-sm text-cx-gray">{title}</p>
            </div>
          </div>
          {children}
        </div>
      </div>
    </div>
  )
}
