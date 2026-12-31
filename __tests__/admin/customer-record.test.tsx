/**
 * The customer record — first opening apart from first completion (REM-04) and
 * final-exam tries (QUI-14), with and without migrations 070 and 072.
 *
 * The fake database answers a missing table the way PostgREST does, so the
 * « not applied yet » paths are exercised, not assumed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ReactElement } from 'react'
import { examBudget, summariseCourseActivity, type LessonMeta } from '@/lib/admin/customer-evidence'

const USER = '00000000-0000-4000-8000-000000000001'
const [C1, C2, L1, L2, L3, EXAM, SPARE] = ['c1', 'c2', 'l1', 'l2', 'l3', 'exam', 'spare']

type Res = { data: unknown; error: unknown }
const MISSING = { data: null, error: { code: 'PGRST205', message: 'Could not find the table in the schema cache' } }
const TIMEOUT = { data: null, error: { code: '57014', message: 'timeout' } }
const db: Record<string, Res> = {}

vi.mock('@/lib/logger', () => ({ createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} }) }))
vi.mock('@/app/actions/admin-support', () => ({ grantFinalExamAttempts: async () => ({ ok: true, message: '' }) }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    auth: { admin: { getUserById: async () => ({ data: { user: { email_confirmed_at: '2026-11-20T08:00:00Z' } }, error: null }) } },
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'in', 'order', 'limit']) chain[m] = () => chain
      for (const m of ['insert', 'update', 'delete', 'upsert']) chain[m] = () => { throw new Error(`${m} on ${table}`) }
      chain.then = (res: (_v: unknown) => unknown, rej?: (_e: unknown) => unknown) =>
        Promise.resolve(db[table] ?? { data: [], error: null }).then(res, rej)
      return chain
    },
  }),
}))

const { loadCustomerRecord } = await import('@/lib/admin/customer-record')
const { default: CustomerSupportPanels } = await import('@/app/(admin)/admin/users/[id]/CustomerSupportPanels')
const html = async () => renderToStaticMarkup(await CustomerSupportPanels({ userId: USER }) as ReactElement)
const tries = (...scores: number[]) => ({
  data: scores.map((score, i) => ({ quiz_id: EXAM, score, max_score: 100, created_at: `2026-11-24T1${i}:00:00Z` })), error: null,
})
const FORM = 'Accorder des tentatives supplémentaires'

beforeEach(() => {
  for (const k of Object.keys(db)) delete db[k]
  db.payments = { data: [{ id: 'p1', reference: 'REF-1', status: 'completed', amount: 9900, currency: 'XOF', created_at: '2026-11-23T19:35:12Z', course_id: C1, courses: { title: 'Accueil', code: 'C1-F1' }, metadata: {} }], error: null }
  db.enrollments = { data: [{ course_id: C1, courses: { title: 'Accueil', code: 'C1-F1' } }], error: null }
  db.lesson_progress = { data: [{ lesson_id: L2, completed_at: '2026-11-25T09:00:00Z' }], error: null }
  db.lessons = { data: [
    { id: L1, title: 'Introduction', modules: { title: 'Module 1', course_id: C1 } },
    { id: L2, title: 'Écoute active', modules: { title: 'Module 1', course_id: C1 } },
  ], error: null }
  // Two course-scoped quizzes: the exam page serves the first, so only it counts.
  db.quizzes = { data: [
    { id: EXAM, title: 'Examen final', course_id: C1, passing_score: 70 },
    { id: SPARE, title: 'Ancien examen', course_id: C1, passing_score: 70 },
  ], error: null }
  db.quiz_attempts = tries(40, 55, 70)
  db.lesson_opens = MISSING
  db.quiz_attempt_grants = MISSING
})

describe('without migrations 070 and 072', () => {
  it('says neither function is enabled, and everything else still loads', async () => {
    const r = await loadCustomerRecord(USER)
    expect(r.activity.opensState).toBe('not_enabled')
    expect(r.exams.grantsState).toBe('not_enabled')
    expect(r.orders.counts).toMatchObject({ total: 1, completed: 1 })
    expect(r.activity.courses).toMatchObject([{ courseTitle: 'C1-F1 — Accueil', firstOpened: null, firstCompleted: { title: 'Écoute active' } }])
    expect(r.exams.rows).toHaveLength(1)
    expect(r.exams.rows[0].budget).toEqual({ used: 3, granted: 0, allowed: 3, exhausted: true })
  })

  it('the page says so in plain words, offers no form, and names no migration', async () => {
    const out = await html()
    expect(out).toContain('Suivi des ouvertures non activé.')
    expect(out).toContain('la limite reste de 3 tentatives')
    expect(out).toContain('Première leçon terminée')
    expect(out).not.toContain('Première leçon ouverte')
    expect(out).not.toContain(FORM)
    expect(out).not.toMatch(/migration|07[02]/)
  })
})

describe('with migration 070', () => {
  beforeEach(() => {
    db.lesson_opens = { data: [
      { lesson_id: L2, course_id: C1, first_opened_at: '2026-11-24T10:00:00Z', last_opened_at: '2026-11-26T08:00:00Z' },
      { lesson_id: L1, course_id: C1, first_opened_at: '2026-11-23T20:00:00Z', last_opened_at: '2026-11-23T20:05:00Z' },
    ], error: null }
  })

  it('shows the first lesson opened and its date, apart from the first completed', async () => {
    const out = await html()
    expect(out).toMatch(/Première leçon ouverte :.*« Introduction ».*23\/11\/2026 20:00:00.*Dernière leçon ouverte :.*« Écoute active »/s)
    expect(out).toMatch(/Première leçon terminée :.*« Écoute active ».*25\/11\/2026 09:00:00/s)
    expect(out).toContain('ne prouve pas')
  })

  it('names the course of an opening even when the learner is no longer enrolled in it', async () => {
    db.enrollments = { data: [], error: null }
    db.courses = { data: [{ id: C1, title: 'Accueil', code: 'C1-F1' }], error: null }
    const r = await loadCustomerRecord(USER)
    expect(r.activity.courses).toMatchObject([{ courseTitle: 'C1-F1 — Accueil', firstOpened: { title: 'Introduction' } }])
  })
})

describe('with migration 072', () => {
  it('offers the form, and counts what was granted', async () => {
    db.quiz_attempt_grants = { data: [], error: null }
    expect(await html()).toContain(FORM)
    db.quiz_attempt_grants = { data: [
      { quiz_id: EXAM, extra_attempts: 1, reason: 'Panne pendant l’examen', granted_at: '2026-11-26T09:00:00Z', granted_by_email: 'admin@example.test' },
      { quiz_id: SPARE, extra_attempts: 3, reason: 'Autre', granted_at: '2026-11-26T09:00:00Z', granted_by_email: null },
    ], error: null }
    const out = await html()
    expect(out).toContain('3 tentatives sur 4')
    expect(out).toContain('Panne pendant l’examen')
    expect(out).not.toContain('plus aucune tentative')
  })

  it('judges « réussi » as the certificate does: 80 %, whatever the exam’s own mark', async () => {
    db.quiz_attempt_grants = { data: [], error: null }
    db.quiz_attempts = tries(79)
    expect((await loadCustomerRecord(USER)).exams.rows[0].passed).toBe(false)
    db.quiz_attempts = tries(79, 80)
    expect((await loadCustomerRecord(USER)).exams.rows[0].passed).toBe(true)
    expect(await html()).not.toContain(FORM)
  })
})

describe('a failed read is said to be one, never an empty list', () => {
  it.each([
    ['openings', 'lesson_opens', 'Le registre des ouvertures'],
    ['grants', 'quiz_attempt_grants', 'Le registre des tentatives accordées'],
    ['enrollments', 'enrollments', 'Le relevé des leçons'],
    ['attempts', 'quiz_attempts', 'Le relevé des tentatives'],
    ['exams', 'quizzes', 'Le relevé des tentatives'],
    ['completions', 'lesson_progress', 'illisible'],
    ['lessons', 'lessons', 'illisible'],
  ])('%s', async (_l, table, words) => {
    db[table] = TIMEOUT
    const out = await html()
    expect(out).toContain(words)
    expect(out).toContain('REF-1')
    expect(out).not.toContain(FORM)
  })
})

describe('the shaping', () => {
  const lessons = new Map<string, LessonMeta>([
    [L1, { title: 'Introduction', moduleTitle: 'Module 1', courseId: C1 }],
    [L3, { title: 'Autre', moduleTitle: null, courseId: C2 }],
  ])
  it('keeps courses apart and invents nothing', () => {
    const [a, b] = summariseCourseActivity([C1, C2], [
      { lesson_id: L1, course_id: C1, first_opened_at: '2026-11-23T20:00:00Z', last_opened_at: '2026-11-23T20:00:00Z' },
      { lesson_id: L1, course_id: C1, first_opened_at: 'nonsense', last_opened_at: null },
    ], [{ lesson_id: L3, completed_at: '2026-11-02T00:00:00Z' }, { lesson_id: 'gone', completed_at: '2026-11-01T00:00:00Z' }], lessons)
    expect(a).toMatchObject({ firstOpened: { title: 'Introduction' }, openedLessons: 1, firstCompleted: null, completedLessons: 0 })
    expect(b).toMatchObject({ firstOpened: null, lastOpened: null, firstCompleted: { title: 'Autre' }, completedLessons: 1 })
  })
  it('adds grants to the base budget', () => {
    expect(examBudget(3, 3, 2)).toEqual({ used: 3, granted: 2, allowed: 5, exhausted: false })
  })
})
