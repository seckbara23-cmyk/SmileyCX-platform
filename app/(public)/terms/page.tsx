import type { Metadata } from 'next'
import LegalDocumentView from '@/components/legal/LegalDocumentView'
import { CGU } from '@/lib/legal/documents'

export const metadata: Metadata = {
  title: "Conditions générales d'utilisation",
  description: `Conditions générales d'utilisation de XP Client Academy, version ${CGU.version}.`,
  alternates: { canonical: '/terms' },
}

/** CGU (XP-LAUNCH-FINAL-11), at the version of its text. Registration records acceptance of this version. */
export default function TermsPage() {
  return <LegalDocumentView doc={CGU} href="/terms" />
}
