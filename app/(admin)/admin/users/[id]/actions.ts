'use server'
import { requirePlatformAdmin } from '@/lib/auth/session'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent } from '@/lib/audit/log'
import { redirect } from 'next/navigation'
import { eraseVoiceDataForUser } from '@/lib/voice/erasure'

/**
 * User deletion (SEC-2 §6, closing SEC-1 finding F-7).
 *
 * Deletion is destructive and cascading: the auth.users row goes, and the
 * profile follows via ON DELETE CASCADE. In the SEC-1 incident this destroyed
 * the only remaining evidence about two unknown accounts.
 *
 * A snapshot of the subject is now captured BEFORE deletion and written to the
 * append-only audit_log, which deliberately has no foreign key to auth.users so
 * the record outlives the user it describes.
 *
 * Deleting the account cascades to the learner's voice sessions, and with them
 * the only references to their conversations at the voice provider. So the
 * provider copies are dealt with FIRST: each is deleted there, or queued for
 * retry without any link to the learner (lib/voice/erasure.ts). If a reference
 * can be neither deleted nor queued, the account is NOT deleted: the
 * administrator is told, and can retry. The audit record carries the counts.
 */
export async function deleteUser(formData: FormData) {
  const admin = await requirePlatformAdmin()

  const userId = formData.get('userId') as string
  if (!userId) throw new Error('Missing userId')

  const adminClient = createAdminClient()

  // A customer who paid is never deleted from here. The payment row would stay,
  // without its owner, while the access it bought, the certificates and the
  // record of the accepted conditions would all be erased.
  const { data: paid, error: paidError } = await adminClient
    .from('payments')
    .select('id')
    .eq('user_id', userId)
    .in('status', ['completed', 'refunded', 'pending', 'processing'])
    .limit(1)
  if (paidError || (paid ?? []).length > 0) {
    const refusal = paidError ? 'unreadable' : 'has_payment'
    await logAuditEvent({
      eventType: 'user.deleted', actorType: 'admin', actorId: admin.id, actorEmail: admin.email,
      subjectUserId: userId, method: 'admin_panel', outcome: 'failure', reason: `refused: ${refusal}`,
    })
    redirect(`/admin/users/${encodeURIComponent(userId)}?refus=${refusal}`)
  }

  // Snapshot the subject before it is destroyed (evidence preservation).
  const { data: subject } = await adminClient
    .from('profiles')
    .select('id, email, full_name, platform_role, created_at')
    .eq('id', userId)
    .maybeSingle()

  // Voice data at the provider, before the cascade destroys the references.
  const voice = await eraseVoiceDataForUser(adminClient, userId, {
    reason: 'account_deletion',
    apiKey: process.env.ELEVENLABS_API_KEY,
    deleteSessions: false,
  })
  if (!voice.ok) {
    await logAuditEvent({
      eventType: 'user.deleted', actorType: 'admin', actorId: admin.id, actorEmail: admin.email,
      subjectUserId: userId, subjectEmail: subject?.email ?? null, method: 'admin_panel', outcome: 'failure',
      reason: `voice_erasure_${voice.step}`,
    })
    redirect(`/admin/users/${encodeURIComponent(userId)}?refus=voice_pending`)
  }

  // Delete the Auth user — cascades to profile via FK
  const { error } = await adminClient.auth.admin.deleteUser(userId)

  if (error) {
    await logAuditEvent({
      eventType:     'user.deleted',
      actorType:     'admin',
      actorId:       admin.id,
      actorEmail:    admin.email,
      subjectUserId: userId,
      subjectEmail:  subject?.email ?? null,
      method:        'admin_panel',
      outcome:       'failure',
      reason:        error.message,
    })
    throw new Error(`Failed to delete user: ${error.message}`)
  }

  await logAuditEvent({
    eventType:     'user.deleted',
    actorType:     'admin',
    actorId:       admin.id,
    actorEmail:    admin.email,
    subjectUserId: userId,
    subjectEmail:  subject?.email ?? null,
    method:        'admin_panel',
    outcome:       'success',
    // Snapshot of the deleted row — exactly the evidence missing in SEC-1.
    metadata: {
      voiceErasure: { sessions: voice.sessions, providerDeleted: voice.providerDeleted, providerQueued: voice.providerQueued },
      deletedProfile: subject
        ? {
            email:         subject.email,
            full_name:     subject.full_name,
            platform_role: subject.platform_role,
            created_at:    subject.created_at,
          }
        : null,
    },
  })

  redirect('/admin/users')
}

const USER_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Erases a learner's voice data (for a request received by e-mail, for
 * instance) without deleting the account. Same procedure as the learner's own
 * request; the count of attempts already used stays.
 */
export async function eraseUserVoiceData(formData: FormData) {
  const admin = await requirePlatformAdmin()
  const userId = String(formData.get('userId') ?? '')
  if (!USER_ID.test(userId)) throw new Error('Missing userId')

  const outcome = await eraseVoiceDataForUser(createAdminClient(), userId, {
    reason: 'admin_request',
    apiKey: process.env.ELEVENLABS_API_KEY,
  })
  await logAuditEvent({
    eventType:     'voice.data_deleted',
    actorType:     'admin',
    actorId:       admin.id,
    actorEmail:    admin.email,
    subjectUserId: userId,
    method:        'admin_panel',
    outcome:       outcome.ok ? 'success' : 'failure',
    reason:        outcome.ok ? undefined : `erasure_${outcome.step}`,
    metadata:      outcome.ok
      ? { trigger: 'admin_request', sessions: outcome.sessions, providerDeleted: outcome.providerDeleted, providerNotDeleted: outcome.providerQueued }
      : { trigger: 'admin_request' },
  })
  if (!outcome.ok) redirect(`/admin/users/${userId}?refus=voice_erase`)
  redirect(`/admin/users/${userId}?voix=${outcome.providerQueued > 0 ? 'en_attente' : 'supprimees'}`)
}
