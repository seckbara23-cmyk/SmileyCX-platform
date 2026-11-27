'use server'
/**
 * Enterprise (B2B) orders — CX-RAPID-09, migration 071.
 *
 * Every action: a verified platform administrator (`requirePlatformAdmin()`),
 * zod-validated input, an audit row, and the database as the authority. The
 * 071 functions re-check the actor against `profiles` themselves, so a bug in
 * this file cannot make a non-administrator's call succeed.
 *
 * Nothing here trusts the browser beyond identifiers and the CSV text: amounts
 * come from the order lines in the database, the preview that is committed is
 * the one the SERVER stored, and payment is decided by PayTech's own answer.
 */

import { revalidatePath } from 'next/cache'
import { headers } from 'next/headers'
import { z } from 'zod'
import { createAdminClient } from '@/lib/supabase/admin'
import { requirePlatformAdmin } from '@/lib/auth/session'
import { logAuditEvent } from '@/lib/audit/log'
import { createLogger } from '@/lib/logger'
import { createOrganization } from '@/app/actions/organizations'
import { enterpriseErrorCode, enterpriseErrorMessage, isSchemaMissing, ENTERPRISE_ERROR_MESSAGES } from '@/lib/enterprise'
import { buildPreview, EMAIL_RE, type PreviewRow } from '@/lib/enterprise/import-preview'
import { parseCsv } from '@/lib/enterprise/csv'
import { assignLicense, ensureAccount, loadImportContext, loadOrder, notifyEmployee } from '@/lib/enterprise/server'
import {
  ENTERPRISE_PAYMENT_COLUMNS,
  openEnterprisePaymentLink,
  reconcileEnterprisePayment,
  type EnterprisePaymentRow,
} from '@/lib/enterprise/payments'
import { rateLimitDb } from '@/lib/rate-limit'

const log = createLogger('actions/enterprise')

// Account-creating paths are rate limited per acting administrator, like every
// other path that can create an account (registration, admin provisioning).
const IMPORT_RATE_LIMIT   = { limit: 20, windowMs: 60 * 60 * 1000 }
const TRANSFER_RATE_LIMIT = { limit: 60, windowMs: 60 * 60 * 1000 }
const RATE_LIMITED = 'Trop d’opérations en peu de temps. Réessayez dans une heure.'

export interface EnterpriseActionResult {
  ok: boolean
  message?: string
  id?: string
  reference?: string
  url?: string
}

const Uuid = z.string().uuid()
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const SCHEMA_MISSING = ENTERPRISE_ERROR_MESSAGES.enterprise_schema_missing

async function ctx() {
  const h = await headers()
  return {
    ip: h.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
    userAgent: (h.get('user-agent') ?? '').slice(0, 256) || null,
  }
}

const fail = (err: unknown): EnterpriseActionResult =>
  ({ ok: false, message: isSchemaMissing(err) ? SCHEMA_MISSING : enterpriseErrorMessage(err) })

// ── B2B-01 · create the company and its order ──────────────────────────────

const CreateOrderSchema = z.object({
  organizationId: Uuid.optional(),
  newOrganization: z.object({
    name: z.string().trim().min(2).max(120),
    slug: z.string().trim().max(60).optional(),
    industry: z.string().trim().max(80).optional().nullable(),
    country: z.string().trim().max(80).optional().nullable(),
  }).optional(),
  lines: z.array(z.object({
    courseId: Uuid,
    quantity: z.number().int().min(1).max(5000),
    unitPrice: z.number().int().min(1).max(100_000_000),
  })).min(1).max(50),
  licensesExpireOn: Day,
  notes: z.string().trim().max(1000).optional().nullable(),
}).refine(v => Boolean(v.organizationId) !== Boolean(v.newOrganization), { message: 'organization' })

export async function createEnterpriseOrder(input: z.input<typeof CreateOrderSchema>): Promise<EnterpriseActionResult> {
  const admin = await requirePlatformAdmin()
  const { ip, userAgent } = await ctx()
  const parsed = CreateOrderSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, message: 'Commande invalide : choisissez une entreprise, au moins une formation, des quantités et prix entiers, et une fin de période.' }
  }
  const data = parsed.data

  let organizationId = data.organizationId
  if (!organizationId && data.newOrganization) {
    const created = await createOrganization(data.newOrganization)
    if (!created.ok || !created.id) return { ok: false, message: created.message ?? "L'entreprise n'a pas pu être créée." }
    organizationId = created.id
  }

  // « La période » ends at the end of the chosen day, Dakar time (UTC).
  const expires = new Date(`${data.licensesExpireOn}T00:00:00Z`)
  expires.setUTCDate(expires.getUTCDate() + 1)

  const { data: order, error } = await createAdminClient().rpc('admin_create_enterprise_order', {
    p_organization_id: organizationId,
    p_lines: data.lines,
    p_licenses_expire_at: expires.toISOString(),
    p_notes: data.notes ?? null,
    p_actor_id: admin.id,
  })
  if (error || !order) {
    log.warn({ code: enterpriseErrorCode(error) }, 'enterprise order refused')
    return fail(error)
  }
  const o = order as { id: string; reference: string; totalAmount: number; licenses: number }
  await logAuditEvent({
    eventType: 'enterprise.order_created', actorType: 'admin', actorId: admin.id, actorEmail: admin.email,
    method: 'admin_panel', outcome: 'success', ip, userAgent,
    metadata: { orderId: o.id, reference: o.reference, organizationId, totalAmount: o.totalAmount, licenses: o.licenses },
  })
  revalidatePath('/admin/enterprise')
  return { ok: true, id: o.id, reference: o.reference, message: `Commande ${o.reference} créée, statut impayée.` }
}

// ── B2B-03 · the payment link, and an operator's check ─────────────────────

export async function createEnterprisePaymentLink(orderId: string): Promise<EnterpriseActionResult> {
  const admin = await requirePlatformAdmin()
  const { ip, userAgent } = await ctx()
  if (!Uuid.safeParse(orderId).success) return { ok: false, message: 'Commande invalide.' }
  let r
  try {
    r = await openEnterprisePaymentLink({ orderId, actorId: admin.id })
  } catch (err) {
    log.error({ err: (err as Error).message }, 'enterprise payment link failed')
    return fail(err)
  }
  await logAuditEvent({
    eventType: 'enterprise.payment_link_created', actorType: 'admin', actorId: admin.id, actorEmail: admin.email,
    method: 'admin_panel', outcome: r.ok ? 'success' : 'failure', ip, userAgent,
    reason: r.ok ? null : r.message,
    metadata: { orderId, ...(r.ok && 'reference' in r ? { reference: r.reference, resumed: r.resumed } : {}) },
  })
  revalidatePath(`/admin/enterprise/${orderId}`)
  if (!r.ok) return { ok: false, message: r.message, reference: r.reference }
  if ('paid' in r) return { ok: true, message: 'Cette commande est payée.' }
  return {
    ok: true, url: r.url, reference: r.reference,
    message: r.resumed ? 'Le lien déjà envoyé est toujours valable : le voici de nouveau.' : 'Lien de paiement créé. Envoyez-le au client.',
  }
}

const VERIFY_MESSAGES: Record<string, string> = {
  completed: 'Paiement confirmé par PayTech : la commande est payée.',
  already_completed: 'Cette commande est déjà payée.',
  pending: "PayTech indique que le paiement n'est pas encore effectué.",
  failed: 'PayTech indique un paiement échoué. Vous pouvez créer un nouveau lien.',
  cancelled: 'PayTech indique un paiement annulé. Vous pouvez créer un nouveau lien.',
  already_terminal: 'Ce lien est clos. Vous pouvez en créer un nouveau.',
  unknown: "PayTech n'a pas pu confirmer le paiement pour le moment. Réessayez plus tard.",
  refused: "Paiement refusé : le montant ou la devise ne correspondent pas exactement à la commande. La commande reste impayée.",
  ineligible: 'Ce paiement ne peut pas être vérifié automatiquement.',
}

export async function verifyEnterprisePayment(orderId: string): Promise<EnterpriseActionResult> {
  const admin = await requirePlatformAdmin()
  const { ip, userAgent } = await ctx()
  if (!Uuid.safeParse(orderId).success) return { ok: false, message: 'Commande invalide.' }
  const db = createAdminClient()
  const { data, error } = await db.from('enterprise_order_payments').select(ENTERPRISE_PAYMENT_COLUMNS)
    .eq('order_id', orderId).not('provider_token', 'is', null).order('created_at', { ascending: false }).limit(1).maybeSingle()
  if (error) return fail(error)
  if (!data) return { ok: false, message: "Aucun lien de paiement n'a encore été envoyé pour cette commande." }
  const result = await reconcileEnterprisePayment(data as EnterprisePaymentRow, { source: 'admin' })
  await logAuditEvent({
    eventType: 'enterprise.payment_verification_requested', actorType: 'admin', actorId: admin.id, actorEmail: admin.email,
    method: 'admin_panel', outcome: 'success', ip, userAgent,
    metadata: { orderId, paymentId: (data as EnterprisePaymentRow).id, result: result.kind },
  })
  revalidatePath(`/admin/enterprise/${orderId}`)
  return { ok: result.kind === 'completed' || result.kind === 'already_completed', message: VERIFY_MESSAGES[result.kind] }
}

// ── CSV import: preview, then confirm ──────────────────────────────────────

export interface ImportPreviewResult extends EnterpriseActionResult {
  batchId?: string
  rows?: PreviewRow[]
  ready?: number
  errors?: number
  alreadyAssigned?: number
  orderUnpaid?: boolean
}

const PreviewSchema = z.object({
  orderId: Uuid,
  fileName: z.string().trim().max(200).optional().nullable(),
  csv: z.string().min(1).max(1_000_000),
})

export async function previewEnterpriseImport(input: z.input<typeof PreviewSchema>): Promise<ImportPreviewResult> {
  const admin = await requirePlatformAdmin()
  const { ip, userAgent } = await ctx()
  const parsed = PreviewSchema.safeParse(input)
  if (!parsed.success) return { ok: false, message: 'Fichier vide ou trop volumineux (1 Mo au plus).' }
  const db = createAdminClient()
  const { order, error } = await loadOrder(db, parsed.data.orderId)
  if (error || !order) return fail(error ?? 'enterprise_order_not_found')
  if (order.status === 'cancelled') return { ok: false, message: enterpriseErrorMessage('enterprise_order_not_payable') }

  // Read the e-mails first, so the context can say who already exists.
  let emails: string[] = []
  try {
    const records = parseCsv(parsed.data.csv).records
    emails = records.slice(1).flatMap(r => r).map(c => c.trim().toLowerCase()).filter(c => EMAIL_RE.test(c))
  } catch { /* buildPreview reports the file error */ }
  const context = await loadImportContext(db, order, emails)
  const preview = buildPreview(parsed.data.csv, context)
  if (preview.fileError) return { ok: false, message: preview.fileError }

  const { data: batch, error: batchError } = await db.from('enterprise_import_batches').insert({
    order_id: order.id, organization_id: order.organization_id, file_name: parsed.data.fileName || null,
    status: 'previewed', row_count: preview.rows.length, ready_count: preview.ready, error_count: preview.errors,
    created_by: admin.id,
  }).select('id').single()
  if (batchError || !batch) return fail(batchError)

  const { error: rowsError } = await db.from('enterprise_import_rows').insert(preview.rows.map(r => ({
    batch_id: batch.id, row_number: r.rowNumber, first_name: r.firstName || null, last_name: r.lastName || null,
    email: r.email || null, phone: r.phone || null, job_title: r.jobTitle || null, course_codes: r.courseCodes,
    start_date: r.startDate, end_date: r.endDate, status: r.status, message: r.messages.join(' ').slice(0, 500) || null,
  })))
  if (rowsError) return fail(rowsError)

  await logAuditEvent({
    eventType: 'enterprise.import_previewed', actorType: 'admin', actorId: admin.id, actorEmail: admin.email,
    method: 'admin_panel', outcome: 'success', ip, userAgent,
    metadata: { orderId: order.id, batchId: batch.id, rows: preview.rows.length, ready: preview.ready, errors: preview.errors },
  })
  return {
    ok: true, batchId: batch.id, rows: preview.rows, ready: preview.ready, errors: preview.errors,
    alreadyAssigned: preview.alreadyAssigned, orderUnpaid: order.status !== 'paid',
  }
}

interface StoredRow {
  id: string; row_number: number; first_name: string | null; last_name: string | null; email: string | null
  course_codes: string[]; start_date: string | null; end_date: string | null; status: string
}

/**
 * Commit the rows the SERVER marked « prête » in this batch. Error rows are
 * skipped and never block the valid ones. Re-running is safe: assignment is
 * idempotent per (order, e-mail, course).
 */
export async function commitEnterpriseImport(batchId: string): Promise<EnterpriseActionResult & { committed?: number; failed?: number }> {
  const admin = await requirePlatformAdmin()
  const { ip, userAgent } = await ctx()
  if (!Uuid.safeParse(batchId).success) return { ok: false, message: 'Import invalide.' }
  if (!(await rateLimitDb(`enterprise-import:${admin.id}`, IMPORT_RATE_LIMIT)).success) return { ok: false, message: RATE_LIMITED }
  const db = createAdminClient()

  const { data: batch, error: batchError } = await db.from('enterprise_import_batches')
    .select('id, order_id, status').eq('id', batchId).maybeSingle()
  if (batchError || !batch) return fail(batchError ?? 'enterprise_order_not_found')
  if (batch.status !== 'previewed') return { ok: false, message: 'Cet import a déjà été confirmé. Importez de nouveau le fichier pour un nouvel aperçu.' }

  const { order, error } = await loadOrder(db, batch.order_id)
  if (error || !order) return fail(error ?? 'enterprise_order_not_found')
  // B2B-02: nothing is created, not even an account, before 100 % payment.
  if (order.status !== 'paid') return { ok: false, message: enterpriseErrorMessage('enterprise_order_unpaid') }

  const [{ data: rows }, { data: courses }, { data: org }] = await Promise.all([
    db.from('enterprise_import_rows').select('id, row_number, first_name, last_name, email, course_codes, start_date, end_date, status')
      .eq('batch_id', batchId).in('status', ['ready', 'failed']).order('row_number'),
    db.from('courses').select('id, code, title').not('code', 'is', null),
    db.from('organizations').select('name').eq('id', order.organization_id).maybeSingle(),
  ])
  const byCode = new Map(((courses ?? []) as { id: string; code: string; title: string }[]).map(c => [c.code.toUpperCase(), c]))
  const companyName = String(org?.name ?? 'Votre entreprise')

  let committed = 0
  let failed = 0
  for (const row of (rows ?? []) as StoredRow[]) {
    const email = (row.email ?? '').toLowerCase()
    const messages: string[] = []
    const account = await ensureAccount(db, { email, firstName: row.first_name ?? '', lastName: row.last_name ?? '' })
    const assigned: string[] = []
    let any = false
    if (account.kind === 'refused') {
      messages.push(account.message)
    } else {
      for (const code of row.course_codes) {
        const course = byCode.get(code.toUpperCase())
        if (!course) { messages.push(`${code} : formation inconnue.`); continue }
        const r = await assignLicense(db, {
          orderId: order.id, courseId: course.id, userId: account.userId, email,
          startDate: row.start_date, endDate: row.end_date, actorId: admin.id,
        })
        if (r.kind === 'refused') messages.push(`${code} : ${r.message}`)
        else { any = true; if (r.kind === 'assigned') assigned.push(course.title) }
      }
    }
    let notified: boolean | null = null
    if (account.kind !== 'refused' && assigned.length > 0) {
      notified = await notifyEmployee(db, {
        email, firstName: row.first_name ?? '', created: account.kind === 'created', companyName, courseTitles: assigned,
      })
      if (!notified) messages.push("L'e-mail d'invitation n'a pas pu être envoyé.")
    }
    const ok = any && messages.length === 0
    if (any) committed++; else failed++
    await db.from('enterprise_import_rows').update({
      status: any ? 'committed' : 'failed',
      message: (ok ? `Accès ouvert${account.kind === 'created' ? ', compte créé' : ''}.` : messages.join(' ')).slice(0, 500),
      result: { account: account.kind, assigned: assigned.length, notified },
    }).eq('id', row.id)
  }

  await db.from('enterprise_import_batches').update({
    status: 'committed', committed_count: committed, committed_at: new Date().toISOString(),
  }).eq('id', batchId)
  await logAuditEvent({
    eventType: 'enterprise.import_committed', actorType: 'admin', actorId: admin.id, actorEmail: admin.email,
    method: 'admin_panel', outcome: 'success', ip, userAgent,
    metadata: { orderId: order.id, batchId, committed, failed },
  })
  revalidatePath(`/admin/enterprise/${order.id}`)
  return {
    ok: true, committed, failed,
    message: `${committed} ligne(s) importée(s)${failed ? `, ${failed} en échec (voir le détail)` : ''}.`,
  }
}

// ── B2B-06 / B2B-07 · transfer ──────────────────────────────────────────────

const TransferSchema = z.object({
  licenseId: Uuid,
  email: z.string().trim().toLowerCase().regex(EMAIL_RE),
  firstName: z.string().trim().min(1).max(120),
  lastName: z.string().trim().min(1).max(120),
  reason: z.string().trim().min(3).max(300),
})

export async function transferEnterpriseLicense(input: z.input<typeof TransferSchema>): Promise<EnterpriseActionResult> {
  const admin = await requirePlatformAdmin()
  const { ip, userAgent } = await ctx()
  const parsed = TransferSchema.safeParse(input)
  if (!parsed.success) return { ok: false, message: 'Renseignez le prénom, le nom, un e-mail valide et un motif.' }
  if (!(await rateLimitDb(`enterprise-transfer:${admin.id}`, TRANSFER_RATE_LIMIT)).success) return { ok: false, message: RATE_LIMITED }
  const d = parsed.data
  const db = createAdminClient()

  const { data: lic, error: licError } = await db.from('enterprise_licenses')
    .select('id, order_id, organization_id, course_id, status').eq('id', d.licenseId).maybeSingle()
  if (licError || !lic) return fail(licError ?? 'enterprise_license_not_found')

  // Check opening BEFORE creating any account, so a refused transfer creates nothing.
  const { data: state, error: stateError } = await db.rpc('enterprise_license_open_state', { p_license_id: d.licenseId })
  if (stateError) return fail(stateError)
  const refusal = state === 'opened' ? 'enterprise_license_opened'
    : state === 'unavailable' ? 'enterprise_open_tracking_unavailable'
    : state === 'not_assigned' ? 'enterprise_license_not_assigned' : null
  if (refusal) return refuseTransfer(admin, d.licenseId, lic.order_id, refusal, ip, userAgent)

  const account = await ensureAccount(db, { email: d.email, firstName: d.firstName, lastName: d.lastName })
  if (account.kind === 'refused') return { ok: false, message: account.message }

  const { error } = await db.rpc('enterprise_transfer_license', {
    p_license_id: d.licenseId, p_new_user_id: account.userId, p_new_email: d.email, p_actor_id: admin.id, p_reason: d.reason,
  })
  if (error) return refuseTransfer(admin, d.licenseId, lic.order_id, enterpriseErrorCode(error) ?? 'unknown', ip, userAgent)

  const [{ data: course }, { data: org }] = await Promise.all([
    db.from('courses').select('title').eq('id', lic.course_id).maybeSingle(),
    db.from('organizations').select('name').eq('id', lic.organization_id).maybeSingle(),
  ])
  const notified = await notifyEmployee(db, {
    email: d.email, firstName: d.firstName, created: account.kind === 'created',
    companyName: String(org?.name ?? 'Votre entreprise'), courseTitles: [String(course?.title ?? 'Formation')],
  })
  await logAuditEvent({
    eventType: 'enterprise.license_transferred', actorType: 'admin', actorId: admin.id, actorEmail: admin.email,
    subjectUserId: account.userId, method: 'admin_panel', outcome: 'success', ip, userAgent, reason: d.reason,
    metadata: { orderId: lic.order_id, licenseId: d.licenseId, accountCreated: account.kind === 'created', notified },
  })
  revalidatePath(`/admin/enterprise/${lic.order_id}`)
  return { ok: true, message: `Licence transférée.${notified ? '' : " L'e-mail n'a pas pu être envoyé."}` }
}

async function refuseTransfer(
  admin: { id: string; email: string | null }, licenseId: string, orderId: string, code: string,
  ip: string | null, userAgent: string | null,
): Promise<EnterpriseActionResult> {
  await logAuditEvent({
    eventType: 'enterprise.license_transfer_refused', actorType: 'admin', actorId: admin.id, actorEmail: admin.email,
    method: 'admin_panel', outcome: 'failure', ip, userAgent, reason: code, metadata: { orderId, licenseId },
  })
  return { ok: false, message: enterpriseErrorMessage(code) }
}

// ── B2B-05 · materialise expiry of unassigned seats ────────────────────────

export async function expireEnterpriseLicenses(orderId: string): Promise<EnterpriseActionResult> {
  const admin = await requirePlatformAdmin()
  const { ip, userAgent } = await ctx()
  if (!Uuid.safeParse(orderId).success) return { ok: false, message: 'Commande invalide.' }
  const { data, error } = await createAdminClient().rpc('enterprise_expire_unassigned_licenses', { p_order_id: orderId })
  if (error) return fail(error)
  const n = Number(data ?? 0)
  await logAuditEvent({
    eventType: 'enterprise.licenses_expired', actorType: 'admin', actorId: admin.id, actorEmail: admin.email,
    method: 'admin_panel', outcome: 'success', ip, userAgent, metadata: { orderId, expired: n },
  })
  revalidatePath(`/admin/enterprise/${orderId}`)
  return { ok: true, message: n > 0 ? `${n} licence(s) non attribuée(s) marquée(s) expirée(s).` : 'Aucune licence à faire expirer.' }
}
