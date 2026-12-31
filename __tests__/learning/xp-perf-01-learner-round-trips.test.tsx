/**
 * XP-PERF-01 — the learner's waits are counted, and the answers do not move.
 *
 * Every Supabase call from a server function is a full network round trip, and
 * a page waits for the SUM of its sequential round trips. These tests run the
 * real dashboard and the real access seam against a fake client whose every
 * call takes the same fixed time, then read how many times the page had to
 * wait in a row. They pin two things together:
 *
 *   1. the number of sequential round trips (the latency), and
 *   2. the decision and the numbers the learner sees (the behaviour).
 *
 * A future change that quietly reintroduces a per-course query or a
 * one-after-the-other read fails here with a number, not a feeling.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactElement } from 'react'
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react'

type Row = Record<string, unknown>

// One fixed delay for every call: the elapsed time divided by it is the number
// of round trips the caller waited for one after the other.
const D = 100

const state = vi.hoisted(() => ({
  pilot: true,
  user: null as Row | null,
  tables: {} as Record<string, Row[]>,
  /** Tables whose read fails. */
  errors: {} as Record<string, { code: string }>,
  calls: [] as { name: string; at: number }[],
}))

function delayed<T>(name: string, value: T): Promise<T> {
  state.calls.push({ name, at: Date.now() })
  return new Promise(resolve => setTimeout(() => resolve(value), D))
}

/** A chainable PostgREST stand-in that honours the filters these paths use. */
function query(table: string, kind: string) {
  const filters: ((r: Row) => boolean)[] = []
  let single = false
  const b: Record<string, unknown> = {}
  const chain = () => b
  Object.assign(b, {
    select: chain,
    order: chain,
    limit: chain,
    eq: (c: string, v: unknown) => { filters.push(r => r[c] === v); return b },
    in: (c: string, v: unknown[]) => { filters.push(r => v.includes(r[c])); return b },
    is: (c: string, v: unknown) => { filters.push(r => (r[c] ?? null) === v); return b },
    single: () => { single = true; return b },
    maybeSingle: () => { single = true; return b },
    then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) => {
      const rows = (state.tables[table] ?? []).filter(r => filters.every(f => f(r)))
      const error = state.errors[table] ?? null
      const data  = error ? null : single ? rows[0] ?? null : rows
      return delayed(`${kind}:${table}`, { data, error }).then(ok, ko)
    },
  })
  return b
}

const client = (kind: string) => ({
  auth: { getUser: () => delayed(`${kind}:auth.getUser`, { data: { user: state.user } }) },
  from: (t: string) => query(t, kind),
})

vi.mock('@/lib/supabase/server', () => ({ createClient: async () => client('session') }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => client('admin') }))
vi.mock('@/lib/pilot', () => ({ get PILOT_MODE() { return state.pilot } }))
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`REDIRECT ${to}`) },
  // The certificate button (CX-RAPID-09) is a client component; rendering it
  // statically needs a router, never used during the render itself.
  useRouter: () => ({ refresh: () => {}, push: () => {} }),
}))
vi.mock('@/app/(platform)/dashboard/ResendVerificationButton', () => ({ default: () => null }))

import DashboardPage from '@/app/(platform)/dashboard/page'
import { resolveCourseAccess, resolveCourseAccessById } from '@/lib/auth/course-access'

/** Run an async server path to completion on the virtual clock. */
async function timed<T>(run: () => Promise<T>): Promise<{ value: T; waits: number; calls: string[] }> {
  state.calls = []
  const start = Date.now()
  const p = run()
  p.catch(() => {}) // observed below; keeps a redirect from being reported as unhandled
  await vi.runAllTimersAsync()
  const value = await p
  return { value, waits: Math.round((Date.now() - start) / D), calls: state.calls.map(c => c.name) }
}

const LEARNER = { id: 'u1', email: 'learner@example.test', email_confirmed_at: '2026-01-01T00:00:00Z' }

function course(id: string, slug: string, modules: { id: string; lessons: string[] }[]) {
  return {
    id, slug, title: `Formation ${slug.toUpperCase()}`,
    modules: modules.map((m, mi) => ({
      id: m.id, order_index: mi + 1,
      lessons: m.lessons.map((l, li) => ({ id: l, title: `Leçon ${l}`, order_index: li + 1 })),
    })),
  }
}

const A = course('cA', 'a', [{ id: 'm1', lessons: ['l1', 'l2'] }, { id: 'm2', lessons: ['l3'] }])
const B = course('cB', 'b', [{ id: 'm3', lessons: ['l4'] }])
const C = course('cC', 'c', [{ id: 'm4', lessons: ['l5'] }])

function seedDashboard(extraCompleted: string[] = []) {
  state.user = LEARNER
  state.errors = {}
  state.tables = {
    profiles: [{ id: 'u1', first_name: 'Awa', email: LEARNER.email, account_status: 'active', platform_role: 'user' }],
    my_course_access: [
      { course_id: 'cA', has_access: true, access_ended: false },
      { course_id: 'cB', has_access: true, access_ended: false },
      { course_id: 'cC', has_access: false, access_ended: true },
    ],
    enrollments: [
      { id: 'eA', user_id: 'u1', course_id: 'cA', enrolled_at: '2026-11-03', courses: A },
      { id: 'eB', user_id: 'u1', course_id: 'cB', enrolled_at: '2026-11-02', courses: B },
      { id: 'eC', user_id: 'u1', course_id: 'cC', enrolled_at: '2026-11-01', courses: C },
    ],
    entitlements: [
      { user_id: 'u1', course_id: 'cA', status: 'ACTIVE', starts_at: '2026-11-01T00:00:00Z', expires_at: '2027-05-01T00:00:00Z', revoked_at: null },
      { user_id: 'u1', course_id: 'cB', status: 'ACTIVE', starts_at: '2026-11-01T00:00:00Z', expires_at: null, revoked_at: null },
    ],
    certificates: [],
    // l9 belongs to no enrolled course: it must never count toward any course.
    lesson_progress: ['l1', 'l2', 'l4', 'l9', ...extraCompleted].map(l => ({ user_id: 'u1', lesson_id: l, is_completed: true })),
    quizzes: [
      { id: 'q-m2', module_id: 'm2', course_id: null },
      { id: 'final-a', module_id: null, course_id: 'cA' },
      { id: 'final-b', module_id: null, course_id: 'cB' },
    ],
    // A real attempt row carries its score (CX-RAPID-09 judges the score).
    quiz_attempts: [{ user_id: 'u1', quiz_id: 'final-b', passed: true, score: 100, max_score: 100 }],
  }
}

const html = async () => {
  const r = await timed(() => DashboardPage())
  return { ...r, html: renderToStaticMarkup(r.value as ReactElement) }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] })
  vi.setSystemTime(new Date('2026-11-20T12:00:00Z'))
  state.pilot = true
})
afterEach(() => vi.useRealTimers())

describe('XP-PERF-01 · dashboard: one wait after the identity check', () => {
  // CX-RAPID-09 updated this block deliberately, for two streams at once. The
  // batch carries the learner's attempts WITH their scores and every course's
  // final exam (service role) for the certificate rule (CER-06), plus the
  // learner's module quizzes for the progress and resume rules (S2-10 / S2-17). All in the same round trip: both modes wait twice.
  it.each([true, false])('pilot=%s: two sequential round trips and eleven calls, whatever the number of courses', async (pilot) => {
    state.pilot = pilot
    seedDashboard()
    const r = await html()
    expect(r.waits).toBe(2)
    expect(r.calls[0]).toBe('session:auth.getUser')
    expect(r.calls).toHaveLength(11)
    expect(r.calls).toContain('admin:entitlements')
    for (const t of ['lesson_progress', 'quizzes', 'quiz_attempts', 'lesson_opens']) {
      expect(r.calls.filter(c => c === `session:${t}`), t).toHaveLength(1)
    }
    expect(r.calls.filter(c => c === 'admin:quizzes')).toHaveLength(1)
  })

  it('pilot mode (CER-06): lessons and module quiz done but no exam pass is not « Terminée », and offers the exam, not « Obtenir »', async () => {
    seedDashboard(['l3'])
    // The module quiz is a step of the journey (S2-13); passed here so the
    // exam is what stands between the learner and the certificate.
    state.tables.quiz_attempts.push({ user_id: 'u1', quiz_id: 'q-m2', passed: true, score: 100, max_score: 100 })
    const { html: page } = await html()
    // A: three lessons done, final-a never attempted.
    expect(page).toContain('href="/learn/a/final-exam"')
    expect(page).toContain('Examen final non passé (80 % requis)')
    // Only B, whose exam was passed at 100 %, offers « Obtenir ». A's card does not.
    const cardA = page.slice(page.indexOf('Formation A'), page.indexOf('Formation B'))
    expect(cardA).toContain('Passer l’examen final')
    expect(cardA).not.toContain('Obtenir')
    expect(page.match(/Obtenir/g)).toHaveLength(1)
  })

  it('CER-06 × S2-10: a stored `passed` on the exam below 80 % is not a pass anywhere on the card', async () => {
    seedDashboard()
    state.tables.quiz_attempts = [{ user_id: 'u1', quiz_id: 'final-b', passed: true, score: 70, max_score: 100 }]
    const { html: page } = await html()
    expect(page).not.toContain('Examen final : réussi')
    expect(page).not.toContain('Formations terminées')
    expect(page).not.toContain('Obtenir')
  })

  it.each([true, false])('pilot=%s: the learner sees the same numbers in both modes', async (pilot) => {
    state.pilot = pilot
    seedDashboard()
    const { html: page } = await html()
    // A: l1 and l2 of three lessons. The stray l9 counts nowhere. The module
    // quiz and the exam are listed beside the figure, not inside it.
    expect(page).toContain('2 / 3 leçons terminées')
    expect(page).toContain('67%')
    expect(page).toContain('Quiz de module : 0 / 1 réussi')
    expect(page).toContain('Examen final : à passer')
    expect(page).toContain('href="/learn/a/m2/l3"')
    // B: its only lesson is done and its exam passed: a finished course.
    expect(page).toContain('Formations terminées')
    expect(page).toContain('1 / 1 leçon terminée')
    expect(page).toContain('Examen final : réussi')
    // C: the ended access is named, not silently dropped.
    expect(page).toContain('Accès terminés')
    expect(page).toContain('Formation C')
    expect(page).toContain('Accès jusqu’au')
    expect(page).toContain('Accès sans limite de durée')
  })

  it('every lesson done but the module quiz pending: the learner is sent to that quiz', async () => {
    seedDashboard(['l3'])
    const { html: page } = await html()
    expect(page).toContain('3 / 3 leçons terminées')
    expect(page).toContain('100%')
    expect(page).toContain('href="/learn/a/m2/quiz"')
    expect(page).toContain('Passer le quiz')
  })

  it('S2-17: « Commencer » follows the module and lesson order, not the order rows arrive in', async () => {
    seedDashboard()
    state.tables.lesson_progress = []
    // The outline arrives module 2 first, lessons reversed: database order.
    const A = state.tables.enrollments[0].courses as { modules: { order_index: number; lessons: unknown[] }[] }
    A.modules = [...A.modules].reverse().map(m => ({ ...m, lessons: [...m.lessons].reverse() }))
    const { html: page } = await html()
    expect(page).toContain('href="/learn/a/m1/l1"')
    expect(page).toContain('Commencer')
  })

  it('S2-17: « Continuer » opens the lesson last left, on any device', async () => {
    seedDashboard()
    state.tables.lesson_progress = [{ user_id: 'u1', lesson_id: 'l1', is_completed: true }]
    state.tables.lesson_opens = [
      { user_id: 'u1', course_id: 'cA', lesson_id: 'l2', last_opened_at: '2026-11-18T08:00:00Z', last_position_seconds: 5 },
      { user_id: 'u1', course_id: 'cA', lesson_id: 'l3', last_opened_at: '2026-11-19T08:00:00Z', last_position_seconds: 62 },
      { user_id: 'u1', course_id: 'cB', lesson_id: 'l4', last_opened_at: '2026-11-20T08:00:00Z', last_position_seconds: 9 },
      { user_id: 'u2', course_id: 'cA', lesson_id: 'l1', last_opened_at: '2026-11-20T09:00:00Z', last_position_seconds: 9 },
    ]
    const { html: page } = await html()
    const cardA = page.slice(page.indexOf('Formation A'), page.indexOf('Formation B'))
    expect(cardA).toContain('href="/learn/a/m2/l3"')
    expect(cardA).toContain('1 / 3 leçons terminées')
  })

  it('S2-17: without migration 070, or when openings cannot be read, the page is byte for byte the ordered one', async () => {
    seedDashboard()
    const { html: before } = await html()
    for (const code of ['PGRST205', '42P01', '57014']) {
      seedDashboard()
      state.errors = { lesson_opens: { code } }
      const r = await html()
      expect(r.html, code).toBe(before)
      expect(r.waits, code).toBe(2)
    }
    expect(before).toContain('href="/learn/a/m2/l3"')
  })

  it('an anonymous caller is sent to sign in after a single round trip', async () => {
    seedDashboard()
    state.user = null
    await expect(timed(() => DashboardPage())).rejects.toThrow('REDIRECT /login?next=/dashboard')
    expect(state.calls.map(c => c.name)).toEqual(['session:auth.getUser'])
  })
})

describe('XP-PERF-01 · access seam: same answers, fewer waits', () => {
  const seed = (opts: { user?: Row | null; profile?: Row | null; access?: Row | null }) => {
    state.errors = {}
    state.user = opts.user === undefined ? LEARNER : opts.user
    state.tables = {
      courses: [{ id: 'cA', slug: 'a' }],
      profiles: opts.profile === null ? [] : [{ id: 'u1', platform_role: 'user', account_status: 'active', ...(opts.profile ?? {}) }],
      my_course_access: opts.access === null ? [] : [{ course_id: 'cA', has_access: true, access_ended: false, ...(opts.access ?? {}) }],
    }
  }

  it.each([
    ['anonymous',                       { user: null },                                         { allowed: false, reason: 'not_authenticated' }],
    ['email not confirmed',             { user: { ...LEARNER, email_confirmed_at: null } },     { allowed: false, reason: 'email_unverified' }],
    ['platform admin, no access row',   { profile: { platform_role: 'super_admin' }, access: null }, { allowed: true }],
    ['suspended, even with access',     { profile: { account_status: 'suspended' } },          { allowed: false, reason: 'account_inactive' }],
    ['entitled',                        {},                                                     { allowed: true }],
    ['access ended',                    { access: { has_access: false, access_ended: true } },  { allowed: false, reason: 'access_ended' }],
    ['never entitled',                  { access: null },                                       { allowed: false, reason: 'not_entitled' }],
    ['no profile row, entitled',        { profile: null },                                      { allowed: true }],
  ] as const)('%s', async (_label, opts, expected) => {
    seed(opts as Parameters<typeof seed>[0])
    const { value, waits } = await timed(() => resolveCourseAccessById('cA'))
    expect(value).toMatchObject({ ...expected, courseId: 'cA' })
    if (!('reason' in expected)) expect(value.reason).toBeUndefined()
    expect(waits).toBeLessThanOrEqual(2)
  })

  it('an entitled learner costs two sequential round trips, not three', async () => {
    seed({})
    const { waits, calls } = await timed(() => resolveCourseAccessById('cA'))
    expect(waits).toBe(2)
    expect(calls[0]).toBe('session:auth.getUser')
    expect(calls.slice(1).sort()).toEqual(['session:my_course_access', 'session:profiles'])
  })

  it('refusals that need no database read still make none', async () => {
    seed({ user: null })
    expect((await timed(() => resolveCourseAccessById('cA'))).calls).toEqual(['session:auth.getUser'])
    seed({ user: { ...LEARNER, email_confirmed_at: null } })
    expect((await timed(() => resolveCourseAccessById('cA'))).calls).toEqual(['session:auth.getUser'])
  })

  it('by slug: an unknown course is still "not found", and a known one costs three waits', async () => {
    seed({})
    const missing = await timed(() => resolveCourseAccess('nope'))
    expect(missing.value).toEqual({ allowed: false, reason: 'course_not_found' })
    const found = await timed(() => resolveCourseAccess('a'))
    expect(found.value).toMatchObject({ allowed: true, courseId: 'cA', userId: 'u1' })
    expect(found.waits).toBe(3)
  })
})

describe('XP-PERF-01 · lesson player: the outline travels with the decision', () => {
  const src = readFileSync(join(process.cwd(), 'app/(learn)/learn/[courseSlug]/[moduleId]/[lessonId]/page.tsx'), 'utf8')
  const body = src.slice(src.indexOf('const loadCourse = useCallback'), src.indexOf('const loadUserProgress'))

  it('requests the modules before awaiting the access decision', () => {
    const requested = body.indexOf('const modsRequest = supabase')
    const decided   = body.indexOf('const access = await canOpenCourse(course.id)')
    expect(requested).toBeGreaterThan(-1)
    expect(decided).toBeGreaterThan(requested)
  })

  it('still refuses before using them, and still initialises the enrollment only after the decision', () => {
    const decided  = body.indexOf('const access = await canOpenCourse(course.id)')
    const refused  = body.indexOf('if (!access.allowed)')
    const ensured  = body.indexOf('void ensureAcademicEnrollment(course.id)')
    const consumed = body.indexOf('await modsRequest')
    expect(refused).toBeGreaterThan(decided)
    expect(ensured).toBeGreaterThan(refused)
    expect(consumed).toBeGreaterThan(ensured)
  })
})

// ─── The login button stays busy through the redirect ──────────────────────
const auth = vi.hoisted(() => ({ result: { data: {}, error: null as unknown }, settled: 0 }))
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    auth: { signInWithPassword: async () => { auth.settled++; return auth.result } },
  }),
}))
import LoginForm from '@/app/(auth)/login/LoginForm'

describe('XP-PERF-01 · login: no idle form while the dashboard loads', () => {
  beforeEach(() => {
    vi.useRealTimers()
    auth.settled = 0
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  /** Submit, then wait until the sign-in answer has been fully handled. */
  const submitAndSettle = async () => {
    render(<LoginForm />)
    fireEvent.change(screen.getByLabelText(/email/i), { target: { value: 'learner@example.test' } })
    fireEvent.change(screen.getByLabelText(/mot de passe/i), { target: { value: 'x' } })
    fireEvent.submit(screen.getByRole('button', { name: /se connecter/i }).closest('form')!)
    await waitFor(() => expect(auth.settled).toBe(1))
    // Let the handler run to its end after the answer: the state it leaves is
    // what the learner looks at for the whole dashboard load.
    await act(async () => { await new Promise(r => setTimeout(r, 20)) })
  }

  it('a successful sign-in keeps the button busy until the next page replaces this one', async () => {
    auth.result = { data: {}, error: null }
    await submitAndSettle()
    expect(screen.getByRole('button', { name: /connexion en cours/i })).toBeDisabled()
  })

  it('a failed sign-in releases the button and says why', async () => {
    auth.result = { data: {}, error: { message: 'Invalid login credentials' } }
    await submitAndSettle()
    expect(screen.getByRole('button', { name: /se connecter/i })).toBeEnabled()
    expect(screen.getByText(/Email ou mot de passe incorrect/)).toBeInTheDocument()
  })

  it('a page restored from the back-forward cache is usable again', async () => {
    auth.result = { data: {}, error: null }
    await submitAndSettle()
    expect(screen.getByRole('button', { name: /connexion en cours/i })).toBeDisabled()
    act(() => {
      const e = new Event('pageshow') as Event & { persisted?: boolean }
      Object.defineProperty(e, 'persisted', { value: true })
      window.dispatchEvent(e)
    })
    expect(screen.getByRole('button', { name: /se connecter/i })).toBeEnabled()
  })
})
