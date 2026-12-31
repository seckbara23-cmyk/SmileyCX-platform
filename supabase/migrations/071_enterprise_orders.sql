-- ============================================================================
-- Migration 071 — company orders: quotes, recorded payments, licences, imports.
--
-- Run as a SINGLE TRANSACTION. Additive: seven tables and their functions.
-- Writes no data row and changes no existing table, policy or function.
-- ⚠ NOT APPLIED AT AUTHORING TIME. Apply only with the owner's authorization.
--
-- ── WHY ─────────────────────────────────────────────────────────────────────
--
-- An administrator must be able to sell a company licences for some courses,
-- record the one payment that covers the whole quote, then import the company's
-- employees and open their access, without anyone editing the database by hand.
-- Before this, an organization was structure only: no order, no price, no
-- payment and no licence to give.
--
-- ── WHAT IT CREATES ─────────────────────────────────────────────────────────
--
--   enterprise_orders          the quote, then the order: unpaid → paid, or
--                              cancelled. Contact, billing details, price.
--   enterprise_order_lines     course × quantity × catalogue price. Immutable.
--   enterprise_order_payments  the payment an administrator RECORDED after
--                              seeing the money. Apart from public.payments:
--                              the learner payment path is not involved.
--   enterprise_licenses        one row per seat:
--                              unassigned | assigned | transferred | expired.
--   enterprise_import_batches  an employee list and its checked preview, kept
--   enterprise_import_rows     here so that what is confirmed is what was
--                              checked, never what a browser sent again.
--   enterprise_license_events  append-only record of every step and its author.
--
-- ── THE SALES TERMS (art. 10), AND WHERE THEY ARE ENFORCED ─────────────────
--
--   * The quote is valid 30 days. A payment dated after that is refused; the
--     date of the payment decides, not the day it is typed in.
--   * 100 % before any access. Only enterprise_record_payment() marks an order
--     paid, at exactly its total, and enterprise_assign_license() refuses any
--     order that is not paid.
--   * Volume discount by DISTINCT PEOPLE: 0 / 5 / 10 / 15 % from 1 / 5 / 10 /
--     20 people, on the catalogue price read here. From 50 people the price is
--     agreed. Discounts never add up: an agreed total (a pack price, say)
--     replaces the discount, and is accepted only when it is lower.
--   * Licences are given during six calendar months from the order. After that
--     no assignment succeeds, with no job in the loop and no extension: the
--     date is immutable.
--   * Access lasts six months from its assignment, never more.
--   * A licence can change hands only if its holder never opened the course,
--     read from public.lesson_opens (070). Without that table, or for a licence
--     given before it existed, the transfer is REFUSED, never guessed. The new
--     holder keeps the original end date.
--
-- ── A MISTAKE IN A RECORDED PAYMENT ─────────────────────────────────────────
--
-- enterprise_reverse_payment() puts the order back to unpaid while no licence
-- was given. The recorded row stays, marked reversed, with who and why. It
-- moves no money.
--
-- ── ACCESS ──────────────────────────────────────────────────────────────────
--
-- Every table is closed to anon and authenticated: no grant, RLS on, no policy.
-- service_role reads, and writes only through the functions, except the import
-- preview, which gives nothing by itself. Composite foreign keys tie every
-- line, seat, payment and import to the company of its order. An employee
-- becomes a `viewer` member with a CORPORATE_LICENSE access, never a role, and an
-- enrollment row, without which the course is missing from their dashboard.
--
-- No tax column: the order carries a total and says nothing about VAT.
--
-- ── ROLLBACK (only while no order exists; it stops by itself otherwise) ─────
--   begin;
--   do $rb$ begin
--     if exists (select 1 from public.enterprise_orders) then
--       raise exception '071 rollback: company orders exist, their records must be kept';
--     end if;
--   end $rb$;
--   drop function if exists public.enterprise_expire_unassigned_licenses(uuid);
--   drop function if exists public.enterprise_license_open_states(uuid);
--   drop function if exists public.enterprise_transfer_license(uuid, uuid, text, uuid, text);
--   drop function if exists public.enterprise_assign_license(uuid, uuid, uuid, text, date, date, uuid);
--   drop function if exists public.enterprise_set_billing(uuid, jsonb, uuid);
--   drop function if exists public.enterprise_cancel_order(uuid, text, uuid);
--   drop function if exists public.enterprise_reverse_payment(uuid, text, text, uuid, text, text, text);
--   drop function if exists public.enterprise_record_payment(uuid, text, text, numeric, date, text, text, uuid, text, text, text);
--   drop function if exists public.admin_create_enterprise_order(uuid, jsonb, integer, jsonb, numeric, text, text, uuid);
--   drop function if exists public.enterprise_volume_discount(integer);
--   drop function if exists public.enterprise_live_entitlement(uuid, uuid);
--   drop function if exists public.enterprise_ensure_membership(uuid, uuid, uuid);
--   drop function if exists public.enterprise_holder_opened(uuid, uuid, boolean);
--   drop function if exists public.enterprise_require_holder(uuid, text);
--   drop function if exists public.enterprise_require_admin(uuid);
--   drop table if exists public.enterprise_license_events, public.enterprise_import_rows, public.enterprise_import_batches, public.enterprise_licenses;
--   alter table if exists public.enterprise_orders drop constraint if exists enterprise_orders_paid_payment_fk;
--   drop table if exists public.enterprise_order_payments, public.enterprise_order_lines, public.enterprise_orders;
--   drop function if exists public.enterprise_events_append_only();
--   drop function if exists public.enterprise_orders_guard();
--   drop function if exists public.enterprise_lines_guard();
--   drop function if exists public.enterprise_payments_guard();
--   drop function if exists public.enterprise_licenses_guard();
--   notify pgrst, 'reload schema';
--   commit;
-- The application reads a missing table or function as « not enabled yet »: the
-- pages say so and nothing else changes, whichever is deployed first.
-- ============================================================================

begin;

-- ══ 0. PREFLIGHT ═══════════════════════════════════════════════════════════
do $pre$
begin
  if to_regclass('public.organizations') is null or to_regclass('public.organization_memberships') is null
     or to_regclass('public.entitlements') is null or to_regclass('public.courses') is null
     or to_regclass('public.profiles') is null or to_regclass('public.enrollments') is null
     or to_regclass('auth.users') is null then
    raise exception '071 preflight: organizations, memberships, entitlements, enrollments, courses, profiles and auth.users must exist';
  end if;
  -- No migration creates public.enrollments: its unique index is looked for by
  -- its columns, as 062 does. Without one, the insert below could write twice.
  if not exists (
    select 1 from pg_index i
     where i.indrelid = 'public.enrollments'::regclass and i.indisunique and i.indnkeyatts = 2
       and (select array_agg(a.attname::text order by a.attname) from pg_attribute a
             where a.attrelid = i.indrelid and a.attnum = any (i.indkey::int2[])) = array['course_id', 'user_id']) then
    raise exception '071 preflight: public.enrollments has no unique index on (user_id, course_id)';
  end if;
  if not exists (select 1 from information_schema.columns
                  where table_schema = 'public' and table_name = 'entitlements' and column_name = 'organization_id') then
    raise exception '071 preflight: entitlements.organization_id is missing (040)';
  end if;
  if (select count(*) from information_schema.columns
       where table_schema = 'public' and table_name = 'courses'
         and column_name in ('code', 'price', 'is_free', 'is_published')) <> 4 then
    raise exception '071 preflight: public.courses is missing code, price, is_free or is_published';
  end if;
  if (select count(*) from information_schema.columns
       where table_schema = 'public' and table_name = 'profiles'
         and column_name in ('id', 'platform_role', 'account_status')) <> 3 then
    raise exception '071 preflight: public.profiles is missing platform_role or account_status';
  end if;
  if (select count(*) from information_schema.columns
       where table_schema = 'public' and table_name = 'audit_log'
         and column_name in ('event_type', 'actor_type', 'actor_id', 'actor_email', 'method',
                             'outcome', 'reason', 'ip', 'user_agent', 'metadata')) <> 10 then
    raise exception '071 preflight: public.audit_log is missing a column';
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
  people_count       integer     not null check (people_count between 1 and 1000),
  -- Whole francs. list = catalogue prices; total = what is due.
  list_amount        numeric(12,0) not null check (list_amount > 0),
  pricing            text        not null check (pricing in ('volume', 'agreed')),
  discount_percent   integer     not null check (discount_percent in (0, 5, 10, 15)),
  agreed_reason      text        check (agreed_reason is null or length(btrim(agreed_reason)) between 3 and 300),
  total_amount       numeric(12,0) not null check (total_amount > 0),
  quote_valid_until  date        not null,
  licenses_expire_at timestamptz not null,
  contact_name       text        not null check (length(btrim(contact_name)) between 2 and 120),
  contact_email      text        not null check (contact_email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' and length(contact_email) <= 254),
  contact_phone      text        check (contact_phone is null or length(contact_phone) <= 40),
  billing_name       text        not null check (length(btrim(billing_name)) between 2 and 160),
  billing_address    text        check (billing_address is null or length(billing_address) <= 300),
  billing_ninea      text        check (billing_ninea is null or length(billing_ninea) <= 40),
  invoice_number     text        check (invoice_number is null or length(btrim(invoice_number)) between 1 and 60),
  notes              text        check (notes is null or length(notes) <= 1000),
  created_by         uuid,       -- no FK on authors: the record outlives the administrator
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  paid_at            timestamptz,
  paid_payment_id    uuid,
  cancelled_at       timestamptz,
  cancel_reason      text        check (cancel_reason is null or length(cancel_reason) <= 300),
  constraint enterprise_orders_price_consistent check (
       (pricing = 'volume' and agreed_reason is null
        and total_amount = round(list_amount * (100 - discount_percent) / 100.0))
    or (pricing = 'agreed' and agreed_reason is not null and discount_percent = 0 and total_amount <= list_amount)),
  constraint enterprise_orders_paid_consistent check (
    (status = 'paid') = (paid_at is not null) and (status = 'paid') = (paid_payment_id is not null)),
  constraint enterprise_orders_cancel_consistent check ((status = 'cancelled') = (cancelled_at is not null)),
  constraint enterprise_orders_period_after_creation check (licenses_expire_at > created_at),
  constraint enterprise_orders_id_org_key unique (id, organization_id)
);
create index if not exists enterprise_orders_org_idx on public.enterprise_orders (organization_id, created_at desc);
create unique index if not exists enterprise_orders_invoice_number_key
  on public.enterprise_orders (upper(btrim(invoice_number))) where invoice_number is not null;

comment on table public.enterprise_orders is
  '071. A company quote, then its order. unpaid → paid only through enterprise_record_payment(). No tax column on purpose.';
comment on column public.enterprise_orders.licenses_expire_at is
  '071. Six calendar months from the order. Immutable: no licence is given from this instant on.';


-- ══ 2. LINES ═══════════════════════════════════════════════════════════════
create table if not exists public.enterprise_order_lines (
  id              uuid        primary key default gen_random_uuid(),
  order_id        uuid        not null,
  organization_id uuid        not null,
  course_id       uuid        not null references public.courses(id) on delete restrict,
  quantity        integer     not null check (quantity between 1 and 1000),
  unit_price      numeric(12,0) not null check (unit_price > 0),
  line_total      numeric(14,0) generated always as (quantity * unit_price) stored,
  created_at      timestamptz not null default now(),
  constraint enterprise_order_lines_order_fk foreign key (order_id, organization_id)
    references public.enterprise_orders (id, organization_id) on delete restrict,
  constraint enterprise_order_lines_one_per_course unique (order_id, course_id),
  constraint enterprise_order_lines_scope_key unique (id, order_id, organization_id, course_id)
);
create index if not exists enterprise_order_lines_course_idx on public.enterprise_order_lines (course_id);


-- ══ 3. RECORDED PAYMENTS (apart from public.payments) ══════════════════════
-- A row is a statement by an administrator: « I saw this money ». `bictorys` is
-- a payment link made by hand in the provider's dashboard; `manual` a transfer.
create table if not exists public.enterprise_order_payments (
  id                     uuid        primary key default gen_random_uuid(),
  order_id               uuid        not null,
  organization_id        uuid        not null,
  reference              text        not null unique check (reference ~ '^XPENT-[0-9]{10}-[0-9A-F]{10}$'),
  amount                 numeric(12,0) not null check (amount > 0),
  currency               text        not null default 'XOF' check (currency = 'XOF'),
  provider               text        not null check (provider in ('bictorys', 'manual')),
  method                 text        not null check (method in ('payment_link', 'bank_transfer')),
  external_reference     text        not null check (length(external_reference) between 4 and 80),
  -- The same reference typed with other spaces or capitals is the same payment.
  external_reference_key text        not null
    generated always as (upper(regexp_replace(external_reference, '\s+', '', 'g'))) stored,
  paid_on                date        not null,
  note                   text        check (note is null or length(note) <= 500),
  status                 text        not null default 'recorded' check (status in ('recorded', 'reversed')),
  recorded_by            uuid        not null,
  recorded_at            timestamptz not null default now(),
  reversed_by            uuid,
  reversed_at            timestamptz,
  reversal_reason        text        check (reversal_reason is null or length(btrim(reversal_reason)) between 5 and 300),
  constraint enterprise_order_payments_order_fk foreign key (order_id, organization_id)
    references public.enterprise_orders (id, organization_id) on delete restrict,
  constraint enterprise_order_payments_provider_method check ((provider = 'bictorys') = (method = 'payment_link')),
  constraint enterprise_order_payments_link_reference check (
    method <> 'payment_link' or external_reference_key ~ '^LIN-[A-Z0-9]{4,40}$'),
  constraint enterprise_order_payments_reversal_consistent check (
        (status = 'reversed') = (reversed_at is not null)
    and (status = 'reversed') = (reversed_by is not null)
    and (status = 'reversed') = (reversal_reason is not null))
);
-- One payment in force per order, and one order per payment.
create unique index if not exists enterprise_order_payments_one_per_order
  on public.enterprise_order_payments (order_id) where status = 'recorded';
create unique index if not exists enterprise_order_payments_reference_once
  on public.enterprise_order_payments (external_reference_key) where status = 'recorded';
create index if not exists enterprise_order_payments_order_idx on public.enterprise_order_payments (order_id, recorded_at desc);

comment on table public.enterprise_order_payments is
  '071. A payment an administrator recorded after seeing the money: exactly the order total. Never deleted; a mistake is marked reversed.';

do $fk$
begin
  if not exists (select 1 from pg_constraint where conname = 'enterprise_orders_paid_payment_fk') then
    alter table public.enterprise_orders
      add constraint enterprise_orders_paid_payment_fk foreign key (paid_payment_id)
      references public.enterprise_order_payments (id) on delete restrict;
  end if;
end
$fk$;


-- ══ 4. THE LICENCES ════════════════════════════════════════════════════════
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
  -- Was the opening of lessons being recorded when this holder got the seat?
  open_tracked        boolean     not null default false,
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
-- One licence per person and course on an order: a second import gives nothing twice.
create unique index if not exists enterprise_licenses_one_assigned_per_holder
  on public.enterprise_licenses (order_id, course_id, holder_email) where status = 'assigned';
create index if not exists enterprise_licenses_order_idx on public.enterprise_licenses (order_id, course_id, status);
create index if not exists enterprise_licenses_holder_idx on public.enterprise_licenses (holder_user_id) where holder_user_id is not null;
create index if not exists enterprise_licenses_entitlement_idx on public.enterprise_licenses (entitlement_id) where entitlement_id is not null;


-- ══ 5. IMPORTS ═════════════════════════════════════════════════════════════
create table if not exists public.enterprise_import_batches (
  id              uuid        primary key default gen_random_uuid(),
  order_id        uuid        not null,
  organization_id uuid        not null,
  file_name       text        check (file_name is null or length(file_name) <= 200),
  status          text        not null default 'previewed' check (status in ('previewed', 'committing', 'committed')),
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
                    'order_created', 'order_cancelled', 'order_paid', 'payment_reversed', 'billing_updated',
                    'license_assigned', 'license_transferred_out', 'license_transferred_in', 'license_expired')),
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
-- The functions below enforce the transitions; these triggers enforce them
-- again, so that a future code path or a hand-written UPDATE cannot get round
-- them.

create or replace function public.enterprise_orders_guard()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  if tg_op = 'DELETE' then
    raise exception 'enterprise_order_delete_refused' using errcode = 'P0001';
  end if;
  if (new.id, new.reference, new.organization_id, new.currency, new.people_count, new.list_amount, new.pricing,
      new.discount_percent, new.agreed_reason, new.total_amount, new.quote_valid_until, new.licenses_expire_at,
      new.created_at, new.created_by)
     is distinct from
     (old.id, old.reference, old.organization_id, old.currency, old.people_count, old.list_amount, old.pricing,
      old.discount_percent, old.agreed_reason, old.total_amount, old.quote_valid_until, old.licenses_expire_at,
      old.created_at, old.created_by) then
    raise exception 'enterprise_order_identity_immutable' using errcode = 'P0001';
  end if;

  if new.status is distinct from old.status then
    if old.status = 'unpaid' and new.status = 'paid' then
      if not exists (select 1 from public.enterprise_order_payments p
                      where p.id = new.paid_payment_id and p.order_id = new.id
                        and p.status = 'recorded' and p.amount = new.total_amount) then
        raise exception 'enterprise_order_paid_without_payment' using errcode = 'P0001';
      end if;
    elsif old.status = 'paid' and new.status = 'unpaid' then
      if exists (select 1 from public.enterprise_order_payments p where p.order_id = new.id and p.status = 'recorded')
         or exists (select 1 from public.enterprise_licenses l
                     where l.order_id = new.id and l.status in ('assigned', 'transferred')) then
        raise exception 'enterprise_payment_reversal_refused' using errcode = 'P0001';
      end if;
    elsif not (old.status = 'unpaid' and new.status = 'cancelled') then
      raise exception 'enterprise_order_illegal_transition' using errcode = 'P0001',
        detail = jsonb_build_object('from', old.status, 'to', new.status)::text;
    end if;
  elsif new.paid_payment_id is distinct from old.paid_payment_id then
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
  if tg_op = 'INSERT' and exists (select 1 from public.enterprise_orders o
                                   where o.id = new.order_id and o.status = 'unpaid' and o.created_at = now()) then
    return new;   -- only inside the transaction that creates the order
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
begin
  if tg_op = 'DELETE' then
    raise exception 'enterprise_payment_delete_refused' using errcode = 'P0001';
  end if;
  if (new.id, new.order_id, new.organization_id, new.reference, new.amount, new.currency, new.provider, new.method,
      new.external_reference, new.paid_on, new.note, new.recorded_by, new.recorded_at)
     is distinct from
     (old.id, old.order_id, old.organization_id, old.reference, old.amount, old.currency, old.provider, old.method,
      old.external_reference, old.paid_on, old.note, old.recorded_by, old.recorded_at) then
    raise exception 'enterprise_payment_identity_immutable' using errcode = 'P0001';
  end if;
  if not (old.status = 'recorded' and new.status = 'reversed') then
    raise exception 'enterprise_payment_illegal_transition' using errcode = 'P0001';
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
    -- Only a transfer creates an assigned row directly, on the seat it inherits
    -- and with no more time than the seat had.
    if new.status = 'assigned' and new.transferred_from_id is not null and exists (
         select 1 from public.enterprise_licenses f
          where f.id = new.transferred_from_id and f.status = 'transferred'
            and f.line_id = new.line_id and f.seat_no = new.seat_no
            and new.access_expires_at <= f.access_expires_at) then
      return new;
    end if;
    raise exception 'enterprise_license_illegal_insert' using errcode = 'P0001';
  end if;

  if (new.id, new.order_id, new.organization_id, new.line_id, new.course_id, new.seat_no, new.transferred_from_id, new.created_at)
     is distinct from
     (old.id, old.order_id, old.organization_id, old.line_id, old.course_id, old.seat_no, old.transferred_from_id, old.created_at) then
    raise exception 'enterprise_license_identity_immutable' using errcode = 'P0001';
  end if;
  if new.status is distinct from old.status then
    if not ((old.status = 'unassigned' and new.status in ('assigned', 'expired'))
         or (old.status = 'assigned'   and new.status = 'transferred')) then
      raise exception 'enterprise_license_illegal_transition' using errcode = 'P0001',
        detail = jsonb_build_object('from', old.status, 'to', new.status)::text;
    end if;
    if new.status = 'assigned' and not exists (
         select 1 from public.enterprise_orders o where o.id = new.order_id and o.status = 'paid') then
      raise exception 'enterprise_order_unpaid' using errcode = 'P0001';
    end if;
  end if;
  -- The holder and the access window are written once, at assignment.
  if old.status <> 'unassigned'
     and (new.holder_user_id, new.holder_email, new.assigned_at, new.access_starts_at, new.access_expires_at, new.open_tracked)
         is distinct from
         (old.holder_user_id, old.holder_email, old.assigned_at, old.access_starts_at, old.access_expires_at, old.open_tracked) then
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

-- Did this person ever open this course?
--   true → yes;  false → never;  null → it cannot be known.
-- A completed lesson implies an opening, so lesson_progress can only add a
-- « yes ». p_tracked is false for a seat given before openings were recorded:
-- nothing can then prove that the course was never opened. Dynamic SQL, so that
-- this compiles without 070.
create or replace function public.enterprise_holder_opened(p_user_id uuid, p_course_id uuid, p_tracked boolean)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_opened boolean := false;
begin
  if to_regclass('public.lesson_progress') is not null
     and to_regclass('public.lessons') is not null and to_regclass('public.modules') is not null then
    execute 'select exists (select 1 from public.lesson_progress lp
                              join public.lessons l on l.id = lp.lesson_id
                              join public.modules m on m.id = l.module_id
                             where lp.user_id = $1 and m.course_id = $2)'
       into v_opened using p_user_id, p_course_id;
    if v_opened then
      return true;
    end if;
  end if;
  if to_regclass('public.lesson_opens') is null then
    return null;
  end if;
  execute 'select exists (select 1 from public.lesson_opens where user_id = $1 and course_id = $2)'
     into v_opened using p_user_id, p_course_id;
  if v_opened then
    return true;
  end if;
  return case when coalesce(p_tracked, false) then false end;
end
$fn$;

-- Membership is structural: a viewer, never a role above it.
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
-- its status is written. Same effect as 037's expire_due_entitlements(), for
-- one learner and one course.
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

-- Sales terms, art. 10.2. Null from 50 people: the price is then agreed.
create or replace function public.enterprise_volume_discount(p_people integer)
returns integer
language sql
immutable
set search_path = public, pg_temp
as $fn$
  select case when p_people < 5 then 0 when p_people < 10 then 5 when p_people < 20 then 10 when p_people < 50 then 15 end;
$fn$;


-- ══ 9. THE QUOTE ═══════════════════════════════════════════════════════════
-- p_lines:   [{"courseId": uuid, "quantity": n}, …]. No price: the catalogue's
--            is read here and frozen in the line.
-- p_people:  distinct people of the order, which sets the discount.
-- p_contact: {"name", "email", "phone", "billingName"}.
-- p_agreed_total: a total agreed instead of the volume discount; null otherwise.
create or replace function public.admin_create_enterprise_order(
  p_organization_id uuid,
  p_lines           jsonb,
  p_people          integer,
  p_contact         jsonb,
  p_agreed_total    numeric,
  p_agreed_reason   text,
  p_notes           text,
  p_actor_id        uuid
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
  v_sellable boolean;
  v_prices   jsonb := '{}'::jsonb;
  v_list     numeric := 0;
  v_seats    integer := 0;
  v_largest  integer := 0;
  v_percent  integer;
  v_volume   numeric;
  v_total    numeric;
  v_pricing  text := 'volume';
  v_reason   text := nullif(btrim(coalesce(p_agreed_reason, '')), '');
  v_name     text := btrim(coalesce(p_contact ->> 'name', ''));
  v_email    text := lower(btrim(coalesce(p_contact ->> 'email', '')));
  v_phone    text := nullif(btrim(coalesce(p_contact ->> 'phone', '')), '');
  v_billing  text := nullif(btrim(coalesce(p_contact ->> 'billingName', '')), '');
  v_today    date := (now() at time zone 'UTC')::date;   -- Senegal is UTC all year
  v_order    uuid := gen_random_uuid();
  v_ref      text;
  v_line_id  uuid;
  v_expires  timestamptz;
begin
  perform public.enterprise_require_admin(p_actor_id);
  if p_organization_id is null then
    raise exception 'enterprise_organization_not_found' using errcode = 'P0002';
  end if;
  select coalesce(v_billing, name) into v_billing from public.organizations where id = p_organization_id;
  if not found then
    raise exception 'enterprise_organization_not_found' using errcode = 'P0002';
  end if;
  if length(v_name) not between 2 and 120 or length(v_email) > 254 or v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'
     or length(coalesce(v_phone, '')) > 40 or length(v_billing) > 160 then
    raise exception 'enterprise_contact_invalid' using errcode = '22023';
  end if;
  if p_lines is null or jsonb_typeof(p_lines) <> 'array'
     or jsonb_array_length(p_lines) < 1 or jsonb_array_length(p_lines) > 50
     or length(coalesce(p_notes, '')) > 1000 then
    raise exception 'enterprise_lines_invalid' using errcode = '22023';
  end if;

  for v_line in select * from jsonb_array_elements(p_lines) loop
    begin
      v_course := (v_line ->> 'courseId')::uuid;
      v_qty    := (v_line ->> 'quantity')::numeric;
    exception when others then
      raise exception 'enterprise_lines_invalid' using errcode = '22023';
    end;
    if v_course is null or v_qty is null or v_qty <> trunc(v_qty) or v_qty < 1 or v_qty > 1000 then
      raise exception 'enterprise_lines_invalid' using errcode = '22023';
    end if;
    if v_prices ? v_course::text then
      raise exception 'enterprise_lines_duplicate_course' using errcode = '22023';
    end if;
    select c.price, coalesce(c.is_published, false) and not coalesce(c.is_free, false) and c.code is not null
      into v_price, v_sellable from public.courses c where c.id = v_course;
    if not found then
      raise exception 'enterprise_course_not_found' using errcode = 'P0002';
    end if;
    if not v_sellable or v_price is null or v_price < 1 or v_price <> trunc(v_price) then
      raise exception 'enterprise_course_not_sellable' using errcode = 'P0001';
    end if;
    v_prices  := v_prices || jsonb_build_object(v_course::text, v_price);
    v_list    := v_list + v_qty * v_price;
    v_seats   := v_seats + v_qty::integer;
    v_largest := greatest(v_largest, v_qty::integer);
  end loop;
  if v_seats > 1000 or v_list > 999999999999 then
    raise exception 'enterprise_lines_invalid' using errcode = '22023';
  end if;
  -- One person holds at most one licence of a course: nobody can be counted
  -- twice, and nobody can be counted without a licence.
  if p_people is null or p_people < v_largest or p_people > v_seats then
    raise exception 'enterprise_people_invalid' using errcode = '22023';
  end if;

  v_percent := public.enterprise_volume_discount(p_people);
  v_volume  := round(v_list * (100 - coalesce(v_percent, 0)) / 100.0);
  v_total   := v_volume;
  if p_agreed_total is null then
    if v_percent is null then
      raise exception 'enterprise_agreed_total_required' using errcode = '22023';
    end if;
    v_reason := null;
  else
    if p_agreed_total <> trunc(p_agreed_total) or p_agreed_total < 1 or p_agreed_total > v_list then
      raise exception 'enterprise_agreed_total_invalid' using errcode = '22023';
    end if;
    -- The most favourable price wins, and the two never add up.
    if v_percent is not null and p_agreed_total >= v_volume then
      raise exception 'enterprise_agreed_total_not_lower' using errcode = '22023';
    end if;
    if length(coalesce(v_reason, '')) not between 3 and 300 then
      raise exception 'enterprise_reason_required' using errcode = '22023';
    end if;
    v_pricing := 'agreed';
    v_percent := 0;
    v_total   := p_agreed_total;
  end if;

  v_ref := 'ENT-' || to_char(v_today, 'YYMMDD') || '-' || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 6));
  -- The sixth-month day itself is still open; the period ends as it closes.
  v_expires := (((v_today + interval '6 months')::date + 1)::timestamp at time zone 'UTC');

  insert into public.enterprise_orders (
    id, reference, organization_id, people_count, list_amount, pricing, discount_percent, agreed_reason, total_amount,
    quote_valid_until, licenses_expire_at, contact_name, contact_email, contact_phone, billing_name, notes, created_by)
  values (
    v_order, v_ref, p_organization_id, p_people, v_list, v_pricing, v_percent, v_reason, v_total,
    v_today + 30, v_expires, v_name, v_email, v_phone, v_billing, nullif(btrim(coalesce(p_notes, '')), ''), p_actor_id);

  for v_line in select * from jsonb_array_elements(p_lines) loop
    v_course := (v_line ->> 'courseId')::uuid;
    v_qty    := (v_line ->> 'quantity')::numeric;
    insert into public.enterprise_order_lines (order_id, organization_id, course_id, quantity, unit_price)
    values (v_order, p_organization_id, v_course, v_qty::integer, (v_prices ->> v_course::text)::numeric)
    returning id into v_line_id;
    insert into public.enterprise_licenses (order_id, organization_id, line_id, course_id, seat_no)
    select v_order, p_organization_id, v_line_id, v_course, s from generate_series(1, v_qty::integer) s;
  end loop;

  insert into public.enterprise_license_events (organization_id, order_id, kind, actor_id, actor_source, detail)
  values (p_organization_id, v_order, 'order_created', p_actor_id, 'admin',
          jsonb_build_object('reference', v_ref, 'people', p_people, 'licenses', v_seats, 'listAmount', v_list,
                             'pricing', v_pricing, 'discountPercent', v_percent, 'totalAmount', v_total));

  return jsonb_build_object('id', v_order, 'reference', v_ref, 'licenses', v_seats, 'listAmount', v_list,
                            'discountPercent', v_percent, 'totalAmount', v_total, 'quoteValidUntil', v_today + 30);
end
$fn$;

create or replace function public.enterprise_cancel_order(p_order_id uuid, p_reason text, p_actor_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_order  public.enterprise_orders%rowtype;
  v_reason text := btrim(coalesce(p_reason, ''));
begin
  perform public.enterprise_require_admin(p_actor_id);
  if length(v_reason) not between 5 and 300 then
    raise exception 'enterprise_reason_required' using errcode = '22023';
  end if;
  select * into v_order from public.enterprise_orders where id = p_order_id for update;
  if not found then
    raise exception 'enterprise_order_not_found' using errcode = 'P0002';
  end if;
  if v_order.status = 'paid' then
    raise exception 'enterprise_order_already_paid' using errcode = 'P0001';
  end if;
  if v_order.status = 'cancelled' then
    raise exception 'enterprise_order_cancelled' using errcode = 'P0001';
  end if;
  update public.enterprise_orders set status = 'cancelled', cancelled_at = now(), cancel_reason = v_reason where id = p_order_id;
  insert into public.enterprise_license_events (organization_id, order_id, kind, actor_id, actor_source, detail)
  values (v_order.organization_id, p_order_id, 'order_cancelled', p_actor_id, 'admin',
          jsonb_build_object('reference', v_order.reference, 'reason', v_reason));
  return jsonb_build_object('result', 'cancelled');
end
$fn$;

-- What the invoice needs. The invoice itself is issued outside the platform;
-- its number is kept here, once the order is paid.
create or replace function public.enterprise_set_billing(p_order_id uuid, p_billing jsonb, p_actor_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_order   public.enterprise_orders%rowtype;
  v_name    text := btrim(coalesce(p_billing ->> 'name', ''));
  v_address text := nullif(btrim(coalesce(p_billing ->> 'address', '')), '');
  v_ninea   text := nullif(btrim(coalesce(p_billing ->> 'ninea', '')), '');
  v_invoice text := nullif(btrim(coalesce(p_billing ->> 'invoiceNumber', '')), '');
begin
  perform public.enterprise_require_admin(p_actor_id);
  if length(v_name) not between 2 and 160 or length(coalesce(v_address, '')) > 300
     or length(coalesce(v_ninea, '')) > 40 or length(coalesce(v_invoice, '')) > 60 then
    raise exception 'enterprise_billing_invalid' using errcode = '22023';
  end if;
  select * into v_order from public.enterprise_orders where id = p_order_id for update;
  if not found then
    raise exception 'enterprise_order_not_found' using errcode = 'P0002';
  end if;
  if v_order.status = 'cancelled' then
    raise exception 'enterprise_order_cancelled' using errcode = 'P0001';
  end if;
  if v_invoice is distinct from v_order.invoice_number and v_order.status <> 'paid' then
    raise exception 'enterprise_invoice_before_payment' using errcode = 'P0001';
  end if;
  begin
    update public.enterprise_orders
       set billing_name = v_name, billing_address = v_address, billing_ninea = v_ninea, invoice_number = v_invoice
     where id = p_order_id;
  exception when unique_violation then
    raise exception 'enterprise_invoice_already_used' using errcode = '23505';
  end;
  insert into public.enterprise_license_events (organization_id, order_id, kind, actor_id, actor_source, detail)
  values (v_order.organization_id, p_order_id, 'billing_updated', p_actor_id, 'admin',
          jsonb_build_object('invoiceNumber', v_invoice, 'previousInvoiceNumber', v_order.invoice_number));
  return jsonb_build_object('result', 'updated');
end
$fn$;


-- ══ 10. THE PAYMENT, AND ITS CORRECTION ════════════════════════════════════
-- Called by an administrator who SAW the money: a payment link made by hand at
-- the provider (its LIN- number) or a transfer. The whole amount, once, and one
-- reference for one order. Written together with its audit entry, or not at all.
create or replace function public.enterprise_record_payment(
  p_order_id           uuid,
  p_method             text,
  p_external_reference text,
  p_amount             numeric,
  p_paid_on            date,
  p_confirmation       text,
  p_note               text,
  p_actor_id           uuid,
  p_actor_email        text default null,
  p_ip                 text default null,
  p_user_agent         text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_order   public.enterprise_orders%rowtype;
  v_current public.enterprise_order_payments%rowtype;
  v_ext     text := btrim(coalesce(p_external_reference, ''));
  v_key     text := upper(regexp_replace(coalesce(p_external_reference, ''), '\s+', '', 'g'));
  v_today   date := (now() at time zone 'UTC')::date;
  v_sum     numeric;
  v_ref     text;
  v_id      uuid;
begin
  perform public.enterprise_require_admin(p_actor_id);
  select * into v_order from public.enterprise_orders where id = p_order_id for update;
  if not found then
    raise exception 'enterprise_order_not_found' using errcode = 'P0002';
  end if;
  if v_order.status = 'paid' then
    select * into v_current from public.enterprise_order_payments where id = v_order.paid_payment_id;
    -- The same statement sent twice is one statement.
    if v_current.external_reference_key = v_key and v_current.amount = p_amount and v_current.paid_on = p_paid_on then
      return jsonb_build_object('result', 'already_recorded', 'paymentId', v_current.id, 'reference', v_current.reference);
    end if;
    raise exception 'enterprise_order_already_paid' using errcode = 'P0001';
  end if;
  if v_order.status <> 'unpaid' then
    raise exception 'enterprise_order_cancelled' using errcode = 'P0001';
  end if;

  if p_method is null or p_method not in ('payment_link', 'bank_transfer') then
    raise exception 'enterprise_payment_method_invalid' using errcode = '22023';
  end if;
  if p_method = 'payment_link' and v_key !~ '^LIN-[A-Z0-9]{4,40}$' then
    raise exception 'enterprise_link_reference_invalid' using errcode = '22023';
  end if;
  -- A learner's order (SCX-) or our own numbers are not the reference of a transfer.
  if length(v_ext) not between 4 and 80 or v_key ~ '^(SCX|ENT|XPENT)-' or (p_method = 'bank_transfer' and v_key ~ '^LIN-') then
    raise exception 'enterprise_payment_reference_invalid' using errcode = '22023';
  end if;
  if length(coalesce(p_note, '')) > 500 then
    raise exception 'enterprise_note_too_long' using errcode = '22023';
  end if;

  select coalesce(sum(line_total), 0) into v_sum from public.enterprise_order_lines where order_id = p_order_id;
  if v_sum <> v_order.list_amount then
    raise exception 'enterprise_amount_inconsistent' using errcode = 'P0001';
  end if;
  -- 100 %, or nothing.
  if p_amount is null or p_amount <> v_order.total_amount then
    raise exception 'enterprise_amount_mismatch' using errcode = 'P0001';
  end if;
  if p_paid_on is null or p_paid_on > v_today then
    raise exception 'enterprise_payment_date_future' using errcode = '22023';
  end if;
  if p_paid_on < (v_order.created_at at time zone 'UTC')::date - 60 then
    raise exception 'enterprise_payment_date_too_old' using errcode = '22023';
  end if;
  if p_paid_on > v_order.quote_valid_until then
    raise exception 'enterprise_quote_expired' using errcode = 'P0001';
  end if;
  if upper(btrim(coalesce(p_confirmation, ''))) is distinct from v_order.reference then
    raise exception 'enterprise_confirmation_mismatch' using errcode = '22023';
  end if;

  v_ref := 'XPENT-' || to_char(now() at time zone 'UTC', 'YYMMDDHH24MI') || '-'
        || upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 10));
  begin
    insert into public.enterprise_order_payments (order_id, organization_id, reference, amount, provider, method,
                                                  external_reference, paid_on, note, recorded_by)
    values (p_order_id, v_order.organization_id, v_ref, v_order.total_amount,
            case p_method when 'payment_link' then 'bictorys' else 'manual' end, p_method,
            v_ext, p_paid_on, nullif(btrim(coalesce(p_note, '')), ''), p_actor_id)
    returning id into v_id;
  exception when unique_violation then
    raise exception 'enterprise_reference_already_used' using errcode = '23505';
  end;
  update public.enterprise_orders set status = 'paid', paid_at = now(), paid_payment_id = v_id where id = p_order_id;

  insert into public.enterprise_license_events (organization_id, order_id, payment_id, kind, actor_id, actor_source, detail)
  values (v_order.organization_id, p_order_id, v_id, 'order_paid', p_actor_id, 'admin',
          jsonb_build_object('reference', v_ref, 'amount', v_order.total_amount, 'method', p_method,
                             'externalReference', v_ext, 'paidOn', p_paid_on));
  -- Deliberately NOT guarded: a payment that cannot be audited is not recorded.
  insert into public.audit_log (event_type, actor_type, actor_id, actor_email, method, outcome, reason, ip, user_agent, metadata)
  values ('enterprise.payment_recorded', 'admin', p_actor_id, nullif(btrim(coalesce(p_actor_email, '')), ''),
          'admin_panel', 'success', nullif(btrim(coalesce(p_note, '')), ''), left(p_ip, 64), left(p_user_agent, 256),
          jsonb_build_object('orderId', p_order_id, 'orderReference', v_order.reference, 'paymentId', v_id,
                             'paymentReference', v_ref, 'amount', v_order.total_amount, 'method', p_method,
                             'externalReference', v_ext, 'paidOn', p_paid_on));
  return jsonb_build_object('result', 'recorded', 'paymentId', v_id, 'reference', v_ref);
end
$fn$;

-- Corrects a payment recorded by mistake, while no licence was given. It moves
-- no money; the reference may then be recorded on the right order.
create or replace function public.enterprise_reverse_payment(
  p_order_id     uuid,
  p_reason       text,
  p_confirmation text,
  p_actor_id     uuid,
  p_actor_email  text default null,
  p_ip           text default null,
  p_user_agent   text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_order  public.enterprise_orders%rowtype;
  v_pay    public.enterprise_order_payments%rowtype;
  v_reason text := btrim(coalesce(p_reason, ''));
begin
  perform public.enterprise_require_admin(p_actor_id);
  -- The order row first, as assignment does: the two cannot cross.
  select * into v_order from public.enterprise_orders where id = p_order_id for update;
  if not found then
    raise exception 'enterprise_order_not_found' using errcode = 'P0002';
  end if;
  if v_order.status <> 'paid' then
    raise exception 'enterprise_payment_not_recorded' using errcode = 'P0001';
  end if;
  if exists (select 1 from public.enterprise_licenses where order_id = p_order_id and status in ('assigned', 'transferred')) then
    raise exception 'enterprise_payment_reversal_refused' using errcode = 'P0001';
  end if;
  if length(v_reason) not between 5 and 300 then
    raise exception 'enterprise_reason_required' using errcode = '22023';
  end if;
  if upper(btrim(coalesce(p_confirmation, ''))) is distinct from v_order.reference then
    raise exception 'enterprise_confirmation_mismatch' using errcode = '22023';
  end if;

  update public.enterprise_order_payments
     set status = 'reversed', reversed_at = now(), reversed_by = p_actor_id, reversal_reason = v_reason
   where id = v_order.paid_payment_id
  returning * into v_pay;
  update public.enterprise_orders set status = 'unpaid', paid_at = null, paid_payment_id = null where id = p_order_id;

  insert into public.enterprise_license_events (organization_id, order_id, payment_id, kind, actor_id, actor_source, detail)
  values (v_order.organization_id, p_order_id, v_pay.id, 'payment_reversed', p_actor_id, 'admin',
          jsonb_build_object('reference', v_pay.reference, 'amount', v_pay.amount,
                             'externalReference', v_pay.external_reference, 'reason', v_reason));
  insert into public.audit_log (event_type, actor_type, actor_id, actor_email, method, outcome, reason, ip, user_agent, metadata)
  values ('enterprise.payment_reversed', 'admin', p_actor_id, nullif(btrim(coalesce(p_actor_email, '')), ''),
          'admin_panel', 'success', v_reason, left(p_ip, 64), left(p_user_agent, 256),
          jsonb_build_object('orderId', p_order_id, 'orderReference', v_order.reference, 'paymentId', v_pay.id,
                             'paymentReference', v_pay.reference, 'amount', v_pay.amount,
                             'externalReference', v_pay.external_reference));
  return jsonb_build_object('result', 'reversed', 'paymentId', v_pay.id);
end
$fn$;


-- ══ 11. ASSIGNMENT (one import row, one course) ════════════════════════════
-- Idempotent per (order, e-mail, course). Locks the order row, so that
-- concurrent imports on one order follow each other and cannot oversell.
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
    raise exception 'enterprise_order_cancelled' using errcode = 'P0001';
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
  -- A licence starting after the period would be the extension the terms forbid.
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
         assigned_at = now(), access_starts_at = v_starts, access_expires_at = v_expires, assigned_by = p_actor_id,
         open_tracked = to_regclass('public.lesson_opens') is not null
   where id = v_license;

  perform public.enterprise_ensure_membership(v_order.organization_id, p_user_id, p_actor_id);
  -- The academic record: it opens nothing, but the learner's dashboard lists the
  -- course from it. An earlier one is kept as it is (062, step 9).
  insert into public.enrollments (user_id, course_id, status) values (p_user_id, p_course_id, 'active') on conflict do nothing;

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
  v_starts   timestamptz;
begin
  perform public.enterprise_require_admin(p_actor_id);
  if length(btrim(coalesce(p_reason, ''))) not between 3 and 300 then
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
  -- A transfer gives neither more time to assign nor more time to learn.
  if now() >= v_order.licenses_expire_at then
    raise exception 'enterprise_period_ended' using errcode = 'P0001';
  end if;
  if now() >= v_lic.access_expires_at then
    raise exception 'enterprise_access_ended' using errcode = 'P0001';
  end if;
  if v_lic.holder_user_id = p_new_user_id or v_lic.holder_email = v_email then
    raise exception 'enterprise_same_holder' using errcode = '22023';
  end if;

  v_opened := public.enterprise_holder_opened(v_lic.holder_user_id, v_lic.course_id, v_lic.open_tracked);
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

  v_starts := greatest(now(), v_lic.access_starts_at);
  insert into public.entitlements (user_id, course_id, source, status, starts_at, expires_at,
                                   granted_by, granted_reason, external_ref, organization_id)
  values (p_new_user_id, v_lic.course_id, 'CORPORATE_LICENSE', 'ACTIVE', v_starts, v_lic.access_expires_at,
          p_actor_id, 'Licence entreprise ' || v_order.reference || ' (transfert)', 'enterprise_license:' || v_new,
          v_order.organization_id)
  returning id into v_ent;

  insert into public.enterprise_licenses (id, order_id, organization_id, line_id, course_id, seat_no, status,
                                          holder_user_id, holder_email, entitlement_id, assigned_at,
                                          access_starts_at, access_expires_at, assigned_by, open_tracked, transferred_from_id)
  values (v_new, v_lic.order_id, v_lic.organization_id, v_lic.line_id, v_lic.course_id, v_lic.seat_no, 'assigned',
          p_new_user_id, v_email, v_ent, now(), v_starts, v_lic.access_expires_at, p_actor_id, true, v_lic.id);

  perform public.enterprise_ensure_membership(v_order.organization_id, p_new_user_id, p_actor_id);
  insert into public.enrollments (user_id, course_id, status) values (p_new_user_id, v_lic.course_id, 'active') on conflict do nothing;

  insert into public.enterprise_license_events (organization_id, order_id, license_id, kind, actor_id, actor_source, detail)
  values (v_order.organization_id, v_order.id, v_lic.id, 'license_transferred_out', p_actor_id, 'admin',
          jsonb_build_object('toLicenseId', v_new, 'fromUserId', v_lic.holder_user_id, 'reason', btrim(p_reason))),
         (v_order.organization_id, v_order.id, v_new, 'license_transferred_in', p_actor_id, 'admin',
          jsonb_build_object('fromLicenseId', v_lic.id, 'userId', p_new_user_id, 'entitlementId', v_ent,
                             'expiresAt', v_lic.access_expires_at));

  return jsonb_build_object('result', 'transferred', 'licenseId', v_new, 'entitlementId', v_ent,
                            'fromLicenseId', v_lic.id, 'startsAt', v_starts, 'expiresAt', v_lic.access_expires_at);
end
$fn$;

-- For the order page: which assigned seats may still change hands?
--   'not_opened' | 'opened' | 'unavailable'
create or replace function public.enterprise_license_open_states(p_order_id uuid)
returns table (license_id uuid, open_state text)
language sql
stable
security definer
set search_path = public, pg_temp
as $fn$
  select l.id,
         case public.enterprise_holder_opened(l.holder_user_id, l.course_id, l.open_tracked)
           when true then 'opened' when false then 'not_opened' else 'unavailable' end
    from public.enterprise_licenses l
   where l.order_id = p_order_id and l.status = 'assigned';
$fn$;


-- ══ 13. EXPIRY OF THE LICENCES NEVER GIVEN ═════════════════════════════════
-- Assignment already stops at licenses_expire_at; this changes nothing about
-- who can be given a licence. It writes « expirée » on the seats left, and
-- records it.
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

do $priv$
declare
  v_fn text;
begin
  -- Internal: no application role at all.
  foreach v_fn in array array[
    'enterprise_events_append_only()', 'enterprise_orders_guard()', 'enterprise_lines_guard()',
    'enterprise_payments_guard()', 'enterprise_licenses_guard()', 'enterprise_require_admin(uuid)',
    'enterprise_require_holder(uuid, text)', 'enterprise_holder_opened(uuid, uuid, boolean)',
    'enterprise_ensure_membership(uuid, uuid, uuid)', 'enterprise_live_entitlement(uuid, uuid)',
    'enterprise_volume_discount(integer)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated, service_role', v_fn);
  end loop;
  -- The server's own calls: service_role only, never a browser role.
  foreach v_fn in array array[
    'admin_create_enterprise_order(uuid, jsonb, integer, jsonb, numeric, text, text, uuid)',
    'enterprise_cancel_order(uuid, text, uuid)', 'enterprise_set_billing(uuid, jsonb, uuid)',
    'enterprise_record_payment(uuid, text, text, numeric, date, text, text, uuid, text, text, text)',
    'enterprise_reverse_payment(uuid, text, text, uuid, text, text, text)',
    'enterprise_assign_license(uuid, uuid, uuid, text, date, date, uuid)',
    'enterprise_transfer_license(uuid, uuid, text, uuid, text)',
    'enterprise_license_open_states(uuid)', 'enterprise_expire_unassigned_licenses(uuid)'] loop
    execute format('revoke all on function public.%s from public, anon, authenticated', v_fn);
    execute format('grant execute on function public.%s to service_role', v_fn);
  end loop;
end
$priv$;


-- ══ 15. POSTFLIGHT ═════════════════════════════════════════════════════════
do $post$
declare
  v_t    text;
  v_role text;
  v_priv text;
  v_fn   record;
begin
  -- `if not exists` accepts a table of the same name and another shape.
  if (select string_agg(table_name || '=' || n, ',' order by table_name) from (
        select table_name, count(*) as n from information_schema.columns
         where table_schema = 'public' and table_name like 'enterprise\_%' group by table_name) c)
     is distinct from 'enterprise_import_batches=12,enterprise_import_rows=14,enterprise_license_events=10,'
                   || 'enterprise_licenses=20,enterprise_order_lines=8,enterprise_order_payments=18,enterprise_orders=28' then
    raise exception '071 postflight: an enterprise table does not have the expected columns';
  end if;
  foreach v_t in array array['enterprise_orders', 'enterprise_order_lines', 'enterprise_order_payments',
                             'enterprise_licenses', 'enterprise_import_batches', 'enterprise_import_rows',
                             'enterprise_license_events'] loop
    if not (select relrowsecurity from pg_class where oid = ('public.' || v_t)::regclass)
       or exists (select 1 from pg_policies where schemaname = 'public' and tablename = v_t) then
      raise exception '071 postflight: % must have RLS enabled and no policy', v_t;
    end if;
    foreach v_priv in array array['select', 'insert', 'update', 'delete', 'truncate'] loop
      foreach v_role in array array['anon', 'authenticated'] loop
        if has_table_privilege(v_role, 'public.' || v_t, v_priv) then
          raise exception '071 postflight: % can % %', v_role, v_priv, v_t;
        end if;
      end loop;
      if has_table_privilege('service_role', 'public.' || v_t, v_priv)
         is distinct from (v_priv = 'select' or (v_priv in ('insert', 'update') and v_t like 'enterprise\_import\_%')) then
        raise exception '071 postflight: service_role has a wrong % privilege on %', v_priv, v_t;
      end if;
    end loop;
  end loop;
  for v_fn in select p.oid, p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
               where n.nspname = 'public' and (p.proname like 'enterprise\_%' or p.proname = 'admin_create_enterprise_order') loop
    if has_function_privilege('anon', v_fn.oid, 'execute') or has_function_privilege('authenticated', v_fn.oid, 'execute') then
      raise exception '071 postflight: a browser role can execute %', v_fn.proname;
    end if;
  end loop;
  if (select count(*) from pg_trigger
       where not tgisinternal and tgenabled = 'O'
         and tgname in ('enterprise_orders_guard', 'enterprise_lines_guard', 'enterprise_payments_guard',
                        'enterprise_licenses_guard', 'enterprise_license_events_no_rewrite',
                        'enterprise_license_events_no_truncate')) <> 6 then
    raise exception '071 postflight: a guard trigger is missing';
  end if;
end
$post$;

notify pgrst, 'reload schema';

commit;
