// @vitest-environment node
/**
 * CX-BICTORYS-02 — the Bictorys journey against a REAL PostgreSQL engine.
 *
 * ── SIMULATED ─────────────────────────────────────────────────────────────
 *
 * Every Bictorys response in this file is SIMULATED by a stubbed `fetch`, in the shapes
 * and with the behaviour observed in the Bictorys sandbox: a charge id and no transaction
 * id, transactions listed by our reference, several on one link, a pending mobile payment
 * absent from the list. The settlement contract is the one in force; some tests set it to
 * `null` to prove that switching it off completes nothing.
 *
 * ── WHAT IS REAL AND WHAT IS NOT ──────────────────────────────────────────
 *
 * REAL, unmodified, imported from the repository:
 *   * `app/actions/bictorys-checkout.ts`                 startCheckout()
 *   * `app/api/payments/bictorys/webhook/route.ts`       POST
 *   * `app/api/payments/paytech/reconcile/route.ts`      GET (the provider-neutral sweep)
 *   * `app/(admin)/admin/payments/reconcile-actions.ts`  verify / close
 *   * `lib/payments/bictorys/*`, `lib/payments/reconcile-core.ts`, completion, exceptions
 *   * `public.complete_payment()` extracted VERBATIM from 062, migrations 063, 064 and
 *     065 executed WHOLE, the entitlement objects of 037 and the payment constraints of
 *     058/059/060 extracted VERBATIM (the same extraction as
 *     `xp-paytech-ready-01-integration.test.ts`, duplicated here because that file sits
 *     at PGlite's memory limit).
 *
 * MOCKED, and only these: `fetch` (Bictorys and the legacy PayTech status read, no
 * request leaves the process), the two settlement-contract constants, the Supabase
 * HTTP layer (a PostgREST-equivalent shim, one transaction per call with the caller's
 * role set locally), the logger (captured), the admin session guard, `next/headers`,
 * `next/navigation`, `next/cache`, the email sender (captured) and the read-only daily
 * commercial-integrity check.
 *
 * NOT PROVEN: Bictorys' live
 * behaviour, live production state, two-session lock contention (PGlite has one connection, so
 * concurrent handlers interleave at statement granularity).
 */
import { tickedCheckoutConsent } from '@/lib/legal/checkout-consent'
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PGlite, types } from '@electric-sql/pglite'

const ROOT = process.cwd()

// ── fixed identities (harness-only values, never real credentials) ─────────
const PUB = 'bictorys_pk_test_cx02_harness_only'
const SEC = 'bictorys_sk_test_cx02_harness_only'
const WHS = 'bictorys_whsec_test_cx02_harness_only_0123'
const LIVE_PUB = 'bictorys-live-public-harness-only'
const LIVE_SEC = 'bictorys-live-secret-harness-only'
const LIVE_WHS = 'bictorys_whsec_live_cx02_harness_only_0123'
const PT_KEY = 'pk_test_cx02_paytech_harness_only'
const PT_SECRET = 'sk_test_cx02_paytech_harness_only'
const CRON = 'cron-secret-harness-only-0123456789'
const TEST_BASE = 'https://api.test.bictorys.com'
const L1 = '10000000-0000-4000-8000-000000000001'
const L2 = '10000000-0000-4000-8000-000000000002'
const ADM = '10000000-0000-4000-8000-0000000000ad'
const C1 = '20000000-0000-4000-8000-000000000001'   // 45 000 XOF, published
const C2 = '20000000-0000-4000-8000-000000000002'   // 30 000 XOF, published
const C3 = '20000000-0000-4000-8000-000000000003'   // unpublished
const PRICE_C1 = 45_000
const PRICE_C2 = 30_000
const OWNERS = ['owner@example.test', 'second@example.test']
const NOTE = 'Vérifié dans le tableau de bord Bictorys, transaction relue.'

const UNAVAILABLE = "Le paiement en ligne n'est pas disponible actuellement."
const PROVIDER_DOWN = 'Le service de paiement est momentanément indisponible. Veuillez réessayer.'
const ENTITLED = 'Vous avez déjà accès à cette formation.'
const VERIFYING = /Un paiement est déjà en cours de vérification pour cette formation/

/** PayTech's TEST FIXTURE contract, as the PayTech harness injects it. Not a PayTech statement. */
const PAYTECH_FIXTURE_CONTRACT = {
  confirmedBy: 'TEST FIXTURE — not a PayTech statement',
  request: { method: 'GET', path: '/payment/get-status', tokenParam: 'token_payment' },
  successPath: 'success',
  statusPath: 'payment.status',
  paid: ['completed'], failed: ['failed'], cancelled: ['canceled'], pending: ['pending'],
  amountPath: 'payment.amount', currencyPath: 'payment.currency', referencePath: 'payment.ref_command',
} as const

// ── hoisted state shared with the module mocks ─────────────────────────────
vi.setConfig({ testTimeout: 30_000 })

const H = vi.hoisted(() => ({
  makeClient: null as unknown as (_role: 'service_role' | 'authenticated') => unknown,
  user: null as null | { id: string; email: string; email_confirmed_at: string | null },
  logs: [] as { level: string; module: string; args: unknown[] }[],
  /** Fails only the named function, leaving every other call working. */
  rpcFaultFor: null as null | { fn: string; error: Record<string, unknown>; when?: (args: Record<string, unknown>) => boolean },
  denyAdmin: false,
  emails: [] as { to: string; reference: string }[],
  confirmations: [] as { to: string; data: Record<string, unknown> }[],
  /** The Bictorys contract the code under test sees. Every test starts with the one in force. */
  bictorysContract: null as null | Record<string, unknown>,
  bictorysContractInForce: null as null | Record<string, unknown>,
  /** The PayTech contract the code under test sees, for legacy PayTech rows. */
  paytechContract: null as null | Record<string, unknown>,
  /** Every statement any Supabase client ran: proves "no database read" where it matters. */
  dbCalls: 0,
  /** How often the daily commercial integrity check ran. */
  integrityRuns: 0,
}))

vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => H.makeClient('service_role') }))
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => H.makeClient('authenticated') }))
// Read-only, tested elsewhere; it would only add queries to every sweep.
vi.mock('@/lib/catalogue/commercial-integrity', () => ({
  checkCommercialIntegrity: async () => {
    H.integrityRuns += 1
    return { priceChanges: 0, priceChangesOutsideApp: 0, accessLinkMissing: 0, alertsSent: 0 }
  },
}))
vi.mock('@/lib/logger', () => {
  const make = (module: string) => {
    const rec = (level: string) => (...args: unknown[]) => { H.logs.push({ level, module, args }) }
    const l = { info: rec('info'), warn: rec('warn'), error: rec('error'), debug: rec('debug') }
    return { ...l, child: () => l }
  }
  return { createLogger: make, logger: make('root') }
})
vi.mock('@/lib/payments/bictorys/settlement-contract', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>()
  H.bictorysContractInForce = orig.BICTORYS_SETTLEMENT_CONTRACT as Record<string, unknown>
  return { ...orig, get BICTORYS_SETTLEMENT_CONTRACT() { return H.bictorysContract } }
})
vi.mock('@/lib/payments/paytech-settlement-contract', async (importOriginal) => {
  const orig = await importOriginal<Record<string, unknown>>()
  return { ...orig, get PAYTECH_SETTLEMENT_CONTRACT() { return H.paytechContract } }
})
vi.mock('@/lib/auth/session', () => ({
  requirePlatformAdmin: async () => {
    if (H.denyAdmin) throw Object.assign(new Error('NEXT_REDIRECT'), { url: '/login?error=forbidden' })
    return { id: '10000000-0000-4000-8000-0000000000ad', email: 'owner@example.test' }
  },
}))
vi.mock('@/lib/email', () => ({
  sendPaymentExceptionAlert: async (to: string, data: { reference: string }) => {
    H.emails.push({ to, reference: data.reference })
    return { success: true }
  },
  sendPaymentConfirmationEmail: async (to: string, data: Record<string, unknown>) => {
    H.confirmations.push({ to, data })
    return { success: true }
  },
}))
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'user-agent': 'harness' }) }))
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }))
vi.mock('next/navigation', () => ({
  redirect: (url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { url }) },
}))

// ── the database ───────────────────────────────────────────────────────────
let db: PGlite

async function asSuper(text: string, params: unknown[] = []): Promise<any[]> {
  return (await db.query(text, params)).rows as any[]
}

/** One PostgREST-style request: its own transaction, the caller's role set locally. */
async function asRole(role: string, sub: string | null, text: string, params: unknown[] = []): Promise<any[]> {
  H.dbCalls += 1
  return db.transaction(async (tx) => {
    await tx.query(`select set_config('role', $1, true), set_config('request.jwt.claim.sub', $2, true)`, [role, sub ?? ''])
    return (await tx.query(text, params)).rows as any[]
  })
}

function pgError(e: any) {
  return { message: String(e?.message ?? e), details: e?.detail ?? null, hint: e?.hint ?? null, code: e?.code ?? null }
}

const ident = (s: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(s)) throw new Error(`harness: unsupported identifier ${s}`)
  return `"${s}"`
}
const colList = (cols: string) => {
  if (cols.trim() === '*') return '*'
  return cols.split(',').map(c => {
    if (c.includes('(')) throw new Error(`harness: embedded select not supported: ${c}`)
    return ident(c.trim())
  }).join(', ')
}
const param = (v: unknown) => (v !== null && typeof v === 'object' && !Array.isArray(v) ? JSON.stringify(v) : v)

class Query {
  private op: 'select' | 'insert' | 'update' = 'select'
  private cols = '*'
  private returning: string | null = null
  private filters: [string, string, unknown][] = []
  private patch: Record<string, unknown> = {}
  private orderBy: string | null = null
  private asc = true
  private lim: number | null = null
  private off = 0
  private readonly role: string
  private readonly sub: string | null
  private readonly table: string
  constructor(role: string, sub: string | null, table: string) { this.role = role; this.sub = sub; this.table = table }
  select(cols = '*') { if (this.op === 'select') this.cols = cols; else this.returning = cols; return this }
  insert(row: Record<string, unknown>) { this.op = 'insert'; this.patch = row; return this }
  update(p: Record<string, unknown>) { this.op = 'update'; this.patch = p; return this }
  eq(c: string, v: unknown) { this.filters.push(['=', c, v]); return this }
  neq(c: string, v: unknown) { this.filters.push(['<>', c, v]); return this }
  lt(c: string, v: unknown) { this.filters.push(['<', c, v]); return this }
  gt(c: string, v: unknown) { this.filters.push(['>', c, v]); return this }
  in(c: string, v: unknown[]) { this.filters.push(['in', c, v]); return this }
  is(c: string, v: null) {
    if (v !== null) throw new Error('harness: .is() supports null only')
    this.filters.push(['isnull', c, null]); return this
  }
  not(c: string, op: string, v: null) {
    if (op !== 'is' || v !== null) throw new Error('harness: .not() supports is-null only')
    this.filters.push(['notnull', c, null]); return this
  }
  order(c: string, o: { ascending?: boolean } = {}) { this.orderBy = c; this.asc = o.ascending !== false; return this }
  limit(n: number) { this.lim = n; return this }
  range(from: number, to: number) { this.off = from; this.lim = to - from + 1; return this }

  private build(): [string, unknown[]] {
    const params: unknown[] = []
    const p = (v: unknown) => { params.push(param(v)); return `$${params.length}` }
    const where = this.filters.length
      ? ' where ' + this.filters.map(([op, c, v]) =>
          op === 'in' ? `${ident(c)}::text = any(${p(v)}::text[])`
          : op === 'isnull' ? `${ident(c)} is null`
          : op === 'notnull' ? `${ident(c)} is not null`
          : `${ident(c)} ${op} ${p(v)}`).join(' and ')
      : ''
    const t = `public.${ident(this.table)}`
    if (this.op === 'select') {
      let s = `select ${colList(this.cols)} from ${t}${where}`
      if (this.orderBy) s += ` order by ${ident(this.orderBy)} ${this.asc ? 'asc' : 'desc'}`
      if (this.lim !== null) s += ` limit ${Number(this.lim)}`
      if (this.off > 0) s += ` offset ${Number(this.off)}`
      return [s, params]
    }
    const ret = this.returning ? ` returning ${colList(this.returning)}` : ''
    const keys = Object.keys(this.patch)
    if (this.op === 'insert') {
      const vals = keys.map(k => p(this.patch[k]))
      return [`insert into ${t} (${keys.map(ident).join(', ')}) values (${vals.join(', ')})${ret}`, params]
    }
    const sets = keys.map(k => `${ident(k)} = ${p(this.patch[k])}`)
    return [`update ${t} set ${sets.join(', ')}${where}${ret}`, params]
  }
  private async exec(): Promise<{ data: any; error: any }> {
    const [text, params] = this.build()
    try {
      const data = await asRole(this.role, this.sub, text, params)
      return { data, error: null, count: data.length } as { data: any; error: any }
    } catch (e) { return { data: null, error: pgError(e) } }
  }
  async single() {
    const r = await this.exec()
    if (r.error) return r
    return r.data.length === 1 ? { data: r.data[0], error: null }
      : { data: null, error: { code: 'PGRST116', message: `expected 1 row, got ${r.data.length}`, details: null, hint: null } }
  }
  async maybeSingle() {
    const r = await this.exec()
    if (r.error) return r
    if (r.data.length > 1) return { data: null, error: { code: 'PGRST116', message: 'multiple rows', details: null, hint: null } }
    return { data: r.data[0] ?? null, error: null }
  }
  then(onF: (_v: any) => unknown, onR?: (_e: unknown) => unknown) {
    return this.exec()
      .then(r => (this.op !== 'select' && this.returning === null ? { data: null, error: r.error } : r))
      .then(onF, onR)
  }
}

H.makeClient = (role) => {
  const sub = role === 'authenticated' ? H.user?.id ?? null : null
  return {
    auth: { getUser: async () => ({ data: { user: role === 'authenticated' ? H.user : null }, error: null }) },
    from: (table: string) => new Query(role, sub, table),
    rpc: async (fn: string, args: Record<string, unknown>) => {
      if (H.rpcFaultFor?.fn === fn && (H.rpcFaultFor.when?.(args) ?? true)) return { data: null, error: H.rpcFaultFor.error }
      const names = Object.keys(args)
      const text = `select public.${ident(fn)}(${names.map((n, i) => `${ident(n)} => $${i + 1}`).join(', ')}) as r`
      try { return { data: (await asRole(role, sub, text, names.map(n => args[n])))[0]?.r ?? null, error: null } }
      catch (e) { return { data: null, error: pgError(e) } }
    },
  }
}

// ── the schema: migration text where it matters (as in the PayTech harness) ──
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n')
const mig = (f: string) => read(join('supabase', 'migrations', f))
/** A STATEMENT, anchored at column 0, so the commented-out examples never match. */
function take(src: string, re: RegExp, label: string): string {
  const m = new RegExp(`^(?:${re.source})`, 'm').exec(src)
  if (!m) throw new Error(`harness could not extract ${label} — the migration text changed`)
  return m[0]
}
const M011 = mig('011_security_fixes.sql')
const M037 = mig('037_entitlements.sql')
const M058 = mig('058_payment_provider_foundation.sql')
const M059 = mig('059_payment_column_select_security.sql')
const M060 = mig('060_payment_completion_contract.sql')
const M062 = mig('062_atomic_payment_completion.sql')
const M063 = mig('063_payment_state_machine.sql')
const M064 = mig('064_payment_exceptions.sql')
const M065 = mig('065_commercial_offers.sql')

const FROM = {
  rateLimits:        take(M011, /CREATE TABLE IF NOT EXISTS rate_limits \([\s\S]*?\n\);/, '011 rate_limits'),
  checkRateLimit:    take(M011, /CREATE OR REPLACE FUNCTION check_rate_limit\([\s\S]*?\n\$\$;/, '011 check_rate_limit'),
  auditLog:          take(mig('027_identity_hardening.sql'), /create table if not exists public\.audit_log \([\s\S]*?\n\);/, '027 audit_log'),
  entitlementsTable: take(M037, /create table if not exists public\.entitlements \([\s\S]*?\n\);/, '037 entitlements'),
  liveIndex:         take(M037, /create unique index if not exists entitlements_one_live_per_course_idx[\s\S]*?;/, '037 live index'),
  accessible:        take(M037, /create or replace function public\.entitlement_accessible\([\s\S]*?\$\$;/, '037 entitlement_accessible'),
  learnerView:       take(M037, /create or replace view public\.my_course_access as[\s\S]*?group by ent\.course_id;/, '037 my_course_access'),
  hasAccess:         take(M037, /create or replace function public\.has_course_access\(p_course_id uuid\)[\s\S]*?\$\$;/, '037 has_course_access'),
  entRls:            take(M037, /alter table public\.entitlements enable row level security;/, '037 rls'),
  entRevokes:        take(M037, /revoke all on public\.entitlements from public;\nrevoke all on public\.entitlements from anon;\nrevoke all on public\.entitlements from authenticated;/, '037 revokes'),
  viewRevokes:       take(M037, /revoke all on public\.my_course_access from public;[\s\S]*?grant select on public\.my_course_access to authenticated;/, '037 view grants'),
  modeValid:         take(M058, /alter table public\.payments\n  add constraint payments_provider_mode_valid[\s\S]*?;/, '058 mode valid'),
  modeRequired:      take(M058, /alter table public\.payments\n  add constraint payments_provider_mode_required[\s\S]*?;/, '058 mode required'),
  inflight:          take(M058, /create unique index payments_one_inflight_intent_per_course[\s\S]*?;/, '058 in-flight index'),
  noBrowserUpdate:   take(M058, /create policy "payments_no_browser_update"[\s\S]*?;/, '058 update policy'),
  noBrowserDelete:   take(M058, /create policy "payments_no_browser_delete"[\s\S]*?;/, '058 delete policy'),
  revoke058:         take(M058, /revoke all on public\.payments from anon, authenticated;\ngrant select on public\.payments to anon, authenticated;/, '058 privileges'),
  revoke059:         take(M059, /revoke all on public\.payments from public, anon, authenticated;/, '059 revoke'),
  grant059:          take(M059, /grant select \([\s\S]*?\) on public\.payments to authenticated;/, '059 column grant'),
  statusValid:       take(M060, /alter table public\.payments\n  add constraint payments_status_valid[\s\S]*?;/, '060 status'),
  tokenUnique:       take(M060, /create unique index payments_provider_token_unique[\s\S]*?;/, '060 replay key'),
  completePayment:   take(M062, /create function public\.complete_payment\([\s\S]*?\$fn\$;/, '062 complete_payment'),
  revoke062:         take(M062, /revoke all on function public\.complete_payment\([^)]*\)\s*from public, anon, authenticated;/, '062 revoke'),
  grant062:          take(M062, /grant execute on function public\.complete_payment\([^)]*\)\s*to service_role;/, '062 grant'),
}

/** 065's preflight needs the seven paid courses by their V8 code (V4 prices). */
const CATALOGUE_V4 = [
  ['C1-F1', 9900], ['C1-F2', 9900], ['C1-F3', 9900], ['C2-F4', 14900],
  ['C2-F1', 14900], ['C2-F2', 14900], ['C2-F5', 14900],
] as const
async function seedCatalogueCodes() {
  for (const [code, price] of CATALOGUE_V4) {
    await db.exec(`insert into public.courses (slug, title, code, price, currency, is_published)
      values ('seed-${code.toLowerCase()}', 'Formation ${code}', '${code}', ${price}, 'XOF', true)
      on conflict (code) do nothing`)
  }
}

const SCHEMA = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;

create schema auth;
create table auth.users (id uuid primary key, email text, email_confirmed_at timestamptz);
create function auth.uid() returns uuid language sql stable as
  $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
grant usage on schema auth to anon, authenticated, service_role;
grant usage on schema public to anon, authenticated, service_role;

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  email text, full_name text,
  platform_role text not null default 'user',
  account_status text not null default 'active'
);
create table public.courses (
  id uuid primary key default gen_random_uuid(),
  slug text unique not null, title text not null, description text not null default '',
  code text unique,  -- 028 (courses_code_unique)
  price numeric(10,2) not null default 0, currency text not null default 'XOF',
  is_published boolean not null default false, is_free boolean not null default false
);
create table public.payments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references public.profiles(id) on delete set null,
  course_id uuid references public.courses(id) on delete set null,
  amount numeric(10,2) not null,
  currency text not null default 'XOF',
  method text not null check (method in ('orange_money','wave','card')),
  status text not null default 'pending',
  reference text unique not null,
  provider_reference text,
  metadata jsonb,
  created_at timestamptz not null default now(),
  completed_at timestamptz,
  company_id uuid,
  provider text, provider_mode text, provider_token text, entitlement_id uuid,
  failure_reason text, last_ipn_at timestamptz
);
create table public.enrollments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade,
  course_id uuid not null references public.courses(id) on delete cascade,
  payment_id uuid references public.payments(id) on delete set null,
  enrolled_at timestamptz not null default now(),
  expires_at timestamptz,
  status text not null default 'active' check (status in ('active','expired','suspended')),
  unique (user_id, course_id)
);
${FROM.auditLog}
${FROM.entitlementsTable}
alter table public.entitlements add column organization_id uuid;  -- 040
${FROM.liveIndex}
${FROM.accessible}
${FROM.learnerView}

create function public.is_platform_admin() returns boolean language sql stable security definer set search_path = public as
  $$ select exists (select 1 from public.profiles where id = auth.uid() and platform_role = 'super_admin') $$;
create function public.is_email_verified() returns boolean language sql stable security definer set search_path = public, auth as
  $$ select exists (select 1 from auth.users where id = auth.uid() and email_confirmed_at is not null) $$;
create function public.current_account_status() returns text language sql stable security definer set search_path = public as
  $$ select account_status from public.profiles where id = auth.uid() $$;
-- The real one: the sweep's lease rests on it.
${FROM.rateLimits}
${FROM.checkRateLimit}
${FROM.hasAccess}

${FROM.modeValid}
${FROM.modeRequired}
${FROM.inflight}
${FROM.statusValid}
${FROM.tokenUnique}
${FROM.completePayment}

grant all on all tables in schema public to anon, authenticated, service_role;
grant all on all tables in schema auth to service_role;

alter table public.payments enable row level security;
create policy "payments_own" on public.payments for select using (user_id = auth.uid() or public.is_platform_admin());
create policy "payments_insert_own" on public.payments for insert with check (user_id = auth.uid());
alter table public.enrollments enable row level security;
create policy "enrollments_own" on public.enrollments for select using (user_id = auth.uid());
create policy "enrollments_insert_own" on public.enrollments for insert with check (user_id = auth.uid());

${FROM.entRls}
${FROM.entRevokes}
${FROM.viewRevokes}
${FROM.noBrowserUpdate}
${FROM.noBrowserDelete}
${FROM.revoke058}
${FROM.revoke059}
${FROM.grant059}
${FROM.revoke062}
${FROM.grant062}
`

// ── the fake providers (SIMULATED) ─────────────────────────────────────────
type KeyUsed = 'public' | 'secret' | 'live_public' | 'live_secret' | 'none' | 'other'
type Recorded = { method: string; url: string; key: KeyUsed; body: Record<string, unknown> | null }

const B = {
  next: 0,
  /** Every request that reached the Bictorys stub, in order. */
  requests: [] as Recorded[],
  /** chargeId (our provider_token) → the merchantReference it was opened with */
  refs: new Map<string, string>(),
  /** chargeId → the transactions its reference lists (one, or an array); undefined makes the transport fail */
  tx: new Map<string, unknown>(),
  /** The next charge request fails this way, once. */
  chargeFault: null as null | 'TimeoutError' | 'AbortError' | 'network',
  /** Runs inside the charge request, before Bictorys answers. */
  duringCharge: null as null | ((body: Record<string, unknown>) => Promise<void>),
  /** Any request to anywhere we do not emulate. Must stay empty. */
  forbidden: [] as string[],
}
/** The legacy PayTech status read, for PayTech rows taken before Bictorys. */
const P = {
  statusCalls: [] as string[],
  status: new Map<string, unknown>(),
}

const txIdOf = (n: number) => `b1c70000-0000-4000-8000-${String(n).padStart(12, '0')}`

function keyUsed(v: string | null): KeyUsed {
  if (v === null) return 'none'
  return v === PUB ? 'public' : v === SEC ? 'secret' : v === LIVE_PUB ? 'live_public' : v === LIVE_SEC ? 'live_secret' : 'other'
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** The id of the n-th transaction made on a charge: never the charge's own. */
const transactionOf = (chargeId: string, n = 1) => chargeId.replace(/^b1c70000/, `b1c7000${n}`)

/** One transaction as Bictorys lists it. SIMULATED. */
function transaction(txId: string, status: string, over: Record<string, unknown> = {}) {
  return {
    id: transactionOf(txId), type: 'payment', status, amount: PRICE_C1, currency: 'XOF',
    merchantReference: B.refs.get(txId) ?? 'SCX-NONE', paymentReference: B.refs.get(txId) ?? 'SCX-NONE',
    merchantFees: 0, customerFees: 0, pspName: 'wave_money', ...over,
  }
}
function api(txId: string, status: string, over: Record<string, unknown> = {}) {
  B.tx.set(txId, transaction(txId, status, over))
}

const chargeRequests = () => B.requests.filter(r => r.method === 'POST' && r.url === `${TEST_BASE}/pay/v1/charges`)
const txRequests = (txId?: string) => B.requests.filter(r => r.method === 'GET'
  && r.url.startsWith(`${TEST_BASE}/pay/v1/transactions?`)
  && (txId === undefined || new URL(r.url).searchParams.get('payment_reference') === B.refs.get(txId)))

// ── helpers ────────────────────────────────────────────────────────────────
type U = { id: string; email: string; email_confirmed_at: string | null }
const user = (id: string, verified = true): U =>
  ({ id, email: `${id.slice(-4)}@example.test`, email_confirmed_at: verified ? '2026-01-01T00:00:00Z' : null })

async function checkout(u: U | null, courseId: string, extra: Record<string, unknown> = {}) {
  H.user = u
  const { startCheckout } = await import('@/app/actions/bictorys-checkout')
  return startCheckout({ courseId, consent: tickedCheckoutConsent(), ...extra } as Parameters<typeof startCheckout>[0])
}

async function access(u: U, courseId: string) {
  H.user = u
  const { resolveCourseAccessById } = await import('@/lib/auth/course-access')
  return resolveCourseAccessById(courseId)
}

/** Opens a checkout and returns the Bictorys transaction id it handed out. */
async function startAndTx(u: U, courseId = C1) {
  const r = await checkout(u, courseId)
  expect(r.error, `checkout refused: ${r.error}`).toBeUndefined()
  return r.redirectUrl!.split('/').pop()!
}

async function rowFor(txId: string) {
  return (await asSuper(`select * from public.payments where provider_token = $1`, [txId]))[0] ?? null
}

async function setEnvironment(mode: 'live' | 'sandbox') {
  await asSuper(`update public.payment_environment set mode = $1, set_at = now()`, [mode])
}

/** A webhook body as Bictorys documents it (setup-webhook). SIMULATED. */
function webhookBody(txId: string, over: Record<string, unknown> = {}) {
  return JSON.stringify({
    id: transactionOf(txId), type: 'payment', status: 'succeeded', amount: PRICE_C1, currency: 'XOF',
    merchantReference: B.refs.get(txId) ?? 'SCX-NONE', paymentReference: B.refs.get(txId) ?? 'SCX-NONE',
    paymentMeans: 'wave_money', ...over,
  })
}

/** POST the webhook. `secret: null` sends no X-Secret-Key header at all. */
async function webhook(txId: string, over: Record<string, unknown> = {}, opts: { secret?: string | null; raw?: string } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (opts.secret !== null) headers['x-secret-key'] = opts.secret ?? WHS
  const { POST } = await import('@/app/api/payments/bictorys/webhook/route')
  const res = await POST(new Request('https://xp-preview.example.test/api/payments/bictorys/webhook?status=succeeded', {
    method: 'POST', headers, body: opts.raw ?? webhookBody(txId, over),
  }))
  return { status: res.status, body: await res.json() as Record<string, unknown>, retryAfter: res.headers.get('retry-after') }
}

/** One scheduled run. An hour passes before it, unless the test is about runs that meet. */
async function sweep(auth: string | null = `Bearer ${CRON}`, opts: { sameHour?: boolean } = {}) {
  if (!opts.sameHour) await asSuper(`delete from public.rate_limits where key like 'lease:payment-sweep:%'`)
  const { GET } = await import('@/app/api/payments/paytech/reconcile/route')
  const headers: Record<string, string> = {}
  if (auth !== null) headers.authorization = auth
  const res = await GET(new Request('https://xp-preview.example.test/api/payments/paytech/reconcile', { headers }))
  return { status: res.status, body: await res.json() as Record<string, unknown> }
}

/** Run an admin form action; return where it redirected and the notice it carried. */
async function adminAction(name: 'verifyPaytechPayment' | 'closeUnpaidPaytechPayment', fields: Record<string, string>) {
  const mod = await import('@/app/(admin)/admin/payments/reconcile-actions')
  const fd = new FormData()
  for (const [k, v] of Object.entries(fields)) fd.set(k, v)
  try {
    await mod[name](fd)
  } catch (e) {
    const url = (e as { url?: string }).url
    if (!url) throw e
    return { url, notice: new URL(url, 'https://x.test').searchParams.get('notice') }
  }
  throw new Error('the action did not redirect')
}

/** A decision in the exception queue, sent as the page sends it. */
async function exceptionAction(
  name: 'dismissException' | 'requireExceptionRefund' | 'recordExceptionRefund' | 'recordExceptionAccess',
  exceptionId: string, fields: Record<string, string> = {},
) {
  const mod = await import('@/app/(admin)/admin/payments/exception-actions')
  const [e] = await asSuper(`select evidence_version as v, cardinality(evidence_fingerprints) + cardinality(provider_answers)
    + greatest(cardinality(provider_amounts) - 1, 0) + (case when evidence_overflow_at is null then 0 else 1 end) as n
    from public.payment_exceptions where id = $1`, [exceptionId])
  const fd = new FormData()
  for (const [k, v] of Object.entries({
    exceptionId, note: NOTE, attest: 'yes', attestAll: 'yes', evidenceVersion: String(e.v), evidenceCount: String(e.n), ...fields,
  })) fd.set(k, v)
  try { await mod[name](fd) } catch (err) {
    const url = (err as { url?: string }).url
    if (!url) throw err
    return new URL(url, 'https://x.test').searchParams.get('notice')
  }
  throw new Error('the action did not redirect')
}

/** The exception queue as an administrator reads it. */
async function queueHtml() {
  const { renderToStaticMarkup } = await import('react-dom/server')
  const { default: ExceptionQueue } = await import('@/app/(admin)/admin/payments/ExceptionQueue')
  const { listPaymentExceptions } = await import('@/lib/payments/payment-exceptions')
  return renderToStaticMarkup(ExceptionQueue({ exceptions: await listPaymentExceptions({ states: ['open', 'resolved'] }) }))
}

async function counts() {
  const [r] = await asSuper(`select
    (select count(*) from public.payments)::int as payments,
    (select count(*) from public.payments where status = 'completed')::int as completed,
    (select count(*) from public.entitlements)::int as entitlements,
    (select count(*) from public.enrollments)::int as enrollments,
    (select count(*) from public.payment_entitlements)::int as links,
    (select count(*) from public.payment_exceptions)::int as exceptions,
    (select count(*) from public.audit_log where event_type = 'payment.completed')::int as audits`)
  return r as { payments: number; completed: number; entitlements: number; enrollments: number; links: number; exceptions: number; audits: number }
}

/** Everything a payment can change, read as the superuser (not counted in H.dbCalls). */
async function world() {
  return {
    payments: await asSuper(`select * from public.payments order by created_at, id`),
    entitlements: await asSuper(`select * from public.entitlements order by created_at, id`),
    enrollments: await asSuper(`select * from public.enrollments order by enrolled_at, id`),
    links: await asSuper(`select * from public.payment_entitlements order by created_at, id`),
    exceptions: await asSuper(`select * from public.payment_exceptions order by first_reported_at, id`),
    audit: await asSuper(`select event_type, outcome, metadata from public.audit_log order by created_at, id`),
  }
}

async function entitlementsOf(userId: string) {
  return asSuper(`select id, course_id, source, status, external_ref,
      (expires_at = starts_at + interval '6 months') as six_months
    from public.entitlements where user_id = $1 order by created_at`, [userId])
}

/** As a learner session: may the database itself open this course? */
async function dbHasAccess(userId: string, courseId: string) {
  return (await asRole('authenticated', userId, `select public.has_course_access($1) as ok`, [courseId]))[0].ok as boolean
}

/** Age a row so the sweep treats it as stale. The guard forbids this for everyone else. */
async function age(txId: string, minutes: number) {
  if (!/^[A-Za-z0-9_-]+$/.test(txId)) throw new Error('harness: unsafe identifier')
  await db.exec(
    `alter table public.payments disable trigger payments_transition_guard;
     update public.payments set created_at = now() - make_interval(mins => ${Number(minutes)})
      where provider_token = '${txId}';
     alter table public.payments enable trigger payments_transition_guard;`)
}

async function exceptionFor(txId: string) {
  return (await asSuper(`select e.* from public.payment_exceptions e join public.payments p on p.id = e.payment_id
    where p.provider_token = $1`, [txId]))[0] ?? null
}

/** The real Bictorys pack checkout. `acknowledgedCourseIds` is sent only when given, as the page does. */
async function packCheckout(u: U | null, packCode: string, acknowledgedCourseIds?: unknown) {
  H.user = u
  const { startPackCheckout } = await import('@/app/actions/bictorys-checkout')
  return startPackCheckout({
    packCode, consent: tickedCheckoutConsent(),
    ...(acknowledgedCourseIds === undefined ? {} : { acknowledgedCourseIds }),
  } as Parameters<typeof startPackCheckout>[0])
}

/** The exception queue's « Revérifier » (recheckException); return where it redirected and its notice. */
async function recheckExceptionAction(exceptionId: string) {
  const mod = await import('@/app/(admin)/admin/payments/exception-actions')
  const fd = new FormData()
  fd.set('exceptionId', exceptionId)
  try {
    await mod.recheckException(fd)
  } catch (e) {
    const url = (e as { url?: string }).url
    if (!url) throw e
    return { url, notice: new URL(url, 'https://x.test').searchParams.get('notice') }
  }
  throw new Error('the action did not redirect')
}

/**
 * A PayTech payment taken BEFORE Bictorys, as the PayTech checkout recorded them (provider
 * 'paytech', test mode, its PayTech token and hosted URL). With `complete`, completed by the
 * real 065 complete_payment(), exactly as a PayTech settlement did.
 */
async function seedLegacyPaytech(o: { userId: string; courseId: string; amount: number; token: string; reference: string; complete: boolean }) {
  await asSuper(`insert into public.payments (user_id, course_id, amount, currency, method, status, reference, provider, provider_mode, provider_token, provider_reference, metadata)
    values ($1, $2, $3, 'XOF', 'card', 'processing', $4, 'paytech', 'test', $5, $4, $6::jsonb)`,
    [o.userId, o.courseId, o.amount, o.reference, o.token, JSON.stringify({ provider: 'paytech', checkoutUrl: `https://paytech.sn/payment/checkout/${o.token}` })])
  if (o.complete) {
    await asRole('service_role', null, `select public.complete_payment('paytech', 'test', $1, $2, $2, $3, 'XOF')`, [o.token, o.reference, o.amount])
  }
  return (await asSuper(`select * from public.payments where provider_token = $1`, [o.token]))[0]
}

function paytechEnv() {
  vi.stubEnv('PAYTECH_MODE', 'test')
  vi.stubEnv('PAYTECH_TEST_API_KEY', PT_KEY)
  vi.stubEnv('PAYTECH_TEST_API_SECRET', PT_SECRET)
}

function productionLiveEnv() {
  vi.stubEnv('VERCEL_ENV', 'production')
  vi.stubEnv('BICTORYS_MODE', 'live')
  vi.stubEnv('BICTORYS_LIVE_PUBLIC_KEY', LIVE_PUB)
  vi.stubEnv('BICTORYS_LIVE_SECRET_KEY', LIVE_SEC)
  vi.stubEnv('BICTORYS_LIVE_WEBHOOK_SECRET', LIVE_WHS)
}

// The engine runs inside this process and its queries resolve without ever reaching the event
// loop. A slow machine then goes a minute without answering vitest, which gives the file up as
// lost. One turn of the loop after every test keeps it reachable.
const nextTurn = setImmediate
afterEach(() => new Promise<void>(done => { nextTurn(done) }))

// ── lifecycle ──────────────────────────────────────────────────────────────
/** A fresh engine: schema, Supabase default ACLs, migrations 063, 064 and 065 WHOLE. */
async function bootEngine() {
  db = new PGlite({
    parsers: { [types.NUMERIC]: (v: string) => Number(v), [types.TIMESTAMPTZ]: (v: string) => v },
  })
  await db.exec(SCHEMA)
  await db.exec(`alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
    alter default privileges in schema public grant all on functions to anon, authenticated, service_role;`)
  await db.exec(M063)
  await db.exec(M064)
  await seedCatalogueCodes()
  await db.exec(M065)
}

/** Every test starts from the same world: users, courses, a sandbox marker, a fake Bictorys, a test-mode env. */
async function resetWorld() {
  await asSuper(`truncate public.rate_limits, public.audit_log, public.entitlements, public.enrollments, public.payments, public.courses, public.profiles, auth.users cascade`)
  // A non-production deployment acts only on a database that declares itself a sandbox.
  await setEnvironment('sandbox')
  await asSuper(`insert into auth.users (id, email, email_confirmed_at) values
    ($1, 'l1@example.test', now()), ($2, 'l2@example.test', now()), ($3, 'owner@example.test', now())`, [L1, L2, ADM])
  await asSuper(`insert into public.profiles (id, email, platform_role) values
    ($1, 'l1@example.test', 'user'), ($2, 'l2@example.test', 'user'), ($3, 'owner@example.test', 'super_admin')`, [L1, L2, ADM])
  await asSuper(`insert into public.courses (id, slug, title, price, currency, is_published) values
    ($1, 'c1', 'Fondamentaux', ${PRICE_C1}, 'XOF', true),
    ($2, 'c2', 'Avancé', ${PRICE_C2}, 'XOF', true),
    ($3, 'c3', 'Brouillon', 20000, 'XOF', false)`, [C1, C2, C3])

  H.user = null; H.logs = []; H.rpcFaultFor = null; H.denyAdmin = false
  H.emails = []; H.confirmations = []; H.dbCalls = 0; H.integrityRuns = 0
  await import('@/lib/payments/bictorys/settlement-contract')
  H.bictorysContract = H.bictorysContractInForce
  H.paytechContract = null
  B.next = 0; B.requests = []; B.refs = new Map(); B.tx = new Map(); B.chargeFault = null; B.duringCharge = null; B.forbidden = []
  P.statusCalls = []; P.status = new Map()

  vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: RequestInit) => {
    const u = String(url)
    const method = String(init?.method ?? 'GET').toUpperCase()
    const key = keyUsed(new Headers(init?.headers).get('x-api-key'))
    if (method === 'POST' && u === `${TEST_BASE}/pay/v1/charges`) {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>
      B.requests.push({ method, url: u, key, body })
      if (B.duringCharge) { const d = B.duringCharge; B.duringCharge = null; await d(body) }
      if (B.chargeFault) {
        const f = B.chargeFault
        B.chargeFault = null
        throw f === 'network' ? new TypeError('fetch failed') : new DOMException('simulated', f)
      }
      const id = txIdOf(++B.next)
      B.refs.set(id, String(body.merchantReference))
      return json({ type: 'CheckoutLinkObject', chargeId: id, link: `https://checkout.test.bictorys.com/pay/${id}`, opToken: 'op-token-harness' }, 202)
    }
    if (method === 'GET' && u.startsWith(`${TEST_BASE}/pay/v1/transactions?`)) {
      B.requests.push({ method, url: u, key, body: null })
      const ref = new URL(u).searchParams.get('payment_reference')
      const id = [...B.refs].find(([, r]) => r === ref)?.[0]
      const s = id === undefined ? [] : B.tx.get(id)
      if (s === undefined) throw new TypeError('fetch failed')
      if (Array.isArray(s)) return json(s)
      // Observed in the sandbox: a pending mobile payment is not listed at all.
      if ((s as { status?: string }).status === 'pending') return json([])
      return json([s])
    }
    if (method === 'GET' && u.startsWith('https://paytech.sn/api/payment/get-status')) {
      const token = new URL(u).searchParams.get('token_payment') ?? ''
      P.statusCalls.push(token)
      const s = P.status.get(token)
      if (s === undefined) throw new TypeError('fetch failed')
      return json(s)
    }
    B.forbidden.push(`${method} ${u}`)
    throw new Error(`harness: unexpected outbound request to ${u}`)
  }))

  // Bictorys, test mode, on a non-production deployment.
  vi.stubEnv('BICTORYS_MODE', 'test')
  vi.stubEnv('BICTORYS_TEST_PUBLIC_KEY', PUB)
  vi.stubEnv('BICTORYS_TEST_SECRET_KEY', SEC)
  vi.stubEnv('BICTORYS_TEST_WEBHOOK_SECRET', WHS)
  vi.stubEnv('BICTORYS_LIVE_PUBLIC_KEY', '')
  vi.stubEnv('BICTORYS_LIVE_SECRET_KEY', '')
  vi.stubEnv('BICTORYS_LIVE_WEBHOOK_SECRET', '')
  vi.stubEnv('BICTORYS_CHECKOUT_ENABLED', 'true')
  vi.stubEnv('BICTORYS_CHECKOUT_AUDIENCE', 'public')
  vi.stubEnv('BICTORYS_PILOT_USER_IDS', '')
  vi.stubEnv('BICTORYS_ALLOW_PRODUCTION', '')
  vi.stubEnv('BICTORYS_CALLBACK_BASE_URL', '')
  vi.stubEnv('BICTORYS_PAYMENT_METHODS', '')
  vi.stubEnv('VERCEL_ENV', '')
  vi.stubEnv('VERCEL_URL', '')
  vi.stubEnv('CRON_SECRET', CRON)
  vi.stubEnv('ADMIN_OWNER_EMAILS', OWNERS.join(','))
  // PayTech is unconfigured unless a test needs a legacy PayTech row settled.
  vi.stubEnv('PAYTECH_MODE', '')
  vi.stubEnv('PAYTECH_TEST_API_KEY', '')
  vi.stubEnv('PAYTECH_TEST_API_SECRET', '')
  vi.stubEnv('PAYTECH_PROD_API_KEY', '')
  vi.stubEnv('PAYTECH_PROD_API_SECRET', '')
  vi.stubEnv('PAYTECH_CHECKOUT_ENABLED', '')
  vi.stubEnv('PAYTECH_CHECKOUT_AUDIENCE', '')
  vi.stubEnv('PAYTECH_PILOT_USER_IDS', '')
  vi.stubEnv('PAYTECH_ALLOW_PRODUCTION', '')
  vi.stubEnv('PAYTECH_CALLBACK_BASE_URL', '')
}

/** After every test: nothing went anywhere we do not emulate, and no credential reached a log. */
function afterEveryTest() {
  expect(B.forbidden, 'a request left for an endpoint the harness does not emulate').toEqual([])
  let logged = ''
  try { logged = JSON.stringify(H.logs) } catch { logged = String(H.logs) }
  for (const secret of [PUB, SEC, WHS, LIVE_PUB, LIVE_SEC, LIVE_WHS, PT_KEY, PT_SECRET]) {
    expect(logged.includes(secret), 'a credential reached a log').toBe(false)
  }
}

describe('CX-BICTORYS-02 — SIMULATED: Bictorys responses are simulated; not a sandbox test', () => {
  beforeAll(bootEngine, 120_000)
  afterAll(async () => {
    await db?.close()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })
  beforeEach(resetWorld)
  afterEach(afterEveryTest)

  // ═══ A0 what the simulation rests on ═════════════════════════════════════
  describe('A0 the contracts', () => {
    it('the contract in force is the sandbox-confirmed one, and it maps neither authorized nor reversed', () => {
      const c = H.bictorysContract as { confirmedBy: string; paid: string[]; failed: string[]; pending: string[] }
      expect(c.confirmedBy).toMatch(/sandbox/i)
      expect([...c.paid, ...c.failed, ...c.pending]).not.toEqual(expect.arrayContaining(['authorized']))
      expect([...c.paid, ...c.failed, ...c.pending]).not.toEqual(expect.arrayContaining(['reversed']))
    })
  })

  // ═══ A1 success ══════════════════════════════════════════════════════════
  describe('A1 successful payment', () => {
    it('checkout → hosted page → authentic webhook → API re-read → completed, one 6-month entitlement, enrollment, link, access, one email', async () => {
      expect((await access(user(L1), C1)).reason).toBe('not_entitled')

      // While Bictorys is being asked, the row already exists and is still pending, unopened.
      let during: any = null
      B.duringCharge = async () => { during = (await asSuper(`select * from public.payments where user_id = $1`, [L1]))[0] }
      const r = await checkout(user(L1), C1)
      const txId = txIdOf(1)
      expect(r).toEqual({ redirectUrl: `https://checkout.test.bictorys.com/pay/${txId}` })
      expect(during).toMatchObject({ status: 'pending', provider: 'bictorys', provider_mode: 'test', provider_token: null, amount: PRICE_C1 })

      const row = await rowFor(txId)
      expect(row).toMatchObject({
        id: during.id, user_id: L1, course_id: C1, amount: PRICE_C1, currency: 'XOF', status: 'processing',
        provider: 'bictorys', provider_mode: 'test', provider_token: txId, provider_reference: row.reference,
      })
      expect(row.metadata).toMatchObject({ provider: 'bictorys', checkoutUrl: r.redirectUrl })
      expect(row.metadata.legal).toBeTruthy()

      // One charge, with the PUBLIC key, at the server-side price, carrying our reference.
      expect(chargeRequests()).toHaveLength(1)
      expect(chargeRequests()[0]).toMatchObject({ key: 'public', body: {
        amount: PRICE_C1, currency: 'XOF', country: 'SN', merchantReference: row.reference, paymentReference: row.reference,
      } })
      expect(String(chargeRequests()[0].body!.successRedirectUrl)).toMatch(/^https:\/\/.+\/payment\/success\?ref=/)
      expect(String(chargeRequests()[0].body!.errorRedirectUrl)).toMatch(/^https:\/\/.+\/payment\/cancel\?ref=/)

      api(txId, 'succeeded')
      expect(await webhook(txId)).toMatchObject({ status: 200, body: { received: true, detail: 'completed' } })

      // The decision came from the API, read with the SECRET key.
      expect(txRequests(txId)).toHaveLength(1)
      expect(txRequests(txId)[0].key).toBe('secret')
      expect(B.requests.every(q => (q.method === 'POST' ? q.key === 'public' : q.key === 'secret'))).toBe(true)

      const done = await rowFor(txId)
      const ents = await entitlementsOf(L1)
      expect(ents).toHaveLength(1)
      expect(ents[0]).toMatchObject({ course_id: C1, source: 'INDIVIDUAL_PURCHASE', status: 'ACTIVE', external_ref: done.reference, six_months: true })
      expect(done).toMatchObject({ status: 'completed', entitlement_id: ents[0].id })
      expect(done.completed_at).not.toBeNull()
      expect(await asSuper(`select course_id, payment_id, status from public.enrollments where user_id = $1`, [L1]))
        .toEqual([{ course_id: C1, payment_id: done.id, status: 'active' }])
      expect(await asSuper(`select course_id, entitlement_id, preexisting from public.payment_entitlements where payment_id = $1`, [done.id]))
        .toEqual([{ course_id: C1, entitlement_id: ents[0].id, preexisting: false }])
      expect(await counts()).toMatchObject({ payments: 1, completed: 1, entitlements: 1, enrollments: 1, links: 1, audits: 1 })

      expect(await access(user(L1), C1)).toMatchObject({ allowed: true })
      expect(await dbHasAccess(L1, C1)).toBe(true)
      expect(await dbHasAccess(L1, C2)).toBe(false)
      expect(H.confirmations).toHaveLength(1)
      expect(H.confirmations[0].to).toBe('l1@example.test')

      // Nothing more to buy, and no second charge.
      expect(await checkout(user(L1), C1)).toEqual({ error: ENTITLED })
      expect(chargeRequests()).toHaveLength(1)
    })
  })

  // ═══ A1b the contract switched off ═══════════════════════════════════
  describe('A1b with no contract in force, nothing completes automatically', () => {
    it('an authentic success webhook is answered 503, asks Bictorys nothing, grants nothing; the sweep and the admin do not complete either', async () => {
      H.bictorysContract = null
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')

      const res = await webhook(txId)
      expect(res).toMatchObject({ status: 503, body: { error: 'retry', detail: 'unsettled:contract_unconfirmed' }, retryAfter: '300' })
      expect(txRequests()).toHaveLength(0)
      expect(await rowFor(txId)).toMatchObject({ status: 'processing', failure_reason: 'settlement_unknown:contract_unconfirmed' })
      // The authentic paid claim is kept for a person, not acted on.
      expect(await exceptionFor(txId)).toMatchObject({ state: 'watching', last_signal: 'paid_hint' })

      await age(txId, 20)
      const s = await sweep()
      expect(s.status).toBe(200)
      expect(s.body).toMatchObject({ checked: 1, unknown: 1 })
      expect((await adminAction('verifyPaytechPayment', { paymentId: (await rowFor(txId)).id })).notice).toBe('verify_unknown')

      expect(txRequests()).toHaveLength(0)
      expect((await rowFor(txId)).status).toBe('processing')
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0, enrollments: 0, links: 0 })
      expect(await dbHasAccess(L1, C1)).toBe(false)
      expect(H.confirmations).toHaveLength(0)
    })
  })

  // ═══ A2–A3 failed and cancelled ══════════════════════════════════════════
  describe('A2–A3 the API says the payment did not happen', () => {
    it.each([['failed', 'failed'], ['cancelled', 'cancelled']] as const)('A2/A3 %s: payable on the same link while it lives, then closed with no access, and a NEW attempt may be opened', async (word, status) => {
      const opened = await checkout(user(L1), C1)
      const txId = opened.redirectUrl!.split('/').pop()!
      const first = await rowFor(txId)
      api(txId, word)
      // The link can still be paid: nothing closes, and a second click offers the same page.
      expect(await webhook(txId, { status: word })).toMatchObject({ status: 200, body: { detail: 'unsettled:pending' } })
      expect((await rowFor(txId)).status).toBe('processing')
      expect(await checkout(user(L1), C1)).toEqual({ redirectUrl: opened.redirectUrl, resumed: true, reference: first.reference })
      expect(chargeRequests()).toHaveLength(1)

      // Half an hour later the page is dead, but a mobile payment may still be confirmed:
      // no page, no second order, and the time a new one may be opened.
      await age(txId, 31)
      const waiting = await checkout(user(L1), C1)
      expect(waiting.redirectUrl).toBeUndefined()
      expect(waiting).toMatchObject({ reference: first.reference, error: expect.stringMatching(/a expiré .* à partir de \d{2}:\d{2}/) })
      expect(chargeRequests()).toHaveLength(1)

      // Two hours after that it is over.
      await age(txId, 151)
      expect(await webhook(txId, { status: word })).toMatchObject({ status: 200, body: { received: true, detail: status } })
      expect(await rowFor(txId)).toMatchObject({ status, failure_reason: `settlement_${status}` })
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0, enrollments: 0 })
      expect(await dbHasAccess(L1, C1)).toBe(false)

      const again = await checkout(user(L1), C1)
      expect(again.error).toBeUndefined()
      const fresh = again.redirectUrl!.split('/').pop()!
      expect(fresh).not.toBe(txId)
      const second = await rowFor(fresh)
      expect(second).toMatchObject({ status: 'processing', provider: 'bictorys' })
      expect(second.reference).not.toBe(first.reference)
      expect(chargeRequests().map(q => q.body!.merchantReference)).toEqual([first.reference, second.reference])
      expect(await counts()).toMatchObject({ payments: 2, entitlements: 0 })
    })
  })

  describe('A3a an abandoned checkout', () => {
    it('nobody paid: closed as expired once its page is dead, nobody is alerted, and a new checkout opens at once', async () => {
      const txId = await startAndTx(user(L1))
      B.tx.set(txId, [])
      await age(txId, 60)
      expect((await sweep()).body).toMatchObject({ checked: 1, pending: 1 })
      await age(txId, 151)
      const again = await checkout(user(L1), C1)
      expect(again.error).toBeUndefined()
      expect(await rowFor(txId)).toMatchObject({ status: 'expired', failure_reason: 'settlement_expired' })
      expect(again.redirectUrl).not.toContain(txId)
      expect(await exceptionFor(txId)).toBeNull()
      expect(await counts()).toMatchObject({ payments: 2, completed: 0, entitlements: 0 })

      // Paid after all, once closed: nothing is granted by itself, and a person is told.
      api(txId, 'succeeded')
      expect((await webhook(txId)).body.detail).toBe('already_terminal')
      expect(await exceptionFor(txId)).toMatchObject({ state: 'open' })
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0 })
    })
  })

  describe('A3b one link, several transactions (observed in the sandbox)', () => {
    it('a declined card, then a good one on the same link: completed once', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'failed')
      expect((await webhook(txId, { status: 'failed' })).status).toBe(200)
      B.tx.set(txId, [transaction(txId, 'failed'), transaction(txId, 'succeeded', { id: transactionOf(txId, 2) })])
      expect((await webhook(txId, { id: transactionOf(txId, 2) })).body.detail).toBe('completed')
      expect(await counts()).toMatchObject({ payments: 1, completed: 1, entitlements: 1 })
      expect(await dbHasAccess(L1, C1)).toBe(true)
    })

    it('paid twice, the second after completion: access stands, nothing more is granted, and a person is told', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      expect((await webhook(txId)).body.detail).toBe('completed')
      B.tx.set(txId, [transaction(txId, 'succeeded'), transaction(txId, 'succeeded', { id: transactionOf(txId, 2) })])
      expect((await webhook(txId, { id: transactionOf(txId, 2) })).body.detail).toBe('already_completed')
      expect(await counts()).toMatchObject({ completed: 1, entitlements: 1, audits: 1 })
      expect((await exceptionFor(txId)).repeat_count + ((await exceptionFor(txId)).state === 'open' ? 1 : 0)).toBeGreaterThan(0)
      // Asked again, Bictorys reports the total received: the queue shows what to refund from.
      await adminAction('verifyPaytechPayment', { paymentId: (await rowFor(txId)).id })
      expect(await dbHasAccess(L1, C1)).toBe(true)
    })

    it('paid twice before anything was reconciled: never completed on an amount that is not the price; a person decides', async () => {
      const txId = await startAndTx(user(L1))
      B.tx.set(txId, [transaction(txId, 'succeeded'), transaction(txId, 'succeeded', { id: transactionOf(txId, 2) })])
      expect((await webhook(txId)).body.detail).toBe('refused:settlement_amount_mismatch')
      expect(await exceptionFor(txId)).toMatchObject({ state: 'open', last_signal: 'completion_refused', provider_amount: 2 * PRICE_C1 })
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0 })
    })
  })

  // ═══ A4 pending ══════════════════════════════════════════════════════════
  describe('A4 the API says pending', () => {
    it.each(['pending', 'processing'])('"%s": stays processing; a second click RESUMES the same hosted page, with no second charge', async (word) => {
      const r = await checkout(user(L1), C1)
      const txId = r.redirectUrl!.split('/').pop()!
      api(txId, word)
      expect(await webhook(txId, { status: word })).toMatchObject({ status: 200, body: { received: true, detail: 'unsettled:pending' } })
      const row = await rowFor(txId)
      expect(row).toMatchObject({ status: 'processing', failure_reason: 'settlement_pending' })

      const again = await checkout(user(L1), C1)
      expect(again).toEqual({ redirectUrl: r.redirectUrl, resumed: true, reference: row.reference })
      expect(chargeRequests()).toHaveLength(1)
      expect(await counts()).toMatchObject({ payments: 1, completed: 0, entitlements: 0 })

      // …and when it is paid, the same attempt completes.
      api(txId, 'succeeded')
      expect((await webhook(txId)).body.detail).toBe('completed')
      expect(await dbHasAccess(L1, C1)).toBe(true)
    })
  })

  // ═══ A5–A6b facts that are not ours ══════════════════════════════════════
  describe('A5–A6b the API says paid, but not for this payment', () => {
    it('A5 another amount: not completed, completion_refused recorded for a person, no access', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded', { amount: PRICE_C1 - 5000 })
      expect(await webhook(txId)).toMatchObject({ status: 200, body: { detail: 'refused:settlement_amount_mismatch' } })
      expect(await rowFor(txId)).toMatchObject({ status: 'processing', failure_reason: 'settlement_amount_mismatch' })
      expect(await exceptionFor(txId)).toMatchObject({ state: 'open', last_signal: 'completion_refused', detail: 'settlement_amount_mismatch' })
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0, enrollments: 0 })
      expect(await dbHasAccess(L1, C1)).toBe(false)
      // The learner cannot pay again on top of money that may have moved.
      const again = await checkout(user(L1), C1)
      expect(again.error).toMatch(/Un paiement précédent pour cette formation est en cours de vérification/)
      expect(chargeRequests()).toHaveLength(1)
    })

    it('A6 another currency (EUR): not completed, completion_refused recorded', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded', { currency: 'EUR' })
      expect(await webhook(txId)).toMatchObject({ status: 200, body: { detail: 'refused:settlement_currency_mismatch' } })
      expect(await rowFor(txId)).toMatchObject({ status: 'processing', failure_reason: 'settlement_currency_mismatch' })
      expect(await exceptionFor(txId)).toMatchObject({ state: 'open', last_signal: 'completion_refused', detail: 'settlement_currency_mismatch' })
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0 })
      expect(await dbHasAccess(L1, C1)).toBe(false)
    })

    it('A6b the API echoes another order reference: reference_mismatch, nothing completes (webhook, sweep, admin)', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded', { merchantReference: 'SCX-SOMEONE-ELSE-0001' })
      expect(await webhook(txId)).toMatchObject({ status: 503, body: { detail: 'unsettled:reference_mismatch' } })
      expect(await rowFor(txId)).toMatchObject({ status: 'processing', failure_reason: 'settlement_unknown:reference_mismatch' })
      await age(txId, 20)
      expect((await sweep()).body).toMatchObject({ checked: 1, unknown: 1 })
      expect((await adminAction('verifyPaytechPayment', { paymentId: (await rowFor(txId)).id })).notice).toBe('verify_unknown')
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0 })
      expect(await dbHasAccess(L1, C1)).toBe(false)
    })

    it('A6b a webhook body whose two references disagree: 200, unverified_report kept, the API is not even asked, nothing completes', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      expect(await webhook(txId, { paymentReference: 'SCX-SOMEONE-ELSE-0002' }))
        .toMatchObject({ status: 200, body: { received: true, detail: 'webhook_reference_mismatch' } })
      expect(txRequests()).toHaveLength(0)
      expect(await exceptionFor(txId)).toMatchObject({ last_signal: 'unverified_report', detail: 'webhook_reference_mismatch' })
      expect(await rowFor(txId)).toMatchObject({ status: 'processing', failure_reason: 'webhook_reference_mismatch' })
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0 })
    })

    it('a webhook body naming another currency: 200, currency_mismatch kept, nothing completes', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      expect(await webhook(txId, { currency: 'EUR' })).toMatchObject({ status: 200, body: { detail: 'webhook_currency_mismatch' } })
      expect(txRequests()).toHaveLength(0)
      expect(await exceptionFor(txId)).toMatchObject({ last_signal: 'currency_mismatch', detail: 'webhook_currency_mismatch' })
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0 })
    })
  })

  // ═══ A7 forged webhooks ══════════════════════════════════════════════════
  describe('A7 forged webhook', () => {
    it.each([
      ['no X-Secret-Key header', null],
      ['a wrong secret', 'not-the-secret-0123456789abcdef'],
      ['the secret with one character changed', `${WHS.slice(0, -1)}X`],
      ['the secret with a suffix', `${WHS}0`],
      ['the PUBLIC key', PUB],
      ['the SECRET key', SEC],
    ] as const)('%s → 401, and not one database statement, provider request or write', async (_name, secret) => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      const before = await world()
      const calls = H.dbCalls
      const requests = B.requests.length
      const res = await webhook(txId, {}, { secret })
      expect(res).toMatchObject({ status: 401, body: { error: 'unauthorized' } })
      expect(H.dbCalls - calls, 'the database was read before the secret was checked').toBe(0)
      expect(B.requests.length).toBe(requests)
      expect(await world()).toEqual(before)
    })

    it('a valid secret with an unknown order reference → 404, no write, no provider request', async () => {
      const txId = await startAndTx(user(L1))
      const before = await world()
      const requests = B.requests.length
      expect(await webhook(txId, { merchantReference: 'SCX-NOBODY-0001', paymentReference: 'SCX-NOBODY-0001' }))
        .toMatchObject({ status: 404, body: { error: 'unknown_reference' } })
      expect(B.requests.length).toBe(requests)
      expect(await world()).toEqual(before)
    })

    it('a valid secret with no usable transaction id, or a body over 64 KB → 400, nothing read or written', async () => {
      const txId = await startAndTx(user(L1))
      const before = await world()
      const calls = H.dbCalls
      expect((await webhook('not-a-uuid')).status).toBe(400)
      expect((await webhook('', {}, { raw: 'not json at all' })).status).toBe(400)
      expect((await webhook(txId, { padding: 'x'.repeat(64 * 1024) })).status).toBe(400)
      expect(H.dbCalls - calls).toBe(0)
      expect(await world()).toEqual(before)
    })

    it('a valid secret claiming "succeeded" while the API shows no payment → not completed; the claim is kept and a retry asked for', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'pending')
      expect(await webhook(txId, { status: 'succeeded' })).toMatchObject({ status: 503, body: { detail: 'unsettled:pending' } })
      expect(await rowFor(txId)).toMatchObject({ status: 'processing' })
      expect(await exceptionFor(txId)).toMatchObject({ state: 'watching', last_signal: 'paid_hint' })
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0 })
      expect(await dbHasAccess(L1, C1)).toBe(false)
    })
  })

  // ═══ A8–A9 repeats ═══════════════════════════════════════════════════════
  describe('A8–A9 repeated deliveries', () => {
    it('A8 the same success delivered twice: one completion, one entitlement, one email; the second answers already_completed', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      const raw = webhookBody(txId)
      expect((await webhook(txId, {}, { raw })).body).toMatchObject({ received: true, detail: 'completed' })
      expect(await webhook(txId, {}, { raw })).toMatchObject({ status: 200, body: { received: true, detail: 'already_completed' } })
      expect(await counts()).toMatchObject({ completed: 1, entitlements: 1, enrollments: 1, links: 1, audits: 1 })
      expect(H.confirmations).toHaveLength(1)
    })

    it('A9 the original success body replayed days after completion: nothing new, payment unchanged', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      const raw = webhookBody(txId)
      expect((await webhook(txId, {}, { raw })).body.detail).toBe('completed')
      await age(txId, 3 * 24 * 60)
      const before = await world()
      const strip = (w: Awaited<ReturnType<typeof world>>) => ({
        // last_ipn_at records every authentic delivery (observability only, never evidence).
        payments: w.payments.map(({ last_ipn_at: _ipn, ...rest }: any) => rest),
        entitlements: w.entitlements, enrollments: w.enrollments, links: w.links,
      })

      expect(await webhook(txId, {}, { raw })).toMatchObject({ status: 200, body: { detail: 'already_completed' } })
      // A forged copy of the same body is refused outright.
      expect((await webhook(txId, {}, { raw, secret: 'replayed-without-the-secret-0000' })).status).toBe(401)

      expect(strip(await world())).toEqual(strip(before))
      // The authentic replay is only COUNTED as a repeat, for a person; it acted on nothing.
      expect(await exceptionFor(txId)).toMatchObject({ state: 'resolved', resolution: 'settled_normally', repeat_count: 1 })
      expect((await world()).audit.map(a => a.event_type)).toEqual(['payment.completed', 'payment.exception_repeat_recorded'])
      expect(await counts()).toMatchObject({ completed: 1, entitlements: 1, enrollments: 1, links: 1, audits: 1 })
      expect(H.confirmations).toHaveLength(1)
      expect(await dbHasAccess(L1, C1)).toBe(true)
    })
  })

  // ═══ A10 concurrency ═════════════════════════════════════════════════════
  describe('A10 concurrent callbacks', () => {
    it('webhook + sweep + admin verify at once on one in-flight payment: exactly one completion and one entitlement', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      await age(txId, 20)
      const paymentId = (await rowFor(txId)).id as string

      const [hook, swept, verified] = await Promise.all([
        webhook(txId),
        sweep(),
        adminAction('verifyPaytechPayment', { paymentId }),
      ])
      expect(hook.status).toBe(200)
      expect(['completed', 'already_completed']).toContain(hook.body.detail)
      expect(swept.status).toBe(200)
      expect(['verify_completed', 'verify_already_completed']).toContain(verified.notice)
      const fresh = [hook.body.detail === 'completed', (swept.body.completed ?? 0) === 1, verified.notice === 'verify_completed']
      expect(fresh.filter(Boolean)).toHaveLength(1)

      expect(await counts()).toMatchObject({ payments: 1, completed: 1, entitlements: 1, enrollments: 1, links: 1, audits: 1 })
      expect(H.confirmations).toHaveLength(1)
      expect(await dbHasAccess(L1, C1)).toBe(true)
    })
  })

  // ═══ A11 delayed confirmation ════════════════════════════════════════════
  describe('A11 no webhook ever arrives', () => {
    it('the sweep leaves a young attempt to its notification, then completes it from the API once it is stale', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      expect((await sweep()).body).toMatchObject({ ok: true, checked: 0 })
      expect((await rowFor(txId)).status).toBe('processing')

      await age(txId, 16)
      expect((await sweep()).body).toMatchObject({ checked: 1, completed: 1 })
      expect(txRequests(txId).every(q => q.key === 'secret')).toBe(true)
      expect((await rowFor(txId)).status).toBe('completed')
      expect(await counts()).toMatchObject({ completed: 1, entitlements: 1, enrollments: 1 })
      expect(await dbHasAccess(L1, C1)).toBe(true)
      expect(H.confirmations).toHaveLength(1)
    })

    it('the sweep refuses an unauthenticated caller', async () => {
      expect((await sweep(null)).status).toBe(401)
      expect((await sweep('Bearer wrong-cron-secret-000000000')).status).toBe(401)
    })
  })

  // ═══ A12 provider timeout ════════════════════════════════════════════════
  describe('A12 Bictorys does not answer the charge', () => {
    it.each(['TimeoutError', 'AbortError'] as const)('%s: provider message, no URL, row closed expired (provider_request_timeout); a retry works', async (fault) => {
      B.chargeFault = fault
      expect(await checkout(user(L1), C1)).toEqual({ error: PROVIDER_DOWN })
      const [closed] = await asSuper(`select * from public.payments where user_id = $1`, [L1])
      expect(closed).toMatchObject({ status: 'expired', failure_reason: 'provider_request_timeout', provider_token: null, provider: 'bictorys' })

      const retry = await checkout(user(L1), C1)
      expect(retry.redirectUrl).toMatch(/^https:\/\/checkout\.test\.bictorys\.com\/pay\//)
      const txId = retry.redirectUrl!.split('/').pop()!
      expect(await rowFor(txId)).toMatchObject({ status: 'processing' })
      expect(chargeRequests()).toHaveLength(2)
      expect(await counts()).toMatchObject({ payments: 2, completed: 0 })
    })

    it('a network failure closes the attempt the same way (provider_request_network_error)', async () => {
      B.chargeFault = 'network'
      expect(await checkout(user(L1), C1)).toEqual({ error: PROVIDER_DOWN })
      expect(await asSuper(`select status, failure_reason from public.payments where user_id = $1`, [L1]))
        .toEqual([{ status: 'expired', failure_reason: 'provider_request_network_error' }])
    })
  })

  // ═══ A13 interrupted activation ══════════════════════════════════════════
  describe('A13 complete_payment fails once', () => {
    it('webhook: 503, stays processing, no entitlement; the retried webhook completes it exactly once', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      const raw = webhookBody(txId)
      H.rpcFaultFor = { fn: 'complete_payment', error: { message: 'simulated', code: 'XX000' } }
      const first = await webhook(txId, {}, { raw })
      H.rpcFaultFor = null
      expect(first).toMatchObject({ status: 503, body: { detail: 'refused:unknown_error' } })
      expect((await rowFor(txId)).status).toBe('processing')
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0, enrollments: 0 })
      expect(await exceptionFor(txId)).toMatchObject({ state: 'watching', last_signal: 'paid_hint' })

      expect((await webhook(txId, {}, { raw })).body.detail).toBe('completed')
      await age(txId, 20)
      await sweep()
      expect(await counts()).toMatchObject({ completed: 1, entitlements: 1, enrollments: 1, links: 1, audits: 1 })
      expect(H.confirmations).toHaveLength(1)
      expect(await exceptionFor(txId)).toMatchObject({ state: 'resolved', resolution: 'settled_normally' })
    })

    it('sweep: the first run is refused once, the next run completes it exactly once', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      await age(txId, 20)
      let fired = false
      H.rpcFaultFor = { fn: 'complete_payment', error: { message: 'simulated', code: 'XX000' }, when: () => (fired ? false : (fired = true)) }
      expect((await sweep()).body).toMatchObject({ checked: 1, refused: 1 })
      expect((await rowFor(txId)).status).toBe('processing')
      expect((await counts()).entitlements).toBe(0)
      expect((await sweep()).body).toMatchObject({ checked: 1, completed: 1 })
      await sweep()
      expect(await counts()).toMatchObject({ completed: 1, entitlements: 1, enrollments: 1 })
      expect(H.confirmations).toHaveLength(1)
    })
  })

  // ═══ A14 unauthorized administration ═════════════════════════════════════
  describe('A14 administration: refused without an administrator session; with one, the close asks Bictorys first', () => {
    it('verify and close are refused before anything is read, asked or written', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      const paymentId = (await rowFor(txId)).id as string
      H.denyAdmin = true
      const before = await world()
      const calls = H.dbCalls
      const requests = B.requests.length

      expect(await adminAction('verifyPaytechPayment', { paymentId })).toEqual({ url: '/login?error=forbidden', notice: null })
      expect(await adminAction('closeUnpaidPaytechPayment', { paymentId, reason: NOTE, attest: 'yes' }))
        .toEqual({ url: '/login?error=forbidden', notice: null })

      expect(H.dbCalls - calls).toBe(0)
      expect(B.requests.length).toBe(requests)
      expect(await world()).toEqual(before)

      // The same request from an administrator does act: the refusal was the session.
      H.denyAdmin = false
      expect((await adminAction('verifyPaytechPayment', { paymentId })).notice).toBe('verify_completed')
      expect(await dbHasAccess(L1, C1)).toBe(true)
    })

    it.each([
      ['failed', 'close_refused_provider_says_pending', 'processing', 0],
      ['failed', 'verify_failed', 'failed', 151],
      ['pending', 'close_refused_provider_says_pending', 'processing', 0],
      ['succeeded', 'close_refused_provider_says_paid', 'completed', 0],
    ] as const)('an administrator\'s close asks Bictorys first: API "%s" → %s, row %s (attempt %i minutes old)', async (word, notice, status, minutes) => {
      const txId = await startAndTx(user(L1))
      if (minutes > 0) await age(txId, minutes)
      api(txId, word)
      const paymentId = (await rowFor(txId)).id as string
      expect((await adminAction('closeUnpaidPaytechPayment', { paymentId, reason: NOTE, attest: 'yes' })).notice).toBe(notice)
      expect((await rowFor(txId)).status).toBe(status)
      expect(txRequests(txId).every(q => q.key === 'secret')).toBe(true)
      expect((await counts()).entitlements).toBe(status === 'completed' ? 1 : 0)
    })

    // Found by this suite (the close used to filter provider = 'paytech' and refused every Bictorys
    // row as a race). When Bictorys cannot be read, this close is the ONLY way an attempt can end, so it
    // is pinned.
    it('an administrator can close an unanswerable Bictorys attempt after checking the dashboard', async () => {
      H.bictorysContract = null
      const txId = await startAndTx(user(L1))
      const paymentId = (await rowFor(txId)).id as string
      expect((await adminAction('closeUnpaidPaytechPayment', { paymentId, reason: NOTE, attest: 'yes' })).notice).toBe('close_done')
      expect(await rowFor(txId)).toMatchObject({ status: 'expired', failure_reason: 'manual_reconciliation_unpaid' })
      expect((await checkout(user(L1), C1)).redirectUrl).toMatch(/^https:\/\/checkout\.test\.bictorys\.com\//)
    })
  })

  // ═══ A15 historical PayTech access ═══════════════════════════════════════
  describe('A15 payments taken with PayTech before Bictorys', () => {
    it('a completed PayTech purchase and its access are untouched by Bictorys checkouts, webhooks and sweeps', async () => {
      const legacy = await seedLegacyPaytech({ userId: L1, courseId: C2, amount: PRICE_C2, token: 'tok-legacy-0001', reference: 'SCX-LEGACY-0001', complete: true })
      expect(legacy).toMatchObject({ status: 'completed', provider: 'paytech' })
      expect(await dbHasAccess(L1, C2)).toBe(true)
      const legacyState = async () => ({
        payment: (await asSuper(`select * from public.payments where id = $1`, [legacy.id]))[0],
        entitlements: await asSuper(`select * from public.entitlements where user_id = $1 and course_id = $2`, [L1, C2]),
        enrollments: await asSuper(`select * from public.enrollments where user_id = $1 and course_id = $2`, [L1, C2]),
        links: await asSuper(`select * from public.payment_entitlements where payment_id = $1`, [legacy.id]),
      })
      const before = await legacyState()
      expect(before.entitlements).toHaveLength(1)
      expect(before.entitlements[0]).toMatchObject({ source: 'INDIVIDUAL_PURCHASE', status: 'ACTIVE', external_ref: 'SCX-LEGACY-0001' })

      // A whole Bictorys journey beside it, by the same learner, plus a failed one by another.
      expect(await checkout(user(L1), C2)).toEqual({ error: ENTITLED })
      const txId = await startAndTx(user(L1), C1)
      api(txId, 'succeeded')
      expect((await webhook(txId)).body.detail).toBe('completed')
      const other = await startAndTx(user(L2), C2)
      api(other, 'failed', { amount: PRICE_C2 })
      await age(other, 151)
      expect((await webhook(other, { status: 'failed', amount: PRICE_C2 })).body.detail).toBe('failed')
      await age(txId, 20)
      expect((await sweep()).status).toBe(200)
      expect((await sweep()).status).toBe(200)

      expect(await legacyState()).toEqual(before)
      expect(await dbHasAccess(L1, C2)).toBe(true)
      expect(await dbHasAccess(L1, C1)).toBe(true)
      // The completed PayTech row was never sent to Bictorys, nor to PayTech (no PayTech contract).
      expect(B.requests.some(q => q.url.includes('tok-legacy'))).toBe(false)
      expect(P.statusCalls).toEqual([])
    })

    it('a PayTech attempt in flight is settled through PayTech only, and the Bictorys checkout never resumes it', async () => {
      const legacy = await seedLegacyPaytech({ userId: L2, courseId: C1, amount: PRICE_C1, token: 'tok-legacy-0002', reference: 'SCX-LEGACY-0002', complete: false })

      // PayTech not configured here: nobody can say, so the learner is told it is being verified.
      expect(await checkout(user(L2), C1)).toEqual({ error: expect.stringMatching(VERIFYING), reference: 'SCX-LEGACY-0002' })
      expect(B.requests).toEqual([])
      expect(P.statusCalls).toEqual([])

      // PayTech configured (legacy settlement only) and saying pending: still never resumed.
      paytechEnv()
      H.paytechContract = PAYTECH_FIXTURE_CONTRACT as unknown as Record<string, unknown>
      P.status.set('tok-legacy-0002', { success: 1, payment: { status: 'pending', amount: PRICE_C1, currency: 'XOF', ref_command: 'SCX-LEGACY-0002' } })
      const refused = await checkout(user(L2), C1)
      expect(refused).toEqual({ error: expect.stringMatching(VERIFYING), reference: 'SCX-LEGACY-0002' })
      expect(refused.redirectUrl).toBeUndefined()
      expect(P.statusCalls).toEqual(['tok-legacy-0002'])
      expect(B.requests).toEqual([])
      expect(await counts()).toMatchObject({ payments: 1 })

      // The administrator's « Vérifier » dispatches it to PayTech as well.
      expect((await adminAction('verifyPaytechPayment', { paymentId: legacy.id })).notice).toBe('verify_pending')
      expect(P.statusCalls).toEqual(['tok-legacy-0002', 'tok-legacy-0002'])
      expect(B.requests).toEqual([])

      // PayTech says paid: the sweep settles it through PayTech's adapter, as a PayTech payment.
      P.status.set('tok-legacy-0002', { success: 1, payment: { status: 'completed', amount: PRICE_C1, currency: 'XOF', ref_command: 'SCX-LEGACY-0002' } })
      await age('tok-legacy-0002', 20)
      expect((await sweep()).body).toMatchObject({ checked: 1, completed: 1 })
      expect(await asSuper(`select status, provider, provider_mode from public.payments where id = $1`, [legacy.id]))
        .toEqual([{ status: 'completed', provider: 'paytech', provider_mode: 'test' }])
      expect(await dbHasAccess(L2, C1)).toBe(true)
      expect(B.requests).toEqual([])
      expect(P.statusCalls.every(t => t === 'tok-legacy-0002')).toBe(true)
    })

    it('a Bictorys webhook naming a PayTech order is not acted on, and writes nothing on it', async () => {
      // A PayTech token is never a uuid, so it cannot even be named.
      await seedLegacyPaytech({ userId: L2, courseId: C1, amount: PRICE_C1, token: 'tok-legacy-0003', reference: 'SCX-LEGACY-0003', complete: false })
      const before = await world()
      expect((await webhook('tok-legacy-0003')).status).toBe(400)
      expect(await world()).toEqual(before)

      // Even a uuid-shaped PayTech token is answered "provider_mismatch": no Bictorys read, no settlement.
      const uuidToken = 'c0ffee00-0000-4000-8000-000000000003'
      await seedLegacyPaytech({ userId: L1, courseId: C2, amount: PRICE_C2, token: uuidToken, reference: 'SCX-LEGACY-0004', complete: false })
      const seeded = await world()
      expect(await webhook(uuidToken, { merchantReference: 'SCX-LEGACY-0004', paymentReference: 'SCX-LEGACY-0004', amount: PRICE_C2 }))
        .toMatchObject({ status: 200, body: { detail: 'provider_mismatch' } })
      expect(B.requests).toEqual([])
      expect(await world()).toEqual(seeded)
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0 })
    })
  })

  // ═══ A16 no new PayTech checkout from the Bictorys path ═══════════════════
  describe('A16 the Bictorys path never opens a PayTech payment', () => {
    it('even with PayTech checkout fully configured, only provider=bictorys rows are created and paytech.sn is never called', async () => {
      paytechEnv()
      vi.stubEnv('PAYTECH_CHECKOUT_ENABLED', 'true')
      vi.stubEnv('PAYTECH_CHECKOUT_AUDIENCE', 'public')
      await startAndTx(user(L1), C1)
      await startAndTx(user(L2), C2)
      expect(await asSuper(`select distinct provider from public.payments`)).toEqual([{ provider: 'bictorys' }])
      const calls = (fetch as unknown as { mock: { calls: unknown[][] } }).mock.calls.map(c => String(c[0]))
      expect(calls.some(u => u.includes('paytech.sn'))).toBe(false)
      expect(chargeRequests()).toHaveLength(2)
    })

    it.each(['', 'false', 'TRUE', ' yes'])('BICTORYS_CHECKOUT_ENABLED=%j: refused before anything is read, asked or written', async (v) => {
      vi.stubEnv('BICTORYS_CHECKOUT_ENABLED', v)
      const before = await world()
      const calls = H.dbCalls
      expect(await checkout(user(L1), C1)).toEqual({ error: UNAVAILABLE })
      expect(H.dbCalls - calls).toBe(0)
      expect(B.requests).toEqual([])
      expect(await world()).toEqual(before)
    })

    it('closing sales never strands a payment in flight: the webhook still settles it', async () => {
      const txId = await startAndTx(user(L1))
      vi.stubEnv('BICTORYS_CHECKOUT_ENABLED', '')
      expect(await checkout(user(L1), C2)).toEqual({ error: UNAVAILABLE })
      api(txId, 'succeeded')
      expect((await webhook(txId)).body.detail).toBe('completed')
      expect(await dbHasAccess(L1, C1)).toBe(true)
    })
  })

  // ═══ A17 a test payment on production ════════════════════════════════════
  describe('A17 a test-mode Bictorys payment seen by a production deployment', () => {
    it('is never completed: ineligible (test_payment_in_production) for the webhook, the sweep and the admin; Bictorys is not asked', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      const paymentId = (await rowFor(txId)).id as string
      expect((await rowFor(txId)).provider_mode).toBe('test')

      productionLiveEnv()
      // The test-mode webhook secret is not this deployment's.
      expect((await webhook(txId)).status).toBe(401)
      expect(await webhook(txId, {}, { secret: LIVE_WHS }))
        .toMatchObject({ status: 200, body: { detail: 'ineligible:test_payment_in_production' } })
      expect(await rowFor(txId)).toMatchObject({ status: 'processing', failure_reason: 'test_payment_in_production' })

      await age(txId, 20)
      expect((await sweep()).body).toMatchObject({ checked: 1, ineligible: 1 })
      expect((await adminAction('verifyPaytechPayment', { paymentId })).notice).toBe('verify_ineligible')

      expect(txRequests()).toHaveLength(0)
      expect(B.requests.every(q => q.key === 'public')).toBe(true)
      expect((await rowFor(txId)).status).toBe('processing')
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0, enrollments: 0 })
      expect(await dbHasAccess(L1, C1)).toBe(false)
    })

    it('and a database marked live refuses to complete it on its own', async () => {
      const txId = await startAndTx(user(L1))
      const row = await rowFor(txId)
      await setEnvironment('live')
      await expect(asRole('service_role', null,
        `select public.complete_payment('bictorys', 'test', $1, $2, $2, $3, 'XOF')`, [txId, row.reference, PRICE_C1]))
        .rejects.toMatchObject({ detail: expect.stringContaining('test_payment_in_live_database') })
      expect((await rowFor(txId)).status).toBe('processing')
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0, enrollments: 0, audits: 0 })
      expect(await dbHasAccess(L1, C1)).toBe(false)
    })

    it('a non-production deployment refuses to act on a database marked live', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      await setEnvironment('live')
      expect(await webhook(txId)).toMatchObject({ status: 503, body: { error: 'unavailable' } })
      expect(await checkout(user(L1), C2)).toEqual({ error: UNAVAILABLE })
      expect((await rowFor(txId)).status).toBe('processing')
      expect(await counts()).toMatchObject({ payments: 1, completed: 0, entitlements: 0 })
    })
  })

  // ═══ A18 packs ═══════════════════════════════════════════════════════════
  describe('A18 a course pack bought through Bictorys (startPackCheckout)', () => {
    /** 065's two packs, composed from the seven paid courses by their V8 code, as the PayTech harness does. */
    const PACKS_V4 = [
      ['PACK-CONSEILLER', 'C1-F1', 1], ['PACK-CONSEILLER', 'C1-F2', 2], ['PACK-CONSEILLER', 'C1-F3', 3],
      ['PACK-CONSEILLER', 'C2-F4', 4],
      ['PACK-MANAGER', 'C2-F1', 1], ['PACK-MANAGER', 'C2-F2', 2], ['PACK-MANAGER', 'C2-F5', 3],
    ] as const
    const CONSEILLER = ['C1-F1', 'C1-F2', 'C1-F3', 'C2-F4'] as const
    let ids: Record<string, string>

    beforeEach(async () => {
      // resetWorld emptied the catalogue, which cascades to the packs' composition.
      await seedCatalogueCodes()
      for (const [pack, code, position] of PACKS_V4) {
        await asSuper(`insert into public.course_pack_courses (pack_id, course_id, position)
          select p.id, c.id, $3 from public.course_packs p, public.courses c where p.code = $1 and c.code = $2
          on conflict do nothing`, [pack, code, position])
      }
      ids = Object.fromEntries((await asSuper(`select code, id from public.courses where code is not null`)).map(r => [r.code, r.id]))
    })

    const packRow = async (code: string) =>
      (await asSuper(`select id, price::int as price from public.course_packs where code = $1`, [code]))[0] as { id: string; price: number }
    const windows = (userId: string) => asSuper(`select course_id, source, status, starts_at, expires_at,
        (expires_at = starts_at + interval '6 months') as six_months,
        (abs(extract(epoch from (starts_at - now()))) < 120) as opened_now
      from public.entitlements where user_id = $1 order by created_at, course_id`, [userId])
    async function packTx(u: U, code: string, ack?: unknown) {
      const r = await packCheckout(u, code, ack)
      expect(r.error, `pack checkout refused: ${r.error}`).toBeUndefined()
      return r.redirectUrl!.split('/').pop()!
    }

    it('(a) ONE Bictorys payment at the pack price; completion opens EVERY course of the pack at the same instant for six months; one email', async () => {
      const pack = await packRow('PACK-CONSEILLER')
      expect(pack.price).toBe(37_900)

      const r = await packCheckout(user(L1), 'PACK-CONSEILLER')
      expect(r).toEqual({ redirectUrl: expect.stringMatching(/^https:\/\/checkout\.test\.bictorys\.com\/pay\//) })
      const txId = r.redirectUrl!.split('/').pop()!
      const row = await rowFor(txId)
      expect(row).toMatchObject({
        user_id: L1, course_id: null, pack_id: pack.id, amount: pack.price, currency: 'XOF',
        status: 'processing', provider: 'bictorys', provider_mode: 'test', provider_token: txId,
      })
      expect(row.metadata).toMatchObject({ provider: 'bictorys', checkoutUrl: r.redirectUrl, pack: { code: 'PACK-CONSEILLER', ownedCourseIds: [] } })
      expect(new Set(row.metadata.pack.courseIds)).toEqual(new Set(CONSEILLER.map(c => ids[c])))
      expect(chargeRequests()).toHaveLength(1)
      expect(chargeRequests()[0]).toMatchObject({ key: 'public', body: { amount: pack.price, currency: 'XOF', merchantReference: row.reference } })

      api(txId, 'succeeded', { amount: pack.price })
      expect(await webhook(txId, { amount: pack.price })).toMatchObject({ status: 200, body: { detail: 'completed' } })
      expect(txRequests(txId).map(q => q.key)).toEqual(['secret'])

      const ents = await windows(L1)
      expect(ents).toHaveLength(4)
      expect(new Set(ents.map(e => e.course_id))).toEqual(new Set(CONSEILLER.map(c => ids[c])))
      expect(new Set(ents.map(e => String(e.starts_at))).size).toBe(1)
      expect(new Set(ents.map(e => String(e.expires_at))).size).toBe(1)
      expect(ents.every(e => e.six_months && e.opened_now && e.source === 'INDIVIDUAL_PURCHASE' && e.status === 'ACTIVE')).toBe(true)
      for (const c of CONSEILLER) expect(await dbHasAccess(L1, ids[c]), c).toBe(true)
      expect(await dbHasAccess(L1, ids['C2-F1'])).toBe(false)

      const done = await rowFor(txId)
      expect(done.status).toBe('completed')
      expect(await asSuper(`select count(*)::int as n from public.enrollments where user_id = $1 and payment_id = $2`, [L1, done.id]))
        .toEqual([{ n: 4 }])
      expect(await asSuper(`select count(*)::int as n, bool_and(not preexisting) as fresh from public.payment_entitlements where payment_id = $1`, [done.id]))
        .toEqual([{ n: 4, fresh: true }])
      const audits = await asSuper(`select metadata from public.audit_log where event_type = 'payment.completed'`)
      expect(audits).toHaveLength(1)
      expect(audits[0].metadata).toMatchObject({ courseId: null, packId: pack.id, provider: 'bictorys' })
      expect(audits[0].metadata.items).toHaveLength(4)
      expect(H.confirmations).toHaveLength(1)
      expect(H.confirmations[0].to).toBe('l1@example.test')
      expect(H.confirmations[0].data.packCourses).toHaveLength(4)

      // A repeat delivery adds nothing; the pack, now fully owned, is not sold again.
      expect((await webhook(txId, { amount: pack.price })).body.detail).toBe('already_completed')
      expect(await windows(L1)).toHaveLength(4)
      expect(H.confirmations).toHaveLength(1)
      expect((await packCheckout(user(L1), 'PACK-CONSEILLER', CONSEILLER.map(c => ids[c]))).error).toMatch(/déjà accès à toutes/)
      expect(chargeRequests()).toHaveLength(1)
    })

    it('(b) a course in flight blocks its pack, a pack in flight blocks its courses: the right message, the other reference, no second charge', async () => {
      const pack = await packRow('PACK-CONSEILLER')

      // A course attempt in flight blocks the pack containing it.
      const course = await startAndTx(user(L1), ids['C1-F2'])
      api(course, 'pending', { amount: 9900 })
      const blocked = await packCheckout(user(L1), 'PACK-CONSEILLER')
      expect(blocked).toEqual({
        error: expect.stringMatching(/^Un paiement est déjà en cours pour une formation de ce pack\./),
        reference: (await rowFor(course)).reference,
      })
      expect(chargeRequests()).toHaveLength(1)
      expect(await asSuper(`select count(*)::int as n from public.payments where pack_id is not null`)).toEqual([{ n: 0 }])
      // …and the database refuses that overlap on its own.
      await expect(asRole('service_role', null, `insert into public.payments
          (user_id, pack_id, amount, currency, method, status, reference, provider, provider_mode)
          values ($1, $2, $3, 'XOF', 'card', 'pending', 'SCX-OVERLAP-B001', 'bictorys', 'test')`, [L1, pack.id, pack.price]))
        .rejects.toMatchObject({ detail: expect.stringContaining('inflight_overlap') })

      // A pack attempt in flight blocks every course of it.
      const packTxId = await packTx(user(L2), 'PACK-CONSEILLER')
      api(packTxId, 'pending', { amount: pack.price })
      const packRef = (await rowFor(packTxId)).reference
      for (const code of CONSEILLER) {
        expect(await checkout(user(L2), ids[code]), code).toEqual({
          error: expect.stringMatching(/^Un paiement est déjà en cours pour un pack contenant cette formation\./),
          reference: packRef,
        })
      }
      expect(chargeRequests()).toHaveLength(2)
      expect(await asSuper(`select count(*)::int as n from public.payments where user_id = $1`, [L2])).toEqual([{ n: 1 }])

      // The same pack again is RESUMED, never charged twice.
      expect(await packCheckout(user(L2), 'PACK-CONSEILLER'))
        .toEqual({ redirectUrl: `https://checkout.test.bictorys.com/pay/${packTxId}`, resumed: true, reference: packRef })
      expect(chargeRequests()).toHaveLength(2)

      // A course outside the pack is unaffected.
      expect((await checkout(user(L2), ids['C2-F1'])).redirectUrl).toMatch(/^https:\/\/checkout\.test\.bictorys\.com\//)
      expect(chargeRequests()).toHaveLength(3)
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0 })
    })

    it('(c) the owned-course warning must be acknowledged for exactly what is owned; any mismatch is refused with nothing written or charged', async () => {
      const pack = await packRow('PACK-CONSEILLER')
      await asSuper(`insert into public.entitlements (user_id, course_id, source, status) values ($1, $2, 'MANUAL_ADMIN', 'ACTIVE')`, [L1, ids['C1-F1']])
      const before = await world()

      const silent = await packCheckout(user(L1), 'PACK-CONSEILLER')
      expect(silent.error).toMatch(/possédez déjà/)
      expect(silent.error).toContain('Formation C1-F1')
      expect((await packCheckout(user(L1), 'PACK-CONSEILLER', [])).error).toMatch(/possédez déjà/)
      for (const ack of [
        [ids['C1-F2']],                               // not the owned course
        [ids['C1-F1'], ids['C1-F2']],                 // more than the owned course
        ['not-a-uuid'],                               // not an id
        ids['C1-F1'],                                 // not a list
        Array.from({ length: 21 }, () => ids['C1-F1']), // too long
      ]) {
        expect((await packCheckout(user(L1), 'PACK-CONSEILLER', ack)).error, JSON.stringify(ack).slice(0, 60)).toMatch(/ont changé/)
      }
      expect(await world()).toEqual(before)
      expect(B.requests).toEqual([])

      // Acknowledged for exactly that course: sold, and the owned course is linked, never re-dated.
      const txId = await packTx(user(L1), 'PACK-CONSEILLER', [ids['C1-F1']])
      const row = await rowFor(txId)
      expect(row.metadata.pack).toMatchObject({ code: 'PACK-CONSEILLER', ownedCourseIds: [ids['C1-F1']] })
      api(txId, 'succeeded', { amount: pack.price })
      expect((await webhook(txId, { amount: pack.price })).body.detail).toBe('completed')
      expect(await asSuper(`select source, status, expires_at from public.entitlements where user_id = $1 and course_id = $2`, [L1, ids['C1-F1']]))
        .toEqual([{ source: 'MANUAL_ADMIN', status: 'ACTIVE', expires_at: null }])
      expect(await asSuper(`select course_id from public.payment_entitlements where payment_id = $1 and preexisting`, [row.id]))
        .toEqual([{ course_id: ids['C1-F1'] }])
      expect((await windows(L1)).filter(e => e.source === 'INDIVIDUAL_PURCHASE' && e.six_months)).toHaveLength(3)
    })
  })

  // ═══ A19 statuses the contract does not map ══════════════════════════════
  describe('A19 "authorized" and "reversed" are not mapped: they fail closed and reach a person', () => {
    it('webhook claiming "succeeded" while the API says authorized, then reversed; and the sweep: never completed, a record for a person, no entitlement', async () => {
      const txId = await startAndTx(user(L1))
      const reference = (await rowFor(txId)).reference as string
      api(txId, 'authorized')
      H.logs = []
      expect(await webhook(txId, { status: 'succeeded' }))
        .toMatchObject({ status: 503, body: { detail: 'unsettled:status_unrecognised' } })
      expect(await rowFor(txId)).toMatchObject({ status: 'processing', failure_reason: 'settlement_unknown:status_unrecognised' })
      // The authentic paid claim is watched; the word itself waits for the next status check.
      expect(await exceptionFor(txId)).toMatchObject({ state: 'watching', last_signal: 'paid_hint' })
      // Only key paths of the answer reach the log: never its values.
      const shapes = H.logs.map(l => (l.args[0] as { shape?: string[] } | undefined)?.shape).filter(Boolean) as string[][]
      expect(shapes.length).toBeGreaterThan(0)
      expect(shapes[0]).toEqual(expect.arrayContaining(['id', 'status', 'amount', 'currency', 'merchantReference']))
      expect(JSON.stringify(shapes)).not.toContain('authorized')
      expect(JSON.stringify(shapes)).not.toContain(reference)

      await age(txId, 20)
      expect((await sweep()).body).toMatchObject({ checked: 1, unknown: 1 })
      expect(await exceptionFor(txId)).toMatchObject({ state: 'open', provider_answer: 'settlement_status_unrecognised' })

      api(txId, 'reversed')
      expect((await webhook(txId, { status: 'succeeded' })).body.detail).toBe('unsettled:status_unrecognised')
      expect((await sweep()).body).toMatchObject({ checked: 1, unknown: 1 })
      expect((await adminAction('verifyPaytechPayment', { paymentId: (await rowFor(txId)).id })).notice).toBe('verify_unknown')

      expect((await rowFor(txId)).status).toBe('processing')
      expect(await exceptionFor(txId)).toMatchObject({ state: 'open', provider_answer: 'settlement_status_unrecognised' })
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0, enrollments: 0, links: 0, exceptions: 1 })
      expect(await dbHasAccess(L1, C1)).toBe(false)
      expect(H.confirmations).toHaveLength(0)
      expect(txRequests(txId).every(q => q.key === 'secret')).toBe(true)
      // The learner cannot pay again on top of it.
      const again = await checkout(user(L1), C1)
      expect(again.redirectUrl).toBeUndefined()
      expect(again.error).toMatch(/en cours de vérification/)
      expect(chargeRequests()).toHaveLength(1)
    })

    it.each(['authorized', 'reversed'])('the sweep alone, API "%s": never completed, an open record for a person, no entitlement', async (word) => {
      const txId = await startAndTx(user(L1))
      api(txId, word)
      await age(txId, 20)
      expect((await sweep()).body).toMatchObject({ checked: 1, unknown: 1 })
      expect(await rowFor(txId)).toMatchObject({ status: 'processing', failure_reason: 'settlement_unknown:status_unrecognised' })
      expect(await exceptionFor(txId)).toMatchObject({ state: 'open', provider_answer: 'settlement_status_unrecognised' })
      expect(H.emails.map(m => m.to).sort()).toEqual([...OWNERS].sort())
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0, exceptions: 1 })
      expect(await dbHasAccess(L1, C1)).toBe(false)
    })

    it('"reversed" on a COMPLETED payment reaches a person and revokes nothing', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      expect((await webhook(txId)).body.detail).toBe('completed')
      const before = await rowFor(txId)
      api(txId, 'reversed')
      await sweep()
      expect(await exceptionFor(txId)).toMatchObject({ state: 'open', provider_answer: 'settlement_status_unrecognised' })
      expect(await rowFor(txId)).toMatchObject({ status: 'completed', completed_at: before.completed_at, entitlement_id: before.entitlement_id })
      expect(await counts()).toMatchObject({ completed: 1, entitlements: 1 })
      expect(await dbHasAccess(L1, C1)).toBe(true)
    })
  })

  // ═══ A20 the exception queue's re-check ══════════════════════════════════
  describe('A20 « Revérifier » in the exception queue asks Bictorys, never PayTech', () => {
    /** PayTech fully able to answer, so that a mis-dispatch would show as a PayTech call. */
    function payTechReady(txId: string) {
      paytechEnv()
      H.paytechContract = PAYTECH_FIXTURE_CONTRACT as unknown as Record<string, unknown>
      P.status.set(txId, { success: 1, payment: { status: 'completed', amount: PRICE_C1, currency: 'XOF', ref_command: 'SCX-NONE' } })
    }

    it('on an in-flight Bictorys payment held for its amount: one transaction read with the secret key, no PayTech call, nothing completed', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded', { amount: PRICE_C1 - 5000 })
      await webhook(txId)
      const e = await exceptionFor(txId)
      expect(e).toMatchObject({ state: 'open', last_signal: 'completion_refused' })
      payTechReady(txId)
      const reads = txRequests(txId).length
      const before = await counts()

      expect(await recheckExceptionAction(e.id)).toEqual({ url: expect.stringContaining('filter=exceptions'), notice: 'exception_rechecked' })
      expect(txRequests(txId)).toHaveLength(reads + 1)
      expect(txRequests(txId).at(-1)!.key).toBe('secret')
      expect(P.statusCalls).toEqual([])
      expect(chargeRequests()).toHaveLength(1)
      expect((await rowFor(txId)).status).toBe('processing')
      expect(await counts()).toEqual(before)
      const [audit] = await asSuper(`select metadata from public.audit_log where event_type = 'payment.verification_requested'`)
      expect(audit.metadata).toMatchObject({ exceptionId: e.id, paymentId: (await rowFor(txId)).id, result: 'refused' })
    })

    it('on a completed Bictorys payment: Bictorys now saying "reversed" reaches a person; the payment and access stand; PayTech is not asked', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      const raw = webhookBody(txId)
      expect((await webhook(txId, {}, { raw })).body.detail).toBe('completed')
      // A clean completion leaves no record; a repeated delivery is what puts one in the queue.
      expect(await exceptionFor(txId)).toBeNull()
      expect((await webhook(txId, {}, { raw })).body.detail).toBe('already_completed')
      const e = await exceptionFor(txId)
      expect(e).toMatchObject({ state: 'resolved', resolution: 'settled_normally', repeat_count: 1 })
      payTechReady(txId)
      api(txId, 'reversed')
      const reads = txRequests(txId).length

      expect((await recheckExceptionAction(e.id)).notice).toBe('exception_rechecked')
      expect(txRequests(txId)).toHaveLength(reads + 1)
      expect(txRequests(txId).at(-1)!.key).toBe('secret')
      expect(P.statusCalls).toEqual([])
      expect(await exceptionFor(txId)).toMatchObject({ state: 'open', provider_answer: 'settlement_status_unrecognised' })
      expect((await rowFor(txId)).status).toBe('completed')
      expect(await counts()).toMatchObject({ completed: 1, entitlements: 1 })
      expect(await dbHasAccess(L1, C1)).toBe(true)
    })

    it('with no contract in force it asks nobody and changes nothing', async () => {
      const txId = await startAndTx(user(L1))
      H.bictorysContract = null
      await webhook(txId)
      const e = await exceptionFor(txId)
      expect(e).toMatchObject({ state: 'watching', last_signal: 'paid_hint' })
      payTechReady(txId)
      const before = await world()
      expect((await recheckExceptionAction(e.id)).notice).toBe('exception_rechecked')
      expect(txRequests()).toEqual([])
      expect(P.statusCalls).toEqual([])
      const after = await world()
      expect({ ...after, audit: undefined, payments: after.payments.map(({ failure_reason: _f, ...p }: any) => p) })
        .toEqual({ ...before, audit: undefined, payments: before.payments.map(({ failure_reason: _f, ...p }: any) => p) })
    })

    it('refused without an administrator session, before anything is read', async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded', { amount: 1000 })
      await webhook(txId)
      const e = await exceptionFor(txId)
      H.denyAdmin = true
      const calls = H.dbCalls
      const reads = B.requests.length
      expect(await recheckExceptionAction(e.id)).toEqual({ url: '/login?error=forbidden', notice: null })
      expect(H.dbCalls - calls).toBe(0)
      expect(B.requests.length).toBe(reads)
    })
  })

  // ═══ A21 one sweep at a time ═════════════════════════════════════════════
  describe('A21 the hourly sweep never overlaps itself', () => {
    const lost = async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      await age(txId, 20)
      return txId
    }
    /** One run settles the payment, then re-reads it among the completed ones. */
    const ONE_RUN = 2
    const finished = async () => (await asSuper(`select count(*)::int as n from public.audit_log where event_type = 'payment.reconciliation_sweep_finished'`))[0].n

    it('two runs at once: one works, the other does nothing and says so', async () => {
      const txId = await lost()
      const runs = await Promise.all([sweep(undefined, { sameHour: true }), sweep(undefined, { sameHour: true }), sweep(undefined, { sameHour: true })])
      expect(runs.map(r => r.status)).toEqual([200, 200, 200])
      expect(runs.filter(r => r.body.completed === 1)).toHaveLength(1)
      expect(runs.filter(r => r.body.skipped === 1).map(r => r.body)).toEqual([{ ok: true, skipped: 1 }, { ok: true, skipped: 1 }])
      expect(txRequests(txId)).toHaveLength(ONE_RUN)
      expect(await finished()).toBe(1)
      expect(await counts()).toMatchObject({ completed: 1, entitlements: 1 })
    })

    it('the same run delivered again just after it finished is skipped; the next hour runs', async () => {
      const txId = await lost()
      expect((await sweep(undefined, { sameHour: true })).body).toMatchObject({ completed: 1 })
      expect((await sweep(undefined, { sameHour: true })).body).toEqual({ ok: true, skipped: 1 })
      expect(txRequests(txId)).toHaveLength(ONE_RUN)
      await asSuper(`update public.rate_limits set expires_at = now() - interval '1 second' where key like 'lease:payment-sweep:%'`)
      expect((await sweep(undefined, { sameHour: true })).body).toMatchObject({ completedChecked: 1 })
      expect(await finished()).toBe(2)
    })

    it('a lease nobody could confirm is not held: 503, and Bictorys is not asked', async () => {
      const txId = await lost()
      H.rpcFaultFor = { fn: 'check_rate_limit', error: { message: 'simulated' } }
      expect(await sweep()).toEqual({ status: 503, body: { error: 'retry' } })
      expect(txRequests(txId)).toHaveLength(0)
      H.rpcFaultFor = null
      expect((await sweep()).body).toMatchObject({ completed: 1 })
    })

    it('a stranger takes no lease, and neither does a deployment that may not act on this database', async () => {
      await sweep('Bearer wrong-cron-secret-000000000')
      await setEnvironment('live')
      expect((await sweep()).status).toBe(503)
      expect(await asSuper(`select key from public.rate_limits`)).toEqual([])
    })

    it('hourly runs send the daily price summary once a day', async () => {
      for (let hour = 0; hour < 5; hour++) expect((await sweep()).status).toBe(200)
      expect(H.integrityRuns).toBe(1)
      await asSuper(`update public.rate_limits set expires_at = now() - interval '1 second' where key like 'lease:commercial-integrity:%'`)
      await sweep()
      expect(H.integrityRuns).toBe(2)
    })

    it('the lease outlives the longest run, ends before the next, and its key says nothing', async () => {
      const { SWEEP_LEASE_MS, DAILY_CHECK_LEASE_MS, leaseKey } = await import('@/lib/payments/sweep-lease')
      const { maxDuration } = await import('@/app/api/payments/paytech/reconcile/route')
      expect(SWEEP_LEASE_MS).toBeGreaterThan(maxDuration * 1000)
      expect(SWEEP_LEASE_MS).toBeLessThan(60 * 60 * 1000)
      // Free again for the same hour tomorrow, and never twice in one day.
      expect(DAILY_CHECK_LEASE_MS).toBeGreaterThan(23 * 60 * 60 * 1000)
      expect(DAILY_CHECK_LEASE_MS).toBeLessThan(24 * 60 * 60 * 1000)
      expect(leaseKey('payment-sweep', CRON)).not.toContain(CRON)
      expect(leaseKey('payment-sweep', CRON)).not.toBe(leaseKey('payment-sweep', `${CRON}2`))
    })
  })

  // ═══ A22 refunds ═════════════════════════════════════════════════════════
  describe('A22 a refund made in the Bictorys dashboard', () => {
    const paid = async () => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      expect((await webhook(txId)).body.detail).toBe('completed')
      return txId
    }
    const refundOf = (txId: string) => transaction(txId, 'succeeded', { id: transactionOf(txId, 9), type: 'refund' })

    // How Bictorys lists a refund has not been observed: both documented readings are covered.
    it.each([
      ['the payment itself becomes "reversed"', (txId: string) => [transaction(txId, 'reversed')]],
      ['a "refund" is listed beside the payment', (txId: string) => [transaction(txId, 'succeeded'), refundOf(txId)]],
      ['a "refund" that names no order is listed beside the payment', (txId: string) => [transaction(txId, 'succeeded'), { ...refundOf(txId), merchantReference: null }]],
    ])('%s: the next sweep tells a person, who records it; the payment becomes refunded and access is left to them', async (_label, list) => {
      const txId = await paid()
      B.tx.set(txId, list(txId))
      await sweep()
      const e = await exceptionFor(txId)
      expect(e).toMatchObject({ state: 'open', provider_answer: 'settlement_status_unrecognised', provider_amount: null })
      expect((await rowFor(txId)).status, 'nothing moves by itself').toBe('completed')
      const html = await queueHtml()
      expect(html).toContain('Bictorys donne un état inhabituel (remboursement ou contestation possible)')
      expect(html, 'nobody is told to refund what is already refunded').toContain('ne remboursez pas une seconde fois')
      expect(html).not.toContain('payée deux fois')

      expect(await exceptionAction('requireExceptionRefund', e.id)).toBe('exception_require_refund_done')
      expect(await exceptionAction('recordExceptionRefund', e.id, {
        externalReference: 'BICTORYS-REFUND-0001', amount: String(PRICE_C1), currency: 'XOF', refundedOn: new Date().toISOString().slice(0, 10),
      })).toBe('exception_refund_recorded_access_live')
      expect(await exceptionFor(txId)).toMatchObject({ state: 'resolved', resolution: 'refund_confirmed', refund_amount: PRICE_C1 })
      expect((await rowFor(txId)).status).toBe('refunded')
      expect(await dbHasAccess(L1, C1), 'revoking access is a separate decision').toBe(true)

      // Asked again every hour, Bictorys says nothing new: nobody is called back.
      await sweep()
      await sweep()
      expect(await exceptionFor(txId)).toMatchObject({ state: 'resolved', post_settlement_report_at: null })
    })

    it('a refund never counts as a second payment, and never completes an order', async () => {
      const txId = await startAndTx(user(L1))
      B.tx.set(txId, [transaction(txId, 'succeeded'), refundOf(txId)])
      expect((await webhook(txId)).status).not.toBe(500)
      await age(txId, 20)
      await sweep()
      expect(await counts()).toMatchObject({ completed: 0, entitlements: 0 })
      expect(await exceptionFor(txId)).toMatchObject({ state: 'open', provider_amount: null })
    })

    it('an order paid twice: the queue says to refund the extra payment and keep the sale; done so, the sale and the access stand', async () => {
      const txId = await paid()
      const both = [transaction(txId, 'succeeded'), transaction(txId, 'succeeded', { id: transactionOf(txId, 2) })]
      B.tx.set(txId, both)
      await sweep()
      const e = await exceptionFor(txId)
      expect(e).toMatchObject({ state: 'open', provider_amount: 2 * PRICE_C1 })
      const html = await queueHtml()
      expect(html).toMatch(/Bictorys indique 90\s000 XOF reçus pour une commande de 45\s000 XOF/)
      expect(html).toContain('si le paiement en trop y est déjà remboursé, ne')
      expect(html).toContain('Sinon, remboursez seulement celui-là')
      expect(html).not.toContain('PayTech')

      // The administrator refunds the second payment at Bictorys, then closes the record.
      B.tx.set(txId, [both[0], { ...both[1], status: 'reversed' }])
      expect(await exceptionAction('dismissException', e.id)).toBe('exception_dismiss_done')
      await sweep()
      await sweep()
      expect(await rowFor(txId)).toMatchObject({ status: 'completed' })
      expect(await dbHasAccess(L1, C1)).toBe(true)
      expect(await counts()).toMatchObject({ completed: 1, entitlements: 1 })
      expect(await exceptionFor(txId)).toMatchObject({ state: 'resolved', resolution: 'nothing_to_return', post_settlement_report_at: null })
    })

    it('an order paid twice whose extra payment is then listed as a refund: the record comes back once, and never says to refund again', async () => {
      const txId = await paid()
      const both = [transaction(txId, 'succeeded'), transaction(txId, 'succeeded', { id: transactionOf(txId, 2) })]
      B.tx.set(txId, both)
      await sweep()
      const e = await exceptionFor(txId)
      B.tx.set(txId, [...both, refundOf(txId)])
      expect(await exceptionAction('dismissException', e.id)).toBe('exception_dismiss_done')
      await sweep()
      expect(await exceptionFor(txId)).toMatchObject({ state: 'open', provider_answer: 'settlement_status_unrecognised', provider_amount: 2 * PRICE_C1 })
      const html = await queueHtml()
      expect(html).toContain('Un remboursement a peut-être déjà été fait')
      expect(html).not.toContain('remboursez seulement celui-là')

      expect(await exceptionAction('dismissException', e.id)).toBe('exception_dismiss_done')
      await sweep()
      await sweep()
      expect(await exceptionFor(txId)).toMatchObject({ state: 'resolved', resolution: 'nothing_to_return' })
      expect(await rowFor(txId)).toMatchObject({ status: 'completed' })
      expect(await dbHasAccess(L1, C1)).toBe(true)
    })

    it('an order paid twice before it completed: the queue says how to keep the sale, and those steps work', async () => {
      const txId = await startAndTx(user(L1))
      B.tx.set(txId, [transaction(txId, 'succeeded'), transaction(txId, 'succeeded', { id: transactionOf(txId, 2) })])
      expect((await webhook(txId)).body.detail).toBe('refused:settlement_amount_mismatch')
      const html = await queueHtml()
      expect(html).toContain('L’accès n’est pas ouvert. Pour garder la vente')
      expect(html).not.toContain('marquerait la vente entière')

      await asSuper(`insert into public.entitlements (user_id, course_id, source, status) values ($1, $2, 'MANUAL_ADMIN', 'ACTIVE')`, [L1, C1])
      const e = await exceptionFor(txId)
      expect(await exceptionAction('recordExceptionAccess', e.id)).toBe('exception_record_access_done')
      expect(await exceptionFor(txId)).toMatchObject({ state: 'resolved' })
      expect(await dbHasAccess(L1, C1)).toBe(true)
    })

    it('a refund notification claims no payment: it makes the check happen at once, and asks nobody for a second refund', async () => {
      const txId = await paid()
      B.tx.set(txId, [transaction(txId, 'succeeded'), refundOf(txId)])
      expect(await webhook(txId, { id: transactionOf(txId, 9), type: 'refund' })).toMatchObject({ status: 200 })
      const e = await exceptionFor(txId)
      expect(e).toMatchObject({ state: 'open', first_signal: 'amount_mismatch', provider_answer: 'settlement_status_unrecognised', provider_amount: null })
      expect(await queueHtml()).not.toMatch(/Il peut s’agir\s+d’un (autre|second) paiement/)

      // Recorded as refunded, a repeat of it blocks nobody.
      expect(await exceptionAction('requireExceptionRefund', e.id)).toBe('exception_require_refund_done')
      expect(await exceptionAction('recordExceptionRefund', e.id, {
        externalReference: 'BICTORYS-REFUND-0002', amount: String(PRICE_C1), currency: 'XOF', refundedOn: new Date().toISOString().slice(0, 10),
      })).toBe('exception_refund_recorded_access_live')
      expect(await webhook(txId, { id: transactionOf(txId, 9), type: 'refund', note: 'again' })).toMatchObject({ status: 200 })
      expect(await exceptionFor(txId)).toMatchObject({ state: 'resolved', resolution: 'refund_confirmed', post_settlement_report_at: null })
    })
  })

  // ═══ A23 a refund long after the sale ════════════════════════════════════
  describe('A23 a completed order is still asked about long after the sale', () => {
    const DAY = 24 * 60
    const paidDaysAgo = async (days: number) => {
      const txId = await startAndTx(user(L1))
      api(txId, 'succeeded')
      expect((await webhook(txId)).body.detail).toBe('completed')
      await age(txId, days * DAY)
      B.requests = []
      return txId
    }
    /** `n` completed orders, one a minute, the newest `newestMinutes` old. Bictorys says each is paid. */
    const seedCompleted = async (n: number, newestMinutes: number) => {
      await db.exec(`alter table public.payments disable trigger payments_transition_guard;
        insert into public.payments (amount, currency, method, status, reference, provider, provider_mode, provider_token, created_at, completed_at)
        select ${PRICE_C1}, 'XOF', 'card', 'completed', 'OLD-' || lpad(g::text, 6, '0'), 'bictorys', 'test', 'b1c70000-0000-4000-9000-' || lpad(g::text, 12, '0'),
               now() - make_interval(mins => ${newestMinutes} + ${n} - g), now()
          from generate_series(1, ${n}) g;
        alter table public.payments enable trigger payments_transition_guard;`)
      for (let g = 1; g <= n; g++) {
        const id = `b1c70000-0000-4000-9000-${String(g).padStart(12, '0')}`
        B.refs.set(id, `OLD-${String(g).padStart(6, '0')}`)
        api(id, 'succeeded')
      }
    }
    const asked = () => txRequests().map(r => Number(new URL(r.url).searchParams.get('payment_reference')!.slice('OLD-'.length)))
    /** Consecutive hourly runs, on a clock that starts on the hour. */
    const hourlyRuns = async (n: number) => {
      const start = Math.floor(Date.now() / 3_600_000) * 3_600_000
      const bodies: Record<string, unknown>[] = []
      const clock = vi.spyOn(Date, 'now')
      try {
        for (let h = 0; h < n; h++) {
          clock.mockReturnValue(start + h * 3_600_000)
          bodies.push((await sweep()).body)
        }
      } finally { clock.mockRestore() }
      return bodies
    }

    it.each([31, 100, 200, 360])('refunded %i days after the sale: the next sweep tells a person, and nothing moves by itself', async (days) => {
      const txId = await paidDaysAgo(days)
      api(txId, 'refunded')
      expect((await sweep()).body).toMatchObject({ completedChecked: 0, olderCompletedChecked: 1 })
      expect(await exceptionFor(txId)).toMatchObject({ state: 'open', provider_answer: 'settlement_status_unrecognised' })
      expect((await rowFor(txId)).status).toBe('completed')
      expect(await dbHasAccess(L1, C1)).toBe(true)
    })

    it('still paid at our amount: asked once, and nothing is left behind', async () => {
      const txId = await paidDaysAgo(100)
      await sweep()
      expect(txRequests(txId)).toHaveLength(1)
      expect(await exceptionFor(txId)).toBeNull()
      expect(H.emails).toEqual([])
    })

    it('a recent order is asked about once a run, never twice', async () => {
      const txId = await paidDaysAgo(29)
      expect((await sweep()).body).toMatchObject({ completedChecked: 1, olderCompletedChecked: 0 })
      expect(txRequests(txId)).toHaveLength(1)
    })

    it('past a year it is no longer asked about', async () => {
      const txId = await paidDaysAgo(366)
      expect((await sweep()).body).toMatchObject({ completedChecked: 0, olderCompletedChecked: 0 })
      expect(txRequests(txId)).toHaveLength(0)
    })

    it('many older orders are taken in turn: ten an hour, and each exactly once a round', async () => {
      await seedCompleted(37, 60 * DAY)
      const bodies = await hourlyRuns(4)
      expect(bodies.map(b => Number(b.olderCompletedChecked)).sort((a, b) => a - b)).toEqual([7, 10, 10, 10])
      expect(asked().sort((a, b) => a - b)).toEqual(Array.from({ length: 37 }, (_, i) => i + 1))
    })

    it('more recent sales than one run considers: those past them are taken in turn too', async () => {
      await seedCompleted(215, 60)
      const bodies = await hourlyRuns(2)
      expect(bodies.map(b => b.completedChecked)).toEqual([10, 10])
      expect(new Set(asked().filter(n => n <= 15))).toEqual(new Set(Array.from({ length: 15 }, (_, i) => i + 1)))
    }, 120_000)

    it('an unreadable list is not an empty one: 503, and the run is not recorded as finished', async () => {
      await paidDaysAgo(100)
      const make = H.makeClient
      H.makeClient = role => {
        const client = make(role) as { from: (t: string) => { select: (c: string, o?: { head?: boolean }) => unknown } }
        return { ...client, from: (t: string) => {
          const q = client.from(t)
          const select = q.select.bind(q)
          q.select = (cols, o) => {
            const built = select(cols) as { then: unknown }
            if (t === 'payments' && o?.head) built.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, count: null, error: null }).then(ok)
            return built
          }
          return q
        } }
      }
      try {
        expect(await sweep()).toEqual({ status: 503, body: { error: 'retry' } })
      } finally { H.makeClient = make }
      expect(await asSuper(`select 1 from public.audit_log where event_type = 'payment.reconciliation_sweep_finished'`)).toEqual([])
    })

    it('an administrator asks about a completed order of any age: a refund opens a record, a payment that stands leaves none', async () => {
      const txId = await paidDaysAgo(500)
      const paymentId = (await rowFor(txId)).id
      expect((await adminAction('verifyPaytechPayment', { paymentId })).notice).toBe('verify_already_completed')
      expect(txRequests(txId)).toHaveLength(1)
      expect(await exceptionFor(txId)).toBeNull()

      api(txId, 'refunded')
      expect((await adminAction('verifyPaytechPayment', { paymentId })).notice).toBe('verify_already_completed')
      expect(await exceptionFor(txId)).toMatchObject({ state: 'open', provider_answer: 'settlement_status_unrecognised' })
      expect(await rowFor(txId)).toMatchObject({ status: 'completed' })
      expect(await counts()).toMatchObject({ completed: 1, entitlements: 1 })
    })
  })
})
