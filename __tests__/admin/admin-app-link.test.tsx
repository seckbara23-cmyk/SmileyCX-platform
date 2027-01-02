/**
 * « App », at the bottom of the administration menu, opens the learner area.
 *
 * Its former page was retired, and the link was then pointed at
 * « Organisations », which the same menu already offers: an administrator had no
 * way out to the learner area. The menu is rendered here, twice as on the site:
 * the phone menu and the sidebar.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { existsSync } from 'fs'
import { join } from 'path'
import { render, screen } from '@testing-library/react'

const auth = vi.hoisted(() => ({
  session: null as null | { user: { id: string; email: string } },
}))

vi.mock('@/lib/auth/owner', () => ({ getOwnerSession: async () => auth.session }))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT:${to}`) },
  usePathname: () => '/admin',
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => ({
      select: () => ({
        eq: () => ({ single: async () => ({ data: { full_name: 'Admin Test', email: 'admin@example.test' } }) }),
      }),
    }),
  }),
}))

import AdminLayout from '@/app/(admin)/layout'

const show = async () => render(await AdminLayout({ children: <p>Page</p> }))
const linksNamed = (name: string) => screen.getAllByRole('link', { name, hidden: true })
const target = (a: HTMLElement) => a.getAttribute('href')

describe('the « App » link of the administration menu', () => {
  beforeEach(() => {
    auth.session = { user: { id: 'admin-1', email: 'admin@example.test' } }
  })

  it('opens the learner area, in the phone menu and in the sidebar', async () => {
    await show()
    expect(linksNamed('App').map(target)).toEqual(['/dashboard', '/dashboard'])
  })

  it('leads to a page that exists, outside the administration', async () => {
    await show()
    for (const link of linksNamed('App')) {
      expect(target(link)).not.toMatch(/^\/admin/)
      expect(existsSync(join(process.cwd(), 'app/(platform)', target(link)!, 'page.tsx'))).toBe(true)
    }
  })

  it('« Organisations » keeps its own link, and no two links of the menu lead to the same page', async () => {
    await show()
    expect(linksNamed('Organisations').map(target)).toEqual(['/admin/organizations', '/admin/organizations'])
    const sidebar = document.querySelector('aside')!
    const targets = [...sidebar.querySelectorAll('a')].map(a => a.getAttribute('href'))
    expect(targets.length).toBeGreaterThan(10)
    expect(targets.filter((t, i) => targets.indexOf(t) !== i)).toEqual([])
  })

  it('without an administrator session, no menu is shown', async () => {
    auth.session = null
    await expect(show()).rejects.toThrow('REDIRECT:/login?error=forbidden')
  })
})
