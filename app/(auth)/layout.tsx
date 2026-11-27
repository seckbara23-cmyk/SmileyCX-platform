import Link from 'next/link'
import Image from 'next/image'
import { BRAND_NAME } from '@/lib/brand'

export default function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="min-h-screen bg-light flex flex-col">
      {/* Minimal header */}
      <header className="bg-white border-b border-black/[0.06] py-3">
        <div className="cx-container flex justify-between items-center">
          {/* S2-18: the official logo (XP navy, orange arc, CLIENT ACADEMY), the
              same asset and proportions as the site header (XP-BRAND-01), in
              place of the typographic wordmark the login page still showed. */}
          <Link href="/" aria-label={`${BRAND_NAME} — accueil`} className="shrink-0">
            <Image
              src="/brand/xp-client-academy-logo.png"
              alt={BRAND_NAME}
              width={600}
              height={432}
              priority
              className="h-11 w-auto"
              sizes="153px"
            />
          </Link>
          <Link href="/" className="text-sm text-cx-gray hover:text-dark transition-colors">
            ← Retour à l&apos;accueil
          </Link>
        </div>
      </header>

      <main className="flex-1 flex items-center justify-center p-6">
        {children}
      </main>

      <footer className="py-4 text-center text-xs text-cx-gray">
        © {new Date().getFullYear()} {BRAND_NAME}
      </footer>
    </div>
  )
}
