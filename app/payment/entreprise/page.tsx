import type { Metadata } from 'next'
import { Clock } from 'lucide-react'
import { CONTACT_EMAIL } from '@/lib/brand'

/**
 * Return page of an ENTERPRISE payment link — CX-RAPID-09 B2B.
 *
 * PayTech redirects the payer's browser here. That redirect proves nothing, so
 * this page reads no row, calls nothing and says nothing about any order: the
 * payer is usually not signed in, and the order is marked paid only when
 * PayTech confirms it server to server.
 */

export const metadata: Metadata = {
  title: 'Paiement entreprise',
  robots: { index: false, follow: false },
}

export default async function EnterprisePaymentReturnPage({
  searchParams,
}: { searchParams: Promise<{ annule?: string }> }) {
  const { annule } = await searchParams
  const cancelled = annule === '1'
  return (
    <main className="min-h-[60vh] flex items-center justify-center px-4 py-16">
      <div className="cx-card max-w-lg w-full p-8 text-center">
        <Clock className="w-10 h-10 mx-auto text-primary mb-4" aria-hidden />
        <h1 className="text-xl font-extrabold text-dark mb-3">
          {cancelled ? 'Paiement interrompu' : 'Merci, votre paiement est en cours de vérification'}
        </h1>
        <p className="text-sm text-cx-gray leading-relaxed">
          {cancelled
            ? "Aucun paiement n'a été confirmé. Vous pouvez reprendre le paiement avec le lien reçu."
            : 'La commande sera marquée payée dès que PayTech aura confirmé le paiement du montant exact. Notre équipe ouvrira ensuite les accès de vos collaborateurs.'}
        </p>
        <p className="text-xs text-cx-gray mt-6">
          Une question ? Écrivez-nous à <a className="text-primary underline" href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</a>.
        </p>
      </div>
    </main>
  )
}
