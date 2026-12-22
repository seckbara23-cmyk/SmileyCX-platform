'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Award, Loader2 } from 'lucide-react'
import { certificateStatus } from '@/app/actions/certificates'
import type { CertificateStatus } from '@/lib/certificates/issue'
import IssueCertificateButton from '@/components/certificates/IssueCertificateButton'

/**
 * CX-RAPID-09 (CER-01) — what the certificate needs next, asked of the server.
 *
 * Used where a client page cannot run the rule itself (the exam result). The
 * server answers with the shared rule's verdict: the certificate already
 * issued, the button when it can be issued, or the missing steps in words —
 * « Leçons restantes : 13 » rather than a silent bounce to the course page.
 */
export default function CertificateNextStep({
  courseId,
  courseSlug,
  tone = 'light',
}: {
  courseId: string
  courseSlug: string
  tone?: 'light' | 'dark'
}) {
  const [status, setStatus] = useState<CertificateStatus | null>(null)

  useEffect(() => {
    let live = true
    certificateStatus({ courseId })
      .then(s => { if (live) setStatus(s) })
      .catch(() => { if (live) setStatus({ state: 'unavailable', messages: [] }) })
    return () => { live = false }
  }, [courseId])

  const muted = tone === 'dark' ? 'text-white/60' : 'text-cx-gray'
  const strong = tone === 'dark' ? 'text-amber-300' : 'text-dark'

  if (!status) {
    return <span className={`inline-flex items-center gap-1.5 text-xs ${muted}`}><Loader2 className="w-3.5 h-3.5 animate-spin" /> Vérification du certificat…</span>
  }

  if (status.state === 'issued') {
    return (
      <Link
        href={`/certificates/${status.certificateId}`}
        className="inline-flex items-center gap-1.5 px-4 py-2 bg-gradient-to-r from-amber-500 to-yellow-400 text-white text-xs font-bold rounded-lg hover:opacity-90"
      >
        <Award className="w-3.5 h-3.5" /> Voir mon certificat
      </Link>
    )
  }

  if (status.state === 'eligible') {
    return (
      <IssueCertificateButton
        courseId={courseId}
        className="inline-flex items-center gap-2 px-5 py-2.5 bg-gradient-to-r from-amber-500 to-yellow-400 text-white text-sm font-bold rounded-lg hover:opacity-90 disabled:opacity-60"
      />
    )
  }

  if (status.messages.length === 0) return null
  return (
    <div className="text-xs">
      <p className={`font-semibold ${strong} mb-0.5`}>Certificat pas encore disponible</p>
      <ul className={`${muted} space-y-0.5`}>
        {status.messages.map(m => <li key={m}>{m}</li>)}
      </ul>
      <Link href={`/courses/${courseSlug}`} className="inline-block mt-1 font-semibold underline">
        Voir ma progression
      </Link>
    </div>
  )
}
