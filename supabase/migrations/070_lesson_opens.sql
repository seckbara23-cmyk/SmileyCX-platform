-- ============================================================================
-- Migration 070 — lesson opens: what a learner opened, and where they paused.
--
-- Run as a SINGLE TRANSACTION. Additive: one table, one function. Writes no
-- data row and changes no existing table, policy or function.
-- ⚠ NOT APPLIED AT AUTHORING TIME. Apply only with the owner's authorization.
-- It depends on nothing after 037, so it may be applied after a later number.
--
-- ── WHY ─────────────────────────────────────────────────────────────────────
--
-- Nothing recorded where a learner left off, so « Continuer » could only guess
-- from completed lessons, and support could not say when a course was first
-- opened. This table is that record. Opening a lesson is not completing it:
-- lesson_progress is neither read nor written here.
--
-- ── WHAT IT DOES ────────────────────────────────────────────────────────────
--
--   1. public.lesson_opens — one row per (learner, lesson).
--        first opening of a course = min(first_opened_at) for (user, course)
--        resume point             = the row with the latest last_opened_at
--
--   2. Privileges. A learner may READ their own rows. NO role an application
--      uses may write the table directly: not anon, not authenticated, and not
--      service_role either, because the first opening is evidence.
--
--   3. public.record_lesson_open(lesson, position) — the only write path.
--      SECURITY DEFINER, for a signed-in learner and their own row only: the
--      learner is auth.uid(), never an argument; the course is derived from the
--      lesson; and public.has_course_access(), the existing seam, must agree.
--      A refused call writes nothing and returns null.
--        position null     → an OPENING: moves last_opened_at, keeps the
--                            saved position.
--        position not null → a POSITION save: moves the position only, so a
--                            late save from the lesson just left cannot move
--                            the resume point backwards.
--      first_opened_at is never changed by either. It returns the position
--      saved BEFORE the call (0 for a first opening).
--
-- ── PERSONAL DATA ───────────────────────────────────────────────────────────
--
-- The rows go with the account (FK cascade on auth.users).
--
-- ── ROLLBACK (destroys the recorded openings) ───────────────────────────────
--   begin;
--   drop function if exists public.record_lesson_open(uuid, integer);
--   drop table if exists public.lesson_opens;
--   notify pgrst, 'reload schema';
--   commit;
-- The application reads a missing table or function as "no opening known": it
-- behaves as before the migration, whichever is deployed first.
-- ============================================================================

begin;

-- ══ 0. PREFLIGHT ═══════════════════════════════════════════════════════════
do $pre$
begin
  if to_regclass('public.lessons') is null or to_regclass('public.courses') is null
     or to_regclass('auth.users') is null then
    raise exception '070 preflight: auth.users, public.lessons and public.courses must exist';
  end if;
  if to_regprocedure('public.has_course_access(uuid)') is null
     or to_regprocedure('public.course_of_lesson(uuid)') is null then
    raise exception '070 preflight: has_course_access(uuid) and course_of_lesson(uuid) must exist';
  end if;
end
$pre$;


-- ══ 1. THE TABLE ═══════════════════════════════════════════════════════════
create table if not exists public.lesson_opens (
  user_id               uuid        not null references auth.users(id) on delete cascade,
  lesson_id             uuid        not null references public.lessons(id) on delete cascade,
  course_id             uuid        not null references public.courses(id) on delete cascade,
  first_opened_at       timestamptz not null default now(),
  last_opened_at        timestamptz not null default now(),
  last_position_seconds integer     not null default 0 check (last_position_seconds >= 0),
  primary key (user_id, lesson_id)
);

comment on table public.lesson_opens is
  '070. What each learner opened and where they paused. Resume = latest last_opened_at per (user, course). Written only by record_lesson_open().';

-- Every read is by learner, which the primary key serves. These two are for the
-- foreign keys: without them, deleting a lesson or a course scans the table.
create index if not exists lesson_opens_lesson_idx on public.lesson_opens (lesson_id);
create index if not exists lesson_opens_course_idx on public.lesson_opens (course_id);


-- ══ 2. ACCESS ══════════════════════════════════════════════════════════════
alter table public.lesson_opens enable row level security;

revoke all on table public.lesson_opens from public, anon, authenticated, service_role;
grant select on table public.lesson_opens to authenticated, service_role;

drop policy if exists "lesson_opens_select_own" on public.lesson_opens;
create policy "lesson_opens_select_own" on public.lesson_opens
  for select to authenticated
  using (user_id = auth.uid());


-- ══ 3. THE WRITE PATH ══════════════════════════════════════════════════════
create or replace function public.record_lesson_open(
  p_lesson_id        uuid,
  p_position_seconds integer default null
)
returns integer
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_user   uuid := auth.uid();
  v_course uuid;
  v_prev   integer;
begin
  if v_user is null or p_lesson_id is null then
    return null;
  end if;

  v_course := public.course_of_lesson(p_lesson_id);
  if v_course is null or not coalesce(public.has_course_access(v_course), false) then
    return null;
  end if;

  select o.last_position_seconds into v_prev
    from public.lesson_opens o
   where o.user_id = v_user and o.lesson_id = p_lesson_id;

  if p_position_seconds is null then
    insert into public.lesson_opens (user_id, lesson_id, course_id)
    values (v_user, p_lesson_id, v_course)
    on conflict (user_id, lesson_id) do update
      set last_opened_at = now(),
          course_id      = excluded.course_id;
  else
    -- Clamped to a day rather than refused: an absurd time is a player's bug,
    -- and losing the record over it would be worse.
    insert into public.lesson_opens (user_id, lesson_id, course_id, last_position_seconds)
    values (v_user, p_lesson_id, v_course, least(greatest(p_position_seconds, 0), 86400))
    on conflict (user_id, lesson_id) do update
      set last_position_seconds = excluded.last_position_seconds;
  end if;

  return coalesce(v_prev, 0);
end
$fn$;

comment on function public.record_lesson_open(uuid, integer) is
  '070. Records an opening (position null) or a position save for auth.uid(), only when has_course_access() admits the lesson''s course. Returns the position saved before the call, or null when refused.';

revoke all on function public.record_lesson_open(uuid, integer) from public, anon, authenticated, service_role;
grant execute on function public.record_lesson_open(uuid, integer) to authenticated;


-- ══ 4. POSTFLIGHT ══════════════════════════════════════════════════════════
do $post$
declare
  v_role text;
  v_priv text;
begin
  -- `if not exists` accepts a table of the same name and another shape.
  if (select string_agg(column_name, ',' order by column_name) from information_schema.columns
       where table_schema = 'public' and table_name = 'lesson_opens')
     is distinct from 'course_id,first_opened_at,last_opened_at,last_position_seconds,lesson_id,user_id' then
    raise exception '070 postflight: lesson_opens does not have the expected columns';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.lesson_opens'::regclass) then
    raise exception '070 postflight: RLS is not enabled on lesson_opens';
  end if;
  if (select string_agg(policyname || ':' || cmd, ',') from pg_policies
       where schemaname = 'public' and tablename = 'lesson_opens')
     is distinct from 'lesson_opens_select_own:SELECT' then
    raise exception '070 postflight: lesson_opens must have exactly its one read policy';
  end if;
  foreach v_role in array array['anon', 'authenticated', 'service_role'] loop
    foreach v_priv in array array['insert', 'update', 'delete', 'truncate'] loop
      if has_table_privilege(v_role, 'public.lesson_opens', v_priv) then
        raise exception '070 postflight: % can % lesson_opens', v_role, v_priv;
      end if;
    end loop;
  end loop;
  if has_table_privilege('anon', 'public.lesson_opens', 'select')
     or not has_table_privilege('authenticated', 'public.lesson_opens', 'select')
     or not has_table_privilege('service_role', 'public.lesson_opens', 'select') then
    raise exception '070 postflight: lesson_opens read privileges are wrong';
  end if;
  if has_function_privilege('anon', 'public.record_lesson_open(uuid, integer)', 'execute')
     or not has_function_privilege('authenticated', 'public.record_lesson_open(uuid, integer)', 'execute') then
    raise exception '070 postflight: record_lesson_open execute privileges are wrong';
  end if;
end
$post$;

notify pgrst, 'reload schema';

commit;
