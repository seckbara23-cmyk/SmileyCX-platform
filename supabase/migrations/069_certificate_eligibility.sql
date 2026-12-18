-- ============================================================================
-- Migration 069 — CX-RAPID-09: certificate eligibility, enforced by the database.
--
-- Run as a SINGLE TRANSACTION. Forward-only. Writes no data row.
-- ⚠ NOT APPLIED AT AUTHORING TIME. Apply only with the owner's authorization,
--   and only AFTER the application release that issues certificates through the
--   server action is live (see OPERATOR STEP at the end).
--
-- ── WHY ─────────────────────────────────────────────────────────────────────
--
-- UAT CER-06 / QUI-13: a learner completed every lesson of a paid course by
-- skipping through the videos, sat no exam, and was issued a certificate. The
-- application asked for a final exam only when courses.requires_final_exam was
-- true, and that flag is false for every course. Separately, the RLS policy
-- certificates_insert_auth let any signed-in user INSERT a certificate row for
-- themselves straight through the API, with any course, number or date, and
-- the table had no uniqueness on (user_id, course_id).
--
-- ── THE RULE (identical to lib/certificates/eligibility.ts) ────────────────
--
-- A course offers a certificate when a final exam is attached to it: a quiz
-- whose course_id is set (022's single-parent CHECK makes that structural).
-- requires_final_exam is NOT consulted. A learner is eligible when ALL hold:
--
--   1. every lesson of the course is completed (lesson_progress.is_completed);
--   2. one attempt on the final exam scored at least max(80, passing_score) %,
--      judged on score / max_score — NOT on the stored `passed` flag, which was
--      written under whatever threshold applied at the time;
--   3. the learner currently has access, mirroring the entitlement seam
--      (verified e-mail, active account, an accessible entitlement; or a
--      super_admin, as in lib/auth/course-access.ts).
--
-- Formative quizzes (module- or lesson-scoped) never appear in the rule.
--
-- ── WHAT IT DOES ────────────────────────────────────────────────────────────
--
--   1. public.certificate_eligibility(user, course) — SECURITY DEFINER, returns
--      the verdict and its reasons as jsonb. service_role only.
--   2. A BEFORE INSERT trigger on public.certificates that REFUSES any new row
--      whose learner is not eligible (errcode P0001, certificate_not_eligible).
--      It fires on INSERT only: no existing certificate is read, changed,
--      revoked or deleted by this migration, compliant or not.
--   3. A unique index: at most ONE certificate with status 'valid' per
--      (user_id, course_id). Revoked, duplicate and pilot rows are not counted,
--      so a revoked certificate can be re-issued. If production already holds
--      two valid rows for one pair, the migration STOPS and changes nothing —
--      those rows are listed by the impact report and are the owner's call.
--   4. Drops the learner INSERT policies (certificates_insert_auth from 013,
--      certs_insert_own from 001) and revokes INSERT from anon and
--      authenticated. The application issues with the service role; nothing in
--      a browser may write a certificate.
--   5. public.admin_issue_certificate_override() — the ONE way to issue a
--      certificate the rule refuses. There is no such path in the application
--      today; this replaces the unrecorded SQL-editor insert with an explicit,
--      audited act: an active super_admin as actor, a written reason, one
--      certificate, an audit_log row in the same transaction. service_role only.
-- ============================================================================

begin;

-- ══ 0. PREFLIGHT ═══════════════════════════════════════════════════════════
do $pre$
begin
  if to_regclass('public.certificates') is null or to_regclass('public.quizzes') is null
     or to_regclass('public.quiz_attempts') is null or to_regclass('public.lesson_progress') is null
     or to_regclass('public.lessons') is null or to_regclass('public.modules') is null
     or to_regclass('public.entitlements') is null or to_regclass('public.profiles') is null
     or to_regclass('public.audit_log') is null or to_regclass('auth.users') is null then
    raise exception '069 preflight: a table the rule reads is missing';
  end if;
  if (select count(*) from information_schema.columns
       where table_schema = 'public' and table_name = 'certificates'
         and column_name in ('id', 'user_id', 'course_id', 'certificate_number', 'issued_at', 'status')) <> 6 then
    raise exception '069 preflight: public.certificates is missing a column (019 status?)';
  end if;
  if (select count(*) from information_schema.columns
       where table_schema = 'public' and table_name = 'quizzes'
         and column_name in ('id', 'course_id', 'module_id', 'lesson_id', 'passing_score', 'created_at')) <> 6 then
    raise exception '069 preflight: public.quizzes is missing a column (022 course_id?)';
  end if;
  if to_regprocedure('public.entitlement_accessible(text, timestamptz, timestamptz, timestamptz)') is null then
    raise exception '069 preflight: public.entitlement_accessible() (037) is missing';
  end if;
  -- The uniqueness guard must not be bought by touching data. Two valid rows for
  -- one pair are an owner decision, never this migration's.
  if exists (select 1 from public.certificates where status = 'valid'
              group by user_id, course_id having count(*) > 1) then
    raise exception '069 preflight: some learners hold two valid certificates for one course; resolve them first (see the certificate impact report). Nothing was changed.';
  end if;
end
$pre$;


-- ══ 1. THE RULE ════════════════════════════════════════════════════════════
create or replace function public.certificate_eligibility(p_user_id uuid, p_course_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $fn$
declare
  v_exam      uuid;
  v_pass      integer;
  v_threshold integer;
  v_total     integer;
  v_done      integer;
  v_best      numeric;
  v_met       boolean;
  v_access    boolean;
  v_reasons   text[] := '{}';
begin
  if p_user_id is null or p_course_id is null then
    return jsonb_build_object('eligible', false, 'reasons', jsonb_build_array('no_certificate_offer'));
  end if;

  -- The final exam: course-scoped, the same one the exam page serves.
  select q.id, q.passing_score into v_exam, v_pass
    from public.quizzes q
   where q.course_id = p_course_id
   order by q.created_at asc, q.id asc
   limit 1;

  if v_exam is null then
    return jsonb_build_object('eligible', false, 'reasons', jsonb_build_array('no_certificate_offer'),
                              'offers_certificate', false);
  end if;

  v_threshold := least(100, greatest(80, coalesce(v_pass, 0)));

  -- 3. Access, mirroring lib/auth/course-access.ts for THIS learner.
  v_access :=
    exists (select 1 from public.profiles p where p.id = p_user_id and p.platform_role = 'super_admin')
    or (
      exists (select 1 from auth.users u where u.id = p_user_id and u.email_confirmed_at is not null)
      and coalesce((select p.account_status from public.profiles p where p.id = p_user_id), 'active') = 'active'
      and exists (
        select 1 from public.entitlements e
         where e.user_id = p_user_id and e.course_id = p_course_id
           and public.entitlement_accessible(e.status, e.starts_at, e.expires_at, e.revoked_at))
    );
  if not v_access then
    v_reasons := v_reasons || 'no_access'::text;
  end if;

  -- 1. Every lesson, counted once.
  select count(*) into v_total
    from public.lessons l join public.modules m on m.id = l.module_id
   where m.course_id = p_course_id;
  select count(distinct lp.lesson_id) into v_done
    from public.lesson_progress lp
    join public.lessons l on l.id = lp.lesson_id
    join public.modules m on m.id = l.module_id
   where m.course_id = p_course_id and lp.user_id = p_user_id and lp.is_completed;
  if v_total = 0 or v_done < v_total then
    v_reasons := v_reasons || 'lessons_incomplete'::text;
  end if;

  -- 2. The best attempt, judged on its score against today's threshold.
  select max(qa.score::numeric * 100 / qa.max_score),
         bool_or(qa.score::numeric * 100 >= v_threshold::numeric * qa.max_score)
    into v_best, v_met
    from public.quiz_attempts qa
   where qa.user_id = p_user_id and qa.quiz_id = v_exam
     and qa.max_score > 0 and qa.score >= 0;
  if not coalesce(v_met, false) then
    v_reasons := v_reasons || (case when v_best is null then 'final_exam_not_attempted'
                                    else 'final_exam_below_threshold' end);
  end if;

  return jsonb_build_object(
    'eligible',           cardinality(v_reasons) = 0,
    'reasons',            to_jsonb(v_reasons),
    'offers_certificate', true,
    'exam_quiz_id',       v_exam,
    'threshold',          v_threshold,
    'best_percent',       v_best,
    'total_lessons',      v_total,
    'completed_lessons',  v_done);
end
$fn$;

comment on function public.certificate_eligibility(uuid, uuid) is
  'CX-RAPID-09 (069). The certificate rule: a final exam exists, every lesson completed, best final-exam score >= max(80, passing_score), current access. Same rule as lib/certificates/eligibility.ts. requires_final_exam is not consulted.';


-- ══ 2. THE GUARD: no new certificate without the rule ════════════════════
create or replace function public.certificates_enforce_eligibility()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $fn$
declare
  v jsonb;
begin
  -- The audited override confirms exactly one (learner, course) pair for the
  -- statement it runs; see admin_issue_certificate_override().
  if current_setting('xp.certificate_override', true) is not distinct from
       (new.user_id::text || ':' || new.course_id::text) then
    return new;
  end if;

  v := public.certificate_eligibility(new.user_id, new.course_id);
  if coalesce((v ->> 'eligible')::boolean, false) then
    return new;
  end if;

  raise exception 'certificate_not_eligible'
    using errcode = 'P0001',
          detail  = coalesce(v ->> 'reasons', '[]'),
          hint    = 'A certificate requires every lesson, the final exam at 80 % or more, and current access.';
end
$fn$;

drop trigger if exists certificates_enforce_eligibility on public.certificates;
create trigger certificates_enforce_eligibility
  before insert on public.certificates
  for each row execute function public.certificates_enforce_eligibility();


-- ══ 3. ONE VALID CERTIFICATE PER LEARNER AND COURSE ═══════════════════════
create unique index if not exists certificates_one_valid_per_learner_course
  on public.certificates (user_id, course_id)
  where status = 'valid';


-- ══ 4. NOTHING IN A BROWSER WRITES A CERTIFICATE ══════════════════════════
alter table public.certificates enable row level security;
drop policy if exists "certificates_insert_auth" on public.certificates;
drop policy if exists "certs_insert_own"         on public.certificates;
revoke insert on table public.certificates from anon, authenticated;


-- ══ 5. THE ONE AUDITED OVERRIDE ═══════════════════════════════════════════
create or replace function public.admin_issue_certificate_override(
  p_user_id     uuid,
  p_course_id   uuid,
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
  v_id      uuid;
  v_number  text;
  v_verdict jsonb;
  v_try     integer := 0;
begin
  if p_reason is null or length(btrim(p_reason)) < 10 or length(p_reason) > 500 then
    raise exception 'certificate_override_reason_required' using errcode = '22023';
  end if;
  if p_actor_id is null or not exists (
       select 1 from public.profiles
        where id = p_actor_id and platform_role = 'super_admin' and account_status = 'active') then
    raise exception 'certificate_override_actor_not_admin' using errcode = '42501';
  end if;
  if not exists (select 1 from public.profiles where id = p_user_id)
     or not exists (select 1 from public.courses where id = p_course_id) then
    raise exception 'certificate_override_target_not_found' using errcode = 'P0002';
  end if;
  if exists (select 1 from public.certificates
              where user_id = p_user_id and course_id = p_course_id and status = 'valid') then
    raise exception 'certificate_override_already_issued' using errcode = '23505';
  end if;

  v_verdict := public.certificate_eligibility(p_user_id, p_course_id);

  perform set_config('xp.certificate_override', p_user_id::text || ':' || p_course_id::text, true);
  loop
    v_try := v_try + 1;
    v_number := 'XPC-' || to_char(now(), 'YYYY') || '-' || (100000 + floor(random() * 900000))::int::text;
    begin
      insert into public.certificates (user_id, course_id, certificate_number, status)
      values (p_user_id, p_course_id, v_number, 'valid')
      returning id into v_id;
      exit;
    exception when unique_violation then
      if v_try >= 5 then raise; end if;
    end;
  end loop;
  perform set_config('xp.certificate_override', '', true);

  -- Deliberately NOT guarded: an override that cannot be recorded does not happen.
  insert into public.audit_log (event_type, actor_type, actor_id, actor_email, subject_user_id,
                                method, outcome, reason, metadata)
  values ('certificate.admin_override_issued', 'admin', p_actor_id, nullif(p_actor_email, ''), p_user_id,
          'sql_override', 'success', btrim(p_reason),
          jsonb_build_object('course_id', p_course_id, 'certificate_id', v_id,
                             'certificate_number', v_number, 'eligibility_at_issue', v_verdict,
                             'db_session_user', session_user::text));

  return jsonb_build_object('certificate_id', v_id, 'certificate_number', v_number,
                            'eligibility_at_issue', v_verdict);
end
$fn$;

comment on function public.admin_issue_certificate_override(uuid, uuid, text, uuid, text) is
  'CX-RAPID-09 (069). Issues ONE certificate the rule refuses, for an active super_admin with a written reason, and writes audit_log in the same transaction. service_role only.';


-- ══ 6. PRIVILEGES ══════════════════════════════════════════════════════════
revoke all on function public.certificate_eligibility(uuid, uuid) from public, anon, authenticated;
grant execute on function public.certificate_eligibility(uuid, uuid) to service_role;
revoke all on function public.certificates_enforce_eligibility() from public, anon, authenticated, service_role;
revoke all on function public.admin_issue_certificate_override(uuid, uuid, text, uuid, text)
  from public, anon, authenticated;
grant execute on function public.admin_issue_certificate_override(uuid, uuid, text, uuid, text) to service_role;


-- ══ 7. POSTFLIGHT ══════════════════════════════════════════════════════════
do $post$
begin
  if not exists (select 1 from pg_trigger where not tgisinternal
                  and tgrelid = 'public.certificates'::regclass
                  and tgname = 'certificates_enforce_eligibility') then
    raise exception '069 postflight: the eligibility trigger is missing';
  end if;
  if to_regclass('public.certificates_one_valid_per_learner_course') is null then
    raise exception '069 postflight: the one-valid-certificate index is missing';
  end if;
  if has_function_privilege('anon', 'public.certificate_eligibility(uuid, uuid)', 'execute')
     or has_function_privilege('authenticated', 'public.certificate_eligibility(uuid, uuid)', 'execute')
     or has_function_privilege('anon', 'public.admin_issue_certificate_override(uuid, uuid, text, uuid, text)', 'execute')
     or has_function_privilege('authenticated', 'public.admin_issue_certificate_override(uuid, uuid, text, uuid, text)', 'execute') then
    raise exception '069 postflight: a browser role can execute a certificate function';
  end if;
  if has_table_privilege('anon', 'public.certificates', 'insert')
     or has_table_privilege('authenticated', 'public.certificates', 'insert') then
    raise exception '069 postflight: a browser role can still insert certificates';
  end if;
  if exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'certificates'
              and policyname in ('certificates_insert_auth', 'certs_insert_own')) then
    raise exception '069 postflight: a learner insert policy survived';
  end if;
end
$post$;

commit;

-- ============================================================================
-- OPERATOR STEP (requires owner authorization)
--
--   1. Deploy the application release that issues certificates through the
--      server action (service role). The previous release inserted with the
--      learner's own client; once this migration runs, that insert is refused,
--      so applying 069 under the old release would stop all issuance.
--   2. Run the read-only impact report (certificate numbers and course codes
--      only). It must show no pair with two valid certificates, or step 3 stops.
--   3. Apply THIS migration. It changes no existing certificate.
--
--   Issuing a certificate the rule refuses (owner decision, one at a time):
--     select public.admin_issue_certificate_override(
--       '<learner uuid>', '<course uuid>', '<reason, 10+ characters>',
--       '<active super_admin uuid>', '<admin e-mail>');
--
-- ROLLBACK
--
--   begin;
--   drop trigger if exists certificates_enforce_eligibility on public.certificates;
--   drop function if exists public.certificates_enforce_eligibility();
--   drop function if exists public.admin_issue_certificate_override(uuid, uuid, text, uuid, text);
--   drop function if exists public.certificate_eligibility(uuid, uuid);
--   drop index if exists public.certificates_one_valid_per_learner_course;
--   grant insert on table public.certificates to authenticated;
--   create policy "certificates_insert_auth" on public.certificates
--     for insert with check (user_id = auth.uid());
--   commit;
--
--   The rollback restores the learner insert path that CER-06 exploited; the
--   application keeps enforcing the rule server-side either way.
-- ============================================================================
