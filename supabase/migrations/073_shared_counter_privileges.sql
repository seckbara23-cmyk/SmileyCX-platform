-- ============================================================================
-- Migration 073: the shared request counter belongs to the server role.
--
-- Run as a SINGLE TRANSACTION. PRIVILEGES ONLY: no row, column, policy or
-- function body changes. Running it twice does nothing more.
-- ⚠ NOT APPLIED AT AUTHORING TIME. Apply only with the owner's authorization.
--
-- Every caller of check_rate_limit() is server code using service_role
-- (lib/rate-limit.ts, lib/payments/sweep-lease.ts). This states it in the
-- database: 011 left the function and its table with the default privileges.
--
-- The application lets a request through when the counter cannot answer, and the
-- payment sweep refuses to run. So section 3 refuses to commit if service_role
-- would lose access.
--
-- Independent of 068 to 072: it can be applied before or after them.
-- ============================================================================

begin;

-- ══ 1. PREFLIGHT ═══════════════════════════════════════════════════════════
do $pre$
begin
  if to_regprocedure('public.check_rate_limit(text, integer, bigint)') is null
     or to_regclass('public.rate_limits') is null then
    raise exception '073 preflight: the objects of migration 011 must exist';
  end if;
  if (select count(*) from pg_proc
       where pronamespace = 'public'::regnamespace and proname = 'check_rate_limit') <> 1 then
    raise exception '073 preflight: check_rate_limit has more than one signature';
  end if;
end
$pre$;

-- ══ 2. PRIVILEGES ══════════════════════════════════════════════════════════
revoke all on function public.check_rate_limit(text, integer, bigint) from public, anon, authenticated;
grant execute on function public.check_rate_limit(text, integer, bigint) to service_role;
revoke all on table public.rate_limits from public, anon, authenticated;

-- ══ 3. POSTFLIGHT ══════════════════════════════════════════════════════════
do $post$
declare
  v_role text;
  v_priv text;
begin
  foreach v_role in array array['anon', 'authenticated'] loop
    if has_function_privilege(v_role, 'public.check_rate_limit(text, integer, bigint)', 'execute') then
      raise exception '073 postflight: % can still execute check_rate_limit', v_role;
    end if;
    foreach v_priv in array array['select', 'insert', 'update', 'delete', 'truncate', 'references', 'trigger'] loop
      if has_table_privilege(v_role, 'public.rate_limits', v_priv) then
        raise exception '073 postflight: % still holds % on rate_limits', v_role, v_priv;
      end if;
    end loop;
  end loop;
  if not has_function_privilege('service_role', 'public.check_rate_limit(text, integer, bigint)', 'execute') then
    raise exception '073 postflight: service_role cannot execute check_rate_limit';
  end if;
  if not (select relrowsecurity from pg_class where oid = 'public.rate_limits'::regclass) then
    raise exception '073 postflight: row level security is off on rate_limits';
  end if;
end
$post$;

commit;

-- ── ROLLBACK ───────────────────────────────────────────────────────────────
-- None is needed by any version of the application: every caller uses service_role.
-- If one ever were, write a new migration that names the role and says why.
