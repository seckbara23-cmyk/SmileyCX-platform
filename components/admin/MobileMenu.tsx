'use client'
import type { ReactNode } from 'react'
import { usePathname } from 'next/navigation'
import { Menu } from 'lucide-react'

/** The administration menu on a phone: closed by default, and closed again on the page it leads to. */
export default function MobileMenu({ children }: { children: ReactNode }) {
  const pathname = usePathname()
  return (
    <details key={pathname} className="lg:hidden shrink-0 bg-[#0f1117] text-white">
      <summary className="flex items-center gap-3 px-4 py-3 text-sm font-semibold cursor-pointer list-none">
        <Menu className="w-5 h-5" aria-hidden="true" /> Menu de l&apos;administration
      </summary>
      <div className="max-h-[calc(100dvh-3rem)] overflow-y-auto border-t border-white/10">{children}</div>
    </details>
  )
}
