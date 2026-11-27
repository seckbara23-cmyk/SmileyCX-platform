import type { Metadata } from 'next'
import LegalDocumentView from '@/components/legal/LegalDocumentView'
import { CGU } from '@/lib/legal/documents'

export const metadata: Metadata = {
  title: "Conditions générales d'utilisation",
  // Read from the text itself, so a version bump cannot leave the description behind.
  description: `Conditions générales d'utilisation de XP Client Academy, version ${CGU.version}.`,
}

/** CGU (XP-LAUNCH-FINAL-11). Registration records acceptance of the version shown. */
export default function TermsPage() {
  return <LegalDocumentView doc={CGU} href="/terms" />
}
