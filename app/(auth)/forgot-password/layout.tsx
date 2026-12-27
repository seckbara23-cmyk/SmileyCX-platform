import type { Metadata } from 'next'

/** The page is a client component, so its title lives here. */
export const metadata: Metadata = { title: 'Mot de passe oublié', robots: { index: false, follow: false } }

export default function Layout({ children }: { children: React.ReactNode }) { return children }
