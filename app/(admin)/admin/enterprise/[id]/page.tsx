import type { Metadata } from 'next'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { z } from 'zod'
import { requirePlatformAdmin } from '@/lib/auth/session'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  ENTERPRISE_ERROR_MESSAGES, LICENSE_STATUS_LABELS, ORDER_STATUS_LABELS, PAYMENT_STATUS_LABELS,
  formatFcfa, isSchemaMissing, periodLastDay, type EnterpriseLicenseStatus, type EnterpriseOrderStatus,
} from '@/lib/enterprise'
import { enterpriseLinkAvailability } from '@/lib/enterprise/payments'
import { ExpireButton, ImportPanel, PaymentPanel, TransferForm } from './OrderControls'

export const metadata: Metadata = { title: 'Admin — Commande entreprise' }
export const dynamic = 'force-dynamic'

const day = (d: string | null) =>
  d ? new Date(d).toLocaleDateString('fr-FR', { day: '2-digit', month: 'short', year: 'numeric', timeZone: 'UTC' }) : '—'

const OPEN_STATE: Record<string, string> = {
  not_opened: 'Rien ouvert : transfert possible',
  opened: 'Déjà ouverte : transfert impossible',
  unavailable: "Suivi d'ouverture indisponible : transfert refusé",
}

/**
 * One enterprise order (CX-RAPID-09 B2B): lines and total (no VAT line), the
 * PayTech link, the licence pool, the CSV import and transfers. Platform
 * administrators only; an unknown or malformed id is a 404, so a direct URL
 * reveals nothing.
 */
export default async function EnterpriseOrderPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePlatformAdmin()
  const { id } = await params
  if (!z.string().uuid().safeParse(id).success) notFound()
  const db = createAdminClient()

  const { data: order, error } = await db.from('enterprise_orders').select('*').eq('id', id).maybeSingle()
  if (error) {
    return <div className="p-6"><div className="cx-card p-6 text-sm text-cx-gray">
      {isSchemaMissing(error) ? ENTERPRISE_ERROR_MESSAGES.enterprise_schema_missing : 'La commande ne peut pas être lue pour le moment.'}
    </div></div>
  }
  if (!order) notFound()

  const [{ data: org }, { data: lines }, { data: payments }, { data: seats }, { data: batches }] = await Promise.all([
    db.from('organizations').select('id, name, slug, industry, country').eq('id', order.organization_id).maybeSingle(),
    db.from('enterprise_order_lines').select('id, course_id, quantity, unit_price, line_total').eq('order_id', id),
    db.from('enterprise_order_payments').select('id, reference, amount, status, provider_mode, provider_token, refusal_reason, created_at, completed_at')
      .eq('order_id', id).order('created_at', { ascending: false }),
    db.from('enterprise_licenses').select('id, course_id, seat_no, status, holder_email, assigned_at, access_starts_at, access_expires_at, transferred_at')
      .eq('order_id', id).order('seat_no'),
    db.from('enterprise_import_batches').select('id, file_name, status, row_count, ready_count, error_count, committed_count, created_at')
      .eq('order_id', id).order('created_at', { ascending: false }).limit(10),
  ])
  const courseIds = [...new Set((lines ?? []).map(l => l.course_id as string))]
  const { data: courses } = courseIds.length
    ? await db.from('courses').select('id, code, title').in('id', courseIds)
    : { data: [] as { id: string; code: string; title: string }[] }
  const course = new Map(((courses ?? []) as { id: string; code: string; title: string }[]).map(c => [c.id, c]))

  const pool = (seats ?? []) as { id: string; course_id: string; seat_no: number; status: string; holder_email: string | null;
    assigned_at: string | null; access_starts_at: string | null; access_expires_at: string | null }[]
  const assigned = pool.filter(s => s.status === 'assigned').slice(0, 300)
  const openState = new Map<string, string>()
  await Promise.all(assigned.map(async s => {
    const { data } = await db.rpc('enterprise_license_open_state', { p_license_id: s.id })
    openState.set(s.id, String(data ?? 'unavailable'))
  }))

  const status = order.status as EnterpriseOrderStatus
  const unpaid = status === 'unpaid'
  const periodOver = new Date(order.licenses_expire_at).getTime() <= Date.now()
  const linkAvailable = enterpriseLinkAvailability().available
  const left = (courseId: string) => pool.filter(s => s.course_id === courseId && s.status === 'unassigned').length

  return (
    <div className="p-6 flex flex-col gap-6">
      <div>
        <Link href="/admin/enterprise" className="text-xs text-primary hover:underline">← Commandes entreprise</Link>
        <h1 className="text-xl font-extrabold text-dark mt-2">
          Commande <span className="font-mono">{order.reference}</span>{' '}
          <span className={`ml-2 text-xs px-2 py-1 rounded-full ${unpaid ? 'bg-red-50 text-error' : 'bg-green-50 text-success'}`}>
            {ORDER_STATUS_LABELS[status] ?? status}
          </span>
        </h1>
        <p className="text-xs text-cx-gray mt-1">
          <Link href={`/admin/organizations/${order.organization_id}`} className="text-primary hover:underline">{org?.name ?? 'Entreprise'}</Link>
          {org?.industry ? ` · ${org.industry}` : ''}{org?.country ? ` · ${org.country}` : ''}
          {' · '}fin de période des licences : <strong>{day(new Date(periodLastDay(order.licenses_expire_at) + 'T00:00:00Z').toISOString())}</strong>
          {periodOver && <span className="text-error font-semibold"> (terminée)</span>}
        </p>
      </div>

      <section className="cx-card overflow-hidden">
        <h2 className="px-4 py-3 text-sm font-extrabold text-dark border-b border-black/[0.05]">Devis</h2>
        <table className="w-full text-xs">
          <thead className="bg-light text-cx-gray"><tr>
            <th className="text-left px-3 py-2">Formation</th><th className="text-right px-3 py-2">Licences</th>
            <th className="text-right px-3 py-2">Prix unitaire</th><th className="text-right px-3 py-2">Total</th>
            <th className="text-right px-3 py-2">Restantes</th>
          </tr></thead>
          <tbody>
            {(lines ?? []).map(l => {
              const c = course.get(l.course_id as string)
              return (
                <tr key={l.id as string} className="border-t border-black/[0.05]">
                  <td className="px-3 py-2 text-dark"><span className="font-mono">{c?.code}</span> — {c?.title}</td>
                  <td className="px-3 py-2 text-right">{l.quantity as number}</td>
                  <td className="px-3 py-2 text-right">{formatFcfa(l.unit_price as number)}</td>
                  <td className="px-3 py-2 text-right font-semibold">{formatFcfa(l.line_total as number)}</td>
                  <td className="px-3 py-2 text-right">{left(l.course_id as string)}</td>
                </tr>
              )
            })}
            <tr className="border-t border-black/[0.1]">
              <td colSpan={3} className="px-3 py-2 text-right font-extrabold text-dark">Total à payer</td>
              <td className="px-3 py-2 text-right font-extrabold text-dark">{formatFcfa(order.total_amount)}</td>
              <td />
            </tr>
          </tbody>
        </table>
      </section>

      <section className="cx-card p-4">
        <h2 className="text-sm font-extrabold text-dark mb-1">Paiement PayTech</h2>
        <p className="text-[11px] text-cx-gray mb-3">
          La commande passe à « payée » uniquement quand PayTech confirme le paiement du montant exact. Le retour du navigateur ne prouve rien.
        </p>
        {unpaid && !linkAvailable && (
          <p className="text-xs text-error font-semibold mb-2">Les liens de paiement entreprise ne sont pas activés sur cette plateforme.</p>
        )}
        <PaymentPanel orderId={id} unpaid={unpaid && linkAvailable} hasLink={(payments ?? []).some(p => p.provider_token)} />
        {(payments ?? []).length > 0 && (
          <table className="w-full text-xs mt-4">
            <thead className="text-cx-gray"><tr>
              <th className="text-left py-1">Référence</th><th className="text-left py-1">Créé le</th>
              <th className="text-right py-1">Montant</th><th className="text-left py-1 pl-3">État</th><th className="text-left py-1">Note</th>
            </tr></thead>
            <tbody>
              {(payments ?? []).map(p => (
                <tr key={p.id as string} className="border-t border-black/[0.05]">
                  <td className="py-1.5 font-mono">{p.reference as string}{p.provider_mode === 'test' ? ' (test)' : ''}</td>
                  <td className="py-1.5 text-cx-gray">{day(p.created_at as string)}</td>
                  <td className="py-1.5 text-right">{formatFcfa(p.amount as number)}</td>
                  <td className="py-1.5 pl-3">{PAYMENT_STATUS_LABELS[p.status as string] ?? String(p.status)}</td>
                  <td className="py-1.5 text-cx-gray font-mono">{(p.refusal_reason as string | null) ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="cx-card p-4">
        <h2 className="text-sm font-extrabold text-dark mb-1">Importer les collaborateurs (CSV)</h2>
        {unpaid && <p className="text-xs text-error font-semibold mb-2">Aucun accès ne peut être activé avant le paiement à 100 %. L&apos;aperçu reste possible.</p>}
        <ImportPanel orderId={id} paid={status === 'paid'} />
        {(batches ?? []).length > 0 && (
          <table className="w-full text-xs mt-4">
            <thead className="text-cx-gray"><tr>
              <th className="text-left py-1">Fichier</th><th className="text-left py-1">Date</th><th className="text-left py-1">État</th>
              <th className="text-right py-1">Lignes</th><th className="text-right py-1">Prêtes</th><th className="text-right py-1">Erreurs</th><th className="text-right py-1">Importées</th>
            </tr></thead>
            <tbody>
              {(batches ?? []).map(b => (
                <tr key={b.id as string} className="border-t border-black/[0.05]">
                  <td className="py-1.5">{(b.file_name as string | null) ?? '—'}</td>
                  <td className="py-1.5 text-cx-gray">{day(b.created_at as string)}</td>
                  <td className="py-1.5">{b.status === 'committed' ? 'Confirmé' : 'Aperçu'}</td>
                  <td className="py-1.5 text-right">{b.row_count as number}</td>
                  <td className="py-1.5 text-right">{b.ready_count as number}</td>
                  <td className="py-1.5 text-right">{b.error_count as number}</td>
                  <td className="py-1.5 text-right">{(b.committed_count as number | null) ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      <section className="cx-card overflow-hidden">
        <div className="px-4 py-3 border-b border-black/[0.05] flex items-center justify-between">
          <div>
            <h2 className="text-sm font-extrabold text-dark">Licences</h2>
            <p className="text-[11px] text-cx-gray">Un accès dure 6 mois à partir de son attribution. Transfert possible tant que le titulaire n&apos;a rien ouvert.</p>
          </div>
          <ExpireButton orderId={id} />
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <thead className="bg-light text-cx-gray"><tr>
              <th className="text-left px-3 py-2">Formation</th><th className="text-left px-3 py-2">Licence</th>
              <th className="text-left px-3 py-2">Statut</th><th className="text-left px-3 py-2">Titulaire</th>
              <th className="text-left px-3 py-2">Accès</th><th className="text-left px-3 py-2">Ouverture</th><th className="text-right px-3 py-2">Action</th>
            </tr></thead>
            <tbody>
              {pool.map(s => (
                <tr key={s.id} className="border-t border-black/[0.05] align-top">
                  <td className="px-3 py-2 font-mono">{course.get(s.course_id)?.code}</td>
                  <td className="px-3 py-2 text-cx-gray">n° {s.seat_no}</td>
                  <td className="px-3 py-2">{LICENSE_STATUS_LABELS[s.status as EnterpriseLicenseStatus] ?? s.status}</td>
                  <td className="px-3 py-2 text-dark">{s.holder_email ?? '—'}</td>
                  <td className="px-3 py-2 text-cx-gray">{s.access_starts_at ? `${day(s.access_starts_at)} → ${day(s.access_expires_at)}` : '—'}</td>
                  <td className="px-3 py-2 text-cx-gray">{s.status === 'assigned' ? OPEN_STATE[openState.get(s.id) ?? 'unavailable'] : ''}</td>
                  <td className="px-3 py-2 text-right">
                    {/* Offered on every assigned seat: a refused transfer must say why (B2B-07). */}
                    {s.status === 'assigned' && !periodOver && <TransferForm licenseId={s.id} />}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  )
}
