'use server'
/**
 * Company orders (migration 071).
 *
 * Every action: a verified platform administrator (`requirePlatformAdmin()`),
 * validated input, a record of what was done, and the database as the
 * authority. The 071 functions check the actor against `profiles` again, so a
 * bug in this file cannot make somebody else's call succeed.
 *
 * Nothing here trusts the browser beyond identifiers, what the administrator
 * typed and the text of the file: prices come from the catalogue in the
 * database, and the import that is confirmed is the one the SERVER stored.
 *
 * No provider is called. A payment is recorded by an administrator who saw the
 * money; the learner checkout, its webhook and public.payments are not involved.
 */

import { revalidatePath } from 'next/cache'
import { headers } from 'next/headers'
import { z } from 'zod'
import { createAdminClient } from '@/lib/supabase/admin'
import { requirePlatformAdmin } from '@/lib/auth/session'
import { logAuditEvent, type AuditEventType } from '@/lib/audit/log'
import { createLogger } from '@/lib/logger'
import { createOrganization } from '@/app/actions/organizations'
import { enterpriseErrorCode, enterpriseErrorMessage, MAX_LICENSES } from '@/lib/enterprise'
import { buildPreview, EMAIL_RE, type PreviewRow } from '@/lib/enterprise/import-preview'
import { parseCsv } from '@/lib/enterprise/csv'
import { assignLicense, ensureAccount, loadImportContext, loadOrder, notifyEmployee } from '@/lib/enterprise/server'
import { rateLimitDb } from '@/lib/rate-limit'

const log = createLogger('actions/enterprise')

// Paths that create accounts are limited per administrator, like registration
// and account creation in the administration.
const IMPORT_RATE_LIMIT   = { limit: 20, windowMs: 60 * 60 * 1000 }
const TRANSFER_RATE_LIMIT = { limit: 60, windowMs: 60 * 60 * 1000 }
const RATE_LIMITED = 'Trop d’opérations en peu de temps. Réessayez dans une heure.'

/** Employees handled by one call. The page calls again until none is left, so a long list never meets the time limit. */
const COMMIT_CHUNK = 8

export interface EnterpriseActionResult {
  ok: boolean
  message?: string
  id?: string
  /** A company created just before its order was refused: it must not be created twice. */
  organizationId?: string
}

const Uuid = z.string().uuid()
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

type Admin = Awaited<ReturnType<typeof requirePlatformAdmin>>
interface Caller { admin: Admin; ip: string | null; userAgent: string | null }

async function caller(): Promise<Caller> {
  const admin = await requirePlatformAdmin()
  const h = await headers()
  return {
    admin,
    ip: h.get('x-forwarded-for')?.split(',')[0]?.trim() ?? null,
    userAgent: (h.get('user-agent') ?? '').slice(0, 256) || null,
  }
}

function audit(c: Caller, eventType: AuditEventType, outcome: 'success' | 'failure', metadata: Record<string, unknown>, more: { reason?: string | null; subjectUserId?: string } = {}) {
  return logAuditEvent({
    eventType, outcome, metadata, ...more, actorType: 'admin', actorId: c.admin.id, actorEmail: c.admin.email,
    method: 'admin_panel', ip: c.ip, userAgent: c.userAgent,
  })
}

const fail = (err: unknown): EnterpriseActionResult => ({ ok: false, message: enterpriseErrorMessage(err) })
const refresh = (orderId: string) => { revalidatePath('/admin/enterprise'); revalidatePath(`/admin/enterprise/${orderId}`) }

// ── The quote ───────────────────────────────────────────────────────────────

const CreateOrderSchema = z.object({
  organizationId: Uuid.optional(),
  newOrganization: z.object({
    name: z.string().trim().min(2).max(120),
    industry: z.string().trim().max(80).optional().nullable(),
    country: z.string().trim().max(80).optional().nullable(),
  }).optional(),
  contact: z.object({
    name: z.string().trim().min(2).max(120),
    email: z.string().trim().max(254).regex(EMAIL_RE),
    phone: z.string().trim().max(40).optional().nullable(),
  }),
  lines: z.array(z.object({ courseId: Uuid, quantity: z.number().int().min(1).max(MAX_LICENSES) })).min(1).max(50),
  people: z.number().int().min(1).max(MAX_LICENSES),
  agreedTotal: z.number().int().min(1).optional().nullable(),
  agreedReason: z.string().trim().max(300).optional().nullable(),
  notes: z.string().trim().max(1000).optional().nullable(),
}).refine(v => Boolean(v.organizationId) !== Boolean(v.newOrganization))

export async function createEnterpriseOrder(input: z.input<typeof CreateOrderSchema>): Promise<EnterpriseActionResult> {
  const c = await caller()
  const parsed = CreateOrderSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, message: 'Commande incomplète : indiquez l’entreprise, le contact responsable et son e-mail, les formations, les quantités et le nombre de personnes.' }
  }
  const d = parsed.data
  const db = createAdminClient()

  // Before anything is written: is the feature there at all?
  const { error: missing } = await db.from('enterprise_orders').select('id').limit(1)
  if (missing) return fail(missing)

  let organizationId = d.organizationId
  if (!organizationId && d.newOrganization) {
    const created = await createOrganization(d.newOrganization)
    if (!created.ok || !created.id) return { ok: false, message: created.message ?? 'L’entreprise n’a pas pu être créée.' }
    organizationId = created.id
  }

  const { data, error } = await db.rpc('admin_create_enterprise_order', {
    p_organization_id: organizationId, p_lines: d.lines, p_people: d.people, p_contact: d.contact,
    p_agreed_total: d.agreedTotal ?? null, p_agreed_reason: d.agreedReason || null, p_notes: d.notes || null, p_actor_id: c.admin.id,
  })
  if (error || !data) {
    log.warn({ code: enterpriseErrorCode(error) }, 'company order refused')
    return { ...fail(error), ...(d.newOrganization ? { organizationId } : {}) }
  }
  const o = data as { id: string; reference: string; totalAmount: number; licenses: number }
  await audit(c, 'enterprise.order_created', 'success',
    { orderId: o.id, orderReference: o.reference, organizationId, totalAmount: o.totalAmount, licenses: o.licenses })
  revalidatePath('/admin/enterprise')
  return { ok: true, id: o.id }
}

export async function cancelEnterpriseOrder(input: { orderId: string; reason: string }): Promise<EnterpriseActionResult> {
  const c = await caller()
  const parsed = z.object({ orderId: Uuid, reason: z.string().trim().min(5).max(300) }).safeParse(input)
  if (!parsed.success) return { ok: false, message: enterpriseErrorMessage('enterprise_reason_required') }
  const { orderId, reason } = parsed.data
  const { error } = await createAdminClient().rpc('enterprise_cancel_order', { p_order_id: orderId, p_reason: reason, p_actor_id: c.admin.id })
  if (error) return fail(error)
  await audit(c, 'enterprise.order_cancelled', 'success', { orderId }, { reason })
  refresh(orderId)
  return { ok: true, message: 'Commande annulée.' }
}

const BillingSchema = z.object({
  orderId: Uuid,
  name: z.string().trim().min(2).max(160),
  address: z.string().trim().max(300),
  ninea: z.string().trim().max(40),
  invoiceNumber: z.string().trim().max(60),
})

export async function saveEnterpriseBilling(input: z.input<typeof BillingSchema>): Promise<EnterpriseActionResult> {
  const c = await caller()
  const parsed = BillingSchema.safeParse(input)
  if (!parsed.success) return { ok: false, message: enterpriseErrorMessage('enterprise_billing_invalid') }
  const { orderId, ...billing } = parsed.data
  const { error } = await createAdminClient().rpc('enterprise_set_billing', { p_order_id: orderId, p_billing: billing, p_actor_id: c.admin.id })
  if (error) return fail(error)
  await audit(c, 'enterprise.billing_updated', 'success', { orderId, invoiceNumber: billing.invoiceNumber || null })
  refresh(orderId)
  return { ok: true, message: 'Informations de facturation enregistrées.' }
}

// ── The payment ─────────────────────────────────────────────────────────────

const PaymentSchema = z.object({
  orderId: Uuid,
  method: z.string().max(40),
  externalReference: z.string().max(120),
  amount: z.number().finite(),
  paidOn: Day,
  confirmation: z.string().max(60),
  note: z.string().max(600).optional().nullable(),
})

/** « I saw this money. » The database checks everything and writes the success to the audit log with it. */
export async function recordEnterprisePayment(input: z.input<typeof PaymentSchema>): Promise<EnterpriseActionResult> {
  const c = await caller()
  const parsed = PaymentSchema.safeParse(input)
  if (!parsed.success) return { ok: false, message: 'Paiement incomplet : indiquez le moyen, la référence, le montant reçu et la date.' }
  const d = parsed.data
  const { data, error } = await createAdminClient().rpc('enterprise_record_payment', {
    p_order_id: d.orderId, p_method: d.method, p_external_reference: d.externalReference, p_amount: d.amount,
    p_paid_on: d.paidOn, p_confirmation: d.confirmation, p_note: d.note || null,
    p_actor_id: c.admin.id, p_actor_email: c.admin.email, p_ip: c.ip, p_user_agent: c.userAgent,
  })
  if (error) {
    await audit(c, 'enterprise.payment_record_refused', 'failure',
      { orderId: d.orderId, method: d.method, amount: d.amount, externalReference: d.externalReference }, { reason: enterpriseErrorCode(error) ?? 'database_error' })
    return fail(error)
  }
  refresh(d.orderId)
  return {
    ok: true,
    message: (data as { result?: string })?.result === 'already_recorded'
      ? 'Ce paiement était déjà enregistré.'
      : 'Paiement enregistré : la commande est payée. Vous pouvez importer les collaborateurs.',
  }
}

const ReversalSchema = z.object({ orderId: Uuid, reason: z.string().trim().min(5).max(300), confirmation: z.string().max(60) })

export async function reverseEnterprisePayment(input: z.input<typeof ReversalSchema>): Promise<EnterpriseActionResult> {
  const c = await caller()
  const parsed = ReversalSchema.safeParse(input)
  if (!parsed.success) return { ok: false, message: enterpriseErrorMessage('enterprise_reason_required') }
  const d = parsed.data
  const { error } = await createAdminClient().rpc('enterprise_reverse_payment', {
    p_order_id: d.orderId, p_reason: d.reason, p_confirmation: d.confirmation,
    p_actor_id: c.admin.id, p_actor_email: c.admin.email, p_ip: c.ip, p_user_agent: c.userAgent,
  })
  if (error) {
    await audit(c, 'enterprise.payment_reversal_refused', 'failure', { orderId: d.orderId }, { reason: enterpriseErrorCode(error) ?? 'database_error' })
    return fail(error)
  }
  refresh(d.orderId)
  return { ok: true, message: 'Enregistrement corrigé : la commande est de nouveau impayée. Aucun argent n’a été déplacé.' }
}

// ── The employees: preview, then confirm ────────────────────────────────────

export interface ImportPreviewResult extends EnterpriseActionResult {
  batchId?: string
  rows?: PreviewRow[]
  ready?: number
  errors?: number
  alreadyAssigned?: number
}

const PreviewSchema = z.object({
  orderId: Uuid,
  fileName: z.string().trim().max(200).optional().nullable(),
  csv: z.string().min(1).max(1_000_000),
})

export async function previewEnterpriseImport(input: z.input<typeof PreviewSchema>): Promise<ImportPreviewResult> {
  const c = await caller()
  const parsed = PreviewSchema.safeParse(input)
  if (!parsed.success) return { ok: false, message: 'Fichier vide ou trop volumineux (1 Mo au plus).' }
  const db = createAdminClient()
  const { order, error } = await loadOrder(db, parsed.data.orderId)
  if (error || !order) return fail(error ?? 'enterprise_order_not_found')
  if (order.status === 'cancelled') return fail('enterprise_order_cancelled')

  // The e-mails first, so that the context can say who already exists.
  let emails: string[] = []
  try {
    emails = parseCsv(parsed.data.csv).records.slice(1).flat().map(v => v.trim().toLowerCase()).filter(v => EMAIL_RE.test(v))
  } catch { /* buildPreview reports the file error */ }
  const context = await loadImportContext(db, order, emails)
  if (!context) return { ok: false, message: 'Les données de la commande n’ont pas pu être lues. Réessayez dans un instant.' }
  const preview = buildPreview(parsed.data.csv, context)
  if (preview.fileError) return { ok: false, message: preview.fileError }

  const { data: batch, error: batchError } = await db.from('enterprise_import_batches').insert({
    order_id: order.id, organization_id: order.organization_id, file_name: parsed.data.fileName || null,
    status: 'previewed', row_count: preview.rows.length, ready_count: preview.ready, error_count: preview.errors,
    created_by: c.admin.id,
  }).select('id').single()
  if (batchError || !batch) return fail(batchError)

  const { error: rowsError } = await db.from('enterprise_import_rows').insert(preview.rows.map(r => ({
    batch_id: batch.id, row_number: r.rowNumber, first_name: r.firstName || null, last_name: r.lastName || null,
    email: r.email || null, phone: r.phone || null, job_title: r.jobTitle || null, course_codes: r.courseCodes,
    start_date: r.startDate, end_date: r.endDate, status: r.status, message: r.messages.join(' ').slice(0, 500) || null,
  })))
  if (rowsError) return fail(rowsError)

  await audit(c, 'enterprise.import_previewed', 'success',
    { orderId: order.id, batchId: batch.id, rows: preview.rows.length, ready: preview.ready, errors: preview.errors })
  return {
    ok: true, batchId: batch.id, rows: preview.rows, ready: preview.ready, errors: preview.errors, alreadyAssigned: preview.alreadyAssigned,
  }
}

interface StoredRow {
  id: string; first_name: string | null; last_name: string | null; email: string | null
  course_codes: string[]; start_date: string | null; end_date: string | null
}

export interface ImportCommitResult extends EnterpriseActionResult {
  /** Employees still to handle: the page calls again until this is 0. */
  remaining?: number
  failures?: { email: string; message: string }[]
}

/**
 * Handle the next rows the SERVER marked « prête » in this batch. Rows in error
 * never block the others. Calling again is safe: a licence is given once per
 * (order, e-mail, course), and a handled row is not taken again.
 */
export async function commitEnterpriseImport(batchId: string): Promise<ImportCommitResult> {
  const c = await caller()
  if (!Uuid.safeParse(batchId).success) return { ok: false, message: 'Import introuvable.' }
  const db = createAdminClient()

  const { data: batch, error: batchError } = await db.from('enterprise_import_batches')
    .select('id, order_id, status').eq('id', batchId).maybeSingle()
  if (batchError) return fail(batchError)
  if (!batch) return { ok: false, message: 'Import introuvable.' }
  if (batch.status === 'committed') return { ok: false, message: 'Cet import est déjà terminé. Importez de nouveau le fichier pour un nouvel aperçu.' }

  const { order, error } = await loadOrder(db, batch.order_id)
  if (error || !order) return fail(error ?? 'enterprise_order_not_found')
  // Nothing is created before 100 % payment, not even an account.
  if (order.status !== 'paid') return fail(order.status === 'cancelled' ? 'enterprise_order_cancelled' : 'enterprise_order_unpaid')
  if (batch.status === 'previewed') {
    if (!(await rateLimitDb(`enterprise-import:${c.admin.id}`, IMPORT_RATE_LIMIT)).success) return { ok: false, message: RATE_LIMITED }
    await db.from('enterprise_import_batches').update({ status: 'committing' }).eq('id', batchId)
  }

  const [{ data: rows, error: rowsError }, { data: courses, error: coursesError }, { data: org }] = await Promise.all([
    db.from('enterprise_import_rows').select('id, first_name, last_name, email, course_codes, start_date, end_date')
      .eq('batch_id', batchId).eq('status', 'ready').order('row_number').limit(COMMIT_CHUNK),
    db.from('courses').select('id, code, title').not('code', 'is', null),
    db.from('organizations').select('name').eq('id', order.organization_id).maybeSingle(),
  ])
  if (rowsError || coursesError) return fail(rowsError ?? coursesError)
  const byCode = new Map(((courses ?? []) as { id: string; code: string; title: string }[]).map(x => [x.code.toUpperCase(), x]))
  const companyName = String(org?.name ?? 'Votre entreprise')

  const failures: { email: string; message: string }[] = []
  for (const row of (rows ?? []) as StoredRow[]) {
    const email = (row.email ?? '').toLowerCase()
    const messages: string[] = []
    const opened: { title: string; startsAt: string; expiresAt: string }[] = []
    let holds = false
    const account = await ensureAccount(db, { email, firstName: row.first_name ?? '', lastName: row.last_name ?? '' })
    if (account.kind === 'refused') {
      messages.push(account.message)
    } else {
      for (const code of row.course_codes) {
        const course = byCode.get(code.toUpperCase())
        if (!course) { messages.push(`${code} : formation inconnue.`); continue }
        const r = await assignLicense(db, {
          orderId: order.id, courseId: course.id, userId: account.userId, email,
          startDate: row.start_date, endDate: row.end_date, actorId: c.admin.id,
        })
        if (r.kind === 'refused') { messages.push(`${code} : ${r.message}`); continue }
        holds = true
        if (r.kind === 'assigned') opened.push({ title: course.title, startsAt: r.startsAt, expiresAt: r.expiresAt })
      }
    }
    let notified: boolean | null = null
    if (account.kind !== 'refused' && opened.length > 0) {
      notified = await notifyEmployee(db, {
        email, firstName: row.first_name ?? '', needsPassword: account.needsPassword, companyName,
        courseTitles: opened.map(o => o.title), startsAt: opened[0].startsAt, expiresAt: opened[0].expiresAt,
      })
      if (!notified) messages.push('L’accès est ouvert, mais l’e-mail n’a pas pu être envoyé.')
    }
    if (messages.length) failures.push({ email, message: messages.join(' ') })
    const { error: rowError } = await db.from('enterprise_import_rows').update({
      status: holds ? 'committed' : 'failed',
      message: (messages.join(' ') || `Accès ouvert${account.kind === 'created' ? ', compte créé' : ''}.`).slice(0, 500),
      result: { account: account.kind, assigned: opened.length, notified },
    }).eq('id', row.id)
    // Without its mark the row would be taken again, for ever.
    if (rowError) return { ...fail(rowError), failures }
  }

  const left = await db.from('enterprise_import_rows').select('id', { count: 'exact', head: true }).eq('batch_id', batchId).eq('status', 'ready')
  if (left.error || left.count === null) return { ...fail(left.error), failures }
  if (left.count > 0) return { ok: true, remaining: left.count, failures }

  const done = await db.from('enterprise_import_rows').select('id', { count: 'exact', head: true }).eq('batch_id', batchId).eq('status', 'committed')
  const committed = done.count ?? 0
  await db.from('enterprise_import_batches')
    .update({ status: 'committed', committed_count: committed, committed_at: new Date().toISOString() }).eq('id', batchId)
  await audit(c, 'enterprise.import_committed', 'success', { orderId: order.id, batchId, committed })
  refresh(order.id)
  return {
    ok: true, remaining: 0, failures,
    message: `Import terminé : ${committed} ${committed > 1 ? 'collaborateurs ont' : 'collaborateur a'} accès à ${committed > 1 ? 'leurs' : 'ses'} formations.`,
  }
}

// ── Transfer ────────────────────────────────────────────────────────────────

const TransferSchema = z.object({
  licenseId: Uuid,
  email: z.string().trim().toLowerCase().max(254).regex(EMAIL_RE),
  firstName: z.string().trim().min(1).max(120),
  lastName: z.string().trim().min(1).max(120),
  reason: z.string().trim().min(3).max(300),
})

export async function transferEnterpriseLicense(input: z.input<typeof TransferSchema>): Promise<EnterpriseActionResult> {
  const c = await caller()
  const parsed = TransferSchema.safeParse(input)
  if (!parsed.success) return { ok: false, message: 'Renseignez le prénom, le nom, un e-mail valide et un motif.' }
  const d = parsed.data
  if (!(await rateLimitDb(`enterprise-transfer:${c.admin.id}`, TRANSFER_RATE_LIMIT)).success) return { ok: false, message: RATE_LIMITED }
  const db = createAdminClient()

  const { data: lic, error: licError } = await db.from('enterprise_licenses')
    .select('id, order_id, organization_id, course_id, holder_email').eq('id', d.licenseId).maybeSingle()
  if (licError || !lic) return fail(licError ?? 'enterprise_license_not_found')
  const refuse = async (code: string) => {
    await audit(c, 'enterprise.license_transfer_refused', 'failure', { orderId: lic.order_id, licenseId: d.licenseId }, { reason: code })
    return fail(code)
  }

  // Before any account is created: a refused transfer must create nothing.
  if (lic.holder_email === d.email) return refuse('enterprise_same_holder')
  const { data: states, error: stateError } = await db.rpc('enterprise_license_open_states', { p_order_id: lic.order_id })
  if (stateError) return fail(stateError)
  const state = ((states ?? []) as { license_id: string; open_state: string }[]).find(s => s.license_id === d.licenseId)?.open_state
  if (state === undefined) return refuse('enterprise_license_not_assigned')
  if (state !== 'not_opened') return refuse(state === 'opened' ? 'enterprise_license_opened' : 'enterprise_open_tracking_unavailable')

  const account = await ensureAccount(db, { email: d.email, firstName: d.firstName, lastName: d.lastName })
  if (account.kind === 'refused') return { ok: false, message: account.message }
  const { data: moved, error } = await db.rpc('enterprise_transfer_license', {
    p_license_id: d.licenseId, p_new_user_id: account.userId, p_new_email: d.email, p_actor_id: c.admin.id, p_reason: d.reason,
  })
  if (error || !moved) return refuse(enterpriseErrorCode(error) ?? 'database_error')

  const [{ data: course }, { data: org }] = await Promise.all([
    db.from('courses').select('title').eq('id', lic.course_id).maybeSingle(),
    db.from('organizations').select('name').eq('id', lic.organization_id).maybeSingle(),
  ])
  const m = moved as { startsAt: string; expiresAt: string }
  const notified = await notifyEmployee(db, {
    email: d.email, firstName: d.firstName, needsPassword: account.needsPassword, startsAt: m.startsAt, expiresAt: m.expiresAt,
    companyName: String(org?.name ?? 'Votre entreprise'), courseTitles: [String(course?.title ?? 'Formation')],
  })
  await audit(c, 'enterprise.license_transferred', 'success',
    { orderId: lic.order_id, licenseId: d.licenseId, accountCreated: account.kind === 'created', notified },
    { reason: d.reason, subjectUserId: account.userId })
  refresh(lic.order_id as string)
  return { ok: true, message: `Licence transférée. La date de fin d’accès ne change pas.${notified ? '' : ' L’e-mail n’a pas pu être envoyé.'}` }
}

// ── Expiry of the licences never given ──────────────────────────────────────

export async function expireEnterpriseLicenses(orderId: string): Promise<EnterpriseActionResult> {
  const c = await caller()
  if (!Uuid.safeParse(orderId).success) return { ok: false, message: 'Commande introuvable.' }
  const { data, error } = await createAdminClient().rpc('enterprise_expire_unassigned_licenses', { p_order_id: orderId })
  if (error) return fail(error)
  const n = Number(data ?? 0)
  await audit(c, 'enterprise.licenses_expired', 'success', { orderId, expired: n })
  refresh(orderId)
  return { ok: true, message: n > 0 ? `${n} licence${n > 1 ? 's' : ''} expirée${n > 1 ? 's' : ''}.` : 'Aucune licence à faire expirer.' }
}
