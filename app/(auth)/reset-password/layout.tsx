import type { Metadata } from 'next'

/** The page is a client component, so its title lives here. */
export const metadata: Metadata = { title: 'Nouveau mot de passe', robots: { index: false, follow: false } }

export default function Layout({ children }: { children: React.ReactNode }) { return children }
