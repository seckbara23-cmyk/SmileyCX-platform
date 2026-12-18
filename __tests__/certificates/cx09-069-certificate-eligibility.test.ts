/**
 * CX-RAPID-09 (CER-06 / QUI-13) — migration 069 against a real Postgres (PGlite).
 *
 * The schema is the minimum the rule reads, with Supabase's default privileges
 * granted FIRST so 069's revokes have to do the work, and with the two learner
 * INSERT policies production carries (013, 001) so their removal is observed.
 *
 * Three certificates exist BEFORE 069 is applied — one compliant, two that the
 * new rule would refuse — so the suite proves the migration changes no
 * existing row, compliant or not.
 *
 * Each case also asks the TypeScript rule (lib/certificates/eligibility.ts)
 * the same question from the same facts: the application and the database
 * must never disagree about a certificate.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { evaluateCertificateEligibility } from '@/lib/certificates/eligibility'

const M069 = readFileSync(join(process.cwd(), 'supabase', 'migrations', '069_certificate_eligibility.sql'), 'utf8')

const ADMIN     = '11111111-1111-4111-8111-111111111111'
const LEARNER   = '22222222-2222-4222-8222-222222222222'
const LEGACY_A  = '33333333-3333-4333-8333-333333333333'
const LEGACY_B  = '44444444-4444-4444-8444-444444444444'
const UNVERIFIED = '55555555-5555-4555-8555-555555555555'
const SUSPENDED = '66666666-6666-4666-8666-666666666666'

const C_PAID  = 'aaaaaaaa-0000-4000-8000-000000000001'   // C1-F2: two modules, three lessons, a final exam
const C_FREE  = 'aaaaaaaa-0000-4000-8000-000000000004'   // C1-F4: lessons, no final exam
const M1 = 'bbbbbbbb-0000-4000-8000-000000000001'
const M2 = 'bbbbbbbb-0000-4000-8000-000000000002'
const MF = 'bbbbbbbb-0000-4000-8000-000000000004'
const L1 = 'cccccccc-0000-4000-8000-000000000001'
const L2 = 'cccccccc-0000-4000-8000-000000000002'
const L3 = 'cccccccc-0000-4000-8000-000000000003'
const LF = 'cccccccc-0000-4000-8000-000000000004'
const EXAM      = 'dddddddd-0000-4000-8000-000000000001'
const MOD_QUIZ  = 'dddddddd-0000-4000-8000-000000000002'
const LESS_QUIZ = 'dddddddd-0000-4000-8000-000000000003'

let db: PGlite

const BASE = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin bypassrls;
alter default privileges in schema public grant all on tables    to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
create schema auth;
create table auth.users (id uuid primary key, email_confirmed_at timestamptz);
create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
create table public.profiles (id uuid primary key, platform_role text not null default 'user', account_status text not null default 'active');
create table public.courses (id uuid primary key, code text unique, title text not null default 'x');
create table public.modules (id uuid primary key, course_id uuid not null references public.courses(id));
create table public.lessons (id uuid primary key, module_id uuid not null references public.modules(id));
create table public.lesson_progress (
  id uuid primary key default gen_random_uuid(), user_id uuid not null, lesson_id uuid not null references public.lessons(id),
  is_completed boolean not null default false);
create table public.quizzes (
  id uuid primary key, course_id uuid references public.courses(id), module_id uuid references public.modules(id),
  lesson_id uuid references public.lessons(id), passing_score integer not null default 70,
  created_at timestamptz not null default now(),
  constraint quizzes_single_parent check (((module_id is not null)::int + (lesson_id is not null)::int + (course_id is not null)::int) = 1));
create table public.quiz_attempts (
  id uuid primary key default gen_random_uuid(), user_id uuid not null, quiz_id uuid not null references public.quizzes(id),
  score integer not null, max_score integer not null, passed boolean not null default false,
  created_at timestamptz not null default now());
create table public.entitlements (
  id uuid primary key default gen_random_uuid(), user_id uuid not null, course_id uuid not null,
  status text not null, starts_at timestamptz, expires_at timestamptz, revoked_at timestamptz);
create function public.entitlement_accessible(p_status text, p_starts_at timestamptz, p_expires_at timestamptz, p_revoked_at timestamptz)
returns boolean language sql stable as $$
  select p_status = 'ACTIVE' and p_revoked_at is null
     and (p_starts_at is null or p_starts_at <= now()) and (p_expires_at is null or p_expires_at > now())
$$;
create table public.audit_log (
  id uuid primary key default gen_random_uuid(), event_type text not null,
  actor_type text not null check (actor_type in ('admin', 'self', 'system', 'anonymous')),
  actor_id uuid, actor_email text, subject_user_id uuid, subject_email text, method text, invitation_id uuid,
  outcome text not null check (outcome in ('success', 'failure')), reason text, ip text, user_agent text,
  metadata jsonb not null default '{}'::jsonb, created_at timestamptz not null default now());
create table public.certificates (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id), course_id uuid not null references public.courses(id),
  issued_at timestamptz not null default now(), certificate_number text not null unique,
  status text not null default 'valid' check (status in ('valid', 'revoked', 'pilot', 'duplicate')),
  revoked_at timestamptz, revoked_reason text);
alter table public.certificates enable row level security;
create policy "certificates_select_own" on public.certificates for select using (user_id = auth.uid());
create policy "certificates_insert_auth" on public.certificates for insert with check (user_id = auth.uid());
create policy "certs_insert_own" on public.certificates for insert with check (user_id = auth.uid());
`

const SEED = `
insert into auth.users values
  ('${ADMIN}', now()), ('${LEARNER}', now()), ('${LEGACY_A}', now()), ('${LEGACY_B}', now()),
  ('${UNVERIFIED}', null), ('${SUSPENDED}', now());
insert into public.profiles values
  ('${ADMIN}', 'super_admin', 'active'), ('${LEARNER}', 'user', 'active'), ('${LEGACY_A}', 'user', 'active'),
  ('${LEGACY_B}', 'user', 'active'), ('${UNVERIFIED}', 'user', 'active'), ('${SUSPENDED}', 'user', 'suspended');
insert into public.courses values ('${C_PAID}', 'C1-F2', 'Paid'), ('${C_FREE}', 'C1-F4', 'Free');
insert into public.modules values ('${M1}', '${C_PAID}'), ('${M2}', '${C_PAID}'), ('${MF}', '${C_FREE}');
insert into public.lessons values ('${L1}', '${M1}'), ('${L2}', '${M1}'), ('${L3}', '${M2}'), ('${LF}', '${MF}');
insert into public.quizzes (id, course_id, module_id, lesson_id, passing_score) values
  ('${EXAM}', '${C_PAID}', null, null, 70),
  ('${MOD_QUIZ}', null, '${M1}', null, 80),
  ('${LESS_QUIZ}', null, null, '${L1}', 80);
-- Three certificates that exist before 069: one compliant, two that the new rule refuses.
insert into public.entitlements (user_id, course_id, status) values
  ('${LEGACY_A}', '${C_PAID}', 'ACTIVE'), ('${LEGACY_B}', '${C_PAID}', 'ACTIVE');
insert into public.lesson_progress (user_id, lesson_id, is_completed) values
  ('${LEGACY_A}', '${L1}', true), ('${LEGACY_A}', '${L2}', true), ('${LEGACY_A}', '${L3}', true),
  ('${LEGACY_B}', '${L1}', true), ('${LEGACY_B}', '${L2}', true), ('${LEGACY_B}', '${L3}', true);
insert into public.quiz_attempts (user_id, quiz_id, score, max_score, passed) values
  ('${LEGACY_A}', '${EXAM}', 70, 100, true);
insert into public.certificates (user_id, course_id, certificate_number, issued_at) values
  ('${LEGACY_A}', '${C_PAID}', 'XPC-2026-900002', '2026-11-20T10:00:00Z'),
  ('${LEGACY_B}', '${C_PAID}', 'XPC-2026-900001', '2026-11-21T09:30:00Z'),
  ('${ADMIN}', '${C_FREE}', 'XPC-2026-000001', '2026-11-01T09:00:00Z');
`

let legacySnapshot = ''
const snapshot = async () =>
  JSON.stringify((await db.query(`select * from public.certificates where certificate_number in
    ('XPC-2026-900002', 'XPC-2026-900001', 'XPC-2026-000001') order by certificate_number`)).rows)

async function refused(p: Promise<unknown>, re: RegExp) {
  let msg = ''
  try { await p } catch (e) { msg = (e as Error).message }
  expect(msg, 'expected a refusal').toMatch(re)
}

/** Reset the learner under test, leaving the legacy rows alone. */
async function resetLearner() {
  await db.exec(`
    delete from public.certificates where user_id in ('${LEARNER}', '${UNVERIFIED}', '${SUSPENDED}');
    delete from public.lesson_progress where user_id in ('${LEARNER}', '${UNVERIFIED}', '${SUSPENDED}');
    delete from public.quiz_attempts where user_id in ('${LEARNER}', '${UNVERIFIED}', '${SUSPENDED}');
    delete from public.entitlements where user_id in ('${LEARNER}', '${UNVERIFIED}', '${SUSPENDED}', '${ADMIN}');
    delete from public.audit_log;
    update public.quizzes set passing_score = 70 where id = '${EXAM}';
  `)
}

async function learner(o: {
  user?: string; lessons?: string[]; exam?: Array<[number, number]>; formative?: Array<[string, number]>;
  entitlement?: 'ACTIVE' | 'EXPIRED' | 'REVOKED' | null; course?: string
} = {}) {
  const user = o.user ?? LEARNER
  const course = o.course ?? C_PAID
  if (o.entitlement !== null) {
    const ent = o.entitlement ?? 'ACTIVE'
    await db.query(
      `insert into public.entitlements (user_id, course_id, status, expires_at, revoked_at) values ($1, $2, $3, $4, $5)`,
      [user, course, ent === 'REVOKED' ? 'REVOKED' : 'ACTIVE',
       ent === 'EXPIRED' ? '2026-01-01T00:00:00Z' : null, ent === 'REVOKED' ? '2026-11-01T00:00:00Z' : null])
  }
  for (const l of o.lessons ?? [L1, L2, L3]) {
    await db.query(`insert into public.lesson_progress (user_id, lesson_id, is_completed) values ($1, $2, true)`, [user, l])
  }
  for (const [score, max] of o.exam ?? []) {
    await db.query(`insert into public.quiz_attempts (user_id, quiz_id, score, max_score, passed) values ($1, $2, $3, $4, $5)`,
      [user, EXAM, score, max, score * 100 >= 80 * max])
  }
  for (const [quiz, score] of o.formative ?? []) {
    await db.query(`insert into public.quiz_attempts (user_id, quiz_id, score, max_score, passed) values ($1, $2, $3, 100, false)`,
      [user, quiz, score])
  }
}

const verdict = async (user = LEARNER, course = C_PAID) =>
  (await db.query<{ v: { eligible: boolean; reasons: string[]; threshold?: number } }>(
    'select public.certificate_eligibility($1, $2) as v', [user, course])).rows[0].v

let n = 0
const issue = (user = LEARNER, course = C_PAID, status = 'valid') =>
  db.query(`insert into public.certificates (user_id, course_id, certificate_number, status) values ($1, $2, $3, $4)`,
    [user, course, `XPC-2026-${String(700000 + ++n)}`, status])

/** The TypeScript rule, fed the same facts the database holds. */
async function tsVerdict(user = LEARNER, course = C_PAID, hasAccess = true) {
  const total = Number((await db.query<{ n: number }>(
    `select count(*)::int as n from public.lessons l join public.modules m on m.id = l.module_id where m.course_id = $1`, [course])).rows[0].n)
  const done = Number((await db.query<{ n: number }>(
    `select count(distinct lp.lesson_id)::int as n from public.lesson_progress lp join public.lessons l on l.id = lp.lesson_id
       join public.modules m on m.id = l.module_id where m.course_id = $1 and lp.user_id = $2 and lp.is_completed`, [course, user])).rows[0].n)
  const exam = (await db.query<{ id: string; passing_score: number }>(
    `select id, passing_score from public.quizzes where course_id = $1 order by created_at, id limit 1`, [course])).rows[0]
  const attempts = exam
    ? (await db.query<{ score: number; max_score: number }>(
        `select score, max_score from public.quiz_attempts where user_id = $1 and quiz_id = $2`, [user, exam.id])).rows
    : []
  return evaluateCertificateEligibility({
    hasAccess, totalLessons: total, completedLessons: done,
    finalExam: exam ? { id: exam.id, passingScore: exam.passing_score } : null,
    attempts: attempts.map(a => ({ score: a.score, maxScore: a.max_score })),
  })
}

beforeAll(async () => {
  db = new PGlite()
  await db.exec(BASE)
  await db.exec(SEED)
  legacySnapshot = await snapshot()
  await db.exec(M069)
}, 60_000)
afterAll(async () => { await db?.close() })
beforeEach(async () => { await resetLearner() })

describe('069 · applies whole, and touches no existing certificate', () => {
  it('creates the rule, the trigger, the index and the override', async () => {
    const t = await db.query<{ n: number }>(`select count(*)::int as n from pg_trigger where not tgisinternal and tgname = 'certificates_enforce_eligibility'`)
    expect(t.rows[0].n).toBe(1)
    const i = await db.query<{ n: number }>(`select count(*)::int as n from pg_indexes where indexname = 'certificates_one_valid_per_learner_course'`)
    expect(i.rows[0].n).toBe(1)
  })

  it('legacy certificates issued before 069, including ones the new rule would refuse, are byte-identical', async () => {
    expect(await snapshot()).toBe(legacySnapshot)
    // The rule would refuse both legacy learners today: 70 % and no attempt.
    expect((await verdict(LEGACY_A)).reasons).toEqual(['final_exam_below_threshold'])
    expect((await verdict(LEGACY_B)).reasons).toEqual(['final_exam_not_attempted'])
  })

  it('drops both learner INSERT policies and keeps the select policy', async () => {
    const p = await db.query<{ policyname: string }>(`select policyname from pg_policies where tablename = 'certificates' order by 1`)
    expect(p.rows.map(r => r.policyname)).toEqual(['certificates_select_own'])
  })
})

describe('069 · the 80 % rule', () => {
  it('79 % is refused, 80 % is accepted — passing_score 70 never lowers the floor', async () => {
    await learner({ exam: [[79, 100]] })
    expect(await verdict()).toMatchObject({ eligible: false, reasons: ['final_exam_below_threshold'], threshold: 80 })
    expect((await tsVerdict()).reasons).toEqual(['final_exam_below_threshold'])
    await refused(issue(), /certificate_not_eligible/)

    await learner({ lessons: [], entitlement: null, exam: [[80, 100]] })
    expect(await verdict()).toMatchObject({ eligible: true, reasons: [] })
    expect((await tsVerdict()).eligible).toBe(true)
    await issue()
  })

  it('judges the score, not the stored passed flag: a 70 % attempt marked passed does not count', async () => {
    await learner()
    await db.query(`insert into public.quiz_attempts (user_id, quiz_id, score, max_score, passed) values ($1, $2, 70, 100, true)`, [LEARNER, EXAM])
    expect((await verdict()).reasons).toEqual(['final_exam_below_threshold'])
    await refused(issue(), /certificate_not_eligible/)
  })

  it('reads raw points as a ratio: 16/20 passes, 15/20 does not', async () => {
    await learner({ exam: [[15, 20]] })
    expect((await verdict()).eligible).toBe(false)
    await learner({ lessons: [], entitlement: null, exam: [[16, 20]] })
    expect((await verdict()).eligible).toBe(true)
    expect((await tsVerdict()).eligible).toBe(true)
  })

  it('a passing_score above 80 raises the bar: 85 % fails at 90', async () => {
    await db.exec(`update public.quizzes set passing_score = 90 where id = '${EXAM}'`)
    await learner({ exam: [[85, 100]] })
    expect(await verdict()).toMatchObject({ eligible: false, threshold: 90 })
    expect((await tsVerdict()).threshold).toBe(90)
  })

  it('the best attempt counts: a later failure never takes back a pass', async () => {
    await learner({ exam: [[90, 100], [10, 100]] })
    expect((await verdict()).eligible).toBe(true)
  })
})

describe('069 · lessons, exam, access, and what never blocks', () => {
  it('no exam attempt means no certificate, even with every lesson done', async () => {
    await learner()
    expect((await verdict()).reasons).toEqual(['final_exam_not_attempted'])
    expect((await tsVerdict()).reasons).toEqual(['final_exam_not_attempted'])
    await refused(issue(), /certificate_not_eligible/)
  })

  it('incomplete lessons mean no certificate, even with the exam passed', async () => {
    await learner({ lessons: [L1, L2], exam: [[100, 100]] })
    expect((await verdict()).reasons).toEqual(['lessons_incomplete'])
    expect((await tsVerdict()).messages).toEqual(['Leçons restantes : 1'])
    await refused(issue(), /certificate_not_eligible/)
  })

  it('an incomplete lesson row does not count as completed', async () => {
    await learner({ lessons: [L1, L2], exam: [[100, 100]] })
    await db.query(`insert into public.lesson_progress (user_id, lesson_id, is_completed) values ($1, $2, false)`, [LEARNER, L3])
    expect((await verdict()).eligible).toBe(false)
  })

  it('a course without a final exam never issues one — the free C1-F4', async () => {
    await learner({ course: C_FREE, lessons: [LF] })
    expect(await verdict(LEARNER, C_FREE)).toMatchObject({ eligible: false, reasons: ['no_certificate_offer'] })
    expect((await tsVerdict(LEARNER, C_FREE)).offersCertificate).toBe(false)
    await refused(issue(LEARNER, C_FREE), /certificate_not_eligible/)
  })

  it('failed formative quizzes (module and lesson) do not block', async () => {
    await learner({ exam: [[80, 100]], formative: [[MOD_QUIZ, 0], [LESS_QUIZ, 10]] })
    expect((await verdict()).eligible).toBe(true)
    expect((await tsVerdict()).eligible).toBe(true)
    await issue()
  })

  it('a formative quiz pass is not a final-exam pass', async () => {
    await learner()
    await db.query(`insert into public.quiz_attempts (user_id, quiz_id, score, max_score, passed) values ($1, $2, 100, 100, true)`, [LEARNER, MOD_QUIZ])
    expect((await verdict()).reasons).toEqual(['final_exam_not_attempted'])
  })

  it.each<[string, { entitlement?: 'EXPIRED' | 'REVOKED' | null; user?: string }]>([
    ['an expired entitlement', { entitlement: 'EXPIRED' }],
    ['a revoked entitlement',  { entitlement: 'REVOKED' }],
    ['no entitlement at all',  { entitlement: null }],
    ['an unverified e-mail',   { user: UNVERIFIED }],
    ['a suspended account',    { user: SUSPENDED }],
  ])('%s means no certificate', async (_l, o) => {
    await learner({ exam: [[100, 100]], ...o })
    const v = await verdict(o.user ?? LEARNER)
    expect(v.eligible).toBe(false)
    expect(v.reasons).toContain('no_access')
    await refused(issue(o.user ?? LEARNER), /certificate_not_eligible/)
  })
})

describe('069 · one valid certificate per learner and course', () => {
  it('a second valid certificate for the same pair is refused by the index', async () => {
    await learner({ exam: [[95, 100]] })
    await issue()
    await refused(issue(), /duplicate key|unique/)
    const c = await db.query<{ n: number }>(`select count(*)::int as n from public.certificates where user_id = $1 and status = 'valid'`, [LEARNER])
    expect(c.rows[0].n).toBe(1)
  })

  it('a revoked certificate does not block a fresh, earned one', async () => {
    await learner({ exam: [[95, 100]] })
    await issue()
    await db.query(`update public.certificates set status = 'revoked', revoked_at = now() where user_id = $1`, [LEARNER])
    await issue()
  })

  it('the trigger judges every new row, whatever status it claims', async () => {
    await learner()
    await refused(issue(LEARNER, C_PAID, 'pilot'), /certificate_not_eligible/)
  })
})

describe('069 · nothing in a browser writes a certificate', () => {
  it('anon and authenticated cannot insert, even for themselves and even when eligible', async () => {
    await learner({ exam: [[100, 100]] })
    for (const role of ['anon', 'authenticated']) {
      await db.exec(`set role ${role}`)
      await db.exec(`select set_config('request.jwt.claim.sub', '${LEARNER}', false)`)
      await refused(db.query(`insert into public.certificates (user_id, course_id, certificate_number) values ($1, $2, 'XPC-2026-111111')`, [LEARNER, C_PAID]),
        /permission denied/)
      await refused(db.query('select public.certificate_eligibility($1, $2)', [LEARNER, C_PAID]), /permission denied/)
      await db.exec('reset role')
    }
  })

  it('service_role issues through the rule, and is refused like anyone else', async () => {
    await learner()
    await db.exec('set role service_role')
    try {
      await refused(issue(), /certificate_not_eligible/)
    } finally { await db.exec('reset role') }
    await db.query(`insert into public.quiz_attempts (user_id, quiz_id, score, max_score) values ($1, $2, 80, 100)`, [LEARNER, EXAM])
    await db.exec('set role service_role')
    try { await issue() } finally { await db.exec('reset role') }
  })

  it('no application role can execute the trigger function; only service_role the rule and the override', async () => {
    const r = await db.query<{ role: string; f: string }>(`
      select r.role, f.f from (values ('anon'), ('authenticated'), ('service_role')) r(role),
        (values ('public.certificate_eligibility(uuid, uuid)'), ('public.certificates_enforce_eligibility()'),
                ('public.admin_issue_certificate_override(uuid, uuid, text, uuid, text)')) f(f)
       where has_function_privilege(r.role, f.f, 'execute') order by 1, 2`)
    expect(r.rows.map(x => `${x.role} ${x.f}`)).toEqual([
      'service_role public.admin_issue_certificate_override(uuid, uuid, text, uuid, text)',
      'service_role public.certificate_eligibility(uuid, uuid)',
    ])
  })
})

describe('069 · the audited administrator override', () => {
  const override = (o: Partial<{ user: string; course: string; reason: string | null; actor: string | null }> = {}) =>
    db.query<{ r: { certificate_id: string; certificate_number: string } }>(
      'select public.admin_issue_certificate_override($1, $2, $3, $4, $5) as r',
      [o.user ?? LEARNER, o.course ?? C_PAID, o.reason === undefined ? 'Examen passé sur papier, validé' : o.reason,
       o.actor === undefined ? ADMIN : o.actor, 'admin@example.test'])

  it('issues one certificate the rule refuses, and writes the audit row in the same transaction', async () => {
    await learner()
    const { rows } = await override()
    expect(rows[0].r.certificate_number).toMatch(/^XPC-\d{4}-\d{6}$/)
    const a = await db.query<{ event_type: string; actor_type: string; actor_id: string; subject_user_id: string; reason: string }>(
      'select event_type, actor_type, actor_id, subject_user_id, reason from public.audit_log')
    expect(a.rows).toEqual([{ event_type: 'certificate.admin_override_issued', actor_type: 'admin', actor_id: ADMIN,
      subject_user_id: LEARNER, reason: 'Examen passé sur papier, validé' }])
  })

  it.each([
    ['a learner as actor', { actor: LEARNER }, /certificate_override_actor_not_admin/],
    ['no actor',           { actor: null },    /certificate_override_actor_not_admin/],
    ['no reason',          { reason: null },   /certificate_override_reason_required/],
    ['a short reason',     { reason: 'ok' },   /certificate_override_reason_required/],
  ])('refuses %s, and issues nothing', async (_l, o, re) => {
    await learner()
    await refused(override(o), re)
    const c = await db.query<{ n: number }>('select count(*)::int as n from public.certificates where user_id = $1', [LEARNER])
    expect(c.rows[0].n).toBe(0)
  })

  it('refuses a second valid certificate even through the override', async () => {
    await learner({ exam: [[100, 100]] })
    await issue()
    await refused(override(), /certificate_override_already_issued/)
  })

  it('the confirmation covers that one statement: a plain insert after it, in the same transaction, is refused', async () => {
    await learner({ course: C_FREE, lessons: [LF] })
    await db.exec('begin')
    let msg = ''
    try {
      await override({ course: C_FREE })
      // Same learner, same course: only a confirmation left behind could let this through.
      await issue(LEARNER, C_FREE, 'pilot')
    } catch (e) { msg = (e as Error).message }
    await db.exec('rollback')
    expect(msg).toMatch(/certificate_not_eligible/)
  })
})

describe('069 · refuses to start over duplicates it would have to resolve', () => {
  it('stops, and changes nothing, when a pair already holds two valid certificates', async () => {
    const other = new PGlite()
    try {
      await other.exec(BASE)
      await other.exec(SEED)
      await other.exec(`insert into public.certificates (user_id, course_id, certificate_number) values ('${LEGACY_A}', '${C_PAID}', 'XPC-2026-900003')`)
      let msg = ''
      try { await other.exec(M069) } catch (e) { msg = (e as Error).message }
      await other.exec('rollback').catch(() => {})
      expect(msg).toMatch(/069 preflight: some learners hold two valid certificates/)
      const t = await other.query<{ n: number }>(`select count(*)::int as n from pg_trigger where tgname = 'certificates_enforce_eligibility'`)
      expect(t.rows[0].n).toBe(0)
      const p = await other.query<{ n: number }>(`select count(*)::int as n from pg_policies where policyname = 'certificates_insert_auth'`)
      expect(p.rows[0].n).toBe(1)
    } finally { await other.close() }
  }, 60_000)
})
