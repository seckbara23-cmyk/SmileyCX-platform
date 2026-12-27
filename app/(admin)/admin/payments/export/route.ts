import { requirePlatformAdmin } from '@/lib/auth/session'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent } from '@/lib/audit/log'
import { paidThrough, PAYMENT_STATUS_LABEL, readAll, toCsv } from '@/lib/admin/payments-report'

export const dynamic = 'force-dynamic'

type One<T> = T | T[] | null
const one = <T,>(v: One<T>): T | null => (Array.isArray(v) ? v[0] ?? null : v)

interface Row {
  reference: string; created_at: string; completed_at: string | null; status: string
  amount: number | string; currency: string; method: string | null; provider: string | null
  provider_mode: string | null; provider_reference: string | null
  profiles: One<{ full_name: string | null; email: string }>
  courses: One<{ title: string }>; course_packs: One<{ title: string }>
}

const when = (v: string | null) => (v ? v.slice(0, 19).replace('T', ' ') : '')

/** Every order as a spreadsheet, for the accounts. Administrators only; times are GMT, the time in Dakar. */
export async function GET() {
  const admin = await requirePlatformAdmin()
  const db = createAdminClient()
  const { rows, complete } = await readAll<Row>((from, to) => db
    .from('payments')
    .select('reference, created_at, completed_at, status, amount, currency, method, provider, provider_mode, provider_reference, profiles(full_name, email), courses(title), course_packs(title)')
    .order('created_at', { ascending: true }).order('id', { ascending: true }).range(from, to))

  // A short file would pass for a full one.
  if (!complete) return new Response('Les paiements n’ont pas pu être lus en entier. Réessayez.', { status: 503, headers: { 'content-type': 'text/plain; charset=utf-8' } })

  // Names and addresses leave as a file: who took it, and when, is kept.
  await logAuditEvent({
    eventType: 'payments.exported', actorType: 'admin', actorId: admin.id, actorEmail: admin.email,
    method: 'admin_panel', outcome: 'success', metadata: { rows: rows.length },
  })
  const csv = toCsv(
    ['Créée le (GMT)', 'Confirmée le (GMT)', 'Référence', 'Client', 'E-mail', 'Formation ou pack', 'Montant', 'Devise', 'Statut', 'Prestataire', 'Mode', 'Référence du prestataire'],
    rows.map(r => [
      when(r.created_at), when(r.completed_at), r.reference, one(r.profiles)?.full_name, one(r.profiles)?.email,
      one(r.courses)?.title ?? one(r.course_packs)?.title, Number(r.amount), r.currency,
      PAYMENT_STATUS_LABEL[r.status] ?? r.status, paidThrough(r),
      r.provider_mode === 'test' ? 'test' : r.provider_mode === 'live' ? 'réel' : '', r.provider_reference,
    ]),
  )
  return new Response(csv, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="paiements-${new Date().toISOString().slice(0, 10)}.csv"`,
      'cache-control': 'no-store',
    },
  })
}
