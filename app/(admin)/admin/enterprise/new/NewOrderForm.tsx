'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { createEnterpriseOrder } from '@/app/actions/enterprise'
import { AGREED_PRICE_FROM, MAX_LICENSES, QUOTE_VALID_DAYS, formatFcfa, priceQuote } from '@/lib/enterprise'

const field = 'px-3 py-2 rounded-lg border border-[#dde2f0] text-xs font-normal focus:outline-none focus:border-primary'
const labelled = 'flex flex-col gap-1 text-xs font-semibold text-dark'

interface Option { id: string; label: string }
interface CourseOption extends Option { price: number }
interface Line { courseId: string; quantity: number }

export default function NewOrderForm({ organizations, courses }: { organizations: Option[]; courses: CourseOption[] }) {
  const router = useRouter()
  const [pending, start] = useTransition()
  const [orgMode, setOrgMode] = useState<'existing' | 'new'>(organizations.length ? 'existing' : 'new')
  const [organizationId, setOrganizationId] = useState('')
  // A company created by a first attempt whose order was refused: kept, never created twice.
  const [createdOrg, setCreatedOrg] = useState<Option | null>(null)
  const [org, setOrg] = useState({ name: '', industry: '', country: 'Sénégal' })
  const [contact, setContact] = useState({ name: '', email: '', phone: '' })
  const [lines, setLines] = useState<Line[]>([{ courseId: '', quantity: 1 }])
  const [people, setPeople] = useState<number | null>(null)
  const [agreed, setAgreed] = useState({ total: '', reason: '' })
  const [notes, setNotes] = useState('')
  const [error, setError] = useState<string | null>(null)

  const chosen = lines.filter(l => l.courseId)
  const seats = chosen.reduce((s, l) => s + (l.quantity || 0), 0)
  const largest = Math.max(0, ...chosen.map(l => l.quantity || 0))
  // Everyone takes every course, unless the administrator says otherwise.
  const peopleValue = people ?? largest
  const price = priceQuote(chosen.map(l => ({ quantity: l.quantity, unitPrice: courses.find(c => c.id === l.courseId)?.price ?? 0 })), peopleValue)
  const agreedTotal = agreed.total === '' ? null : Math.trunc(Number(agreed.total))
  const total = agreedTotal ?? price.volumeTotal
  const setLine = (i: number, patch: Partial<Line>) => setLines(ls => ls.map((l, j) => (j === i ? { ...l, ...patch } : l)))
  const options = createdOrg ? [createdOrg, ...organizations] : organizations

  function submit(e: React.FormEvent) {
    e.preventDefault()
    setError(null)
    start(async () => {
      const r = await createEnterpriseOrder({
        ...(orgMode === 'existing' ? { organizationId } : { newOrganization: { name: org.name, industry: org.industry || null, country: org.country || null } }),
        contact: { ...contact, phone: contact.phone || null },
        lines: chosen, people: peopleValue, agreedTotal, agreedReason: agreed.reason || null, notes: notes || null,
      })
      if (r.ok && r.id) { router.push(`/admin/enterprise/${r.id}`); return }
      if (r.organizationId) {
        setCreatedOrg({ id: r.organizationId, label: org.name })
        setOrganizationId(r.organizationId)
        setOrgMode('existing')
      }
      setError(r.message ?? 'La commande n’a pas pu être créée.')
    })
  }

  return (
    <form onSubmit={submit} className="flex flex-col gap-5">
      <section className="cx-card p-5">
        <h2 className="text-sm font-extrabold text-dark mb-3">1. Entreprise et contact responsable</h2>
        <div className="flex gap-4 text-xs mb-3">
          <label className="flex items-center gap-2"><input type="radio" name="org" checked={orgMode === 'existing'} onChange={() => setOrgMode('existing')} disabled={!options.length} /> Entreprise existante</label>
          <label className="flex items-center gap-2"><input type="radio" name="org" checked={orgMode === 'new'} onChange={() => setOrgMode('new')} /> Nouvelle entreprise</label>
        </div>
        {orgMode === 'existing' ? (
          <select className={`${field} w-full`} value={organizationId} onChange={e => setOrganizationId(e.target.value)} aria-label="Entreprise" required>
            <option value="">Choisir…</option>
            {options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
          </select>
        ) : (
          <div className="grid sm:grid-cols-3 gap-3">
            {([['name', 'Nom de l’entreprise'], ['industry', 'Secteur (facultatif)'], ['country', 'Pays (facultatif)']] as const).map(([k, label]) => (
              <label key={k} className={labelled}>
                {label}
                <input className={field} required={k === 'name'} minLength={k === 'name' ? 2 : undefined} maxLength={k === 'name' ? 120 : 80}
                  value={org[k]} onChange={e => setOrg(o => ({ ...o, [k]: e.target.value }))} />
              </label>
            ))}
          </div>
        )}
        <div className="grid sm:grid-cols-3 gap-3 mt-4">
          {([['name', 'Contact responsable', 'text'], ['email', 'E-mail du contact', 'email'], ['phone', 'Téléphone (facultatif)', 'tel']] as const).map(([k, label, type]) => (
            <label key={k} className={labelled}>
              {label}
              <input className={field} type={type} required={k !== 'phone'} maxLength={k === 'phone' ? 40 : 120}
                value={contact[k]} onChange={e => setContact(c => ({ ...c, [k]: e.target.value }))} />
            </label>
          ))}
        </div>
      </section>

      <section className="cx-card p-5">
        <h2 className="text-sm font-extrabold text-dark mb-3">2. Formations et licences</h2>
        <div className="overflow-x-auto">
          <table className="w-full text-xs mb-3">
            <thead className="text-cx-gray"><tr>
              <th className="text-left font-semibold py-1">Formation</th>
              <th className="text-right font-semibold py-1 w-24">Licences</th>
              <th className="text-right font-semibold py-1 w-32">Prix du catalogue</th>
              <th className="text-right font-semibold py-1 w-32">Total</th>
              <th className="w-8" />
            </tr></thead>
            <tbody>
              {lines.map((l, i) => {
                const unit = courses.find(c => c.id === l.courseId)?.price ?? 0
                return (
                  <tr key={i}>
                    <td className="py-1 pr-2">
                      <select className={`${field} w-full`} value={l.courseId} aria-label={`Formation, ligne ${i + 1}`} required onChange={e => setLine(i, { courseId: e.target.value })}>
                        <option value="">Choisir…</option>
                        {courses.map(c => <option key={c.id} value={c.id} disabled={lines.some((x, j) => j !== i && x.courseId === c.id)}>{c.label}</option>)}
                      </select>
                    </td>
                    <td className="py-1 pr-2">
                      <input type="number" min={1} max={MAX_LICENSES} step={1} className={`${field} w-full text-right`} aria-label={`Licences, ligne ${i + 1}`}
                        required value={l.quantity || ''} onChange={e => setLine(i, { quantity: Math.trunc(Number(e.target.value)) })} />
                    </td>
                    <td className="py-1 text-right text-cx-gray">{formatFcfa(unit)}</td>
                    <td className="py-1 text-right font-semibold text-dark">{formatFcfa((l.quantity || 0) * unit)}</td>
                    <td className="py-1 text-right">
                      {lines.length > 1 && <button type="button" className="text-error px-2" aria-label={`Retirer la ligne ${i + 1}`} onClick={() => setLines(ls => ls.filter((_, j) => j !== i))}>×</button>}
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
        <button type="button" className="text-xs text-primary font-semibold" onClick={() => setLines(ls => [...ls, { courseId: '', quantity: largest || 1 }])}>+ Ajouter une formation</button>
      </section>

      <section className="cx-card p-5">
        <h2 className="text-sm font-extrabold text-dark mb-3">3. Personnes et prix</h2>
        <div className="grid sm:grid-cols-3 gap-3">
          <label className={labelled}>
            Nombre de personnes
            <input type="number" min={Math.max(1, largest)} max={Math.max(1, seats)} step={1} className={field} required
              value={peopleValue || ''} onChange={e => setPeople(e.target.value === '' ? null : Math.trunc(Number(e.target.value)))} />
            <span className="font-normal text-cx-gray">Personnes distinctes, quel que soit le nombre de formations de chacune.</span>
          </label>
          <label className={labelled}>
            Montant total convenu {peopleValue >= AGREED_PRICE_FROM ? '' : '(facultatif)'}
            <input type="number" min={1} step={1} className={field} required={peopleValue >= AGREED_PRICE_FROM} value={agreed.total} onChange={e => setAgreed(a => ({ ...a, total: e.target.value }))} />
            <span className="font-normal text-cx-gray">Seulement si le prix du pack est plus avantageux, ou à partir de {AGREED_PRICE_FROM} personnes. Il remplace la remise.</span>
          </label>
          <label className={labelled}>
            Motif du montant convenu
            <input className={field} maxLength={300} required={agreed.total !== ''} disabled={agreed.total === ''} value={agreed.reason} onChange={e => setAgreed(a => ({ ...a, reason: e.target.value }))} />
          </label>
        </div>
        <dl className="mt-4 text-xs text-cx-gray flex flex-col gap-1 items-end" aria-live="polite">
          <div>Prix du catalogue : <strong className="text-dark">{formatFcfa(price.list)}</strong></div>
          {agreedTotal === null && price.percent !== null && <div>Remise de volume : <strong className="text-dark">{price.percent} %</strong></div>}
          <div className="text-sm font-extrabold text-dark">Total à payer : {total === null ? 'à convenir' : formatFcfa(total)}</div>
        </dl>
        <p className="text-[11px] text-cx-gray mt-3">
          Le prix définitif est calculé par la plateforme à partir du catalogue, puis il ne change plus. Le devis est valable {QUOTE_VALID_DAYS} jours.
          Les licences peuvent être attribuées pendant 6 mois à compter de la commande.
        </p>
      </section>

      <label className={`cx-card p-5 ${labelled}`}>
        Note interne (facultatif)
        <textarea className={field} maxLength={1000} rows={2} value={notes} onChange={e => setNotes(e.target.value)} />
      </label>

      {error && <p className="text-xs font-semibold text-error" role="alert">{error}</p>}
      <button type="submit" disabled={pending} className="self-start px-5 py-2.5 rounded-cx bg-primary text-white text-sm font-bold hover:opacity-90 disabled:opacity-40">
        {pending ? 'Création…' : 'Créer la commande'}
      </button>
    </form>
  )
}
