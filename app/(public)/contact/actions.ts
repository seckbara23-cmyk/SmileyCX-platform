'use server'

import { headers } from 'next/headers'
import { CONTACT_RECIPIENT_EMAIL } from '@/lib/email/contact-recipient'
import { HONEYPOT_FIELD, PROSPECT_FIELDS, ELAPSED_FIELD } from '@/lib/prospects/request'
import { submitProspectRequest, type ProspectSubmitResult } from '@/lib/prospects/submit'

/**
 * The /contact form — questions and enterprise quote requests (CX-RAPID-09, ADM-17).
 *
 * Routing is decided here and nowhere else:
 *   * to       — CONTACT_RECIPIENT_EMAIL, the academy's official mailbox unless an
 *                operator sets one valid override (see lib/email/contact-recipient.ts);
 *   * from     — EMAIL_FROM, the verified sending identity. There is no fallback
 *                sender: without it nothing can be sent, and the visitor is told so;
 *   * reply-to — the visitor, so the manager answers with « Répondre ».
 *
 * Everything else — the checks, the send, the honest answer — is in
 * lib/prospects/submit.ts. Only the named fields are read from the form.
 */
export async function sendContactMessage(formData: FormData): Promise<ProspectSubmitResult> {
  const h = await headers()
  const ip = h.get('x-forwarded-for')?.split(',')[0].trim() || h.get('x-real-ip') || 'unknown'

  const raw: Record<string, string> = {}
  for (const key of [...PROSPECT_FIELDS, HONEYPOT_FIELD, ELAPSED_FIELD]) {
    const value = formData.get(key)
    if (typeof value === 'string') raw[key] = value
  }

  return submitProspectRequest(raw, {
    recipient: CONTACT_RECIPIENT_EMAIL,
    sender:    process.env.EMAIL_FROM,
    ip,
  })
}
