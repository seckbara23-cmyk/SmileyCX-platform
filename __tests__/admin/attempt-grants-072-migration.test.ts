// @vitest-environment node
/**
 * QUI-14 — migration 072 against a real Postgres (PGlite).
 *
 * Minimum schema 072 touches, with Supabase's default privileges granted FIRST,
 * so 072's revokes must do the work. Proves: only an active administrator can
 * grant, only for a final exam, the record cannot be rewritten, browser roles
 * see nothing, quiz_attempts is never touched, and a grant and its audit entry
 * exist together or not at all.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'

const M072 = readFileSync(join(process.cwd(), 'supabase', 'migrations', '072_admin_support.sql'), 'utf8')

const ADMIN     = '11111111-1111-4111-8111-111111111111'
const LEARNER   = '22222222-2222-4222-8222-222222222222'
const SUSPENDED = '33333333-3333-4333-8333-333333333333'
const COURSE    = 'aaaaaaaa-0000-4000-8000-000000000001'
const EXAM      = 'bbbbbbbb-0000-4000-8000-000000000001'
const FORMATIVE = 'bbbbbbbb-0000-4000-8000-000000000002'

let db: PGlite

const BASE = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
alter default privileges in schema public grant all on tables    to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
create schema auth;
create table auth.users (id uuid primary key);
create table public.profiles (id uuid primary key references auth.users(id) on delete cascade,
  platform_role text, account_status text not null default 'active');
create table public.quizzes (id uuid primary key, course_id uuid, module_id uuid, lesson_id uuid);
create table public.quiz_attempts (id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  quiz_id uuid not null references public.quizzes(id) on delete cascade,
  score int not null, passed boolean not null, created_at timestamptz not null default now());
create table public.audit_log (id uuid primary key default gen_random_uuid(), created_at timestamptz not null default now(),
  event_type text not null, actor_type text not null, actor_id uuid, actor_email text, subject_user_id uuid,
  subject_email text, method text, outcome text not null, reason text, ip text, user_agent text, metadata jsonb not null default '{}');
`

/** The rollback written in the migration's header, as SQL. */
const rollbackOf = (sql: string) => {
  const lines = sql.replace(/\r\n/g, '\n').split('\n').map(l => l.replace(/^--\s?/, '').trim())
  const from = lines.findIndex(l => l === 'begin;')
  return lines.slice(from, lines.indexOf('commit;', from) + 1).join('\n')
}

const grant = (o: Partial<{ user: string | null; quiz: string; extra: number | null; reason: string | null; actor: string | null; email: string | null }> = {}) =>
  db.query<{ r: { grantId: string; totalExtra: number } }>(
    'select public.admin_grant_quiz_attempts($1, $2, $3, $4, $5, $6, $7, $8) as r',
    [o.user === undefined ? LEARNER : o.user, o.quiz ?? EXAM, o.extra === undefined ? 1 : o.extra,
     o.reason === undefined ? 'Demande par e-mail' : o.reason,
     o.actor === undefined ? ADMIN : o.actor, o.email === undefined ? 'admin@example.test' : o.email, '192.0.2.1', 'vitest'])

async function refused(p: Promise<unknown>, re: RegExp) {
  let msg = ''
  try { await p } catch (e) { msg = (e as Error).message }
  expect(msg, 'expected a refusal').toMatch(re)
}

const grantCount = async () =>
  Number((await db.query<{ n: number }>('select count(*)::int as n from public.quiz_attempt_grants')).rows[0].n)

beforeAll(async () => {
  db = new PGlite()
  await db.exec(BASE)
  await db.exec(M072)
}, 60_000)
afterAll(async () => { await db?.close() })
beforeEach(async () => {
  // As the owner: the append-only rule refuses TRUNCATE, so clean by cascade.
  await db.exec(`
    delete from auth.users;
    delete from public.quizzes;
    delete from public.audit_log;
    insert into auth.users values ('${ADMIN}'), ('${LEARNER}'), ('${SUSPENDED}');
    insert into public.profiles values ('${ADMIN}', 'super_admin', 'active'), ('${LEARNER}', 'user', 'active'),
      ('${SUSPENDED}', 'super_admin', 'suspended');
    insert into public.quizzes (id, course_id, lesson_id) values ('${EXAM}', '${COURSE}', null), ('${FORMATIVE}', null, gen_random_uuid());
    insert into public.quiz_attempts (user_id, quiz_id, score, passed) values
      ('${LEARNER}', '${EXAM}', 40, false), ('${LEARNER}', '${EXAM}', 55, false), ('${LEARNER}', '${EXAM}', 70, false);
  `)
})

describe('072 · applies whole, and again', () => {
  it('creates the table with RLS on and both append-only triggers', async () => {
    const t = await db.query<{ n: number }>(`select count(*)::int as n from pg_trigger where not tgisinternal and tgname like 'quiz_attempt_grants_no_%'`)
    expect(t.rows[0].n).toBe(2)
    const rls = await db.query<{ r: boolean }>(`select relrowsecurity as r from pg_class where oid = 'public.quiz_attempt_grants'::regclass`)
    expect(rls.rows[0].r).toBe(true)
  })

  it('is idempotent: a second application succeeds and keeps existing grants', async () => {
    await grant({})
    await db.exec(M072)
    expect(await grantCount()).toBe(1)
  })
})

describe('072 · leaves as it came', () => {
  it('its written rollback removes everything it added, and it can be applied again', async () => {
    const other = new PGlite()
    try {
      await other.exec(BASE)
      await other.exec(M072)
      await other.exec(rollbackOf(M072))
      expect((await other.query(`select 1 from pg_class where relname like 'quiz_attempt_grants%'
        union all select 1 from pg_proc where proname in ('admin_grant_quiz_attempts', 'quiz_attempt_grants_append_only')`)).rows).toHaveLength(0)
      await other.exec(M072)
    } finally { await other.close() }
  }, 60_000)
})

describe('072 · admin_grant_quiz_attempts', () => {
  it('records who, what, why for an active administrator and returns the running total', async () => {
    const first = await grant({ extra: 1 })
    expect(first.rows[0].r.totalExtra).toBe(1)
    const second = await grant({ extra: 2, reason: '  Deuxième déblocage validé  ' })
    expect(second.rows[0].r.totalExtra).toBe(3)
    const rows = (await db.query<Record<string, unknown>>('select * from public.quiz_attempt_grants order by granted_at, extra_attempts')).rows
    expect(rows).toHaveLength(2)
    expect(rows[1]).toMatchObject({ user_id: LEARNER, quiz_id: EXAM, extra_attempts: 2, reason: 'Deuxième déblocage validé',
      granted_by: ADMIN, granted_by_email: 'admin@example.test' })
  })

  it('never touches an attempt or a score', async () => {
    const before = (await db.query('select id, score, passed from public.quiz_attempts order by id')).rows
    await grant({ extra: 3 })
    const after = (await db.query('select id, score, passed from public.quiz_attempts order by id')).rows
    expect(after).toEqual(before)
  })

  it.each([
    ['a formative quiz', { quiz: FORMATIVE }, /attempt_grant_not_final_exam/],
    ['an unknown quiz', { quiz: 'cccccccc-0000-4000-8000-000000000009' }, /attempt_grant_quiz_not_found/],
    ['an unknown learner', { user: 'dddddddd-0000-4000-8000-000000000009' }, /attempt_grant_learner_not_found/],
    ['no learner', { user: null }, /attempt_grant_learner_not_found/],
    ['a learner as actor', { actor: LEARNER }, /attempt_grant_actor_not_admin/],
    ['a suspended administrator', { actor: SUSPENDED }, /attempt_grant_actor_not_admin/],
    ['no actor', { actor: null }, /attempt_grant_actor_not_admin/],
    ['zero attempts', { extra: 0 }, /attempt_grant_count_invalid/],
    ['four attempts', { extra: 4 }, /attempt_grant_count_invalid/],
    ['no count', { extra: null }, /attempt_grant_count_invalid/],
    ['no reason', { reason: null }, /attempt_grant_reason_required/],
    ['a blank reason', { reason: '    ' }, /attempt_grant_reason_required/],
    ['a four-letter reason', { reason: 'okay' }, /attempt_grant_reason_required/],
  ])('refuses %s and writes nothing', async (_label, o, re) => {
    await refused(grant(o), re)
    expect(await grantCount()).toBe(0)
  })
})

describe('072 · a grant and its audit entry are one decision', () => {
  const audit = async () => (await db.query<Record<string, unknown>>('select * from public.audit_log order by created_at')).rows

  it('writes who, for whom, why and how many, in the same transaction', async () => {
    const r = (await grant({ extra: 2 })).rows[0].r
    const rows = await audit()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      event_type: 'assessment.attempts_granted', actor_type: 'admin', actor_id: ADMIN, actor_email: 'admin@example.test',
      subject_user_id: LEARNER, method: 'admin_panel', outcome: 'success', reason: 'Demande par e-mail',
      ip: '192.0.2.1', user_agent: 'vitest',
      metadata: { quizId: EXAM, courseId: COURSE, extraAttempts: 2, grantId: r.grantId, totalExtraAttempts: 2 },
    })
  })

  it('no audit entry, no grant: when the journal refuses, nothing is granted', async () => {
    await db.exec(`alter table public.audit_log add constraint closed check (event_type <> 'assessment.attempts_granted')`)
    try {
      await refused(grant({}), /closed/)
      expect(await grantCount()).toBe(0)
    } finally { await db.exec('alter table public.audit_log drop constraint closed') }
  })

  it('the same decision sent twice counts once; another one still counts', async () => {
    await grant({ extra: 1 })
    await refused(grant({ extra: 1 }), /attempt_grant_duplicate/)
    expect(await grantCount()).toBe(1)
    expect(await audit()).toHaveLength(1)
    await grant({ extra: 1, reason: 'Panne pendant l’examen' })
    expect(await grantCount()).toBe(2)
  })

  it('the audit entry outlives the learner', async () => {
    await grant({})
    await db.query('delete from auth.users where id = $1', [LEARNER])
    expect(await audit()).toHaveLength(1)
  })
})

describe('072 · the record cannot be rewritten', () => {
  it('refuses UPDATE even by the owner', async () => {
    await grant({})
    await refused(db.query('update public.quiz_attempt_grants set extra_attempts = 3'), /append-only/)
  })

  it('refuses TRUNCATE even by the owner', async () => {
    await grant({})
    await refused(db.query('truncate public.quiz_attempt_grants'), /append-only/)
    expect(await grantCount()).toBe(1)
  })

  it('still lets a learner account be deleted (the grant follows it, as its attempts do)', async () => {
    await grant({})
    await db.query('delete from auth.users where id = $1', [LEARNER])
    expect(await grantCount()).toBe(0)
  })
})

describe('072 · privileges', () => {
  const priv = async (role: string, what: string) =>
    (await db.query<{ p: boolean }>(`select has_table_privilege($1, 'public.quiz_attempt_grants', $2) as p`, [role, what])).rows[0].p

  it('gives browser roles nothing on the table', async () => {
    for (const role of ['anon', 'authenticated']) {
      for (const what of ['select', 'insert', 'update', 'delete']) expect(await priv(role, what), `${role} ${what}`).toBe(false)
    }
  })

  it('lets service_role read, and only read', async () => {
    expect(await priv('service_role', 'select')).toBe(true)
    for (const what of ['insert', 'update', 'delete', 'truncate']) expect(await priv('service_role', what), what).toBe(false)
  })

  it('lets only service_role execute the grant function', async () => {
    const fn = 'public.admin_grant_quiz_attempts(uuid, uuid, integer, text, uuid, text, text, text)'
    const can = async (role: string) =>
      (await db.query<{ p: boolean }>(`select has_function_privilege($1, $2, 'execute') as p`, [role, fn])).rows[0].p
    expect(await can('anon')).toBe(false)
    expect(await can('authenticated')).toBe(false)
    expect(await can('service_role')).toBe(true)
  })

  it('refuses a direct insert as service_role: writes go through the function', async () => {
    await db.exec('set role service_role')
    let msg = ''
    try {
      await db.query(`insert into public.quiz_attempt_grants (user_id, quiz_id, extra_attempts, reason, granted_by)
        values ($1, $2, 3, 'contournement', $3)`, [LEARNER, EXAM, ADMIN])
    } catch (e) { msg = (e as Error).message } finally { await db.exec('reset role') }
    expect(msg).toMatch(/permission denied/)
  })
})
