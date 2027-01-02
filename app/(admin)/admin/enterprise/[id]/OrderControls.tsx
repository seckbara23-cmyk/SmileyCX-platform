'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import {
  cancelEnterpriseOrder, commitEnterpriseImport, expireEnterpriseLicenses, previewEnterpriseImport, recordEnterprisePayment,
  reverseEnterprisePayment, saveEnterpriseBilling, transferEnterpriseLicense, type ImportPreviewResult,
} from '@/app/actions/enterprise'
import { IMPORT_COLUMNS } from '@/lib/enterprise/import-preview'
import { decodeCsv } from '@/lib/enterprise/csv'
import { PAYMENT_METHODS, PAYMENT_METHOD_LABELS, formatFcfa, type EnterprisePaymentMethod } from '@/lib/enterprise'

const btn = 'px-3 py-2 rounded-cx text-xs font-bold disabled:opacity-40'
const field = 'px-3 py-2 rounded-lg border border-[#dde2f0] text-xs font-normal focus:outline-none focus:border-primary'
const labelled = 'flex flex-col gap-1 text-xs font-semibold text-dark'
const FAILED: Result = { ok: false, message: 'L’opération n’a pas pu être envoyée. Vérifiez votre connexion, puis rechargez la page.' }

interface Result { ok: boolean; message?: string }

function Notice({ r }: { r: Result | null }) {
  if (!r?.message) return null
  return <p role={r.ok ? 'status' : 'alert'} className={`mt-2 text-xs font-semibold ${r.ok ? 'text-success' : 'text-error'}`}>{r.message}</p>
}

/** Runs one action, keeps its answer on screen, and reloads what the page shows. */
function useAction() {
  const router = useRouter()
  const [pending, start] = useTransition()
  const [r, setR] = useState<Result | null>(null)
  const run = (fn: () => Promise<Result>, done?: () => void) => start(async () => {
    setR(null)
    const x = await fn().catch(() => FAILED)
    setR(x)
    if (x.ok) { done?.(); router.refresh() }
  })
  return { pending, r, run }
}

export function CopyQuote({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <details className="text-xs">
      <summary className="cursor-pointer font-semibold text-primary">Texte du devis à envoyer</summary>
      <pre className="mt-2 p-3 bg-light rounded-lg whitespace-pre-wrap font-sans text-dark">{text}</pre>
      <button type="button" className={`${btn} border border-primary text-primary mt-2`}
        onClick={() => { void navigator.clipboard?.writeText(text).then(() => setCopied(true), () => setCopied(false)) }}>
        {copied ? 'Copié' : 'Copier'}
      </button>
    </details>
  )
}

export function PaymentForm({ orderId, reference, total, today }: { orderId: string; reference: string; total: number; today: string }) {
  const { pending, r, run } = useAction()
  const [v, setV] = useState({ method: 'payment_link' as EnterprisePaymentMethod, externalReference: '', amount: '', paidOn: '', note: '', confirmation: '' })
  const set = (patch: Partial<typeof v>) => setV(s => ({ ...s, ...patch }))
  const link = v.method === 'payment_link'
  return (
    <form className="grid sm:grid-cols-2 gap-3"
      onSubmit={e => { e.preventDefault(); run(() => recordEnterprisePayment({ ...v, orderId, amount: Number(v.amount), note: v.note || null })) }}>
      <label className={labelled}>
        Moyen de paiement
        <select className={field} value={v.method} onChange={e => set({ method: e.target.value as EnterprisePaymentMethod })}>
          {PAYMENT_METHODS.map(m => <option key={m} value={m}>{PAYMENT_METHOD_LABELS[m]}</option>)}
        </select>
      </label>
      <label className={labelled}>
        {link ? 'Numéro du lien (LIN-…)' : 'Référence du virement'}
        <input className={field} required minLength={4} maxLength={80} value={v.externalReference} onChange={e => set({ externalReference: e.target.value })} placeholder={link ? 'LIN-' : ''} />
      </label>
      <label className={labelled}>
        Montant reçu (FCFA)
        <input className={field} required type="number" min={1} step={1} value={v.amount} onChange={e => set({ amount: e.target.value })} />
        <span className="font-normal text-cx-gray">Exactement {formatFcfa(total)}, en une fois.</span>
      </label>
      <label className={labelled}>
        Date du paiement
        <input className={field} required type="date" max={today} value={v.paidOn} onChange={e => set({ paidOn: e.target.value })} />
      </label>
      <label className={labelled}>
        Note (facultatif)
        <input className={field} maxLength={500} value={v.note} onChange={e => set({ note: e.target.value })} />
      </label>
      <label className={labelled}>
        Confirmation : recopiez {reference}
        <input className={field} required autoComplete="off" value={v.confirmation} onChange={e => set({ confirmation: e.target.value })} />
      </label>
      <div className="sm:col-span-2">
        <button className={`${btn} bg-primary text-white`} disabled={pending}>{pending ? 'Enregistrement…' : 'J’ai vu le paiement : l’enregistrer'}</button>
        <Notice r={r} />
      </div>
    </form>
  )
}

/** A folded form with a reason, for the two decisions that go backwards. */
function ReasonForm({ title, explain, action, confirm, submit }: {
  title: string; explain: string; action: string; confirm?: string
  submit: (_reason: string, _confirmation: string) => Promise<Result>
}) {
  const { pending, r, run } = useAction()
  const [reason, setReason] = useState('')
  const [confirmation, setConfirmation] = useState('')
  return (
    <details className="text-xs mt-3">
      <summary className="cursor-pointer font-semibold text-cx-gray">{title}</summary>
      <form className="mt-2 flex flex-col gap-2 max-w-md" onSubmit={e => { e.preventDefault(); run(() => submit(reason, confirmation)) }}>
        <p className="text-cx-gray">{explain}</p>
        <label className={labelled}>
          Motif
          <input className={field} required minLength={5} maxLength={300} value={reason} onChange={e => setReason(e.target.value)} />
        </label>
        {confirm && (
          <label className={labelled}>
            Confirmation : recopiez {confirm}
            <input className={field} required autoComplete="off" value={confirmation} onChange={e => setConfirmation(e.target.value)} />
          </label>
        )}
        <button className={`${btn} border border-error text-error self-start`} disabled={pending}>{action}</button>
        <Notice r={r} />
      </form>
    </details>
  )
}

export function ReverseForm({ orderId, reference }: { orderId: string; reference: string }) {
  return (
    <ReasonForm title="Corriger une erreur d’enregistrement" action="Annuler l’enregistrement du paiement" confirm={reference}
      explain="La commande redevient impayée. L’enregistrement reste visible, avec votre motif. Ceci ne rembourse personne : aucun argent n’est déplacé."
      submit={(reason, confirmation) => reverseEnterprisePayment({ orderId, reason, confirmation })} />
  )
}

export function CancelForm({ orderId }: { orderId: string }) {
  return (
    <ReasonForm title="Annuler la commande" action="Annuler la commande" explain="Une commande annulée ne peut plus être payée ni rouverte."
      submit={reason => cancelEnterpriseOrder({ orderId, reason })} />
  )
}

export function BillingForm({ orderId, paid, initial }: {
  orderId: string; paid: boolean; initial: { name: string; address: string; ninea: string; invoiceNumber: string }
}) {
  const { pending, r, run } = useAction()
  const [v, setV] = useState(initial)
  const input = (k: keyof typeof v, label: string, max: number, disabled = false) => (
    <label className={labelled}>
      {label}
      <input className={field} required={k === 'name'} maxLength={max} disabled={disabled} value={v[k]} onChange={e => setV(s => ({ ...s, [k]: e.target.value }))} />
    </label>
  )
  return (
    <form className="grid sm:grid-cols-2 gap-3" onSubmit={e => { e.preventDefault(); run(() => saveEnterpriseBilling({ orderId, ...v })) }}>
      {input('name', 'Raison sociale', 160)}
      {input('ninea', 'NINEA', 40)}
      {input('address', 'Adresse', 300)}
      {input('invoiceNumber', paid ? 'Numéro de la facture émise' : 'Numéro de facture (après paiement)', 60, !paid)}
      <div className="sm:col-span-2">
        <button className={`${btn} border border-primary text-primary`} disabled={pending}>Enregistrer</button>
        <Notice r={r} />
      </div>
    </form>
  )
}

const STATUS_TEXT: Record<string, string> = { ready: 'Prête', already_assigned: 'Déjà attribuée', error: 'Erreur' }
const TEMPLATE = `data:text/csv;charset=utf-8,${encodeURIComponent(`\uFEFF${Object.values(IMPORT_COLUMNS).join(';')}\r\n`)}`
const count = (n: number, one: string, many: string) => `${n} ${n > 1 ? many : one}`

export function ImportPanel({ orderId, paid, codes }: { orderId: string; paid: boolean; codes: string[] }) {
  const router = useRouter()
  const [pending, start] = useTransition()
  const [preview, setPreview] = useState<ImportPreviewResult | null>(null)
  const [done, setDone] = useState<Result | null>(null)
  const [progress, setProgress] = useState<string | null>(null)
  const [failures, setFailures] = useState<{ email: string; message: string }[]>([])

  function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    e.target.value = ''   // the same file, corrected, can be chosen again
    if (!file) return
    setDone(null); setFailures([]); setPreview(null)
    start(async () => {
      try {
        setPreview(await previewEnterpriseImport({ orderId, fileName: file.name, csv: decodeCsv(await file.arrayBuffer()) }))
      } catch { setDone(FAILED) }
    })
  }

  function commit(batchId: string, total: number) {
    start(async () => {
      const problems: { email: string; message: string }[] = []
      setProgress(`0 / ${total}`)
      try {
        for (;;) {
          const r = await commitEnterpriseImport(batchId)
          problems.push(...(r.failures ?? []))
          if (!r.ok || !r.remaining) { setDone(r); break }
          setProgress(`${total - r.remaining} / ${total}`)
        }
      } catch {
        setDone({ ok: false, message: 'L’import a été interrompu. Importez de nouveau le même fichier : les personnes déjà traitées ne le seront pas deux fois.' })
      }
      setFailures(problems)
      setProgress(null)
      setPreview(null)
      router.refresh()
    })
  }

  return (
    <div>
      <p className="text-[11px] text-cx-gray mb-2">
        Colonnes obligatoires : Prénom, Nom, E-mail, Formations. Facultatives : Téléphone, Fonction, Date de début, Échéance (JJ/MM/AAAA).
        Dans « Formations », indiquez les codes de cette commande séparés par des virgules : <strong>{codes.join(', ')}</strong>.
        Depuis Excel, choisissez « Enregistrer sous », puis « CSV (séparateur : point-virgule) ».{' '}
        <a href={TEMPLATE} download="modele-collaborateurs.csv" className="text-primary font-semibold hover:underline">Télécharger un modèle</a>
      </p>
      <input type="file" accept=".csv,text/csv" onChange={onFile} disabled={pending} className="text-xs" aria-label="Fichier des collaborateurs (CSV)" />
      {preview && !preview.ok && <Notice r={preview} />}
      {preview?.ok && preview.rows && (
        <div className="mt-4">
          <p className="text-xs text-dark mb-2">
            <strong>{count(preview.ready ?? 0, 'ligne prête', 'lignes prêtes')}</strong> · <strong>{preview.errors} en erreur</strong> · {count(preview.alreadyAssigned ?? 0, 'déjà attribuée', 'déjà attribuées')}.
            Les lignes en erreur ne bloquent pas les autres. Rien n’est encore créé.
          </p>
          <div className="overflow-x-auto max-h-96 border border-black/[0.05] rounded-lg">
            <table className="w-full text-xs">
              <thead className="bg-light text-cx-gray sticky top-0"><tr>
                {['Ligne', 'Collaborateur', 'E-mail', 'Téléphone', 'Formations', 'État'].map(h => <th key={h} className="text-left px-2 py-2">{h}</th>)}
              </tr></thead>
              <tbody>
                {preview.rows.map(row => (
                  <tr key={row.rowNumber} className="border-t border-black/[0.05]">
                    <td className="px-2 py-1.5 text-cx-gray">{row.rowNumber}</td>
                    <td className="px-2 py-1.5 text-dark">{row.firstName} {row.lastName}</td>
                    <td className="px-2 py-1.5 text-cx-gray">{row.email}</td>
                    <td className="px-2 py-1.5 text-cx-gray">{row.phone}</td>
                    <td className="px-2 py-1.5 text-cx-gray font-mono">{row.courseCodes.join(', ')}</td>
                    <td className={`px-2 py-1.5 font-semibold ${row.status === 'error' ? 'text-error' : 'text-success'}`}>
                      {row.status === 'error' ? row.messages.join(' ') : STATUS_TEXT[row.status]}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {!paid && <p className="text-xs font-semibold text-error mt-3">Commande impayée : vous pourrez confirmer après le paiement complet.</p>}
          <button type="button" className={`${btn} bg-primary text-white mt-3`} disabled={pending || !paid || !preview.ready || !preview.batchId}
            onClick={() => commit(preview.batchId!, preview.ready!)}>
            {progress ? `Import en cours : ${progress}. Gardez cette page ouverte.` : `Créer les comptes, ouvrir les accès et envoyer les e-mails (${preview.ready})`}
          </button>
        </div>
      )}
      <Notice r={done} />
      {failures.length > 0 && (
        <ul className="mt-2 text-xs text-error list-disc pl-5">{failures.map((f, i) => <li key={i}>{f.email} : {f.message}</li>)}</ul>
      )}
    </div>
  )
}

export function TransferForm({ licenseId }: { licenseId: string }) {
  const { pending, r, run } = useAction()
  const [open, setOpen] = useState(false)
  const [v, setV] = useState({ firstName: '', lastName: '', email: '', reason: '' })
  if (!open) return <button type="button" className="text-xs text-primary font-semibold" onClick={() => setOpen(true)}>Transférer</button>
  return (
    <form className="flex flex-col gap-1.5 text-left min-w-[220px]" onSubmit={e => { e.preventDefault(); run(() => transferEnterpriseLicense({ licenseId, ...v })) }}>
      {([['firstName', 'Prénom du nouveau titulaire'], ['lastName', 'Nom'], ['email', 'E-mail'], ['reason', 'Motif du transfert']] as const).map(([k, label]) => (
        <input key={k} required className={field} value={v[k]} onChange={e => setV(s => ({ ...s, [k]: e.target.value }))}
          type={k === 'email' ? 'email' : 'text'} minLength={k === 'reason' ? 3 : 1} maxLength={k === 'reason' ? 300 : 120} placeholder={label} aria-label={label} />
      ))}
      <div className="flex gap-2">
        <button className={`${btn} bg-primary text-white`} disabled={pending}>{pending ? 'Transfert…' : 'Confirmer'}</button>
        <button type="button" className={`${btn} text-cx-gray`} onClick={() => setOpen(false)}>Fermer</button>
      </div>
      <Notice r={r} />
    </form>
  )
}

export function ExpireButton({ orderId }: { orderId: string }) {
  const { pending, r, run } = useAction()
  return (
    <div>
      <button type="button" className={`${btn} border border-[#dde2f0] text-dark`} disabled={pending} onClick={() => run(() => expireEnterpriseLicenses(orderId))}>
        Enregistrer l’expiration
      </button>
      <Notice r={r} />
    </div>
  )
}
