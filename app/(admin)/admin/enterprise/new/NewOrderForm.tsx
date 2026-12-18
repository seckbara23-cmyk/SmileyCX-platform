'use client'

import { useMemo, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { createEnterpriseOrder } from '@/app/actions/enterprise'
import { addMonthsUtc, formatFcfa, isoDay } from '@/lib/enterprise'

const field = 'px-3 py-2 rounded-lg border border-[#dde2f0] text-xs font-normal focus:outline-none focus:border-primary'

interface Option { id: string; label: string }
interface CourseOption extends Option { price: number }
interface Line { courseId: string; quantity: number; unitPrice: number }

export default function NewOrderForm({ organizations, courses }: { organizations: Option[]; courses: CourseOption[] }) {
  const router = useRouter()
  const [pending, start] = useTransition()
  const [orgMode, setOrgMode] = useState<'existing' | 'new'>(organizations.length ? 'existing' : 'new')
  const [organizationId, setOrganizationId] = useState(organizations[0]?.id ?? '')
  const [org, setOrg] = useState({ name: '', slug: '', industry: '', country: '' })
  const [lines, setLines] = useState<Line[]>([{ courseId: '', quantity: 1, unitPrice: 0 }])
  const [expireOn, setExpireOn] = useState(isoDay(addMonthsUtc(new Date(), 6)))
  const [notes, setNotes] = useState('')
  const [error, setError] = useState<string | null>(null)

  const total = useMemo(() => lines.reduce((s, l) => s + (l.quantity || 0) * (l.unitPrice || 0), 0), [lines])
  const setLine = (i: number, patch: Partial<Line>) => setLines(ls => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)))

  function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    start(async () => {
      const r = await createEnterpriseOrder({
        ...(orgMode === 'existing'
          ? { organizationId }
          : { newOrganization: { name: org.name, slug: org.slug || undefined, industry: org.industry || null, country: org.country || null } }),
        lines: lines.filter(l => l.courseId),
        licensesExpireOn: expireOn,
        notes: notes || null,
      })
      if (!r.ok || !r.id) { setError(r.message ?? 'Commande refusée.'); return }
      router.push(`/admin/enterprise/${r.id}`)
    })
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-5">
      <section className="cx-card p-5">
        <h2 className="text-sm font-extrabold text-dark mb-3">1. Entreprise</h2>
        <div className="flex gap-4 text-xs mb-3">
          <label className="flex items-center gap-2"><input type="radio" checked={orgMode === 'existing'} onChange={() => setOrgMode('existing')} disabled={!organizations.length} /> Entreprise existante</label>
          <label className="flex items-center gap-2"><input type="radio" checked={orgMode === 'new'} onChange={() => setOrgMode('new')} /> Nouvelle entreprise</label>
        </div>
        {orgMode === 'existing' ? (
          <select className={`${field} w-full`} value={organizationId} onChange={e => setOrganizationId(e.target.value)} aria-label="Entreprise">
            {organizations.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        ) : (
          <div className="grid grid-cols-2 gap-3">
            {([['name', 'Nom', true], ['slug', 'Identifiant (optionnel)', false], ['industry', 'Secteur', false], ['country', 'Pays', false]] as const).map(([k, label, req]) => (
              <label key={k} className="flex flex-col gap-1 text-xs font-semibold text-dark">
                {label}
                <input className={field} required={req} maxLength={k === 'name' ? 120 : 80} value={org[k]} onChange={e => setOrg(o => ({ ...o, [k]: e.target.value }))} />
              </label>
            ))}
          </div>
        )}
      </section>

      <section className="cx-card p-5">
        <h2 className="text-sm font-extrabold text-dark mb-3">2. Formations, licences et prix</h2>
        <table className="w-full text-xs mb-3">
          <thead className="text-cx-gray"><tr>
            <th className="text-left font-semibold py-1">Formation</th>
            <th className="text-right font-semibold py-1 w-24">Licences</th>
            <th className="text-right font-semibold py-1 w-32">Prix unitaire (FCFA)</th>
            <th className="text-right font-semibold py-1 w-32">Total</th>
            <th className="w-8" />
          </tr></thead>
          <tbody>
            {lines.map((l, i) => (
              <tr key={i}>
                <td className="py-1 pr-2">
                  <select className={`${field} w-full`} value={l.courseId} aria-label="Formation" required
                    onChange={e => setLine(i, { courseId: e.target.value, unitPrice: l.unitPrice || courses.find(c => c.id === e.target.value)?.price || 0 })}>
                    <option value="">Choisir…</option>
                    {courses.map(c => <option key={c.id} value={c.id} disabled={lines.some((x, j) => j !== i && x.courseId === c.id)}>{c.label}</option>)}
                  </select>
                </td>
                <td className="py-1 pr-2"><input type="number" min={1} max={5000} step={1} className={`${field} w-full text-right`} aria-label="Licences" value={l.quantity} onChange={e => setLine(i, { quantity: Math.trunc(Number(e.target.value)) })} /></td>
                <td className="py-1 pr-2"><input type="number" min={1} step={1} className={`${field} w-full text-right`} aria-label="Prix unitaire" value={l.unitPrice} onChange={e => setLine(i, { unitPrice: Math.trunc(Number(e.target.value)) })} /></td>
                <td className="py-1 text-right font-semibold text-dark">{formatFcfa((l.quantity || 0) * (l.unitPrice || 0))}</td>
                <td className="py-1 text-right">
                  {lines.length > 1 && <button type="button" className="text-error" aria-label="Retirer la ligne" onClick={() => setLines(ls => ls.filter((_, j) => j !== i))}>×</button>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="flex justify-between items-center">
          <button type="button" className="text-xs text-primary font-semibold" onClick={() => setLines(ls => [...ls, { courseId: '', quantity: 1, unitPrice: 0 }])}>+ Ajouter une formation</button>
          <p className="text-sm font-extrabold text-dark">Total : {formatFcfa(total)}</p>
        </div>
        <p className="text-[11px] text-cx-gray mt-2">Aucune TVA n&apos;est appliquée tant que le régime fiscal n&apos;est pas confirmé. Le montant final est recalculé par la plateforme à partir des lignes.</p>
      </section>

      <section className="cx-card p-5 grid grid-cols-2 gap-4">
        <label className="flex flex-col gap-1 text-xs font-semibold text-dark">
          Fin de période des licences
          <input type="date" required className={field} value={expireOn} onChange={e => setExpireOn(e.target.value)} />
          <span className="font-normal text-cx-gray">Les licences non attribuées à cette date expirent, sans prolongation. Chaque accès attribué dure 6 mois.</span>
        </label>
        <label className="flex flex-col gap-1 text-xs font-semibold text-dark">
          Note interne (optionnel)
          <textarea className={field} maxLength={1000} rows={3} value={notes} onChange={e => setNotes(e.target.value)} />
        </label>
      </section>

      {error && <p className="text-xs font-semibold text-error" role="alert">{error}</p>}
      <button type="submit" disabled={pending || total <= 0} className="self-start px-5 py-2.5 rounded-cx bg-primary text-white text-sm font-bold hover:opacity-90 disabled:opacity-40">
        {pending ? 'Création…' : 'Créer la commande (statut impayée)'}
      </button>
    </form>
  )
}
