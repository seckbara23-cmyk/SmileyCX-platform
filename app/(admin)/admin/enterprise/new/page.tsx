import type { Metadata } from 'next'
import Link from 'next/link'
import { requirePlatformAdmin } from '@/lib/auth/session'
import { createAdminClient } from '@/lib/supabase/admin'
import NewOrderForm from './NewOrderForm'

export const metadata: Metadata = { title: 'Admin — Nouvelle commande entreprise' }
export const dynamic = 'force-dynamic'

/** B2B-01: create the company (or pick it) and an unpaid order with its courses, quantities and prices. */
export default async function NewEnterpriseOrderPage() {
  await requirePlatformAdmin()
  const db = createAdminClient()
  const [{ data: orgs }, { data: courses }] = await Promise.all([
    db.from('organizations').select('id, name, slug').order('name').limit(500),
    db.from('courses').select('id, code, title, price').not('code', 'is', null).order('code'),
  ])
  return (
    <div className="p-6 max-w-3xl">
      <Link href="/admin/enterprise" className="text-xs text-primary hover:underline">← Commandes entreprise</Link>
      <h1 className="text-xl font-extrabold text-dark mt-2 mb-5">Nouvelle commande entreprise</h1>
      <NewOrderForm
        organizations={((orgs ?? []) as { id: string; name: string; slug: string }[]).map(o => ({ id: o.id, label: `${o.name} (${o.slug})` }))}
        courses={((courses ?? []) as { id: string; code: string; title: string; price: number }[])
          .map(c => ({ id: c.id, label: `${c.code} — ${c.title}`, price: Math.round(Number(c.price)) }))}
      />
    </div>
  )
}
