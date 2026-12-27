import { ShoppingBag, FileCheck2, UserCheck, CheckSquare, Square } from 'lucide-react'
import { loadCustomerRecord } from '@/lib/admin/customer-record'
import { formatDateTime, ORDER_STATUS_LABEL, type OrderConsentEvidence } from '@/lib/admin/customer-evidence'

/**
 * What support needs about one customer: the state of the account, every order
 * with the conditions accepted on it, and what was accepted at registration.
 *
 * The page has already called requirePlatformAdmin(); rendered only there.
 */

const card = 'bg-white rounded-2xl border border-gray-100 shadow-sm p-5'
const h2 = 'text-sm font-extrabold text-gray-700 uppercase tracking-wider flex items-center gap-2'

function Unavailable({ what }: { what: string }) {
  return <p className="text-xs text-red-600">{what} n&apos;a pas pu être lu. Ne concluez pas qu&apos;il est vide.</p>
}

function Box({ checked, children }: { checked: boolean | null; children: React.ReactNode }) {
  return (
    <span className="inline-flex items-center gap-1">
      {checked ? <CheckSquare className="w-3.5 h-3.5 text-green-600" /> : <Square className="w-3.5 h-3.5 text-gray-400" />}
      {children}
      {checked === null && <span className="text-gray-400"> (non enregistré)</span>}
    </span>
  )
}

function ConsentLine({ consent }: { consent: OrderConsentEvidence | null }) {
  if (!consent) {
    return (
      <p className="text-[11px] text-amber-700">
        Aucune preuve d&apos;acceptation enregistrée sur cette commande.
      </p>
    )
  }
  return (
    <div className="text-[11px] text-gray-600 space-y-1">
      <p>
        Conditions acceptées le <span className="font-semibold">{formatDateTime(consent.acceptedAt)}</span>
        {' '}(heure du serveur, Dakar) · CGU version <span className="font-mono">{consent.cguVersion ?? '—'}</span>
        {' '}· CGV version <span className="font-mono">{consent.cgvVersion ?? '—'}</span>
      </p>
      <p className="flex flex-wrap gap-x-4 gap-y-1">
        <Box checked={consent.termsAccepted}>CGU et CGV acceptées</Box>
        <Box checked={consent.immediateAccessRequested}>Accès immédiat demandé</Box>
        <Box checked={consent.adultOrGuardianCertified}>Majeur ou représentant légal</Box>
      </p>
    </div>
  )
}

export default async function CustomerSupportPanels({ userId }: { userId: string }) {
  const record = await loadCustomerRecord(userId)
  const { orders, acceptances, account } = record

  return (
    <>
      <section className={card} aria-labelledby="account-heading">
        <h2 id="account-heading" className={h2}><UserCheck className="w-4 h-4" /> Compte</h2>
        {!account.readable ? <Unavailable what="L’état du compte" /> : (
          <p className="text-sm text-gray-700 mt-2">
            {account.emailConfirmedAt
              ? <>Adresse e-mail confirmée le {formatDateTime(account.emailConfirmedAt)}</>
              : <span className="font-semibold text-amber-700">Adresse e-mail non confirmée : la personne ne peut pas encore se connecter. Elle peut redemander l&apos;e-mail depuis la page de connexion.</span>}
            {' '}· {account.lastSignInAt ? <>dernière connexion le {formatDateTime(account.lastSignInAt)}</> : 'jamais connectée'}
          </p>
        )}
      </section>

      {/* ── Orders, each with the acceptance recorded on it ──────────────── */}
      <section className={card} aria-labelledby="orders-heading">
        <h2 id="orders-heading" className={h2}>
          <ShoppingBag className="w-4 h-4" /> Commandes
        </h2>
        {!orders.readable ? <Unavailable what="L’historique des commandes" /> : (
          <>
            <p className="text-sm text-gray-700 mt-2">
              <span className="font-bold">{orders.counts.total}</span> commande{orders.counts.total !== 1 ? 's' : ''}
              {' '}· <span className="font-bold text-green-700">{orders.counts.completed}</span> payée{orders.counts.completed !== 1 ? 's' : ''}
              {orders.counts.inFlight > 0 && <> · {orders.counts.inFlight} en cours</>}
              {orders.counts.closed > 0 && <> · {orders.counts.closed} non abouti{orders.counts.closed !== 1 ? 'es' : 'e'}</>}
              {orders.counts.refunded > 0 && <> · {orders.counts.refunded} remboursée{orders.counts.refunded !== 1 ? 's' : ''}</>}
            </p>
            <p className="text-[11px] text-gray-400 mt-0.5">
              Chaque tentative de paiement est une commande avec sa propre référence.
            </p>
            {orders.rows.length > 0 && (
              <ul className="mt-3 divide-y divide-gray-100">
                {orders.rows.map(o => (
                  <li key={o.id} className="py-3 space-y-1.5">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs">
                      <span className="font-mono text-gray-800">{o.reference}</span>
                      <span className="text-gray-600">{o.product}</span>
                      <span className="font-semibold text-gray-800">{o.amount.toLocaleString('fr-FR')} {o.currency}</span>
                      <span className="px-2 py-0.5 rounded-full bg-gray-100 text-gray-700 font-semibold">
                        {ORDER_STATUS_LABEL[o.status] ?? o.status}
                      </span>
                      {o.providerMode === 'test' && <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 font-semibold">TEST</span>}
                    </div>
                    <p className="text-[11px] text-gray-400">
                      Créée le {formatDateTime(o.createdAt)}
                      {o.completedAt && <> · payée le {formatDateTime(o.completedAt)}</>}
                    </p>
                    <ConsentLine consent={o.consent} />
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </section>

      {/* ── Acceptance at registration ───────────────────────────────────── */}
      <section className={card} aria-labelledby="legal-heading">
        <h2 id="legal-heading" className={h2}>
          <FileCheck2 className="w-4 h-4" /> Acceptation des conditions à l&apos;inscription
        </h2>
        {!acceptances.readable ? <Unavailable what="Le registre des acceptations" /> : (
          acceptances.rows.length === 0 ? (
            <p className="text-xs text-gray-500 mt-2">
              Aucune acceptation enregistrée à l&apos;inscription (compte créé par un administrateur ou avant
              l&apos;enregistrement des acceptations).
            </p>
          ) : (
            <ul className="mt-2 space-y-1 text-xs text-gray-700">
              {acceptances.rows.map((a, i) => (
                <li key={`${a.document}-${a.version}-${i}`}>
                  {a.label} · version <span className="font-mono">{a.version}</span> · acceptée le{' '}
                  <span className="font-semibold">{formatDateTime(a.acceptedAt)}</span>
                  {(a.ipRecorded || a.userAgentRecorded) && (
                    <span className="text-gray-400"> · adresse IP et navigateur conservés</span>
                  )}
                </li>
              ))}
            </ul>
          )
        )}
        <p className="text-[11px] text-gray-400 mt-2">
          Les CGV et les deux autres cases sont acceptées à chaque achat : voir la preuve sous chaque commande.
          Heures affichées à Dakar (GMT).
        </p>
      </section>
    </>
  )
}
