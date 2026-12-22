import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { createLogger } from '@/lib/logger'
import { sendManagerPaymentNotification } from '@/lib/email'
import { resolveContactRecipient } from '@/lib/email/contact-recipient'
import { isMissingObject } from '@/lib/prospects/store'
import { formatPrice } from '@/lib/utils/cn'
import type { ManagerPaymentKind } from '@/lib/email/templates/manager-payment'

const log = createLogger('notifications/manager')

/**
 * Tells the academy's mailbox about a new order or a failed payment — CX-RAPID-09 (ADM-17).
 *
 * Called by the payment reconciliation AFTER the payment's state is committed, and only
 * on the transition itself: a fresh completion (never `already_completed`), or the
 * compare-and-set that moved an opened payment to failed or cancelled. Both happen once
 * per payment, so this is sent at most once per payment. Migration 068's ledger
 * (`manager_notifications`, unique per payment and kind) holds that again in the
 * database; without 068 the transition alone holds it.
 *
 * It NEVER throws, returns nothing a caller acts on, and touches no payment row: the
 * caller passes the facts it already holds. A failure is logged with the payment id
 * and a code, nothing else.
 */

export interface ManagerPaymentFacts {
  readonly paymentId: string
  readonly reference: string
  readonly amount: number | string
  readonly currency: string
  readonly courseId: string | null
  readonly packId?: string | null
  /** For `payment_failed`: what the provider said. */
  readonly outcome?: 'failed' | 'cancelled'
}

export type ManagerNotifyResult = 'sent' | 'already_sent' | 'failed'

export async function notifyManagerOfPayment(
  kind: ManagerPaymentKind,
  facts: ManagerPaymentFacts,
): Promise<ManagerNotifyResult> {
  try {
    const admin = createAdminClient()

    // 1. Claim the (payment, kind) pair. Null with no error: it was already claimed.
    let ledgerId: string | null = null
    const claim = await admin.rpc('manager_notification_claim', { p_kind: kind, p_payment_id: facts.paymentId })
    if (claim.error) {
      if (isMissingObject(claim.error)) log.warn({ paymentId: facts.paymentId, kind }, 'notification ledger not available (migration 068 not applied); sending on the transition alone')
      else log.error({ paymentId: facts.paymentId, kind }, 'notification ledger refused the claim; sending on the transition alone')
    } else if (typeof claim.data === 'string') {
      ledgerId = claim.data
    } else {
      log.info({ paymentId: facts.paymentId, kind }, 'manager already notified for this payment')
      return 'already_sent'
    }

    // 2. What was bought. A title that cannot be read does not stop the notice.
    const productTitle = (await titleOf(facts.courseId, facts.packId ?? null)) ?? 'Formation'

    // 3. Send, then record.
    const receipt = await sendManagerPaymentNotification(resolveContactRecipient(), {
      kind,
      outcome: facts.outcome,
      productTitle,
      amount: formatPrice(Number(facts.amount), facts.currency),
      reference: facts.reference,
      occurredAt: new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeStyle: 'short', timeZone: 'Africa/Dakar' }).format(new Date()),
    })
    if (ledgerId) {
      const { error } = await admin.rpc('manager_notification_finish', {
        p_id: ledgerId,
        p_message_id: receipt.accepted ? receipt.messageId : null,
        p_error_code: receipt.accepted ? null : receipt.code,
      })
      if (error) log.error({ paymentId: facts.paymentId, kind }, 'could not record the notification outcome')
    }
    if (!receipt.accepted) {
      log.error({ paymentId: facts.paymentId, kind, code: receipt.code }, 'manager notification NOT sent')
      return 'failed'
    }
    log.info({ paymentId: facts.paymentId, kind }, 'manager notification handed to the provider')
    return 'sent'
  } catch {
    log.error({ paymentId: facts.paymentId, kind }, 'manager notification threw')
    return 'failed'
  }
}

async function titleOf(courseId: string | null, packId: string | null): Promise<string | null> {
  try {
    const admin = createAdminClient()
    if (packId) {
      const { data } = await admin.from('course_packs').select('title').eq('id', packId).maybeSingle()
      return (data as { title?: string } | null)?.title ?? null
    }
    if (courseId) {
      const { data } = await admin.from('courses').select('title').eq('id', courseId).maybeSingle()
      return (data as { title?: string } | null)?.title ?? null
    }
    return null
  } catch {
    return null
  }
}

// ── the admin list ──────────────────────────────────────────────────────────

export interface ManagerNotificationView {
  readonly id: string
  readonly kind: ManagerPaymentKind
  readonly status: 'pending' | 'sent' | 'failed'
  readonly lastErrorCode: string | null
  readonly deliveryEvent: string | null
  readonly createdAt: string
}

/** The newest notices, or null when the ledger is not available. Never throws. */
export async function listManagerNotifications(limit = 50): Promise<ManagerNotificationView[] | null> {
  try {
    const { data, error } = await createAdminClient()
      .from('manager_notifications')
      .select('id, kind, delivery_status, last_error_code, delivery_event, created_at')
      .order('created_at', { ascending: false })
      .limit(limit)
    if (error) return null
    return ((data ?? []) as Record<string, unknown>[]).map(r => ({
      id: String(r.id),
      kind: r.kind === 'payment_failed' ? 'payment_failed' : 'order_completed',
      status: r.delivery_status === 'sent' || r.delivery_status === 'failed' ? r.delivery_status : 'pending',
      lastErrorCode: typeof r.last_error_code === 'string' ? r.last_error_code : null,
      deliveryEvent: typeof r.delivery_event === 'string' ? r.delivery_event : null,
      createdAt: String(r.created_at),
    }))
  } catch {
    return null
  }
}
