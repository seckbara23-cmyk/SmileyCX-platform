'use server'
/**
 * Bictorys checkout initiation — CX-BICTORYS-02.
 *
 * The same rules as the PayTech checkout it replaces (XP-PAYTECH-01/04), with
 * Bictorys as the only provider of NEW payments:
 *
 *   * NOTHING THE BROWSER SENDS IS TRUSTED except the course id or pack code
 *     and the ticked boxes. Price (whole XOF), title, eligibility, the payer and
 *     the order reference are derived here.
 *   * ONE CHARGEABLE ATTEMPT AT A TIME per learner and course, across courses
 *     and packs. An OPENED attempt (token stored, URL handed out) may have been
 *     paid, so it is never superseded on a guess: its own provider is asked.
 *   * The charge id is persisted (compare-and-set) BEFORE the payment link
 *     is handed out. Bictorys documents no idempotency key for charges.
 *   * It grants no access and completes nothing: completion is the shared
 *     reconciliation procedure → the single chokepoint → complete_payment().
 *
 * A legacy PayTech attempt still in flight is asked about through PayTech, and
 * is never resumed: no learner is sent back to a PayTech page.
 */

import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { resolveCourseAccessById } from '@/lib/auth/course-access'
import {
  BICTORYS_CLOSE_AFTER_MS,
  BICTORYS_CURRENCY,
  BICTORYS_MIN_AMOUNT,
  BICTORYS_TIMEOUT_MS,
  BictorysApiError,
  bictorysLinkResumable,
  createHostedCharge,
  isValidBictorysRedirectUrl,
} from '@/lib/payments/bictorys/client'
import { bictorysReturnUrls, resolveBictorysConfig } from '@/lib/payments/bictorys/config'
import { bictorysCheckoutAvailability, bictorysCheckoutAvailabilityFor } from '@/lib/payments/providers'
import { paymentDatabaseAuthority } from '@/lib/payments/payment-database-guard'
import { mintReference } from '@/lib/payments/paytech-callbacks'
import { purchaseBlocker } from '@/lib/payments/purchase-eligibility'
import { closeUnopenedAttempt } from '@/lib/payments/payment-completion'
import { paymentExceptionBlock } from '@/lib/payments/payment-exceptions'
import { PAYMENT_COLUMNS, type PaymentRow } from '@/lib/payments/reconcile-core'
import { reconcileStoredPayment } from '@/lib/payments/bictorys/reconcile'
import { UuidSchema } from '@/lib/validation/schemas'
import {
  checkCheckoutConsent,
  checkoutConsentRecord,
  type CheckoutConsent,
  type CheckoutConsentRecord,
} from '@/lib/legal/checkout-consent'
import {
  packCodeFrom,
  loadPackForCheckout,
  packIdsContainingCourse,
  courseIdsOfPack,
} from '@/lib/commerce/packs'
import { createLogger } from '@/lib/logger'

const log = createLogger('actions/bictorys-checkout')

export interface CheckoutResult {
  /** Where to pay. Always HTTPS on bictorys.com when present. */
  redirectUrl?: string
  /** The same hosted page as an attempt this learner had already opened. */
  resumed?: boolean
  /** A same-site path the learner should go to instead (they now have access). */
  accessUrl?: string
  /** A French, non-leaking message. Never a provider string. */
  error?: string
  /** The order reference the result concerns, so support can find it. */
  reference?: string
}

/** Longer than one provider round trip, so a concurrent click never closes an attempt being opened. */
const INITIALISATION_GRACE_MS = 2 * BICTORYS_TIMEOUT_MS + 30_000

const MSG = {
  unavailable:  "Le paiement en ligne n'est pas disponible actuellement.",
  signIn:       'Vous devez être connecté pour effectuer un achat.',
  notFound:     'Formation introuvable.',
  entitled:     'Vous avez déjà accès à cette formation.',
  unverified:   'Confirmez votre adresse email avant de régler une formation.',
  inactive:     "Votre compte n'est pas actif. Contactez-nous.",
  notPayable:   "Cette formation n'est pas réglable en ligne.",
  conflict:     "Votre accès à cette formation fait l'objet d'une régularisation. Contactez-nous avant tout paiement.",
  initialising: "Un paiement est en cours d'initialisation pour cette formation. Réessayez dans une minute.",
  verifying:    "Un paiement est déjà en cours de vérification pour cette formation. S'il a abouti, votre accès s'activera automatiquement dès sa confirmation ; sinon, contactez-nous en indiquant la référence ci-dessous. Aucun nouveau paiement n'a été créé.",
  failed:       "L'initialisation du paiement a échoué. Veuillez réessayer.",
  provider:     'Le service de paiement est momentanément indisponible. Veuillez réessayer.',
  inProgress:   'Un paiement est déjà en cours pour cette formation. Réessayez dans un instant.',
  exception:    "Un paiement précédent pour cette formation est en cours de vérification. Aucun nouveau paiement n'a été créé. Contactez-nous en indiquant la référence ci-dessous.",
  packInFlight: "Un paiement est déjà en cours pour un pack contenant cette formation. Terminez-le ou attendez sa confirmation ; aucun nouveau paiement n'a été créé.",
  courseInFlight: "Un paiement est déjà en cours pour une formation de ce pack. Terminez-le ou attendez sa confirmation ; aucun nouveau paiement n'a été créé.",
  packNotFound: 'Pack introuvable.',
  packNotPayable: "Ce pack n'est pas réglable en ligne pour le moment.",
  packOwned:    'Vous avez déjà accès à toutes les formations de ce pack.',
  packAck:      'Ce pack contient une formation que vous possédez déjà. Elle n’est ni remboursée ni remplacée : confirmez avoir lu l’avertissement avant de payer.',
  packAckChanged: 'Les formations que vous possédez ont changé depuis l’affichage de cette page. Rechargez-la et relisez l’avertissement avant de payer.',
  linkExpired:  'Votre page de paiement a expiré et nous n’avons reçu aucun paiement. Par sécurité, vous pourrez en ouvrir une nouvelle à partir de {heure}. Si vous venez de payer, votre accès s’activera automatiquement.',
  consent:      'Cochez les trois cases (conditions générales, accès immédiat et âge) avant de payer.',
  consentStale: 'Les conditions ont été mises à jour depuis l’affichage de cette page. Rechargez-la et relisez-les avant de payer.',
} as const

export async function startCheckout(input: {
  courseId: string
  consent: CheckoutConsent | null
}): Promise<CheckoutResult> {
  // ── 1. may this deployment take NEW payments? ──
  const availability = bictorysCheckoutAvailability()
  if (!availability.available) {
    log.warn({ blockedBy: availability.blockedBy }, 'checkout refused: checkout unavailable')
    return { error: MSG.unavailable }
  }

  // ── 2. who is paying — the session, never the request ──
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: MSG.signIn }
  if (!audienceAllows(user.id, 'course')) return { error: MSG.unavailable }

  // Nothing below may write unless this deployment may act on this database.
  if (!(await paymentDatabaseAuthority()).allowed) return { error: MSG.unavailable }

  const parsed = UuidSchema.safeParse(input?.courseId)
  if (!parsed.success) return { error: MSG.notFound }
  const courseId = parsed.data

  // ── 2b. the three boxes of CGV art. 4, before anything is read or asked ──
  const consentRefusal = consentRefused(input?.consent)
  if (consentRefusal) return { error: consentRefusal }

  // ── 3. eligibility — the single entitlement seam ──
  const access = await resolveCourseAccessById(courseId)
  if (access.allowed) return { error: MSG.entitled }
  if (access.reason === 'email_unverified') return { error: MSG.unverified }
  if (access.reason === 'account_inactive') return { error: MSG.inactive }

  // ── 4. the authoritative course record ──
  const admin = createAdminClient()
  const { data: course } = await admin
    .from('courses')
    .select('id, slug, title, price, currency, is_published')
    .eq('id', courseId)
    .maybeSingle()
  if (!course || !course.is_published) return { error: MSG.notFound }
  if (course.currency !== BICTORYS_CURRENCY) {
    log.error({ courseId }, 'course is not priced in XOF; refusing checkout')
    return { error: MSG.notPayable }
  }
  const price = Number(course.price)
  if (!Number.isInteger(price) || price < BICTORYS_MIN_AMOUNT) {
    log.error({ courseId }, 'course price is not a whole number of XOF the provider accepts')
    return { error: MSG.notPayable }
  }
  const accessUrl = `/courses/${encodeURIComponent(String(course.slug))}`

  // ── 5. would complete_payment fulfil it? Refuse BEFORE the money moves ──
  if (await purchaseBlocker(user.id, courseId)) return { error: MSG.conflict }

  // ── 5b. might an earlier, closed attempt have been paid? ──
  const held = await paymentExceptionBlock(user.id, courseId)
  if (held.unreadable) return { error: MSG.failed }
  if (held.reference) return { error: MSG.exception, reference: held.reference }

  // ── 6. an attempt already in flight for this course? ──
  const { data: inflight, error: inflightError } = await admin
    .from('payments')
    .select(PAYMENT_COLUMNS)
    .eq('user_id', user.id)
    .eq('course_id', courseId)
    .in('status', ['pending', 'processing'])
    .maybeSingle()
  if (inflightError) {
    log.error({ courseId }, 'could not read the in-flight payment')
    return { error: MSG.failed }
  }
  if (inflight) {
    const settled = await settleInflight(inflight as PaymentRow, { sameProduct: true, accessUrl })
    if (settled) return settled
  }

  // ── 6b. a pack in flight that contains this course? ──
  const containing = await inflightPacksContaining(user.id, courseId)
  if (containing === null) return { error: MSG.failed }
  for (const row of containing) {
    const settled = await settleInflight(row, { sameProduct: false, accessUrl, otherInFlight: MSG.packInFlight })
    if (settled) return settled
  }

  // ── 7. re-check AFTER the in-flight reads (safeguard 5) ──
  const recheck = await resolveCourseAccessById(courseId)
  if (recheck.allowed) return { accessUrl }
  if (await purchaseBlocker(user.id, courseId)) return { error: MSG.conflict }
  const heldNow = await paymentExceptionBlock(user.id, courseId)
  if (heldNow.unreadable) return { error: MSG.failed }
  if (heldNow.reference) return { error: MSG.exception, reference: heldNow.reference }

  return openAttempt({
    userId: user.id,
    product: { kind: 'course', id: courseId, price, courseIds: [courseId] },
    legal: checkoutConsentRecord(new Date()),
  })
}

/** Buy a fixed pack: one payment, every course of the pack opened at the same instant (065). */
export async function startPackCheckout(input: {
  packCode: string
  acknowledgedCourseIds?: string[]
  consent: CheckoutConsent | null
}): Promise<CheckoutResult> {
  const availability = bictorysCheckoutAvailability()
  if (!availability.available) {
    log.warn({ blockedBy: availability.blockedBy }, 'pack checkout refused: checkout unavailable')
    return { error: MSG.unavailable }
  }
  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return { error: MSG.signIn }
  if (!audienceAllows(user.id, 'pack')) return { error: MSG.unavailable }
  if (!(await paymentDatabaseAuthority()).allowed) return { error: MSG.unavailable }

  const code = packCodeFrom(input?.packCode)
  if (!code) return { error: MSG.packNotFound }
  const consentRefusal = consentRefused(input?.consent)
  if (consentRefusal) return { error: consentRefusal }

  // ── 3. the authoritative pack: price and composition from the database ──
  const pack = await loadPackForCheckout(code)
  if (pack === undefined) return { error: MSG.failed }
  if (!pack || !pack.isPublished) return { error: MSG.packNotFound }
  if (pack.currency !== BICTORYS_CURRENCY || !Number.isInteger(pack.price) || pack.price < BICTORYS_MIN_AMOUNT) {
    log.error({ pack: pack.code }, 'pack price is not a whole number of XOF the provider accepts')
    return { error: MSG.packNotPayable }
  }
  if (pack.courses.length === 0 || pack.courses.some(c => !c.isPublished || c.currency !== BICTORYS_CURRENCY)) {
    log.error({ pack: pack.code }, 'a course of the pack is not sellable')
    return { error: MSG.packNotPayable }
  }
  const courseIds = pack.courses.map(c => c.id)
  const accessUrl = '/dashboard'

  // ── 4. eligibility, course by course ──
  const owned = await ownedCourses(courseIds)
  if (owned === 'email_unverified') return { error: MSG.unverified }
  if (owned === 'account_inactive') return { error: MSG.inactive }
  if (owned.length === courseIds.length) return { error: MSG.packOwned }

  // ── 4b. the warning, acknowledged for exactly what the learner owns ──
  const acknowledged = acknowledgedIds(input?.acknowledgedCourseIds)
  if (acknowledged === null || !sameSet(acknowledged, owned)) {
    if (acknowledged !== null && acknowledged.length === 0 && owned.length > 0) {
      const titles = pack.courses.filter(c => owned.includes(c.id)).map(c => c.title).join(', ')
      return { error: `${MSG.packAck} (${titles})` }
    }
    return { error: MSG.packAckChanged }
  }

  // ── 5. would complete_payment fulfil it, for every course? ──
  for (const courseId of courseIds) {
    if (await purchaseBlocker(user.id, courseId)) return { error: MSG.conflict }
    const held = await paymentExceptionBlock(user.id, courseId)
    if (held.unreadable) return { error: MSG.failed }
    if (held.reference) return { error: MSG.exception, reference: held.reference }
  }

  // ── 6. this pack, or anything overlapping it, already in flight? ──
  const admin = createAdminClient()
  const { data: inflight, error: inflightError } = await admin
    .from('payments')
    .select(PAYMENT_COLUMNS)
    .eq('user_id', user.id)
    .eq('pack_id', pack.id)
    .in('status', ['pending', 'processing'])
    .maybeSingle()
  if (inflightError) {
    log.error({ pack: pack.code }, 'could not read the in-flight pack payment')
    return { error: MSG.failed }
  }
  if (inflight) {
    const settled = await settleInflight(inflight as PaymentRow, { sameProduct: true, accessUrl })
    if (settled) return settled
  }
  const overlapping = await inflightOverlapping(user.id, pack.id, courseIds)
  if (overlapping === null) return { error: MSG.failed }
  for (const row of overlapping) {
    const settled = await settleInflight(row, { sameProduct: false, accessUrl, otherInFlight: MSG.courseInFlight })
    if (settled) return settled
  }

  // ── 7. re-check AFTER the in-flight reads ──
  const ownedNow = await ownedCourses(courseIds)
  if (ownedNow === 'email_unverified') return { error: MSG.unverified }
  if (ownedNow === 'account_inactive') return { error: MSG.inactive }
  if (ownedNow.length === courseIds.length) return { accessUrl }
  if (!sameSet(ownedNow, owned)) return { error: MSG.packAckChanged }
  for (const courseId of courseIds) {
    if (await purchaseBlocker(user.id, courseId)) return { error: MSG.conflict }
    const heldNow = await paymentExceptionBlock(user.id, courseId)
    if (heldNow.unreadable) return { error: MSG.failed }
    if (heldNow.reference) return { error: MSG.exception, reference: heldNow.reference }
  }

  return openAttempt({
    userId: user.id,
    product: { kind: 'pack', id: pack.id, price: pack.price, courseIds, metadata: { code: pack.code, courseIds, ownedCourseIds: owned } },
    legal: checkoutConsentRecord(new Date()),
  })
}

// ── shared by both actions ──────────────────────────────────────────────────

/**
 * What to do with an attempt already in flight. `null`: a fresh attempt may be opened.
 *
 *   never opened, young  → « en cours d'initialisation »
 *   never opened, stale  → closed (it cannot have been paid), then null
 *   paid                 → the learner goes in
 *   failed / cancelled / expired → null
 *   pending              → a Bictorys attempt of the same product: the same hosted page,
 *                          `resumed`, or once it has expired, when a new one may be opened;
 *                          anything else (another product, a legacy PayTech
 *                          page): refused with its reference
 *   unknown              → nothing opened, « en cours de vérification »
 */
async function settleInflight(
  row: PaymentRow,
  opts: { sameProduct: boolean; accessUrl: string; otherInFlight?: string },
): Promise<CheckoutResult | null> {
  if (!row.provider_token) {
    const age = Date.now() - new Date(row.created_at).getTime()
    if (row.provider === 'bictorys' && age < INITIALISATION_GRACE_MS) return { error: MSG.initialising }
    const { changed } = await closeUnopenedAttempt({
      paymentId: row.id,
      failureReason: row.provider === 'bictorys' ? 'superseded_unopened' : 'superseded_legacy_intent',
    })
    if (!changed) return { error: MSG.inProgress }
    return null
  }
  if (row.provider !== 'bictorys' && row.provider !== 'paytech') {
    return { error: MSG.verifying, reference: row.reference }
  }

  // Opened: it may have been paid. Ask its own provider; never supersede on a guess.
  const result = await reconcileStoredPayment(row, { source: 'checkout' })
  switch (result.kind) {
    case 'completed':
    case 'already_completed':
      return { accessUrl: opts.accessUrl }
    case 'failed':
    case 'cancelled':
    case 'expired':
    case 'already_terminal':
      return null
    case 'pending': {
      if (!opts.sameProduct || row.provider !== 'bictorys') {
        return { error: opts.sameProduct ? MSG.verifying : (opts.otherInFlight ?? MSG.verifying), reference: row.reference }
      }
      if (!bictorysLinkResumable(row.created_at)) {
        // The page is dead, but a mobile payment started on it may still be confirmed.
        const reopens = new Date(new Date(row.created_at).getTime() + BICTORYS_CLOSE_AFTER_MS + 60_000)
          .toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit', timeZone: 'Africa/Dakar' })
        return { error: MSG.linkExpired.replace('{heure}', reopens), reference: row.reference }
      }
      const url = await storedCheckoutUrl(row.id)
      if (url) {
        log.info({ paymentId: row.id }, 'checkout resumed: the same hosted page offered again')
        return { redirectUrl: url, resumed: true, reference: row.reference }
      }
      return { error: MSG.verifying, reference: row.reference }
    }
    default:
      log.warn({ paymentId: row.id, result: result.kind }, 'checkout refused: earlier attempt unresolved')
      return { error: MSG.verifying, reference: row.reference }
  }
}

async function inflightPacksContaining(userId: string, courseId: string): Promise<PaymentRow[] | null> {
  const packIds = await packIdsContainingCourse(courseId)
  if (packIds.length === 0) return []
  const { data, error } = await createAdminClient()
    .from('payments')
    .select(PAYMENT_COLUMNS)
    .eq('user_id', userId)
    .in('status', ['pending', 'processing'])
    .in('pack_id', packIds)
  if (error) {
    log.error({ courseId }, 'could not read the in-flight pack payments')
    return null
  }
  return (Array.isArray(data) ? (data as unknown as PaymentRow[]) : [])
    .filter(r => typeof r.pack_id === 'string' && packIds.includes(r.pack_id))
}

async function inflightOverlapping(userId: string, packId: string, courseIds: string[]): Promise<PaymentRow[] | null> {
  const { data, error } = await createAdminClient()
    .from('payments')
    .select(PAYMENT_COLUMNS)
    .eq('user_id', userId)
    .in('status', ['pending', 'processing'])
  if (error) {
    log.error('could not read the in-flight payments of a pack buyer')
    return null
  }
  const rows = Array.isArray(data) ? (data as unknown as PaymentRow[]) : []
  const out: PaymentRow[] = []
  for (const r of rows) {
    if (typeof r.course_id === 'string' && courseIds.includes(r.course_id)) { out.push(r); continue }
    if (typeof r.pack_id === 'string' && r.pack_id !== packId) {
      const theirs = await courseIdsOfPack(r.pack_id)
      if (theirs.some(id => courseIds.includes(id))) out.push(r)
    }
  }
  return out
}

async function ownedCourses(courseIds: string[]): Promise<string[] | 'email_unverified' | 'account_inactive'> {
  const owned: string[] = []
  for (const id of courseIds) {
    const access = await resolveCourseAccessById(id)
    if (access.allowed) { owned.push(id); continue }
    if (access.reason === 'email_unverified') return 'email_unverified'
    if (access.reason === 'account_inactive') return 'account_inactive'
  }
  return owned
}

function acknowledgedIds(raw: unknown): string[] | null {
  if (raw === undefined) return []
  if (!Array.isArray(raw) || raw.length > 20) return null
  const ids: string[] = []
  for (const v of raw) {
    const parsed = UuidSchema.safeParse(v)
    if (!parsed.success) return null
    ids.push(parsed.data)
  }
  return ids
}

function sameSet(a: readonly string[], b: readonly string[]): boolean {
  const sa = new Set(a)
  const sb = new Set(b)
  return sa.size === sb.size && [...sa].every(x => sb.has(x))
}

/** The hosted page stored with an opened Bictorys attempt, if it is still a valid Bictorys URL. */
async function storedCheckoutUrl(paymentId: string): Promise<string | null> {
  const { data } = await createAdminClient()
    .from('payments')
    .select('metadata')
    .eq('id', paymentId)
    .maybeSingle()
  const url = (data?.metadata as { checkoutUrl?: unknown } | null)?.checkoutUrl
  return isValidBictorysRedirectUrl(url) ? url : null
}

interface Product {
  kind: 'course' | 'pack'
  id: string
  price: number
  /** Every course the attempt would open: re-checked for exceptions after the provider call. */
  courseIds: string[]
  /** For a pack: its code, its courses and the owned courses the learner acknowledged. */
  metadata?: Record<string, unknown>
}

/** The overlap refusal of 065's payments_offer_guard, with the other attempt's reference. */
function overlapRefusal(error: unknown): string | null {
  const e = error as { code?: string; details?: string; message?: string } | null
  if (!e || e.code !== 'P0001') return null
  const text = `${e.details ?? ''} ${e.message ?? ''}`
  if (!text.includes('inflight_overlap')) return null
  const m = /"reference"\s*:\s*"([A-Za-z0-9_-]{4,64})"/.exec(text)
  return m ? m[1] : ''
}

function consentRefused(raw: unknown): string | null {
  const check = checkCheckoutConsent(raw)
  if (check === 'accepted') return null
  return check === 'stale' ? MSG.consentStale : MSG.consent
}

/** The audience policy for the SESSION user. An unlisted pilot user is told checkout is unavailable. */
function audienceAllows(userId: string, product: 'course' | 'pack'): boolean {
  const policy = bictorysCheckoutAvailabilityFor(userId)
  if (policy.available) return true
  log.warn({ product, blockedBy: policy.blockedBy }, 'checkout refused: not admitted by the checkout audience')
  return false
}

/** Open ONE new attempt: a fresh row and reference, then the provider, then the token — only then a URL. */
async function openAttempt(args: {
  userId: string
  product: Product
  legal: CheckoutConsentRecord
}): Promise<CheckoutResult> {
  const admin = createAdminClient()
  const config = resolveBictorysConfig()
  const reference = mintReference()
  const isPack = args.product.kind === 'pack'
  const meta = isPack
    ? { provider: 'bictorys', pack: args.product.metadata ?? {}, legal: args.legal }
    : { provider: 'bictorys', legal: args.legal }

  // Provider identity is recorded at creation and never changes (063).
  const { data: created, error: insertError } = await admin
    .from('payments')
    .insert({
      user_id:       args.userId,
      course_id:     isPack ? null : args.product.id,
      pack_id:       isPack ? args.product.id : null,
      amount:        args.product.price,     // server-side price only
      currency:      BICTORYS_CURRENCY,
      // The payer chooses the instrument on the Bictorys page; the existing convention.
      method:        'card',
      status:        'pending',
      reference,
      provider:      'bictorys',
      provider_mode: config.providerMode,
      metadata:      meta,
    })
    .select('id')
    .single()
  if (insertError || !created) {
    if ((insertError as { code?: string } | null)?.code === '23505') return { error: MSG.inProgress }
    const other = overlapRefusal(insertError)
    if (other !== null) {
      return { error: isPack ? MSG.courseInFlight : MSG.packInFlight, ...(other ? { reference: other } : {}) }
    }
    log.error({ product: args.product.kind, id: args.product.id }, 'could not create the pending payment intent')
    return { error: MSG.failed }
  }
  const paymentId = created.id as string

  let charge
  try {
    charge = await createHostedCharge({ amount: args.product.price, reference, ...bictorysReturnUrls(reference) })
  } catch (err) {
    const reason = err instanceof BictorysApiError ? err.reason : 'unexpected'
    log.error({ paymentId, reason }, 'Bictorys refused to open a checkout')
    // Even on a timeout the learner never received a URL, so nothing can be paid
    // against this attempt. Close it so it cannot block the next click.
    await closeUnopenedAttempt({ paymentId, failureReason: `provider_request_${reason}` })
    return { error: MSG.provider }
  }

  // A report on an earlier attempt may have landed during the provider call. No URL has
  // been handed out yet, so this attempt can still be closed safely.
  for (const courseId of args.product.courseIds) {
    const heldAfter = await paymentExceptionBlock(args.userId, courseId)
    if (heldAfter.unreadable || heldAfter.reference) {
      await closeUnopenedAttempt({ paymentId, failureReason: 'superseded_by_exception' })
      return heldAfter.reference ? { error: MSG.exception, reference: heldAfter.reference } : { error: MSG.failed }
    }
  }

  // Persist the correlation key BEFORE handing out the URL — compare-and-set.
  const { data: persisted, error: tokenError } = await admin
    .from('payments')
    .update({
      provider_token:     charge.chargeId,
      provider_reference: reference,
      status:             'processing',
      metadata:           { ...meta, checkoutUrl: charge.redirectUrl },
    })
    .eq('id', paymentId)
    .eq('status', 'pending')
    .is('provider_token', null)
    .select('id')
  if (tokenError || !Array.isArray(persisted) || persisted.length !== 1) {
    log.error({ paymentId }, 'could not persist the Bictorys charge id; refusing to redirect')
    return { error: MSG.failed }
  }

  log.info({ paymentId, providerMode: charge.providerMode }, 'Bictorys checkout opened')
  return { redirectUrl: charge.redirectUrl }
}
