'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Award, CheckCircle, Loader2 } from 'lucide-react'
import { issueCertificate } from '@/app/actions/certificates'

/**
 * CX-RAPID-09 (CER-01) — « Obtenir mon certificat » that visibly does something.
 *
 * The old control was a link to a page that minted the certificate during a
 * GET and redirected; on the dashboard nothing changed on screen until a
 * manual reload. This is a button that POSTs the issuance action, says at once
 * what happened, then opens the certificate and refreshes the server state.
 * A refusal is shown in words, never swallowed.
 */
export default function IssueCertificateButton({
  courseId,
  label = 'Obtenir mon certificat',
  className,
}: {
  courseId: string
  label?: string
  className?: string
}) {
  const router = useRouter()
  const [pending, startTransition] = useTransition()
  const [issued, setIssued] = useState<{ id: string; number: string; already: boolean } | null>(null)
  const [problems, setProblems] = useState<string[]>([])

  function onClick() {
    if (pending || issued) return
    setProblems([])
    startTransition(async () => {
      try {
        const r = await issueCertificate({ courseId })
        if (r.ok) {
          setIssued({ id: r.certificateId, number: r.certificateNumber, already: r.alreadyIssued })
          router.refresh()
          router.push(`/certificates/${r.certificateId}`)
        } else {
          setProblems(r.messages && r.messages.length > 0 ? r.messages : [r.error])
        }
      } catch {
        setProblems(['Une erreur est survenue. Réessayez dans quelques instants.'])
      }
    })
  }

  if (issued) {
    return (
      <div role="status" className="flex flex-col gap-1">
        <p className="inline-flex items-center gap-1.5 text-sm font-semibold text-success">
          <CheckCircle className="w-4 h-4 shrink-0" />
          {issued.already ? 'Votre certificat est disponible' : 'Certificat délivré'} · N° {issued.number}
        </p>
        <Link href={`/certificates/${issued.id}`} className="text-xs font-semibold text-primary hover:underline">
          Voir mon certificat
        </Link>
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        onClick={onClick}
        disabled={pending}
        aria-busy={pending}
        className={className ?? 'inline-flex items-center justify-center gap-2 px-5 py-2.5 bg-success-ink text-white font-semibold rounded-cx hover:opacity-90 transition-colors text-sm disabled:opacity-60'}
      >
        {pending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Award className="w-4 h-4" />}
        {pending ? 'Délivrance en cours…' : label}
      </button>
      {problems.length > 0 && (
        <ul role="alert" className="text-xs text-red-600 space-y-0.5">
          {problems.map(p => <li key={p}>{p}</li>)}
        </ul>
      )}
    </div>
  )
}
