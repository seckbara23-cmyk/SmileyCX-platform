import Link from 'next/link'
import type { Metadata } from 'next'
import VerifyByNumberForm from './VerifyByNumberForm'

export const metadata: Metadata = {
  title: 'Vérifier un certificat',
  description: 'Vérifiez l’authenticité d’un certificat XP Client Academy à partir de son numéro.',
  alternates: { canonical: '/verify-certificate' },
}

/**
 * CX-RAPID-09 (CER-04) — verify by number, beside the QR link.
 *
 * The QR code and its link (/verify-certificate/<id>) keep working unchanged.
 * This page adds the field the client asked for: type the number printed on
 * the certificate. The lookup is a rate-limited server action that returns the
 * minimal public facts and nothing else.
 */
export default function VerifyCertificateByNumberPage() {
  return (
    <div className="min-h-screen bg-light flex items-center justify-center px-4 py-16">
      <div className="w-full max-w-lg">
        <div className="text-center mb-8">
          <Link href="/" className="inline-block">
            <p className="text-2xl font-extrabold text-primary">
              XP<span className="text-secondary-ink"> Client</span>{' '}
              <span className="text-base font-semibold text-cx-gray">Academy</span>
            </p>
          </Link>
          <h1 className="text-lg font-bold text-dark mt-3">Vérifier un certificat</h1>
          <p className="text-sm text-cx-gray mt-1">
            Saisissez le numéro imprimé sur le certificat, par exemple XPC-2026-123456.
            Vous pouvez aussi scanner son QR code.
          </p>
        </div>
        <div className="cx-card p-6">
          <VerifyByNumberForm />
        </div>
        <p className="text-center text-xs text-cx-gray mt-6">
          Seuls le prénom et l&apos;initiale du nom, la formation, la date, le numéro et le statut sont affichés.
        </p>
      </div>
    </div>
  )
}
