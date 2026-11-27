import { requirePlatformAdmin } from '@/lib/auth/session'
import { listProspectRequests, type ProspectRequestView } from '@/lib/prospects/store'
import { listManagerNotifications } from '@/lib/notifications/manager'
import { retryProspectRequest } from './actions'
import { Inbox, RotateCw } from 'lucide-react'
import type { Metadata } from 'next'

export const metadata: Metadata = { title: 'Admin — Demandes' }

/**
 * Contact and quote requests — CX-RAPID-09 (ADM-17).
 *
 * « Envoyé » means the provider accepted the message, not that it reached the
 * mailbox; the provider's delivery event, when its webhook is configured, says that.
 */

/** Fixed operator messages, keyed by the code the action redirects with. Nothing is reflected. */
const NOTICE: Record<string, string> = {
  resent:         'La demande a été renvoyée : le prestataire d’e-mail l’a acceptée.',
  resend_failed:  'Le renvoi a échoué : le prestataire n’a pas accepté le message. Réessayez plus tard.',
  not_retryable:  'Cette demande ne peut pas être renvoyée : elle est déjà envoyée, ou un envoi est en cours.',
  unavailable:    'Le stockage des demandes n’est pas disponible.',
  rate_limited:   'Trop de renvois en peu de temps. Réessayez dans une heure.',
  invalid:        'Demande inconnue.',
}

const STATUS: Record<string, { label: string; cls: string }> = {
  sent:    { label: 'Envoyé',   cls: 'bg-green-100 text-green-700' },
  failed:  { label: 'Échec',    cls: 'bg-red-100 text-red-600' },
  pending: { label: 'En cours', cls: 'bg-yellow-100 text-yellow-700' },
}

const EVENT: Record<string, string> = {
  delivered:        'Remis',
  bounced:          'Rejeté par le destinataire',
  complained:       'Signalé comme spam',
  delivery_delayed: 'Remise retardée',
}

const KIND_NOTICE: Record<string, string> = {
  order_completed: 'Nouvelle commande',
  payment_failed:  'Paiement échoué ou annulé',
}

function when(iso: string | null): string {
  if (!iso) return '—'
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'short', timeStyle: 'short', timeZone: 'Africa/Dakar' }).format(new Date(iso))
}

/** A pending request nobody has touched for ten minutes is stuck, and may be re-sent. */
function retryable(r: ProspectRequestView): boolean {
  return r.status === 'failed' || (r.status === 'pending' && Date.now() - new Date(r.updatedAt).getTime() > 10 * 60 * 1000)
}

export default async function AdminProspectsPage({ searchParams }: { searchParams?: Promise<{ notice?: string }> }) {
  await requirePlatformAdmin()
  const params = (await searchParams) ?? {}
  const notice = params.notice ? NOTICE[params.notice] : undefined
  const [rows, notifications] = await Promise.all([listProspectRequests(200), listManagerNotifications(50)])

  return (
    <div className="p-4 sm:p-6 max-w-6xl mx-auto space-y-6">
      <div>
        <h1 className="text-xl sm:text-2xl font-extrabold text-gray-900 flex items-center gap-2">
          <Inbox className="w-5 h-5 text-primary" aria-hidden="true" /> Demandes de contact et de devis
        </h1>
        <p className="text-sm text-gray-500 mt-0.5">
          Chaque demande est envoyée à l’adresse de contact de l’académie. « Envoyé » signifie que le prestataire
          d’e-mail a accepté le message ; la réception se confirme dans la boîte de contact.
        </p>
      </div>

      {notice && (
        <p role="status" className="text-sm bg-blue-50 border border-blue-200 text-blue-800 rounded-xl px-4 py-3">{notice}</p>
      )}

      {rows === null ? (
        <p className="text-sm bg-amber-50 border border-amber-200 text-amber-800 rounded-xl px-4 py-3">
          Le stockage des demandes n’est pas encore activé (migration 068 non appliquée). Les demandes sont
          envoyées par e-mail sans être conservées ici.
        </p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-gray-500">Aucune demande pour l’instant.</p>
      ) : (
        <div className="bg-white rounded-2xl border border-gray-100 shadow-sm overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-left text-xs uppercase tracking-wider text-gray-500">
              <tr>
                <th className="px-4 py-3">Reçue</th>
                <th className="px-4 py-3">Type</th>
                <th className="px-4 py-3">Demandeur</th>
                <th className="px-4 py-3">Détail</th>
                <th className="px-4 py-3">Envoi</th>
                <th className="px-4 py-3"><span className="sr-only">Action</span></th>
              </tr>
            </thead>
            <tbody>
              {rows.map(r => {
                const q = r.request
                const status = STATUS[r.status]
                return (
                  <tr key={r.id} className="border-t border-gray-100 align-top">
                    <td className="px-4 py-3 whitespace-nowrap text-gray-600">{when(r.createdAt)}</td>
                    <td className="px-4 py-3 whitespace-nowrap">{r.kind === 'quote' ? 'Devis entreprise' : 'Question'}</td>
                    <td className="px-4 py-3">
                      {q ? (
                        <>
                          <p className="font-semibold text-gray-900">{q.kind === 'quote' ? q.company : q.name}</p>
                          {q.kind === 'quote' && <p className="text-gray-600">{q.name}</p>}
                          <p className="text-gray-600 break-all">{q.email}</p>
                          {q.kind === 'quote' && <p className="text-gray-600">{q.phone}</p>}
                        </>
                      ) : <p className="text-gray-400">Contenu illisible</p>}
                    </td>
                    <td className="px-4 py-3 text-gray-700 max-w-xs">
                      {q?.kind === 'quote' && (
                        <p><span className="text-gray-500">Licences :</span> {q.headcount.toLocaleString('fr-FR')} · <span className="text-gray-500">Formations :</span> {q.courses}</p>
                      )}
                      {q?.kind === 'contact' && <p className="font-medium">{q.subject}</p>}
                      {q?.message && <p className="text-gray-500 line-clamp-3 whitespace-pre-line">{q.message}</p>}
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      <span className={`inline-block rounded-full px-2 py-0.5 text-xs font-semibold ${status.cls}`}>{status.label}</span>
                      <p className="text-xs text-gray-500 mt-1">{r.attempts} tentative{r.attempts > 1 ? 's' : ''}</p>
                      {r.lastErrorCode && <p className="text-xs text-red-600 mt-0.5">{r.lastErrorCode}</p>}
                      {r.deliveryEvent && <p className="text-xs text-gray-600 mt-0.5">{EVENT[r.deliveryEvent] ?? r.deliveryEvent}</p>}
                    </td>
                    <td className="px-4 py-3">
                      {retryable(r) && (
                        <form action={retryProspectRequest}>
                          <input type="hidden" name="requestId" value={r.id} />
                          <button type="submit"
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-primary text-primary text-xs font-semibold hover:bg-primary hover:text-white">
                            <RotateCw className="w-3.5 h-3.5" aria-hidden="true" /> Renvoyer
                          </button>
                        </form>
                      )}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )}

      <section className="space-y-2">
        <h2 className="text-base font-bold text-gray-900">Notifications de vente</h2>
        <p className="text-sm text-gray-500">
          Un e-mail à l’adresse de contact pour chaque nouvelle commande et chaque paiement échoué ou annulé.
        </p>
        {notifications === null ? (
          <p className="text-sm text-gray-500">Le journal des notifications n’est pas encore activé (migration 068 non appliquée).</p>
        ) : notifications.length === 0 ? (
          <p className="text-sm text-gray-500">Aucune notification pour l’instant.</p>
        ) : (
          <ul className="bg-white rounded-2xl border border-gray-100 shadow-sm divide-y divide-gray-100 text-sm">
            {notifications.map(n => (
              <li key={n.id} className="px-4 py-2.5 flex flex-wrap gap-x-4 gap-y-1 items-center">
                <span className="text-gray-600 whitespace-nowrap">{when(n.createdAt)}</span>
                <span className="font-medium">{KIND_NOTICE[n.kind] ?? n.kind}</span>
                <span className={`rounded-full px-2 py-0.5 text-xs font-semibold ${STATUS[n.status].cls}`}>{STATUS[n.status].label}</span>
                {n.lastErrorCode && <span className="text-xs text-red-600">{n.lastErrorCode}</span>}
                {n.deliveryEvent && <span className="text-xs text-gray-600">{EVENT[n.deliveryEvent] ?? n.deliveryEvent}</span>}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  )
}
