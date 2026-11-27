-- ============================================================================
-- Migration 071 — CX-RAPID-09 B2B: enterprise orders, licence pools, CSV
-- imports and the enterprise PayTech payment link.
--
-- Run as a SINGLE TRANSACTION. Forward-only. Writes no data row.
-- ⚠ NOT APPLIED AT AUTHORING TIME. Apply only with the owner's authorization.
--
-- ── WHY ─────────────────────────────────────────────────────────────────────
--
-- An administrator must be able to sell a company N licences of some courses,
-- take one PayTech payment for the exact quote amount, then import the
-- company's employees and open their access, without anyone touching the
-- database by hand. Before this migration an organization was structure only:
-- no order, no quantity, no price, no payment and no pool to draw from.
--
-- ── WHAT IT CREATES ─────────────────────────────────────────────────────────
--
--   enterprise_orders          one quote per company: status unpaid → paid,
--                              the exact total, and `licenses_expire_at`, the
--                              end of the period for licences never assigned.
--   enterprise_order_lines     course × quantity × unit price. Immutable.
--   enterprise_licenses        the pool: one row per seat, statuses
--                              unassigned | assigned | transferred | expired.
--   enterprise_order_payments  the PayTech attempts of an order, with their
--                              own `XPENT-` reference and their own state
--                              machine. Separate from public.payments on
--                              purpose: the B2C completion authority (062) is
--                              neither called nor changed.
--   enterprise_import_batches  a CSV import and its per-row preview, kept on
--   enterprise_import_rows     the server so the confirmation commits what the
--                              server checked, never what a browser resent.
--   enterprise_license_events  append-only record of every transition.
--
-- ── THE RULES, AND WHERE THE DATABASE ENFORCES THEM ────────────────────────
--
--   * No activation before 100 % payment: enterprise_assign_license() refuses
--     an order that is not `paid`, and only enterprise_payment_complete() makes
--     it paid, at exactly the stored amount, which must equal the sum of the
--     lines. A partial or different amount never marks an order paid.
--   * Access lasts six months from attribution: the entitlement is written
--     with expires_at = starts_at + 6 months, or earlier when the CSV gives an
--     earlier « Échéance », never later.
--   * Unassigned licences expire at `licenses_expire_at`, with no extension:
--     the date is immutable and assignment is refused from that instant, with
--     no job in the loop. enterprise_expire_unassigned_licenses() only
--     materialises the status for display.
--   * Transfer only while the first holder has opened nothing: read from
--     public.lesson_opens (shared contract, migration 070). If that table is
--     absent the transfer is REFUSED, never guessed.
--   * No overselling: assignment locks the order row, so two concurrent imports
--     on one order serialise, and a partial unique index allows exactly one
--     current row per seat.
--   * Isolation: every table here is closed to anon and authenticated (no
--     grant, RLS on, no policy). Composite foreign keys tie every line, seat,
--     payment and import to the organization of its order, so an allocation
--     can never cross organisations. Imported employees get a `viewer`
--     membership and a CORPORATE_LICENSE entitlement, never a role.
--   * No VAT: the order carries a total and no tax column.
--
-- ── WHAT IT DOES NOT TOUCH ──────────────────────────────────────────────────
-- public.payments, complete_payment(), has_course_access(), the entitlements
-- schema and every existing policy are unchanged.
-- ============================================================================

begin;

-- ══ 0. PREFLIGHT ═══════════════════════════════════════════════════════════
do $pre$
begin
  if to_regclass('public.organizations') is null or to_regclass('public.organization_memberships') is null then
    raise exception '071 preflight: organizations and organization_memberships must exist (040)';
  end if;
  if to_regclass('public.entitlements') is null or to_regclass('public.courses') is null
     or to_regclass('public.profiles') is null then
    raise exception '071 preflight: entitlements, courses and profiles must exist';
  end if;
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'entitlements' and column_name = 'organization_id') then
    raise exception '071 preflight: entitlements.organization_id is missing (040)';
  end if;
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'courses' and column_name = 'code') then
    raise exception '071 preflight: courses.code is missing (028)';
  end if;
  if (select count(*) from information_schema.columns
       where table_schema = 'public' and table_name = 'profiles'
         and column_name in ('id', 'platform_role', 'account_status')) <> 3 then
    raise exception '071 preflight: profiles is missing platform_role or account_status';
  end if;
  if to_regclass('public.payment_environment') is null then
    raise exception '071 preflight: public.payment_environment is missing (063)';
  end if;
end
$pre$;


-- ══ 1. ORDERS ══════════════════════════════════════════════════════════════
create table if not exists public.enterprise_orders (
  id                 uuid        primary key default gen_random_uuid(),
  reference          text        not null unique check (reference ~ '^ENT-[0-9]{6}-[0-9A-F]{6}$'),
  organization_id    uuid        not null references public.organizations(id) on delete restrict,
  status             text        not null default 'unpaid' check (status in ('unpaid', 'paid', 'cancelled')),
  currency           text        not null default 'XOF' check (currency = 'XOF'),
  -- Whole francs. No tax column: no VAT line until the tax regime is confirmed.
  total_amount       numeric(12,0) not null check (total_amount > 0),
  licenses_expire_at timestamptz not null,
  notes              text        check (notes is null or length(notes) <= 1000),
  created_by         uuid,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  paid_at            timestamptz,
  paid_payment_id    uuid,
  cancelled_at       timestamptz,
  constraint enterprise_orders_paid_consistent check ((status = 'paid') = (paid_at is not null)),
  constraint enterprise_orders_cancel_consistent check ((status = 'cancelled') = (cancelled_at is not null)),
  constraint enterprise_orders_period_after_creation check (licenses_expire_at > created_at),
  constraint enterprise_orders_id_org_key unique (id, organization_id)
);
create index if not exists enterprise_orders_org_idx on public.enterprise_orders (organization_id, created_at desc);

comment on table public.enterprise_orders is
  'CX-RAPID-09 B2B (071). A company order (quote). unpaid → paid only through enterprise_payment_complete(). No tax column on purpose.';
comment on column public.enterprise_orders.licenses_expire_at is
  'End of the period for licences never assigned. Immutable: no extension. Assignment is refused from this instant.';


-- ══ 2. LINES ═══════════════════════════════════════════════════════════════
create table if not exists public.enterprise_order_lines (
  id              uuid        primary key default gen_random_uuid(),
  order_id        uuid        not null,
  organization_id uuid        not null,
  course_id       uuid        not null references public.courses(id) on delete restrict,
  quantity        integer     not null check (quantity between 1 and 5000),
  unit_price      numeric(12,0) not null check (unit_price > 0),
  line_total      numeric(14,0) generated always as (quantity * unit_price) stored,
  created_at      timestamptz not null default now(),
  constraint enterprise_order_lines_order_fk foreign key (order_id, organization_id)
    references public.enterprise_orders (id, organization_id) on delete restrict,
  constraint enterprise_order_lines_one_per_course unique (order_id, course_id),
  constraint enterprise_order_lines_scope_key unique (id, order_id, organization_id, course_id)
);


-- ══ 3. PAYMENTS (separate from public.payments) ════════════════════════════
create table if not exists public.enterprise_order_payments (
  id              uuid        primary key default gen_random_uuid(),
  order_id        uuid        not null,
  organization_id uuid        not null,
  reference       text        not null unique check (reference ~ '^XPENT-[0-9]{10}-[0-9A-F]{10}$'),
  amount          numeric(12,0) not null check (amount > 0),
  currency        text        not null default 'XOF' check (currency = 'XOF'),
  provider        text        not null default 'paytech' check (provider = 'paytech'),
  provider_mode   text        not null check (provider_mode in ('test', 'live')),
  provider_token  text        unique check (provider_token is null or provider_token ~ '^[A-Za-z0-9_-]{8,128}$'),
  checkout_url    text        check (checkout_url is null or (checkout_url ~ '^https:' and length(checkout_url) <= 500)),  -- host enforced by the PayTech client before attach
  status          text        not null default 'pending'
                    check (status in ('pending', 'processing', 'completed', 'failed', 'cancelled', 'expired')),
  refusal_reason  text        check (refusal_reason is null or length(refusal_reason) <= 200),
  last_ipn_at     timestamptz,
  created_by      uuid,
  created_at      timestamptz not null default now(),
  completed_at    timestamptz,
  closed_at       timestamptz,
  constraint enterprise_order_payments_order_fk foreign key (order_id, organization_id)
    references public.enterprise_orders (id, organization_id) on delete restrict,
  constraint enterprise_order_payments_completed_consistent check ((status = 'completed') = (completed_at is not null))
);
-- One chargeable attempt per order at a time.
create unique index if not exists enterprise_order_payments_one_inflight
  on public.enterprise_order_payments (order_id) where status in ('pending', 'processing');

do $fk$
begin
  if not exists (select 1 from pg_constraint where conname = 'enterprise_orders_paid_payment_fk') then
    alter table public.enterprise_orders
      add constraint enterprise_orders_paid_payment_fk foreign key (paid_payment_id)
      references public.enterprise_order_payments (id) on delete restrict;
  end if;
end
$fk$;


-- ══ 4. THE LICENCE POOL ════════════════════════════════════════════════════
create table if not exists public.enterprise_licenses (
  id                  uuid        primary key default gen_random_uuid(),
  order_id            uuid        not null,
  organization_id     uuid        not null,
  line_id             uuid        not null,
  course_id           uuid        not null,
  seat_no             integer     not null check (seat_no >= 1),
  status              text        not null default 'unassigned'
                        check (status in ('unassigned', 'assigned', 'transferred', 'expired')),
  -- No FK on the holder: the record outlives the account, as audit_log does.
  holder_user_id      uuid,
  holder_email        text        check (holder_email is null or holder_email = lower(btrim(holder_email))),
  entitlement_id      uuid        references public.entitlements(id) on delete set null,
  assigned_at         timestamptz,
  access_starts_at    timestamptz,
  access_expires_at   timestamptz,
  assigned_by         uuid,
  transferred_from_id uuid        references public.enterprise_licenses(id) on delete restrict,
  transferred_at      timestamptz,
  expired_at          timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint enterprise_licenses_line_fk foreign key (line_id, order_id, organization_id, course_id)
    references public.enterprise_order_lines (id, order_id, organization_id, course_id) on delete restrict,
  constraint enterprise_licenses_holder_consistent check (
       (status in ('unassigned', 'expired') and holder_user_id is null and holder_email is null
        and assigned_at is null and entitlement_id is null)
    or (status in ('assigned', 'transferred') and holder_user_id is not null and holder_email is not null
        and assigned_at is not null and access_starts_at is not null and access_expires_at is not null
        and access_expires_at > access_starts_at
        and access_expires_at <= access_starts_at + interval '6 months')
  ),
  constraint enterprise_licenses_transfer_consistent check ((status = 'transferred') = (transferred_at is not null)),
  constraint enterprise_licenses_expiry_consistent check ((status = 'expired') = (expired_at is not null))
);
-- Exactly one CURRENT row per seat; transferred rows are history.
create unique index if not exists enterprise_licenses_current_seat
  on public.enterprise_licenses (line_id, seat_no) where status <> 'transferred';
-- Idempotency per (order, email, course).
create unique index if not exists enterprise_licenses_one_assigned_per_holder
  on public.enterprise_licenses (order_id, course_id, holder_email) where status = 'assigned';
create index if not exists enterprise_licenses_order_idx on public.enterprise_licenses (order_id, course_id, status);
create index if not exists enterprise_licenses_holder_idx on public.enterprise_licenses (holder_user_id) where holder_user_id is not null;


-- ══ 5. IMPORTS ═════════════════════════════════════════════════════════════
create table if not exists public.enterprise_import_batches (
  id              uuid        primary key default gen_random_uuid(),
  order_id        uuid        not null,
  organization_id uuid        not null,
  file_name       text        check (file_name is null or length(file_name) <= 200),
  status          text        not null default 'previewed' check (status in ('previewed', 'committed', 'discarded')),
  row_count       integer     not null default 0 check (row_count >= 0),
  ready_count     integer     not null default 0 check (ready_count >= 0),
  error_count     integer     not null default 0 check (error_count >= 0),
  committed_count integer,
  committed_at    timestamptz,
  created_by      uuid,
  created_at      timestamptz not null default now(),
  constraint enterprise_import_batches_order_fk foreign key (order_id, organization_id)
    references public.enterprise_orders (id, organization_id) on delete restrict
);
create index if not exists enterprise_import_batches_order_idx on public.enterprise_import_batches (order_id, created_at desc);

create table if not exists public.enterprise_import_rows (
  id           uuid        primary key default gen_random_uuid(),
  batch_id     uuid        not null references public.enterprise_import_batches(id) on delete restrict,
  row_number   integer     not null check (row_number >= 1),
  first_name   text        check (first_name is null or length(first_name) <= 120),
  last_name    text        check (last_name is null or length(last_name) <= 120),
  email        text        check (email is null or length(email) <= 254),
  phone        text        check (phone is null or length(phone) <= 40),
  job_title    text        check (job_title is null or length(job_title) <= 120),
  course_codes text[]      not null default '{}',
  start_date   date,
  end_date     date,
  status       text        not null check (status in ('ready', 'error', 'already_assigned', 'committed', 'failed')),
  message      text        check (message is null or length(message) <= 500),
  result       jsonb       not null default '{}'::jsonb,
  constraint enterprise_import_rows_unique unique (batch_id, row_number)
);


-- ══ 6. THE APPEND-ONLY EVENT RECORD ════════════════════════════════════════
create table if not exists public.enterprise_license_events (
  id              bigint      generated always as identity primary key,
  occurred_at     timestamptz not null default clock_timestamp(),
  organization_id uuid        not null,   -- no FK: the record outlives the rows it describes
  order_id        uuid        not null,
  license_id      uuid,
  payment_id      uuid,
  kind            text        not null check (kind in (
                    'order_created', 'payment_opened', 'payment_token_attached', 'payment_closed',
                    'order_paid', 'license_assigned', 'license_transferred_out', 'license_transferred_in',
                    'license_expired')),
  actor_id        uuid,
  actor_source    text        not null check (actor_source in ('admin', 'system')),
  detail          jsonb       not null default '{}'::jsonb
);
create index if not exists enterprise_license_events_order_idx on public.enterprise_license_events (order_id, occurred_at desc);

create or replace function public.enterprise_events_append_only()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  raise exception 'enterprise_license_events is append-only' using errcode = '42501';
end
$fn$;

drop trigger if exists enterprise_license_events_no_rewrite on public.enterprise_license_events;
create trigger enterprise_license_events_no_rewrite
  before update or delete on public.enterprise_license_events
  for each row execute function public.enterprise_events_append_only();
drop trigger if exists enterprise_license_events_no_truncate on public.enterprise_license_events;
create trigger enterprise_license_events_no_truncate
  before truncate on public.enterprise_license_events
  for each statement execute function public.enterprise_events_append_only();


-- ══ 7. STATE MACHINES ══════════════════════════════════════════════════════
-- Same shape as 063: the application enforces the transitions, and the
-- database enforces them again so a future code path or a hand-written UPDATE
-- cannot get round them.

create or replace function public.enterprise_orders_guard()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  if tg_op = 'DELETE' then
    raise exception 'enterprise_order_delete_refused' using errcode = 'P0001';
  end if;
  if new.id is distinct from old.id or new.reference is distinct from old.reference
     or new.organization_id is distinct from old.organization_id
     or new.total_amount is distinct from old.total_amount or new.currency is distinct from old.currency
     or new.licenses_expire_at is distinct from old.licenses_expire_at
     or new.created_at is distinct from old.created_at or new.created_by is distinct from old.created_by then
    raise exception 'enterprise_order_identity_immutable' using errcode = 'P0001';
  end if;
  if new.status is distinct from old.status
     and not (old.status = 'unpaid' and new.status in ('paid', 'cancelled')) then
    raise exception 'enterprise_order_illegal_transition' using errcode = 'P0001',
      detail = jsonb_build_object('from', old.status, 'to', new.status)::text;
  end if;
  if new.paid_payment_id is distinct from old.paid_payment_id and old.paid_payment_id is not null then
    raise exception 'enterprise_order_identity_immutable' using errcode = 'P0001';
  end if;
  new.updated_at := now();
  return new;
end
$fn$;
drop trigger if exists enterprise_orders_guard on public.enterprise_orders;
create trigger enterprise_orders_guard before update or delete on public.enterprise_orders
  for each row execute function public.enterprise_orders_guard();

create or replace function public.enterprise_lines_guard()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  if tg_op = 'INSERT' then
    if not exists (select 1 from public.enterprise_orders o where o.id = new.order_id and o.status = 'unpaid')
       or exists (select 1 from public.enterprise_order_payments p where p.order_id = new.order_id) then
      raise exception 'enterprise_lines_immutable' using errcode = 'P0001';
    end if;
    return new;
  end if;
  raise exception 'enterprise_lines_immutable' using errcode = 'P0001';
end
$fn$;
drop trigger if exists enterprise_lines_guard on public.enterprise_order_lines;
create trigger enterprise_lines_guard before insert or update or delete on public.enterprise_order_lines
  for each row execute function public.enterprise_lines_guard();

create or replace function public.enterprise_payments_guard()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
declare
  v_env      text;
  v_required text;
begin
  if tg_op = 'DELETE' then
    if old.provider_token is not null or old.status = 'completed' then
      raise exception 'enterprise_payment_delete_refused' using errcode = 'P0001';
    end if;
    return old;
  end if;
  if new.id is distinct from old.id or new.order_id is distinct from old.order_id
     or new.organization_id is distinct from old.organization_id
     or new.reference is distinct from old.reference or new.amount is distinct from old.amount
     or new.currency is distinct from old.currency or new.provider is distinct from old.provider
     or new.provider_mode is distinct from old.provider_mode
     or new.created_at is distinct from old.created_at or new.created_by is distinct from old.created_by then
    raise exception 'enterprise_payment_identity_immutable' using errcode = 'P0001';
  end if;
  if new.provider_token is distinct from old.provider_token then
    if old.provider_token is not null or old.status <> 'pending' then
      raise exception 'enterprise_payment_token_write_once' using errcode = 'P0001';
    end if;
  end if;
  if new.checkout_url is distinct from old.checkout_url and old.checkout_url is not null then
    raise exception 'enterprise_payment_token_write_once' using errcode = 'P0001';
  end if;
  if new.status is distinct from old.status then
    if not (
         (old.status = 'pending'    and new.status in ('processing', 'completed', 'failed', 'cancelled', 'expired'))
      or (old.status = 'processing' and new.status in ('completed', 'failed', 'cancelled', 'expired'))
    ) then
      raise exception 'enterprise_payment_illegal_transition' using errcode = 'P0001',
        detail = jsonb_build_object('from', old.status, 'to', new.status)::text;
    end if;
  end if;
  if new.completed_at is distinct from old.completed_at
     and not (new.status = 'completed' and old.status <> 'completed') then
    raise exception 'enterprise_payment_completed_at_immutable' using errcode = 'P0001';
  end if;
  -- A sale must belong to this database's kind of money (063's rule).
  if new.status = 'completed' and old.status <> 'completed' then
    select e.mode into v_env from public.payment_environment e where e.singleton;
    v_required := case coalesce(v_env, 'live') when 'sandbox' then 'test' else 'live' end;
    if new.provider_mode is distinct from v_required then
      raise exception 'enterprise_payment_environment_mismatch' using errcode = 'P0001';
    end if;
  end if;
  return new;
end
$fn$;
drop trigger if exists enterprise_payments_guard on public.enterprise_order_payments;
create trigger enterprise_payments_guard before update or delete on public.enterprise_order_payments
  for each row execute function public.enterprise_payments_guard();

create or replace function public.enterprise_licenses_guard()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
declare
  v_quantity integer;
begin
  if tg_op = 'DELETE' then
    raise exception 'enterprise_license_delete_refused' using errcode = 'P0001';
  end if;
  if tg_op = 'INSERT' then
    select l.quantity into v_quantity from public.enterprise_order_lines l where l.id = new.line_id;
    if v_quantity is null or new.seat_no > v_quantity then
      raise exception 'enterprise_license_seat_out_of_range' using errcode = 'P0001';
    end if;
    if new.status = 'unassigned' and new.transferred_from_id is null then
      return new;
    end if;
    -- Only a transfer creates an assigned row directly, on the seat it inherits.
    if new.status = 'assigned' and new.transferred_from_id is not null and exists (
         select 1 from public.enterprise_licenses f
          where f.id = new.transferred_from_id and f.status = 'transferred'
            and f.line_id = new.line_id and f.seat_no = new.seat_no) then
      return new;
    end if;
    raise exception 'enterprise_license_illegal_insert' using errcode = 'P0001';
  end if;

  if new.id is distinct from old.id or new.order_id is distinct from old.order_id
     or new.organization_id is distinct from old.organization_id or new.line_id is distinct from old.line_id
     or new.course_id is distinct from old.course_id or new.seat_no is distinct from old.seat_no
     or new.transferred_from_id is distinct from old.transferred_from_id
     or new.created_at is distinct from old.created_at then
    raise exception 'enterprise_license_identity_immutable' using errcode = 'P0001';
  end if;
  if new.status is distinct from old.status then
    if not (
         (old.status = 'unassigned' and new.status in ('assigned', 'expired'))
      or (old.status = 'assigned'   and new.status = 'transferred')
    ) then
      raise exception 'enterprise_license_illegal_transition' using errcode = 'P0001',
        detail = jsonb_build_object('from', old.status, 'to', new.status)::text;
    end if;
  end if;
  -- The holder and the access window are written once, at assignment.
  if old.status <> 'unassigned' and (
       new.holder_user_id is distinct from old.holder_user_id or new.holder_email is distinct from old.holder_email
    or new.assigned_at is distinct from old.assigned_at or new.access_starts_at is distinct from old.access_starts_at
    or new.access_expires_at is distinct from old.access_expires_at) then
    raise exception 'enterprise_license_holder_immutable' using errcode = 'P0001';
  end if;
  new.updated_at := now();
  return new;
end
$fn$;
drop trigger if exists enterprise_licenses_guard on public.enterprise_licenses;
create trigger enterprise_licenses_guard before insert or update or delete on public.enterprise_licenses
  for each row execute function public.enterprise_licenses_guard();


-- ══ 8. INTERNAL HELPERS (no application role may call them) ════════════════
create or replace function public.enterprise_require_admin(p_actor_id uuid)
returns void
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $fn$
begin
  if p_actor_id is null or not exists (
       select 1 from public.profiles
        where id = p_actor_id and platform_role = 'super_admin' and account_status = 'active') then
    raise exception 'enterprise_actor_not_admin' using errcode = '42501';
  end if;
end
$fn$;

-- The account must exist, be active, and carry exactly this e-mail.
create or replace function public.enterprise_require_holder(p_user_id uuid, p_email text)
returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_email  text := lower(btrim(coalesce(p_email, '')));
  v_status text;
begin
  if v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then
    raise exception 'enterprise_email_invalid' using errcode = '22023';
  end if;
  if p_user_id is null or not exists (
       select 1 from auth.users u where u.id = p_user_id and lower(u.email) = v_email) then
    raise exception 'enterprise_holder_mismatch' using errcode = '22023';
  end if;
  select account_status into v_status from public.profiles where id = p_user_id;
  if coalesce(v_status, 'active') <> 'active' then
    raise exception 'enterprise_account_inactive' using errcode = 'P0001';
  end if;
  return v_email;
end
$fn$;

-- Has this holder opened this course since p_since?
--   true  → opened;  false → nothing opened;  null → opening is not tracked here.
-- lesson_opens is the shared contract (070). lesson_progress is read as well,
-- because a recorded lesson implies an opening: it can only make the answer
-- "opened", never "not opened". Dynamic SQL so this compiles without 070.
create or replace function public.enterprise_holder_opened(p_user_id uuid, p_course_id uuid, p_since timestamptz)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_opened boolean := false;
begin
  if to_regclass('public.lesson_opens') is null then
    return null;
  end if;
  execute 'select exists (select 1 from public.lesson_opens
                           where user_id = $1 and course_id = $2 and last_opened_at >= $3)'
     into v_opened using p_user_id, p_course_id, p_since;
  if not v_opened and to_regclass('public.lesson_progress') is not null
     and to_regclass('public.lessons') is not null and to_regclass('public.modules') is not null then
    execute 'select exists (select 1 from public.lesson_progress lp
                              join public.lessons l on l.id = lp.lesson_id
                              join public.modules m on m.id = l.module_id
                             where lp.user_id = $1 and m.course_id = $2 and lp.created_at >= $3)'
       into v_opened using p_user_id, p_course_id, p_since;
  end if;
  return v_opened;
end
$fn$;

-- Membership is structural (XPA-7): a viewer, never a role above it.
create or replace function public.enterprise_ensure_membership(p_org_id uuid, p_user_id uuid, p_actor_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
begin
  if exists (select 1 from public.profiles where id = p_user_id)
     and not exists (select 1 from public.organization_memberships where org_id = p_org_id and user_id = p_user_id) then
    insert into public.organization_memberships (org_id, user_id, role, status, invited_by)
    values (p_org_id, p_user_id, 'viewer', 'ACTIVE',
            case when exists (select 1 from public.profiles where id = p_actor_id) then p_actor_id end);
  end if;
end
$fn$;

-- A live entitlement whose date has passed still holds the one-live slot until
-- its status is materialised. Same effect as 037's expire_due_entitlements(),
-- for one learner and one course.
create or replace function public.enterprise_live_entitlement(p_user_id uuid, p_course_id uuid)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
begin
  update public.entitlements set status = 'EXPIRED'
   where user_id = p_user_id and course_id = p_course_id and status = 'ACTIVE'
     and expires_at is not null and expires_at <= now();
  return exists (select 1 from public.entitlements
                  where user_id = p_user_id and course_id = p_course_id
                    and status in ('PENDING', 'ACTIVE', 'SUSPENDED'));
end
$fn$;


-- ══ 9. ORDER CREATION ══════════════════════════════════════════════════════
create or replace function public.admin_create_enterprise_order(
  p_organization_id    uuid,
  p_lines              jsonb,
  p_licenses_expire_at timestamptz,
  p_notes              text,
  p_actor_id           uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_line     jsonb;
  v_course   uuid;
  v_qty      numeric;
  v_price    numeric;
  v_total    numeric := 0;
  v_seats    integer := 0;
  v_seen     uuid[] := '{}';
  v_order    uuid := gen_random_uuid();
  v_ref      text;
  v_line_id  uuid;
begin
  perform public.enterprise_require_admin(p_actor_id);
  if p_organization_id is null or not exists (select 1 from public.organizations where id = p_organization_id) then
    raise exception 'enterprise_organization_not_found' using errcode = 'P0002';
  end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array'
     or jsonb_array_length(p_lines) < 1 or jsonb_array_length(p_lines) > 50 then
    raise exception 'enterprise_lines_invalid' using errcode = '22023';
  end if;
  if p_licenses_expire_at is null or p_licenses_expire_at <= now()
     or p_licenses_expire_at > now() + interval '24 months' then
    raise exception 'enterprise_period_invalid' using errcode = '22023';
  end if;
  if p_notes is not null and length(p_notes) > 1000 then
    raise exception 'enterprise_lines_invalid' using errcode = '22023';
  end if;

  for v_line in select * from jsonb_array_elements(p_lines) loop
    begin
      v_course := (v_line ->> 'courseId')::uuid;
      v_qty    := (v_line ->> 'quantity')::numeric;
      v_price  := (v_line ->> 'unitPrice')::numeric;
    exception when others then
      raise exception 'enterprise_lines_invalid' using errcode = '22023';
    end;
    if v_course is null or v_qty is null or v_price is null
       or v_qty <> trunc(v_qty) or v_qty < 1 or v_qty > 5000
       or v_price <> trunc(v_price) or v_price < 1 or v_price > 100000000 then
      raise exception 'enterprise_lines_invalid' using errcode = '22023';
    end if;
    if v_course = any (v_seen) then
      raise exception 'enterprise_lines_duplicate_course' using errcode = '22023';
    end if;
    if not exists (select 1 from public.courses where id = v_course and code is not null) then
      raise exception 'enterprise_course_not_found' using errcode = 'P0002';
    end if;
    v_seen  := v_seen || v_course;
    v_total := v_total + v_qty * v_price;
    v_seats := v_seats + v_qty::integer;
  end loop;
  if v_seats > 10000 or v_total > 999999999999 then
    raise exception 'enterprise_lines_invalid' using errcode = '22023';
  end if;

  v_ref := 'ENT-' || to_char(now() at time zone 'UTC', 'YYMMDD') || '-'
        || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));

  insert into public.enterprise_orders (id, reference, organization_id, status, currency, total_amount,
                                        licenses_expire_at, notes, created_by)
  values (v_order, v_ref, p_organization_id, 'unpaid', 'XOF', v_total,
          p_licenses_expire_at, nullif(btrim(coalesce(p_notes, '')), ''), p_actor_id);

  for v_line in select * from jsonb_array_elements(p_lines) loop
    insert into public.enterprise_order_lines (order_id, organization_id, course_id, quantity, unit_price)
    values (v_order, p_organization_id, (v_line ->> 'courseId')::uuid,
            (v_line ->> 'quantity')::numeric::integer, (v_line ->> 'unitPrice')::numeric)
    returning id into v_line_id;
    insert into public.enterprise_licenses (order_id, organization_id, line_id, course_id, seat_no, status)
    select v_order, p_organization_id, v_line_id, (v_line ->> 'courseId')::uuid, s, 'unassigned'
      from generate_series(1, (v_line ->> 'quantity')::numeric::integer) s;
  end loop;

  insert into public.enterprise_license_events (organization_id, order_id, kind, actor_id, actor_source, detail)
  values (p_organization_id, v_order, 'order_created', p_actor_id, 'admin',
          jsonb_build_object('reference', v_ref, 'totalAmount', v_total, 'licenses', v_seats,
                             'licensesExpireAt', p_licenses_expire_at));

  return jsonb_build_object('id', v_order, 'reference', v_ref, 'totalAmount', v_total, 'licenses', v_seats);
end
$fn$;


-- ══ 10. PAYMENT ATTEMPTS ═══════════════════════════════════════════════════
-- The amount is the ORDER's, recomputed from its lines here. Nothing the
-- application passes can change it.
create or replace function public.enterprise_payment_open(
  p_order_id      uuid,
  p_provider_mode text,
  p_actor_id      uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_order  public.enterprise_orders%rowtype;
  v_sum    numeric;
  v_ref    text;
  v_id     uuid;
  v_other  text;
begin
  perform public.enterprise_require_admin(p_actor_id);
  if p_provider_mode is null or p_provider_mode not in ('test', 'live') then
    raise exception 'enterprise_provider_mode_invalid' using errcode = '22023';
  end if;
  select * into v_order from public.enterprise_orders where id = p_order_id for update;
  if not found then
    raise exception 'enterprise_order_not_found' using errcode = 'P0002';
  end if;
  if v_order.status <> 'unpaid' then
    raise exception 'enterprise_order_not_payable' using errcode = 'P0001';
  end if;
  select coalesce(sum(line_total), 0) into v_sum from public.enterprise_order_lines where order_id = p_order_id;
  if v_sum <> v_order.total_amount then
    raise exception 'enterprise_amount_inconsistent' using errcode = 'P0001';
  end if;
  select reference into v_other from public.enterprise_order_payments
   where order_id = p_order_id and status in ('pending', 'processing');
  if v_other is not null then
    raise exception 'enterprise_payment_in_flight' using errcode = 'P0001',
      detail = jsonb_build_object('reference', v_other)::text;
  end if;

  v_ref := 'XPENT-' || to_char(now() at time zone 'UTC', 'YYMMDDHH24MI') || '-'
        || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10));
  insert into public.enterprise_order_payments (order_id, organization_id, reference, amount, currency,
                                                provider, provider_mode, status, created_by)
  values (p_order_id, v_order.organization_id, v_ref, v_order.total_amount, 'XOF',
          'paytech', p_provider_mode, 'pending', p_actor_id)
  returning id into v_id;

  insert into public.enterprise_license_events (organization_id, order_id, payment_id, kind, actor_id, actor_source, detail)
  values (v_order.organization_id, p_order_id, v_id, 'payment_opened', p_actor_id, 'admin',
          jsonb_build_object('reference', v_ref, 'amount', v_order.total_amount, 'providerMode', p_provider_mode));

  return jsonb_build_object('paymentId', v_id, 'reference', v_ref, 'amount', v_order.total_amount,
                            'currency', 'XOF', 'orderReference', v_order.reference);
end
$fn$;

create or replace function public.enterprise_payment_attach_token(
  p_payment_id   uuid,
  p_token        text,
  p_checkout_url text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_row public.enterprise_order_payments%rowtype;
begin
  if p_token is null or p_token !~ '^[A-Za-z0-9_-]{8,128}$'
     or p_checkout_url is null or p_checkout_url !~ '^https:' or length(p_checkout_url) > 500 then  -- the PayTech client accepts only its exact host
    raise exception 'enterprise_token_invalid' using errcode = '22023';
  end if;
  update public.enterprise_order_payments
     set provider_token = p_token, checkout_url = p_checkout_url, status = 'processing'
   where id = p_payment_id and status = 'pending' and provider_token is null
  returning * into v_row;
  if not found then
    return false;
  end if;
  insert into public.enterprise_license_events (organization_id, order_id, payment_id, kind, actor_source, detail)
  values (v_row.organization_id, v_row.order_id, v_row.id, 'payment_token_attached', 'system',
          jsonb_build_object('reference', v_row.reference));
  return true;
end
$fn$;

-- Closes an attempt. The caller closes an OPENED attempt only when PayTech
-- reliably said failed or cancelled; never on a guess.
create or replace function public.enterprise_payment_close(
  p_payment_id uuid,
  p_status     text,
  p_reason     text,
  p_actor_id   uuid
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_row public.enterprise_order_payments%rowtype;
begin
  if p_status is null or p_status not in ('failed', 'cancelled', 'expired') then
    raise exception 'enterprise_close_status_invalid' using errcode = '22023';
  end if;
  update public.enterprise_order_payments
     set status = p_status, closed_at = now(), refusal_reason = left(coalesce(p_reason, p_status), 200)
   where id = p_payment_id and status in ('pending', 'processing')
  returning * into v_row;
  if not found then
    return false;
  end if;
  insert into public.enterprise_license_events (organization_id, order_id, payment_id, kind, actor_id, actor_source, detail)
  values (v_row.organization_id, v_row.order_id, v_row.id, 'payment_closed', p_actor_id,
          case when p_actor_id is null then 'system' else 'admin' end,
          jsonb_build_object('reference', v_row.reference, 'status', p_status, 'reason', left(coalesce(p_reason, ''), 200)));
  return true;
end
$fn$;

-- Forensics only: grants nothing.
create or replace function public.enterprise_payment_note(p_payment_id uuid, p_reason text, p_ipn boolean)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
begin
  update public.enterprise_order_payments
     set refusal_reason = coalesce(left(p_reason, 200), refusal_reason),
         last_ipn_at    = case when coalesce(p_ipn, false) then now() else last_ipn_at end
   where id = p_payment_id;
end
$fn$;

-- THE completion authority for enterprise orders. Called only after PayTech
-- confirmed, server to server, that this exact amount was paid.
create or replace function public.enterprise_payment_complete(
  p_reference      text,
  p_provider_token text,
  p_provider_mode  text,
  p_amount         numeric,
  p_currency       text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_pay   public.enterprise_order_payments%rowtype;
  v_order public.enterprise_orders%rowtype;
  v_sum   numeric;
begin
  select * into v_pay from public.enterprise_order_payments where reference = p_reference for update;
  if not found then
    raise exception 'enterprise_payment_not_found' using errcode = 'P0002';
  end if;
  if v_pay.provider_token is null or v_pay.provider_token is distinct from p_provider_token then
    raise exception 'enterprise_token_mismatch' using errcode = 'P0001';
  end if;
  if v_pay.status = 'completed' then
    return jsonb_build_object('result', 'already_completed', 'orderId', v_pay.order_id, 'paymentId', v_pay.id);
  end if;
  if v_pay.provider_mode is distinct from p_provider_mode then
    raise exception 'enterprise_provider_mode_mismatch' using errcode = 'P0001';
  end if;
  if v_pay.status not in ('pending', 'processing') then
    raise exception 'enterprise_payment_closed' using errcode = 'P0001';
  end if;
  if p_currency is distinct from 'XOF' or v_pay.currency <> 'XOF' then
    raise exception 'enterprise_currency_mismatch' using errcode = 'P0001';
  end if;

  select * into v_order from public.enterprise_orders where id = v_pay.order_id for update;
  select coalesce(sum(line_total), 0) into v_sum from public.enterprise_order_lines where order_id = v_order.id;
  -- 100 % of the exact amount, or nothing: a partial or different amount never pays the order.
  if p_amount is null or p_amount <> v_pay.amount or v_pay.amount <> v_order.total_amount
     or v_sum <> v_order.total_amount then
    raise exception 'enterprise_amount_mismatch' using errcode = 'P0001';
  end if;
  if v_order.status = 'paid' then
    raise exception 'enterprise_order_already_paid' using errcode = 'P0001';
  end if;
  if v_order.status <> 'unpaid' then
    raise exception 'enterprise_order_not_payable' using errcode = 'P0001';
  end if;

  update public.enterprise_order_payments set status = 'completed', completed_at = now(), refusal_reason = null
   where id = v_pay.id;
  update public.enterprise_orders set status = 'paid', paid_at = now(), paid_payment_id = v_pay.id
   where id = v_order.id;
  insert into public.enterprise_license_events (organization_id, order_id, payment_id, kind, actor_source, detail)
  values (v_order.organization_id, v_order.id, v_pay.id, 'order_paid', 'system',
          jsonb_build_object('reference', v_pay.reference, 'amount', v_pay.amount, 'providerMode', v_pay.provider_mode));

  return jsonb_build_object('result', 'completed', 'orderId', v_order.id, 'paymentId', v_pay.id);
end
$fn$;


-- ══ 11. ASSIGNMENT (the commit of one import row and one course) ═══════════
-- Idempotent per (order, email, course). Locks the order row, so concurrent
-- imports on one order serialise and cannot oversell.
create or replace function public.enterprise_assign_license(
  p_order_id   uuid,
  p_course_id  uuid,
  p_user_id    uuid,
  p_email      text,
  p_start_date date,
  p_end_date   date,
  p_actor_id   uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_order    public.enterprise_orders%rowtype;
  v_email    text;
  v_line     uuid;
  v_existing public.enterprise_licenses%rowtype;
  v_license  uuid;
  v_ent      uuid;
  v_today    date := (now() at time zone 'UTC')::date;
  v_start    date;
  v_starts   timestamptz;
  v_expires  timestamptz;
begin
  perform public.enterprise_require_admin(p_actor_id);
  v_email := public.enterprise_require_holder(p_user_id, p_email);

  select * into v_order from public.enterprise_orders where id = p_order_id for update;
  if not found then
    raise exception 'enterprise_order_not_found' using errcode = 'P0002';
  end if;
  if v_order.status = 'unpaid' then
    raise exception 'enterprise_order_unpaid' using errcode = 'P0001';
  end if;
  if v_order.status <> 'paid' then
    raise exception 'enterprise_order_not_payable' using errcode = 'P0001';
  end if;
  if now() >= v_order.licenses_expire_at then
    raise exception 'enterprise_period_ended' using errcode = 'P0001';
  end if;
  select id into v_line from public.enterprise_order_lines where order_id = p_order_id and course_id = p_course_id;
  if v_line is null then
    raise exception 'enterprise_course_not_ordered' using errcode = 'P0001';
  end if;

  select * into v_existing from public.enterprise_licenses
   where order_id = p_order_id and course_id = p_course_id and holder_email = v_email and status = 'assigned';
  if found then
    return jsonb_build_object('result', 'already_assigned', 'licenseId', v_existing.id,
                              'entitlementId', v_existing.entitlement_id,
                              'startsAt', v_existing.access_starts_at, 'expiresAt', v_existing.access_expires_at);
  end if;

  v_start := coalesce(p_start_date, v_today);
  if v_start < v_today then
    raise exception 'enterprise_start_in_past' using errcode = '22023';
  end if;
  v_starts  := case when v_start = v_today then now() else (v_start::timestamp at time zone 'UTC') end;
  -- A seat starting after the period would be the extension the rules forbid.
  if v_starts >= v_order.licenses_expire_at then
    raise exception 'enterprise_start_after_period' using errcode = '22023';
  end if;
  v_expires := v_starts + interval '6 months';
  if p_end_date is not null then
    if p_end_date < v_start then
      raise exception 'enterprise_end_before_start' using errcode = '22023';
    end if;
    if p_end_date > (v_start + interval '6 months')::date then
      raise exception 'enterprise_end_beyond_six_months' using errcode = '22023';
    end if;
    -- « Échéance » is the last day of access, and can only shorten the six months.
    v_expires := least(((p_end_date + 1)::timestamp at time zone 'UTC'), v_expires);
  end if;

  if public.enterprise_live_entitlement(p_user_id, p_course_id) then
    raise exception 'enterprise_already_has_access' using errcode = 'P0001';
  end if;

  select id into v_license from public.enterprise_licenses
   where line_id = v_line and status = 'unassigned'
   order by seat_no
   limit 1
   for update;
  if v_license is null then
    raise exception 'enterprise_no_license_left' using errcode = 'P0001';
  end if;

  insert into public.entitlements (user_id, course_id, source, status, starts_at, expires_at,
                                   granted_by, granted_reason, external_ref, organization_id)
  values (p_user_id, p_course_id, 'CORPORATE_LICENSE', 'ACTIVE', v_starts, v_expires,
          p_actor_id, 'Licence entreprise ' || v_order.reference, 'enterprise_license:' || v_license,
          v_order.organization_id)
  returning id into v_ent;

  update public.enterprise_licenses
     set status = 'assigned', holder_user_id = p_user_id, holder_email = v_email, entitlement_id = v_ent,
         assigned_at = now(), access_starts_at = v_starts, access_expires_at = v_expires, assigned_by = p_actor_id
   where id = v_license;

  perform public.enterprise_ensure_membership(v_order.organization_id, p_user_id, p_actor_id);

  insert into public.enterprise_license_events (organization_id, order_id, license_id, kind, actor_id, actor_source, detail)
  values (v_order.organization_id, p_order_id, v_license, 'license_assigned', p_actor_id, 'admin',
          jsonb_build_object('courseId', p_course_id, 'userId', p_user_id, 'entitlementId', v_ent,
                             'startsAt', v_starts, 'expiresAt', v_expires));

  return jsonb_build_object('result', 'assigned', 'licenseId', v_license, 'entitlementId', v_ent,
                            'startsAt', v_starts, 'expiresAt', v_expires);
end
$fn$;


-- ══ 12. TRANSFER ═══════════════════════════════════════════════════════════
create or replace function public.enterprise_transfer_license(
  p_license_id  uuid,
  p_new_user_id uuid,
  p_new_email   text,
  p_actor_id    uuid,
  p_reason      text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_order_id uuid;
  v_order    public.enterprise_orders%rowtype;
  v_lic      public.enterprise_licenses%rowtype;
  v_email    text;
  v_opened   boolean;
  v_new      uuid := gen_random_uuid();
  v_ent      uuid;
  v_starts   timestamptz := now();
  v_expires  timestamptz := now() + interval '6 months';
begin
  perform public.enterprise_require_admin(p_actor_id);
  if p_reason is null or length(btrim(p_reason)) < 3 or length(p_reason) > 300 then
    raise exception 'enterprise_reason_required' using errcode = '22023';
  end if;
  v_email := public.enterprise_require_holder(p_new_user_id, p_new_email);

  select order_id into v_order_id from public.enterprise_licenses where id = p_license_id;
  if v_order_id is null then
    raise exception 'enterprise_license_not_found' using errcode = 'P0002';
  end if;
  -- Order first, then the seat: the same lock order as assignment.
  select * into v_order from public.enterprise_orders where id = v_order_id for update;
  select * into v_lic from public.enterprise_licenses where id = p_license_id for update;

  if v_lic.status <> 'assigned' then
    raise exception 'enterprise_license_not_assigned' using errcode = 'P0001';
  end if;
  if v_order.status <> 'paid' then
    raise exception 'enterprise_order_unpaid' using errcode = 'P0001';
  end if;
  if now() >= v_order.licenses_expire_at then
    raise exception 'enterprise_period_ended' using errcode = 'P0001';
  end if;
  if v_lic.holder_user_id = p_new_user_id or v_lic.holder_email = v_email then
    raise exception 'enterprise_same_holder' using errcode = '22023';
  end if;

  v_opened := public.enterprise_holder_opened(v_lic.holder_user_id, v_lic.course_id, v_lic.assigned_at);
  if v_opened is null then
    raise exception 'enterprise_open_tracking_unavailable' using errcode = 'P0001';
  end if;
  if v_opened then
    raise exception 'enterprise_license_opened' using errcode = 'P0001';
  end if;

  if exists (select 1 from public.enterprise_licenses
              where order_id = v_lic.order_id and course_id = v_lic.course_id
                and holder_email = v_email and status = 'assigned') then
    raise exception 'enterprise_already_assigned' using errcode = 'P0001';
  end if;
  if public.enterprise_live_entitlement(p_new_user_id, v_lic.course_id) then
    raise exception 'enterprise_already_has_access' using errcode = 'P0001';
  end if;

  update public.entitlements
     set status = 'REVOKED', revoked_at = now(), revoked_reason = 'Licence entreprise transférée'
   where id = v_lic.entitlement_id and status <> 'REVOKED';

  update public.enterprise_licenses set status = 'transferred', transferred_at = now() where id = v_lic.id;

  insert into public.entitlements (user_id, course_id, source, status, starts_at, expires_at,
                                   granted_by, granted_reason, external_ref, organization_id)
  values (p_new_user_id, v_lic.course_id, 'CORPORATE_LICENSE', 'ACTIVE', v_starts, v_expires,
          p_actor_id, 'Licence entreprise ' || v_order.reference || ' (transfert)', 'enterprise_license:' || v_new,
          v_order.organization_id)
  returning id into v_ent;

  insert into public.enterprise_licenses (id, order_id, organization_id, line_id, course_id, seat_no, status,
                                          holder_user_id, holder_email, entitlement_id, assigned_at,
                                          access_starts_at, access_expires_at, assigned_by, transferred_from_id)
  values (v_new, v_lic.order_id, v_lic.organization_id, v_lic.line_id, v_lic.course_id, v_lic.seat_no, 'assigned',
          p_new_user_id, v_email, v_ent, now(), v_starts, v_expires, p_actor_id, v_lic.id);

  perform public.enterprise_ensure_membership(v_order.organization_id, p_new_user_id, p_actor_id);

  insert into public.enterprise_license_events (organization_id, order_id, license_id, kind, actor_id, actor_source, detail)
  values (v_order.organization_id, v_order.id, v_lic.id, 'license_transferred_out', p_actor_id, 'admin',
          jsonb_build_object('toLicenseId', v_new, 'fromUserId', v_lic.holder_user_id, 'reason', btrim(p_reason))),
         (v_order.organization_id, v_order.id, v_new, 'license_transferred_in', p_actor_id, 'admin',
          jsonb_build_object('fromLicenseId', v_lic.id, 'userId', p_new_user_id, 'entitlementId', v_ent,
                             'expiresAt', v_expires));

  return jsonb_build_object('result', 'transferred', 'licenseId', v_new, 'entitlementId', v_ent,
                            'fromLicenseId', v_lic.id, 'expiresAt', v_expires);
end
$fn$;

-- For the admin table: may this seat still be transferred?
--   'not_opened' | 'opened' | 'unavailable' | 'not_assigned'
create or replace function public.enterprise_license_open_state(p_license_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_lic    public.enterprise_licenses%rowtype;
  v_opened boolean;
begin
  select * into v_lic from public.enterprise_licenses where id = p_license_id;
  if not found or v_lic.status <> 'assigned' then
    return 'not_assigned';
  end if;
  v_opened := public.enterprise_holder_opened(v_lic.holder_user_id, v_lic.course_id, v_lic.assigned_at);
  return case when v_opened is null then 'unavailable' when v_opened then 'opened' else 'not_opened' end;
end
$fn$;


-- ══ 13. EXPIRY MATERIALISATION — display only ══════════════════════════════
-- Assignment already stops at licenses_expire_at; this changes nothing about
-- who can be assigned. It lets an operator see « expirée » rather than a free
-- seat with a past date.
create or replace function public.enterprise_expire_unassigned_licenses(p_order_id uuid)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_n integer;
begin
  with expired as (
    update public.enterprise_licenses l
       set status = 'expired', expired_at = now()
      from public.enterprise_orders o
     where o.id = l.order_id and l.status = 'unassigned' and o.licenses_expire_at <= now()
       and (p_order_id is null or l.order_id = p_order_id)
    returning l.id, l.order_id, l.organization_id, l.course_id, l.seat_no
  ), logged as (
    insert into public.enterprise_license_events (organization_id, order_id, license_id, kind, actor_source, detail)
    select organization_id, order_id, id, 'license_expired', 'system',
           jsonb_build_object('courseId', course_id, 'seat', seat_no)
      from expired
    returning 1
  )
  select count(*) into v_n from logged;
  return v_n;
end
$fn$;


-- ══ 14. PRIVILEGES ═════════════════════════════════════════════════════════
-- Nothing here is readable or callable from a browser. service_role reads,
-- and writes only through the functions above, except the import preview,
-- which grants nothing by itself.
alter table public.enterprise_orders          enable row level security;
alter table public.enterprise_order_lines     enable row level security;
alter table public.enterprise_order_payments  enable row level security;
alter table public.enterprise_licenses        enable row level security;
alter table public.enterprise_import_batches  enable row level security;
alter table public.enterprise_import_rows     enable row level security;
alter table public.enterprise_license_events  enable row level security;

revoke all on table public.enterprise_orders, public.enterprise_order_lines, public.enterprise_order_payments,
                    public.enterprise_licenses, public.enterprise_import_batches, public.enterprise_import_rows,
                    public.enterprise_license_events
  from public, anon, authenticated, service_role;
grant select on table public.enterprise_orders, public.enterprise_order_lines, public.enterprise_order_payments,
                      public.enterprise_licenses, public.enterprise_license_events
  to service_role;
grant select, insert, update on table public.enterprise_import_batches, public.enterprise_import_rows to service_role;
revoke all on sequence public.enterprise_license_events_id_seq from public, anon, authenticated, service_role;

revoke all on function public.enterprise_events_append_only()  from public, anon, authenticated, service_role;
revoke all on function public.enterprise_orders_guard()        from public, anon, authenticated, service_role;
revoke all on function public.enterprise_lines_guard()         from public, anon, authenticated, service_role;
revoke all on function public.enterprise_payments_guard()      from public, anon, authenticated, service_role;
revoke all on function public.enterprise_licenses_guard()      from public, anon, authenticated, service_role;
revoke all on function public.enterprise_require_admin(uuid)   from public, anon, authenticated, service_role;
revoke all on function public.enterprise_require_holder(uuid, text) from public, anon, authenticated, service_role;
revoke all on function public.enterprise_holder_opened(uuid, uuid, timestamptz) from public, anon, authenticated, service_role;
revoke all on function public.enterprise_ensure_membership(uuid, uuid, uuid) from public, anon, authenticated, service_role;
revoke all on function public.enterprise_live_entitlement(uuid, uuid) from public, anon, authenticated, service_role;

revoke all on function public.admin_create_enterprise_order(uuid, jsonb, timestamptz, text, uuid) from public, anon, authenticated;
revoke all on function public.enterprise_payment_open(uuid, text, uuid)               from public, anon, authenticated;
revoke all on function public.enterprise_payment_attach_token(uuid, text, text)       from public, anon, authenticated;
revoke all on function public.enterprise_payment_close(uuid, text, text, uuid)        from public, anon, authenticated;
revoke all on function public.enterprise_payment_note(uuid, text, boolean)            from public, anon, authenticated;
revoke all on function public.enterprise_payment_complete(text, text, text, numeric, text) from public, anon, authenticated;
revoke all on function public.enterprise_assign_license(uuid, uuid, uuid, text, date, date, uuid) from public, anon, authenticated;
revoke all on function public.enterprise_transfer_license(uuid, uuid, text, uuid, text) from public, anon, authenticated;
revoke all on function public.enterprise_license_open_state(uuid)                     from public, anon, authenticated;
revoke all on function public.enterprise_expire_unassigned_licenses(uuid)             from public, anon, authenticated;

grant execute on function public.admin_create_enterprise_order(uuid, jsonb, timestamptz, text, uuid) to service_role;
grant execute on function public.enterprise_payment_open(uuid, text, uuid)               to service_role;
grant execute on function public.enterprise_payment_attach_token(uuid, text, text)       to service_role;
grant execute on function public.enterprise_payment_close(uuid, text, text, uuid)        to service_role;
grant execute on function public.enterprise_payment_note(uuid, text, boolean)            to service_role;
grant execute on function public.enterprise_payment_complete(text, text, text, numeric, text) to service_role;
grant execute on function public.enterprise_assign_license(uuid, uuid, uuid, text, date, date, uuid) to service_role;
grant execute on function public.enterprise_transfer_license(uuid, uuid, text, uuid, text) to service_role;
grant execute on function public.enterprise_license_open_state(uuid)                     to service_role;
grant execute on function public.enterprise_expire_unassigned_licenses(uuid)             to service_role;


-- ══ 15. POSTFLIGHT ═════════════════════════════════════════════════════════
do $post$
declare
  v_t text;
begin
  foreach v_t in array array['enterprise_orders', 'enterprise_order_lines', 'enterprise_order_payments',
                             'enterprise_licenses', 'enterprise_import_batches', 'enterprise_import_rows',
                             'enterprise_license_events'] loop
    if not (select relrowsecurity from pg_class where oid = ('public.' || v_t)::regclass) then
      raise exception '071 postflight: RLS is off on %', v_t;
    end if;
    if has_table_privilege('anon', 'public.' || v_t, 'select, insert, update, delete')
       or has_table_privilege('authenticated', 'public.' || v_t, 'select, insert, update, delete') then
      raise exception '071 postflight: a browser role holds a privilege on %', v_t;
    end if;
  end loop;
  if has_table_privilege('service_role', 'public.enterprise_licenses', 'insert, update, delete')
     or has_table_privilege('service_role', 'public.enterprise_orders', 'insert, update, delete')
     or has_table_privilege('service_role', 'public.enterprise_order_payments', 'insert, update, delete')
     or has_table_privilege('service_role', 'public.enterprise_license_events', 'insert, update, delete') then
    raise exception '071 postflight: service_role may write a table that only the functions may write';
  end if;
  if has_function_privilege('authenticated', 'public.enterprise_payment_complete(text, text, text, numeric, text)', 'execute')
     or has_function_privilege('anon', 'public.enterprise_assign_license(uuid, uuid, uuid, text, date, date, uuid)', 'execute') then
    raise exception '071 postflight: a browser role can execute an enterprise authority';
  end if;
end
$post$;

commit;

-- ── ROLLBACK (owner only, before any order exists) ─────────────────────────
--   begin;
--   drop function if exists public.enterprise_expire_unassigned_licenses(uuid), public.enterprise_license_open_state(uuid),
--     public.enterprise_transfer_license(uuid, uuid, text, uuid, text),
--     public.enterprise_assign_license(uuid, uuid, uuid, text, date, date, uuid),
--     public.enterprise_payment_complete(text, text, text, numeric, text), public.enterprise_payment_note(uuid, text, boolean),
--     public.enterprise_payment_close(uuid, text, text, uuid), public.enterprise_payment_attach_token(uuid, text, text),
--     public.enterprise_payment_open(uuid, text, uuid), public.admin_create_enterprise_order(uuid, jsonb, timestamptz, text, uuid),
--     public.enterprise_live_entitlement(uuid, uuid), public.enterprise_ensure_membership(uuid, uuid, uuid),
--     public.enterprise_holder_opened(uuid, uuid, timestamptz), public.enterprise_require_holder(uuid, text),
--     public.enterprise_require_admin(uuid);
--   drop table if exists public.enterprise_license_events, public.enterprise_import_rows, public.enterprise_import_batches,
--     public.enterprise_licenses cascade;
--   alter table public.enterprise_orders drop constraint if exists enterprise_orders_paid_payment_fk;
--   drop table if exists public.enterprise_order_payments, public.enterprise_order_lines, public.enterprise_orders cascade;
--   drop function if exists public.enterprise_events_append_only(), public.enterprise_orders_guard(),
--     public.enterprise_lines_guard(), public.enterprise_payments_guard(), public.enterprise_licenses_guard();
--   commit;
-- Entitlements already granted from licences stay: they are CORPORATE_LICENSE
-- rows with external_ref 'enterprise_license:<id>' and expire on their own.
--
-- ── OPERATOR STEP ──────────────────────────────────────────────────────────
-- Apply as one script with the owner's authorization. Verify:
--   select count(*) from public.enterprise_orders;   -- 0 right after
