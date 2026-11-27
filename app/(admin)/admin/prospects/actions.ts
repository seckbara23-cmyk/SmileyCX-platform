'use server'
/**
 * « Renvoyer » for a contact or quote request the provider did not accept — CX-RAPID-09 (ADM-17).
 *
 * Platform-admin only, validated, rate-limited and audited whatever the outcome.
 * Only one caller can claim a request (068's compare-and-set), so a double click
 * cannot send it twice. It concerns mail only: nothing here touches access or money.
 */
import { headers } from 'next/headers'
import { redirect } from 'next/navigation'
import { revalidatePath } from 'next/cache'
import { requirePlatformAdmin } from '@/lib/auth/session'
import { rateLimitDb } from '@/lib/rate-limit'
import { logAuditEvent } from '@/lib/audit/log'
import { UuidSchema } from '@/lib/validation/schemas'
import { CONTACT_RECIPIENT_EMAIL } from '@/lib/email/contact-recipient'
import { sendProspectRequestEmail, type SendReceipt } from '@/lib/email'
import { claimProspectRetry, finishProspectRequest } from '@/lib/prospects/store'

const RETRY_LIMIT = { limit: 30, windowMs: 60 * 60 * 1000 }

function back(notice: string): never {
  revalidatePath('/admin/prospects')
  redirect(`/admin/prospects?notice=${encodeURIComponent(notice)}`)
}

function receivedAt(iso: string | null): string {
  const d = iso ? new Date(iso) : new Date()
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Africa/Dakar' }).format(d)
}

export async function retryProspectRequest(formData: FormData): Promise<void> {
  const admin = await requirePlatformAdmin()
  const h = await headers()
  const ip = h.get('x-forwarded-for')?.split(',')[0].trim() || h.get('x-real-ip') || 'unknown'
  const userAgent = (h.get('user-agent') ?? '').slice(0, 256)

  const parsed = UuidSchema.safeParse(formData.get('requestId'))
  if (!parsed.success) back('invalid')
  const requestId = parsed.data

  const rl = await rateLimitDb(`prospect-retry:${admin.id}`, RETRY_LIMIT)
  if (!rl.success) back('rate_limited')

  const claim = await claimProspectRetry(requestId)
  if (claim.kind === 'unavailable') back('unavailable')
  if (claim.kind === 'not_retryable') back('not_retryable')

  let receipt: SendReceipt
  if (!claim.request) {
    // Stored before a validation change, and no longer valid: kept failed, not sent.
    receipt = { accepted: false, code: 'stored_request_invalid' }
  } else {
    receipt = await sendProspectRequestEmail({
      from:    process.env.EMAIL_FROM,
      to:      CONTACT_RECIPIENT_EMAIL,
      replyTo: claim.request.email,
      data:    { request: claim.request, reference: claim.id, receivedAt: receivedAt(claim.createdAt) },
    })
  }
  await finishProspectRequest(claim.id, receipt)

  await logAuditEvent({
    eventType:  'prospect.request_resent',
    actorType:  'admin',
    actorId:    admin.id,
    actorEmail: admin.email,
    method:     'admin_panel',
    outcome:    receipt.accepted ? 'success' : 'failure',
    reason:     receipt.accepted ? null : receipt.code,
    ip,
    userAgent,
    // The request id only: what the visitor wrote stays in the request.
    metadata:   { requestId: claim.id, kind: claim.request?.kind ?? null },
  })

  back(receipt.accepted ? 'resent' : 'resend_failed')
}
