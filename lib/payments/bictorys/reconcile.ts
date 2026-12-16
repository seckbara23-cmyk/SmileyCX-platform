import 'server-only'
import type { EnvLike } from '@/lib/payments/paytech-config'
import { resolveBictorysConfig } from '@/lib/payments/bictorys/config'
import { BICTORYS_CURRENCY, confirmBictorysStatus } from '@/lib/payments/bictorys/client'
import { bictorysProcessingAvailability } from '@/lib/payments/providers'
import {
  closeAfterManualReconciliationWith,
  reconcileWith,
  type PaymentRow,
  type ReconcileOptions,
  type ReconcileResult,
  type SettlementAdapter,
} from '@/lib/payments/reconcile-core'
import { PAYTECH_SETTLEMENT_ADAPTER } from '@/lib/payments/paytech-reconcile'

/**
 * Bictorys reconciliation — CX-BICTORYS-02.
 *
 * Bictorys' adapter for the provider-neutral procedure in `reconcile-core.ts`:
 * its rows are `provider = 'bictorys'`, its token is the Bictorys transaction
 * id, and its status is read from GET /pay/v1/transactions/{id} through the
 * confirmed contract. While that contract is `null` (gross amount unconfirmed)
 * every answer is `unknown`: nothing completes and nothing closes automatically.
 */
export const BICTORYS_SETTLEMENT_ADAPTER: SettlementAdapter = Object.freeze({
  provider: 'bictorys',
  label: 'Bictorys',
  currency: BICTORYS_CURRENCY,
  processingAvailability: (env: EnvLike) => bictorysProcessingAvailability(env),
  providerMode: (env: EnvLike) => resolveBictorysConfig(env).providerMode,
  confirm: (row: PaymentRow, env: EnvLike) =>
    confirmBictorysStatus({ transactionId: row.provider_token, reference: row.reference }, { env }),
})

export async function reconcileBictorysPayment(row: PaymentRow, opts: ReconcileOptions): Promise<ReconcileResult> {
  return reconcileWith(BICTORYS_SETTLEMENT_ADAPTER, row, opts)
}

/**
 * The adapter for a stored row, by its recorded provider. Legacy PayTech rows
 * are still settled through PayTech (never re-opened, never converted); any
 * other provider is not ours to judge.
 */
export function settlementAdapterFor(provider: string | null): SettlementAdapter | null {
  if (provider === 'bictorys') return BICTORYS_SETTLEMENT_ADAPTER
  if (provider === 'paytech') return PAYTECH_SETTLEMENT_ADAPTER
  return null
}

/** Reconcile any stored payment with its own provider. Used by the sweep, admin and checkout. */
export async function reconcileStoredPayment(row: PaymentRow, opts: ReconcileOptions): Promise<ReconcileResult> {
  const adapter = settlementAdapterFor(row.provider)
  if (!adapter) return { kind: 'ineligible', reason: 'unsupported_provider' }
  return reconcileWith(adapter, row, opts)
}

/** Close an opened attempt of any supported provider after a human checked its dashboard. */
export async function closeStoredPaymentAfterManualReconciliation(row: PaymentRow, env: EnvLike = process.env) {
  const adapter = settlementAdapterFor(row.provider)
  if (!adapter) return { kind: 'refused' as const, reason: 'not_open' as const }
  return closeAfterManualReconciliationWith(adapter, row, env)
}
