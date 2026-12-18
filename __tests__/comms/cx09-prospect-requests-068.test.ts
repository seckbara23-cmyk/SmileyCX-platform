// @vitest-environment node
/**
 * CX-RAPID-09 · ADM-17 — migration 068 against a real Postgres (PGlite), and the contact
 * procedure and the operator's « Renvoyer » running on it.
 *
 * Supabase's default privileges are granted FIRST, so 068's revokes must do the work.
 * The Supabase client is replaced by a thin shim that runs each call in its own
 * transaction as service_role, the role the application uses.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'

const M068 = readFileSync(join(process.cwd(), 'supabase', 'migrations', '068_prospect_requests.sql'), 'utf8')
const PAY = 'cccccccc-0000-4000-8000-000000000001'
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)

const h = vi.hoisted(() => ({
  db: null as unknown as import('@electric-sql/pglite').PGlite,
  sends: [] as { to: string; replyTo: string; data: { reference: string | null } }[],
  receipt: { accepted: true, messageId: 'msg_1' } as { accepted: true; messageId: string } | { accepted: false; code: string },
  audits: [] as Record<string, unknown>[],
  admin: { id: '11111111-1111-4111-8111-111111111111', email: 'owner@example.test' },
}))

async function asRole<T = Record<string, unknown>>(role: string, sql: string, params: unknown[] = []): Promise<T[]> {
  return h.db.transaction(async tx => {
    await tx.query(`set local role ${role}`)
    return (await tx.query<T>(sql, params)).rows
  })
}
const pgErr = (e: unknown) => ({ code: (e as { code?: string }).code ?? null, message: String((e as Error).message) })

/** Just enough of the Supabase client for lib/prospects/store.ts, as service_role. */
function serviceClient() {
  return {
    rpc: async (fn: string, args: Record<string, unknown>) => {
      const names = Object.keys(args)
      const sql = `select public.${fn}(${names.map((n, i) => `${n} => $${i + 1}`).join(', ')}) as r`
      try {
        const rows = await asRole<{ r: unknown }>('service_role', sql,
          names.map(n => (args[n] !== null && typeof args[n] === 'object' ? JSON.stringify(args[n]) : args[n])))
        return { data: rows[0]?.r ?? null, error: null }
      } catch (e) { return { data: null, error: pgErr(e) } }
    },
    from: (table: string) => {
      let cols = '*'; const where: [string, unknown][] = []; let order = ''; let lim = ''
      const run = async () => {
        const sql = `select ${cols} from public.${table}${where.length ? ' where ' + where.map(([c], i) => `${c} = $${i + 1}`).join(' and ') : ''}${order}${lim}`
        try { return { data: await asRole('service_role', sql, where.map(w => w[1])), error: null } }
        catch (e) { return { data: null, error: pgErr(e) } }
      }
      const q = {
        select(c: string) { cols = c; return q },
        eq(c: string, v: unknown) { where.push([c, v]); return q },
        order(c: string, o: { ascending?: boolean } = {}) { order = ` order by ${c} ${o.ascending === false ? 'desc' : 'asc'}`; return q },
        limit(n: number) { lim = ` limit ${Number(n)}`; return q },
        async maybeSingle() { const r = await run(); return r.error ? r : { data: (r.data as unknown[])[0] ?? null, error: null } },
        then(ok: (_v: unknown) => unknown, ko?: (_e: unknown) => unknown) { return run().then(ok, ko) },
      }
      return q
    },
  }
}

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => serviceClient() }))
vi.mock('@/lib/email', () => ({
  sendProspectRequestEmail: async (p: (typeof h.sends)[number]) => { h.sends.push(p); return h.receipt },
}))
vi.mock('@/lib/rate-limit', () => ({ rateLimitDb: async () => ({ success: true, remaining: 1, resetAt: 0 }) }))
vi.mock('@/lib/logger', () => {
  const l = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }
  return { createLogger: () => l, logger: l }
})
vi.mock('@/lib/auth/session', () => ({ requirePlatformAdmin: async () => h.admin }))
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: async (e: Record<string, unknown>) => { h.audits.push(e); return true } }))
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'user-agent': 'test' }) }))
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }))
vi.mock('next/navigation', () => ({ redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { url }) } }))

import { submitProspectRequest, resetProspectDuplicateMemory } from '@/lib/prospects/submit'
import { listProspectRequests } from '@/lib/prospects/store'
import { retryProspectRequest } from '@/app/(admin)/admin/prospects/actions'

const BASE = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
alter default privileges in schema public grant all on tables    to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
create table public.payments (id uuid primary key);
`

const open = (hash: string, kind = 'contact', fields: Record<string, unknown> = { name: 'x' }, windowSeconds = 600) =>
  asRole<{ r: Record<string, unknown> }>('service_role', 'select public.prospect_request_open($1, $2, $3, $4) as r',
    [kind, JSON.stringify(fields), hash, windowSeconds]).then(r => r[0].r)
const finish = (id: unknown, messageId: string | null, code: string | null) =>
  asRole<{ r: boolean }>('service_role', 'select public.prospect_request_finish($1, $2, $3) as r', [id, messageId, code]).then(r => r[0].r)
const row = async (id: unknown) => (await h.db.query<Record<string, unknown>>('select * from public.prospect_requests where id = $1', [id])).rows[0]
async function refused(p: Promise<unknown>, re: RegExp) {
  let msg = ''
  try { await p } catch (e) { msg = (e as Error).message }
  expect(msg, 'expected a refusal').toMatch(re)
}

beforeAll(async () => {
  h.db = new PGlite()
  await h.db.exec(BASE)
  await h.db.exec(M068)
}, 60_000)
afterAll(async () => { await h.db?.close() })
beforeEach(async () => {
  await h.db.exec(`truncate public.prospect_requests, public.manager_notifications, public.payments cascade;
    insert into public.payments (id) values ('${PAY}');`)
  h.sends = []; h.audits = []; h.receipt = { accepted: true, messageId: 'msg_1' }
  resetProspectDuplicateMemory()
})

describe('068 · applies whole, and only service_role reaches it', () => {
  it('anon and authenticated can neither read, write nor call anything', async () => {
    for (const role of ['anon', 'authenticated']) {
      await refused(asRole(role, 'select * from public.prospect_requests'), /permission denied/)
      await refused(asRole(role, `insert into public.prospect_requests (kind, fields, content_hash) values ('contact', '{}', '${HASH_A}')`), /permission denied/)
      await refused(asRole(role, 'select * from public.manager_notifications'), /permission denied/)
      await refused(asRole(role, `select public.prospect_request_open('contact', '{}', '${HASH_A}', 60)`), /permission denied/)
      await refused(asRole(role, `select public.manager_notification_claim('order_completed', '${PAY}')`), /permission denied/)
    }
  })

  it('service_role reads, and writes only through the functions', async () => {
    expect(await asRole('service_role', 'select * from public.prospect_requests')).toEqual([])
    await refused(asRole('service_role', `insert into public.prospect_requests (kind, fields, content_hash) values ('contact', '{}', '${HASH_A}')`), /permission denied/)
    await refused(asRole('service_role', `update public.prospect_requests set attempts = 9`), /permission denied/)
    await refused(asRole('service_role', `delete from public.manager_notifications`), /permission denied/)
  })

  it('RLS is on for both tables', async () => {
    const r = await h.db.query<{ relname: string; relrowsecurity: boolean }>(
      `select relname, relrowsecurity from pg_class where relname in ('prospect_requests', 'manager_notifications') order by relname`)
    expect(r.rows).toEqual([{ relname: 'manager_notifications', relrowsecurity: true }, { relname: 'prospect_requests', relrowsecurity: true }])
  })
})

describe('068 · a request opens once, and its state only moves forward', () => {
  it('an identical request in the window is the same request, not claimed again while pending', async () => {
    const a = await open(HASH_A)
    expect(a).toMatchObject({ status: 'pending', claimed: true, deduplicated: false })
    expect(await open(HASH_A)).toMatchObject({ id: a.id, status: 'pending', claimed: false, deduplicated: true })
    expect(await open(HASH_B)).toMatchObject({ claimed: true, deduplicated: false })
  })

  it('sent: recorded with its id and one attempt, and never re-opened', async () => {
    const a = await open(HASH_A)
    expect(await finish(a.id, 'msg_42', null)).toBe(true)
    expect(await row(a.id)).toMatchObject({ delivery_status: 'sent', provider_message_id: 'msg_42', attempts: 1, last_error_code: null })
    expect(await open(HASH_A)).toMatchObject({ id: a.id, status: 'sent', claimed: false })
    expect(await finish(a.id, 'msg_43', null)).toBe(false)
  })

  it('failed: the code is kept, and the next identical request re-claims the same row', async () => {
    const a = await open(HASH_A)
    await finish(a.id, null, 'provider_validation_error')
    expect(await row(a.id)).toMatchObject({ delivery_status: 'failed', last_error_code: 'provider_validation_error', attempts: 1 })
    expect(await open(HASH_A)).toMatchObject({ id: a.id, status: 'pending', claimed: true, deduplicated: true })
    await finish(a.id, 'msg_2', null)
    expect(await row(a.id)).toMatchObject({ delivery_status: 'sent', attempts: 2, last_error_code: null })
  })

  it('outside the window an identical request is a new one', async () => {
    const a = await open(HASH_A)
    await h.db.query(`update public.prospect_requests set created_at = now() - interval '1 hour' where id = $1`, [a.id])
    expect((await open(HASH_A)).id).not.toBe(a.id)
  })

  it('refuses a malformed outcome, kind, hash or error code', async () => {
    const a = await open(HASH_A)
    await refused(finish(a.id, 'msg', 'code'), /exactly one/)
    await refused(finish(a.id, null, null), /exactly one/)
    await refused(finish(a.id, null, 'Provider said: no'), /check constraint|violates/)
    await refused(open(HASH_A, 'spam'), /unknown kind/)
    await refused(open('nothex'), /invalid content hash/)
  })

  it('a retry claim takes a failed request once, and never a sent one', async () => {
    const a = await open(HASH_A)
    const claim = (id: unknown) => asRole<{ r: unknown }>('service_role', 'select public.prospect_request_claim_retry($1) as r', [id]).then(r => r[0].r)
    expect(await claim(a.id)).toBeNull()                  // pending and fresh
    await finish(a.id, null, 'provider_error')
    expect(await claim(a.id)).toMatchObject({ id: a.id, kind: 'contact' })
    expect(await claim(a.id)).toBeNull()                  // already claimed
    await finish(a.id, 'msg_9', null)
    expect(await claim(a.id)).toBeNull()                  // sent
  })

  it('delivery events land by message id, and an older one never replaces a newer one', async () => {
    const a = await open(HASH_A)
    await finish(a.id, 'msg_ev', null)
    const ev = (e: string, at: string) => asRole<{ r: number }>('service_role',
      'select public.email_delivery_record_event($1, $2, $3) as r', ['msg_ev', e, at]).then(r => r[0].r)
    expect(await ev('delivered', '2026-11-27T10:00:00Z')).toBe(1)
    expect(await ev('delivery_delayed', '2026-11-27T09:00:00Z')).toBe(0)
    expect(await row(a.id)).toMatchObject({ delivery_event: 'delivered' })
    await refused(ev('opened', '2026-11-27T11:00:00Z'), /unknown event/)
  })
})

describe('068 · manager notifications are claimed once per payment and kind', () => {
  it('the second claim is null', async () => {
    const claim = (k: string) => asRole<{ r: string | null }>('service_role', 'select public.manager_notification_claim($1, $2) as r', [k, PAY]).then(r => r[0].r)
    const first = await claim('order_completed')
    expect(first).toMatch(/^[0-9a-f-]{36}$/)
    expect(await claim('order_completed')).toBeNull()
    await refused(claim('marketing'), /unknown kind/)
  })
})

describe('ADM-17 · the contact procedure on 068: stored, sent, recorded', () => {
  const ELAPSED = { form_elapsed_ms: '9000' }
  const QUOTE = { kind: 'quote', name: 'Moussa Sow', email: 'moussa@entreprise.test', company: 'Banque Exemple', headcount: '45',
    courses: 'C1-F1', phone: '+221 77 123 45 67', ...ELAPSED }
  const CTX = { recipient: 'contact@xpclient-academy.com', sender: 'XP <noreply@mail.example.test>', ip: '198.51.100.1' }

  it('stores the request, sends it with its reference, and records the provider id', async () => {
    expect(await submitProspectRequest(QUOTE, CTX)).toEqual({ ok: true })
    const rows = (await h.db.query<Record<string, unknown>>('select * from public.prospect_requests')).rows
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ kind: 'quote', delivery_status: 'sent', provider_message_id: 'msg_1', attempts: 1 })
    expect(rows[0].fields).toMatchObject({ company: 'Banque Exemple', headcount: 45, phone: '+221 77 123 45 67' })
    expect(h.sends[0].data.reference).toBe(rows[0].id)
  })

  it('another server instance does not send an identical request again', async () => {
    await submitProspectRequest(QUOTE, CTX)
    resetProspectDuplicateMemory()               // a different instance: no shared memory
    expect(await submitProspectRequest(QUOTE, CTX)).toEqual({ ok: true })
    expect(h.sends).toHaveLength(1)
  })

  it('a refused send is stored as failed, the visitor is told, and their retry re-sends the same row', async () => {
    h.receipt = { accepted: false, code: 'provider_validation_error' }
    expect((await submitProspectRequest(QUOTE, CTX)).ok).toBe(false)
    h.receipt = { accepted: true, messageId: 'msg_2' }
    expect(await submitProspectRequest(QUOTE, CTX)).toEqual({ ok: true })
    const rows = (await h.db.query<Record<string, unknown>>('select * from public.prospect_requests')).rows
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ delivery_status: 'sent', attempts: 2, provider_message_id: 'msg_2' })
  })

  it('« Renvoyer »: an admin re-sends a failed request once, audited', async () => {
    h.receipt = { accepted: false, code: 'provider_application_error' }
    await submitProspectRequest(QUOTE, CTX)
    const [stored] = (await listProspectRequests())!
    expect(stored).toMatchObject({ status: 'failed', lastErrorCode: 'provider_application_error' })
    expect(stored.request).toMatchObject({ kind: 'quote', company: 'Banque Exemple', headcount: 45 })

    h.receipt = { accepted: true, messageId: 'msg_resent' }
    const fd = new FormData(); fd.set('requestId', stored.id)
    await expect(retryProspectRequest(fd)).rejects.toMatchObject({ url: '/admin/prospects?notice=resent' })
    expect(h.sends).toHaveLength(2)
    expect(h.sends[1]).toMatchObject({ to: 'contact@xpclient-academy.com', replyTo: 'moussa@entreprise.test' })
    expect(h.audits).toHaveLength(1)
    expect(h.audits[0]).toMatchObject({ eventType: 'prospect.request_resent', actorType: 'admin', actorId: h.admin.id, outcome: 'success',
      metadata: { requestId: stored.id, kind: 'quote' } })
    expect(JSON.stringify(h.audits)).not.toContain('moussa')

    // A second click finds nothing to re-send.
    await expect(retryProspectRequest(fd)).rejects.toMatchObject({ url: '/admin/prospects?notice=not_retryable' })
    expect(h.sends).toHaveLength(2)
  })

  it('« Renvoyer » refuses a malformed id before touching anything', async () => {
    const fd = new FormData(); fd.set('requestId', 'nope')
    await expect(retryProspectRequest(fd)).rejects.toMatchObject({ url: '/admin/prospects?notice=invalid' })
    expect(h.audits).toHaveLength(0)
  })
})
