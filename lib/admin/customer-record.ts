import 'server-only'
/**
 * One learner's orders, acceptances and account state, for the administration.
 *
 * Service-role reads. The page that renders them has already called
 * requirePlatformAdmin(). Each section carries its own state, so one unreadable
 * source is shown as unreadable, never as empty, and never blanks the others.
 */
import { createAdminClient } from '@/lib/supabase/admin'
import { createLogger } from '@/lib/logger'
import {
  countOrders, toOrderRow, toRegistrationAcceptance,
  type OrderCounts, type OrderRow, type RegistrationAcceptance,
} from './customer-evidence'

const log = createLogger('admin/customer-record')

export interface CustomerRecord {
  orders: { readable: boolean; rows: OrderRow[]; counts: OrderCounts }
  acceptances: { readable: boolean; rows: RegistrationAcceptance[] }
  account: { readable: boolean; emailConfirmedAt: string | null; lastSignInAt: string | null }
}

const ORDER_COLUMNS =
  'id, reference, provider_reference, status, amount, currency, provider, provider_mode, created_at, completed_at, metadata, course_id, pack_id, courses(title, code), course_packs(title, code)'

const rowsOf = (data: unknown) => (Array.isArray(data) ? (data as Record<string, unknown>[]) : [])

export async function loadCustomerRecord(userId: string): Promise<CustomerRecord> {
  const db = createAdminClient()
  const [payments, acceptances, account] = await Promise.all([
    db.from('payments').select(ORDER_COLUMNS).eq('user_id', userId).order('created_at', { ascending: false }).limit(200),
    db.from('legal_acceptances').select('document, version, accepted_at, ip, user_agent').eq('user_id', userId)
      .order('accepted_at', { ascending: true }),
    db.auth.admin.getUserById(userId),
  ])
  if (payments.error) log.error({ err: payments.error.message }, 'customer orders unreadable')
  if (acceptances.error) log.error({ err: acceptances.error.message }, 'legal acceptances unreadable')

  const rows = rowsOf(payments.data).map(toOrderRow)
  return {
    orders: { readable: !payments.error, rows, counts: countOrders(rows.map(o => o.status)) },
    acceptances: { readable: !acceptances.error, rows: rowsOf(acceptances.data).map(toRegistrationAcceptance) },
    account: {
      readable: !account.error && !!account.data?.user,
      emailConfirmedAt: account.data?.user?.email_confirmed_at ?? null,
      lastSignInAt: account.data?.user?.last_sign_in_at ?? null,
    },
  }
}
