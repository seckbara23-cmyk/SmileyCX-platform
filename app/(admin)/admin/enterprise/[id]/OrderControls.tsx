'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import {
  commitEnterpriseImport, createEnterprisePaymentLink, expireEnterpriseLicenses, previewEnterpriseImport,
  transferEnterpriseLicense, verifyEnterprisePayment, type ImportPreviewResult,
} from '@/app/actions/enterprise'

const btn = 'px-3 py-2 rounded-cx text-xs font-bold disabled:opacity-40'
const field = 'px-3 py-2 rounded-lg border border-[#dde2f0] text-xs font-normal focus:outline-none focus:border-primary'

function Notice({ r }: { r: { ok: boolean; message?: string } | null }) {
  if (!r?.message) return null
  return <p role="status" className={`mt-2 text-xs font-semibold ${r.ok ? 'text-success' : 'text-error'}`}>{r.message}</p>
}

export function PaymentPanel({ orderId, unpaid, hasLink }: { orderId: string; unpaid: boolean; hasLink: boolean }) {
  const router = useRouter()
  const [pending, start] = useTransition()
  const [r, setR] = useState<{ ok: boolean; message?: string; url?: string } | null>(null)
  const run = (fn: () => Promise<{ ok: boolean; message?: string; url?: string }>) =>
    start(async () => { setR(await fn()); router.refresh() })
  return (
    <div>
      <div className="flex flex-wrap gap-2">
        {unpaid && (
          <button className={`${btn} bg-primary text-white`} disabled={pending} onClick={() => run(() => createEnterprisePaymentLink(orderId))}>
            Générer le lien de paiement PayTech
          </button>
        )}
        {hasLink && (
          <button className={`${btn} border border-primary text-primary`} disabled={pending} onClick={() => run(() => verifyEnterprisePayment(orderId))}>
            Vérifier le paiement auprès de PayTech
          </button>
        )}
      </div>
      {r?.url && (
        <div className="mt-3 flex gap-2 items-center">
          <input readOnly className={`${field} flex-1 font-mono`} value={r.url} aria-label="Lien de paiement" onFocus={e => e.currentTarget.select()} />
          <button className={`${btn} bg-dark text-white`} onClick={() => navigator.clipboard?.writeText(r.url!)}>Copier</button>
        </div>
      )}
      <Notice r={r} />
    </div>
  )
}

const STATUS_TEXT: Record<string, string> = { ready: 'Prête', already_assigned: 'Déjà attribuée', error: 'Erreur' }

export function ImportPanel({ orderId, paid }: { orderId: string; paid: boolean }) {
  const router = useRouter()
  const [pending, start] = useTransition()
  const [preview, setPreview] = useState<ImportPreviewResult | null>(null)
  const [done, setDone] = useState<{ ok: boolean; message?: string } | null>(null)

  async function onFile(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0]
    if (!file) return
    setDone(null)
    const csv = await file.text()
    start(async () => setPreview(await previewEnterpriseImport({ orderId, fileName: file.name, csv })))
  }

  return (
    <div>
      <p className="text-[11px] text-cx-gray mb-2">
        Colonnes : Prénom, Nom, E-mail, Formations (obligatoires) ; Téléphone, Fonction, Date de début, Échéance (facultatives).
        Séparateur « ; » ou « , ». Codes de formation séparés par des virgules (ex. C1-F1, C1-F2). Dates au format JJ/MM/AAAA.
      </p>
      <input type="file" accept=".csv,text/csv" onChange={onFile} disabled={pending} className="text-xs" aria-label="Fichier CSV des collaborateurs" />
      {preview && !preview.ok && <Notice r={preview} />}
      {preview?.ok && preview.rows && (
        <div className="mt-4">
          <p className="text-xs text-dark mb-2">
            <strong>{preview.ready}</strong> prête(s) · <strong>{preview.errors}</strong> en erreur · {preview.alreadyAssigned} déjà attribuée(s).
            Les lignes en erreur ne bloquent pas les autres.
          </p>
          {preview.orderUnpaid && (
            <p className="text-xs font-semibold text-error mb-2">Commande impayée : la confirmation sera possible après le paiement complet.</p>
          )}
          <div className="overflow-x-auto max-h-96 border border-black/[0.05] rounded-lg">
            <table className="w-full text-xs">
              <thead className="bg-light text-cx-gray sticky top-0"><tr>
                <th className="text-left px-2 py-2">Ligne</th><th className="text-left px-2 py-2">Collaborateur</th>
                <th className="text-left px-2 py-2">E-mail</th><th className="text-left px-2 py-2">Formations</th>
                <th className="text-left px-2 py-2">État</th>
              </tr></thead>
              <tbody>
                {preview.rows.map(row => (
                  <tr key={row.rowNumber} className="border-t border-black/[0.05]">
                    <td className="px-2 py-1.5 text-cx-gray">{row.rowNumber}</td>
                    <td className="px-2 py-1.5 text-dark">{row.firstName} {row.lastName}</td>
                    <td className="px-2 py-1.5 text-cx-gray">{row.email}</td>
                    <td className="px-2 py-1.5 text-cx-gray font-mono">{row.courseCodes.join(', ')}</td>
                    <td className={`px-2 py-1.5 font-semibold ${row.status === 'error' ? 'text-error' : 'text-success'}`}>
                      {row.status === 'error' ? row.messages.join(' ') : STATUS_TEXT[row.status]}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <button
            className={`${btn} bg-primary text-white mt-3`}
            disabled={pending || !paid || !preview.ready || !preview.batchId}
            onClick={() => start(async () => { setDone(await commitEnterpriseImport(preview.batchId!)); setPreview(null); router.refresh() })}
          >
            Confirmer : créer les comptes, ouvrir les accès et envoyer les invitations ({preview.ready})
          </button>
        </div>
      )}
      <Notice r={done} />
    </div>
  )
}

export function TransferForm({ licenseId }: { licenseId: string }) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [pending, start] = useTransition()
  const [v, setV] = useState({ firstName: '', lastName: '', email: '', reason: '' })
  const [r, setR] = useState<{ ok: boolean; message?: string } | null>(null)
  if (!open) return <button className="text-xs text-primary font-semibold" onClick={() => setOpen(true)}>Transférer</button>
  return (
    <form
      className="flex flex-col gap-1.5 text-left min-w-[220px]"
      onSubmit={e => { e.preventDefault(); start(async () => { const x = await transferEnterpriseLicense({ licenseId, ...v }); setR(x); if (x.ok) router.refresh() }) }}
    >
      {(['firstName', 'lastName', 'email', 'reason'] as const).map(k => (
        <input key={k} required className={field} value={v[k]} onChange={e => setV(s => ({ ...s, [k]: e.target.value }))}
          type={k === 'email' ? 'email' : 'text'}
          placeholder={{ firstName: 'Prénom', lastName: 'Nom', email: 'E-mail', reason: 'Motif du transfert' }[k]} aria-label={k} />
      ))}
      <div className="flex gap-2">
        <button className={`${btn} bg-primary text-white`} disabled={pending}>Transférer</button>
        <button type="button" className={`${btn} text-cx-gray`} onClick={() => setOpen(false)}>Annuler</button>
      </div>
      <Notice r={r} />
    </form>
  )
}

export function ExpireButton({ orderId }: { orderId: string }) {
  const router = useRouter()
  const [pending, start] = useTransition()
  const [r, setR] = useState<{ ok: boolean; message?: string } | null>(null)
  return (
    <div>
      <button className={`${btn} border border-[#dde2f0] text-dark`} disabled={pending}
        onClick={() => start(async () => { setR(await expireEnterpriseLicenses(orderId)); router.refresh() })}>
        Actualiser les expirations
      </button>
      <Notice r={r} />
    </div>
  )
}
