// @vitest-environment node
/**
 * CX-RAPID-09 (CER-06 / QUI-13 / CER-01) — the certificate rule and its one
 * issuance path, executed.
 *
 *   * the pure rule: 79 % refused, 80 % accepted, passing_score never lowers
 *     the floor, no exam pass / incomplete lessons / no final exam / no access
 *     mean no certificate, formative quizzes never count;
 *   * the loader: reads the facts on the server, never `requires_final_exam`,
 *     and fails closed;
 *   * the server action: a direct call with a crafted payload meets the same
 *     rule, and double or concurrent requests leave exactly one certificate.
 *
 * The database half (migration 069's trigger and index) is proved against a
 * real Postgres in cx09-069-certificate-eligibility.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  evaluateCertificateEligibility,
  certificateExamThreshold,
  attemptMeetsThreshold,
  CERTIFICATE_MIN_EXAM_PERCENT,
  type CertificateFacts,
} from '@/lib/certificates/eligibility'

vi.mock('server-only', () => ({}))
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }))
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} }) }))

const LEARNER = '11111111-1111-4111-8111-111111111111'
const OTHER   = '22222222-2222-4222-8222-222222222222'
const COURSE  = '33333333-3333-4333-8333-333333333333'
const FREE    = '44444444-4444-4444-8444-444444444444'
const EXAM    = '55555555-5555-4555-8555-555555555555'
const MODQ    = '66666666-6666-4666-8666-666666666666'

// ═══════════════════════════════════════════════════════════════════════════
// THE PURE RULE
// ═══════════════════════════════════════════════════════════════════════════

const facts = (o: Partial<CertificateFacts> = {}): CertificateFacts => ({
  hasAccess: true,
  totalLessons: 19,
  completedLessons: 19,
  finalExam: { id: EXAM, passingScore: 70 },
  attempts: [{ score: 80, maxScore: 100 }],
  ...o,
})

describe('the certificate rule', () => {
  it('the floor is 80 %', () => {
    expect(CERTIFICATE_MIN_EXAM_PERCENT).toBe(80)
  })

  it('79 % is refused and 80 % is accepted, with every lesson done and access held', () => {
    const at79 = evaluateCertificateEligibility(facts({ attempts: [{ score: 79, maxScore: 100 }] }))
    expect(at79.eligible).toBe(false)
    expect(at79.reasons).toEqual(['final_exam_below_threshold'])
    expect(at79.messages[0]).toMatch(/^Examen final non réussi/)
    expect(at79.messages[0]).toContain('79 %')
    expect(at79.messages[0]).toContain('80 % requis')

    const at80 = evaluateCertificateEligibility(facts({ attempts: [{ score: 80, maxScore: 100 }] }))
    expect(at80).toMatchObject({ eligible: true, reasons: [], messages: [], examPassed: true, bestExamPercent: 80 })
  })

  it('passing_score never lowers the floor; above 80 it raises it', () => {
    expect(certificateExamThreshold(70)).toBe(80)    // every final exam in production today
    expect(certificateExamThreshold(null)).toBe(80)
    expect(certificateExamThreshold(Number.NaN)).toBe(80)
    expect(certificateExamThreshold(90)).toBe(90)
    expect(certificateExamThreshold(150)).toBe(100)
    const v = evaluateCertificateEligibility(facts({ finalExam: { id: EXAM, passingScore: 90 }, attempts: [{ score: 85, maxScore: 100 }] }))
    expect(v).toMatchObject({ eligible: false, threshold: 90 })
  })

  it('compares by cross-multiplication: 16/20 passes, 15/20 and 79.99 % do not', () => {
    expect(attemptMeetsThreshold({ score: 16, maxScore: 20 }, 80)).toBe(true)
    expect(attemptMeetsThreshold({ score: 15, maxScore: 20 }, 80)).toBe(false)
    expect(attemptMeetsThreshold({ score: 7999, maxScore: 10000 }, 80)).toBe(false)
    expect(attemptMeetsThreshold({ score: 80, maxScore: 0 }, 80)).toBe(false)
    expect(attemptMeetsThreshold({ score: null, maxScore: 100 }, 80)).toBe(false)
  })

  it('a failing 79.6 % is never displayed as 80 %', () => {
    const v = evaluateCertificateEligibility(facts({ attempts: [{ score: 199, maxScore: 250 }] }))
    expect(v.eligible).toBe(false)
    expect(v.messages[0]).toContain('meilleur score 79 %')
  })

  it('no exam attempt means no certificate — CER-06: 19/19 lessons, no exam', () => {
    const v = evaluateCertificateEligibility(facts({ attempts: [] }))
    expect(v).toMatchObject({ eligible: false, reasons: ['final_exam_not_attempted'], bestExamPercent: null })
    expect(v.messages).toEqual(['Examen final non passé (80 % requis)'])
  })

  it('incomplete lessons mean no certificate, and say how many remain', () => {
    const v = evaluateCertificateEligibility(facts({ completedLessons: 16, attempts: [{ score: 100, maxScore: 100 }] }))
    expect(v).toMatchObject({ eligible: false, reasons: ['lessons_incomplete'], remainingLessons: 3 })
    expect(v.messages).toEqual(['Leçons restantes : 3'])
  })

  it('a course with no lessons cannot be certified', () => {
    expect(evaluateCertificateEligibility(facts({ totalLessons: 0, completedLessons: 0 })).reasons).toEqual(['lessons_incomplete'])
  })

  it('a course without a final exam never issues one (C1-F4), whatever else is true', () => {
    const v = evaluateCertificateEligibility(facts({ finalExam: null, attempts: [{ score: 100, maxScore: 100 }] }))
    expect(v).toMatchObject({ eligible: false, offersCertificate: false, reasons: ['no_certificate_offer'] })
    expect(v.messages).toEqual(['Cette formation ne délivre pas de certificat'])
  })

  it('no current access means no certificate', () => {
    const v = evaluateCertificateEligibility(facts({ hasAccess: false }))
    expect(v.reasons).toEqual(['no_access'])
  })

  it('lists every missing condition at once, in the order to address them', () => {
    const v = evaluateCertificateEligibility(facts({ hasAccess: false, completedLessons: 10, attempts: [{ score: 70, maxScore: 100 }] }))
    expect(v.reasons).toEqual(['no_access', 'lessons_incomplete', 'final_exam_below_threshold'])
    expect(v.messages).toHaveLength(3)
  })

  it('the best attempt counts: a later failure never takes a pass back', () => {
    expect(evaluateCertificateEligibility(facts({ attempts: [{ score: 90, maxScore: 100 }, { score: 0, maxScore: 100 }] })).eligible).toBe(true)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
// AN IN-MEMORY DATABASE, AS POSTGREST SHAPES IT
// ═══════════════════════════════════════════════════════════════════════════

type Row = Record<string, unknown>
const db = vi.hoisted(() => ({
  tables: {} as Record<string, Row[]>,
  queried: [] as string[],
  inserts: 0,
  seq: 0,
  insertError: null as null | { code: string; message: string; details?: string },
  failTable: null as string | null,
  /** A concurrent request's row, committed just as this request inserts. */
  raceWinner: null as Row | null,
}))
const audit = vi.hoisted(() => ({ events: [] as Row[] }))
const access = vi.hoisted(() => ({ value: { allowed: true, userId: '11111111-1111-4111-8111-111111111111', courseId: '' } as Row }))

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      db.queried.push(table)
      const filters: ((r: Row) => boolean)[] = []
      const orders: [string, boolean][] = []
      let limit = Infinity
      let single = false
      let op: 'select' | 'insert' | 'update' = 'select'
      let payload: Row = {}
      const b: Row = {}
      Object.assign(b, {
        select: () => b,
        eq: (c: string, v: unknown) => { filters.push(r => r[c] === v); return b },
        in: (c: string, v: unknown[]) => { filters.push(r => v.includes(r[c])); return b },
        order: (c: string, o?: { ascending?: boolean }) => { orders.push([c, o?.ascending !== false]); return b },
        limit: (n: number) => { limit = n; return b },
        maybeSingle: () => { single = true; return b },
        single: () => { single = true; return b },
        insert: (p: Row) => { op = 'insert'; payload = p; return b },
        update: (p: Row) => { op = 'update'; payload = p; return b },
        then: (ok: (v: unknown) => unknown, ko?: (e: unknown) => unknown) =>
          // A real round trip yields, so concurrent requests interleave.
          new Promise(r => setTimeout(r, 1)).then(() => {
            const rows = (db.tables[table] ??= [])
            if (db.failTable === table) return { data: null, error: { code: '08006', message: 'down' } }
            if (op === 'insert') {
              if (db.raceWinner) {
                rows.push(db.raceWinner); db.raceWinner = null
                return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint' } }
              }
              if (db.insertError) return { data: null, error: db.insertError }
              db.inserts++
              const row = { id: `cert-${++db.seq}`, issued_at: db.seq, status: 'valid', ...payload }
              rows.push(row)
              return { data: row, error: null }
            }
            const hit = rows.filter(r => filters.every(f => f(r)))
            if (op === 'update') { hit.forEach(r => Object.assign(r, payload)); return { data: null, error: null } }
            const sorted = [...hit].sort((x, y) => {
              for (const [c, asc] of orders) {
                if (x[c] === y[c]) continue
                return ((x[c] as number | string) < (y[c] as number | string) ? -1 : 1) * (asc ? 1 : -1)
              }
              return 0
            }).slice(0, limit)
            return single ? { data: sorted[0] ?? null, error: null } : { data: sorted, error: null }
          }).then(ok, ko),
      })
      return b
    },
  }),
}))
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: async (e: Row) => { audit.events.push(e); return true } }))
vi.mock('@/lib/auth/course-access', () => ({ resolveCourseAccessById: async () => access.value }))

const { resolveCertificateEligibility } = await import('@/lib/learn/assessment')
const { issueCertificate } = await import('@/app/actions/certificates')

/** C1-F2 as the client tested it: 3 lessons here, a final exam at passing_score 70, a module quiz. */
function seed(o: { done?: number; exam?: number[]; modQuiz?: number; withExam?: boolean } = {}) {
  db.tables = {
    modules: [
      { id: 'm1', course_id: COURSE, lessons: [{ id: 'l1' }, { id: 'l2' }] },
      { id: 'm2', course_id: COURSE, lessons: [{ id: 'l3' }] },
      { id: 'mf', course_id: FREE, lessons: [{ id: 'lf' }] },
    ],
    quizzes: o.withExam === false ? [] : [{ id: EXAM, course_id: COURSE, passing_score: 70, created_at: 1 }],
    lesson_progress: ['l1', 'l2', 'l3', 'lf'].slice(0, o.done ?? 3).concat(o.done === undefined ? ['lf'] : [])
      .map(l => ({ user_id: LEARNER, lesson_id: l, is_completed: true })),
    quiz_attempts: [
      ...(o.exam ?? []).map(s => ({ user_id: LEARNER, quiz_id: EXAM, score: s, max_score: 100 })),
      ...(o.modQuiz === undefined ? [] : [{ user_id: LEARNER, quiz_id: MODQ, score: o.modQuiz, max_score: 100 }]),
    ],
    certificates: [],
  }
}

beforeEach(() => {
  db.queried = []; db.inserts = 0; db.seq = 0; db.insertError = null; db.failTable = null; db.raceWinner = null
  audit.events = []
  access.value = { allowed: true, userId: LEARNER, courseId: COURSE }
  seed()
})

const valid = () => (db.tables.certificates ?? []).filter(r => r.status === 'valid')

// ═══════════════════════════════════════════════════════════════════════════
describe('the loader reads the facts on the server', () => {
  it('never consults requires_final_exam: the courses table is not read', async () => {
    seed({ exam: [80] })
    const v = await resolveCertificateEligibility(LEARNER, COURSE, { hasAccess: true })
    expect(v.eligible).toBe(true)
    expect(db.queried).not.toContain('courses')
  })

  it('a formative quiz pass at 100 % is not a final-exam pass', async () => {
    seed({ modQuiz: 100 })
    const v = await resolveCertificateEligibility(LEARNER, COURSE, { hasAccess: true })
    expect(v.reasons).toEqual(['final_exam_not_attempted'])
  })

  it('a failed formative quiz does not block', async () => {
    seed({ exam: [85], modQuiz: 0 })
    expect((await resolveCertificateEligibility(LEARNER, COURSE, { hasAccess: true })).eligible).toBe(true)
  })

  it('a course with no final exam offers no certificate', async () => {
    const v = await resolveCertificateEligibility(LEARNER, FREE, { hasAccess: true })
    expect(v).toMatchObject({ eligible: false, offersCertificate: false })
  })

  it.each(['modules', 'quizzes', 'lesson_progress', 'quiz_attempts'])('a failed read of %s fails closed', async t => {
    seed({ exam: [100] })
    db.failTable = t
    const v = await resolveCertificateEligibility(LEARNER, COURSE, { hasAccess: true })
    expect(v).toMatchObject({ eligible: false, reasons: ['lookup_failed'] })
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('the issuance action: a direct call cannot bypass the rule', () => {
  it('CER-06 replay: every lesson done, no exam — refused, nothing written, refusal audited', async () => {
    const r = await issueCertificate({ courseId: COURSE })
    expect(r).toMatchObject({ ok: false, reasons: ['final_exam_not_attempted'] })
    expect(db.inserts).toBe(0)
    expect(audit.events).toEqual([expect.objectContaining({ eventType: 'certificate.issuance_refused', outcome: 'failure', subjectUserId: LEARNER })])
  })

  it('79 % is refused and 80 % issues', async () => {
    seed({ exam: [79] })
    expect((await issueCertificate({ courseId: COURSE })).ok).toBe(false)
    seed({ exam: [79, 80] })
    const r = await issueCertificate({ courseId: COURSE })
    expect(r).toMatchObject({ ok: true, alreadyIssued: false })
    expect(valid()).toHaveLength(1)
    expect(valid()[0]).toMatchObject({ user_id: LEARNER, course_id: COURSE, status: 'valid' })
    expect(String(valid()[0].certificate_number)).toMatch(/^XPC-\d{4}-\d{6}$/)
    expect(audit.events).toContainEqual(expect.objectContaining({ eventType: 'certificate.issued', outcome: 'success' }))
  })

  it('incomplete lessons are refused even with a perfect exam', async () => {
    seed({ done: 2, exam: [100] })
    const r = await issueCertificate({ courseId: COURSE })
    expect(r).toMatchObject({ ok: false, messages: ['Leçons restantes : 1'] })
    expect(db.inserts).toBe(0)
  })

  it('a course without a final exam is refused', async () => {
    expect(await issueCertificate({ courseId: FREE })).toMatchObject({ ok: false, reasons: ['no_certificate_offer'] })
    expect(db.inserts).toBe(0)
  })

  it('no current access is refused, even with everything earned', async () => {
    seed({ exam: [100] })
    access.value = { allowed: false, reason: 'access_ended', userId: LEARNER, courseId: COURSE }
    expect(await issueCertificate({ courseId: COURSE })).toMatchObject({ ok: false, reasons: ['no_access'] })
    expect(db.inserts).toBe(0)
  })

  it('a signed-out caller is refused before anything is read', async () => {
    access.value = { allowed: false, reason: 'not_authenticated', courseId: COURSE }
    expect((await issueCertificate({ courseId: COURSE })).ok).toBe(false)
    expect(db.queried).toEqual([])
  })

  it('a crafted payload cannot name another learner: the subject is the session\'s', async () => {
    seed({ exam: [100] })
    const r = await issueCertificate({ courseId: COURSE, userId: OTHER, user_id: OTHER, status: 'valid' } as unknown as { courseId: string })
    expect(r.ok).toBe(true)
    expect(valid().map(c => c.user_id)).toEqual([LEARNER])
  })

  it.each([[''], ['not-a-uuid'], [undefined]])('an invalid course id (%s) is refused', async id => {
    expect(await issueCertificate({ courseId: id as string })).toMatchObject({ ok: false, error: 'Données invalides.' })
    expect(db.inserts).toBe(0)
  })

  it('the database rule (069) refusing the insert is reported as a refusal, never as success', async () => {
    seed({ exam: [100] })
    db.insertError = { code: 'P0001', message: 'certificate_not_eligible', details: '["no_access"]' }
    const r = await issueCertificate({ courseId: COURSE })
    expect(r.ok).toBe(false)
    expect(audit.events).toContainEqual(expect.objectContaining({ eventType: 'certificate.issuance_refused', reason: 'database_rule' }))
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('one certificate, whatever the number of requests', () => {
  it('a second request returns the existing certificate and writes nothing', async () => {
    seed({ exam: [100] })
    const first = await issueCertificate({ courseId: COURSE })
    const second = await issueCertificate({ courseId: COURSE })
    expect(second).toMatchObject({ ok: true, alreadyIssued: true })
    if (first.ok && second.ok) expect(second.certificateId).toBe(first.certificateId)
    expect(db.inserts).toBe(1)
  })

  it('an existing certificate is returned even if the rule would refuse today (never revoked, never duplicated)', async () => {
    seed()   // no exam: the rule refuses
    db.tables.certificates.push({ id: 'legacy', user_id: LEARNER, course_id: COURSE, status: 'valid', certificate_number: 'XPC-2026-900001', issued_at: 0 })
    const r = await issueCertificate({ courseId: COURSE })
    expect(r).toMatchObject({ ok: true, alreadyIssued: true, certificateId: 'legacy' })
    expect(db.inserts).toBe(0)
    expect(db.tables.certificates[0].status).toBe('valid')
  })

  it('a double click (concurrent calls on one server) inserts once', async () => {
    seed({ exam: [100] })
    const [a, b, c] = await Promise.all([1, 2, 3].map(() => issueCertificate({ courseId: COURSE })))
    expect(db.inserts).toBe(1)
    expect(valid()).toHaveLength(1)
    for (const r of [a, b, c]) expect(r).toMatchObject({ ok: true, certificateId: valid()[0].id })
  })

  it('concurrent calls on two servers, before 069: one certificate stays valid, the other is marked duplicate', async () => {
    seed({ exam: [100] })
    vi.resetModules()
    const one = await import('@/lib/certificates/issue')
    vi.resetModules()
    const two = await import('@/lib/certificates/issue')
    expect(one.issueCertificateFor).not.toBe(two.issueCertificateFor)
    const [a, b] = await Promise.all([
      one.issueCertificateFor({ userId: LEARNER, courseId: COURSE, hasAccess: true }),
      two.issueCertificateFor({ userId: LEARNER, courseId: COURSE, hasAccess: true }),
    ])
    expect(valid()).toHaveLength(1)
    expect(a.ok && b.ok && a.certificateId === b.certificateId).toBe(true)
    expect(a.ok && a.certificateId).toBe(valid()[0].id)
    const statuses = db.tables.certificates.map(r => r.status).sort()
    expect(statuses).toEqual(db.inserts === 2 ? ['duplicate', 'valid'] : ['valid'])
  })

  it('after 069, a lost race (23505 on the index) returns the winner instead of failing', async () => {
    seed({ exam: [100] })
    db.raceWinner = { id: 'winner', user_id: LEARNER, course_id: COURSE, status: 'valid', certificate_number: 'XPC-2026-111111', issued_at: 0 }
    const r = await issueCertificate({ courseId: COURSE })
    expect(r).toMatchObject({ ok: true, certificateId: 'winner', alreadyIssued: true })
    expect(valid()).toHaveLength(1)
  })
})
