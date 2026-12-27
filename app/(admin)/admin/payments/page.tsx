import Link from 'next/link'
import { requirePlatformAdmin } from '@/lib/auth/session'
import { createAdminClient } from '@/lib/supabase/admin'
import {
  countOpenPaymentExceptions,
  lastSweepFinishedAt,
  paymentExceptionQueue,
  watchedPaymentIds,
} from '@/lib/payments/payment-exceptions'
import { bictorysProcessingAvailability, paytechProcessingAvailability } from '@/lib/payments/providers'
import { ownerEmails } from '@/lib/auth/owner-email'
import { verifyPaytechPayment, closeUnpaidPaytechPayment } from './reconcile-actions'
import ExceptionQueue, { SweepHealth } from './ExceptionQueue'
import PaymentSearchForm from './PaymentSearchForm'
import { normaliseSearchTerm, searchPaymentIds } from '@/lib/admin/search'
import { paidThrough, PAYMENT_STATUS_LABEL as STATUS_LABEL, PROVIDER_LABEL, readAll, sumRevenue, type RevenueRow } from '@/lib/admin/payments-report'
import type { Metadata } from 'next'

// PAY-2C-0. `activateEnrollment` is deliberately NOT imported: it marked a
// payment completed without the provider, and it now refuses. XP-PAYTECH-04
// adds the only two operator actions a payment may receive — "ask the provider" and
// "close as unpaid after a manual check" — neither of which can mark one paid.
// XP-PAYTECH-05 adds the exception queue, whose decisions sit on the exception
// record and cannot mark a payment paid either.

export const metadata: Metadata = { title: 'Admin — Paiements' }

const STATUS_COLOR: Record<string, string> = {
  completed:  'bg-green-100 text-green-700',
  pending:    'bg-yellow-100 text-yellow-700',
  processing: 'bg-blue-100 text-blue-700',
  failed:     'bg-red-100 text-red-600',
  cancelled:  'bg-gray-100 text-gray-600',
  expired:    'bg-gray-100 text-gray-600',
  refunded:   'bg-purple-100 text-purple-700',
}

/** Fixed operator messages, keyed by the code the actions redirect with. Nothing is reflected. */
const NOTICE: Record<string, string> = {
  verify_completed:         'Le prestataire a confirmé le paiement : il est enregistré et l’accès est accordé.',
  verify_already_completed: 'Ce paiement était déjà confirmé et le reste. Si le prestataire signale autre chose (remboursement, contestation, autre montant), une anomalie est dans la file des anomalies. Sans anomalie, soit il confirme le paiement, soit il n’a pas répondu.',
  verify_failed:            'Le prestataire indique un échec : le paiement est clôturé.',
  verify_cancelled:         'Le prestataire indique une annulation : le paiement est clôturé.',
  verify_expired:           'Aucun paiement reçu et page de paiement expirée : la commande est clôturée.',
  verify_already_terminal:  'Ce paiement était déjà clôturé. Si le prestataire le dit réglé, une anomalie a été ouverte : voir la file des anomalies.',
  verify_pending:           'Le prestataire indique un paiement en attente. Le statut du paiement n’a pas changé ; un dossier le concernant a pu changer d’état (voir la file des anomalies).',
  verify_unknown:           'Le prestataire n’a pas pu donner de réponse exploitable (contrat de statut non confirmé, service injoignable ou état inconnu). Le statut du paiement n’a pas changé ; un dossier a pu être ouvert (voir la file des anomalies).',
  verify_conflict:          'Le prestataire n’a pas confirmé de paiement et sa réponse ne correspond pas à ce paiement (voir « Motif »). Le statut du paiement n’a pas changé et une anomalie est enregistrée. Vérifiez son tableau de bord : vous pouvez clôturer si aucun paiement n’a abouti, puis traiter l’anomalie. Si le prestataire l’indique encore en attente, ce paiement peut encore aboutir : un paiement tardif reviendrait ici comme anomalie.',
  verify_refused:           'Le prestataire indique un paiement que la plateforme refuse d’honorer automatiquement (voir « Motif »). Une anomalie est ouverte : décidez-la dans la file des anomalies (remboursement ou accès).',
  verify_retry:             'Erreur passagère pendant l’enregistrement du paiement : rien n’a été décidé et aucun dossier n’a été ouvert. Réessayez « Vérifier » ; le contrôle automatique réessaiera aussi, toutes les heures.',
  verify_ineligible:        'Ce paiement ne peut pas être vérifié automatiquement (voir « Motif »).',
  verify_exception_unrecorded: 'Un signalement n’a pas pu être enregistré. Actualisez la page : si le paiement est encore en cours, réessayez ; sinon, revérifiez-le depuis la file des anomalies.',
  close_done:               'Paiement clôturé comme non abouti. L’apprenant peut relancer un paiement, sauf si une anomalie le concerne encore.',
  close_done_exception:     'Paiement clôturé. Une anomalie reste ouverte pour cette tentative : traitez-la dans la file des anomalies. Tant qu’elle est ouverte, elle peut empêcher l’apprenant de relancer un paiement.',
  exception_confirm_received_done: 'Réception des fonds enregistrée. Aucun accès n’a été accordé.',
  exception_dismiss_done:   'Anomalie classée : rien à rembourser.',
  exception_require_refund_done: 'Remboursement marqué comme nécessaire. Rien n’a été envoyé. S’il est déjà fait chez le prestataire de paiement, ne le refaites pas : enregistrez-le ici. Sinon, effectuez-le une seule fois, puis enregistrez-le.',
  exception_record_access_done: 'Accès rattaché à ce paiement. Aucun accès n’a été créé par cette action.',
  exception_refund_recorded: 'Remboursement enregistré.',
  exception_refund_recorded_access_live: 'Remboursement enregistré. L’apprenant garde un accès actif à cette formation : révoquez-le dans Accès formations si nécessaire.',
  exception_refund_already_recorded: 'Ce remboursement était déjà enregistré.',
  exception_refund_invalid: 'Référence, montant, devise ou date du remboursement invalide.',
  exception_rechecked:      'Le prestataire a été interrogé si un contrat de statut est confirmé. Consultez l’état ci-dessous.',
  exception_refused_exception_not_open: 'Cette anomalie n’est plus ouverte. Actualisez.',
  exception_refused_exception_not_found: 'Anomalie introuvable.',
  exception_refused_receipt_already_confirmed: 'La réception des fonds est déjà confirmée.',
  exception_refused_receipt_not_confirmed: 'Confirmez d’abord la réception des fonds.',
  exception_refused_payment_confirmed_cannot_dismiss: 'Refusé : des fonds sont confirmés reçus. Cette anomalie ne peut pas être classée sans suite.',
  exception_refused_refund_already_decided: 'Une décision de remboursement existe déjà.',
  exception_refused_refund_not_required: 'Marquez d’abord le remboursement comme nécessaire.',
  exception_refused_no_live_entitlement: 'Refusé : cet apprenant n’a aucun accès actif à cette formation. Accordez-le d’abord dans Accès formations.',
  exception_refused_refund_already_recorded: 'Refusé : un autre remboursement est déjà enregistré pour cette anomalie.',
  exception_refused_refund_reference_reused: 'Refusé : cette référence de remboursement est déjà utilisée.',
  exception_refused_refund_reference_invalid: 'Référence de remboursement invalide.',
  exception_refused_refund_amount_invalid: 'Refusé : le montant doit être celui du paiement, ou celui que le prestataire a indiqué.',
  exception_refused_refund_partial_not_supported: 'Refusé : seul un remboursement intégral peut être enregistré. Rien n’a été modifié.',
  exception_refused_refund_charged_attestation_required: 'Refusé : le prestataire a annoncé en dernier un montant plus élevé. Pour enregistrer celui-ci, attestez que c’est la totalité de ce qui a été reçu. Rien n’a été modifié.',
  exception_refused_receipt_not_operator_confirmed: 'Seule une confirmation faite par un administrateur peut être annulée.',
  exception_withdraw_receipt_done: 'Confirmation de réception annulée.',
  exception_acknowledge_report_done: 'Signalement marqué comme vérifié. Aucun fait réglé n’a changé.',
  exception_refused_no_report_to_review: 'Aucun signalement à vérifier sur cette anomalie.',
  exception_refused_exception_not_resolved: 'Cette anomalie est déjà ouverte. Actualisez.',
  exception_refused_evidence_changed: 'Ce dossier a changé pendant votre vérification. Actualisez, vérifiez de nouveau le tableau de bord du prestataire, puis décidez. Rien n’a été modifié.',
  exception_refused_evidence_version_required: 'Ce formulaire ne dit pas quelle version du dossier il montrait. Actualisez, puis décidez. Rien n’a été modifié.',
  exception_reopen_after_review_done: 'Le dossier est de nouveau à traiter.',
  exception_withdraw_refund_done: 'Décision de remboursement annulée.',
  exception_refused_refund_currency_mismatch: 'Refusé : la devise ne correspond pas au paiement.',
  exception_refused_refund_date_invalid: 'Refusé : la date doit être comprise entre la création du paiement et aujourd’hui.',
  exception_refused_environment_refused: 'Opération refusée sur ce déploiement : il ne peut pas agir sur cette base de données. Rien n’a été modifié.',
  close_refused_provider_says_paid:    'Clôture refusée : le prestataire indique que ce paiement a abouti.',
  close_refused_provider_says_pending: 'Clôture refusée : le prestataire indique que ce paiement peut encore être réglé. Une commande Bictorys impayée se clôture seule, environ trois heures après son ouverture. Pour une commande PayTech, la clôture sera possible 7 jours après sa création.',
  close_refused_audit_unavailable: 'Clôture refusée : votre attestation n’a pas pu être enregistrée. Rien n’a été modifié. Réessayez.',
  close_refused_report_unrecorded: 'Un signalement n’a pas pu être enregistré. Actualisez la page : si le paiement est encore en cours, réessayez ; sinon, revérifiez-le depuis la file des anomalies.',
  close_refused_not_open:   'Clôture refusée : ce paiement n’est plus en cours.',
  close_refused_ineligible: 'Clôture refusée : ce paiement ne peut pas être clôturé ici (voir « Motif »).',
  close_refused_race:       'Clôture refusée : le paiement a changé entre-temps. Actualisez.',
  close_reason_required:    'Indiquez un motif (10 caractères minimum).',
  close_attestation_required: 'Cochez la confirmation de vérification dans le tableau de bord du prestataire.',
  environment_refused:      'Opération refusée sur ce déploiement : il ne peut pas agir sur cette base de données. Rien n’a été modifié.',
  close_refused_environment_refused: 'Opération refusée sur ce déploiement : il ne peut pas agir sur cette base de données. Rien n’a été modifié.',
  rate_limited:             'Trop de demandes. Réessayez dans quelques minutes.',
  not_found:                'Paiement introuvable.',
  invalid:                  'Demande invalide.',
}

interface Props { searchParams?: Promise<{ filter?: string; notice?: string; q?: string; statut?: string; page?: string }> }

const COLUMNS = 'id, user_id, amount, currency, method, status, reference, provider, provider_mode, failure_reason, last_ipn_at, created_at, completed_at, profiles(full_name, email), courses(title), course_packs(title)'
const PER_PAGE = 50
/** Found orders are fetched by id, and a longer list would not fit in the request. */
const MAX_FOUND = 200

interface PaymentRow {
  id: string
  user_id: string | null
  amount: number | string
  currency: string
  method: string
  status: string
  reference: string
  provider: string | null
  provider_mode: string | null
  failure_reason: string | null
  last_ipn_at: string | null
  created_at: string
  completed_at: string | null
  profiles: { full_name: string | null; email: string } | null
  courses: { title: string } | null
  /** XP-LAUNCH-FINAL-08: a payment buys a course or a pack (065). */
  course_packs?: { title: string } | null
}

const STALE_MS = 30 * 60 * 1000
/**
 * An unpaid Bictorys order closes by itself: its page is dead after 30 minutes, and the
 * hourly sweep closes it two hours later. One still open after this needs a person.
 */
const BICTORYS_STALE_MS = 4 * 60 * 60 * 1000

/** Providers whose open attempts can be checked and closed from this page. */
const RECONCILABLE = ['paytech', 'bictorys']

/** Needs a human: stale in flight, or carrying a refusal or an unresolved check. */
function needsReconciliation(p: PaymentRow, now: number): boolean {
  const inFlight = p.status === 'pending' || p.status === 'processing'
  if (p.provider === 'bictorys') {
    // A closed order that was simply never paid is ordinary. What is not is in the queue of anomalies.
    return inFlight && (now - new Date(p.created_at).getTime() > BICTORYS_STALE_MS
      || (p.failure_reason !== null && p.failure_reason !== 'settlement_pending'))
  }
  if (p.provider !== 'paytech') return false
  return (inFlight && now - new Date(p.created_at).getTime() > STALE_MS) || p.failure_reason !== null
}

export default async function AdminPaymentsPage({ searchParams }: Props) {
  await requirePlatformAdmin()
  const params = (await searchParams) ?? {}
  const reconcileOnly = params.filter === 'reconcile'
  const exceptionsOnly = params.filter === 'exceptions'
  // A refusal this page has no words for must still be seen.
  const notice = params.notice
    ? NOTICE[params.notice]
      ?? (params.notice.startsWith('exception_refused_') ? 'Décision refusée. Rien n’a été modifié. Réessayez.' : null)
    : null
  const supabase = createAdminClient()

  // The list itself: the whole table, one page at a time, narrowed by the search and the status.
  const q = normaliseSearchTerm(params.q)
  const status = params.statut && params.statut in STATUS_LABEL ? params.statut : ''
  const page = Math.max(1, Math.min(10_000, Number.parseInt(params.page ?? '1', 10) || 1))
  const found = q ? await searchPaymentIds(supabase, q) : null
  let list = supabase.from('payments').select(COLUMNS, { count: 'exact' })
  if (found) list = list.in('id', found.ids.slice(0, MAX_FOUND))
  if (status) list = list.eq('status', status)
  const { data: pageRows, count: matching, error: listError } = await list
    .order('created_at', { ascending: false }).order('id', { ascending: false })
    .range((page - 1) * PER_PAGE, page * PER_PAGE - 1)

  const { data } = await supabase
    .from('payments')
    .select(COLUMNS)
    .order('created_at', { ascending: false })
    .limit(200)

  // The newest 200 can leave out an attempt still in flight, and it can only be closed from here.
  const { data: oldestInFlight } = await supabase
    .from('payments')
    .select(COLUMNS)
    .in('provider', RECONCILABLE)
    .in('status', ['pending', 'processing'])
    .order('created_at', { ascending: true })
    .limit(50)

  const revenue = await readAll<RevenueRow>((from, to) => supabase
    .from('payments')
    .select('amount, provider_mode')
    .eq('status', 'completed').order('id', { ascending: true }).range(from, to))

  // Revenue is money that moved in LIVE mode (or a pre-provider manual sale).
  // A test-mode completion is never revenue — and migration 063 refuses one in
  // a live database anyway.
  const { total: totalRevenue, testExcluded } = sumRevenue(revenue.rows)

  // Absent until migration 064 is applied. The page must still render: a failed
  // read shows as "unavailable", never as an empty queue.
  const [openExceptions, exceptions, watched, lastSweep] = await Promise.all([
    countOpenPaymentExceptions(),
    exceptionsOnly ? paymentExceptionQueue() : Promise.resolve(null),
    watchedPaymentIds(),
    lastSweepFinishedAt(),
  ])

  const now = Date.now()
  const newest = (data ?? []) as unknown as PaymentRow[]
  const shown = new Set(newest.map(p => p.id))
  const all = [...newest, ...((oldestInFlight ?? []) as unknown as PaymentRow[]).filter(p => !shown.has(p.id))]
  const toReconcile = all.filter(p => needsReconciliation(p, now))
  const payments = reconcileOnly ? toReconcile : (pageRows ?? []) as unknown as PaymentRow[]
  // A page past the end answers an error of its own; an empty result is not one.
  const unreadable = !reconcileOnly && listError !== null && page === 1
  const total = reconcileOnly ? toReconcile.length : matching ?? payments.length
  const pages = reconcileOnly ? 1 : Math.max(1, Math.ceil(total / PER_PAGE))
  const pageHref = (n: number) => `/admin/payments?${new URLSearchParams({ ...(q ? { q } : {}), ...(status ? { statut: status } : {}), page: String(n) })}`

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
        <div>
          <h1 className="text-xl sm:text-2xl font-extrabold text-gray-900">Paiements</h1>
          <p className="text-sm text-gray-400 mt-0.5">{total} commande(s)</p>
          <div className="mt-2 flex gap-3 text-sm">
            <Link href="/admin/payments" className={reconcileOnly || exceptionsOnly ? 'text-gray-500 hover:underline' : 'font-semibold text-gray-900'}>
              Toutes
            </Link>
            <Link href="/admin/payments?filter=reconcile" className={reconcileOnly ? 'font-semibold text-gray-900' : 'text-gray-500 hover:underline'}>
              À rapprocher ({toReconcile.length})
            </Link>
            <Link href="/admin/payments?filter=exceptions" className={exceptionsOnly ? 'font-semibold text-gray-900' : 'text-gray-500 hover:underline'}>
              Anomalies ({openExceptions ?? '?'})
            </Link>
          </div>
          {!exceptionsOnly && !reconcileOnly && (
            <PaymentSearchForm q={params.q ?? ''} status={status} active={q !== null || status !== ''} />
          )}
          {found?.failed && (
            <p role="alert" className="mt-1 text-xs text-red-600">Une partie de la recherche n&apos;a pas pu être effectuée : le résultat peut être incomplet.</p>
          )}
          {found && found.ids.length > MAX_FOUND && (
            <p className="mt-1 text-xs text-amber-700">Trop de résultats : seuls {MAX_FOUND} sont pris en compte. Précisez la recherche.</p>
          )}
        </div>
        <div className="sm:text-right">
          <p className="text-2xl font-extrabold text-gray-900">{revenue.complete ? `${totalRevenue.toLocaleString('fr-FR')} FCFA` : 'Indisponible'}</p>
          <p className="text-xs text-gray-400">Revenus confirmés (mode réel)</p>
          {testExcluded > 0 && (
            <p className="text-xs text-amber-600 mt-0.5">{testExcluded} paiement(s) de test exclu(s)</p>
          )}
        </div>
      </div>

      {notice && (
        <div role="status" className="rounded-2xl border border-blue-200 bg-blue-50 px-5 py-3 text-sm text-blue-900">
          {notice}
        </div>
      )}

      {!exceptionsOnly && (openExceptions ?? 0) > 0 && (
        <div role="alert" className="rounded-2xl border border-red-200 bg-red-50 px-5 py-3 text-sm text-red-800">
          <Link href="/admin/payments?filter=exceptions" className="font-semibold underline">
            {openExceptions} anomalie(s) de paiement à traiter
          </Link>
          {' '}: des signalements attendent une vérification ou une décision.
        </div>
      )}

      <div role="note" className="rounded-2xl border border-amber-200 bg-amber-50 px-5 py-4 text-sm text-amber-900">
        <p className="font-semibold">Aucun paiement ne peut être marqué « payé » à la main</p>
        <p className="mt-1 text-amber-800">
          Un paiement n&apos;est confirmé que lorsque le prestataire de paiement (Bictorys, ou PayTech pour les
          paiements plus anciens) le confirme, de serveur à serveur.
          « Vérifier » interroge ce prestataire ; « Clôturer » enregistre, après vérification dans
          son tableau de bord, qu&apos;un paiement n&apos;a pas abouti — cela n&apos;accorde rien
          et permet seulement à l&apos;apprenant de réessayer. Pour accorder un accès sans paiement,
          utilisez <span className="font-semibold">Admin → Accès</span>.
        </p>
      </div>

      {(paytechProcessingAvailability().available || bictorysProcessingAvailability().available || (openExceptions ?? 0) > 0) && (
        <SweepHealth lastSweep={lastSweep} now={Date.now()} alertRecipients={ownerEmails().length} />
      )}

      {exceptionsOnly ? <ExceptionQueue exceptions={exceptions} /> : (
      <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-x-auto">
        {payments.length === 0 ? (
          <p className="text-sm text-gray-400 text-center py-16">
            {unreadable ? 'Les paiements n’ont pas pu être lus. Ne concluez pas qu’il n’y en a pas : actualisez la page.'
              : reconcileOnly ? 'Aucun paiement à rapprocher.'
              : q || status || page > 1 ? 'Aucun paiement ne correspond.' : 'Aucun paiement pour l’instant.'}
          </p>
        ) : (
          <table className="min-w-full text-sm">
            <thead className="bg-gray-50 text-xs font-bold text-gray-400 uppercase tracking-wider">
              <tr>
                <th className="px-4 py-3 text-left">Client / Référence</th>
                <th className="px-4 py-3 text-left">Formation</th>
                <th className="px-4 py-3 text-left">Montant</th>
                <th className="px-4 py-3 text-left">Prestataire</th>
                <th className="px-4 py-3 text-left">Statut</th>
                <th className="px-4 py-3 text-left">Motif</th>
                <th className="px-4 py-3 text-left">Dates</th>
                <th className="px-4 py-3 text-left">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-50">
              {payments.map(p => {
                const closable = RECONCILABLE.includes(p.provider ?? '') && (p.status === 'pending' || p.status === 'processing')
                // A refund or a dispute can come after the sale, so a completed one can be asked about again.
                const verifiable = closable || (RECONCILABLE.includes(p.provider ?? '') && p.status === 'completed')
                return (
                  <tr key={p.id} className="align-top hover:bg-gray-50/60">
                    <td className="px-4 py-3">
                      {p.user_id ? (
                        <Link href={`/admin/users/${p.user_id}`} className="font-medium text-gray-800 hover:underline">
                          {p.profiles?.full_name || p.profiles?.email || '—'}
                        </Link>
                      ) : <p className="font-medium text-gray-800">—</p>}
                      {p.profiles?.full_name && <p className="text-xs text-gray-500">{p.profiles.email}</p>}
                      <p className="text-xs text-gray-400 font-mono">{p.reference}</p>
                    </td>
                    <td className="px-4 py-3 text-gray-600">{p.courses?.title || p.course_packs?.title || '—'}</td>
                    <td className="px-4 py-3 font-semibold text-gray-800 whitespace-nowrap">
                      {Number(p.amount).toLocaleString('fr-FR')} {p.currency}
                    </td>
                    <td className="px-4 py-3 text-xs text-gray-600">
                      {paidThrough(p)}
                      {p.provider_mode === 'test' && (
                        <span className="ml-1 rounded bg-amber-100 px-1.5 py-0.5 font-semibold text-amber-700">TEST</span>
                      )}
                      {p.provider_mode === 'live' && <span className="ml-1 text-gray-400">réel</span>}
                    </td>
                    <td className="px-4 py-3">
                      <span className={`text-xs font-semibold px-2.5 py-0.5 rounded-full ${STATUS_COLOR[p.status] ?? 'bg-gray-100 text-gray-500'}`}>
                        {STATUS_LABEL[p.status] ?? p.status}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-xs font-mono text-gray-500">
                      {p.failure_reason ?? '—'}
                      {watched.has(p.id) && (p.status === 'pending' || p.status === 'processing') && (
                        <p role="alert" className="mt-1 font-sans font-semibold text-red-700">
                          Un signalement concerne cette tentative. Vérifiez avant de clôturer.
                        </p>
                      )}
                    </td>
                    <td className="px-4 py-3 text-xs text-gray-400 whitespace-nowrap">
                      <p>Créé {new Date(p.created_at).toLocaleString('fr-FR')}</p>
                      {p.last_ipn_at && <p>Notifié {new Date(p.last_ipn_at).toLocaleString('fr-FR')}</p>}
                      {p.completed_at && <p>Confirmé {new Date(p.completed_at).toLocaleString('fr-FR')}</p>}
                    </td>
                    <td className="px-4 py-3">
                      {verifiable ? (
                        <div className="flex flex-col gap-2 min-w-[14rem]">
                          <form action={verifyPaytechPayment}>
                            <input type="hidden" name="paymentId" value={p.id} />
                            <button type="submit" className={`text-xs px-2 py-1 rounded ${closable ? 'bg-blue-600 text-white hover:bg-blue-700' : 'border border-gray-300 text-gray-600 hover:bg-gray-50'}`}>
                              {closable ? 'Vérifier' : 'Revérifier'} auprès de {PROVIDER_LABEL[p.provider ?? ''] ?? 'son prestataire'}
                            </button>
                          </form>
                          {closable && <details>
                            <summary className="cursor-pointer text-xs text-gray-500">Clôturer comme non abouti…</summary>
                            <form action={closeUnpaidPaytechPayment} className="mt-2 flex flex-col gap-1.5">
                              <input type="hidden" name="paymentId" value={p.id} />
                              <textarea name="reason" required minLength={10} maxLength={500} rows={2}
                                placeholder="Motif (vérification effectuée, échange avec l’apprenant…)"
                                className="text-xs border rounded p-1" />
                              <label className="flex items-start gap-1.5 text-xs text-gray-600">
                                <input type="checkbox" name="attest" value="yes" required />
                                J&apos;ai vérifié dans le tableau de bord {PROVIDER_LABEL[p.provider ?? ''] ?? 'du prestataire'} que ce paiement n&apos;a pas abouti.
                              </label>
                              <button type="submit" className="text-xs px-2 py-1 rounded bg-gray-700 text-white hover:bg-gray-800">
                                Clôturer
                              </button>
                            </form>
                          </details>}
                        </div>
                      ) : (
                        <span className="text-xs text-gray-300">—</span>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        )}
      </div>
      )}
      {!exceptionsOnly && pages > 1 && (
        <nav aria-label="Pages" className="flex items-center justify-between text-sm">
          {page > 1 ? <Link href={pageHref(page - 1)} className="font-semibold text-primary hover:underline">← Plus récents</Link> : <span />}
          <span className="text-gray-500">Page {page} sur {pages}</span>
          {page < pages ? <Link href={pageHref(page + 1)} className="font-semibold text-primary hover:underline">Plus anciens →</Link> : <span />}
        </nav>
      )}
    </div>
  )
}
