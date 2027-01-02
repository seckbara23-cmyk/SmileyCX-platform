import type { Metadata } from 'next'
import Link from 'next/link'
import { requirePlatformAdmin } from '@/lib/auth/session'
import { createAdminClient } from '@/lib/supabase/admin'
import { readAll } from '@/lib/admin/payments-report'
import { enterpriseErrorMessage, formatFcfa, frenchDay, lastDay, orderLabel } from '@/lib/enterprise'

export const metadata: Metadata = { title: 'Admin — Commandes entreprise' }
export const dynamic = 'force-dynamic'

interface OrderRow {
  id: string; reference: string; status: string; total_amount: number; quote_valid_until: string; licenses_expire_at: string
  organizations: { name: string } | null
}

/**
 * Company orders. Platform administrators only; read with the service client
 * like every admin page. Without migration 071 the page says so.
 */
export default async function EnterpriseOrdersPage() {
  await requirePlatformAdmin()
  const db = createAdminClient()
  const { data, error } = await db
    .from('enterprise_orders')
    .select('id, reference, status, total_amount, quote_valid_until, licenses_expire_at, organizations(name)')
    .order('created_at', { ascending: false })
    .limit(200)

  const orders = (data ?? []) as unknown as OrderRow[]
  const seats = orders.length
    ? await readAll<{ order_id: string; status: string }>((from, to) => db
      .from('enterprise_licenses').select('order_id, status').in('order_id', orders.map(o => o.id)).neq('status', 'transferred')
      .order('id', { ascending: true }).range(from, to))
    : { rows: [], complete: true }
  const counts = new Map<string, { total: number; assigned: number }>()
  for (const s of seats.rows) {
    const c = counts.get(s.order_id) ?? { total: 0, assigned: 0 }
    c.total++
    if (s.status === 'assigned') c.assigned++
    counts.set(s.order_id, c)
  }

  return (
    <div className="p-6">
      <div className="flex flex-wrap items-baseline justify-between gap-3 mb-5">
        <div>
          <h1 className="text-xl font-extrabold text-dark">Commandes entreprise</h1>
          <p className="text-xs text-cx-gray mt-1">Devis, paiement complet, puis attribution des licences aux collaborateurs.</p>
        </div>
        {!error && (
          <Link href="/admin/enterprise/new" className="px-4 py-2 rounded-cx bg-primary text-white text-sm font-bold hover:opacity-90">
            Nouvelle commande
          </Link>
        )}
      </div>
      <div className="cx-card overflow-hidden">
        {error ? (
          <p className="p-6 text-sm text-cx-gray">{enterpriseErrorMessage(error)}</p>
        ) : orders.length === 0 ? (
          <p className="p-8 text-center text-xs text-cx-gray">Aucune commande entreprise.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs">
              <thead className="bg-light text-cx-gray">
                <tr>
                  <th className="text-left font-semibold px-3 py-2.5">Référence</th>
                  <th className="text-left font-semibold px-3 py-2.5">Entreprise</th>
                  <th className="text-left font-semibold px-3 py-2.5">Statut</th>
                  <th className="text-right font-semibold px-3 py-2.5">Montant</th>
                  <th className="text-right font-semibold px-3 py-2.5">Licences attribuées</th>
                  <th className="text-left font-semibold px-3 py-2.5">À attribuer jusqu’au</th>
                </tr>
              </thead>
              <tbody>
                {orders.map(o => {
                  const c = counts.get(o.id)
                  return (
                    <tr key={o.id} className="border-t border-black/[0.05]">
                      <td className="px-3 py-2.5">
                        <Link href={`/admin/enterprise/${o.id}`} className="font-mono font-semibold text-primary hover:underline">{o.reference}</Link>
                      </td>
                      <td className="px-3 py-2.5 text-dark">{o.organizations?.name ?? '—'}</td>
                      <td className="px-3 py-2.5 text-cx-gray">{orderLabel(o)}</td>
                      <td className="px-3 py-2.5 text-right text-dark font-semibold">{formatFcfa(o.total_amount)}</td>
                      <td className="px-3 py-2.5 text-right text-dark">{seats.complete && c ? `${c.assigned} / ${c.total}` : '—'}</td>
                      <td className="px-3 py-2.5 text-cx-gray">{frenchDay(lastDay(o.licenses_expire_at))}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
