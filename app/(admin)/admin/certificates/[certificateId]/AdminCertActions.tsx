'use client'

import { useState } from 'react'
import QRCode from 'react-qr-code'
import { Copy, Check, ExternalLink } from 'lucide-react'

interface Props {
  certPageUrl: string
  verifyUrl: string
}

export default function AdminCertActions({ certPageUrl, verifyUrl }: Props) {
  const [copied, setCopied]         = useState(false)

  async function copyVerifyLink() {
    await navigator.clipboard.writeText(verifyUrl)
    setCopied(true)
    setTimeout(() => setCopied(false), 2000)
  }

  return (
    <div className="space-y-5">
      {/* QR Code */}
      <div>
        <p className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3">QR de vérification</p>
        <div className="bg-white border border-gray-100 rounded-xl p-4 inline-block">
          <QRCode value={verifyUrl} size={120} level="M" />
        </div>
        <p className="text-xs text-gray-400 mt-2 break-all">{verifyUrl}</p>
      </div>

      {/* Actions */}
      <div className="space-y-2">
        <p className="text-xs font-semibold text-gray-500 uppercase tracking-wider">Actions</p>

        <a
          href={certPageUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-2.5 w-full px-4 py-2.5 bg-primary text-white text-sm font-semibold rounded-xl hover:bg-primary/90 transition-colors"
        >
          <ExternalLink className="w-4 h-4 shrink-0" /> Voir le certificat
        </a>

        <a
          href={verifyUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="flex items-center gap-2.5 w-full px-4 py-2.5 bg-light border border-gray-200 text-gray-700 text-sm font-semibold rounded-xl hover:bg-white transition-colors"
        >
          <ExternalLink className="w-4 h-4 shrink-0" /> Page de vérification
        </a>

        <button
          onClick={copyVerifyLink}
          className="flex items-center gap-2.5 w-full px-4 py-2.5 bg-light border border-gray-200 text-gray-700 text-sm font-semibold rounded-xl hover:bg-white transition-colors"
        >
          {copied
            ? <><Check className="w-4 h-4 shrink-0 text-success" /> Copié !</>
            : <><Copy className="w-4 h-4 shrink-0" /> Copier le lien de vérification</>
          }
        </button>
      </div>

      <p className="text-xs text-gray-500">
        Le PDF n&apos;est pas stocké : il est produit au moment où l&apos;apprenant le télécharge, depuis son tableau de bord
        ou la page de son certificat.
      </p>
    </div>
  )
}
