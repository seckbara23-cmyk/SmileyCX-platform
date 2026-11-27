-- ============================================================================
-- Migration 072 — CX-RAPID-09 admin support: extra final-exam attempts (QUI-14).
--
-- Run as a SINGLE TRANSACTION. Forward-only. Writes no data row.
-- ⚠ NOT APPLIED AT AUTHORING TIME. Apply only with the owner's authorization.
--
-- ── WHY ─────────────────────────────────────────────────────────────────────
--
-- A final exam allows three attempts (lib/learn/assessment.ts). Once they are
-- spent, the learner is told to contact us, and until now an administrator had
-- no way to let them try again short of deleting attempts — which would destroy
-- the evidence of what was sat and scored. That is never acceptable.
--
-- ── WHAT IT DOES ────────────────────────────────────────────────────────────
--
--   1. public.quiz_attempt_grants — one row per administrative decision to
--      allow N more attempts at one final exam for one learner, with the
--      reason, who decided and when. The exam's budget becomes
--      3 + sum(extra_attempts). No attempt and no score is ever touched.
--      Rows cannot be updated or truncated by anyone; browser roles cannot
--      read them; service_role may only read them.
--
--   2. public.admin_grant_quiz_attempts() — the ONE way to write a grant.
--      service_role only. It checks IN THE DATABASE that the actor is an active
--      platform administrator, that the quiz is a FINAL EXAM (course-scoped),
--      that the learner exists, that the count is 1..3 and that a reason is
--      given. The server action passes the administrator from its own verified
--      session; nothing comes from the form.
--
-- ── WHILE THIS IS NOT APPLIED ───────────────────────────────────────────────
--
-- The application reads a missing table as "no grant": the budget stays at 3,
-- exactly as before, and the admin panel says the feature is not enabled.
--
-- ── DELETION ────────────────────────────────────────────────────────────────
--
-- No app role holds DELETE. A grant disappears only with its learner (the FK
-- cascade, which is how quiz_attempts and legal_acceptances behave on account
-- deletion) or its quiz. A BEFORE DELETE trigger is deliberately NOT used: it
-- would also block the cascade and so make a user undeletable.
-- ============================================================================

begin;

-- ══ 0. PREFLIGHT ═══════════════════════════════════════════════════════════
do $pre$
begin
  if to_regclass('public.quizzes') is null or to_regclass('public.profiles') is null
     or to_regclass('auth.users') is null then
    raise exception '072 preflight: quizzes, profiles and auth.users must exist';
  end if;
  if (select count(*) from information_schema.columns
       where table_schema = 'public' and table_name = 'quizzes'
         and column_name in ('id', 'course_id')) <> 2 then
    raise exception '072 preflight: public.quizzes is missing id or course_id';
  end if;
  if (select count(*) from information_schema.columns
       where table_schema = 'public' and table_name = 'profiles'
         and column_name in ('id', 'platform_role', 'account_status')) <> 3 then
    raise exception '072 preflight: public.profiles is missing platform_role or account_status';
  end if;
end
$pre$;


-- ══ 1. THE GRANTS ═══════════════════════════════════════════════════════════
create table if not exists public.quiz_attempt_grants (
  id               uuid        primary key default gen_random_uuid(),
  user_id          uuid        not null references auth.users(id) on delete cascade,
  quiz_id          uuid        not null references public.quizzes(id) on delete cascade,
  extra_attempts   integer     not null check (extra_attempts between 1 and 3),
  reason           text        not null check (length(btrim(reason)) between 5 and 500),
  granted_by       uuid        not null,               -- no FK: the record outlives the administrator
  granted_by_email text,
  granted_at       timestamptz not null default now()
);

comment on table public.quiz_attempt_grants is
  'CX-RAPID-09 QUI-14 (072). Extra final-exam attempts granted by an administrator. Budget = 3 + sum(extra_attempts). Never rewritten; attempts and scores are never deleted.';

create index if not exists quiz_attempt_grants_user_quiz_idx
  on public.quiz_attempt_grants (user_id, quiz_id);

create or replace function public.quiz_attempt_grants_append_only()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $fn$
begin
  raise exception 'quiz_attempt_grants is append-only' using errcode = '42501';
end
$fn$;

drop trigger if exists quiz_attempt_grants_no_update on public.quiz_attempt_grants;
create trigger quiz_attempt_grants_no_update
  before update on public.quiz_attempt_grants
  for each row execute function public.quiz_attempt_grants_append_only();

drop trigger if exists quiz_attempt_grants_no_truncate on public.quiz_attempt_grants;
create trigger quiz_attempt_grants_no_truncate
  before truncate on public.quiz_attempt_grants
  for each statement execute function public.quiz_attempt_grants_append_only();

alter table public.quiz_attempt_grants enable row level security;
-- No policy: browser roles read nothing. service_role bypasses RLS and may only SELECT;
-- writes go through admin_grant_quiz_attempts() below.
revoke all on table public.quiz_attempt_grants from public, anon, authenticated, service_role;
grant select on table public.quiz_attempt_grants to service_role;


-- ══ 2. THE ONE WAY TO GRANT ═════════════════════════════════════════════════
create or replace function public.admin_grant_quiz_attempts(
  p_user_id     uuid,
  p_quiz_id     uuid,
  p_extra       integer,
  p_reason      text,
  p_actor_id    uuid,
  p_actor_email text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_course uuid;
  v_id     uuid;
  v_total  integer;
begin
  if p_extra is null or p_extra < 1 or p_extra > 3 then
    raise exception 'attempt_grant_count_invalid' using errcode = '22023';
  end if;
  if p_reason is null or length(btrim(p_reason)) < 5 or length(p_reason) > 500 then
    raise exception 'attempt_grant_reason_required' using errcode = '22023';
  end if;
  if p_actor_id is null or not exists (
       select 1 from public.profiles
        where id = p_actor_id and platform_role = 'super_admin' and account_status = 'active') then
    raise exception 'attempt_grant_actor_not_admin' using errcode = '42501';
  end if;

  select course_id into v_course from public.quizzes where id = p_quiz_id;
  if not found then
    raise exception 'attempt_grant_quiz_not_found' using errcode = 'P0002';
  end if;
  -- Only a course-scoped quiz is a final exam; formative quizzes have no budget.
  if v_course is null then
    raise exception 'attempt_grant_not_final_exam' using errcode = '22023';
  end if;
  if p_user_id is null or not exists (select 1 from public.profiles where id = p_user_id) then
    raise exception 'attempt_grant_learner_not_found' using errcode = 'P0002';
  end if;

  insert into public.quiz_attempt_grants (user_id, quiz_id, extra_attempts, reason, granted_by, granted_by_email)
  values (p_user_id, p_quiz_id, p_extra, btrim(p_reason), p_actor_id, nullif(btrim(coalesce(p_actor_email, '')), ''))
  returning id into v_id;

  select coalesce(sum(extra_attempts), 0)::integer into v_total
    from public.quiz_attempt_grants
   where user_id = p_user_id and quiz_id = p_quiz_id;

  return jsonb_build_object('grantId', v_id, 'totalExtra', v_total);
end
$fn$;

revoke all on function public.admin_grant_quiz_attempts(uuid, uuid, integer, text, uuid, text)
  from public, anon, authenticated;
grant execute on function public.admin_grant_quiz_attempts(uuid, uuid, integer, text, uuid, text)
  to service_role;
revoke all on function public.quiz_attempt_grants_append_only() from public, anon, authenticated, service_role;


-- ══ 3. POSTFLIGHT ══════════════════════════════════════════════════════════
do $post$
begin
  if has_table_privilege('anon', 'public.quiz_attempt_grants', 'select')
     or has_table_privilege('authenticated', 'public.quiz_attempt_grants', 'select')
     or has_table_privilege('authenticated', 'public.quiz_attempt_grants', 'insert')
     or has_table_privilege('service_role', 'public.quiz_attempt_grants', 'insert')
     or has_table_privilege('service_role', 'public.quiz_attempt_grants', 'update')
     or has_table_privilege('service_role', 'public.quiz_attempt_grants', 'delete')
     or has_table_privilege('service_role', 'public.quiz_attempt_grants', 'truncate') then
    raise exception '072 postflight: quiz_attempt_grants privileges are wider than intended';
  end if;
  if not has_table_privilege('service_role', 'public.quiz_attempt_grants', 'select') then
    raise exception '072 postflight: service_role cannot read quiz_attempt_grants';
  end if;
  if has_function_privilege('anon', 'public.admin_grant_quiz_attempts(uuid, uuid, integer, text, uuid, text)', 'execute')
     or has_function_privilege('authenticated', 'public.admin_grant_quiz_attempts(uuid, uuid, integer, text, uuid, text)', 'execute') then
    raise exception '072 postflight: a browser role can execute admin_grant_quiz_attempts';
  end if;
  if (select count(*) from pg_trigger
       where not tgisinternal and tgname in ('quiz_attempt_grants_no_update', 'quiz_attempt_grants_no_truncate')) <> 2 then
    raise exception '072 postflight: an append-only trigger is missing';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.quiz_attempt_grants'::regclass) then
    raise exception '072 postflight: RLS is not enabled on quiz_attempt_grants';
  end if;
end
$post$;

commit;

-- ── ROLLBACK (owner decision; destroys the grant history) ──────────────────
--   begin;
--   drop function if exists public.admin_grant_quiz_attempts(uuid, uuid, integer, text, uuid, text);
--   drop table if exists public.quiz_attempt_grants;
--   drop function if exists public.quiz_attempt_grants_append_only();
--   commit;
-- After a rollback every final exam is back to 3 attempts; the application
-- degrades exactly as it does before the migration is applied.
