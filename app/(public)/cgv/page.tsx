import type { Metadata } from 'next'
import LegalDocumentView from '@/components/legal/LegalDocumentView'
import { CGV } from '@/lib/legal/documents'

export const metadata: Metadata = {
  title: 'Conditions générales de vente',
  description: `Conditions générales de vente de XP Client Academy, version ${CGV.version}.`,
  alternates: { canonical: '/cgv' },
}

/** CGV (XP-LAUNCH-FINAL-11), at the version of its text. Every order records acceptance of this version. */
export default function SalesTermsPage() {
  return <LegalDocumentView doc={CGV} href="/cgv" />
}
