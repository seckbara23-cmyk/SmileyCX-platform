import type { Metadata } from 'next'
import LegalDocumentView from '@/components/legal/LegalDocumentView'
import { CGV } from '@/lib/legal/documents'

export const metadata: Metadata = {
  title: 'Conditions générales de vente',
  // Read from the text itself, so a version bump cannot leave the description behind.
  description: `Conditions générales de vente de XP Client Academy, version ${CGV.version}.`,
}

/** CGV (XP-LAUNCH-FINAL-11). Every order records acceptance of the version shown. */
export default function SalesTermsPage() {
  return <LegalDocumentView doc={CGV} href="/cgv" />
}
