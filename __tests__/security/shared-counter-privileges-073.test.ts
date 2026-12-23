// @vitest-environment node
/**
 * Migration 073 against a real Postgres (PGlite), and lib/rate-limit.ts running on it.
 *
 * Supabase's default privileges are granted FIRST, so 073's revokes must do the work.
 * Migration 011's table, policy and function are extracted verbatim.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'

const ROOT = process.cwd()
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n')
const M011 = read('supabase/migrations/011_security_fixes.sql')
const M073 = read('supabase/migrations/073_shared_counter_privileges.sql')
const part = (re: RegExp) => { const m = M011.match(re); if (!m) throw new Error(`011 changed: ${re}`); return m[0] }

const BASE = `
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
grant usage on schema public to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
${part(/CREATE TABLE IF NOT EXISTS rate_limits \([\s\S]*?\n\);/)}
ALTER TABLE rate_limits ENABLE ROW LEVEL SECURITY;
${part(/CREATE POLICY "rate_limits_no_user_access"[\s\S]*?;/)}
${part(/CREATE OR REPLACE FUNCTION check_rate_limit\([\s\S]*?\n\$\$;/)}
`
const h = vi.hoisted(() => ({ db: null as unknown as import('@electric-sql/pglite').PGlite }))

async function asRole<T = Record<string, unknown>>(role: string, sql: string, params: unknown[] = []): Promise<T[]> {
  return h.db.transaction(async tx => {
    await tx.query(`set local role ${role}`)
    return (await tx.query<T>(sql, params)).rows
  })
}
const CALL = `select public.check_rate_limit($1, 3, 60000) as r`
const code = (p: Promise<unknown>) => p.then(() => 'allowed', (e: { code?: string }) => e.code)

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    rpc: async (_fn: string, a: { p_key: string; p_limit: number; p_window_ms: number }) => {
      try {
        const rows = await asRole<{ r: unknown }>('service_role', `select public.check_rate_limit($1, $2, $3) as r`, [a.p_key, a.p_limit, a.p_window_ms])
        return { data: rows[0].r, error: null }
      } catch (e) { return { data: null, error: e } }
    },
  }),
}))

beforeEach(async () => { h.db = new PGlite(); await h.db.exec(BASE) }, 60_000)
afterEach(async () => { await h.db.close() })

describe('073 — the shared request counter belongs to the server role', () => {
  it('only service_role reaches the function and the table afterwards', async () => {
    // The defaults really were granted, so what follows is 073's doing.
    expect(await code(asRole('anon', CALL, ['before']))).toBe('allowed')
    await h.db.exec(M073)
    for (const role of ['anon', 'authenticated']) {
      expect(await code(asRole(role, CALL, ['k']))).toBe('42501')
      for (const sql of ['select * from public.rate_limits', `insert into public.rate_limits (key, count, expires_at) values ('x', 1, now())`,
        'update public.rate_limits set count = 0', 'delete from public.rate_limits', 'truncate public.rate_limits']) {
        expect(await code(asRole(role, sql)), `${role}: ${sql}`).toBe('42501')
      }
    }
    expect(await code(asRole('service_role', CALL, ['k']))).toBe('allowed')
  })

  it('keeps every counter, changes nothing else, and can run twice', async () => {
    await asRole('service_role', CALL, ['kept'])
    const state = async () => (await h.db.query(`select (select json_agg(r) from public.rate_limits r) as rows,
      (select prosrc from pg_proc where proname = 'check_rate_limit') as body,
      (select json_agg(polname) from pg_policy where polrelid = 'public.rate_limits'::regclass) as policies`)).rows
    const before = await state()
    await h.db.exec(M073)
    await h.db.exec(M073)
    expect(await state()).toEqual(before)
  })

  it('lib/rate-limit.ts still counts and still refuses past the limit', async () => {
    await h.db.exec(M073)
    const { rateLimitDb } = await import('@/lib/rate-limit')
    const seen = []
    for (let i = 0; i < 4; i++) seen.push((await rateLimitDb('app:key', { limit: 3, windowMs: 60_000 })).success)
    expect(seen).toEqual([true, true, true, false])
    // Read from the database, because the limiter also answers "success" when it cannot count.
    expect((await h.db.query(`select count from public.rate_limits where key = 'app:key'`)).rows).toEqual([{ count: 4 }])
  })

  it.each([
    ['the function is missing', 'drop function public.check_rate_limit(text, integer, bigint)', /objects of migration 011/],
    ['a second signature exists', `create function public.check_rate_limit(p_key text) returns jsonb language sql as $$ select '{}'::jsonb $$`, /more than one signature/],
    ['row level security is off', 'alter table public.rate_limits disable row level security', /row level security is off/],
    ['a browser role inherits the server role', 'grant service_role to authenticated', /authenticated can still execute/],
  ])('refuses and changes nothing when %s', async (_name, setup, message) => {
    await h.db.exec(setup)
    const acl = async () => (await h.db.query(`select relacl::text from pg_class where relname = 'rate_limits'`)).rows
    const before = await acl()
    await expect(h.db.exec(M073)).rejects.toThrow(message)
    await h.db.exec('rollback')
    expect(await acl()).toEqual(before)
  })

  it('no application code calls the counter except through the server client', () => {
    const files: string[] = []
    const walk = (dir: string) => {
      for (const f of readdirSync(join(ROOT, dir))) {
        const p = `${dir}/${f}`
        if (statSync(join(ROOT, p)).isDirectory()) walk(p)
        else if (/\.tsx?$/.test(f)) files.push(p)
      }
    }
    for (const dir of ['app', 'components', 'lib']) walk(dir)
    const callers = files.filter(p => /rpc\(\s*['"]check_rate_limit['"]|from\(\s*['"]rate_limits['"]/.test(read(p)))
    expect(callers.length).toBeGreaterThan(0)
    for (const p of callers) expect(read(p), p).toMatch(/createAdminClient/)
  })
})
