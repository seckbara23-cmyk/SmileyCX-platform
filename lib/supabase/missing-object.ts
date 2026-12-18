/**
 * "Not migrated yet" versus "something is wrong" — CX-RAPID-09.
 *
 * Several features read a table or call a function that a pending migration
 * creates. While that migration is not applied the feature must degrade, not
 * crash, and it must degrade ONLY for that reason: any other error still has to
 * reach the caller, because a broken database must never read as "feature off".
 *
 * PostgREST reports a missing table as PGRST205 (schema cache) and a missing
 * function as PGRST202; a direct Postgres error says 42P01 / 42883.
 *
 * Dependency-free so server modules and tests can share it.
 */

interface ErrorLike {
  code?: unknown
  message?: unknown
}

function parts(error: unknown): { code: string; message: string } {
  if (!error || typeof error !== 'object') return { code: '', message: '' }
  const e = error as ErrorLike
  return {
    code: typeof e.code === 'string' ? e.code : '',
    message: typeof e.message === 'string' ? e.message : '',
  }
}

/** True when the error says the TABLE (or view) does not exist. */
export function isMissingRelation(error: unknown): boolean {
  const { code, message } = parts(error)
  if (code === 'PGRST205' || code === '42P01') return true
  return /could not find the table|relation "[^"]+" does not exist/i.test(message)
}

/** True when the error says the FUNCTION does not exist. */
export function isMissingFunction(error: unknown): boolean {
  const { code, message } = parts(error)
  if (code === 'PGRST202' || code === '42883') return true
  return /could not find the function/i.test(message)
}
