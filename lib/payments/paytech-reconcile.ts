import 'server-only'
import { resolvePaytechConfig, type EnvLike } from '@/lib/payments/paytech-config'
import { paytechProcessingAvailability } from '@/lib/payments/providers'
import { confirmPaymentStatus, PAYTECH_CURRENCY } from '@/lib/payments/paytech-client'
import type { PaytechEvent } from '@/lib/payments/paytech-ipn'
import {
  PAYMENT_COLUMNS,
  closeAfterManualReconciliationWith,
  loadPaymentById,
  reconcileWith,
  type PaymentRow,
  type ReconcileResult,
  type ReconcileSource,
  type SettlementAdapter,
  type SettlementHint,
} from '@/lib/payments/reconcile-core'

/**
 * PayTech reconciliation — XP-PAYTECH-04.
 *
 * The decision procedure itself is provider-neutral and lives in
 * `reconcile-core.ts` (CX-BICTORYS-02). This module is PayTech's adapter: which
 * rows are PayTech's, when this deployment may process them, which mode PayTech
 * is configured in, and how its status is read (get-status, through the
 * confirmed contract in `paytech-settlement-contract.ts`).
 *
 * PayTech takes no NEW payment in production (its checkout is retired); this
 * adapter only settles the payments it already took.
 */

/** The columns every path reads. Never `metadata`, never anything personal. */
export const PAYTECH_PAYMENT_COLUMNS = PAYMENT_COLUMNS
export type PaytechPaymentRow = PaymentRow
export type { ReconcileResult, ReconcileSource }

export interface ReconcileOptions {
  source: ReconcileSource
  env?: EnvLike
  /**
   * What an AUTHENTIC notification claimed. A hint and never proof: `type_event`
   * is outside the signature. It decides whether a report is kept, and never
   * whether money moved.
   */
  hint?: PaytechEvent | null
  /** What that notification said, as a digest, so a repeat can be recognised. */
  fingerprint?: string | null
  /** Also ask the provider about a COMPLETED payment. An administrator's request, or the sweep's. */
  recheck?: boolean
}

export const PAYTECH_SETTLEMENT_ADAPTER: SettlementAdapter = Object.freeze({
  provider: 'paytech',
  label: 'PayTech',
  currency: PAYTECH_CURRENCY,
  processingAvailability: (env: EnvLike) => paytechProcessingAvailability(env),
  providerMode: (env: EnvLike) => resolvePaytechConfig(env).providerMode,
  confirm: (row: PaymentRow, env: EnvLike) =>
    confirmPaymentStatus({ token: row.provider_token as string, refCommand: row.reference }, { env }),
})

function hintOf(event: PaytechEvent | null | undefined): SettlementHint | null {
  if (event === 'sale_complete') return 'paid'
  if (event === 'sale_canceled') return 'cancelled'
  return null
}

export async function loadPaytechPaymentById(id: string): Promise<PaytechPaymentRow | null> {
  return loadPaymentById(id)
}

/**
 * Decide, and record, what happened to one PayTech payment.
 *
 * Never throws for a business outcome. The caller maps the result to its own
 * channel: an HTTP status for the IPN, a count for the sweep, a notice for the
 * admin, a message for the learner.
 */
export async function reconcilePaytechPayment(
  row: PaytechPaymentRow,
  opts: ReconcileOptions,
): Promise<ReconcileResult> {
  return reconcileWith(PAYTECH_SETTLEMENT_ADAPTER, row, { ...opts, hint: hintOf(opts.hint) })
}

/** Close an opened PayTech attempt after a human checked the PayTech dashboard. */
export async function closeAfterManualReconciliation(
  row: PaytechPaymentRow,
  env: EnvLike = process.env,
) {
  return closeAfterManualReconciliationWith(PAYTECH_SETTLEMENT_ADAPTER, row, env)
}
