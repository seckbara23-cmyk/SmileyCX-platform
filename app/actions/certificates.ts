'use server'

import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { UuidSchema } from '@/lib/validation/schemas'
import { resolveCourseAccessById } from '@/lib/auth/course-access'
import {
  issueCertificateFor,
  certificateStatusFor,
  type IssueCertificateResult,
  type CertificateStatus,
} from '@/lib/certificates/issue'

/**
 * CX-RAPID-09 (CER-06 / CER-01) — « Obtenir mon certificat ».
 *
 * The ONLY way a learner obtains a certificate: an explicit POST, never a page
 * load. The caller names a course and nothing else. Who is asking comes from
 * the verified session through the entitlement seam; whether they earned it is
 * decided on the server by the shared rule; the row is written with the service
 * role. A direct call with a crafted payload therefore meets exactly the checks
 * the button does.
 *
 * Idempotent: an existing certificate is returned, never duplicated. The
 * result carries the certificate's id so the page can confirm at once, and the
 * dashboard is revalidated so no manual reload is needed.
 */
const Input = z.object({ courseId: UuidSchema })

export async function issueCertificate(input: { courseId: string }): Promise<IssueCertificateResult> {
  const parsed = Input.safeParse(input)
  if (!parsed.success) return { ok: false, error: 'Données invalides.' }
  const { courseId } = parsed.data

  const access = await resolveCourseAccessById(courseId)
  if (!access.userId) return { ok: false, error: 'Connectez-vous pour obtenir votre certificat.' }

  const result = await issueCertificateFor({
    userId:    access.userId,
    courseId,
    hasAccess: access.allowed,
  })

  if (result.ok) {
    revalidatePath('/dashboard')
    revalidatePath(`/certificates/${result.certificateId}`)
  }
  return result
}

/**
 * Read-only: where the learner stands for this course's certificate. Used by
 * the exam result (CER-01), which cannot run the rule in the browser. The
 * subject is the session's learner, never a parameter.
 */
export async function certificateStatus(input: { courseId: string }): Promise<CertificateStatus> {
  const parsed = Input.safeParse(input)
  if (!parsed.success) return { state: 'unavailable', messages: [] }
  const access = await resolveCourseAccessById(parsed.data.courseId)
  if (!access.userId) return { state: 'signed_out', messages: [] }
  return certificateStatusFor({ userId: access.userId, courseId: parsed.data.courseId, hasAccess: access.allowed })
}
