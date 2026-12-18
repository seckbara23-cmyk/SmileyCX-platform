/**
 * CX-RAPID-09 B2B — migration 071 against a real Postgres (PGlite).
 *
 * Its own engine, like 067's: the schema here is the minimum 071 reads, with
 * Supabase's default privileges granted FIRST, so 071's revokes must do the
 * work. Each test names the UAT reference it automates (B2B-01 … B2B-08).
 *
 * Time cannot be waited for, so where a test needs the period to have ended it
 * backdates the order with the guard trigger disabled, as the database owner.
 * That is the test standing in for the clock, never something the application
 * can do: no application role holds UPDATE on the order table.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'

const M071 = readFileSync(join(process.cwd(), 'supabase', 'migrations', '071_enterprise_orders.sql'), 'utf8')

const ADMIN   = '11111111-1111-4111-8111-111111111111'
const ALICE   = '22222222-2222-4222-8222-222222222222'
const BOB     = '33333333-3333-4333-8333-333333333333'
const CAROL   = '44444444-4444-4444-8444-444444444444'
const LEARNER = '55555555-5555-4555-8555-555555555555'
const ORG_A   = 'aaaaaaaa-0000-4000-8000-00000000000a'
const ORG_B   = 'aaaaaaaa-0000-4000-8000-00000000000b'
const C1      = 'cccccccc-0000-4000-8000-000000000001'
const C2      = 'cccccccc-0000-4000-8000-000000000002'
const C_NOCODE = 'cccccccc-0000-4000-8000-000000000009'
const MOD1    = 'dddddddd-0000-4000-8000-000000000001'
const LES1    = 'eeeeeeee-0000-4000-8000-000000000001'
const TOKEN   = 'tok_enterprise_ABC123'

let db: PGlite

const BASE = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
alter default privileges in schema public grant all on tables    to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
create schema auth;
create table auth.users (id uuid primary key, email text);
create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade, email text,
  platform_role text not null default 'user', account_status text not null default 'active');
create table public.courses (
  id uuid primary key, code text unique, title text not null default 'x',
  price numeric(10,2) not null default 0, currency text not null default 'XOF', is_published boolean not null default true);
create table public.modules (id uuid primary key, course_id uuid not null references public.courses(id));
create table public.lessons (id uuid primary key, module_id uuid not null references public.modules(id));
create table public.lesson_progress (
  id uuid primary key default gen_random_uuid(), user_id uuid not null,
  lesson_id uuid not null references public.lessons(id), created_at timestamptz not null default now());
create table public.organizations (id uuid primary key, name text not null, slug text unique not null);
create table public.organization_memberships (
  id uuid primary key default gen_random_uuid(),
  org_id uuid not null references public.organizations(id) on delete cascade,
  user_id uuid not null references public.profiles(id) on delete cascade,
  role text not null default 'viewer' check (role in ('org_admin','cx_manager','team_manager','analyst','viewer')),
  status text not null default 'ACTIVE' check (status in ('PENDING','ACTIVE','REMOVED')),
  invited_by uuid references public.profiles(id) on delete set null,
  created_at timestamptz not null default now(),
  unique (org_id, user_id));
create table public.entitlements (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  course_id uuid not null references public.courses(id) on delete cascade,
  source text not null check (source in ('MANUAL_ADMIN','INDIVIDUAL_PURCHASE','CORPORATE_LICENSE','BUSINESS_EVALUATION','PROMOTIONAL_GRANT','MIGRATION')),
  status text not null default 'ACTIVE' check (status in ('PENDING','ACTIVE','SUSPENDED','REVOKED','EXPIRED','CANCELLED')),
  starts_at timestamptz, expires_at timestamptz, revoked_at timestamptz, revoked_reason text,
  granted_by uuid, granted_reason text, external_ref text,
  organization_id uuid references public.organizations(id) on delete set null,
  created_at timestamptz not null default now(), updated_at timestamptz not null default now(),
  constraint entitlements_expiry_required check (source not in ('BUSINESS_EVALUATION','CORPORATE_LICENSE') or expires_at is not null),
  constraint entitlements_window_ordered check (starts_at is null or expires_at is null or expires_at > starts_at),
  constraint entitlements_revocation_consistent check ((status = 'REVOKED') = (revoked_at is not null)));
create unique index entitlements_one_live_per_course_idx on public.entitlements (user_id, course_id)
  where status in ('PENDING','ACTIVE','SUSPENDED');
create table public.payment_environment (
  singleton boolean primary key default true check (singleton),
  mode text not null check (mode in ('live','sandbox')));
insert into public.payment_environment values (true, 'sandbox');
`

const LESSON_OPENS = `
create table public.lesson_opens (
  user_id uuid not null references auth.users(id) on delete cascade,
  lesson_id uuid not null references public.lessons(id) on delete cascade,
  course_id uuid not null references public.courses(id) on delete cascade,
  first_opened_at timestamptz not null default now(),
  last_opened_at timestamptz not null default now(),
  last_position_seconds integer not null default 0,
  primary key (user_id, lesson_id))`

const TABLES = ['enterprise_orders', 'enterprise_order_lines', 'enterprise_order_payments', 'enterprise_licenses',
  'enterprise_import_batches', 'enterprise_import_rows', 'enterprise_license_events'] as const

async function reset() {
  await db.exec(`
    alter table public.enterprise_license_events disable trigger enterprise_license_events_no_truncate;
    alter table public.enterprise_license_events disable trigger enterprise_license_events_no_rewrite;
    truncate public.enterprise_import_rows, public.enterprise_import_batches, public.enterprise_license_events,
             public.enterprise_licenses, public.enterprise_order_payments, public.enterprise_order_lines,
             public.enterprise_orders, public.entitlements, public.organization_memberships, public.lesson_progress,
             public.lessons, public.modules, public.organizations, public.profiles, public.courses, auth.users cascade;
    alter table public.enterprise_license_events enable trigger enterprise_license_events_no_truncate;
    alter table public.enterprise_license_events enable trigger enterprise_license_events_no_rewrite;
    drop table if exists public.lesson_opens;
    insert into auth.users values
      ('${ADMIN}', 'admin@example.test'), ('${ALICE}', 'alice@example.test'), ('${BOB}', 'bob@example.test'),
      ('${CAROL}', 'carol@example.test'), ('${LEARNER}', 'learner@example.test');
    insert into public.profiles (id, email, platform_role, account_status) values
      ('${ADMIN}', 'admin@example.test', 'super_admin', 'active'), ('${ALICE}', 'alice@example.test', 'user', 'active'),
      ('${BOB}', 'bob@example.test', 'user', 'active'), ('${CAROL}', 'carol@example.test', 'user', 'suspended'),
      ('${LEARNER}', 'learner@example.test', 'user', 'active');
    insert into public.courses (id, code, title, price) values
      ('${C1}', 'C1-F1', 'Accueil client', 9900), ('${C2}', 'C1-F2', 'Réclamations', 14900), ('${C_NOCODE}', null, 'Brouillon', 0);
    insert into public.modules values ('${MOD1}', '${C1}');
    insert into public.lessons values ('${LES1}', '${MOD1}');
    insert into public.organizations values ('${ORG_A}', 'Transit Dakar', 'transit-dakar'), ('${ORG_B}', 'Banque Sahel', 'banque-sahel');
  `)
}

type Json = Record<string, unknown>
const one = async <T = Json>(sql: string, params: unknown[] = []) =>
  ((await db.query<{ r: T }>(sql, params)).rows[0]?.r) as T

async function refused(p: Promise<unknown>, re: RegExp) {
  let msg = ''
  try { await p } catch (e) { msg = (e as Error).message }
  expect(msg, 'expected a refusal').toMatch(re)
}

const inMonths = (m: number) => { const d = new Date(); d.setUTCMonth(d.getUTCMonth() + m); return d.toISOString() }

function createOrder(o: Partial<{ org: string; lines: unknown; expire: string; actor: string | null }> = {}) {
  return one<Json>('select public.admin_create_enterprise_order($1, $2::jsonb, $3::timestamptz, $4, $5) as r', [
    o.org ?? ORG_A,
    JSON.stringify(o.lines ?? [{ courseId: C1, quantity: 2, unitPrice: 50000 }, { courseId: C2, quantity: 1, unitPrice: 80000 }]),
    o.expire ?? inMonths(6), null, o.actor === undefined ? ADMIN : o.actor,
  ])
}

async function payOrder(orderId: string, amount?: number) {
  const opened = await one<Json>(`select public.enterprise_payment_open($1, 'test', $2) as r`, [orderId, ADMIN])
  const token = TOKEN + String(opened.reference).slice(-10)
  await db.query('select public.enterprise_payment_attach_token($1, $2, $3)', [opened.paymentId, token, 'https://paytech.sn/payment/checkout/abc'])
  return one<Json>(`select public.enterprise_payment_complete($1, $2, 'test', $3, 'XOF') as r`,
    [opened.reference, token, amount ?? Number(opened.amount)])
}

const assign = (orderId: string, user: string, email: string, course = C1, start: string | null = null, end: string | null = null) =>
  one<Json>('select public.enterprise_assign_license($1, $2, $3, $4, $5::date, $6::date, $7) as r',
    [orderId, course, user, email, start, end, ADMIN])

const transfer = (licenseId: string, user: string, email: string) =>
  one<Json>('select public.enterprise_transfer_license($1, $2, $3, $4, $5) as r', [licenseId, user, email, ADMIN, 'Départ du salarié'])

const today = async () => (await db.query<{ d: string }>(`select (now() at time zone 'UTC')::date::text as d`)).rows[0].d
const addDays = (iso: string, n: number) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
const count = async (sql: string, params: unknown[] = []) => Number((await db.query<{ n: number }>(sql, params)).rows[0].n)

async function backdatePeriod(orderId: string) {
  await db.exec(`alter table public.enterprise_orders disable trigger enterprise_orders_guard`)
  await db.query(`update public.enterprise_orders set created_at = now() - interval '7 months',
                    licenses_expire_at = now() - interval '1 minute' where id = $1`, [orderId])
  await db.exec(`alter table public.enterprise_orders enable trigger enterprise_orders_guard`)
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec(BASE)
  await db.exec(M071)
}, 60_000)
afterAll(async () => { await db?.close() })
beforeEach(async () => { await reset() })

// ═══════════════════════════════════════════════════════════════════════════
describe('071 · applies whole, closed to every browser role', () => {
  it('enables RLS on every new table', async () => {
    for (const t of TABLES) {
      const r = await db.query<{ on: boolean }>(`select relrowsecurity as on from pg_class where oid = $1::regclass`, [`public.${t}`])
      expect(r.rows[0].on, t).toBe(true)
    }
  })

  it('B2B-08: anon and authenticated can neither read a table nor call a function, even by direct API', async () => {
    const order = await createOrder()
    for (const role of ['anon', 'authenticated']) {
      await db.exec(`set role ${role}`)
      for (const t of TABLES) await refused(db.query(`select 1 from public.${t}`), /permission denied/)
      await refused(db.query(`select public.enterprise_assign_license('${order.id}', '${C1}', '${ALICE}', 'alice@example.test', null, null, '${ADMIN}')`), /permission denied/)
      await refused(db.query(`select public.enterprise_payment_complete('XPENT-0000000000-AAAAAAAAAA', 'x', 'test', 1, 'XOF')`), /permission denied/)
      await refused(db.query(`select public.admin_create_enterprise_order('${ORG_A}', '[]'::jsonb, now(), null, '${ADMIN}')`), /permission denied/)
      await db.exec('reset role')
    }
  })

  it('B2B-08: service_role reads, and writes orders, seats, payments and events only through the functions', async () => {
    const order = await createOrder()
    await db.exec('set role service_role')
    expect(await count('select count(*)::int as n from public.enterprise_licenses')).toBe(3)
    await refused(db.query(`update public.enterprise_orders set status = 'paid', paid_at = now() where id = '${order.id}'`), /permission denied/)
    await refused(db.query(`update public.enterprise_licenses set status = 'assigned'`), /permission denied/)
    await refused(db.query(`insert into public.enterprise_license_events (organization_id, order_id, kind, actor_source) values ('${ORG_A}', '${order.id}', 'order_paid', 'system')`), /permission denied/)
    await db.exec('reset role')
  })

  it('the internal helpers and guards are callable by no application role', async () => {
    const r = await db.query<{ role: string; f: string; ok: boolean }>(`
      select r.role, f.f, has_function_privilege(r.role, f.f, 'execute') as ok
        from (values ('anon'), ('authenticated'), ('service_role')) r(role),
             (values ('public.enterprise_require_admin(uuid)'), ('public.enterprise_require_holder(uuid, text)'),
                     ('public.enterprise_holder_opened(uuid, uuid, timestamptz)'),
                     ('public.enterprise_ensure_membership(uuid, uuid, uuid)'),
                     ('public.enterprise_live_entitlement(uuid, uuid)'), ('public.enterprise_licenses_guard()'),
                     ('public.enterprise_payments_guard()')) f(f)`)
    expect(r.rows.filter(x => x.ok)).toEqual([])
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('B2B-01 · an order is created from the admin, unpaid', () => {
  it('creates the order unpaid, the exact total from the lines, and one unassigned seat per licence', async () => {
    const r = await createOrder()
    expect(r.reference).toMatch(/^ENT-\d{6}-[0-9A-F]{6}$/)
    expect(Number(r.totalAmount)).toBe(2 * 50000 + 80000)
    const o = (await db.query<Json>('select * from public.enterprise_orders where id = $1', [r.id])).rows[0]
    expect(o).toMatchObject({ status: 'unpaid', organization_id: ORG_A, currency: 'XOF', created_by: ADMIN, paid_at: null })
    const seats = (await db.query<{ course_id: string; n: number }>(
      `select course_id, count(*)::int as n from public.enterprise_licenses where order_id = $1 and status = 'unassigned' group by course_id`, [r.id])).rows
    expect(Object.fromEntries(seats.map(s => [s.course_id, s.n]))).toEqual({ [C1]: 2, [C2]: 1 })
    expect(await count(`select count(*)::int as n from public.enterprise_license_events where order_id = $1 and kind = 'order_created'`, [r.id])).toBe(1)
  })

  it('has no tax column: the quote carries a total and no VAT line', async () => {
    const cols = (await db.query<{ c: string }>(`select column_name as c from information_schema.columns
      where table_schema = 'public' and table_name in ('enterprise_orders', 'enterprise_order_lines')`)).rows.map(r => r.c)
    expect(cols.filter(c => /tva|vat|tax/i.test(c))).toEqual([])
  })

  it.each([
    ['a learner as actor', { actor: LEARNER }, /enterprise_actor_not_admin/],
    ['no actor', { actor: null }, /enterprise_actor_not_admin/],
    ['an unknown organization', { org: 'aaaaaaaa-0000-4000-8000-0000000000ff' }, /enterprise_organization_not_found/],
    ['no line', { lines: [] }, /enterprise_lines_invalid/],
    ['a fractional price', { lines: [{ courseId: C1, quantity: 1, unitPrice: 100.5 }] }, /enterprise_lines_invalid/],
    ['a zero quantity', { lines: [{ courseId: C1, quantity: 0, unitPrice: 100 }] }, /enterprise_lines_invalid/],
    ['a course twice', { lines: [{ courseId: C1, quantity: 1, unitPrice: 100 }, { courseId: C1, quantity: 1, unitPrice: 100 }] }, /enterprise_lines_duplicate_course/],
    ['a course with no code', { lines: [{ courseId: C_NOCODE, quantity: 1, unitPrice: 100 }] }, /enterprise_course_not_found/],
    ['a period already over', { expire: new Date(Date.now() - 60_000).toISOString() }, /enterprise_period_invalid/],
    ['a period beyond two years', { expire: inMonths(30) }, /enterprise_period_invalid/],
  ])('refuses %s and creates nothing', async (_l, o, re) => {
    await refused(createOrder(o as Parameters<typeof createOrder>[0]), re)
    expect(await count('select count(*)::int as n from public.enterprise_orders')).toBe(0)
  })

  it('B2B-05: the period of an order can never be extended, nor its total or lines changed', async () => {
    const r = await createOrder()
    await refused(db.query(`update public.enterprise_orders set licenses_expire_at = licenses_expire_at + interval '1 month' where id = $1`, [r.id]), /enterprise_order_identity_immutable/)
    await refused(db.query(`update public.enterprise_orders set total_amount = 1 where id = $1`, [r.id]), /enterprise_order_identity_immutable/)
    await refused(db.query(`update public.enterprise_order_lines set quantity = 99`), /enterprise_lines_immutable/)
    await refused(db.query(`delete from public.enterprise_orders where id = $1`, [r.id]), /enterprise_order_delete_refused/)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('B2B-02 · no activation before 100 % payment', () => {
  it('refuses to assign a seat on an unpaid order, and grants nothing', async () => {
    const r = await createOrder()
    await refused(assign(String(r.id), ALICE, 'alice@example.test'), /enterprise_order_unpaid/)
    expect(await count('select count(*)::int as n from public.entitlements')).toBe(0)
    expect(await count(`select count(*)::int as n from public.enterprise_licenses where status <> 'unassigned'`)).toBe(0)
  })

  it('refuses to assign after a partial payment was refused', async () => {
    const r = await createOrder()
    await refused(payOrder(String(r.id), 90000), /enterprise_amount_mismatch/)
    await refused(assign(String(r.id), ALICE, 'alice@example.test'), /enterprise_order_unpaid/)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('B2B-03 · the PayTech link at the exact amount marks the order paid', () => {
  it('opens an attempt at the order total, with its own XPENT- reference', async () => {
    const r = await createOrder()
    const p = await one<Json>(`select public.enterprise_payment_open($1, 'test', $2) as r`, [r.id, ADMIN])
    expect(p.reference).toMatch(/^XPENT-\d{10}-[0-9A-F]{10}$/)
    expect(Number(p.amount)).toBe(180000)
  })

  it('completes at exactly the stored amount, marks the order paid, and is idempotent', async () => {
    const r = await createOrder()
    const opened = await one<Json>(`select public.enterprise_payment_open($1, 'test', $2) as r`, [r.id, ADMIN])
    expect(await one(`select public.enterprise_payment_attach_token($1, $2, 'https://paytech.sn/payment/checkout/x') as r`, [opened.paymentId, TOKEN])).toBe(true)
    const done = await one<Json>(`select public.enterprise_payment_complete($1, $2, 'test', 180000, 'XOF') as r`, [opened.reference, TOKEN])
    expect(done.result).toBe('completed')
    const o = (await db.query<Json>('select status, paid_payment_id from public.enterprise_orders where id = $1', [r.id])).rows[0]
    expect(o).toMatchObject({ status: 'paid', paid_payment_id: opened.paymentId })
    // A duplicate notification changes nothing.
    const again = await one<Json>(`select public.enterprise_payment_complete($1, $2, 'test', 180000, 'XOF') as r`, [opened.reference, TOKEN])
    expect(again.result).toBe('already_completed')
    expect(await count(`select count(*)::int as n from public.enterprise_license_events where kind = 'order_paid'`)).toBe(1)
  })

  it.each([
    ['a partial amount', { amount: 179999 }, /enterprise_amount_mismatch/],
    ['an excessive amount', { amount: 180001 }, /enterprise_amount_mismatch/],
    ['another token', { token: 'tok_someone_else_999' }, /enterprise_token_mismatch/],
    ['another provider mode', { mode: 'live' }, /enterprise_provider_mode_mismatch/],
    ['another currency', { currency: 'EUR' }, /enterprise_currency_mismatch/],
    ['an unknown reference', { reference: 'XPENT-0000000000-0000000000' }, /enterprise_payment_not_found/],
  ])('refuses %s and leaves the order unpaid', async (_l, o, re) => {
    const r = await createOrder()
    const opened = await one<Json>(`select public.enterprise_payment_open($1, 'test', $2) as r`, [r.id, ADMIN])
    await db.query(`select public.enterprise_payment_attach_token($1, $2, 'https://paytech.sn/payment/checkout/x')`, [opened.paymentId, TOKEN])
    const x = o as { amount?: number; token?: string; mode?: string; currency?: string; reference?: string }
    await refused(db.query(`select public.enterprise_payment_complete($1, $2, $3, $4, $5)`,
      [x.reference ?? opened.reference, x.token ?? TOKEN, x.mode ?? 'test', x.amount ?? 180000, x.currency ?? 'XOF']), re)
    expect((await db.query<Json>('select status from public.enterprise_orders where id = $1', [r.id])).rows[0].status).toBe('unpaid')
  })

  it('a live payment never completes in a sandbox database (063 rule)', async () => {
    const r = await createOrder()
    const opened = await one<Json>(`select public.enterprise_payment_open($1, 'live', $2) as r`, [r.id, ADMIN])
    await db.query(`select public.enterprise_payment_attach_token($1, $2, 'https://paytech.sn/payment/checkout/x')`, [opened.paymentId, TOKEN])
    await refused(db.query(`select public.enterprise_payment_complete($1, $2, 'live', 180000, 'XOF')`, [opened.reference, TOKEN]), /enterprise_payment_environment_mismatch/)
  })

  it('allows one attempt in flight per order, and a closed attempt can never complete', async () => {
    const r = await createOrder()
    const first = await one<Json>(`select public.enterprise_payment_open($1, 'test', $2) as r`, [r.id, ADMIN])
    await refused(db.query(`select public.enterprise_payment_open($1, 'test', $2)`, [r.id, ADMIN]), /enterprise_payment_in_flight/)
    await db.query(`select public.enterprise_payment_attach_token($1, $2, 'https://paytech.sn/payment/checkout/x')`, [first.paymentId, TOKEN])
    expect(await one(`select public.enterprise_payment_close($1, 'cancelled', 'settlement_cancelled', null) as r`, [first.paymentId])).toBe(true)
    await refused(db.query(`select public.enterprise_payment_complete($1, $2, 'test', 180000, 'XOF')`, [first.reference, TOKEN]), /enterprise_payment_closed/)
    // A fresh attempt may now be opened.
    const second = await one<Json>(`select public.enterprise_payment_open($1, 'test', $2) as r`, [r.id, ADMIN])
    expect(second.reference).not.toBe(first.reference)
  })

  it('the payment state machine refuses illegal writes even from the owner', async () => {
    const r = await createOrder()
    await payOrder(String(r.id))
    await refused(db.query(`update public.enterprise_order_payments set status = 'failed'`), /enterprise_payment_illegal_transition/)
    await refused(db.query(`update public.enterprise_order_payments set amount = 1`), /enterprise_payment_identity_immutable/)
    await refused(db.query(`delete from public.enterprise_order_payments`), /enterprise_payment_delete_refused/)
    await refused(db.query(`update public.enterprise_orders set status = 'unpaid', paid_at = null`), /enterprise_order_illegal_transition/)
    await refused(db.query(`select public.enterprise_payment_open($1, 'test', $2)`, [r.id, ADMIN]), /enterprise_order_not_payable/)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('B2B-04 · access is opened for six months from attribution', () => {
  it('assigns a seat: an active CORPORATE_LICENSE for exactly six months, attributed to the organization', async () => {
    const r = await createOrder()
    await payOrder(String(r.id))
    const a = await assign(String(r.id), ALICE, 'Alice@Example.test ')
    expect(a.result).toBe('assigned')
    const e = (await db.query<Json>(`select *, (expires_at = starts_at + interval '6 months') as six,
                                       (starts_at <= now()) as started from public.entitlements where id = $1`, [a.entitlementId])).rows[0]
    expect(e).toMatchObject({ user_id: ALICE, course_id: C1, source: 'CORPORATE_LICENSE', status: 'ACTIVE',
      organization_id: ORG_A, external_ref: `enterprise_license:${a.licenseId}`, six: true, started: true })
    const l = (await db.query<Json>('select status, holder_email, entitlement_id from public.enterprise_licenses where id = $1', [a.licenseId])).rows[0]
    expect(l).toMatchObject({ status: 'assigned', holder_email: 'alice@example.test', entitlement_id: a.entitlementId })
  })

  it('is idempotent per (order, e-mail, course): a second commit consumes no second seat', async () => {
    const r = await createOrder()
    await payOrder(String(r.id))
    const a = await assign(String(r.id), ALICE, 'alice@example.test')
    const b = await assign(String(r.id), ALICE, 'alice@example.test')
    expect(b).toMatchObject({ result: 'already_assigned', licenseId: a.licenseId })
    expect(await count(`select count(*)::int as n from public.enterprise_licenses where status = 'assigned'`)).toBe(1)
  })

  it('honours a shorter « Échéance » and a later « Date de début », never more than six months', async () => {
    const r = await createOrder()
    await payOrder(String(r.id))
    const d0 = await today()
    const start = addDays(d0, 10)
    const end = addDays(d0, 40)
    const a = await assign(String(r.id), ALICE, 'alice@example.test', C1, start, end)
    const e = (await db.query<{ s: string; x: string }>(`select starts_at::date::text as s, (expires_at at time zone 'UTC')::date::text as x
                                                          from public.entitlements where id = $1`, [a.entitlementId])).rows[0]
    expect(e).toEqual({ s: start, x: addDays(end, 1) })
  })

  it.each([
    ['a start date in the past', (d: string) => [addDays(d, -1), null], /enterprise_start_in_past/],
    ['an end beyond six months', (d: string) => [d, addDays(d, 200)], /enterprise_end_beyond_six_months/],
    ['an end before the start', (d: string) => [addDays(d, 5), addDays(d, 2)], /enterprise_end_before_start/],
    ['a start after the period', (d: string) => [addDays(d, 250), null], /enterprise_start_after_period/],
  ])('refuses %s and consumes no seat', async (_l, dates, re) => {
    const r = await createOrder()
    await payOrder(String(r.id))
    const [s, e] = (dates as (_day: string) => (string | null)[])(await today())
    await refused(assign(String(r.id), ALICE, 'alice@example.test', C1, s, e), re)
    expect(await count(`select count(*)::int as n from public.enterprise_licenses where status = 'assigned'`)).toBe(0)
  })

  it('refuses when no seat is left, and a learner who already has access, without consuming a seat', async () => {
    const r = await createOrder({ lines: [{ courseId: C1, quantity: 1, unitPrice: 1000 }] })
    await payOrder(String(r.id))
    await db.query(`insert into public.entitlements (user_id, course_id, source, status) values ($1, $2, 'MANUAL_ADMIN', 'ACTIVE')`, [BOB, C1])
    await refused(assign(String(r.id), BOB, 'bob@example.test'), /enterprise_already_has_access/)
    await assign(String(r.id), ALICE, 'alice@example.test')
    await refused(assign(String(r.id), LEARNER, 'learner@example.test'), /enterprise_no_license_left/)
  })

  it('a lapsed entitlement does not block a new licence', async () => {
    const r = await createOrder()
    await payOrder(String(r.id))
    await db.query(`insert into public.entitlements (user_id, course_id, source, status, starts_at, expires_at)
                    values ($1, $2, 'MANUAL_ADMIN', 'ACTIVE', now() - interval '2 days', now() - interval '1 day')`, [ALICE, C1])
    expect((await assign(String(r.id), ALICE, 'alice@example.test')).result).toBe('assigned')
  })

  it.each([
    ['an e-mail that is not the account', [ALICE, 'bob@example.test'], /enterprise_holder_mismatch/],
    ['a malformed e-mail', [ALICE, 'alice'], /enterprise_email_invalid/],
    ['a suspended account', [CAROL, 'carol@example.test'], /enterprise_account_inactive/],
  ])('refuses %s', async (_l, who, re) => {
    const r = await createOrder()
    await payOrder(String(r.id))
    const [u, e] = who as string[]
    await refused(assign(String(r.id), u, e), re)
  })

  it('refuses a course the order does not contain', async () => {
    const r = await createOrder({ lines: [{ courseId: C1, quantity: 1, unitPrice: 1000 }] })
    await payOrder(String(r.id))
    await refused(assign(String(r.id), ALICE, 'alice@example.test', C2), /enterprise_course_not_ordered/)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('B2B-05 · unassigned licences expire, with no extension', () => {
  it('refuses any assignment once the period has ended, with no job having run', async () => {
    const r = await createOrder()
    await payOrder(String(r.id))
    await backdatePeriod(String(r.id))
    await refused(assign(String(r.id), ALICE, 'alice@example.test'), /enterprise_period_ended/)
  })

  it('materialises « expirée » for unassigned seats only, and records it', async () => {
    const r = await createOrder()
    await payOrder(String(r.id))
    const a = await assign(String(r.id), ALICE, 'alice@example.test')
    await backdatePeriod(String(r.id))
    expect(await one<number>('select public.enterprise_expire_unassigned_licenses($1) as r', [r.id])).toBe(2)
    const by = (await db.query<{ status: string; n: number }>(
      `select status, count(*)::int as n from public.enterprise_licenses where order_id = $1 group by status`, [r.id])).rows
    expect(Object.fromEntries(by.map(x => [x.status, x.n]))).toEqual({ assigned: 1, expired: 2 })
    // The assigned seat keeps its own six months.
    expect((await db.query<Json>('select status from public.entitlements where id = $1', [a.entitlementId])).rows[0].status).toBe('ACTIVE')
    expect(await one<number>('select public.enterprise_expire_unassigned_licenses($1) as r', [r.id])).toBe(0)
    expect(await count(`select count(*)::int as n from public.enterprise_license_events where kind = 'license_expired'`)).toBe(2)
    // An expired seat is final.
    await refused(db.query(`update public.enterprise_licenses set status = 'unassigned', expired_at = null where status = 'expired'`), /enterprise_license_illegal_transition/)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('B2B-06 / B2B-07 · transfer before the first opening only', () => {
  async function assigned() {
    const r = await createOrder()
    await payOrder(String(r.id))
    const a = await assign(String(r.id), ALICE, 'alice@example.test')
    return { orderId: String(r.id), licenseId: String(a.licenseId), entitlementId: String(a.entitlementId) }
  }

  it('B2B-07: refuses every transfer when opening is not tracked (070 absent), with its own reason', async () => {
    const { licenseId } = await assigned()
    await refused(transfer(licenseId, BOB, 'bob@example.test'), /enterprise_open_tracking_unavailable/)
    expect(await one<string>('select public.enterprise_license_open_state($1) as r', [licenseId])).toBe('unavailable')
  })

  it('B2B-06: transfers a seat nobody opened — same seat, old access revoked, new access for six months', async () => {
    const { orderId, licenseId, entitlementId } = await assigned()
    await db.exec(LESSON_OPENS)
    expect(await one<string>('select public.enterprise_license_open_state($1) as r', [licenseId])).toBe('not_opened')
    const t = await transfer(licenseId, BOB, 'bob@example.test')
    expect(t.result).toBe('transferred')
    const old = (await db.query<Json>('select status, revoked_reason from public.entitlements where id = $1', [entitlementId])).rows[0]
    expect(old).toMatchObject({ status: 'REVOKED', revoked_reason: 'Licence entreprise transférée' })
    const fresh = (await db.query<Json>(`select user_id, status, (expires_at = starts_at + interval '6 months') as six
                                         from public.entitlements where id = $1`, [t.entitlementId])).rows[0]
    expect(fresh).toMatchObject({ user_id: BOB, status: 'ACTIVE', six: true })
    const seats = (await db.query<Json>(`select id, status, seat_no, holder_email, transferred_from_id from public.enterprise_licenses
                                         where order_id = $1 and course_id = $2 order by created_at, status`, [orderId, C1])).rows
    expect(seats.filter(s => s.status === 'transferred')).toHaveLength(1)
    const bobSeat = seats.find(s => s.holder_email === 'bob@example.test')!
    expect(bobSeat).toMatchObject({ status: 'assigned', transferred_from_id: licenseId })
    // The pool did not grow: still two current seats for C1.
    expect(seats.filter(s => s.status !== 'transferred')).toHaveLength(2)
    expect(await count(`select count(*)::int as n from public.enterprise_license_events where kind like 'license_transferred_%'`)).toBe(2)
  })

  it('B2B-07: refuses once the holder opened a lesson after attribution, and changes nothing', async () => {
    const { licenseId, entitlementId } = await assigned()
    await db.exec(LESSON_OPENS)
    await db.query(`insert into public.lesson_opens (user_id, lesson_id, course_id) values ($1, $2, $3)`, [ALICE, LES1, C1])
    expect(await one<string>('select public.enterprise_license_open_state($1) as r', [licenseId])).toBe('opened')
    await refused(transfer(licenseId, BOB, 'bob@example.test'), /enterprise_license_opened/)
    expect((await db.query<Json>('select status from public.entitlements where id = $1', [entitlementId])).rows[0].status).toBe('ACTIVE')
    expect(await count(`select count(*)::int as n from public.entitlements where user_id = $1`, [BOB])).toBe(0)
  })

  it('B2B-07: a recorded lesson also counts as an opening', async () => {
    const { licenseId } = await assigned()
    await db.exec(LESSON_OPENS)
    await db.query(`insert into public.lesson_progress (user_id, lesson_id) values ($1, $2)`, [ALICE, LES1])
    await refused(transfer(licenseId, BOB, 'bob@example.test'), /enterprise_license_opened/)
  })

  it('an opening before this attribution (an earlier access) does not count', async () => {
    const { licenseId } = await assigned()
    await db.exec(LESSON_OPENS)
    await db.query(`insert into public.lesson_opens (user_id, lesson_id, course_id, first_opened_at, last_opened_at)
                    values ($1, $2, $3, now() - interval '1 year', now() - interval '11 months')`, [ALICE, LES1, C1])
    expect((await transfer(licenseId, BOB, 'bob@example.test')).result).toBe('transferred')
  })

  it.each([
    ['to the same person', [ALICE, 'alice@example.test'], /enterprise_same_holder/],
    ['to a learner who already has access', [LEARNER, 'learner@example.test'], /enterprise_already_has_access/],
  ])('refuses a transfer %s', async (_l, who, re) => {
    const { licenseId } = await assigned()
    await db.exec(LESSON_OPENS)
    await db.query(`insert into public.entitlements (user_id, course_id, source, status) values ($1, $2, 'MANUAL_ADMIN', 'ACTIVE')`, [LEARNER, C1])
    const [u, e] = who as string[]
    await refused(transfer(licenseId, u, e), re)
  })

  it('refuses to transfer a seat already transferred, or after the period', async () => {
    const { orderId, licenseId } = await assigned()
    await db.exec(LESSON_OPENS)
    await transfer(licenseId, BOB, 'bob@example.test')
    await refused(transfer(licenseId, LEARNER, 'learner@example.test'), /enterprise_license_not_assigned/)
    const bobSeat = (await db.query<{ id: string }>(`select id from public.enterprise_licenses where holder_email = 'bob@example.test'`)).rows[0].id
    await backdatePeriod(orderId)
    await refused(transfer(bobSeat, LEARNER, 'learner@example.test'), /enterprise_period_ended/)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('B2B-08 · isolation between companies, and no privilege for imported employees', () => {
  it('an imported employee becomes a viewer of their own company and nothing more', async () => {
    const r = await createOrder()
    await payOrder(String(r.id))
    await assign(String(r.id), ALICE, 'alice@example.test')
    const m = (await db.query<Json>('select org_id, role, status from public.organization_memberships where user_id = $1', [ALICE])).rows
    expect(m).toEqual([{ org_id: ORG_A, role: 'viewer', status: 'ACTIVE' }])
    expect((await db.query<Json>('select platform_role from public.profiles where id = $1', [ALICE])).rows[0].platform_role).toBe('user')
  })

  it('a seat can never point at another company than its order', async () => {
    const r = await createOrder()
    const line = (await db.query<{ id: string }>('select id from public.enterprise_order_lines where order_id = $1 and course_id = $2', [r.id, C1])).rows[0].id
    await refused(db.query(`insert into public.enterprise_licenses (order_id, organization_id, line_id, course_id, seat_no)
                            values ($1, $2, $3, $4, 1)`, [r.id, ORG_B, line, C1]), /foreign key|violates/)
    await refused(db.query(`insert into public.enterprise_order_lines (order_id, organization_id, course_id, quantity, unit_price)
                            values ($1, $2, $3, 1, 1)`, [r.id, ORG_B, C2]), /foreign key|violates|enterprise_lines_immutable/)
  })

  it('a seat cannot be duplicated or added beyond the quantity, so nothing can be oversold', async () => {
    const r = await createOrder()
    const line = (await db.query<{ id: string }>('select id from public.enterprise_order_lines where order_id = $1 and course_id = $2', [r.id, C1])).rows[0].id
    await refused(db.query(`insert into public.enterprise_licenses (order_id, organization_id, line_id, course_id, seat_no)
                            values ($1, $2, $3, $4, 1)`, [r.id, ORG_A, line, C1]), /duplicate key|unique/)
    await refused(db.query(`insert into public.enterprise_licenses (order_id, organization_id, line_id, course_id, seat_no)
                            values ($1, $2, $3, $4, 3)`, [r.id, ORG_A, line, C1]), /enterprise_license_seat_out_of_range/)
    await refused(db.query(`delete from public.enterprise_licenses`), /enterprise_license_delete_refused/)
  })

  it('an assignment on company A\'s order never touches company B', async () => {
    const a = await createOrder({ org: ORG_A })
    const b = await createOrder({ org: ORG_B })
    await payOrder(String(a.id))
    await payOrder(String(b.id))
    await assign(String(a.id), ALICE, 'alice@example.test')
    expect(await count(`select count(*)::int as n from public.enterprise_licenses where order_id = $1 and status <> 'unassigned'`, [b.id])).toBe(0)
    expect(await count(`select count(*)::int as n from public.entitlements where organization_id = $1`, [ORG_B])).toBe(0)
    expect(await count(`select count(*)::int as n from public.organization_memberships where org_id = $1`, [ORG_B])).toBe(0)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('071 · the event record cannot be rewritten', () => {
  it('refuses UPDATE, DELETE and TRUNCATE, even from the owner', async () => {
    await createOrder()
    await refused(db.query(`update public.enterprise_license_events set kind = 'order_paid'`), /append-only/)
    await refused(db.query(`delete from public.enterprise_license_events`), /append-only/)
    await refused(db.query(`truncate public.enterprise_license_events`), /append-only/)
  })
})
