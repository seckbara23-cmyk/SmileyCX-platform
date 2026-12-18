import type { Metadata } from 'next'
import Link from 'next/link'
import { requirePlatformAdmin } from '@/lib/auth/session'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  ENTERPRISE_ERROR_MESSAGES, ORDER_STATUS_LABELS, formatFcfa, isSchemaMissing, periodLastDay, type EnterpriseOrderStatus,
} from '@/lib/enterprise'

export const metadata: Metadata = { title: 'Admin — Commandes entreprise' }
export const dynamic = 'force-dynamic'

const fmt = (d: string) => new Date(d).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' })

/**
 * Enterprise orders (CX-RAPID-09 B2B). Platform administrators only; read with
 * the service client like every admin surface. Without migration 071 the page
 * says so instead of failing.
 */
export default async function EnterpriseOrdersPage() {
  await requirePlatformAdmin()
  const db = createAdminClient()
  const { data: orders, error } = await db
    .from('enterprise_orders')
    .select('id, reference, organization_id, status, total_amount, licenses_expire_at, created_at')
    .order('created_at', { ascending: false })
    .limit(200)

  if (error) {
    return (
      <div className="p-6">
        <h1 className="text-xl font-extrabold text-dark mb-3">Commandes entreprise</h1>
        <div className="cx-card p-6 text-sm text-cx-gray">
          {isSchemaMissing(error) ? ENTERPRISE_ERROR_MESSAGES.enterprise_schema_missing : 'Les commandes ne peuvent pas être lues pour le moment.'}
        </div>
      </div>
    )
  }

  const list = orders ?? []
  const orderIds = list.map(o => o.id as string)
  const orgIds = [...new Set(list.map(o => o.organization_id as string))]
  const [{ data: orgs }, { data: seats }] = await Promise.all([
    orgIds.length ? db.from('organizations').select('id, name').in('id', orgIds) : Promise.resolve({ data: [] }),
    orderIds.length ? db.from('enterprise_licenses').select('order_id, status').in('order_id', orderIds) : Promise.resolve({ data: [] }),
  ])
  const orgName = new Map(((orgs ?? []) as { id: string; name: string }[]).map(o => [o.id, o.name]))
  const counts = new Map<string, { total: number; assigned: number }>()
  for (const s of (seats ?? []) as { order_id: string; status: string }[]) {
    const c = counts.get(s.order_id) ?? { total: 0, assigned: 0 }
    if (s.status !== 'transferred') c.total++
    if (s.status === 'assigned') c.assigned++
    counts.set(s.order_id, c)
  }

  return (
    <div className="p-6">
      <div className="flex items-baseline justify-between mb-5">
        <div>
          <h1 className="text-xl font-extrabold text-dark">Commandes entreprise</h1>
          <p className="text-xs text-cx-gray mt-1">
            Une commande ouvre des licences après paiement complet. Les montants n&apos;incluent aucune TVA.
          </p>
        </div>
        <Link href="/admin/enterprise/new" className="px-4 py-2 rounded-cx bg-primary text-white text-sm font-bold hover:opacity-90">
          Nouvelle commande
        </Link>
      </div>
      <div className="cx-card overflow-hidden">
        {list.length === 0 ? (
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
                  <th className="text-left font-semibold px-3 py-2.5">Fin de période</th>
                </tr>
              </thead>
              <tbody>
                {list.map(o => {
                  const c = counts.get(o.id as string) ?? { total: 0, assigned: 0 }
                  return (
                    <tr key={o.id as string} className="border-t border-black/[0.05]">
                      <td className="px-3 py-2.5">
                        <Link href={`/admin/enterprise/${o.id}`} className="font-mono font-semibold text-primary hover:underline">
                          {o.reference as string}
                        </Link>
                      </td>
                      <td className="px-3 py-2.5 text-dark">{orgName.get(o.organization_id as string) ?? '—'}</td>
                      <td className="px-3 py-2.5 text-cx-gray">{ORDER_STATUS_LABELS[o.status as EnterpriseOrderStatus] ?? String(o.status)}</td>
                      <td className="px-3 py-2.5 text-right text-dark font-semibold">{formatFcfa(o.total_amount as number)}</td>
                      <td className="px-3 py-2.5 text-right text-dark">{c.assigned} / {c.total}</td>
                      <td className="px-3 py-2.5 text-cx-gray">{fmt(periodLastDay(o.licenses_expire_at as string))}</td>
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
