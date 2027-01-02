'use client'
import { useEffect, useRef, useState, useTransition } from 'react'
import { Pause, Play, Ban, RefreshCw, CalendarPlus } from 'lucide-react'
import {
  extendEntitlement,
  suspendEntitlement,
  reinstateEntitlement,
  revokeEntitlement,
  materialiseExpiredEntitlements,
} from '@/app/actions/entitlements'

/**
 * Lifecycle controls for one entitlement (XPA-6B).
 *
 * Revocation asks for a reason and confirms, because it is the one transition
 * with no way back: REVOKED is terminal, and restoring access means granting a
 * NEW entitlement so the revocation and its reason stay on the record.
 *
 * What it does NOT do is warn about losing progress — because none is lost.
 * Revoking touches the entitlement only (Q-L).
 */
export function EntitlementControls({
  entitlementId,
  status,
  expiresAt,
  company = false,
  label,
}: {
  entitlementId: string
  status: string
  expiresAt: string | null
  /** Given by a company order: six months at most, unless the service failed. */
  company?: boolean
  /** Learner and course, repeated in the window that covers the list. */
  label?: string
}) {
  const [pending, startTransition] = useTransition()
  const [error, setError] = useState('')
  const [extending, setExtending] = useState(false)

  const terminal = ['REVOKED', 'EXPIRED', 'CANCELLED'].includes(status)
  if (terminal) {
    return <span className="text-[11px] text-cx-gray/70">Terminé — créer un nouvel accès</span>
  }

  function run(fn: () => Promise<{ ok: boolean; message?: string }>) {
    setError('')
    startTransition(async () => {
      const r = await fn()
      if (!r.ok) setError(r.message ?? 'Échec')
    })
  }

  return (
    <div className="flex flex-col gap-1 items-end">
      <div className="flex gap-1.5">
        {status === 'ACTIVE' && (
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              if (window.confirm('Suspendre cet accès ? L’apprenant ne pourra plus ouvrir la formation tant que vous ne l’aurez pas réactivé.'))
                run(() => suspendEntitlement(entitlementId))
            }}
            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold rounded-md bg-amber-50 text-amber-700 hover:bg-amber-100 disabled:opacity-50"
          >
            <Pause className="w-3 h-3" /> Suspendre
          </button>
        )}

        {(status === 'SUSPENDED' || status === 'PENDING') && (
          <button
            type="button"
            disabled={pending}
            onClick={() => run(() => reinstateEntitlement(entitlementId))}
            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold rounded-md bg-green-50 text-green-700 hover:bg-green-100 disabled:opacity-50"
          >
            <Play className="w-3 h-3" /> Activer
          </button>
        )}

        {expiresAt && (status === 'ACTIVE' || status === 'SUSPENDED') && (
          <button
            type="button"
            disabled={pending}
            aria-haspopup="dialog"
            onClick={() => { setError(''); setExtending(true) }}
            className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold rounded-md bg-blue-50 text-blue-700 hover:bg-blue-100 disabled:opacity-50"
          >
            <CalendarPlus className="w-3 h-3" /> Prolonger
          </button>
        )}

        <button
          type="button"
          disabled={pending}
          onClick={() => {
            const reason = window.prompt(
              'Motif de la révocation (conservé dans le journal d’audit).\n\n' +
              'La progression, les résultats et les certificats de l’apprenant sont conservés. Une révocation ne s’annule pas : il faudra créer un nouvel accès.',
            )
            if (reason === null) return
            if (reason.trim().length < 5) { setError('Indiquez un motif (5 caractères minimum). Rien n’a été modifié.'); return }
            run(() => revokeEntitlement(entitlementId, reason.trim()))
          }}
          className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold rounded-md bg-red-50 text-red-700 hover:bg-red-100 disabled:opacity-50"
        >
          <Ban className="w-3 h-3" /> Révoquer
        </button>
      </div>
      {extending && expiresAt && (
        <ExtendForm
          expiresAt={expiresAt}
          company={company}
          label={label}
          pending={pending}
          error={error}
          onClose={() => { setError(''); setExtending(false) }}
          onSubmit={(day, reason, serviceFailure) => run(async () => {
            const r = await extendEntitlement(entitlementId, day, reason, serviceFailure)
            if (r.ok) setExtending(false)
            return r
          })}
        />
      )}
      {error && !extending && <span role="alert" className="text-[10px] text-red-600 max-w-[220px] text-right">{error}</span>}
    </div>
  )
}

const DAY_MS = 86_400_000
/** The last day of an access: an end at midnight belongs to the day before. */
const lastInstant = (expiresAt: string) => new Date(expiresAt).getTime() - 1

/**
 * ADM-04 — a later end date for the same access. Proposes 30 more days.
 *
 * A window over the page, not a panel in the row: the list scrolls sideways on
 * a laptop, and a panel in its last column opened half outside the screen.
 */
function ExtendForm({ expiresAt, company, label, pending, error, onClose, onSubmit }: {
  expiresAt: string
  company: boolean
  label?: string
  pending: boolean
  error: string
  onClose: () => void
  onSubmit: (_day: string, _reason: string, _serviceFailure: boolean) => void
}) {
  const [from] = useState(() => Math.max(Date.now(), lastInstant(expiresAt)))
  const [day, setDay] = useState(() => new Date(from + 30 * DAY_MS).toISOString().slice(0, 10))
  const [reason, setReason] = useState('')
  const [failure, setFailure] = useState(false)
  const first = useRef<HTMLInputElement>(null)
  const close = useRef(onClose)
  useEffect(() => { close.current = onClose })

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close.current() }
    first.current?.focus()
    document.addEventListener('keydown', onKey)
    return () => { document.removeEventListener('keydown', onKey); opener?.focus() }
  }, [])

  const field = 'mt-1 w-full px-3 py-2 text-sm font-normal text-dark rounded-md border border-black/[0.12] bg-white'

  return (
    <div role="dialog" aria-modal="true" aria-label="Prolonger un accès" className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/40">
      <form
        className="w-full max-w-sm p-5 rounded-cx bg-white shadow-xl flex flex-col gap-3 text-left whitespace-normal"
        onSubmit={e => { e.preventDefault(); onSubmit(day, reason, failure) }}
      >
        <div>
          <p className="text-base font-bold text-dark">Prolonger un accès</p>
          {label && <p className="text-xs text-cx-gray break-words">{label}</p>}
          <p className="text-xs text-cx-gray">Fin actuelle : {new Date(lastInstant(expiresAt)).toLocaleDateString('fr-FR', { timeZone: 'UTC' })}</p>
        </div>
        <label className="text-xs font-semibold text-cx-gray">
          Nouvelle date de fin
          <input
            ref={first} type="date" required value={day} onChange={e => setDay(e.target.value)} className={field}
            min={new Date(lastInstant(expiresAt) + DAY_MS).toISOString().slice(0, 10)}
          />
        </label>
        <label className="text-xs font-semibold text-cx-gray">
          Motif (conservé dans le journal)
          <input type="text" required minLength={5} maxLength={500} value={reason} onChange={e => setReason(e.target.value)} className={field} />
        </label>
        {company && (
          <label className="flex items-start gap-2 text-xs text-dark">
            <input type="checkbox" checked={failure} onChange={e => setFailure(e.target.checked)} className="mt-0.5" />
            <span>Une panne du service a privé la personne de sa formation. Je la décris dans le motif : quand, combien de temps.</span>
          </label>
        )}
        <p className="text-xs text-cx-gray">
          30 jours de plus sont proposés. La progression et la commande ne changent pas.
          {company && ' Accès d’entreprise : au-delà de six mois, seule une panne du service permet de prolonger. La fin prévue au contrat reste affichée sur la commande.'}
        </p>
        {error && <p role="alert" className="text-xs text-red-600">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className="px-3 py-2 text-xs font-semibold rounded-md bg-light text-cx-gray hover:text-dark">
            Annuler
          </button>
          <button type="submit" disabled={pending} className="px-3 py-2 text-xs font-semibold rounded-md bg-dark text-white disabled:opacity-50">
            {pending ? 'Enregistrement…' : 'Prolonger cet accès'}
          </button>
        </div>
      </form>
    </div>
  )
}

/**
 * Materialise EXPIRED for reporting.
 *
 * The label says "statuses" rather than "access" on purpose: access already
 * stopped at expiry. This only updates what the list shows.
 */
export function RefreshExpiryButton() {
  const [pending, startTransition] = useTransition()
  const [note, setNote] = useState('')

  return (
    <div className="flex items-center gap-2">
      <button
        type="button"
        disabled={pending}
        onClick={() => startTransition(async () => {
          const r = await materialiseExpiredEntitlements()
          setNote(r.message ?? '')
        })}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold rounded-cx bg-light border border-black/[0.08] text-cx-gray hover:bg-white disabled:opacity-50"
      >
        <RefreshCw className={`w-3.5 h-3.5 ${pending ? 'animate-spin' : ''}`} />
        Actualiser les statuts d&apos;expiration
      </button>
      {note && <span className="text-[11px] text-cx-gray">{note}</span>}
    </div>
  )
}
