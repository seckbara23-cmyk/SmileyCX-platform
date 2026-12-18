-- ============================================================================
-- Migration 070 — CX-RAPID-09 LMS: lesson opens (the resume point).
--
-- Run as a SINGLE TRANSACTION. Forward-only. Writes no data row.
-- ⚠ NOT APPLIED AT AUTHORING TIME. Apply only with the owner's authorization.
--
-- ── WHY ─────────────────────────────────────────────────────────────────────
--
-- Nothing recorded where a learner left off. "Continuer" could only guess from
-- completed lessons, and guessed from rows read in no particular order, so it
-- sent learners to lessons they had never opened (UAT S2-17). This table is the
-- record of what a learner opened and where they paused.
--
-- ── WHAT IT DOES ────────────────────────────────────────────────────────────
--
--   1. public.lesson_opens — one row per (learner, lesson): when it was first
--      and last opened, and the last saved video position. Its shape is a
--      contract shared with the B2B and ADMIN workstreams:
--        first opening of a course = min(first_opened_at) for (user, course)
--        resume point             = the row with the latest last_opened_at
--
--   2. RLS. A learner may READ their own rows. No browser role may write:
--      there is no insert, update or delete grant or policy for anon or
--      authenticated. service_role may read and write (B2B and ADMIN read
--      through the service-role server client).
--
--   3. public.record_lesson_open(lesson, position) — the ONLY write path for a
--      learner. SECURITY DEFINER. It takes the learner from auth.uid(), never
--      from an argument, derives the course from the lesson, and checks
--      public.has_course_access() — the existing access seam — before writing.
--      Refused calls write nothing and return null.
--        position null     -> an OPENING: bumps last_opened_at, keeps the
--                             saved position (an opening never resets it).
--        position not null -> a POSITION save: updates the position only, so a
--                             late save from the previous lesson can never move
--                             the resume point backwards.
--      It returns the position saved BEFORE the call (0 for a first opening),
--      which the player uses to resume.
--
-- It touches no existing table, policy or function, and lesson completion
-- (lesson_progress) is not read or written here: opening a lesson never
-- changes progress.
--
-- ── ROLLBACK ────────────────────────────────────────────────────────────────
--   begin;
--   drop function if exists public.record_lesson_open(uuid, integer);
--   drop table if exists public.lesson_opens;
--   commit;
-- The application treats a missing table or function as "no opening known".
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
  user_id               uuid not null references auth.users(id) on delete cascade,
  lesson_id             uuid not null references public.lessons(id) on delete cascade,
  course_id             uuid not null references public.courses(id) on delete cascade,
  first_opened_at       timestamptz not null default now(),
  last_opened_at        timestamptz not null default now(),
  last_position_seconds integer not null default 0 check (last_position_seconds >= 0),
  primary key (user_id, lesson_id)
);

comment on table public.lesson_opens is
  'CX-RAPID-09/070. What each learner opened and where they paused. Resume = latest last_opened_at per (user, course). Learner writes only through record_lesson_open().';

-- Resume and "first opening" are both per (user, course).
create index if not exists lesson_opens_user_course_idx
  on public.lesson_opens (user_id, course_id, last_opened_at desc);
-- B2B / ADMIN read per course; cascades from lessons need lesson_id.
create index if not exists lesson_opens_course_idx on public.lesson_opens (course_id);
create index if not exists lesson_opens_lesson_idx on public.lesson_opens (lesson_id);


-- ══ 2. ACCESS ══════════════════════════════════════════════════════════════
alter table public.lesson_opens enable row level security;

revoke all on table public.lesson_opens from public, anon, authenticated, service_role;
grant select on table public.lesson_opens to authenticated;
grant select, insert, update, delete on table public.lesson_opens to service_role;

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
set search_path = public
as $fn$
declare
  v_user   uuid := auth.uid();
  v_course uuid;
  v_prev   integer;
  v_pos    integer;
begin
  if v_user is null or p_lesson_id is null then
    return null;
  end if;

  v_course := public.course_of_lesson(p_lesson_id);
  if v_course is null or not public.has_course_access(v_course) then
    return null;
  end if;

  select o.last_position_seconds into v_prev
    from public.lesson_opens o
   where o.user_id = v_user and o.lesson_id = p_lesson_id;

  if p_position_seconds is null then
    insert into public.lesson_opens as o (user_id, lesson_id, course_id)
    values (v_user, p_lesson_id, v_course)
    on conflict (user_id, lesson_id) do update
      set last_opened_at = now(),
          course_id      = excluded.course_id;
  else
    -- Clamp rather than refuse: a player reporting a negative or absurd time
    -- is a client bug, and losing the open over it would be worse.
    v_pos := least(greatest(p_position_seconds, 0), 86400);
    insert into public.lesson_opens as o (user_id, lesson_id, course_id, last_position_seconds)
    values (v_user, p_lesson_id, v_course, v_pos)
    on conflict (user_id, lesson_id) do update
      set last_position_seconds = excluded.last_position_seconds;
  end if;

  return coalesce(v_prev, 0);
end
$fn$;

comment on function public.record_lesson_open(uuid, integer) is
  'CX-RAPID-09/070. Records an opening (position null) or a position save for auth.uid(), only when has_course_access() admits the lesson''s course. Returns the position saved before the call, or null when refused.';

revoke all on function public.record_lesson_open(uuid, integer) from public, anon, authenticated, service_role;
grant execute on function public.record_lesson_open(uuid, integer) to authenticated;


-- ══ 4. POSTFLIGHT ══════════════════════════════════════════════════════════
do $post$
begin
  if not (select relrowsecurity from pg_class where oid = 'public.lesson_opens'::regclass) then
    raise exception '070 postflight: RLS is not enabled on lesson_opens';
  end if;
  if has_table_privilege('anon', 'public.lesson_opens', 'select')
     or has_table_privilege('anon', 'public.lesson_opens', 'insert')
     or has_table_privilege('authenticated', 'public.lesson_opens', 'insert')
     or has_table_privilege('authenticated', 'public.lesson_opens', 'update')
     or has_table_privilege('authenticated', 'public.lesson_opens', 'delete') then
    raise exception '070 postflight: a browser role can write or anon can read lesson_opens';
  end if;
  if has_function_privilege('anon', 'public.record_lesson_open(uuid, integer)', 'execute')
     or not has_function_privilege('authenticated', 'public.record_lesson_open(uuid, integer)', 'execute') then
    raise exception '070 postflight: record_lesson_open execute grants are wrong';
  end if;
end
$post$;

commit;
