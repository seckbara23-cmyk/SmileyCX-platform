import type { Metadata } from 'next'
import Link from 'next/link'
import { Compass } from 'lucide-react'
import Header from '@/components/layout/Header'
import Footer from '@/components/layout/Footer'

export const metadata: Metadata = {
  title: 'Page introuvable',
  robots: { index: false },
}

/**
 * The site's 404 — S2-20.
 *
 * Without this file Next served its own « 404 This page could not be found. »:
 * English, with no menu and no way home. This is the root not-found boundary,
 * so it renders inside the root layout only; it brings the public header and
 * footer itself, exactly as `app/(public)/layout.tsx` and the payment layout do,
 * so a mistyped address lands on the same chrome as the rest of the site.
 */
export default function NotFound() {
  return (
    <>
      <Header />
      <main className="pt-[72px]">
        <section className="cx-container py-20 md:py-28 text-center">
          <span className="w-16 h-16 rounded-full bg-primary/10 flex items-center justify-center mx-auto mb-6">
            <Compass className="w-8 h-8 text-primary" aria-hidden />
          </span>
          <p className="text-secondary-ink text-xs font-bold uppercase tracking-widest mb-2">Erreur 404</p>
          <h1 className="text-2xl md:text-3xl font-extrabold text-dark mb-3">Cette page est introuvable</h1>
          <p className="text-cx-gray text-sm md:text-base max-w-md mx-auto leading-relaxed mb-8">
            L&apos;adresse saisie ne correspond à aucune page du site. Elle a peut-être été déplacée,
            ou contient une faute de frappe.
          </p>
          <div className="flex flex-col sm:flex-row items-center justify-center gap-3">
            <Link
              href="/"
              className="inline-flex items-center justify-center px-7 py-3.5 bg-secondary text-footer font-bold rounded-cx hover:bg-secondary-dark transition-all text-sm"
            >
              Retour à l&apos;accueil
            </Link>
            <Link
              href="/courses"
              className="inline-flex items-center justify-center px-7 py-3.5 border-2 border-primary/20 text-primary font-semibold rounded-cx hover:bg-primary/5 transition-colors text-sm"
            >
              Voir les formations
            </Link>
          </div>
        </section>
      </main>
      <Footer />
    </>
  )
}
