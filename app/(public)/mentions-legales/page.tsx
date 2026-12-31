import type { Metadata } from 'next'
import LegalDocumentView from '@/components/legal/LegalDocumentView'
import { LEGAL_NOTICE } from '@/lib/legal/documents'

export const metadata: Metadata = {
  title: 'Mentions légales',
  description: 'Mentions légales de XP Client Academy.',
  alternates: { canonical: '/mentions-legales' },
}

/** Legal notice (XP-LAUNCH-FINAL-11), at the version of its text. */
export default function LegalNoticePage() {
  return <LegalDocumentView doc={LEGAL_NOTICE} href="/mentions-legales" />
}
