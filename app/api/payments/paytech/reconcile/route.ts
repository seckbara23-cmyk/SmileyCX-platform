import { NextResponse } from 'next/server'
import { createHash, timingSafeEqual } from 'node:crypto'
import { createAdminClient } from '@/lib/supabase/admin'
import { bictorysProcessingAvailability, paytechProcessingAvailability } from '@/lib/payments/providers'
import { paymentDatabaseAuthority } from '@/lib/payments/payment-database-guard'
import { attemptsClosedByAPerson, closeUnopenedAttempt } from '@/lib/payments/payment-completion'
import { escalateStaleWatching, recordSweepFinished, sendPendingExceptionAlerts } from '@/lib/payments/payment-exceptions'
import { PAYTECH_SETTLEMENT_CONTRACT } from '@/lib/payments/paytech-settlement-contract'
import { BICTORYS_SETTLEMENT_CONTRACT } from '@/lib/payments/bictorys/settlement-contract'
import { reconcileStoredPayment } from '@/lib/payments/bictorys/reconcile'
import {
  PAYTECH_PAYMENT_COLUMNS,
  type PaytechPaymentRow,
} from '@/lib/payments/paytech-reconcile'
import { createLogger } from '@/lib/logger'
import { checkCommercialIntegrity } from '@/lib/catalogue/commercial-integrity'
import { DAILY_CHECK_LEASE_MS, SWEEP_LEASE_MS, takeLease } from '@/lib/payments/sweep-lease'

/**
 * Payment reconciliation sweep — XP-PAYTECH-04 (XP-PAYTECH-READY-01 P2), for every
 * provider since CX-BICTORYS-02. The path is historical.
 *
 * `GET /api/payments/paytech/reconcile`, called by Vercel Cron every hour (`vercel.json`).
 * Hourly because it is the only automatic recovery of a lost notification: Bictorys tries
 * three times within about seven seconds, then never again. A payment whose notification
 * was lost is settled at the first run after its first 15 minutes.
 *
 * Before this existed, a payment whose notification was lost, refused or
 * acknowledged before it could be resolved stayed `processing` forever with the
 * money taken. The sweep asks PayTech about opened attempts that have been in
 * flight longer than `STALE_AFTER_MS`, a bounded number per run, through the same
 * procedure the IPN uses, and closes intents that were never opened.
 *
 * ── AUTHENTICATION ────────────────────────────────────────────────────────
 *
 * Vercel sends `Authorization: Bearer $CRON_SECRET` when CRON_SECRET is set.
 * Without CRON_SECRET this route refuses everything (503): an unauthenticated
 * sweep would let anyone make us call the provider. The comparison is constant
 * time over SHA-256 digests, so neither length nor prefix leaks.
 *
 * ── WHAT IT CAN AND CANNOT DO ─────────────────────────────────────────────
 *
 * It can complete a payment PayTech confirms as paid, close one PayTech
 * reliably reports failed or cancelled, and close an intent that was never
 * opened (no token, so no URL was ever handed out — nothing can have been
 * paid). It can NEVER close an opened attempt on a guess: `unknown` and
 * `pending` leave it exactly as it is, for the next run or for a human.
 *
 * Once a settlement contract is confirmed, it also asks about recently closed
 * attempts, so a payment made after closure can be found with no notification, and
 * about completed ones up to a year old, so a refund or a dispute reaches a person.
 * Both can only record an exception (XP-PAYTECH-05). It also escalates
 * reports that have sat unresolved, and retries any alert not delivered. Those run
 * first, once the caller is authenticated: they need no provider call, so neither a
 * slow provider nor missing PayTech credentials can starve them.
 *
 * One run at a time (`sweep-lease.ts`): a run that finds another going, or a second
 * delivery of the same run, does nothing and says so.
 *
 * A finished run leaves a dated row in the audit log, and the admin page warns when
 * the last one is too old, because a sweep that has stopped cannot report itself.
 *
 * It answers with COUNTS only — no reference, token, amount or identity.
 */

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'
/** Seconds. A run still going then is cut off, always before its lease expires. */
export const maxDuration = 300

const log = createLogger('api/payments/paytech/reconcile')

/** An opened attempt younger than this is left to its own notification. */
const STALE_AFTER_MS = 15 * 60 * 1000
/** A never-opened PayTech intent older than this cannot be mid-initialisation. */
const UNOPENED_AFTER_MS = 30 * 60 * 1000
/** How far back a closed attempt is still asked about. */
const LATE_PAID_LOOKBACK_MS = 30 * 24 * 60 * 60 * 1000
/** Closed or completed attempts asked about per run, of each. The window moves at random within the candidates. */
const CLOSED_BATCH = 10
const CLOSED_CANDIDATES = 200
/**
 * How far back a completed payment is still asked about: past the access it bought, because a
 * refund or a dispute can come late. Those past the recent ones are taken in turn, so each is
 * asked about once every (their number / `CLOSED_BATCH`) hours.
 */
const COMPLETED_LOOKBACK_MS = 365 * 24 * 60 * 60 * 1000
/** The schedule in `vercel.json`. */
const SWEEP_PERIOD_MS = 60 * 60 * 1000
/** Stop asking the provider past this. The next run takes its own window. */
const SWEEP_BUDGET_MS = 45_000
/** The alerts' share of that, so that a backlog of them cannot cost the provider its turn. */
const ALERT_BUDGET_MS = 20_000
/** How long a report on an in-flight payment may sit before an administrator hears of it. */
const WATCHING_ESCALATES_AFTER_HOURS = 24
/** Bounded work per run. The window moves at random among the oldest and newest, as it does for closed attempts. */
const BATCH = 25
/**
 * CX-BICTORYS-02: the providers whose stored payments the sweep settles. Bictorys takes
 * every new payment; PayTech's existing ones are still settled until it is retired.
 */
const SWEPT_PROVIDERS = ['paytech', 'bictorys'] as const
const STALE_CANDIDATES = 200

function digest(s: string): Buffer {
  return createHash('sha256').update(s, 'utf8').digest()
}

function authorised(req: Request, secret: string): boolean {
  const given = req.headers.get('authorization') ?? ''
  return timingSafeEqual(digest(given), digest(`Bearer ${secret}`))
}

export async function GET(req: Request) {
  const secret = (process.env.CRON_SECRET ?? '').trim()
  if (secret.length < 16) {
    log.error('reconciliation sweep refused: CRON_SECRET is not configured')
    return NextResponse.json({ error: 'unavailable' }, { status: 503 })
  }
  if (!authorised(req, secret)) {
    return NextResponse.json({ error: 'unauthorized' }, { status: 401 })
  }

  // The budget covers the whole run. A function cut off partway finishes no sweep, and the
  // admin page then warns of one overdue.
  const started = Date.now()

  // Nothing is written on a database this deployment may not act on, the lease included.
  if (!(await paymentDatabaseAuthority()).allowed) {
    return NextResponse.json({ error: 'unavailable' }, { status: 503 })
  }
  const lease = await takeLease('payment-sweep', secret, SWEEP_LEASE_MS)
  if (lease === 'held') {
    log.warn('reconciliation sweep skipped: another run holds the lease')
    return NextResponse.json({ ok: true, skipped: 1 })
  }
  if (lease === 'unavailable') return NextResponse.json({ error: 'retry' }, { status: 503 })

  // ── 0. what needs no provider call goes first ──
  // Each asks whether this deployment may act on this database, so neither writes
  // anything on one that may not.
  const escalated = await escalateStaleWatching(WATCHING_ESCALATES_AFTER_HOURS)
  const counts: Record<string, number> = {
    checked: 0,
    closedUnopened: 0,
    escalated: escalated ?? 0,
    alertsSent: await sendPendingExceptionAlerts({ deadline: started + ALERT_BUDGET_MS }),
  }
  if (escalated === null) counts.escalationFailed = 1
  if (Date.now() - started > ALERT_BUDGET_MS) counts.stoppedAtBudget = 1

  // Any provider able to process is enough: each row is then settled by its own provider,
  // and a row whose provider cannot process here answers `unknown` and is left as it is.
  const paytechAvailability = paytechProcessingAvailability()
  const bictorysAvailability = bictorysProcessingAvailability()
  if (!paytechAvailability.available && !bictorysAvailability.available) {
    log.warn({ paytech: paytechAvailability.blockedBy, bictorys: bictorysAvailability.blockedBy },
      'reconciliation sweep skipped: processing unavailable')
    return NextResponse.json({ error: 'unavailable' }, { status: 503 })
  }

  const admin = createAdminClient()
  const now = Date.now()

  // ── 1. intents that were never opened ──
  const { data: unopened, error: unopenedError } = await admin
    .from('payments')
    .select('id')
    .in('provider', [...SWEPT_PROVIDERS])
    .eq('status', 'pending')
    .is('provider_token', null)
    .lt('created_at', new Date(now - UNOPENED_AFTER_MS).toISOString())
    .order('created_at', { ascending: true })
    .limit(BATCH)

  if (unopenedError) {
    log.error('reconciliation sweep could not list unopened intents')
    return NextResponse.json({ error: 'retry' }, { status: 503 })
  }
  for (const row of unopened ?? []) {
    const { changed } = await closeUnopenedAttempt({ paymentId: String(row.id), failureReason: 'abandoned_unopened' })
    if (changed) counts.closedUnopened += 1
  }

  // ── 2. opened attempts in flight for too long ──
  const { data: stale, error: staleError } = await admin
    .from('payments')
    .select(PAYTECH_PAYMENT_COLUMNS)
    .in('provider', [...SWEPT_PROVIDERS])
    .in('status', ['pending', 'processing'])
    .not('provider_token', 'is', null)
    .lt('created_at', new Date(now - STALE_AFTER_MS).toISOString())
    .order('created_at', { ascending: true })
    .limit(STALE_CANDIDATES)
  // Attempts that keep answering "pending" collect at the old end, so the new end is read
  // apart, or a recent payment could wait behind them for good.
  const { data: recentStale, error: recentStaleError } = await admin
    .from('payments')
    .select(PAYTECH_PAYMENT_COLUMNS)
    .in('provider', [...SWEPT_PROVIDERS])
    .in('status', ['pending', 'processing'])
    .not('provider_token', 'is', null)
    .lt('created_at', new Date(now - STALE_AFTER_MS).toISOString())
    .order('created_at', { ascending: false })
    .limit(STALE_CANDIDATES)

  if (staleError || recentStaleError) {
    log.error('reconciliation sweep could not list stale attempts')
    return NextResponse.json({ error: 'retry' }, { status: 503 })
  }
  // Both ends full: there may be attempts between them. One more read, from a random place
  // in that gap, so that none can wait behind both for good.
  let middleStale: unknown[] = []
  if (stale?.length === STALE_CANDIDATES && recentStale?.length === STALE_CANDIDATES) {
    log.warn({ candidates: STALE_CANDIDATES * 2 }, 'more stale attempts than one sweep considers')
    const from = new Date(String(stale[stale.length - 1].created_at)).getTime()
    const to = new Date(String(recentStale[recentStale.length - 1].created_at)).getTime()
    if (to > from) {
      const { data: middle, error: middleError } = await admin
        .from('payments')
        .select(PAYTECH_PAYMENT_COLUMNS)
        .in('provider', [...SWEPT_PROVIDERS])
        .in('status', ['pending', 'processing'])
        .not('provider_token', 'is', null)
        .lt('created_at', new Date(from + Math.random() * (to - from)).toISOString())
        .order('created_at', { ascending: false })
        .limit(STALE_CANDIDATES)
      if (middleError) log.error('reconciliation sweep could not list the attempts in the middle')
      middleStale = middle ?? []
    }
  }
  const staleById = new Map(([...(stale ?? []), ...(recentStale ?? []), ...middleStale] as PaytechPaymentRow[]).map(r => [String(r.id), r]))
  const staleRows = [...staleById.values()]
  const staleStart = staleRows.length > BATCH ? Math.floor(Math.random() * staleRows.length) : 0
  const staleWindow = Array.from({ length: Math.min(BATCH, staleRows.length) }, (_, i) => staleRows[(staleStart + i) % staleRows.length])

  for (const row of staleWindow) {
    if (Date.now() - started > SWEEP_BUDGET_MS) {
      log.warn('reconciliation sweep stopped at its time budget; the next run continues')
      counts.stoppedAtBudget = 1
      break
    }
    counts.checked += 1
    const result = await reconcileStoredPayment(row, { source: 'sweep' })
    counts[result.kind] = (counts[result.kind] ?? 0) + 1
  }

  // ── 3. closed attempts that may have been paid afterwards, and completed ones the
  // provider may have gone back on ──
  // Only for a provider whose contract is confirmed: without one the answer could only be
  // `unknown`.
  const recheckProviders = [
    ...(PAYTECH_SETTLEMENT_CONTRACT !== null ? ['paytech'] : []),
    ...(BICTORYS_SETTLEMENT_CONTRACT !== null ? ['bictorys'] : []),
  ]
  if (recheckProviders.length > 0) {
    const askAgain = async (window: PaytechPaymentRow[], counter: string, recheck: boolean) => {
      counts[counter] = 0
      for (const row of window) {
        if (Date.now() - started > SWEEP_BUDGET_MS) {
          log.warn('reconciliation sweep stopped at its time budget; the next run continues')
          counts.stoppedAtBudget = 1
          break
        }
        counts[counter] += 1
        const result = await reconcileStoredPayment(row, { source: 'sweep', recheck })
        if (result.kind === 'exception_unrecorded') {
          counts.exception_unrecorded = (counts.exception_unrecorded ?? 0) + 1
        }
      }
    }
    /** Where the recent completed payments end, and the older ones taken in turn begin. */
    let olderThan = new Date(now - LATE_PAID_LOOKBACK_MS).toISOString()
    const sinceSettled = async (statuses: readonly string[], counter: 'closedByAPersonChecked' | 'closedChecked' | 'completedChecked', recheck: boolean) => {
      const { data, error } = counter === 'closedByAPersonChecked'
        ? await attemptsClosedByAPerson(PAYTECH_PAYMENT_COLUMNS, CLOSED_CANDIDATES, recheckProviders)
        : await admin
          .from('payments')
          .select(PAYTECH_PAYMENT_COLUMNS)
          .in('provider', recheckProviders)
          .in('status', [...statuses])
          .not('provider_token', 'is', null)
          .gt('created_at', new Date(now - LATE_PAID_LOOKBACK_MS).toISOString())
          .order('created_at', { ascending: false })
          .limit(CLOSED_CANDIDATES)
      if (error) {
        log.error({ counter }, 'reconciliation sweep could not list settled attempts')
        return false
      }
      const rows = (data ?? []) as unknown as PaytechPaymentRow[]
      if (rows.length === CLOSED_CANDIDATES) {
        // Completed ones past these are taken in turn below. The others wait for no turn.
        if (counter === 'completedChecked') olderThan = new Date(rows[rows.length - 1].created_at).toISOString()
        else log.warn({ candidates: CLOSED_CANDIDATES, counter }, 'more settled attempts than one sweep considers')
      }
      const start = rows.length > CLOSED_BATCH ? Math.floor(Math.random() * rows.length) : 0
      await askAgain(Array.from({ length: Math.min(CLOSED_BATCH, rows.length) }, (_, i) => rows[(start + i) % rows.length]), counter, recheck)
      return true
    }
    const olderCompleted = async () => {
      const from = new Date(now - COMPLETED_LOOKBACK_MS).toISOString()
      const { count, error: countError } = await admin
        .from('payments')
        .select('id', { count: 'exact', head: true })
        .in('provider', recheckProviders)
        .eq('status', 'completed')
        .not('provider_token', 'is', null)
        .gt('created_at', from)
        .lt('created_at', olderThan)
      const pages = Math.max(1, Math.ceil((count ?? 0) / CLOSED_BATCH))
      const start = (Math.floor(now / SWEEP_PERIOD_MS) % pages) * CLOSED_BATCH
      // Oldest first, so that a new sale never moves the others' turn.
      const { data, error } = countError || count === null
        ? { data: null, error: true }
        : await admin
          .from('payments')
          .select(PAYTECH_PAYMENT_COLUMNS)
          .in('provider', recheckProviders)
          .eq('status', 'completed')
          .not('provider_token', 'is', null)
          .gt('created_at', from)
          .lt('created_at', olderThan)
          .order('created_at', { ascending: true })
          .range(start, start + CLOSED_BATCH - 1)
      if (error) {
        log.error({ counter: 'olderCompletedChecked' }, 'reconciliation sweep could not list settled attempts')
        return false
      }
      await askAgain((data ?? []) as unknown as PaytechPaymentRow[], 'olderCompletedChecked', true)
      return true
    }
    if (!(await sinceSettled([], 'closedByAPersonChecked', false))
     || !(await sinceSettled(['failed', 'cancelled', 'expired', 'refunded'], 'closedChecked', false))
     || !(await sinceSettled(['completed'], 'completedChecked', true))
     || !(await olderCompleted())) {
      return NextResponse.json({ error: 'retry' }, { status: 503 })
    }
  }

  // A run that left work undone is not a finished sweep. If that keeps happening, the page warns.
  if (!counts.stoppedAtBudget && !counts.escalationFailed && !counts.exception_unrecorded) await recordSweepFinished(counts)
  log.info(counts, 'payment reconciliation sweep finished')

  // XP-PAYTECH-P7: price changes and access-grant failures, read-only. Never throws and never
  // changes the sweep's own result, which is already recorded above. Counts only, like the sweep.
  // Once a day: it reports a whole day's changes, so an hourly run would repeat each e-mail.
  if ((await takeLease('commercial-integrity', secret, DAILY_CHECK_LEASE_MS)) !== 'acquired') {
    return NextResponse.json({ ok: true, ...counts })
  }
  const integrity = await checkCommercialIntegrity()
  return NextResponse.json({
    ok: true,
    ...counts,
    integrityPriceChanges:           integrity.priceChanges,
    integrityPriceChangesOutsideApp: integrity.priceChangesOutsideApp,
    integrityAccessLinkMissing:      integrity.accessLinkMissing,
    integrityAlertsSent:             integrity.alertsSent,
    integrityUnavailable:            integrity.unavailable ? 1 : 0,
  })
}
