'use client'

import { useState, useTransition, type FormEvent } from 'react'
import { CheckCircle, ShieldOff, XCircle, Loader2, Search } from 'lucide-react'
import { verifyCertificateNumber } from '@/app/actions/verify-certificate'
import type { NumberVerification } from '@/lib/certificates/verification'

function formatDateFR(dateStr: string) {
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long' }).format(new Date(dateStr))
}

/** CX-RAPID-09 (CER-04) — the public « vérifier par numéro » field. */
export default function VerifyByNumberForm() {
  const [value, setValue] = useState('')
  const [result, setResult] = useState<NumberVerification | null>(null)
  const [pending, startTransition] = useTransition()

  function onSubmit(e: FormEvent) {
    e.preventDefault()
    startTransition(async () => {
      try {
        setResult(await verifyCertificateNumber({ number: value }))
      } catch {
        setResult({ outcome: 'unavailable' })
      }
    })
  }

  return (
    <div>
      <form onSubmit={onSubmit} className="flex flex-col sm:flex-row gap-2">
        <label htmlFor="certificate-number" className="sr-only">Numéro du certificat</label>
        <input
          id="certificate-number"
          name="number"
          value={value}
          onChange={e => setValue(e.target.value)}
          placeholder="XPC-2026-123456"
          autoComplete="off"
          spellCheck={false}
          maxLength={32}
          required
          className="flex-1 px-4 py-2.5 rounded-cx border border-black/[0.12] bg-white text-sm font-mono uppercase focus:outline-none focus:ring-2 focus:ring-primary/40"
        />
        <button
          type="submit"
          disabled={pending}
          className="inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-primary text-white text-sm font-semibold rounded-cx hover:bg-primary/90 disabled:opacity-60"
        >
          {pending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
          Vérifier
        </button>
      </form>

      <div aria-live="polite" className="mt-5">
        {result?.outcome === 'valid' && (
          <div className="cx-card p-5 text-left">
            <p className="inline-flex items-center gap-2 bg-success/10 text-success-ink text-sm font-bold px-3 py-1.5 rounded-full mb-4">
              <CheckCircle className="w-4 h-4" /> Certificat valide
            </p>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2 text-sm">
              {result.facts.holderName && (<><dt className="text-cx-gray">Titulaire</dt><dd className="font-semibold text-dark">{result.facts.holderName}</dd></>)}
              <dt className="text-cx-gray">Formation</dt><dd className="font-semibold text-dark">{result.facts.courseTitle ?? '—'}</dd>
              <dt className="text-cx-gray">Délivré le</dt><dd className="text-dark">{result.facts.issuedAt ? formatDateFR(result.facts.issuedAt) : '—'}</dd>
              <dt className="text-cx-gray">Numéro</dt><dd className="font-mono text-dark">{result.facts.certificateNumber}</dd>
              <dt className="text-cx-gray">Statut</dt><dd className="text-success-ink font-semibold">Valide</dd>
            </dl>
            <p className="text-xs text-cx-gray mt-4">Certificat émis par XP Client Academy.</p>
          </div>
        )}
        {result?.outcome === 'not-valid' && (
          <p className="flex items-start gap-2 text-sm text-red-600"><ShieldOff className="w-4 h-4 mt-0.5 shrink-0" />
            Ce certificat n&apos;est plus valide. XP Client Academy ne peut pas en attester.</p>
        )}
        {result?.outcome === 'unknown' && (
          <p className="flex items-start gap-2 text-sm text-red-600"><XCircle className="w-4 h-4 mt-0.5 shrink-0" />
            Aucun certificat ne correspond à ce numéro.</p>
        )}
        {result?.outcome === 'invalid' && (
          <p className="text-sm text-red-600">Saisissez le numéro complet, au format XPC-AAAA-NNNNNN.</p>
        )}
        {result?.outcome === 'rate_limited' && (
          <p className="text-sm text-amber-700">Trop de vérifications en peu de temps. Réessayez dans quelques minutes.</p>
        )}
        {result?.outcome === 'unavailable' && (
          <p className="text-sm text-amber-700">La vérification est momentanément indisponible. Réessayez plus tard.</p>
        )}
      </div>
    </div>
  )
}
