import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { createLogger } from '@/lib/logger'
import { logAuditEvent } from '@/lib/audit/log'
import { resolvePaytechConfig, type EnvLike } from '@/lib/payments/paytech-config'
import {
  isProductionDeployment,
  paytechProcessingAvailability,
  type ProviderAvailability,
} from '@/lib/payments/providers'
import { paymentDatabaseAuthority } from '@/lib/payments/payment-database-guard'
import { paytechCallbackBaseUrl } from '@/lib/payments/paytech-callbacks'
import {
  confirmPaymentStatus,
  isValidPaytechRedirectUrl,
  PaytechApiError,
  PAYTECH_CURRENCY,
  PAYTECH_TIMEOUT_MS,
  requestPayment,
} from '@/lib/payments/paytech-client'
import { ENTERPRISE_PAYMENT_REFERENCE_RE, enterpriseErrorCode, enterpriseErrorMessage } from '@/lib/enterprise'

/**
 * Enterprise PayTech payments — CX-RAPID-09 B2B.
 *
 * ── A SEPARATE PATH FROM THE LEARNER SALES ────────────────────────────────
 *
 * Learner payments live in public.payments, carry an `SCX-` reference and
 * complete through 062. Enterprise payments live in enterprise_order_payments
 * (071), carry an `XPENT-` reference, are notified on their own IPN URL
 * (`/api/payments/paytech/enterprise-ipn`) and complete through
 * `enterprise_payment_complete()`. Nothing here reads or writes
 * public.payments, and nothing in the learner path reads these tables. What is
 * shared is only the provider transport and its verification, unchanged.
 *
 * ── WHAT MARKS AN ORDER PAID ──────────────────────────────────────────────
 *
 * Only PayTech's own status answer, asked server to server under the confirmed
 * settlement contract, saying `paid` for EXACTLY the stored amount, which the
 * database checks again against the sum of the order lines. A notification is
 * a hint to go and ask; a browser return URL is nothing at all.
 *
 * ── SALES SWITCH ──────────────────────────────────────────────────────────
 *
 * New links need ENTERPRISE_PAYTECH_LINKS_ENABLED='true' (default off) on top
 * of everything PayTech processing needs, and PAYTECH_ALLOW_PRODUCTION in
 * production. Confirming a link already paid needs processing only: closing
 * sales must never strand money already taken.
 */

const log = createLogger('enterprise/payments')

type Db = ReturnType<typeof createAdminClient>

export const ENTERPRISE_LINKS_FLAG = 'ENTERPRISE_PAYTECH_LINKS_ENABLED'

export const ENTERPRISE_PAYMENT_COLUMNS =
  'id, order_id, organization_id, reference, amount, currency, provider, provider_mode, provider_token, checkout_url, status, created_at'

export interface EnterprisePaymentRow {
  id: string
  order_id: string
  organization_id: string
  reference: string
  amount: number | string
  currency: string
  provider: string
  provider_mode: string
  provider_token: string | null
  checkout_url: string | null
  status: string
  created_at: string
}

const IN_FLIGHT = ['pending', 'processing']
/** A link being created right now must not be closed under its creator. */
const INITIALISATION_GRACE_MS = 2 * PAYTECH_TIMEOUT_MS + 30_000

/** May this deployment hand out NEW enterprise payment links? */
export function enterpriseLinkAvailability(env: EnvLike = process.env): ProviderAvailability {
  if ((env[ENTERPRISE_LINKS_FLAG] ?? '').trim() !== 'true') {
    return { available: false, blockedBy: `${ENTERPRISE_LINKS_FLAG} is not 'true'` }
  }
  const processing = paytechProcessingAvailability(env)
  if (!processing.available) return processing
  if (isProductionDeployment(env) && (env.PAYTECH_ALLOW_PRODUCTION ?? '').trim() !== 'true') {
    return { available: false, blockedBy: "this is production and PAYTECH_ALLOW_PRODUCTION is not 'true'" }
  }
  return { available: true, blockedBy: null }
}

export function enterpriseCallbackUrls(siteUrl: string = paytechCallbackBaseUrl()) {
  const base = siteUrl.replace(/\/+$/, '')
  return {
    ipnUrl: `${base}/api/payments/paytech/enterprise-ipn`,
    successUrl: `${base}/payment/entreprise`,
    cancelUrl: `${base}/payment/entreprise?annule=1`,
  }
}

export type EnterpriseReconcileResult =
  | { kind: 'completed' }
  | { kind: 'already_completed' }
  | { kind: 'failed' }
  | { kind: 'cancelled' }
  | { kind: 'pending' }
  | { kind: 'already_terminal'; status: string }
  | { kind: 'unknown'; reason: string }
  | { kind: 'refused'; reason: string }
  | { kind: 'ineligible'; reason: string }

async function note(db: Db, paymentId: string, reason: string, ipn = false) {
  const { error } = await db.rpc('enterprise_payment_note', { p_payment_id: paymentId, p_reason: reason, p_ipn: ipn })
  if (error) log.warn({ paymentId }, 'could not record a note on an enterprise payment')
}

/**
 * Decide, and record, what happened to one enterprise payment attempt. Shared
 * by the IPN, the administrator's « Vérifier le paiement » and a new link.
 */
export async function reconcileEnterprisePayment(
  row: EnterprisePaymentRow,
  opts: { source: 'ipn' | 'admin' | 'link'; env?: EnvLike },
): Promise<EnterpriseReconcileResult> {
  const env = opts.env ?? process.env
  const db = createAdminClient()

  if (row.status === 'completed') return { kind: 'already_completed' }
  if (!IN_FLIGHT.includes(row.status)) return { kind: 'already_terminal', status: row.status }
  if (!row.provider_token) return { kind: 'ineligible', reason: 'never_opened' }
  if (!ENTERPRISE_PAYMENT_REFERENCE_RE.test(row.reference)) return { kind: 'ineligible', reason: 'not_an_enterprise_reference' }

  if (!paytechProcessingAvailability(env).available) return { kind: 'unknown', reason: 'processing_unavailable' }
  if (!(await paymentDatabaseAuthority(env)).allowed) return { kind: 'unknown', reason: 'environment_refused' }
  if (isProductionDeployment(env) && row.provider_mode !== 'live') {
    await note(db, row.id, 'test_payment_in_production')
    return { kind: 'ineligible', reason: 'test_payment_in_production' }
  }
  const config = resolvePaytechConfig(env)
  if (row.provider_mode !== config.providerMode) {
    await note(db, row.id, 'provider_mode_mismatch')
    return { kind: 'ineligible', reason: 'provider_mode_mismatch' }
  }

  const settlement = await confirmPaymentStatus({ token: row.provider_token, refCommand: row.reference }, { env })
  if (settlement.outcome === 'unknown') {
    await note(db, row.id, `settlement_unknown:${settlement.reason ?? 'unknown'}`)
    return { kind: 'unknown', reason: settlement.reason ?? 'unknown' }
  }

  const stored = Number(row.amount)
  if (settlement.outcome === 'paid') {
    // 100 % of the exact amount, or nothing. A partial payment never pays an order.
    if (settlement.amount === null || settlement.amount !== stored) {
      await note(db, row.id, 'settlement_amount_mismatch')
      log.error({ paymentId: row.id }, 'PayTech reported a paid amount that is not the enterprise order amount')
      await auditRefusal(row, 'settlement_amount_mismatch', opts.source)
      return { kind: 'refused', reason: 'settlement_amount_mismatch' }
    }
    if ((settlement.currency !== null && settlement.currency !== row.currency) || row.currency !== PAYTECH_CURRENCY) {
      await note(db, row.id, 'settlement_currency_mismatch')
      await auditRefusal(row, 'settlement_currency_mismatch', opts.source)
      return { kind: 'refused', reason: 'settlement_currency_mismatch' }
    }
    const { data, error } = await db.rpc('enterprise_payment_complete', {
      p_reference: row.reference, p_provider_token: row.provider_token, p_provider_mode: row.provider_mode,
      p_amount: stored, p_currency: row.currency,
    })
    if (error) {
      const code = enterpriseErrorCode(error) ?? 'completion_failed'
      await note(db, row.id, code)
      await auditRefusal(row, code, opts.source)
      return { kind: 'refused', reason: code }
    }
    const result = (data as { result?: string } | null)?.result
    if (result === 'already_completed') return { kind: 'already_completed' }
    await logAuditEvent({
      eventType: 'enterprise.order_paid', actorType: 'system', method: `paytech_${opts.source}`, outcome: 'success',
      metadata: { orderId: row.order_id, paymentId: row.id, organizationId: row.organization_id, amount: stored },
    })
    log.info({ paymentId: row.id, source: opts.source }, 'enterprise order paid')
    return { kind: 'completed' }
  }

  if (settlement.outcome === 'failed' || settlement.outcome === 'cancelled') {
    const { data, error } = await db.rpc('enterprise_payment_close', {
      p_payment_id: row.id, p_status: settlement.outcome, p_reason: `settlement_${settlement.outcome}`, p_actor_id: null,
    })
    if (error) return { kind: 'unknown', reason: 'terminal_write_failed' }
    return data === true ? { kind: settlement.outcome } : { kind: 'already_terminal', status: 'closed' }
  }

  await note(db, row.id, 'settlement_pending')
  return { kind: 'pending' }
}

async function auditRefusal(row: EnterprisePaymentRow, reason: string, source: string) {
  await logAuditEvent({
    eventType: 'enterprise.payment_refused', actorType: 'system', method: `paytech_${source}`, outcome: 'failure',
    reason, metadata: { orderId: row.order_id, paymentId: row.id, organizationId: row.organization_id },
  })
}

export type PaymentLinkResult =
  | { ok: true; url: string; reference: string; amount: number; resumed: boolean }
  | { ok: true; paid: true }
  | { ok: false; message: string; reference?: string }

const MSG = {
  unavailable: "Les liens de paiement entreprise ne sont pas activés sur cette plateforme. Contactez le responsable technique.",
  initialising: "Un lien est en cours de création pour cette commande. Réessayez dans une minute.",
  verifying: "Un paiement est en cours de vérification pour cette commande. Aucun nouveau lien n'a été créé.",
  provider: 'PayTech est momentanément indisponible. Réessayez.',
  failed: "Le lien de paiement n'a pas pu être créé. Réessayez.",
} as const

/**
 * Give the administrator ONE payable link for an unpaid order. An attempt
 * already opened may have been paid, so it is asked about first and never
 * replaced on a guess: paid → the order is paid; still payable → the SAME link.
 */
export async function openEnterprisePaymentLink(args: {
  orderId: string; actorId: string; env?: EnvLike
}): Promise<PaymentLinkResult> {
  const env = args.env ?? process.env
  if (!enterpriseLinkAvailability(env).available) return { ok: false, message: MSG.unavailable }
  if (!(await paymentDatabaseAuthority(env)).allowed) return { ok: false, message: MSG.unavailable }
  const db = createAdminClient()

  const { data: order, error: orderError } = await db
    .from('enterprise_orders').select('id, reference, status, organization_id').eq('id', args.orderId).maybeSingle()
  if (orderError || !order) return { ok: false, message: enterpriseErrorMessage(orderError ?? 'enterprise_order_not_found') }
  if (order.status === 'paid') return { ok: true, paid: true }
  if (order.status !== 'unpaid') return { ok: false, message: enterpriseErrorMessage('enterprise_order_not_payable') }

  const { data: inflight, error: inflightError } = await db
    .from('enterprise_order_payments').select(ENTERPRISE_PAYMENT_COLUMNS)
    .eq('order_id', args.orderId).in('status', IN_FLIGHT).maybeSingle()
  if (inflightError) return { ok: false, message: MSG.failed }
  if (inflight) {
    const row = inflight as EnterprisePaymentRow
    if (!row.provider_token) {
      if (Date.now() - new Date(row.created_at).getTime() < INITIALISATION_GRACE_MS) return { ok: false, message: MSG.initialising }
      await db.rpc('enterprise_payment_close', { p_payment_id: row.id, p_status: 'expired', p_reason: 'superseded_unopened', p_actor_id: args.actorId })
    } else {
      const r = await reconcileEnterprisePayment(row, { source: 'link', env })
      if (r.kind === 'completed' || r.kind === 'already_completed') return { ok: true, paid: true }
      if (r.kind === 'pending' && isValidPaytechRedirectUrl(row.checkout_url)) {
        return { ok: true, url: row.checkout_url!, reference: row.reference, amount: Number(row.amount), resumed: true }
      }
      if (!['failed', 'cancelled', 'already_terminal'].includes(r.kind)) {
        return { ok: false, message: MSG.verifying, reference: row.reference }
      }
    }
  }

  const { data: org } = await db.from('organizations').select('name').eq('id', order.organization_id).maybeSingle()
  const config = resolvePaytechConfig(env)
  const { data: opened, error: openError } = await db.rpc('enterprise_payment_open', {
    p_order_id: args.orderId, p_provider_mode: config.providerMode, p_actor_id: args.actorId,
  })
  if (openError || !opened) return { ok: false, message: enterpriseErrorMessage(openError) }
  const attempt = opened as { paymentId: string; reference: string; amount: number | string }
  const amount = Number(attempt.amount)

  const urls = enterpriseCallbackUrls()
  let checkout
  try {
    checkout = await requestPayment({
      itemPrice: amount,
      itemName: `Commande entreprise ${order.reference}`.slice(0, 120),
      commandName: `XP Client Academy — ${String(org?.name ?? 'Entreprise')} — ${order.reference}`.slice(0, 160),
      refCommand: attempt.reference,
      ipnUrl: urls.ipnUrl,
      successUrl: urls.successUrl,
      cancelUrl: urls.cancelUrl,
      customField: { enterprise_payment_id: attempt.paymentId },
    })
  } catch (err) {
    const reason = err instanceof PaytechApiError ? err.reason : 'unexpected'
    log.error({ paymentId: attempt.paymentId, reason }, 'PayTech refused to open an enterprise checkout')
    // No URL was handed out, so nothing can be paid against this attempt.
    await db.rpc('enterprise_payment_close', { p_payment_id: attempt.paymentId, p_status: 'failed', p_reason: `provider_request_${reason}`, p_actor_id: args.actorId })
    return { ok: false, message: MSG.provider }
  }

  const { data: attached, error: attachError } = await db.rpc('enterprise_payment_attach_token', {
    p_payment_id: attempt.paymentId, p_token: checkout.token, p_checkout_url: checkout.redirectUrl,
  })
  if (attachError || attached !== true) {
    log.error({ paymentId: attempt.paymentId }, 'could not persist the enterprise PayTech token; the link is withheld')
    return { ok: false, message: MSG.failed }
  }
  return { ok: true, url: checkout.redirectUrl, reference: attempt.reference, amount, resumed: false }
}
