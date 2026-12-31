// @vitest-environment node
/**
 * S2-17 / REM-04 — migration 070 (`lesson_opens`) against a real Postgres (PGlite).
 *
 * The schema below is the minimum 070 touches. Supabase's default privileges
 * are granted FIRST, so 070's revokes must do the work. `has_course_access()`
 * is modelled by a small grant table: the migration's job is to CALL the seam
 * and obey it, which is what these tests check.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PGlite, type Transaction } from '@electric-sql/pglite'

const M070 = readFileSync(join(process.cwd(), 'supabase', 'migrations', '070_lesson_opens.sql'), 'utf8')

const LEARNER  = '11111111-1111-4111-8111-111111111111'
const OUTSIDER = '22222222-2222-4222-8222-222222222222'
const COURSE   = 'aaaaaaaa-0000-4000-8000-000000000001'
const OTHER    = 'aaaaaaaa-0000-4000-8000-000000000002'
const MODULE   = 'bbbbbbbb-0000-4000-8000-000000000001'
const MODULE_O = 'bbbbbbbb-0000-4000-8000-000000000002'
const LESSON_1 = 'cccccccc-0000-4000-8000-000000000001'
const LESSON_2 = 'cccccccc-0000-4000-8000-000000000002'
const LESSON_O = 'cccccccc-0000-4000-8000-000000000003'

const BASE = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
alter default privileges in schema public grant all on tables    to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;
create schema auth;
grant usage on schema auth to anon, authenticated, service_role;
create table auth.users (id uuid primary key);
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant execute on function auth.uid() to anon, authenticated, service_role;
create table public.courses (id uuid primary key);
create table public.modules (id uuid primary key, course_id uuid not null references public.courses(id) on delete cascade);
create table public.lessons (id uuid primary key, module_id uuid not null references public.modules(id) on delete cascade);
create table public.test_access (user_id uuid, course_id uuid);
create function public.course_of_lesson(p_lesson_id uuid) returns uuid
  language sql stable security definer set search_path = public as
  $$ select m.course_id from public.lessons l join public.modules m on m.id = l.module_id where l.id = p_lesson_id $$;
create function public.has_course_access(p_course_id uuid) returns boolean
  language sql stable security definer set search_path = public as
  $$ select p_course_id is not null and exists (
       select 1 from public.test_access a where a.user_id = auth.uid() and a.course_id = p_course_id) $$;
`

/** The rollback written in the migration's header, as SQL. */
const rollbackOf = (sql: string) => {
  const lines = sql.replace(/\r\n/g, '\n').split('\n').map(l => l.replace(/^--\s?/, '').trim())
  const from = lines.findIndex(l => l === 'begin;')
  return lines.slice(from, lines.indexOf('commit;', from) + 1).join('\n')
}

let db: PGlite

/** Run `fn` as a browser role, with `sub` as the signed-in user (or nobody). */
async function as<T>(role: 'anon' | 'authenticated' | 'service_role', sub: string | null, fn: (tx: Transaction) => Promise<T>): Promise<T> {
  return db.transaction(async tx => {
    await tx.query(`select set_config('role', $1, true), set_config('request.jwt.claim.sub', $2, true)`, [role, sub ?? ''])
    return fn(tx)
  })
}
const record = (sub: string | null, lesson: string, pos: number | null = null) =>
  as('authenticated', sub, async tx =>
    (await tx.query<{ r: number | null }>('select public.record_lesson_open($1, $2) as r', [lesson, pos])).rows[0].r)
const row = async (user: string, lesson: string) =>
  (await db.query<Record<string, unknown>>(
    'select * from public.lesson_opens where user_id = $1 and lesson_id = $2', [user, lesson])).rows[0]
async function refused(p: Promise<unknown>, re: RegExp) {
  let msg = ''
  try { await p } catch (e) { msg = (e as Error).message }
  expect(msg, 'expected a refusal').toMatch(re)
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec(BASE)
  await db.exec(M070)
}, 60_000)
afterAll(async () => { await db?.close() })
beforeEach(async () => {
  await db.exec(`
    truncate public.lesson_opens, public.test_access;
    delete from public.lessons; delete from public.modules; delete from public.courses; delete from auth.users;
    insert into auth.users values ('${LEARNER}'), ('${OUTSIDER}');
    insert into public.courses values ('${COURSE}'), ('${OTHER}');
    insert into public.modules values ('${MODULE}', '${COURSE}'), ('${MODULE_O}', '${OTHER}');
    insert into public.lessons values ('${LESSON_1}', '${MODULE}'), ('${LESSON_2}', '${MODULE}'), ('${LESSON_O}', '${MODULE_O}');
    insert into public.test_access values ('${LEARNER}', '${COURSE}');
  `)
})

describe('070 · the shared contract', () => {
  it('has exactly the agreed columns, keys and defaults', async () => {
    const cols = (await db.query<{ column_name: string; data_type: string; is_nullable: string }>(`
      select column_name, data_type, is_nullable from information_schema.columns
       where table_schema = 'public' and table_name = 'lesson_opens' order by ordinal_position`)).rows
    expect(cols.map(c => [c.column_name, c.data_type, c.is_nullable])).toEqual([
      ['user_id', 'uuid', 'NO'], ['lesson_id', 'uuid', 'NO'], ['course_id', 'uuid', 'NO'],
      ['first_opened_at', 'timestamp with time zone', 'NO'], ['last_opened_at', 'timestamp with time zone', 'NO'],
      ['last_position_seconds', 'integer', 'NO'],
    ])
    const pk = (await db.query<{ a: string }>(`
      select string_agg(a.attname, ',' order by array_position(i.indkey, a.attnum)) as a
        from pg_index i join pg_attribute a on a.attrelid = i.indrelid and a.attnum = any(i.indkey)
       where i.indrelid = 'public.lesson_opens'::regclass and i.indisprimary`)).rows[0].a
    expect(pk).toBe('user_id,lesson_id')
  })

  it('refuses a negative position', async () => {
    await refused(db.query(`insert into public.lesson_opens (user_id, lesson_id, course_id, last_position_seconds)
      values ($1, $2, $3, -1)`, [LEARNER, LESSON_1, COURSE]), /check/i)
  })

  it('applies twice without error, and keeps what was recorded', async () => {
    await record(LEARNER, LESSON_1, 62)
    await db.exec(M070)
    expect(await row(LEARNER, LESSON_1)).toMatchObject({ last_position_seconds: 62 })
  })

  it('refuses to run over a table of the same name and another shape', async () => {
    const other = new PGlite()
    try {
      await other.exec(BASE)
      await other.exec('create table public.lesson_opens (user_id uuid, lesson_id uuid, course_id uuid, first_opened_at timestamptz, last_opened_at timestamptz)')
      await refused(other.exec(M070), /070 postflight|last_position_seconds/)
      await other.exec('rollback')
      expect((await other.query(`select 1 from pg_proc where proname = 'record_lesson_open'`)).rows).toHaveLength(0)
    } finally { await other.close() }
  }, 60_000)

  it('its written rollback removes everything it added, and it can be applied again', async () => {
    const other = new PGlite()
    try {
      await other.exec(BASE)
      await other.exec(M070)
      await other.exec(rollbackOf(M070))
      expect((await other.query(`select 1 from pg_class where relname = 'lesson_opens'
        union all select 1 from pg_proc where proname = 'record_lesson_open'`)).rows).toHaveLength(0)
      await other.exec(M070)
    } finally { await other.close() }
  }, 60_000)

  it('cascades with the lesson and the user', async () => {
    await record(LEARNER, LESSON_1)
    await db.query('delete from public.lessons where id = $1', [LESSON_1])
    expect(await row(LEARNER, LESSON_1)).toBeUndefined()
    await record(LEARNER, LESSON_2)
    await db.query('delete from auth.users where id = $1', [LEARNER])
    expect(await row(LEARNER, LESSON_2)).toBeUndefined()
  })
})

describe('070 · record_lesson_open, the only learner write path', () => {
  it('a first opening creates the row, derives the course, and returns 0', async () => {
    expect(await record(LEARNER, LESSON_1)).toBe(0)
    expect(await row(LEARNER, LESSON_1)).toMatchObject({ course_id: COURSE, last_position_seconds: 0 })
  })

  it('a position save updates the position only, and returns the previous one', async () => {
    await record(LEARNER, LESSON_1)
    await db.query(`update public.lesson_opens set last_opened_at = '2026-01-01' where lesson_id = $1`, [LESSON_1])
    expect(await record(LEARNER, LESSON_1, 62)).toBe(0)
    const r = await row(LEARNER, LESSON_1)
    expect(r.last_position_seconds).toBe(62)
    // A late save from the lesson just left must not move the resume point.
    expect(new Date(r.last_opened_at as string).toISOString()).toBe('2026-01-01T00:00:00.000Z')
  })

  it('a re-opening bumps last_opened_at, KEEPS the position, and returns it to resume', async () => {
    await record(LEARNER, LESSON_1)
    await record(LEARNER, LESSON_1, 62)
    await db.query(`update public.lesson_opens set last_opened_at = '2026-01-01', first_opened_at = '2026-01-01' where lesson_id = $1`, [LESSON_1])
    expect(await record(LEARNER, LESSON_1)).toBe(62)
    const r = await row(LEARNER, LESSON_1)
    expect(r.last_position_seconds).toBe(62)
    expect(new Date(r.last_opened_at as string).getTime()).toBeGreaterThan(Date.parse('2026-06-01'))
    expect(new Date(r.first_opened_at as string).toISOString()).toBe('2026-01-01T00:00:00.000Z')
  })

  it('clamps an absurd position instead of losing the save', async () => {
    await record(LEARNER, LESSON_1, -5)
    expect((await row(LEARNER, LESSON_1)).last_position_seconds).toBe(0)
    await record(LEARNER, LESSON_1, 10_000_000)
    expect((await row(LEARNER, LESSON_1)).last_position_seconds).toBe(86400)
  })

  it('a learner without access to the course writes nothing', async () => {
    expect(await record(LEARNER, LESSON_O)).toBeNull()
    expect(await record(OUTSIDER, LESSON_1, 30)).toBeNull()
    expect((await db.query('select 1 from public.lesson_opens')).rows).toHaveLength(0)
  })

  it('no session, or an unknown lesson, writes nothing', async () => {
    expect(await record(null, LESSON_1)).toBeNull()
    expect(await record(LEARNER, 'cccccccc-0000-4000-8000-0000000000ff')).toBeNull()
    expect((await db.query('select 1 from public.lesson_opens')).rows).toHaveLength(0)
  })

  it('anon cannot execute it', async () => {
    await refused(as('anon', null, tx => tx.query('select public.record_lesson_open($1, null)', [LESSON_1])), /permission denied/)
  })
})

describe('070 · nothing else writes, not even the server key', () => {
  it('service_role reads, and only reads', async () => {
    await record(LEARNER, LESSON_1)
    expect(await as('service_role', null, async tx => (await tx.query('select 1 from public.lesson_opens')).rows)).toHaveLength(1)
    for (const sql of [
      `insert into public.lesson_opens (user_id, lesson_id, course_id) values ('${LEARNER}', '${LESSON_2}', '${COURSE}')`,
      `update public.lesson_opens set first_opened_at = '2020-01-01'`,
      'delete from public.lesson_opens', 'truncate public.lesson_opens',
      `select public.record_lesson_open('${LESSON_1}', null)`,
    ]) await refused(as('service_role', null, tx => tx.query(sql)), /permission denied/)
  })

  it('writes no completion: it touches no other table (source)', () => {
    const code = M070.replace(/--[^\n]*/g, '')
    expect(code).not.toMatch(/lesson_progress|enrollments|certificates|quiz_attempts/)
  })
})

describe('070 · reading', () => {
  it('a learner reads their own rows and nobody else\'s', async () => {
    await record(LEARNER, LESSON_1)
    await db.query(`insert into public.lesson_opens (user_id, lesson_id, course_id) values ($1, $2, $3)`, [OUTSIDER, LESSON_O, OTHER])
    const mine = await as('authenticated', LEARNER, async tx =>
      (await tx.query<{ lesson_id: string }>('select lesson_id from public.lesson_opens')).rows)
    expect(mine.map(r => r.lesson_id)).toEqual([LESSON_1])
  })

  it('no browser role can write the table directly, and anon cannot read it', async () => {
    await refused(as('authenticated', LEARNER, tx => tx.query(
      `insert into public.lesson_opens (user_id, lesson_id, course_id) values ($1, $2, $3)`, [LEARNER, LESSON_1, COURSE])), /permission denied/)
    await record(LEARNER, LESSON_1)
    await refused(as('authenticated', LEARNER, tx => tx.query(
      `update public.lesson_opens set last_position_seconds = 9`)), /permission denied/)
    await refused(as('authenticated', LEARNER, tx => tx.query(`delete from public.lesson_opens`)), /permission denied/)
    await refused(as('anon', null, tx => tx.query('select * from public.lesson_opens')), /permission denied/)
  })

  it('the contract queries answer: first opening and resume point per course', async () => {
    await record(LEARNER, LESSON_1)
    await record(LEARNER, LESSON_2)
    await db.query(`update public.lesson_opens set first_opened_at = '2026-01-01', last_opened_at = '2026-01-02' where lesson_id = $1`, [LESSON_1])
    const first = (await db.query<{ f: string }>(
      'select min(first_opened_at) as f from public.lesson_opens where user_id = $1 and course_id = $2', [LEARNER, COURSE])).rows[0].f
    expect(new Date(first).toISOString()).toBe('2026-01-01T00:00:00.000Z')
    const resume = (await db.query<{ lesson_id: string }>(
      'select lesson_id from public.lesson_opens where user_id = $1 and course_id = $2 order by last_opened_at desc limit 1',
      [LEARNER, COURSE])).rows[0].lesson_id
    expect(resume).toBe(LESSON_2)
  })
})
