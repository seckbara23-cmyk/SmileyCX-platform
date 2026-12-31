// @vitest-environment node
/**
 * Company orders — migration 071 against a real Postgres (PGlite).
 *
 * The schema here is the minimum 071 reads, with Supabase's default privileges
 * granted FIRST, so that 071's revokes must do the work. Each group names the
 * acceptance test it automates (B2B-01 … B2B-08).
 *
 * Time cannot be waited for: where a test needs a date to have passed it moves
 * the order back with the guard trigger disabled, as the database owner. That
 * is the test standing in for the clock, never something the application can
 * do: no application role holds UPDATE on the order table.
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
const C_FREE   = 'cccccccc-0000-4000-8000-000000000008'
const C_HIDDEN = 'cccccccc-0000-4000-8000-000000000007'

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
  price numeric(10,2) not null default 0, currency text not null default 'XOF',
  is_published boolean not null default true, is_free boolean not null default false);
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
create table public.audit_log (id uuid primary key default gen_random_uuid(), created_at timestamptz not null default now(),
  event_type text not null, actor_type text not null, actor_id uuid, actor_email text, subject_user_id uuid,
  subject_email text, method text, outcome text not null, reason text, ip text, user_agent text, metadata jsonb not null default '{}');
create table public.payments (id uuid primary key default gen_random_uuid(), reference text, status text);
create table public.enrollments (id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete cascade, course_id uuid not null references public.courses(id) on delete cascade,
  payment_id uuid references public.payments(id) on delete set null, enrolled_at timestamptz not null default now(), expires_at timestamptz,
  status text not null default 'active' check (status in ('active','expired','suspended')), unique (user_id, course_id));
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
             public.lessons, public.modules, public.enrollments, public.organizations, public.profiles, public.courses, public.audit_log, auth.users cascade;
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
    insert into public.courses (id, code, title, price, is_published, is_free) values
      ('${C1}', 'C1-F1', 'Accueil client', 50000, true, false), ('${C2}', 'C1-F2', 'Réclamations', 80000, true, false),
      ('${C_NOCODE}', null, 'Brouillon', 10000, true, false), ('${C_FREE}', 'C0-F1', 'Gratuite', 10000, true, true),
      ('${C_HIDDEN}', 'C9-F1', 'Retirée', 10000, false, false);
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

interface OrderOptions {
  org?: string; lines?: unknown; people?: number | null; contact?: unknown
  agreed?: number | null; why?: string | null; notes?: string | null; actor?: string | null
}
const CONTACT = { name: 'Awa Ndiaye', email: 'Contact@Example.test', phone: '+221 770000000' }
const createOrder = (o: OrderOptions = {}) =>
  one<Json>('select public.admin_create_enterprise_order($1, $2::jsonb, $3, $4::jsonb, $5, $6, $7, $8) as r', [
    o.org ?? ORG_A,
    JSON.stringify(o.lines ?? [{ courseId: C1, quantity: 2 }, { courseId: C2, quantity: 1 }]),
    o.people === undefined ? 2 : o.people, JSON.stringify(o.contact ?? CONTACT),
    o.agreed ?? null, o.why ?? null, o.notes ?? null, o.actor === undefined ? ADMIN : o.actor,
  ])
const orderRow = async (id: unknown) => (await db.query<Json>('select * from public.enterprise_orders where id = $1', [id])).rows[0]

interface PayOptions {
  method?: string | null; ref?: string | null; amount?: number | null; on?: string | null
  confirm?: string | null; note?: string | null; actor?: string | null
}
let lin = 0
async function payOrder(orderId: unknown, o: PayOptions = {}) {
  const row = await orderRow(orderId)
  return one<Json>(`select public.enterprise_record_payment($1, $2, $3, $4, $5::date, $6, $7, $8, 'admin@example.test', '192.0.2.1', 'vitest') as r`, [
    orderId, o.method === undefined ? 'payment_link' : o.method,
    o.ref === undefined ? `LIN-${String(++lin).padStart(7, '0')}` : o.ref,
    o.amount === undefined ? Number(row?.total_amount ?? 1) : o.amount,
    o.on === undefined ? await today() : o.on,
    o.confirm === undefined ? String(row?.reference) : o.confirm,
    o.note ?? null, o.actor === undefined ? ADMIN : o.actor,
  ])
}
const reverse = async (orderId: unknown, reason: string | null = 'Saisi sur la mauvaise commande', actor: string | null = ADMIN, confirm?: string) =>
  one<Json>(`select public.enterprise_reverse_payment($1, $2, $3, $4, 'admin@example.test', '192.0.2.1', 'vitest') as r`,
    [orderId, reason, confirm ?? String((await orderRow(orderId))?.reference), actor])

const assign = (orderId: unknown, user: string, email: string, course = C1, start: string | null = null, end: string | null = null) =>
  one<Json>('select public.enterprise_assign_license($1, $2, $3, $4, $5::date, $6::date, $7) as r',
    [orderId, course, user, email, start, end, ADMIN])

const transfer = (licenseId: unknown, user: string, email: string) =>
  one<Json>('select public.enterprise_transfer_license($1, $2, $3, $4, $5) as r', [licenseId, user, email, ADMIN, 'Départ du salarié'])

const today = async () => (await db.query<{ d: string }>(`select (now() at time zone 'UTC')::date::text as d`)).rows[0].d
const addDays = (iso: string, n: number) => { const d = new Date(iso + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10) }
const count = async (sql: string, params: unknown[] = []) => Number((await db.query<{ n: number }>(sql, params)).rows[0].n)

/** The clock, for this order: everything about it happened `days` earlier. */
async function moveBack(orderId: unknown, days: number) {
  await db.exec(`alter table public.enterprise_orders disable trigger enterprise_orders_guard`)
  await db.query(`update public.enterprise_orders set created_at = created_at - make_interval(days => $2),
                    quote_valid_until = quote_valid_until - $2::int, licenses_expire_at = licenses_expire_at - make_interval(days => $2)
                  where id = $1`, [orderId, days])
  await db.exec(`alter table public.enterprise_orders enable trigger enterprise_orders_guard`)
}
const endPeriod = (orderId: unknown) => moveBack(orderId, 190)

/** The rollback written in the migration's header, as SQL. */
const ROLLBACK = (() => {
  const lines = M071.split('\n').map(l => l.replace(/^--\s?/, '').trim())
  const from = lines.indexOf('begin;')
  return lines.slice(from, lines.indexOf('commit;', from) + 1).join('\n')
})()

beforeAll(async () => {
  db = new PGlite()
  await db.exec(BASE)
  await db.exec(M071)
}, 60_000)
afterAll(async () => { await db?.close() })
beforeEach(async () => { await reset() })

// ═══════════════════════════════════════════════════════════════════════════
describe('071 · applies whole, closed to every browser role', () => {
  it('B2B-08: anon and authenticated can neither read a table nor call a function, even by direct address', async () => {
    const order = await createOrder()
    const calls = [
      `public.admin_create_enterprise_order('${ORG_A}', '[]'::jsonb, 1, '{}'::jsonb, null, null, null, '${ADMIN}')`,
      `public.enterprise_record_payment('${order.id}', 'payment_link', 'LIN-9999999', 180000, now()::date, '${order.reference}', null, '${ADMIN}')`,
      `public.enterprise_reverse_payment('${order.id}', 'motif', '${order.reference}', '${ADMIN}')`,
      `public.enterprise_cancel_order('${order.id}', 'motif', '${ADMIN}')`,
      `public.enterprise_set_billing('${order.id}', '{}'::jsonb, '${ADMIN}')`,
      `public.enterprise_assign_license('${order.id}', '${C1}', '${ALICE}', 'alice@example.test', null, null, '${ADMIN}')`,
      `public.enterprise_transfer_license('${order.id}', '${ALICE}', 'alice@example.test', '${ADMIN}', 'motif')`,
      `public.enterprise_license_open_states('${order.id}')`,
      `public.enterprise_expire_unassigned_licenses(null)`,
    ]
    for (const role of ['anon', 'authenticated']) {
      await db.exec(`set role ${role}`)
      for (const t of TABLES) await refused(db.query(`select 1 from public.${t}`), /permission denied/)
      for (const c of calls) await refused(db.query(`select ${c}`), /permission denied/)
      await db.exec('reset role')
    }
  })

  it('B2B-08: service_role reads, and writes orders, seats, payments and events only through the functions', async () => {
    const order = await createOrder()
    await db.exec('set role service_role')
    expect(await count('select count(*)::int as n from public.enterprise_licenses')).toBe(3)
    await refused(db.query(`update public.enterprise_orders set status = 'paid', paid_at = now() where id = '${order.id}'`), /permission denied/)
    await refused(db.query(`update public.enterprise_licenses set status = 'assigned'`), /permission denied/)
    await refused(db.query(`delete from public.enterprise_order_payments`), /permission denied/)
    await refused(db.query(`insert into public.enterprise_license_events (organization_id, order_id, kind, actor_source) values ('${ORG_A}', '${order.id}', 'order_paid', 'system')`), /permission denied/)
    await db.exec('reset role')
  })

  it('the internal helpers and guards are callable by no application role', async () => {
    const r = await db.query<{ role: string; f: string; ok: boolean }>(`
      select r.role, f.f, has_function_privilege(r.role, f.f, 'execute') as ok
        from (values ('anon'), ('authenticated'), ('service_role')) r(role),
             (values ('public.enterprise_require_admin(uuid)'), ('public.enterprise_require_holder(uuid, text)'),
                     ('public.enterprise_holder_opened(uuid, uuid, boolean)'),
                     ('public.enterprise_ensure_membership(uuid, uuid, uuid)'), ('public.enterprise_volume_discount(integer)'),
                     ('public.enterprise_live_entitlement(uuid, uuid)'), ('public.enterprise_licenses_guard()'),
                     ('public.enterprise_orders_guard()'), ('public.enterprise_payments_guard()')) f(f)`)
    expect(r.rows.filter(x => x.ok)).toEqual([])
  })

  it('may be applied twice, and keeps what exists', async () => {
    const r = await createOrder()
    await db.exec(M071)
    expect((await orderRow(r.id)).status).toBe('unpaid')
    expect(await count('select count(*)::int as n from public.enterprise_licenses')).toBe(3)
  })

  it('its written rollback stops while an order exists, removes everything otherwise, and 071 applies again', async () => {
    await createOrder()
    await refused(db.exec(ROLLBACK), /company orders exist/)
    await db.exec('rollback')
    expect(await count('select count(*)::int as n from public.enterprise_orders')).toBe(1)
    await reset()
    await db.exec(ROLLBACK)
    expect(await count(`select count(*)::int as n from pg_class where relnamespace = 'public'::regnamespace and relname like 'enterprise\\_%'`)).toBe(0)
    expect(await count(`select count(*)::int as n from pg_proc where pronamespace = 'public'::regnamespace
                         and (proname like 'enterprise\\_%' or proname = 'admin_create_enterprise_order')`)).toBe(0)
    await db.exec(M071)
    expect((await createOrder()).reference).toMatch(/^ENT-/)
  })

  it('stops before anything when a course enrolment could be written twice', async () => {
    await db.exec('alter table public.enrollments drop constraint enrollments_user_id_course_id_key')
    await refused(db.exec(M071), /enrollments has no unique index on \(user_id, course_id\)/)
    await db.exec('rollback; alter table public.enrollments add constraint enrollments_user_id_course_id_key unique (user_id, course_id)')
    await db.exec(M071)
  })

  it('mentions no PayTech object: Bictorys and the manual record are the only two providers', async () => {
    expect(M071).not.toMatch(/paytech/i)
    const def = (await db.query<{ d: string }>(`select pg_get_constraintdef(oid) as d from pg_constraint
      where conrelid = 'public.enterprise_order_payments'::regclass and pg_get_constraintdef(oid) like '%provider%'`)).rows.map(r => r.d).join(' ')
    expect(def).toMatch(/bictorys/)
    expect(def).toMatch(/manual/)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('B2B-01 · an order is created from the admin, unpaid', () => {
  it('freezes the catalogue prices, creates one unassigned seat per licence, and sets the two dates of the sales terms', async () => {
    const r = await createOrder()
    expect(r.reference).toMatch(/^ENT-\d{6}-[0-9A-F]{6}$/)
    expect(Number(r.totalAmount)).toBe(2 * 50000 + 80000)
    const o = await orderRow(r.id)
    expect(o).toMatchObject({ status: 'unpaid', organization_id: ORG_A, currency: 'XOF', created_by: ADMIN, paid_at: null,
      people_count: 2, pricing: 'volume', discount_percent: 0, contact_name: 'Awa Ndiaye', contact_email: 'contact@example.test',
      billing_name: 'Transit Dakar' })
    const d = (await db.query<{ quote: boolean; period: boolean }>(`select
        quote_valid_until = (now() at time zone 'UTC')::date + 30 as quote,
        licenses_expire_at = ((((now() at time zone 'UTC')::date + interval '6 months')::date + 1)::timestamp at time zone 'UTC') as period
      from public.enterprise_orders where id = $1`, [r.id])).rows[0]
    expect(d).toEqual({ quote: true, period: true })
    const seats = (await db.query<{ course_id: string; n: number }>(
      `select course_id, count(*)::int as n from public.enterprise_licenses where order_id = $1 and status = 'unassigned' group by course_id`, [r.id])).rows
    expect(Object.fromEntries(seats.map(s => [s.course_id, s.n]))).toEqual({ [C1]: 2, [C2]: 1 })
    expect(await count(`select count(*)::int as n from public.enterprise_license_events where order_id = $1 and kind = 'order_created'`, [r.id])).toBe(1)
  })

  it('a price sent by the caller is ignored, and a later catalogue change does not move the order', async () => {
    const r = await createOrder({ lines: [{ courseId: C1, quantity: 1, unitPrice: 1 }], people: 1 })
    expect(Number(r.totalAmount)).toBe(50000)
    await db.query('update public.courses set price = 1 where id = $1', [C1])
    expect((await payOrder(r.id)).result).toBe('recorded')
    expect(Number((await orderRow(r.id)).total_amount)).toBe(50000)
  })

  it.each([
    [1, 0], [4, 0], [5, 5], [9, 5], [10, 10], [19, 10], [20, 15], [49, 15],
  ])('%i distinct people: %i %% on the whole order', async (people, percent) => {
    const r = await createOrder({ lines: [{ courseId: C1, quantity: people }], people })
    expect(r.discountPercent).toBe(percent)
    expect(Number(r.totalAmount)).toBe(Math.round(people * 50000 * (100 - percent) / 100))
  })

  it('counts people, not licences: 10 people on two courses each are 10 people', async () => {
    const r = await createOrder({ lines: [{ courseId: C1, quantity: 10 }, { courseId: C2, quantity: 10 }], people: 10 })
    expect(r).toMatchObject({ discountPercent: 10, licenses: 20 })
    expect(Number(r.totalAmount)).toBe(1_170_000)
  })

  it('an agreed total (a pack price) replaces the discount only when it is lower, with its reason', async () => {
    const lines = [{ courseId: C1, quantity: 5 }, { courseId: C2, quantity: 5 }]   // 650 000, minus 5 % = 617 500
    const r = await createOrder({ lines, people: 5, agreed: 600000, why: 'Prix du pack' })
    expect(r).toMatchObject({ discountPercent: 0 })
    expect(await orderRow(r.id)).toMatchObject({ pricing: 'agreed', agreed_reason: 'Prix du pack', total_amount: '600000', list_amount: '650000' })
    await refused(createOrder({ lines, people: 5, agreed: 617500, why: 'Prix du pack' }), /enterprise_agreed_total_not_lower/)
    await refused(createOrder({ lines, people: 5, agreed: 600000 }), /enterprise_reason_required/)
    await refused(createOrder({ lines, people: 5, agreed: 0, why: 'Offert' }), /enterprise_agreed_total_invalid/)
  })

  it('from 50 people the price must be agreed, never guessed', async () => {
    const lines = [{ courseId: C1, quantity: 50 }]
    await refused(createOrder({ lines, people: 50 }), /enterprise_agreed_total_required/)
    expect(Number((await createOrder({ lines, people: 50, agreed: 2_000_000, why: 'Devis du 3 mars' })).totalAmount)).toBe(2_000_000)
    await refused(createOrder({ lines, people: 50, agreed: 2_500_001, why: 'Devis du 3 mars' }), /enterprise_agreed_total_invalid/)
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
    ['a zero quantity', { lines: [{ courseId: C1, quantity: 0 }] }, /enterprise_lines_invalid/],
    ['half a licence', { lines: [{ courseId: C1, quantity: 1.5 }] }, /enterprise_lines_invalid/],
    ['more than 1000 licences', { lines: [{ courseId: C1, quantity: 600 }, { courseId: C2, quantity: 600 }], people: 600 }, /enterprise_lines_invalid/],
    ['a course twice', { lines: [{ courseId: C1, quantity: 1 }, { courseId: C1, quantity: 1 }] }, /enterprise_lines_duplicate_course/],
    ['an unknown course', { lines: [{ courseId: ORG_A, quantity: 1 }], people: 1 }, /enterprise_course_not_found/],
    ['a course with no code', { lines: [{ courseId: C_NOCODE, quantity: 1 }], people: 1 }, /enterprise_course_not_sellable/],
    ['a free course', { lines: [{ courseId: C_FREE, quantity: 1 }], people: 1 }, /enterprise_course_not_sellable/],
    ['a withdrawn course', { lines: [{ courseId: C_HIDDEN, quantity: 1 }], people: 1 }, /enterprise_course_not_sellable/],
    ['fewer people than licences of one course', { people: 1 }, /enterprise_people_invalid/],
    ['more people than licences', { people: 4 }, /enterprise_people_invalid/],
    ['no number of people', { people: null }, /enterprise_people_invalid/],
    ['no contact', { contact: {} }, /enterprise_contact_invalid/],
    ['a contact without a valid e-mail', { contact: { name: 'Awa Ndiaye', email: 'awa' } }, /enterprise_contact_invalid/],
  ])('refuses %s and creates nothing', async (_l, o, re) => {
    await refused(createOrder(o as OrderOptions), re)
    expect(await count('select count(*)::int as n from public.enterprise_orders')).toBe(0)
  })

  it('B2B-05: the period of an order can never be extended, nor its price or lines changed', async () => {
    const r = await createOrder()
    for (const change of [`licenses_expire_at = licenses_expire_at + interval '1 month'`, 'total_amount = 1', 'people_count = 3',
      'quote_valid_until = quote_valid_until + 30', `organization_id = '${ORG_B}'`]) {
      await refused(db.query(`update public.enterprise_orders set ${change} where id = $1`, [r.id]), /enterprise_order_identity_immutable/)
    }
    await refused(db.query(`update public.enterprise_order_lines set quantity = 99`), /enterprise_lines_immutable/)
    await refused(db.query(`insert into public.enterprise_order_lines (order_id, organization_id, course_id, quantity, unit_price)
                            values ($1, $2, $3, 1, 1)`, [r.id, ORG_A, C_FREE]), /enterprise_lines_immutable/)
    await refused(db.query(`delete from public.enterprise_orders where id = $1`, [r.id]), /enterprise_order_delete_refused/)
  })

  it('an unpaid order can be cancelled with a reason, for good; a paid one cannot', async () => {
    const r = await createOrder()
    const cancel = (id: unknown, why: string | null, actor = ADMIN) =>
      one<Json>('select public.enterprise_cancel_order($1, $2, $3) as r', [id, why, actor])
    await refused(cancel(r.id, ' '), /enterprise_reason_required/)
    await refused(cancel(r.id, 'Devis refusé', LEARNER), /enterprise_actor_not_admin/)
    expect((await cancel(r.id, 'Devis refusé')).result).toBe('cancelled')
    await refused(cancel(r.id, 'Devis refusé'), /enterprise_order_cancelled/)
    await refused(payOrder(r.id), /enterprise_order_cancelled/)
    await refused(assign(r.id, ALICE, 'alice@example.test'), /enterprise_order_cancelled/)
    const paid = await createOrder()
    await payOrder(paid.id)
    await refused(cancel(paid.id, 'Devis refusé'), /enterprise_order_already_paid/)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('B2B-02 · no activation before 100 % payment', () => {
  it('refuses to assign a seat on an unpaid order, and grants nothing', async () => {
    const r = await createOrder()
    await refused(assign(r.id, ALICE, 'alice@example.test'), /enterprise_order_unpaid/)
    expect(await count('select count(*)::int as n from public.entitlements')).toBe(0)
    expect(await count(`select count(*)::int as n from public.enterprise_licenses where status <> 'unassigned'`)).toBe(0)
  })

  it('a partial payment is refused, records nothing, and still opens nothing', async () => {
    const r = await createOrder()
    await refused(payOrder(r.id, { amount: 90000 }), /enterprise_amount_mismatch/)
    expect(await count('select count(*)::int as n from public.enterprise_order_payments')).toBe(0)
    await refused(assign(r.id, ALICE, 'alice@example.test'), /enterprise_order_unpaid/)
  })

  it('even a write made as the owner cannot mark an order paid, or give a seat, without its payment', async () => {
    const r = await createOrder()
    const other = await createOrder()
    const paid = await payOrder(other.id)
    await refused(db.query(`update public.enterprise_orders set status = 'paid', paid_at = now(), paid_payment_id = $2 where id = $1`, [r.id, paid.paymentId]), /enterprise_order_paid_without_payment/)
    await refused(db.query(`update public.enterprise_licenses set status = 'assigned', holder_user_id = $2, holder_email = 'alice@example.test',
      assigned_at = now(), access_starts_at = now(), access_expires_at = now() + interval '1 month' where order_id = $1`, [r.id, ALICE]), /enterprise_order_unpaid/)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('B2B-03 · the payment is recorded once, whole, by an administrator', () => {
  it('a payment link at the exact amount marks the order paid, with its own XPENT- reference and both records', async () => {
    const r = await createOrder()
    const p = await payOrder(r.id, { ref: ' lin-0001234 ', note: 'Vu dans le tableau de bord' })
    expect(p.reference).toMatch(/^XPENT-\d{10}-[0-9A-F]{10}$/)
    expect(await orderRow(r.id)).toMatchObject({ status: 'paid', paid_payment_id: p.paymentId })
    const row = (await db.query<Json>('select * from public.enterprise_order_payments')).rows[0]
    expect(row).toMatchObject({ provider: 'bictorys', method: 'payment_link', amount: '180000', status: 'recorded',
      external_reference: 'lin-0001234', external_reference_key: 'LIN-0001234', recorded_by: ADMIN })
    const log = (await db.query<Json>('select * from public.audit_log')).rows
    expect(log).toHaveLength(1)
    expect(log[0]).toMatchObject({ event_type: 'enterprise.payment_recorded', actor_id: ADMIN, actor_email: 'admin@example.test',
      actor_type: 'admin', outcome: 'success', ip: '192.0.2.1' })
    expect(log[0].metadata).toMatchObject({ orderReference: r.reference, amount: 180000, externalReference: 'lin-0001234' })
    expect(await count(`select count(*)::int as n from public.enterprise_license_events where kind = 'order_paid' and actor_id = $1`, [ADMIN])).toBe(1)
    expect(await count('select count(*)::int as n from public.payments')).toBe(0)
  })

  it('a transfer is recorded as « manual »', async () => {
    const r = await createOrder()
    await payOrder(r.id, { method: 'bank_transfer', ref: 'VIR 2026 / 118' })
    expect((await db.query<Json>('select provider, method from public.enterprise_order_payments')).rows[0]).toEqual({ provider: 'manual', method: 'bank_transfer' })
  })

  it.each([
    ['one franc less', { amount: 179999 }, /enterprise_amount_mismatch/],
    ['one franc more', { amount: 180001 }, /enterprise_amount_mismatch/],
    ['no amount', { amount: null }, /enterprise_amount_mismatch/],
    ['an unknown method', { method: 'cash' }, /enterprise_payment_method_invalid/],
    ['no method', { method: null }, /enterprise_payment_method_invalid/],
    ['a link number that is not one', { ref: 'facture 12' }, /enterprise_link_reference_invalid/],
    ['no reference', { method: 'bank_transfer', ref: null }, /enterprise_payment_reference_invalid/],
    ['a learner\'s order number', { method: 'bank_transfer', ref: 'SCX-2601010101-ABCDEF' }, /enterprise_payment_reference_invalid/],
    ['a link number given as a transfer', { method: 'bank_transfer', ref: 'LIN-0001234' }, /enterprise_payment_reference_invalid/],
    ['a wrong confirmation', { confirm: 'OUI' }, /enterprise_confirmation_mismatch/],
    ['no confirmation', { confirm: null }, /enterprise_confirmation_mismatch/],
    ['no date', { on: null }, /enterprise_payment_date_future/],
    ['a learner as author', { actor: LEARNER }, /enterprise_actor_not_admin/],
    ['no author', { actor: null }, /enterprise_actor_not_admin/],
  ])('refuses %s, and leaves the order unpaid with nothing written', async (_l, o, re) => {
    const r = await createOrder()
    await refused(payOrder(r.id, o as PayOptions), re)
    expect((await orderRow(r.id)).status).toBe('unpaid')
    expect(await count('select count(*)::int as n from public.enterprise_order_payments')).toBe(0)
    expect(await count('select count(*)::int as n from public.audit_log')).toBe(0)
  })

  it('the date of the payment decides: not tomorrow, not after the 30 days, not months before', async () => {
    const r = await createOrder()
    const d = await today()
    await refused(payOrder(r.id, { on: addDays(d, 1) }), /enterprise_payment_date_future/)
    await refused(payOrder(r.id, { on: addDays(d, -61) }), /enterprise_payment_date_too_old/)
    await moveBack(r.id, 40)   // the quote ended ten days ago
    await refused(payOrder(r.id, { on: d }), /enterprise_quote_expired/)
    await refused(payOrder(r.id, { on: addDays(d, -9) }), /enterprise_quote_expired/)
    // Paid on the last day of the quote, typed in ten days later: accepted.
    expect((await payOrder(r.id, { on: addDays(d, -10) })).result).toBe('recorded')
  })

  it('one payment pays one order: the same reference is refused elsewhere, whatever its spaces and capitals', async () => {
    const a = await createOrder()
    const b = await createOrder({ org: ORG_B })
    await payOrder(a.id, { ref: 'LIN-0005555' })
    await refused(payOrder(b.id, { ref: ' lin-000 5555' }), /enterprise_reference_already_used/)
    expect((await orderRow(b.id)).status).toBe('unpaid')
    expect(await count('select count(*)::int as n from public.audit_log')).toBe(1)
  })

  it('the same statement sent twice is recorded once; another one on a paid order is refused', async () => {
    const r = await createOrder()
    const first = await payOrder(r.id, { ref: 'LIN-0007777' })
    expect(await payOrder(r.id, { ref: 'LIN-0007777' })).toMatchObject({ result: 'already_recorded', paymentId: first.paymentId })
    await refused(payOrder(r.id, { ref: 'LIN-0008888' }), /enterprise_order_already_paid/)
    expect(await count('select count(*)::int as n from public.enterprise_order_payments')).toBe(1)
    expect(await count('select count(*)::int as n from public.audit_log')).toBe(1)
  })

  it('a payment that cannot be audited is not recorded', async () => {
    const r = await createOrder()
    await db.exec(`alter table public.audit_log add constraint no_more check (false) not valid`)
    await refused(payOrder(r.id), /no_more/)
    await db.exec(`alter table public.audit_log drop constraint no_more`)
    expect((await orderRow(r.id)).status).toBe('unpaid')
    expect(await count('select count(*)::int as n from public.enterprise_order_payments')).toBe(0)
  })

  it('a mistake is reversed with a reason and an author; the record stays, and the reference can pay the right order', async () => {
    const wrong = await createOrder()
    const right = await createOrder({ org: ORG_B })
    const p = await payOrder(wrong.id, { ref: 'LIN-0009999' })
    expect((await reverse(wrong.id)).result).toBe('reversed')
    expect(await orderRow(wrong.id)).toMatchObject({ status: 'unpaid', paid_at: null, paid_payment_id: null })
    expect((await db.query<Json>('select * from public.enterprise_order_payments where id = $1', [p.paymentId])).rows[0])
      .toMatchObject({ status: 'reversed', reversed_by: ADMIN, reversal_reason: 'Saisi sur la mauvaise commande', amount: '180000' })
    await refused(assign(wrong.id, ALICE, 'alice@example.test'), /enterprise_order_unpaid/)
    expect((await payOrder(right.id, { ref: 'LIN-0009999' })).result).toBe('recorded')
    expect((await db.query<Json>(`select event_type, reason from public.audit_log where event_type = 'enterprise.payment_reversed'`)).rows)
      .toEqual([{ event_type: 'enterprise.payment_reversed', reason: 'Saisi sur la mauvaise commande' }])
    expect((await payOrder(wrong.id)).result).toBe('recorded')
  })

  it('refuses a reversal once a licence was given, even transferred since, and without reason, confirmation or administrator', async () => {
    const r = await createOrder()
    await refused(reverse(r.id), /enterprise_payment_not_recorded/)
    await payOrder(r.id)
    await refused(reverse(r.id, '  '), /enterprise_reason_required/)
    await refused(reverse(r.id, 'Erreur de saisie', LEARNER), /enterprise_actor_not_admin/)
    await refused(reverse(r.id, 'Erreur de saisie', ADMIN, 'oui'), /enterprise_confirmation_mismatch/)
    await assign(r.id, ALICE, 'alice@example.test')
    await refused(reverse(r.id), /enterprise_payment_reversal_refused/)
    expect((await orderRow(r.id)).status).toBe('paid')
  })

  it('a recorded payment is never deleted nor rewritten, even from the owner', async () => {
    const r = await createOrder()
    await payOrder(r.id)
    await refused(db.query(`update public.enterprise_order_payments set amount = 1`), /enterprise_payment_identity_immutable/)
    await refused(db.query(`update public.enterprise_order_payments set external_reference = 'LIN-0000000'`), /enterprise_payment_identity_immutable/)
    await refused(db.query(`delete from public.enterprise_order_payments`), /enterprise_payment_delete_refused/)
    await refused(db.query(`update public.enterprise_orders set status = 'unpaid', paid_at = null, paid_payment_id = null`), /enterprise_payment_reversal_refused/)
    await reverse(r.id)
    await refused(db.query(`update public.enterprise_order_payments set status = 'recorded', reversed_at = null, reversed_by = null, reversal_reason = null`), /enterprise_payment_illegal_transition/)
  })

  it('keeps the billing details, and one invoice number per paid order', async () => {
    const billing = (id: unknown, b: Json, actor = ADMIN) =>
      one<Json>('select public.enterprise_set_billing($1, $2::jsonb, $3) as r', [id, JSON.stringify(b), actor])
    const a = await createOrder()
    const b = await createOrder({ org: ORG_B })
    await billing(a.id, { name: 'Transit Dakar SA', address: 'Rue 10, Dakar', ninea: '001122334' })
    expect(await orderRow(a.id)).toMatchObject({ billing_name: 'Transit Dakar SA', billing_ninea: '001122334', invoice_number: null })
    await refused(billing(a.id, { name: 'Transit Dakar SA', invoiceNumber: 'F-001' }), /enterprise_invoice_before_payment/)
    await payOrder(a.id)
    await payOrder(b.id)
    await billing(a.id, { name: 'Transit Dakar SA', invoiceNumber: 'F-001' })
    await refused(billing(b.id, { name: 'Banque Sahel', invoiceNumber: ' f-001' }), /enterprise_invoice_already_used/)
    await refused(billing(a.id, { name: '' }), /enterprise_billing_invalid/)
    await refused(billing(a.id, { name: 'Transit Dakar SA' }, LEARNER), /enterprise_actor_not_admin/)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('B2B-04 · access is opened for six months from attribution', () => {
  it('assigns a seat: an active CORPORATE_LICENSE for exactly six months, attributed to the organization', async () => {
    const r = await createOrder()
    await payOrder(r.id)
    const a = await assign(r.id, ALICE, 'Alice@Example.test ')
    expect(a.result).toBe('assigned')
    const e = (await db.query<Json>(`select *, (expires_at = starts_at + interval '6 months') as six,
                                       (starts_at <= now()) as started from public.entitlements where id = $1`, [a.entitlementId])).rows[0]
    expect(e).toMatchObject({ user_id: ALICE, course_id: C1, source: 'CORPORATE_LICENSE', status: 'ACTIVE',
      organization_id: ORG_A, external_ref: `enterprise_license:${a.licenseId}`, six: true, started: true })
    const l = (await db.query<Json>('select status, holder_email, entitlement_id from public.enterprise_licenses where id = $1', [a.licenseId])).rows[0]
    expect(l).toMatchObject({ status: 'assigned', holder_email: 'alice@example.test', entitlement_id: a.entitlementId })
  })

  it('enrols the employee, so that the course is on their dashboard, and keeps an earlier enrolment as it is', async () => {
    const r = await createOrder()
    await payOrder(r.id)
    await db.query(`insert into public.enrollments (user_id, course_id, status, enrolled_at) values ($1, $2, 'expired', '2026-01-01')`, [BOB, C1])
    await assign(r.id, ALICE, 'alice@example.test')
    await assign(r.id, BOB, 'bob@example.test')
    expect((await db.query(`select user_id, status, payment_id from public.enrollments where course_id = $1 order by user_id`, [C1])).rows)
      .toEqual([{ user_id: ALICE, status: 'active', payment_id: null }, { user_id: BOB, status: 'expired', payment_id: null }])
  })

  it('is idempotent per (order, e-mail, course): a second commit consumes no second seat', async () => {
    const r = await createOrder()
    await payOrder(r.id)
    const a = await assign(r.id, ALICE, 'alice@example.test')
    const b = await assign(r.id, ALICE, 'alice@example.test')
    expect(b).toMatchObject({ result: 'already_assigned', licenseId: a.licenseId })
    expect(await count(`select count(*)::int as n from public.enterprise_licenses where status = 'assigned'`)).toBe(1)
  })

  it('honours a shorter « Échéance » and a later « Date de début », never more than six months', async () => {
    const r = await createOrder()
    await payOrder(r.id)
    const d0 = await today()
    const start = addDays(d0, 10)
    const end = addDays(d0, 40)
    const a = await assign(r.id, ALICE, 'alice@example.test', C1, start, end)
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
    await payOrder(r.id)
    const [s, e] = (dates as (_day: string) => (string | null)[])(await today())
    await refused(assign(r.id, ALICE, 'alice@example.test', C1, s, e), re)
    expect(await count(`select count(*)::int as n from public.enterprise_licenses where status = 'assigned'`)).toBe(0)
  })

  it('refuses when no seat is left, and a learner who already has access, without consuming a seat', async () => {
    const r = await createOrder({ lines: [{ courseId: C1, quantity: 1 }], people: 1 })
    await payOrder(r.id)
    await db.query(`insert into public.entitlements (user_id, course_id, source, status) values ($1, $2, 'MANUAL_ADMIN', 'ACTIVE')`, [BOB, C1])
    await refused(assign(r.id, BOB, 'bob@example.test'), /enterprise_already_has_access/)
    await assign(r.id, ALICE, 'alice@example.test')
    await refused(assign(r.id, LEARNER, 'learner@example.test'), /enterprise_no_license_left/)
  })

  it('a lapsed entitlement does not block a new licence', async () => {
    const r = await createOrder()
    await payOrder(r.id)
    await db.query(`insert into public.entitlements (user_id, course_id, source, status, starts_at, expires_at)
                    values ($1, $2, 'MANUAL_ADMIN', 'ACTIVE', now() - interval '2 days', now() - interval '1 day')`, [ALICE, C1])
    expect((await assign(r.id, ALICE, 'alice@example.test')).result).toBe('assigned')
  })

  it.each([
    ['an e-mail that is not the account', [ALICE, 'bob@example.test'], /enterprise_holder_mismatch/],
    ['a malformed e-mail', [ALICE, 'alice'], /enterprise_email_invalid/],
    ['a suspended account', [CAROL, 'carol@example.test'], /enterprise_account_inactive/],
  ])('refuses %s', async (_l, who, re) => {
    const r = await createOrder()
    await payOrder(r.id)
    const [u, e] = who as string[]
    await refused(assign(r.id, u, e), re)
  })

  it('refuses a course the order does not contain', async () => {
    const r = await createOrder({ lines: [{ courseId: C1, quantity: 1 }], people: 1 })
    await payOrder(r.id)
    await refused(assign(r.id, ALICE, 'alice@example.test', C2), /enterprise_course_not_ordered/)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('B2B-05 · unassigned licences expire, with no extension', () => {
  it('refuses any assignment once the period has ended, with no job having run', async () => {
    const r = await createOrder()
    await payOrder(r.id)
    await endPeriod(r.id)
    await refused(assign(r.id, ALICE, 'alice@example.test'), /enterprise_period_ended/)
  })

  it('materialises « expirée » for unassigned seats only, and records it', async () => {
    const r = await createOrder()
    await payOrder(r.id)
    const a = await assign(r.id, ALICE, 'alice@example.test')
    await endPeriod(r.id)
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
describe('B2B-06 / B2B-07 · transfer only while the course was never opened', () => {
  /** A paid order with Alice on one seat. `tracked`: 070 was there before the seat was given. */
  async function assigned(tracked = true) {
    if (tracked) await db.exec(LESSON_OPENS)
    const r = await createOrder()
    await payOrder(r.id)
    const a = await assign(r.id, ALICE, 'alice@example.test')
    return { orderId: String(r.id), licenseId: String(a.licenseId), entitlementId: String(a.entitlementId) }
  }
  const openState = async (orderId: string) =>
    (await db.query<{ s: string }>('select open_state as s from public.enterprise_license_open_states($1)', [orderId])).rows.map(r => r.s)

  it('refuses every transfer when openings are not recorded (070 absent), with its own reason', async () => {
    const { orderId, licenseId } = await assigned(false)
    expect(await openState(orderId)).toEqual(['unavailable'])
    await refused(transfer(licenseId, BOB, 'bob@example.test'), /enterprise_open_tracking_unavailable/)
  })

  it('a seat given BEFORE openings were recorded stays refused after 070: nothing proves it was never opened', async () => {
    const { orderId, licenseId } = await assigned(false)
    await db.exec(LESSON_OPENS)
    expect(await openState(orderId)).toEqual(['unavailable'])
    await refused(transfer(licenseId, BOB, 'bob@example.test'), /enterprise_open_tracking_unavailable/)
  })

  it('B2B-06: transfers a seat nobody opened — same seat, old access revoked, and no extra day for the new holder', async () => {
    const { orderId, licenseId, entitlementId } = await assigned()
    expect(await openState(orderId)).toEqual(['not_opened'])
    const t = await transfer(licenseId, BOB, 'bob@example.test')
    expect(t.result).toBe('transferred')
    const old = (await db.query<Json>('select status, revoked_reason, expires_at from public.entitlements where id = $1', [entitlementId])).rows[0]
    expect(old).toMatchObject({ status: 'REVOKED', revoked_reason: 'Licence entreprise transférée' })
    const fresh = (await db.query<Json>(`select user_id, status, organization_id, expires_at from public.entitlements where id = $1`, [t.entitlementId])).rows[0]
    expect(fresh).toMatchObject({ user_id: BOB, status: 'ACTIVE', organization_id: ORG_A })
    expect(fresh.expires_at).toEqual(old.expires_at)
    expect(await count('select count(*)::int as n from public.enrollments where user_id = $1 and course_id = $2', [BOB, C1])).toBe(1)
    const seats = (await db.query<Json>(`select status, holder_email, transferred_from_id from public.enterprise_licenses
                                         where order_id = $1 and course_id = $2`, [orderId, C1])).rows
    expect(seats.filter(s => s.status === 'transferred')).toHaveLength(1)
    expect(seats.find(s => s.holder_email === 'bob@example.test')).toMatchObject({ status: 'assigned', transferred_from_id: licenseId })
    // The pool did not grow: still two current seats for C1.
    expect(seats.filter(s => s.status !== 'transferred')).toHaveLength(2)
    expect(await count(`select count(*)::int as n from public.enterprise_license_events where kind like 'license_transferred_%' and actor_id = $1`, [ADMIN])).toBe(2)
    // It may change hands again, still with the same end date.
    const back = await transfer(t.licenseId, LEARNER, 'learner@example.test')
    expect(back.expiresAt).toBe(t.expiresAt)
  })

  it('B2B-07: refuses once the holder opened a lesson, and changes nothing', async () => {
    const { orderId, licenseId, entitlementId } = await assigned()
    await db.query(`insert into public.lesson_opens (user_id, lesson_id, course_id) values ($1, $2, $3)`, [ALICE, LES1, C1])
    expect(await openState(orderId)).toEqual(['opened'])
    await refused(transfer(licenseId, BOB, 'bob@example.test'), /enterprise_license_opened/)
    expect((await db.query<Json>('select status from public.entitlements where id = $1', [entitlementId])).rows[0].status).toBe('ACTIVE')
    expect(await count(`select count(*)::int as n from public.entitlements where user_id = $1`, [BOB])).toBe(0)
  })

  it('B2B-07: a completed lesson counts as an opening, with or without 070', async () => {
    for (const tracked of [false, true]) {
      await reset()
      const { licenseId } = await assigned(tracked)
      await db.query(`insert into public.lesson_progress (user_id, lesson_id) values ($1, $2)`, [ALICE, LES1])
      await refused(transfer(licenseId, BOB, 'bob@example.test'), /enterprise_license_opened/)
    }
  })

  it('« jamais ouverte »: an opening under an earlier access counts too', async () => {
    const { licenseId } = await assigned()
    await db.query(`insert into public.lesson_opens (user_id, lesson_id, course_id, first_opened_at, last_opened_at)
                    values ($1, $2, $3, now() - interval '1 year', now() - interval '11 months')`, [ALICE, LES1, C1])
    await refused(transfer(licenseId, BOB, 'bob@example.test'), /enterprise_license_opened/)
  })

  it.each([
    ['to the same person', ALICE, 'alice@example.test', /enterprise_same_holder/],
    ['to a learner who already has access', LEARNER, 'learner@example.test', /enterprise_already_has_access/],
    ['to an account that is not active', CAROL, 'carol@example.test', /enterprise_account_inactive/],
    ['to an e-mail that is not the account', BOB, 'learner@example.test', /enterprise_holder_mismatch/],
  ])('refuses a transfer %s', async (_l, u, e, re) => {
    const { licenseId } = await assigned()
    await db.query(`insert into public.entitlements (user_id, course_id, source, status) values ($1, $2, 'MANUAL_ADMIN', 'ACTIVE')`, [LEARNER, C1])
    await refused(transfer(licenseId, u, e), re)
  })

  it('refuses a seat already transferred, one whose access has ended, and any transfer after the period', async () => {
    const { orderId, licenseId } = await assigned()
    await transfer(licenseId, BOB, 'bob@example.test')
    await refused(transfer(licenseId, LEARNER, 'learner@example.test'), /enterprise_license_not_assigned/)
    const seat = (await db.query<{ id: string }>(`select id from public.enterprise_licenses where holder_email = 'bob@example.test'`)).rows[0].id
    await db.exec('alter table public.enterprise_licenses disable trigger enterprise_licenses_guard')
    await db.query(`update public.enterprise_licenses set access_starts_at = now() - interval '2 days', access_expires_at = now() - interval '1 day' where id = $1`, [seat])
    await db.exec('alter table public.enterprise_licenses enable trigger enterprise_licenses_guard')
    await refused(transfer(seat, LEARNER, 'learner@example.test'), /enterprise_access_ended/)
    await endPeriod(orderId)
    await refused(transfer(seat, LEARNER, 'learner@example.test'), /enterprise_period_ended/)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('B2B-08 · isolation between companies, and no privilege for imported employees', () => {
  it('an imported employee becomes a viewer of their own company and nothing more', async () => {
    const r = await createOrder()
    await payOrder(r.id)
    await assign(r.id, ALICE, 'alice@example.test')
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
    await payOrder(a.id)
    await payOrder(b.id)
    await assign(a.id, ALICE, 'alice@example.test')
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
