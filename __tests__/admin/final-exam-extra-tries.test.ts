/**
 * QUI-14 — extra final-exam attempts.
 *
 *   1. The ENFORCEMENT POINT (app/actions/quiz.ts) honours administrator grants
 *      server-side, and degrades to the ratified three when 072 is absent.
 *   2. The ADMIN ACTION (app/actions/admin-support.ts) is admin-only, validated,
 *      rate-limited, passes the session's identity, never deletes, and journals
 *      its refusals (072 journals the grant itself).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const LEARNER = '00000000-0000-4000-8000-000000000001'
const ADMIN   = '00000000-0000-4000-8000-0000000000aa'
const EXAM    = '11111111-1111-4111-8111-111111111111'
const Q1      = '22222222-2222-4222-8222-222222222222'

type Res = { data?: unknown; error: unknown }
const state = {
  kind: 'final_exam' as 'final_exam' | 'formative',
  used: 0 as number | null,
  grants: { data: [], error: null } as Res,
  tables: [] as string[],
  inserts: [] as { table: string; row: Record<string, unknown> }[],
  rpc: { data: { grantId: 'g1', totalExtra: 1 }, error: null } as Res,
  rpcCalls: [] as { name: string; args: Record<string, unknown> }[],
  rateOk: true,
  audits: [] as Record<string, unknown>[],
  adminRefused: false,
}

vi.mock('@/lib/logger', () => ({ createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} }) }))
vi.mock('@/lib/auth/course-access', () => ({
  resolveCourseAccessById: async () => ({ allowed: true, userId: LEARNER, courseId: 'c1' }),
}))
vi.mock('@/lib/learn/assessment', () => ({
  FINAL_EXAM_MAX_ATTEMPTS: 3,
  resolveQuizContext: async () => ({
    context: { quizId: EXAM, courseId: 'c1', kind: state.kind, passingScore: 80 },
    failed: false,
  }),
  countAttempts: async () => state.used,
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      state.tables.push(table)
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'in', 'order', 'limit']) chain[m] = () => chain
      chain.insert = async (row: Record<string, unknown>) => { state.inserts.push({ table, row }); return { error: null } }
      chain.delete = () => { throw new Error(`delete on ${table}`) }
      chain.update = () => { throw new Error(`update on ${table}`) }
      chain.then = (res: (v: unknown) => unknown, rej?: (e: unknown) => unknown) => {
        const out: Res = table === 'quiz_attempt_grants' ? state.grants
          : table === 'quiz_questions'
            ? { data: [{ id: Q1, question_type: 'multiple_choice', correct_answer: 1, drag_match_answers: null, explanation: null }], error: null }
            : { data: [], error: null }
        return Promise.resolve(out).then(res, rej)
      }
      return chain
    },
    rpc: async (name: string, args: Record<string, unknown>) => { state.rpcCalls.push({ name, args }); return state.rpc },
  }),
}))
vi.mock('@/lib/auth/session', () => ({
  requirePlatformAdmin: async () => {
    if (state.adminRefused) throw new Error('NEXT_REDIRECT')
    return { id: ADMIN, email: 'admin@example.test' }
  },
}))
vi.mock('next/headers', () => ({ headers: async () => new Map([['user-agent', 'vitest']]) }))
vi.mock('next/cache', () => ({ revalidatePath: () => {} }))
vi.mock('@/lib/rate-limit', () => ({ rateLimitDb: async () => ({ success: state.rateOk }) }))
vi.mock('@/lib/audit/log', () => ({
  logAuditEvent: async (e: Record<string, unknown>) => { state.audits.push(e); return true },
}))

const { finalExamAllowance, submitQuizAnswers } = await import('@/app/actions/quiz')
const { grantFinalExamAttempts } = await import('@/app/actions/admin-support')

const submit = () => submitQuizAnswers({ quizId: EXAM, moduleId: null, answers: { [Q1]: 1 } })
const attemptInserts = () => state.inserts.filter(i => i.table === 'quiz_attempts')

beforeEach(() => {
  state.kind = 'final_exam'
  state.used = 0
  state.grants = { data: [], error: null }
  state.tables = []
  state.inserts = []
  state.rpc = { data: { grantId: 'g1', totalExtra: 1 }, error: null }
  state.rpcCalls = []
  state.rateOk = true
  state.audits = []
  state.adminRefused = false
})

describe('QUI-14 · the grader honours administrator grants', () => {
  it('without a grant, a fourth attempt is refused with the familiar message and nothing is recorded', async () => {
    state.used = 3
    const r = await submit()
    expect(r.error).toBe('Vous avez utilisé vos 3 tentatives pour cet examen. Contactez-nous pour toute question.')
    expect(r.attemptsRemaining).toBe(0)
    expect(attemptInserts()).toHaveLength(0)
  })

  it('one granted attempt lets the fourth through, and then the budget is spent', async () => {
    state.used = 3
    state.grants = { data: [{ extra_attempts: 1 }], error: null }
    const r = await submit()
    expect(r.error).toBeUndefined()
    expect(r.attemptsUsed).toBe(4)
    expect(r.attemptsRemaining).toBe(0)
    expect(attemptInserts()).toHaveLength(1)
  })

  it('grants add up across decisions', async () => {
    state.used = 4
    state.grants = { data: [{ extra_attempts: 1 }, { extra_attempts: 2 }], error: null }
    const r = await submit()
    expect(r.error).toBeUndefined()
    expect(r.attemptsRemaining).toBe(1)
  })

  it('once the granted attempts are spent too, the refusal names the new total', async () => {
    state.used = 4
    state.grants = { data: [{ extra_attempts: 1 }], error: null }
    const r = await submit()
    expect(r.error).toMatch(/vos 4 tentatives/)
    expect(attemptInserts()).toHaveLength(0)
  })

  it('a grant made before the budget is spent shows in the remaining count', async () => {
    state.used = 1
    state.grants = { data: [{ extra_attempts: 2 }], error: null }
    expect((await submit()).attemptsRemaining).toBe(3)
  })

  it('072 NOT applied (table missing): exactly the old budget of three, no error', async () => {
    state.grants = { data: null, error: { code: 'PGRST205', message: "Could not find the table 'public.quiz_attempt_grants' in the schema cache" } }
    state.used = 2
    const ok = await submit()
    expect(ok.error).toBeUndefined()
    expect(ok.attemptsRemaining).toBe(0)
    state.used = 3
    const refused = await submit()
    expect(refused.error).toMatch(/vos 3 tentatives/)
  })

  it('an unreadable grant never costs a learner the three tries they have', async () => {
    state.grants = { data: null, error: { code: 'XX000', message: 'boom' } }
    state.used = 2
    const r = await submit()
    expect(r.error).toBeUndefined()
    expect(r.attemptsRemaining).toBe(0)
    expect(attemptInserts()).toHaveLength(1)
  })

  it('past the third try, any OTHER grant read failure refuses rather than inventing an attempt', async () => {
    state.used = 3
    state.grants = { data: null, error: { code: 'XX000', message: 'boom' } }
    const r = await submit()
    expect(r.error).toBe('Service indisponible.')
    expect(attemptInserts()).toHaveLength(0)
  })

  it('a formative quiz has no budget and never consults grants', async () => {
    state.kind = 'formative'
    state.used = 99
    const r = await submit()
    expect(r.error).toBeUndefined()
    expect(state.tables).not.toContain('quiz_attempt_grants')
  })
})

describe('QUI-14 · what the exam page is told', () => {
  it('counts the granted tries and those left', async () => {
    state.used = 3
    state.grants = { data: [{ extra_attempts: 2 }], error: null }
    expect(await finalExamAllowance(EXAM)).toEqual({ allowed: 5, remaining: 2 })
  })

  it('072 NOT applied: three, as announced today', async () => {
    state.used = 3
    state.grants = { data: null, error: { code: 'PGRST205' } }
    expect(await finalExamAllowance(EXAM)).toEqual({ allowed: 3, remaining: 0 })
  })

  it('says nothing when it cannot tell, for a formative quiz, or for a bad id', async () => {
    state.grants = { data: null, error: { code: 'XX000' } }
    expect(await finalExamAllowance(EXAM)).toBeNull()
    state.grants = { data: [], error: null }
    state.kind = 'formative'
    expect(await finalExamAllowance(EXAM)).toBeNull()
    expect(await finalExamAllowance('nope')).toBeNull()
  })
})

describe('QUI-14 · the admin action', () => {
  const valid = { userId: LEARNER, quizId: EXAM, extraAttempts: 2, reason: 'Demande par e-mail' }

  it('grants through the database function with the SESSION administrator; the database journals it', async () => {
    const r = await grantFinalExamAttempts({ ...valid, actorId: LEARNER, p_actor_id: LEARNER })
    expect(r.ok).toBe(true)
    expect(r.message).toMatch(/2 tentatives supplémentaires accordées/)
    expect(state.rpcCalls).toEqual([{ name: 'admin_grant_quiz_attempts', args: {
      p_user_id: LEARNER, p_quiz_id: EXAM, p_extra: 2, p_reason: 'Demande par e-mail',
      p_actor_id: ADMIN, p_actor_email: 'admin@example.test', p_ip: 'unknown', p_user_agent: 'vitest',
    } }])
    // One decision, one entry: 072 wrote it with the grant.
    expect(state.audits).toEqual([])
  })

  it('refuses a non-admin before anything else', async () => {
    state.adminRefused = true
    await expect(grantFinalExamAttempts(valid)).rejects.toThrow()
    expect(state.rpcCalls).toHaveLength(0)
    expect(state.audits).toHaveLength(0)
  })

  it.each([
    ['four attempts', { extraAttempts: 4 }],
    ['zero attempts', { extraAttempts: 0 }],
    ['a fractional count', { extraAttempts: 1.5 }],
    ['a short reason', { reason: 'ok' }],
    ['a learner id that is not a uuid', { userId: 'nope' }],
    ['an exam id that is not a uuid', { quizId: "x' or 1=1" }],
  ])('refuses %s without calling the database, and audits the refusal', async (_l, patch) => {
    const r = await grantFinalExamAttempts({ ...valid, ...patch })
    expect(r.ok).toBe(false)
    expect(state.rpcCalls).toHaveLength(0)
    expect(state.audits[0]).toMatchObject({ eventType: 'assessment.attempts_granted', outcome: 'failure' })
  })

  it('is rate limited', async () => {
    state.rateOk = false
    const r = await grantFinalExamAttempts(valid)
    expect(r.ok).toBe(false)
    expect(state.rpcCalls).toHaveLength(0)
  })

  it('072 NOT applied (function missing): says so, changes nothing, audits the failure', async () => {
    state.rpc = { data: null, error: { code: 'PGRST202', message: 'Could not find the function public.admin_grant_quiz_attempts' } }
    const r = await grantFinalExamAttempts(valid)
    expect(r).toEqual({ ok: false, message: expect.stringMatching(/pas encore activé/) })
    expect(state.audits[0]).toMatchObject({ outcome: 'failure', reason: 'not enabled' })
  })

  it('turns a database refusal into words an administrator can act on', async () => {
    state.rpc = { data: null, error: { code: '22023', message: 'attempt_grant_not_final_exam' } }
    const r = await grantFinalExamAttempts(valid)
    expect(r.message).toMatch(/n'est pas un examen final/)
    expect(state.audits[0]).toMatchObject({ outcome: 'failure', reason: 'attempt_grant_not_final_exam' })
  })

  it('a double click is told the decision is already recorded', async () => {
    state.rpc = { data: null, error: { code: '23505', message: 'attempt_grant_duplicate' } }
    const r = await grantFinalExamAttempts(valid)
    expect(r.ok).toBe(false)
    expect(r.message).toMatch(/vient d'être enregistrée/)
  })

  it('never deletes or edits an attempt or a score (source)', () => {
    const src = readFileSync(join(process.cwd(), 'app', 'actions', 'admin-support.ts'), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(src).not.toMatch(/\.delete\(|\.update\(|\.upsert\(/)
    expect(src).not.toMatch(/from\('quiz_attempts'\)/)
    expect(src).toMatch(/requirePlatformAdmin\(\)/)
  })
})
