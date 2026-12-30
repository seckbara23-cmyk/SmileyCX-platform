-- ============================================================================
-- Migration 072 — extra final-exam attempts, granted by an administrator.
--
-- Run as a SINGLE TRANSACTION. Additive: one table, two functions. Writes no
-- data row and changes no existing table, policy or function.
-- ⚠ NOT APPLIED AT AUTHORING TIME. Apply only with the owner's authorization.
-- It depends on nothing after 027, so it may be applied after a later number.
--
-- ── WHY ─────────────────────────────────────────────────────────────────────
--
-- A final exam allows three attempts (lib/learn/exam-attempts.ts). Once they are
-- spent the learner is told to contact us, and nobody could let them try again
-- short of deleting attempts, which would destroy the evidence of what was sat
-- and scored.
--
-- ── WHAT IT DOES ────────────────────────────────────────────────────────────
--
--   1. public.quiz_attempt_grants — one row per decision to allow N more
--      attempts at one final exam for one learner: the reason, who, when. The
--      exam's budget becomes 3 + sum(extra_attempts). No attempt and no score
--      is ever touched. Nobody can update or truncate a row; browser roles
--      cannot read them; service_role may only read them.
--
--   2. public.admin_grant_quiz_attempts() — the ONE way to write a grant.
--      service_role only. It checks IN THE DATABASE that the actor is an active
--      platform administrator, that the quiz is a FINAL EXAM (course-scoped),
--      that the learner exists, that the count is 1 to 3 and that a reason is
--      given, and writes audit_log in the SAME transaction: a grant that cannot
--      be recorded does not happen. The very same decision sent twice within
--      five minutes (double click, retried request) is refused the second time,
--      because a grant cannot be taken back.
--
-- ── DELETION ────────────────────────────────────────────────────────────────
--
-- No app role holds DELETE. A grant disappears only with its learner's account
-- or its quiz, as the attempts do; the audit_log row stays. A BEFORE DELETE
-- trigger is deliberately NOT used: it would block the cascade too, and make an
-- account undeletable.
--
-- ── ROLLBACK (destroys the grants; their audit_log rows stay) ───────────────
--   begin;
--   drop function if exists public.admin_grant_quiz_attempts(uuid, uuid, integer, text, uuid, text, text, text);
--   drop table if exists public.quiz_attempt_grants;
--   drop function if exists public.quiz_attempt_grants_append_only();
--   notify pgrst, 'reload schema';
--   commit;
-- The application reads a missing table as "no grant": every final exam is back
-- to three attempts, as before the migration, whichever is deployed first.
-- ============================================================================

begin;

-- ══ 0. PREFLIGHT ═══════════════════════════════════════════════════════════
do $pre$
begin
  if to_regclass('public.quizzes') is null or to_regclass('public.profiles') is null
     or to_regclass('public.audit_log') is null or to_regclass('auth.users') is null then
    raise exception '072 preflight: quizzes, profiles, audit_log and auth.users must exist';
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
  if (select count(*) from information_schema.columns
       where table_schema = 'public' and table_name = 'audit_log'
         and column_name in ('event_type', 'actor_type', 'actor_id', 'actor_email', 'subject_user_id',
                             'method', 'outcome', 'reason', 'ip', 'user_agent', 'metadata')) <> 11 then
    raise exception '072 preflight: public.audit_log is missing a column';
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
  '072. Extra final-exam attempts granted by an administrator. Budget = 3 + sum(extra_attempts). Never rewritten; attempts and scores are never deleted.';

create index if not exists quiz_attempt_grants_user_quiz_idx
  on public.quiz_attempt_grants (user_id, quiz_id);
-- For the foreign key: deleting a quiz must not scan the table.
create index if not exists quiz_attempt_grants_quiz_idx
  on public.quiz_attempt_grants (quiz_id);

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
-- No policy: browser roles read nothing. service_role bypasses RLS and may only
-- SELECT; writes go through admin_grant_quiz_attempts() below.
revoke all on table public.quiz_attempt_grants from public, anon, authenticated, service_role;
grant select on table public.quiz_attempt_grants to service_role;


-- ══ 2. THE ONE WAY TO GRANT ═════════════════════════════════════════════════
create or replace function public.admin_grant_quiz_attempts(
  p_user_id     uuid,
  p_quiz_id     uuid,
  p_extra       integer,
  p_reason      text,
  p_actor_id    uuid,
  p_actor_email text,
  p_ip          text default null,
  p_user_agent  text default null
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_course uuid;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_id     uuid;
  v_total  integer;
begin
  if p_extra is null or p_extra < 1 or p_extra > 3 then
    raise exception 'attempt_grant_count_invalid' using errcode = '22023';
  end if;
  if length(v_reason) < 5 or length(v_reason) > 500 then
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

  -- One decision at a time for a learner and an exam, so that two copies of the
  -- same request cannot both find nothing.
  perform pg_advisory_xact_lock(hashtextextended('quiz_attempt_grants:' || p_user_id || ':' || p_quiz_id, 0));
  if exists (select 1 from public.quiz_attempt_grants
              where user_id = p_user_id and quiz_id = p_quiz_id and granted_by = p_actor_id
                and extra_attempts = p_extra and reason = v_reason
                and granted_at > now() - interval '5 minutes') then
    raise exception 'attempt_grant_duplicate' using errcode = '23505';
  end if;

  insert into public.quiz_attempt_grants (user_id, quiz_id, extra_attempts, reason, granted_by, granted_by_email)
  values (p_user_id, p_quiz_id, p_extra, v_reason, p_actor_id, nullif(btrim(coalesce(p_actor_email, '')), ''))
  returning id into v_id;

  select coalesce(sum(extra_attempts), 0)::integer into v_total
    from public.quiz_attempt_grants
   where user_id = p_user_id and quiz_id = p_quiz_id;

  -- Deliberately NOT guarded: a grant that cannot be recorded does not happen.
  insert into public.audit_log (event_type, actor_type, actor_id, actor_email, subject_user_id,
                                method, outcome, reason, ip, user_agent, metadata)
  values ('assessment.attempts_granted', 'admin', p_actor_id, nullif(btrim(coalesce(p_actor_email, '')), ''), p_user_id,
          'admin_panel', 'success', v_reason, left(p_ip, 64), left(p_user_agent, 256),
          jsonb_build_object('quizId', p_quiz_id, 'courseId', v_course, 'extraAttempts', p_extra,
                             'grantId', v_id, 'totalExtraAttempts', v_total));

  return jsonb_build_object('grantId', v_id, 'totalExtra', v_total);
end
$fn$;

comment on function public.admin_grant_quiz_attempts(uuid, uuid, integer, text, uuid, text, text, text) is
  '072. Allows one learner 1 to 3 more attempts at one final exam, for an active super_admin with a written reason, and writes audit_log in the same transaction. service_role only.';

revoke all on function public.admin_grant_quiz_attempts(uuid, uuid, integer, text, uuid, text, text, text)
  from public, anon, authenticated;
grant execute on function public.admin_grant_quiz_attempts(uuid, uuid, integer, text, uuid, text, text, text)
  to service_role;
revoke all on function public.quiz_attempt_grants_append_only() from public, anon, authenticated, service_role;


-- ══ 3. POSTFLIGHT ══════════════════════════════════════════════════════════
do $post$
declare
  v_fn   constant text := 'public.admin_grant_quiz_attempts(uuid, uuid, integer, text, uuid, text, text, text)';
  v_role text;
  v_priv text;
begin
  -- `if not exists` accepts a table of the same name and another shape.
  if (select string_agg(column_name, ',' order by column_name) from information_schema.columns
       where table_schema = 'public' and table_name = 'quiz_attempt_grants')
     is distinct from 'extra_attempts,granted_at,granted_by,granted_by_email,id,quiz_id,reason,user_id' then
    raise exception '072 postflight: quiz_attempt_grants does not have the expected columns';
  end if;
  foreach v_role in array array['anon', 'authenticated', 'service_role'] loop
    foreach v_priv in array array['insert', 'update', 'delete', 'truncate'] loop
      if has_table_privilege(v_role, 'public.quiz_attempt_grants', v_priv) then
        raise exception '072 postflight: % can % quiz_attempt_grants', v_role, v_priv;
      end if;
    end loop;
  end loop;
  if has_table_privilege('anon', 'public.quiz_attempt_grants', 'select')
     or has_table_privilege('authenticated', 'public.quiz_attempt_grants', 'select')
     or not has_table_privilege('service_role', 'public.quiz_attempt_grants', 'select') then
    raise exception '072 postflight: quiz_attempt_grants read privileges are wrong';
  end if;
  if has_function_privilege('anon', v_fn, 'execute') or has_function_privilege('authenticated', v_fn, 'execute')
     or not has_function_privilege('service_role', v_fn, 'execute') then
    raise exception '072 postflight: admin_grant_quiz_attempts execute privileges are wrong';
  end if;
  if (select count(*) from pg_trigger
       where not tgisinternal and tgenabled = 'O' and tgrelid = 'public.quiz_attempt_grants'::regclass
         and tgname in ('quiz_attempt_grants_no_update', 'quiz_attempt_grants_no_truncate')) <> 2 then
    raise exception '072 postflight: an append-only trigger is missing';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.quiz_attempt_grants'::regclass)
     or exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'quiz_attempt_grants') then
    raise exception '072 postflight: quiz_attempt_grants must have RLS enabled and no policy';
  end if;
end
$post$;

notify pgrst, 'reload schema';

commit;
