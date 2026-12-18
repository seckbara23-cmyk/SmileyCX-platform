-- ============================================================================
-- Migration 068 — CX-RAPID-09 (ADM-17): prospect requests and manager notifications.
--
-- Run as a SINGLE TRANSACTION. Forward-only. Writes no data row.
-- ⚠ NOT APPLIED AT AUTHORING TIME. Apply only with the owner's authorization.
--
-- ── WHY ─────────────────────────────────────────────────────────────────────
--
-- Contact and quote requests existed only as e-mails. When a send failed the
-- request was gone, and nobody could say what had been asked, by whom, or
-- whether it ever left. Sales were announced to nobody.
--
-- ── WHAT IT DOES ────────────────────────────────────────────────────────────
--
--   1. public.prospect_requests — every contact or quote request, with its
--      delivery state (pending, sent, failed), the provider's message id, the
--      number of attempts, the last error CODE (never provider text) and the
--      last delivery event the provider reported.
--   2. public.manager_notifications — at most one e-mail per payment and kind
--      (order completed, payment failed), with the same delivery columns.
--   3. Functions, the ONLY write path, for service_role only:
--        prospect_request_open        dedupe-or-insert, serialised per content
--        prospect_request_finish      pending -> sent | failed, counts the attempt
--        prospect_request_claim_retry failed (or stale pending) -> pending
--        manager_notification_claim   one row per (payment, kind), or nothing
--        manager_notification_finish  pending -> sent | failed
--        email_delivery_record_event  a provider event, by message id
--   4. RLS on both tables with no policy; anon and authenticated hold nothing;
--      service_role may only SELECT, and write through the functions.
--
-- Nothing here reads or changes a payment. manager_notifications references
-- public.payments for integrity only.
-- ============================================================================

begin;

-- ══ 0. PREFLIGHT ═══════════════════════════════════════════════════════════
do $pre$
begin
  if to_regclass('public.payments') is null then
    raise exception '068 preflight: public.payments must exist';
  end if;
  if to_regclass('public.prospect_requests') is not null
     or to_regclass('public.manager_notifications') is not null then
    raise exception '068 preflight: a table of this migration already exists';
  end if;
end
$pre$;


-- ══ 1. PROSPECT REQUESTS ═══════════════════════════════════════════════════
create table public.prospect_requests (
  id                  uuid        primary key default gen_random_uuid(),
  kind                text        not null check (kind in ('contact', 'quote')),
  fields              jsonb       not null check (jsonb_typeof(fields) = 'object' and octet_length(fields::text) <= 20000),
  content_hash        text        not null check (content_hash ~ '^[0-9a-f]{64}$'),
  delivery_status     text        not null default 'pending' check (delivery_status in ('pending', 'sent', 'failed')),
  provider_message_id text        check (provider_message_id is null or length(provider_message_id) between 1 and 200),
  attempts            integer     not null default 0 check (attempts >= 0),
  last_error_code     text        check (last_error_code is null or last_error_code ~ '^[a-z0-9_]{1,64}$'),
  last_attempt_at     timestamptz,
  sent_at             timestamptz,
  delivery_event      text        check (delivery_event is null or delivery_event in ('delivered', 'bounced', 'complained', 'delivery_delayed')),
  delivery_event_at   timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint prospect_requests_sent_has_message
    check (delivery_status <> 'sent' or (provider_message_id is not null and sent_at is not null))
);

comment on table public.prospect_requests is
  'CX-RAPID-09 (068). Contact and quote requests from /contact and their delivery state. Personal data: service_role only.';

create index prospect_requests_hash_idx    on public.prospect_requests (content_hash, created_at desc);
create index prospect_requests_created_idx on public.prospect_requests (created_at desc);
create unique index prospect_requests_message_idx
  on public.prospect_requests (provider_message_id) where provider_message_id is not null;


-- ══ 2. MANAGER NOTIFICATIONS ═══════════════════════════════════════════════
create table public.manager_notifications (
  id                  uuid        primary key default gen_random_uuid(),
  kind                text        not null check (kind in ('order_completed', 'payment_failed')),
  payment_id          uuid        not null references public.payments(id) on delete cascade,
  delivery_status     text        not null default 'pending' check (delivery_status in ('pending', 'sent', 'failed')),
  provider_message_id text        check (provider_message_id is null or length(provider_message_id) between 1 and 200),
  attempts            integer     not null default 0 check (attempts >= 0),
  last_error_code     text        check (last_error_code is null or last_error_code ~ '^[a-z0-9_]{1,64}$'),
  last_attempt_at     timestamptz,
  sent_at             timestamptz,
  delivery_event      text        check (delivery_event is null or delivery_event in ('delivered', 'bounced', 'complained', 'delivery_delayed')),
  delivery_event_at   timestamptz,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint manager_notifications_once unique (payment_id, kind),
  constraint manager_notifications_sent_has_message
    check (delivery_status <> 'sent' or (provider_message_id is not null and sent_at is not null))
);

comment on table public.manager_notifications is
  'CX-RAPID-09 (068). One e-mail to the academy per payment and kind (order completed, payment failed). service_role only.';

create index manager_notifications_created_idx on public.manager_notifications (created_at desc);
create unique index manager_notifications_message_idx
  on public.manager_notifications (provider_message_id) where provider_message_id is not null;


-- ══ 3. THE WRITE PATH ══════════════════════════════════════════════════════

-- Opens a request, or returns the identical one already opened in the window.
-- Serialised per content, so two identical submissions arriving together (a
-- double click) cannot both insert. A failed one, or a pending one nobody has
-- touched for two minutes, is claimed again (`claimed: true`) so a retry
-- re-sends the same row instead of adding one.
create or replace function public.prospect_request_open(
  p_kind text, p_fields jsonb, p_content_hash text, p_window_seconds integer)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_row public.prospect_requests%rowtype;
begin
  if p_kind is null or p_kind not in ('contact', 'quote') then
    raise exception 'prospect_request_open: unknown kind' using errcode = '22023';
  end if;
  if p_content_hash is null or p_content_hash !~ '^[0-9a-f]{64}$' then
    raise exception 'prospect_request_open: invalid content hash' using errcode = '22023';
  end if;
  if p_window_seconds is null or p_window_seconds < 0 or p_window_seconds > 86400 then
    raise exception 'prospect_request_open: invalid window' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('prospect_request:' || p_content_hash, 0));

  select * into v_row
    from public.prospect_requests
   where content_hash = p_content_hash
     and created_at > now() - make_interval(secs => p_window_seconds)
   order by created_at desc
   limit 1
   for update;

  if found then
    if v_row.delivery_status = 'failed'
       or (v_row.delivery_status = 'pending' and v_row.updated_at < now() - interval '2 minutes') then
      update public.prospect_requests
         set delivery_status = 'pending', updated_at = now()
       where id = v_row.id
      returning * into v_row;
      return jsonb_build_object('id', v_row.id, 'status', 'pending', 'claimed', true, 'deduplicated', true);
    end if;
    return jsonb_build_object('id', v_row.id, 'status', v_row.delivery_status, 'claimed', false, 'deduplicated', true);
  end if;

  insert into public.prospect_requests (kind, fields, content_hash)
  values (p_kind, p_fields, p_content_hash)
  returning * into v_row;
  return jsonb_build_object('id', v_row.id, 'status', 'pending', 'claimed', true, 'deduplicated', false);
end
$fn$;

-- Records the outcome of one send attempt on a pending request. Exactly one of a
-- message id (accepted) or an error code (not accepted).
create or replace function public.prospect_request_finish(
  p_id uuid, p_message_id text, p_error_code text)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
begin
  if (p_message_id is null) = (p_error_code is null) then
    raise exception 'prospect_request_finish: exactly one of message id and error code' using errcode = '22023';
  end if;
  update public.prospect_requests
     set delivery_status     = case when p_message_id is not null then 'sent' else 'failed' end,
         provider_message_id = coalesce(p_message_id, provider_message_id),
         last_error_code     = case when p_message_id is not null then null else p_error_code end,
         sent_at             = case when p_message_id is not null then now() else sent_at end,
         attempts            = attempts + 1,
         last_attempt_at     = now(),
         updated_at          = now()
   where id = p_id and delivery_status = 'pending';
  return found;
end
$fn$;

-- An operator's « Renvoyer »: a failed request, or one stuck pending for ten
-- minutes, goes back to pending for exactly one caller. Returns what to send.
create or replace function public.prospect_request_claim_retry(p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_row public.prospect_requests%rowtype;
begin
  update public.prospect_requests
     set delivery_status = 'pending', updated_at = now()
   where id = p_id
     and (delivery_status = 'failed'
          or (delivery_status = 'pending' and updated_at < now() - interval '10 minutes'))
  returning * into v_row;
  if not found then
    return null;
  end if;
  return jsonb_build_object('id', v_row.id, 'kind', v_row.kind, 'fields', v_row.fields,
                            'attempts', v_row.attempts, 'created_at', v_row.created_at);
end
$fn$;

-- One notification per payment and kind. Null when it was already claimed.
create or replace function public.manager_notification_claim(p_kind text, p_payment_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_id uuid;
begin
  if p_kind is null or p_kind not in ('order_completed', 'payment_failed') then
    raise exception 'manager_notification_claim: unknown kind' using errcode = '22023';
  end if;
  insert into public.manager_notifications (kind, payment_id)
  values (p_kind, p_payment_id)
  on conflict (payment_id, kind) do nothing
  returning id into v_id;
  return v_id;
end
$fn$;

create or replace function public.manager_notification_finish(
  p_id uuid, p_message_id text, p_error_code text)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
begin
  if (p_message_id is null) = (p_error_code is null) then
    raise exception 'manager_notification_finish: exactly one of message id and error code' using errcode = '22023';
  end if;
  update public.manager_notifications
     set delivery_status     = case when p_message_id is not null then 'sent' else 'failed' end,
         provider_message_id = coalesce(p_message_id, provider_message_id),
         last_error_code     = case when p_message_id is not null then null else p_error_code end,
         sent_at             = case when p_message_id is not null then now() else sent_at end,
         attempts            = attempts + 1,
         last_attempt_at     = now(),
         updated_at          = now()
   where id = p_id and delivery_status = 'pending';
  return found;
end
$fn$;

-- A provider delivery event, matched by message id. An older event never
-- replaces a newer one. Returns how many rows it landed on (0 or 1).
create or replace function public.email_delivery_record_event(
  p_message_id text, p_event text, p_at timestamptz)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_a integer;
  v_b integer;
begin
  if p_event is null or p_event not in ('delivered', 'bounced', 'complained', 'delivery_delayed') then
    raise exception 'email_delivery_record_event: unknown event' using errcode = '22023';
  end if;
  if p_message_id is null or p_at is null then
    raise exception 'email_delivery_record_event: message id and time are required' using errcode = '22023';
  end if;
  update public.prospect_requests
     set delivery_event = p_event, delivery_event_at = p_at, updated_at = now()
   where provider_message_id = p_message_id
     and (delivery_event_at is null or delivery_event_at <= p_at);
  get diagnostics v_a = row_count;
  update public.manager_notifications
     set delivery_event = p_event, delivery_event_at = p_at, updated_at = now()
   where provider_message_id = p_message_id
     and (delivery_event_at is null or delivery_event_at <= p_at);
  get diagnostics v_b = row_count;
  return v_a + v_b;
end
$fn$;


-- ══ 4. PRIVILEGES ══════════════════════════════════════════════════════════
alter table public.prospect_requests     enable row level security;
alter table public.manager_notifications enable row level security;
-- No policy: browser roles read nothing. service_role bypasses RLS and may only SELECT.
revoke all on table public.prospect_requests     from public, anon, authenticated, service_role;
revoke all on table public.manager_notifications from public, anon, authenticated, service_role;
grant select on table public.prospect_requests     to service_role;
grant select on table public.manager_notifications to service_role;

revoke all on function public.prospect_request_open(text, jsonb, text, integer)  from public, anon, authenticated, service_role;
revoke all on function public.prospect_request_finish(uuid, text, text)          from public, anon, authenticated, service_role;
revoke all on function public.prospect_request_claim_retry(uuid)                 from public, anon, authenticated, service_role;
revoke all on function public.manager_notification_claim(text, uuid)             from public, anon, authenticated, service_role;
revoke all on function public.manager_notification_finish(uuid, text, text)      from public, anon, authenticated, service_role;
revoke all on function public.email_delivery_record_event(text, text, timestamptz) from public, anon, authenticated, service_role;
grant execute on function public.prospect_request_open(text, jsonb, text, integer)  to service_role;
grant execute on function public.prospect_request_finish(uuid, text, text)          to service_role;
grant execute on function public.prospect_request_claim_retry(uuid)                 to service_role;
grant execute on function public.manager_notification_claim(text, uuid)             to service_role;
grant execute on function public.manager_notification_finish(uuid, text, text)      to service_role;
grant execute on function public.email_delivery_record_event(text, text, timestamptz) to service_role;


-- ══ 5. POSTFLIGHT ══════════════════════════════════════════════════════════
do $post$
declare
  v_role text;
  v_fn   text;
begin
  foreach v_role in array array['anon', 'authenticated'] loop
    if has_table_privilege(v_role, 'public.prospect_requests', 'select')
       or has_table_privilege(v_role, 'public.prospect_requests', 'insert')
       or has_table_privilege(v_role, 'public.manager_notifications', 'select')
       or has_table_privilege(v_role, 'public.manager_notifications', 'insert') then
      raise exception '068 postflight: % can reach a table of this migration', v_role;
    end if;
    foreach v_fn in array array[
      'public.prospect_request_open(text, jsonb, text, integer)', 'public.prospect_request_finish(uuid, text, text)',
      'public.prospect_request_claim_retry(uuid)', 'public.manager_notification_claim(text, uuid)',
      'public.manager_notification_finish(uuid, text, text)', 'public.email_delivery_record_event(text, text, timestamptz)'] loop
      if has_function_privilege(v_role, v_fn, 'execute') then
        raise exception '068 postflight: % can execute %', v_role, v_fn;
      end if;
    end loop;
  end loop;
  if has_table_privilege('service_role', 'public.prospect_requests', 'insert')
     or has_table_privilege('service_role', 'public.prospect_requests', 'update')
     or has_table_privilege('service_role', 'public.prospect_requests', 'delete')
     or has_table_privilege('service_role', 'public.manager_notifications', 'insert')
     or has_table_privilege('service_role', 'public.manager_notifications', 'update')
     or has_table_privilege('service_role', 'public.manager_notifications', 'delete') then
    raise exception '068 postflight: service_role may write a table directly';
  end if;
end
$post$;

commit;

-- ── OPERATOR STEP ──────────────────────────────────────────────────────────
-- Apply in the Supabase SQL editor (or the approved channel) as one script.
-- Verify: select count(*) from public.prospect_requests;      -- 0 right after
--         select count(*) from public.manager_notifications;  -- 0 right after
--
-- ── ROLLBACK (only before any request has been stored) ─────────────────────
-- begin;
-- drop function if exists public.email_delivery_record_event(text, text, timestamptz);
-- drop function if exists public.manager_notification_finish(uuid, text, text);
-- drop function if exists public.manager_notification_claim(text, uuid);
-- drop function if exists public.prospect_request_claim_retry(uuid);
-- drop function if exists public.prospect_request_finish(uuid, text, text);
-- drop function if exists public.prospect_request_open(text, jsonb, text, integer);
-- drop table if exists public.manager_notifications;
-- drop table if exists public.prospect_requests;
-- commit;
-- The application keeps working without them (see lib/prospects/store.ts).
