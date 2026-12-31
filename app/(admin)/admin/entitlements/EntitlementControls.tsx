'use client'
import { useState, useTransition } from 'react'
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
}: {
  entitlementId: string
  status: string
  expiresAt: string | null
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
            aria-expanded={extending}
            onClick={() => { setError(''); setExtending(v => !v) }}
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
          key={expiresAt}
          expiresAt={expiresAt}
          pending={pending}
          onSubmit={(day, reason) => run(async () => {
            const r = await extendEntitlement(entitlementId, day, reason)
            if (r.ok) setExtending(false)
            return r
          })}
        />
      )}
      {error && <span role="alert" className="text-[10px] text-red-600 max-w-[220px] text-right">{error}</span>}
    </div>
  )
}

const DAY_MS = 86_400_000

/** ADM-04 — a later end date for the same access. Proposes 30 more days. */
function ExtendForm({ expiresAt, pending, onSubmit }: {
  expiresAt: string
  pending: boolean
  onSubmit: (_day: string, _reason: string) => void
}) {
  const [from] = useState(() => Math.max(Date.now(), new Date(expiresAt).getTime()))
  const [day, setDay] = useState(() => new Date(from + 30 * DAY_MS).toISOString().slice(0, 10))
  const [reason, setReason] = useState('')
  const field = 'w-full px-2 py-1 text-[11px] rounded-md border border-black/[0.12] bg-white'

  return (
    <form
      className="w-56 p-2.5 rounded-cx bg-light border border-black/[0.08] flex flex-col gap-1.5 text-left"
      onSubmit={e => { e.preventDefault(); onSubmit(day, reason) }}
    >
      <label className="text-[10px] font-semibold text-cx-gray">
        Nouvelle date de fin
        <input
          type="date" required value={day} onChange={e => setDay(e.target.value)} className={field}
          min={new Date(new Date(expiresAt).getTime() + DAY_MS).toISOString().slice(0, 10)}
        />
      </label>
      <label className="text-[10px] font-semibold text-cx-gray">
        Motif (conservé dans le journal)
        <input type="text" required minLength={5} maxLength={500} value={reason} onChange={e => setReason(e.target.value)} className={field} />
      </label>
      <p className="text-[10px] text-cx-gray">30 jours de plus sont proposés. La progression et la commande ne changent pas.</p>
      <button type="submit" disabled={pending} className="px-2 py-1 text-[11px] font-semibold rounded-md bg-dark text-white disabled:opacity-50">
        {pending ? 'Enregistrement…' : 'Prolonger cet accès'}
      </button>
    </form>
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
