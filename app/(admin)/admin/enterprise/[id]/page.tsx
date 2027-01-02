import type { Metadata } from 'next'
import type { ReactNode } from 'react'
import Link from 'next/link'
import { notFound } from 'next/navigation'
import { z } from 'zod'
import { requirePlatformAdmin } from '@/lib/auth/session'
import { createAdminClient } from '@/lib/supabase/admin'
import { readAll } from '@/lib/admin/payments-report'
import {
  LICENSE_OPEN_LABELS, LICENSE_STATUS_LABELS, PAYMENT_METHOD_LABELS, enterpriseErrorMessage, formatFcfa, frenchDay,
  isQuoteExpired, isoDay, lastDay, orderLabel, quoteText, type EnterpriseLicenseStatus, type EnterprisePaymentMethod,
} from '@/lib/enterprise'
import { revisedEnds } from '@/lib/enterprise/access-terms'
import { readAccessExtensions } from '@/lib/audit/log'
import { BillingForm, CancelForm, CopyQuote, ExpireButton, ImportPanel, PaymentForm, ReverseForm, TransferForm } from './OrderControls'

export const metadata: Metadata = { title: 'Admin — Commande entreprise' }
export const dynamic = 'force-dynamic'
/** An import handles a few people per call; this leaves each call time to finish. */
export const maxDuration = 60

interface Order {
  id: string; reference: string; organization_id: string; status: 'unpaid' | 'paid' | 'cancelled'
  people_count: number; list_amount: number; pricing: 'volume' | 'agreed'; discount_percent: number; agreed_reason: string | null; total_amount: number
  quote_valid_until: string; licenses_expire_at: string; contact_name: string; contact_email: string; contact_phone: string | null
  billing_name: string; billing_address: string | null; billing_ninea: string | null; invoice_number: string | null
  notes: string | null; cancel_reason: string | null
  organizations: { name: string } | null
}
interface Line { id: string; course_id: string; quantity: number; unit_price: number; line_total: number; courses: { code: string; title: string } | null }
interface Payment {
  id: string; reference: string; amount: number; method: EnterprisePaymentMethod; external_reference: string; paid_on: string; note: string | null
  status: 'recorded' | 'reversed'; recorded_by: string; recorded_at: string; reversed_by: string | null; reversed_at: string | null; reversal_reason: string | null
}
interface Seat {
  id: string; course_id: string; seat_no: number; status: EnterpriseLicenseStatus; holder_user_id: string | null; holder_email: string | null
  entitlement_id: string | null; access_starts_at: string | null; access_expires_at: string | null
}
interface Batch { id: string; file_name: string | null; status: string; row_count: number; error_count: number; committed_count: number | null; created_at: string }
interface Event { id: number; occurred_at: string; kind: string; actor_id: string | null; detail: { reason?: string } | null }

const EVENTS: Record<string, string> = {
  order_created: 'Commande créée', order_cancelled: 'Commande annulée', order_paid: 'Paiement enregistré',
  payment_reversed: 'Enregistrement du paiement annulé', billing_updated: 'Facturation modifiée', license_assigned: 'Licence attribuée',
  license_transferred_out: 'Licence transférée', license_transferred_in: 'Licence reçue par transfert', license_expired: 'Licence expirée',
}
const BATCH_LABELS: Record<string, string> = { previewed: 'Aperçu', committing: 'Interrompu', committed: 'Terminé' }

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="cx-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3 mb-3">
        <h2 className="text-sm font-extrabold text-dark">{title}</h2>
        {aside}
      </div>
      {children}
    </section>
  )
}
const Head = ({ cells }: { cells: [string, 'left' | 'right'][] }) => (
  <thead className="bg-light text-cx-gray"><tr>
    {cells.map(([label, side]) => <th key={label} className={`px-3 py-2 font-semibold ${side === 'left' ? 'text-left' : 'text-right'}`}>{label}</th>)}
  </tr></thead>
)

/**
 * One company order: quote, payment, billing, employees, licences, history.
 * Platform administrators only; an unknown or malformed id is a 404, so a
 * guessed address reveals nothing.
 */
export default async function EnterpriseOrderPage({ params }: { params: Promise<{ id: string }> }) {
  await requirePlatformAdmin()
  const { id } = await params
  if (!z.string().uuid().safeParse(id).success) notFound()
  const db = createAdminClient()

  const { data, error } = await db.from('enterprise_orders').select('*, organizations(name)').eq('id', id).maybeSingle()
  if (error) return <div className="p-6"><div className="cx-card p-6 text-sm text-cx-gray">{enterpriseErrorMessage(error)}</div></div>
  if (!data) notFound()
  const order = data as unknown as Order

  const [lineRes, payRes, seatRes, batchRes, eventRes, openRes] = await Promise.all([
    db.from('enterprise_order_lines').select('id, course_id, quantity, unit_price, line_total, courses(code, title)').eq('order_id', id),
    db.from('enterprise_order_payments').select('*').eq('order_id', id).order('recorded_at', { ascending: false }),
    readAll<Seat>((from, to) => db.from('enterprise_licenses')
      .select('id, course_id, seat_no, status, holder_user_id, holder_email, entitlement_id, access_starts_at, access_expires_at')
      .eq('order_id', id).order('course_id').order('seat_no').order('created_at').range(from, to)),
    db.from('enterprise_import_batches').select('id, file_name, status, row_count, error_count, committed_count, created_at')
      .eq('order_id', id).order('created_at', { ascending: false }).limit(5),
    db.from('enterprise_license_events').select('id, occurred_at, kind, actor_id, detail').eq('order_id', id).order('id', { ascending: false }).limit(50),
    db.rpc('enterprise_license_open_states', { p_order_id: id }),
  ])
  if (lineRes.error || payRes.error || !seatRes.complete) {
    return <div className="p-6"><div className="cx-card p-6 text-sm text-cx-gray">{enterpriseErrorMessage(lineRes.error ?? payRes.error)}</div></div>
  }
  const lines = ((lineRes.data ?? []) as unknown as Line[]).sort((a, b) => (a.courses?.code ?? '').localeCompare(b.courses?.code ?? ''))
  const payments = (payRes.data ?? []) as Payment[]
  const batches = (batchRes.data ?? []) as Batch[]
  const events = (eventRes.data ?? []) as Event[]
  const openState = new Map(((openRes.data ?? []) as { license_id: string; open_state: string }[]).map(s => [s.license_id, s.open_state]))
  const code = new Map(lines.map(l => [l.course_id, l.courses?.code ?? '—']))
  // By course code, as in the quote; the reading order (number, then date) is kept within a course.
  const seats = [...seatRes.rows].sort((a, b) => (code.get(a.course_id) ?? '').localeCompare(code.get(b.course_id) ?? ''))

  // An extension moves the access, never the licence: the end of the contract stays readable beside it.
  const accessIds = seats.map(s => s.entitlement_id).filter((v): v is string => Boolean(v))
  const holderIds = [...new Set(seats.map(s => s.holder_user_id).filter((v): v is string => Boolean(v)))]
  const [revised, extensions] = await Promise.all([revisedEnds(db, seats), readAccessExtensions(accessIds, holderIds)])
  const extensionsUnread = revised === null || extensions === null

  // Names for the holders and for the administrators who acted.
  const ids = [...new Set([...seats.map(s => s.holder_user_id), ...payments.flatMap(p => [p.recorded_by, p.reversed_by]), ...events.map(e => e.actor_id)]
    .filter((v): v is string => Boolean(v)))]
  const people = new Map<string, { name: string | null; email: string | null }>()
  for (let i = 0; i < ids.length; i += 100) {
    const { data: rows } = await db.from('profiles').select('id, full_name, email').in('id', ids.slice(i, i + 100))
    for (const p of (rows ?? []) as { id: string; full_name: string | null; email: string | null }[]) people.set(p.id, { name: p.full_name, email: p.email })
  }
  const who = (userId: string | null) => (userId ? people.get(userId)?.email ?? 'compte supprimé' : 'plateforme')

  const paid = order.status === 'paid'
  const unpaid = order.status === 'unpaid'
  const today = isoDay(new Date())
  const assignUntil = lastDay(order.licenses_expire_at)
  const periodOver = new Date(order.licenses_expire_at).getTime() <= Date.now()
  const given = seats.some(s => s.status === 'assigned' || s.status === 'transferred')
  // Past the date nothing can be given any more, whether or not it was written down yet.
  const shown = (s: Seat): EnterpriseLicenseStatus => (periodOver && s.status === 'unassigned' ? 'expired' : s.status)
  const current = payments.find(p => p.status === 'recorded')
  const company = order.organizations?.name ?? 'Entreprise'
  const agreed = order.pricing === 'agreed'

  return (
    <div className="p-6 flex flex-col gap-5 max-w-5xl">
      <div>
        <Link href="/admin/enterprise" className="text-xs text-primary hover:underline">← Commandes entreprise</Link>
        <h1 className="text-xl font-extrabold text-dark mt-2">
          Commande <span className="font-mono">{order.reference}</span>{' '}
          <span className={`ml-2 align-middle text-xs px-2 py-1 rounded-full ${paid ? 'bg-green-50 text-success' : 'bg-red-50 text-error'}`}>{orderLabel(order, today)}</span>
        </h1>
        <p className="text-xs text-cx-gray mt-1">
          <Link href={`/admin/organizations/${order.organization_id}`} className="text-primary hover:underline">{company}</Link>
          {' · '}contact : {order.contact_name}, {order.contact_email}{order.contact_phone ? `, ${order.contact_phone}` : ''}
        </p>
        {order.notes && <p className="text-xs text-cx-gray mt-1">Note interne : {order.notes}</p>}
        {order.status === 'cancelled' && <p className="text-xs text-error font-semibold mt-1">Annulée : {order.cancel_reason}</p>}
      </div>

      <Section title="Devis">
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <Head cells={[['Formation', 'left'], ['Licences', 'right'], ['Prix du catalogue', 'right'], ['Total', 'right'], ['À attribuer', 'right']]} />
            <tbody>
              {lines.map(l => (
                <tr key={l.id} className="border-t border-black/[0.05]">
                  <td className="px-3 py-2 text-dark"><span className="font-mono">{l.courses?.code}</span> — {l.courses?.title}</td>
                  <td className="px-3 py-2 text-right">{l.quantity}</td>
                  <td className="px-3 py-2 text-right">{formatFcfa(l.unit_price)}</td>
                  <td className="px-3 py-2 text-right">{formatFcfa(l.line_total)}</td>
                  <td className="px-3 py-2 text-right">{seats.filter(s => s.course_id === l.course_id && shown(s) === 'unassigned').length}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <dl className="text-xs text-cx-gray mt-3 flex flex-col items-end gap-1">
          <div>{order.people_count} personne{order.people_count > 1 ? 's' : ''} · prix du catalogue : {formatFcfa(order.list_amount)}</div>
          {agreed && <div>Montant convenu : {order.agreed_reason}</div>}
          {order.discount_percent > 0 && <div>Remise de volume : {order.discount_percent} %</div>}
          <div className="text-sm font-extrabold text-dark">{unpaid ? 'Total à payer' : 'Total'} : {formatFcfa(order.total_amount)}</div>
        </dl>
        <p className="text-xs text-cx-gray my-3">
          Devis valable jusqu’au <strong className="text-dark">{frenchDay(order.quote_valid_until)}</strong>.
          Licences à attribuer jusqu’au <strong className="text-dark">{frenchDay(assignUntil)}</strong>{periodOver ? ' (délai terminé)' : ''}.
        </p>
        {unpaid && (
          <CopyQuote text={quoteText({
            reference: order.reference, company: order.billing_name, contact: `${order.contact_name}, ${order.contact_email}`,
            lines: lines.map(l => ({ label: l.courses?.title ?? '—', quantity: l.quantity, unitPrice: l.unit_price, total: l.line_total })),
            people: order.people_count, list: order.list_amount, percent: order.discount_percent, agreed, total: order.total_amount,
            validUntil: order.quote_valid_until, assignUntil,
          })} />
        )}
        {unpaid && <CancelForm orderId={id} />}
      </Section>

      <Section title="Paiement">
        {unpaid && (
          <>
            <p className="text-xs text-cx-gray mb-3">
              1. Créez le lien de paiement de {formatFcfa(order.total_amount)} dans Bictorys et envoyez-le à l’entreprise, ou attendez le virement.
              2. Vérifiez que l’argent est arrivé. 3. Enregistrez le paiement ici : les accès pourront alors être ouverts.
            </p>
            {isQuoteExpired(order, today) && (
              <p className="text-xs text-error font-semibold mb-3">
                Le devis a expiré. Seul un paiement fait au plus tard le {frenchDay(order.quote_valid_until)} peut encore être enregistré. Sinon, annulez cette commande et créez-en une nouvelle.
              </p>
            )}
            <PaymentForm orderId={id} reference={order.reference} total={order.total_amount} today={today} />
          </>
        )}
        {current && (
          <p className="text-xs text-dark">
            <strong>{formatFcfa(current.amount)}</strong> reçus le {frenchDay(current.paid_on)} · {PAYMENT_METHOD_LABELS[current.method]} <span className="font-mono">{current.external_reference}</span>
            {' · '}enregistré par {who(current.recorded_by)} sous la référence <span className="font-mono">{current.reference}</span>{current.note ? ` · ${current.note}` : ''}
          </p>
        )}
        {current && !given && <ReverseForm orderId={id} reference={order.reference} />}
        {payments.filter(p => p.status === 'reversed').map(p => (
          <p key={p.id} className="text-xs text-cx-gray mt-2">
            Enregistrement annulé le {frenchDay(p.reversed_at)} par {who(p.reversed_by)} : {formatFcfa(p.amount)}, <span className="font-mono">{p.external_reference}</span>. Motif : {p.reversal_reason}
          </p>
        ))}
        {order.status === 'cancelled' && !payments.length && <p className="text-xs text-cx-gray">Aucun paiement.</p>}
      </Section>

      {order.status !== 'cancelled' && (
        <Section title="Facturation">
          <BillingForm key={`${paid}`} orderId={id} paid={paid} initial={{
            name: order.billing_name, address: order.billing_address ?? '', ninea: order.billing_ninea ?? '', invoiceNumber: order.invoice_number ?? '' }} />
        </Section>
      )}

      {order.status !== 'cancelled' && (
        <Section title="Importer les collaborateurs">
          {periodOver
            ? <p className="text-xs text-error font-semibold">{enterpriseErrorMessage('enterprise_period_ended')}</p>
            : <>
                {unpaid && <p className="text-xs text-error font-semibold mb-2">Aucun accès n’est ouvert avant le paiement complet. Vous pouvez déjà vérifier votre fichier.</p>}
                <ImportPanel orderId={id} paid={paid} codes={lines.map(l => l.courses?.code ?? '')} />
              </>}
          {batches.length > 0 && (
            <ul className="mt-4 text-xs text-cx-gray flex flex-col gap-1">
              {batches.map(b => (
                <li key={b.id}>
                  {frenchDay(b.created_at)} · {b.file_name ?? 'fichier'} · {BATCH_LABELS[b.status] ?? b.status} · {b.row_count} ligne{b.row_count > 1 ? 's' : ''}, {b.error_count} en erreur{b.committed_count === null ? '' : `, ${b.committed_count} avec accès`}
                </li>
              ))}
            </ul>
          )}
        </Section>
      )}

      <Section title="Licences" aside={periodOver && seats.some(s => s.status === 'unassigned') ? <ExpireButton orderId={id} /> : undefined}>
        <p className="text-[11px] text-cx-gray mb-3">
          Chaque accès dure 6 mois à partir de son attribution. Une licence peut changer de titulaire seulement si sa formation n’a jamais été ouverte ; la date de fin ne change pas.
          Au-delà de six mois, seule une panne du service permet de prolonger un accès, avec un motif (menu « Accès formations »).
        </p>
        {extensionsUnread && <p role="alert" className="text-xs text-error font-semibold mb-3">Les prolongations n’ont pas pu être lues : les dates de fin affichées sont celles du contrat. Actualisez la page.</p>}
        {revised !== null && revised.size > 0 && (
          <p className="text-[11px] text-cx-gray mb-3">Une fin révisée vaut pour son titulaire seulement : un transfert reprend la fin prévue au contrat.</p>
        )}
        {seats.some(s => s.status === 'assigned') && (
          <p className="text-xs text-cx-gray mb-3">
            {/* A file, not a page: a plain link, never prefetched. */}
            <a href={`/admin/enterprise/${id}/export`} className="text-primary font-semibold hover:underline">Télécharger le suivi des collaborateurs</a>
            {' '}: avancement et certificats, à transmettre uniquement au responsable désigné par l’entreprise (CGV, article 10.4).
          </p>
        )}
        <div className="overflow-x-auto">
          <table className="w-full text-xs">
            <Head cells={[['Formation', 'left'], ['N°', 'left'], ['Statut', 'left'], ['Titulaire', 'left'], ['Accès', 'left'], ['Ouverture', 'left'], ['Action', 'right']]} />
            <tbody>
              {seats.map(s => (
                <tr key={s.id} className="border-t border-black/[0.05] align-top">
                  <td className="px-3 py-2 font-mono">{code.get(s.course_id)}</td>
                  <td className="px-3 py-2 text-cx-gray">{s.seat_no}</td>
                  <td className="px-3 py-2">{LICENSE_STATUS_LABELS[shown(s)]}</td>
                  <td className="px-3 py-2 text-dark">
                    {s.holder_user_id && people.has(s.holder_user_id)
                      ? <Link href={`/admin/users/${s.holder_user_id}`} className="text-primary hover:underline">{people.get(s.holder_user_id)?.name || s.holder_email}</Link>
                      : null}
                    {s.holder_email ? <span className="block text-cx-gray">{s.holder_email}</span> : '—'}
                  </td>
                  <td className="px-3 py-2 text-cx-gray">{s.access_starts_at && s.access_expires_at ? `du ${frenchDay(s.access_starts_at)} au ${frenchDay(lastDay(s.access_expires_at))}` : '—'}
                    {s.entitlement_id && revised?.has(s.entitlement_id) && (
                      <span className="block text-dark font-semibold">Fin révisée : {frenchDay(lastDay(revised.get(s.entitlement_id)!))}</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-cx-gray">{s.status === 'assigned' ? LICENSE_OPEN_LABELS[openState.get(s.id) ?? 'unavailable'] : ''}</td>
                  {/* Offered on every assigned licence: a refused transfer must say why. */}
                  <td className="px-3 py-2 text-right">{s.status === 'assigned' && !periodOver && <TransferForm licenseId={s.id} />}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </Section>

      <Section title="Historique">
        <ul className="text-xs text-cx-gray flex flex-col gap-1">
          {(extensions ?? []).map(x => (
            <li key={`extension-${x.id}`}>
              {new Date(x.created_at).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'UTC' })} · <span className="text-dark">Accès prolongé{x.metadata?.newExpiresAt ? ` jusqu’au ${frenchDay(lastDay(x.metadata.newExpiresAt))}` : ''}</span> · {x.actor_email ?? 'compte supprimé'}{x.reason ? ` · ${x.reason}` : ''}
            </li>
          ))}
          {events.map(e => (
            <li key={e.id}>
              {new Date(e.occurred_at).toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'UTC' })} · <span className="text-dark">{EVENTS[e.kind] ?? e.kind}</span> · {who(e.actor_id)}{e.detail?.reason ? ` · ${e.detail.reason}` : ''}
            </li>
          ))}
        </ul>
      </Section>
    </div>
  )
}
