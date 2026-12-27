/**
 * Launch readiness — what a customer meets on the way in: a confirmation e-mail
 * that can be asked for again, a payment page that says what to do, an exam that
 * announces its real number of tries, addresses a search engine can use, and
 * small text that can be read.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

// ── The account behind an address, as the admin client reports it ───────────
let profile: { id: string } | null = null
let account: { email_confirmed_at: string | null } | null = null
let lookupThrows = false
const generateLink = vi.fn(async () => ({ data: { properties: { hashed_token: 'tok' } }, error: null }))
const sendVerificationEmail = vi.fn(async () => ({ success: true }))

vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-forwarded-for': '203.0.113.9' }) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    auth: { admin: { generateLink, getUserById: async () => ({ data: { user: account }, error: null }) } },
    from: () => ({
      select: () => ({ eq: () => ({ limit: () => ({ maybeSingle: async () => {
        if (lookupThrows) throw new Error('unreachable')
        return { data: profile, error: null }
      } }) }) }),
    }),
  }),
}))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => ({}) }))
vi.mock('@/lib/rate-limit', () => ({ rateLimitDb: async () => ({ success: true, remaining: 5, resetAt: 0 }) }))
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: vi.fn(async () => {}) }))
vi.mock('@/lib/security/captcha', () => ({ verifyCaptcha: async () => ({ ok: true }), isCaptchaEnabled: () => false }))
vi.mock('@/lib/email', () => ({ sendVerificationEmail }))

const signInWithPassword = vi.fn(async () => ({ data: {}, error: { message: 'Invalid login credentials' } }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ auth: { signInWithPassword } }) }))

vi.mock('@/lib/queries/catalogue', () => ({
  getPublicPaths: async () => [],
  pathHref: () => '/parcours/x',
  getPublishedCoursesByCatalogue: async () => new Map([
    ['C1', [{ slug: 'relation-client' }, { slug: 'accueil' }]],
    ['C2', [{ slug: 'reclamations' }]],
  ]),
}))
vi.mock('@/lib/commerce/packs', () => ({ getPublishedPacks: async () => [] }))

beforeEach(() => {
  profile = { id: 'u-1' }; account = { email_confirmed_at: null }; lookupThrows = false
  generateLink.mockClear(); sendVerificationEmail.mockClear()
})
afterEach(cleanup)

describe('asking again for the confirmation e-mail', () => {
  const ask = async () => (await import('@/app/actions/auth')).resendVerification({ email: 'awa@example.test' })

  it('an account waiting for its confirmation receives one', async () => {
    const r = await ask()
    expect(r.ok).toBe(true)
    expect(generateLink).toHaveBeenCalledTimes(1)
    expect(sendVerificationEmail).toHaveBeenCalledTimes(1)
  })

  it('an unknown address creates no account and receives nothing', async () => {
    // generateLink({ type: 'signup' }) registers an address that has no account.
    profile = null
    await ask()
    expect(generateLink).not.toHaveBeenCalled()
    expect(sendVerificationEmail).not.toHaveBeenCalled()
  })

  it('neither a confirmed account nor a failed lookup sends anything', async () => {
    account = { email_confirmed_at: '2026-12-01T00:00:00Z' }
    await ask()
    lookupThrows = true
    await ask()
    expect(generateLink).not.toHaveBeenCalled()
  })

  it('the answer never tells whether the address is known', async () => {
    const waiting = await ask()
    profile = null
    const unknown = await ask()
    account = { email_confirmed_at: '2026-12-01T00:00:00Z' }; profile = { id: 'u-1' }
    const confirmed = await ask()
    expect(unknown).toEqual(waiting)
    expect(confirmed).toEqual(waiting)
  })
})

describe('the sign-in page offers it', () => {
  const open = async (props: { adminPortal?: boolean } = {}) => {
    const { default: LoginForm } = await import('@/app/(auth)/login/LoginForm')
    render(<LoginForm {...props} />)
  }
  const RESEND = { name: "Renvoyer l'email de confirmation" }

  it('not before anything went wrong, then after a refused sign-in', async () => {
    await open()
    expect(screen.queryByRole('button', RESEND)).toBeNull()
    fireEvent.change(screen.getByLabelText(/Email/), { target: { value: 'awa@example.test' } })
    fireEvent.change(screen.getByLabelText('Mot de passe'), { target: { value: 'Correct-Horse-42' } })
    fireEvent.click(screen.getByRole('button', { name: 'Se connecter' }))
    fireEvent.click(await screen.findByRole('button', RESEND))
    await waitFor(() => expect(screen.getByText(/Si un compte attend sa confirmation/)).toBeTruthy())
    expect(sendVerificationEmail).toHaveBeenCalledTimes(1)
  })

  it('never on the administration portal', async () => {
    await open({ adminPortal: true })
    fireEvent.change(screen.getByLabelText(/Email/), { target: { value: 'awa@example.test' } })
    fireEvent.change(screen.getByLabelText('Mot de passe'), { target: { value: 'Correct-Horse-42' } })
    fireEvent.click(screen.getByRole('button', { name: 'Se connecter' }))
    await screen.findByRole('alert')
    expect(screen.queryByRole('button', RESEND)).toBeNull()
  })
})

describe('the final exam announces the limit the server applies', () => {
  it('one constant for both, and no promise of unlimited tries', async () => {
    const page = read('app/(learn)/learn/[courseSlug]/final-exam/page.tsx')
    expect(page).toContain('Vous disposez de {FINAL_EXAM_MAX_ATTEMPTS} tentatives')
    expect(page).not.toMatch(/autant de fois/)
    const [server, shared] = [await import('@/lib/learn/assessment'), await import('@/lib/learn/exam-attempts')]
    expect(server.FINAL_EXAM_MAX_ATTEMPTS).toBe(shared.FINAL_EXAM_MAX_ATTEMPTS)
  })
})

describe('addresses for search engines', () => {
  it('the sitemap lists every published course', async () => {
    const { default: sitemap } = await import('@/app/sitemap')
    const urls = (await sitemap()).map(e => new URL(e.url).pathname)
    expect(urls).toEqual(expect.arrayContaining(['/courses/relation-client', '/courses/accueil', '/courses/reclamations']))
    expect(new Set(urls).size).toBe(urls.length)
  })

  it('no page inherits the address of the home page', () => {
    // Set in the root layout, a canonical address applies to every page below it.
    expect(read('app/layout.tsx')).not.toMatch(/canonical:/)
    for (const [file, path] of [
      ['app/page.tsx', '/'], ['app/(public)/courses/page.tsx', '/courses'],
      ['app/(public)/contact/page.tsx', '/contact'], ['app/(public)/about/page.tsx', '/about'],
      ['app/(public)/cgv/page.tsx', '/cgv'], ['app/(public)/terms/page.tsx', '/terms'],
      ['app/(public)/privacy/page.tsx', '/privacy'], ['app/(public)/verify-certificate/page.tsx', '/verify-certificate'],
    ]) expect(read(file), file).toMatch(new RegExp(`canonical:\\s*['"\`]${path}['"\`]`))
  })

  it('account pages have a title and stay out of the results', async () => {
    for (const f of ['login/page', 'forgot-password/layout', 'reset-password/layout']) {
      const src = read(`app/(auth)/${f}.tsx`)
      expect(src, f).toMatch(/title: '[^']+'/)
      expect(src, f).toMatch(/robots: \{ index: false/)
    }
  })
})

describe('the payment page says what to do next', () => {
  const page = read('app/payment/success/page.tsx')

  it('a payment being confirmed: do not pay twice, refresh, write to us', () => {
    expect(page).toContain('Ne payez pas une seconde fois.')
    expect(page).toMatch(/Actualiser/)
    expect(page.match(/href="\/contact"/g)?.length).toBeGreaterThanOrEqual(3)
  })

  it('signing in brings the customer back to the same order', () => {
    expect(page).toMatch(/\/login\?next=\$\{encodeURIComponent\(reference \? `\/payment\/success\?ref=\$\{reference\}`/)
  })
})

describe('small text is readable', () => {
  const lum = (h: string) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
    .map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
    .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0)
  const contrast = (a: string, b: string) => {
    const [x, y] = [lum(a), lum(b)]
    return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05)
  }
  const over = (f: string, b: string, o: number) => '#' + [1, 3, 5]
    .map(i => Math.round(parseInt(f.slice(i, i + 2), 16) * o + parseInt(b.slice(i, i + 2), 16) * (1 - o)).toString(16).padStart(2, '0')).join('')

  it('orange, green and grey text reach 4.5:1 on every ground they are used on', () => {
    const theme = read('tailwind.config.ts')
    const ink = (n: string) => theme.match(new RegExp(`'${n}':\\s*'(#[0-9A-Fa-f]{6})'`))![1]
    for (const [name, tint] of [['secondary-ink', '#E8741E'], ['success-ink', '#16A34A']]) {
      for (const ground of ['#FFFFFF', '#F5F6F8']) {
        expect(contrast(ink(name), ground), `${name} on ${ground}`).toBeGreaterThanOrEqual(4.5)
        expect(contrast(ink(name), over(tint, ground, 0.1)), `${name} on its tint`).toBeGreaterThanOrEqual(4.5)
      }
    }
    const grey = read('app/globals.css').match(/:where\(\.bg-light\)\s*\{ color: (#[0-9a-fA-F]{6})/)![1]
    expect(contrast(grey, '#F5F6F8')).toBeGreaterThanOrEqual(4.5)
  })

  it('a field takes 16px on a phone, so the page does not zoom', () => {
    expect(read('app/globals.css')).toMatch(/@media \(max-width: 767px\) \{\s*input:not[\s\S]*?font-size: 16px/)
  })

  it('the pay button is not white on orange', () => {
    const b = read('components/payment/CheckoutButton.tsx')
    expect(b).toMatch(/bg-secondary text-footer/)
    expect(b).not.toMatch(/text-white/)
  })
})
