import 'server-only'
import { createHmac } from 'node:crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { createLogger } from '@/lib/logger'

const log = createLogger('payments/sweep-lease')

/**
 * One reconciliation sweep at a time — CX-BICTORYS-04.
 *
 * Vercel Cron is best effort: it can start a run while the previous one is still going,
 * and can deliver the same run twice. Two runs at once cannot complete a payment twice
 * (`complete_payment()` holds the payment's row lock), but they would ask the provider
 * the same questions and could e-mail the same alert twice.
 *
 * The lease is one row taken with `check_rate_limit()` (migration 011), a single atomic
 * INSERT … ON CONFLICT: of any number of callers, one gets it. It is never given back. It
 * expires, so a run that dies cannot block the next, and it outlives the longest a run may
 * last (`maxDuration` of the route), so a running sweep always holds it.
 *
 * `rateLimitDb()` is not used because it lets the caller through when the database cannot
 * answer. A lease nobody could confirm is not held.
 */

/** Longer than the route's `maxDuration` (300 s), shorter than the hour between runs. */
export const SWEEP_LEASE_MS = 10 * 60 * 1000

/**
 * The commercial integrity check e-mails the owners what changed over its last 26 hours, so
 * it stays daily while the sweep is hourly. Half an hour short of a day, so that the run at
 * the same time tomorrow finds it free; if that run is missed, the next one takes it.
 */
export const DAILY_CHECK_LEASE_MS = 23.5 * 60 * 60 * 1000

export type LeaseName = 'payment-sweep' | 'commercial-integrity'
export type LeaseOutcome = 'acquired' | 'held' | 'unavailable'

/** The key is derived from CRON_SECRET, so that only the scheduled route can name it. */
export function leaseKey(name: LeaseName, secret: string): string {
  return `lease:${name}:${createHmac('sha256', secret).update(`lease:${name}`, 'utf8').digest('hex')}`
}

export async function takeLease(name: LeaseName, secret: string, durationMs: number): Promise<LeaseOutcome> {
  try {
    const { data, error } = await createAdminClient().rpc('check_rate_limit', {
      p_key: leaseKey(name, secret),
      p_limit: 1,
      p_window_ms: durationMs,
    })
    const success = (data as { success?: unknown } | null)?.success
    if (error || typeof success !== 'boolean') {
      log.error({ lease: name }, 'the lease could not be read')
      return 'unavailable'
    }
    return success ? 'acquired' : 'held'
  } catch {
    log.error({ lease: name }, 'taking the lease threw')
    return 'unavailable'
  }
}
