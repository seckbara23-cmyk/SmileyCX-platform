import type { Metadata } from 'next'
import LegalDocumentView from '@/components/legal/LegalDocumentView'
import { PRIVACY } from '@/lib/legal/documents'

export const metadata: Metadata = {
  title: 'Politique de confidentialité',
  description: `Politique de confidentialité de XP Client Academy, version ${PRIVACY.version}.`,
  alternates: { canonical: '/privacy' },
}

/** Privacy policy (XP-LAUNCH-FINAL-11), at the version of its text. Registration records acceptance of this version. */
export default function PrivacyPage() {
  return <LegalDocumentView doc={PRIVACY} href="/privacy" />
}
