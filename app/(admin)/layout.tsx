import { redirect } from 'next/navigation'
import Link from 'next/link'
import { createAdminClient } from '@/lib/supabase/admin'
import { getOwnerSession } from '@/lib/auth/owner'
import MobileMenu from '@/components/admin/MobileMenu'
import {
  LayoutDashboard, BookOpen, Users, CreditCard, Award,
  FileQuestion, LogOut, ExternalLink, Layers, TrendingUp, GraduationCap, MessageSquare, Dumbbell, Library, Mic,
  KeyRound, Building2, Inbox, Briefcase } from 'lucide-react'

const ADMIN_NAV = [
  { href: '/admin',                label: 'Tableau de bord', icon: LayoutDashboard },
  { href: '/admin/users',          label: 'Utilisateurs',    icon: Users },
  { href: '/admin/catalogue',      label: 'Catalogue',       icon: Library },
  { href: '/admin/courses',        label: 'Formations',      icon: Layers },
  { href: '/admin/modules',        label: 'Modules',         icon: BookOpen },
  { href: '/admin/quizzes',        label: 'Quiz',            icon: FileQuestion },
  { href: '/admin/exercises',      label: 'Exercices',       icon: Dumbbell },
  { href: '/admin/voice',          label: 'Voice Practice',  icon: Mic },
  { href: '/admin/progress',       label: 'Progression',     icon: TrendingUp },
  // XPA-6B: "Accès" is the commercial right to enter a course; "Inscriptions"
  // below is the academic record of taking it. Adjacent in the nav because the
  // distinction is easy to lose, and separate because they are (Q-L).
  { href: '/admin/entitlements',   label: 'Accès formations', icon: KeyRound },
  // XPA-7: an organization is structure, not permission. Placed after "Accès"
  // so the reading order matches the authority order — access is granted per
  // learner per course, and the company is context for that grant.
  { href: '/admin/organizations',  label: 'Organisations',   icon: Building2 },
  // Company orders, their licences and the import of employees (migration 071).
  { href: '/admin/enterprise',     label: 'Commandes entreprise', icon: Briefcase },
  { href: '/admin/enrollments',    label: 'Inscriptions',    icon: Award },
  { href: '/admin/certificates',   label: 'Certificats',     icon: GraduationCap },
  { href: '/admin/feedback',       label: 'Retours pilote',  icon: MessageSquare },
  { href: '/admin/payments',       label: 'Paiements',       icon: CreditCard },
  // CX-RAPID-09 (ADM-17): contact and quote requests, with « Renvoyer » for a failed send.
  { href: '/admin/prospects',      label: 'Demandes',        icon: Inbox },
]

export default async function AdminLayout({ children }: { children: React.ReactNode }) {
  // ── Auth: verified Supabase session belonging to the configured owner ──
  // (CX-AUTH-1). Replaces the previous unsigned `scx_admin` cookie, whose
  // value was the admin's raw user UUID — possession alone granted access and
  // logout could not revoke it. Every admin PAGE and ACTION additionally calls
  // requirePlatformAdmin(); the middleware host boundary is not relied upon.
  const session = await getOwnerSession()
  if (!session) redirect('/login?error=forbidden')

  // Service client so a restrictive RLS policy cannot hide a legitimately
  // authenticated owner's own profile row.
  const { data: profile } = await createAdminClient()
    .from('profiles')
    .select('full_name, email')
    .eq('id', session.user.id)
    .single()

  const displayName = profile?.full_name || profile?.email || session.user.email || 'Admin'

  const nav = (
    <nav className="flex-1 p-2 space-y-0.5">
      {ADMIN_NAV.map(({ href, label, icon: Icon }) => (
        <Link
          key={href}
          href={href}
          className="flex items-center gap-3 px-3 py-2.5 rounded-lg text-sm font-medium text-white/60 hover:text-white hover:bg-white/[0.07] transition-colors"
        >
          <Icon className="w-4 h-4 shrink-0" />
          {label}
        </Link>
      ))}
    </nav>
  )
  const footer = (
    <div className="p-3 border-t border-white/[0.06] space-y-1">
      {/* « App » leaves the administration for the learner area. */}
      <Link
        href="/dashboard"
        className="flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs text-white/40 hover:text-white/70 transition-colors"
      >
        <ExternalLink className="w-3.5 h-3.5" /> App
      </Link>
      <form action="/api/auth/signout" method="POST">
        <button
          type="submit"
          className="w-full flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs text-white/40 hover:text-red-400 transition-colors text-left"
        >
          <LogOut className="w-3.5 h-3.5" /> Déconnexion
        </button>
      </form>
      <p className="px-3 pt-1 text-[10px] text-white/20 truncate">{displayName}</p>
      <p className="px-3 pb-1 text-[9px] text-white/15 truncate">
        by Teranga Technologies
      </p>
    </div>
  )

  return (
    <div className="flex flex-col lg:flex-row h-[100dvh] bg-light overflow-hidden">

      {/* On a phone the menu took more than half the screen; it now opens on demand. */}
      <MobileMenu>{nav}{footer}</MobileMenu>

      {/* ── Sidebar ───────────────────────────────────────────────── */}
      <aside className="hidden lg:flex w-56 shrink-0 bg-[#0f1117] text-white flex-col overflow-y-auto">

        {/* Logo */}
        <div className="px-4 py-4 border-b border-white/[0.06]">
          <p className="text-lg font-extrabold text-white">
            XP<span className="text-secondary"> Client</span>
          </p>
          <p className="text-[11px] text-white/40 mt-0.5 font-semibold uppercase tracking-wider">
            Administration
          </p>
        </div>

        {nav}

        {footer}
      </aside>

      {/* ── Main ──────────────────────────────────────────────────── */}
      <main className="flex-1 overflow-y-auto bg-[#f8f9fc]">
        {children}
      </main>
    </div>
  )
}
