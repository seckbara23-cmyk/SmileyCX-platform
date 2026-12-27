// @vitest-environment node
/**
 * CX-RAPID-09 CON-08 and S2-05 — the course page promises only what the course
 * contains, and nobody is told that registration is coming: it is open.
 *
 * CON-08: C1-F4 (free) showed « Quiz par module » and « Certificat inclus »
 * although it has no quiz, no exam and no certificate. The claims now come from
 * `getCourseFeatures` (module quizzes, final exam, certificate).
 * S2-05: « Inscription bientôt disponible » named the wrong thing: registration
 * is open, buying online may not be.
 *
 * Same harness as `cat-02-price-rendering.behaviour.test.ts`: the Server
 * Component is invoked with Supabase mocked and its rendered strings are read.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  includedItems, offersCertificate, NO_CLAIMED_FEATURES, type CourseFeatures,
} from '@/lib/catalogue/course-features'

vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NEXT_NOT_FOUND') } }))

const H = vi.hoisted(() => ({
  course: null as Record<string, unknown> | null,
  user: null as Record<string, unknown> | null,
  features: { moduleQuizzes: false, finalExam: false, certificate: false },
  purchasable: true,
}))

vi.mock('@/lib/catalogue/course-features', async (orig) => ({
  ...(await orig<typeof import('@/lib/catalogue/course-features')>()),
  getCourseFeatures: async () => H.features,
}))
vi.mock('@/lib/payments/providers', async (orig) => ({
  ...(await orig<typeof import('@/lib/payments/providers')>()),
  bictorysCheckoutAvailabilityFor: () => (H.purchasable ? { available: true } : { available: false, blockedBy: 'test' }),
}))

const PUB_MODULES = [{ id: 'mod-1', slug: 'module-1', title: 'Module 1', order_index: 1 }]
const PUB_LESSONS = [
  { id: 'l1', module_id: 'mod-1', slug: 'lecon-1', title: 'Leçon 1', duration_minutes: 10, is_preview: false, order_index: 1 },
  { id: 'l2', module_id: 'mod-1', slug: 'lecon-2', title: 'Leçon 2', duration_minutes: 12, is_preview: false, order_index: 2 },
]

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => {
    const build = (table: string) => {
      const rows = () => {
        if (table === 'courses') return H.course
        if (table === 'profiles') return H.user ? { platform_role: 'user', account_status: 'active' } : null
        if (table === 'my_course_access') return { has_access: false, access_ended: false }
        if (table === 'public_course_modules') return PUB_MODULES
        if (table === 'public_course_lessons') return PUB_LESSONS
        return table === 'enrollments' ? null : []
      }
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'is', 'in', 'order', 'limit', 'gt', 'gte', 'or', 'not']) chain[m] = () => chain
      chain.maybeSingle = async () => ({ data: rows(), error: null })
      chain.single = async () => ({ data: rows(), error: null })
      chain.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: rows(), error: null }).then(res)
      return chain
    }
    return {
      from: build,
      rpc: async () => ({ data: false, error: null }),
      auth: { getUser: async () => ({ data: { user: H.user } }) },
    }
  },
}))

const FREE_C1F4 = {
  id: 'course-free', slug: 'donnez-envie-a-vos-clients-de-revenir', code: 'C1-F4',
  title: 'Donnez envie à vos clients de revenir', description: 'd', level: 'beginner',
  price: 0, currency: 'XOF', is_free: true, duration_hours: 1, cover_url: null, intro_video_url: null,
}
const PAID_C1F1 = {
  ...FREE_C1F4, id: 'course-paid', slug: 'les-fondamentaux-de-l-experience-client', code: 'C1-F1',
  title: 'Les fondamentaux de l’expérience client', price: 9900, is_free: false,
}
const ALL: CourseFeatures = { moduleQuizzes: true, finalExam: true, certificate: true }

function textOf(node: unknown, out: string[] = []): string[] {
  if (node == null || typeof node === 'boolean') return out
  if (typeof node === 'string' || typeof node === 'number') { out.push(String(node)); return out }
  if (Array.isArray(node)) { for (const n of node) textOf(n, out); return out }
  const el = node as { props?: { children?: unknown } }
  if (el.props && 'children' in el.props) textOf(el.props.children, out)
  return out
}
const text = (el: unknown) => textOf(el).join(' ').replace(/[  ]/g, ' ').replace(/\s+/g, ' ')

async function page(course: Record<string, unknown>) {
  H.course = course
  const mod = await import('@/app/(public)/courses/[slug]/page')
  return text(await (mod.default as (p: { params: Promise<{ slug: string }> }) => Promise<unknown>)({
    params: Promise.resolve({ slug: String(course.slug) }),
  }))
}

beforeEach(() => {
  H.user = null
  H.features = { ...NO_CLAIMED_FEATURES }
  H.purchasable = true
})

describe('CON-08 · « Ce qui est inclus » follows each course', () => {
  it('the pure list: quizzes, exam and certificate only when they exist', () => {
    expect(includedItems({ modules: 3, lessons: 8, features: NO_CLAIMED_FEATURES, isFree: true }))
      .toEqual(['3 modules', '8 leçons', 'Accès sur mobile et ordinateur', 'Accès sans limite de durée'])
    expect(includedItems({ modules: 4, lessons: 18, features: ALL, isFree: false }))
      .toEqual(['4 modules', '18 leçons', 'Quiz par module', 'Examen final', 'Certificat de réussite',
        'Accès sur mobile et ordinateur', 'Accès 6 mois'])
    expect(includedItems({ modules: 1, lessons: 1, features: { ...ALL, finalExam: false, certificate: false }, isFree: false }))
      .toEqual(['1 module', '1 leçon', 'Quiz par module', 'Accès sur mobile et ordinateur', 'Accès 6 mois'])
  })

  it('a certificate is offered where the course has a final exam, and not otherwise', () => {
    expect(offersCertificate({ finalExam: true })).toBe(true)
    expect(offersCertificate({ finalExam: false })).toBe(false)
  })

  it('C1-F4, without quiz, exam or certificate: none of the three is promised anywhere on its page', async () => {
    const t = await page(FREE_C1F4)
    expect(t).not.toMatch(/Quiz par module|Examen final|Certificat/)
    expect(t).toContain('Formation gratuite · Compte requis')
    expect(t).toContain('Accès sans limite de durée')
  })

  it('a course with module quizzes, a final exam and a certificate lists all three', async () => {
    H.features = ALL
    const t = await page(PAID_C1F1)
    for (const s of ['Quiz par module', 'Examen final', 'Certificat de réussite', 'Certificat inclus']) expect(t).toContain(s)
  })

  it('quizzes without a final exam: the quizzes are listed, no certificate is promised', async () => {
    H.features = { moduleQuizzes: true, finalExam: false, certificate: false }
    const t = await page(PAID_C1F1)
    expect(t).toContain('Quiz par module')
    expect(t).not.toMatch(/Examen final|Certificat/)
  })

  it('« desktop » is gone: the device line is French', async () => {
    const t = await page(FREE_C1F4)
    expect(t).toContain('Accès sur mobile et ordinateur')
    expect(t).not.toMatch(/desktop/i)
  })
})

describe('CON-08 · the lookup claims nothing when it cannot verify', () => {
  it('without a service-role client (no key), nothing is claimed', async () => {
    vi.resetModules()
    vi.doMock('@/lib/supabase/admin', () => ({ createAdminClient: () => { throw new Error('no key') } }))
    const real = await vi.importActual<typeof import('@/lib/catalogue/course-features')>('@/lib/catalogue/course-features')
    expect(await real.getCourseFeatures('c1')).toEqual(NO_CLAIMED_FEATURES)
    vi.doUnmock('@/lib/supabase/admin')
  })

  it('a failing lookup yields no claimed feature', async () => {
    vi.resetModules()
    const failing: Record<string, unknown> = {}
    failing.select = () => failing
    failing.eq = () => failing
    failing.then = (res: (v: unknown) => unknown) => Promise.resolve({ data: null, error: { message: 'boom' } }).then(res)
    vi.doMock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({ from: () => failing }) }))
    const real = await vi.importActual<typeof import('@/lib/catalogue/course-features')>('@/lib/catalogue/course-features')
    expect(await real.getCourseFeatures('c1')).toEqual(NO_CLAIMED_FEATURES)
    vi.doUnmock('@/lib/supabase/admin')
  }, 20_000)

  it('reads existence only: head counts on quizzes, never a question', async () => {
    vi.resetModules()
    const calls: string[] = []
    const chain = (table: string, result: unknown) => {
      const c: Record<string, unknown> = {}
      c.select = (cols: string, opts?: { head?: boolean }) => { calls.push(`${table}:${cols}:${opts?.head === true}`); return c }
      for (const m of ['eq', 'in', 'is']) c[m] = () => c
      c.then = (res: (v: unknown) => unknown) => Promise.resolve(result).then(res)
      return c
    }
    vi.doMock('@/lib/supabase/admin', () => ({
      createAdminClient: () => ({
        from: (t: string) => t === 'modules'
          ? chain(t, { data: [{ id: 'm1' }, { id: 'm2' }], error: null })
          : chain(t, { count: 1, error: null }),
      }),
    }))
    const real = await vi.importActual<typeof import('@/lib/catalogue/course-features')>('@/lib/catalogue/course-features')
    expect(await real.getCourseFeatures('c1')).toEqual(ALL)
    expect(calls.filter(c => c.startsWith('quizzes'))).toEqual(['quizzes:id:true', 'quizzes:id:true'])
    vi.doUnmock('@/lib/supabase/admin')
  })
})

describe('S2-05 · no « Inscription bientôt disponible »', () => {
  it('checkout closed: a logged-out visitor may create an account and is told that buying online is pending', async () => {
    H.purchasable = false
    const t = await page(PAID_C1F1)
    expect(t).not.toMatch(/Inscription bient[oô]t disponible/)
    expect(t).toContain('Achat en ligne bientôt disponible')
    expect(t).toContain('Créer mon compte')
    expect(t).toContain('9 900')
  })

  it('a logged-out visitor with checkout open sees the price, never a pending registration', async () => {
    const t = await page(PAID_C1F1)
    expect(t).not.toMatch(/bient[oô]t disponible/)
  })

  it('a signed-in learner the checkout does not admit yet is told what is pending: buying online', async () => {
    H.purchasable = false
    H.user = { id: 'u1', email_confirmed_at: '2026-01-01T00:00:00Z' }
    const t = await page(PAID_C1F1)
    expect(t).toContain('Achat en ligne bientôt disponible')
    expect(t).not.toMatch(/Inscription bient[oô]t disponible/)
  })
})
