import type { Metadata } from 'next'
import LegalDocumentView from '@/components/legal/LegalDocumentView'
import { PRIVACY } from '@/lib/legal/documents'

export const metadata: Metadata = {
  title: 'Politique de confidentialité',
  // Read from the text itself, so a version bump cannot leave the description behind.
  description: `Politique de confidentialité de XP Client Academy, version ${PRIVACY.version}.`,
}

/** Privacy policy (XP-LAUNCH-FINAL-11). Registration records acceptance of the version shown. */
export default function PrivacyPage() {
  return <LegalDocumentView doc={PRIVACY} href="/privacy" />
}
