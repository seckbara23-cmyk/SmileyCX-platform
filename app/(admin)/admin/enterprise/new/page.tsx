import type { Metadata } from 'next'
import Link from 'next/link'
import { requirePlatformAdmin } from '@/lib/auth/session'
import { createAdminClient } from '@/lib/supabase/admin'
import { enterpriseErrorMessage } from '@/lib/enterprise'
import NewOrderForm from './NewOrderForm'

export const metadata: Metadata = { title: 'Admin — Nouvelle commande entreprise' }
export const dynamic = 'force-dynamic'

/** Choose or create the company, then the courses, the licences and the people. The order starts unpaid. */
export default async function NewEnterpriseOrderPage() {
  await requirePlatformAdmin()
  const db = createAdminClient()
  const [{ error }, { data: orgs }, { data: courses }] = await Promise.all([
    db.from('enterprise_orders').select('id').limit(1),
    db.from('organizations').select('id, name').order('name').limit(1000),
    db.from('courses').select('id, code, title, price').not('code', 'is', null)
      .eq('is_published', true).eq('is_free', false).gt('price', 0).order('code'),
  ])
  return (
    <div className="p-6 max-w-3xl">
      <Link href="/admin/enterprise" className="text-xs text-primary hover:underline">← Commandes entreprise</Link>
      <h1 className="text-xl font-extrabold text-dark mt-2 mb-5">Nouvelle commande entreprise</h1>
      {error ? (
        <div className="cx-card p-6 text-sm text-cx-gray">{enterpriseErrorMessage(error)}</div>
      ) : (
        <NewOrderForm
          organizations={((orgs ?? []) as { id: string; name: string }[]).map(o => ({ id: o.id, label: o.name }))}
          courses={((courses ?? []) as { id: string; code: string; title: string; price: number }[])
            .map(c => ({ id: c.id, label: `${c.code} — ${c.title}`, price: Number(c.price) }))}
        />
      )}
    </div>
  )
}
