/**
 * « Not migrated yet » versus « something is wrong ».
 *
 * A feature whose table or function comes with a pending migration must work
 * without it, and ONLY for that reason: any other error still has to reach the
 * caller, because a broken database must never read as « feature off ».
 *
 *   42P01     undefined_table      42883     undefined_function   (PostgreSQL)
 *   PGRST205  table not found      PGRST202  function not found   (PostgREST)
 */
const MISSING = new Set(['42P01', '42883', 'PGRST205', 'PGRST202'])

export function isMissingObject(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' && MISSING.has(code)
}
