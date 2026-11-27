/**
 * CX-RAPID-09 customer record — ADM-02 (acceptance evidence), PAI-07 (orders),
 * REM-04 (first opening versus first completion), QUI-14 (exam budget shown).
 *
 * The shaping is tested pure; the loader and the panel against a fake database
 * whose missing tables answer the way PostgREST does, so the "not applied yet"
 * paths are exercised, not assumed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactElement } from 'react'
import {
  orderConsentFromMetadata,
  toOrderRow,
  countOrders,
  ordersByUser,
  toRegistrationAcceptance,
  summariseCourseActivity,
  examBudget,
  formatDateTime,
  type LessonMeta,
} from '@/lib/admin/customer-evidence'

const USER = '00000000-0000-4000-8000-000000000001'
const C1 = 'c1000000-0000-4000-8000-000000000001'
const C2 = 'c2000000-0000-4000-8000-000000000002'
const L1 = 'l1000000-0000-4000-8000-000000000001'
const L2 = 'l2000000-0000-4000-8000-000000000002'
const L3 = 'l3000000-0000-4000-8000-000000000003'
const EXAM = 'e1000000-0000-4000-8000-000000000001'

const LEGAL = { cgu: '1.0', cgv: '1.0', acceptedAt: '2026-11-23T19:35:12.000Z', immediateAccessRequested: true, adultOrGuardianCertified: true }

describe('ADM-02 · the acceptance recorded on an order', () => {
  it('reads date, both versions and the three boxes', () => {
    expect(orderConsentFromMetadata({ provider: 'paytech', legal: LEGAL, checkoutUrl: 'https://x' })).toEqual({
      acceptedAt: '2026-11-23T19:35:12.000Z', cguVersion: '1.0', cgvVersion: '1.0', termsAccepted: true,
      immediateAccessRequested: true, adultOrGuardianCertified: true,
    })
  })

  it('an order without the record says so (null), never a fabricated acceptance', () => {
    expect(orderConsentFromMetadata({ provider: 'paytech' })).toBeNull()
    expect(orderConsentFromMetadata(null)).toBeNull()
    expect(orderConsentFromMetadata({ legal: 'yes' })).toBeNull()
  })

  it('a partial record keeps what it has and marks the rest unknown', () => {
    const c = orderConsentFromMetadata({ legal: { cgu: '1.0', acceptedAt: LEGAL.acceptedAt } })
    expect(c).toMatchObject({ cguVersion: '1.0', cgvVersion: null, termsAccepted: false,
      immediateAccessRequested: null, adultOrGuardianCertified: null })
  })

  it('shows times in Dakar time (GMT), with seconds', () => {
    expect(formatDateTime('2026-11-23T19:35:12.000Z')).toBe('23/11/2026 19:35:12')
    expect(formatDateTime(null)).toBe('—')
    expect(formatDateTime('not a date')).toBe('—')
  })

  it('registration acceptance: document, version, date, and only whether IP/agent were kept', () => {
    const a = toRegistrationAcceptance({ document: 'terms', version: '1.0', accepted_at: LEGAL.acceptedAt, ip: '203.0.113.9', user_agent: 'UA' })
    expect(a).toEqual({ document: 'terms', label: "Conditions générales d'utilisation (CGU)", version: '1.0',
      acceptedAt: LEGAL.acceptedAt, ipRecorded: true, userAgentRecorded: true })
    expect(JSON.stringify(a)).not.toContain('203.0.113.9')
  })
})

describe('PAI-07 · orders per learner', () => {
  it('counts every attempt as an order and separates paid, in flight, closed and refunded', () => {
    expect(countOrders(['completed', 'failed', 'pending', 'processing', 'cancelled', 'refunded', 'expired']))
      .toEqual({ total: 7, completed: 1, inFlight: 2, closed: 3, refunded: 1 })
  })

  it('groups orders by learner', () => {
    const m = ordersByUser([{ user_id: 'a', status: 'completed' }, { user_id: 'a', status: 'failed' }, { user_id: 'b', status: 'pending' }, { status: 'completed' }])
    expect(m.get('a')).toEqual({ total: 2, completed: 1 })
    expect(m.get('b')).toEqual({ total: 1, completed: 0 })
    expect(m.size).toBe(2)
  })

  it('labels a pack order by the pack, a course order by the course', () => {
    const pack = toOrderRow({ id: 'p', reference: 'XP-1', status: 'completed', amount: '37900', currency: 'XOF', pack_id: 'k',
      course_packs: { title: 'Pack Conseiller', code: 'PACK-CONSEILLER' }, metadata: { legal: LEGAL } })
    expect(pack).toMatchObject({ product: 'PACK-CONSEILLER — Pack Conseiller', productKind: 'pack', amount: 37900 })
    const course = toOrderRow({ id: 'c', reference: 'XP-2', status: 'failed', amount: 510, currency: 'XOF', course_id: C1,
      courses: [{ title: 'Accueil', code: 'C1-F1' }], metadata: {} })
    expect(course).toMatchObject({ product: 'C1-F1 — Accueil', productKind: 'course', consent: null })
  })
})

describe('REM-04 · first opening is not first completion', () => {
  const lessons = new Map<string, LessonMeta>([
    [L1, { id: L1, title: 'Introduction', moduleTitle: 'Module 1', courseId: C1 }],
    [L2, { id: L2, title: 'Écoute active', moduleTitle: 'Module 1', courseId: C1 }],
    [L3, { id: L3, title: 'Autre formation', moduleTitle: 'M', courseId: C2 }],
  ])

  it('first opening = min(first_opened_at); resume = latest last_opened_at; completion kept apart', () => {
    const [a] = summariseCourseActivity([C1], [
      { lesson_id: L2, course_id: C1, first_opened_at: '2026-11-24T10:00:00Z', last_opened_at: '2026-11-26T08:00:00Z' },
      { lesson_id: L1, course_id: C1, first_opened_at: '2026-11-23T20:00:00Z', last_opened_at: '2026-11-23T20:05:00Z' },
      { lesson_id: L3, course_id: C2, first_opened_at: '2026-11-01T00:00:00Z', last_opened_at: '2026-11-01T00:00:00Z' },
    ], [{ lesson_id: L2, completed_at: '2026-11-25T09:00:00Z' }, { lesson_id: L3, completed_at: '2026-11-02T00:00:00Z' }], lessons)
    expect(a.firstOpened).toMatchObject({ lessonId: L1, title: 'Introduction', at: '2026-11-23T20:00:00Z' })
    expect(a.lastOpened).toMatchObject({ lessonId: L2, at: '2026-11-26T08:00:00Z' })
    expect(a.openedLessons).toBe(2)
    expect(a.firstCompleted).toMatchObject({ lessonId: L2, at: '2026-11-25T09:00:00Z' })
    expect(a.completedLessons).toBe(1)
  })

  it('no opening and no completion is reported as such, not invented', () => {
    const [a] = summariseCourseActivity([C1], [], [], lessons)
    expect(a).toMatchObject({ firstOpened: null, lastOpened: null, openedLessons: 0, firstCompleted: null, completedLessons: 0 })
  })
})

describe('QUI-14 · the budget shown matches the grader', () => {
  it('is three plus grants', () => {
    expect(examBudget(3, 3, 0)).toEqual({ used: 3, granted: 0, allowed: 3, remaining: 0, exhausted: true })
    expect(examBudget(3, 3, 2)).toEqual({ used: 3, granted: 2, allowed: 5, remaining: 2, exhausted: false })
  })
})

// ── The loader and the panel, against a fake database ───────────────────────

type Res = { data: unknown; error: unknown }
const MISSING_TABLE = { code: 'PGRST205', message: "Could not find the table in the schema cache" }
const db: Record<string, Res> = {}

vi.mock('@/lib/logger', () => ({ createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} }) }))
vi.mock('@/app/actions/admin-support', () => ({ grantFinalExamAttempts: async () => ({ ok: true, message: '' }) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'in', 'order', 'limit']) chain[m] = () => chain
      chain.maybeSingle = async () => db[`${table}:single`] ?? { data: null, error: null }
      chain.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) =>
        Promise.resolve(db[table] ?? { data: [], error: null }).then(res, rej)
      return chain
    },
  }),
}))

const { loadCustomerRecord } = await import('@/lib/admin/customer-record')
const { default: CustomerSupportPanels } = await import('@/app/(admin)/admin/users/[id]/CustomerSupportPanels')

const html = async () => renderToStaticMarkup(await CustomerSupportPanels({ userId: USER }) as ReactElement)

beforeEach(() => {
  for (const k of Object.keys(db)) delete db[k]
  db.payments = { data: [
    { id: 'p1', reference: 'XPA-REF-0001', status: 'completed', amount: 510, currency: 'XOF', created_at: '2026-11-23T19:35:12Z',
      completed_at: '2026-11-23T19:36:40Z', course_id: C1, courses: { title: 'Accueil', code: 'C1-F1' },
      metadata: { provider: 'paytech', checkoutUrl: 'https://paytech.example/x', legal: LEGAL } },
    { id: 'p0', reference: 'XPA-REF-0000', status: 'failed', amount: 510, currency: 'XOF', created_at: '2026-11-23T19:30:00Z',
      course_id: C1, courses: { title: 'Accueil', code: 'C1-F1' }, metadata: { provider: 'paytech' } },
  ], error: null }
  db.legal_acceptances = { data: [
    { document: 'terms', version: '1.0', accepted_at: '2026-11-20T08:00:00Z', ip: '198.51.100.7', user_agent: 'UA' },
    { document: 'privacy', version: '1.0', accepted_at: '2026-11-20T08:00:00Z', ip: '198.51.100.7', user_agent: 'UA' },
  ], error: null }
  db.enrollments = { data: [{ course_id: C1, courses: { title: 'Accueil', code: 'C1-F1' } }], error: null }
  db.lesson_progress = { data: [{ lesson_id: L2, completed_at: '2026-11-25T09:00:00Z' }], error: null }
  db.lessons = { data: [
    { id: L1, title: 'Introduction', modules: { title: 'Module 1', course_id: C1 } },
    { id: L2, title: 'Écoute active', modules: { title: 'Module 1', course_id: C1 } },
  ], error: null }
  db.quizzes = { data: [{ id: EXAM, title: 'Examen final', course_id: C1 }], error: null }
  db.quiz_attempts = { data: [
    { quiz_id: EXAM, score: 40, passed: false, created_at: '2026-11-24T10:00:00Z' },
    { quiz_id: EXAM, score: 55, passed: false, created_at: '2026-11-24T11:00:00Z' },
    { quiz_id: EXAM, score: 70, passed: false, created_at: '2026-11-24T12:00:00Z' },
  ], error: null }
  // Migrations 070 and 072 NOT applied by default.
  db.lesson_opens = { data: null, error: MISSING_TABLE }
  db.quiz_attempt_grants = { data: null, error: MISSING_TABLE }
})

describe('customer record · loader', () => {
  it('without 070 and 072: openings and grants say "not enabled", everything else still loads', async () => {
    const r = await loadCustomerRecord(USER)
    expect(r.activity.state).toBe('not_enabled')
    expect(r.exams.grantsState).toBe('not_enabled')
    expect(r.orders.counts).toMatchObject({ total: 2, completed: 1, closed: 1 })
    expect(r.orders.rows[0].consent?.cguVersion).toBe('1.0')
    expect(r.registration.acceptances).toHaveLength(2)
    expect(r.activity.courses[0].firstCompleted).toMatchObject({ title: 'Écoute active' })
    expect(r.exams.exams[0].budget).toMatchObject({ used: 3, allowed: 3, exhausted: true })
  })

  it('with 070 applied: the first opened lesson per course comes from lesson_opens', async () => {
    db.lesson_opens = { data: [{ lesson_id: L1, course_id: C1, first_opened_at: '2026-11-23T20:00:00Z', last_opened_at: '2026-11-23T20:05:00Z' }], error: null }
    const r = await loadCustomerRecord(USER)
    expect(r.activity.state).toBe('ok')
    expect(r.activity.courses[0].firstOpened).toMatchObject({ title: 'Introduction', at: '2026-11-23T20:00:00Z' })
  })

  it('with 072 applied: the budget includes grants', async () => {
    db.quiz_attempt_grants = { data: [{ quiz_id: EXAM, extra_attempts: 1, reason: 'Demande du 26/11', granted_at: '2026-11-26T09:00:00Z', granted_by_email: 'admin@example.test' }], error: null }
    const r = await loadCustomerRecord(USER)
    expect(r.exams.grantsState).toBe('ok')
    expect(r.exams.exams[0].budget).toMatchObject({ allowed: 4, remaining: 1, exhausted: false })
    expect(r.exams.exams[0].grants[0]).toMatchObject({ extra: 1, reason: 'Demande du 26/11' })
  })

  it('a failing read is "unavailable", never an empty list', async () => {
    db.payments = { data: null, error: { code: '57014', message: 'timeout' } }
    db.lesson_opens = { data: null, error: { code: '57014', message: 'timeout' } }
    const r = await loadCustomerRecord(USER)
    expect(r.orders.state).toBe('unavailable')
    expect(r.activity.state).toBe('unavailable')
  })
})

describe('customer record · panel', () => {
  it('shows each order with its reference, date-time, versions and the three boxes', async () => {
    const out = await html()
    expect(out).toContain('XPA-REF-0001')
    expect(out).toContain('23/11/2026 19:35:12')
    expect(out).toMatch(/CGU version <span[^>]*>1\.0<\/span>/)
    expect(out).toContain('CGU et CGV acceptées')
    expect(out).toContain('Accès immédiat demandé')
    expect(out).toContain('Majeur ou représentant légal')
    expect(out).toContain('Aucune preuve d&#x27;acceptation enregistrée sur cette commande.')
    expect(out).toMatch(/<span class="font-bold">2<\/span> commandes/)
    // The checkout URL is never shown.
    expect(out).not.toContain('paytech.example')
  })

  it('shows the registration acceptances without the IP address', async () => {
    const out = await html()
    expect(out).toContain('Politique de confidentialité')
    expect(out).toContain('20/11/2026 08:00:00')
    expect(out).not.toContain('198.51.100.7')
  })

  it('without 070: « Suivi des ouvertures non activé », and completion still shown apart', async () => {
    const out = await html()
    expect(out).toContain('Suivi des ouvertures non activé.')
    expect(out).toContain('Première leçon terminée')
    expect(out).not.toContain('Première ouverture :')
  })

  it('without 072: no unblock form, and the reason is stated', async () => {
    const out = await html()
    expect(out).toContain('Déblocage des tentatives non activé (migration 072 non appliquée)')
    expect(out).not.toContain('Accorder des tentatives supplémentaires')
    expect(out).toContain('bloqué')
  })

  it('with 072: the unblock form is offered for the exam', async () => {
    db.quiz_attempt_grants = { data: [], error: null }
    const out = await html()
    expect(out).toContain('Accorder des tentatives supplémentaires')
  })
})
