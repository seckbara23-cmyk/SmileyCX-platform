/**
 * Company orders (migration 071).
 *
 * Dependency-free, so that server and client components can both import it. The
 * rules live in the database; this module names them and says them in French.
 * The price shown before an order exists is a forecast of what the database
 * will compute, from the same sales terms (CGV, art. 10).
 */
import { isMissingObject } from '@/lib/supabase/missing-object'

export const ORDER_STATUSES = ['unpaid', 'paid', 'cancelled'] as const
export type EnterpriseOrderStatus = (typeof ORDER_STATUSES)[number]

export const LICENSE_STATUSES = ['unassigned', 'assigned', 'transferred', 'expired'] as const
export type EnterpriseLicenseStatus = (typeof LICENSE_STATUSES)[number]

export const ORDER_STATUS_LABELS: Record<EnterpriseOrderStatus, string> = {
  unpaid: 'Impayée',
  paid: 'Payée',
  cancelled: 'Annulée',
}

export const LICENSE_STATUS_LABELS: Record<EnterpriseLicenseStatus, string> = {
  unassigned: 'Non attribuée',
  assigned: 'Attribuée',
  transferred: 'Transférée',
  expired: 'Expirée',
}

/** How the company paid. The link is made by hand at Bictorys; its number starts with LIN-. */
export const PAYMENT_METHODS = ['payment_link', 'bank_transfer'] as const
export type EnterprisePaymentMethod = (typeof PAYMENT_METHODS)[number]
export const PAYMENT_METHOD_LABELS: Record<EnterprisePaymentMethod, string> = {
  payment_link: 'Lien de paiement Bictorys',
  bank_transfer: 'Virement',
}

export const LICENSE_OPEN_LABELS: Record<string, string> = {
  not_opened: 'Jamais ouverte : transfert possible',
  opened: 'Déjà ouverte : transfert impossible',
  unavailable: 'Ouverture non vérifiable : transfert refusé',
}

/** Access lasts six months from its assignment (CGV, art. 10.3). */
export const ACCESS_MONTHS = 6
export const QUOTE_VALID_DAYS = 30
/** An access goes past its six months only for a service failure, described in at least this many characters. */
export const SERVICE_FAILURE_REASON_MIN = 15
/** Seats of one order, and rows of one import. Matches 071. */
export const MAX_LICENSES = 1000
/** From this many people the price is agreed, not computed. */
export const AGREED_PRICE_FROM = 50

// ── Price ───────────────────────────────────────────────────────────────────

/** CGV, art. 10.2: by DISTINCT people. Null from 50 people. */
export function volumeDiscount(people: number): 0 | 5 | 10 | 15 | null {
  if (people < 5) return 0
  if (people < 10) return 5
  if (people < 20) return 10
  return people < AGREED_PRICE_FROM ? 15 : null
}

export interface QuotePrice {
  list: number
  /** Null when the price must be agreed. */
  percent: number | null
  volumeTotal: number | null
}

export function priceQuote(lines: { quantity: number; unitPrice: number }[], people: number): QuotePrice {
  const list = lines.reduce((s, l) => s + (l.quantity || 0) * (l.unitPrice || 0), 0)
  const percent = volumeDiscount(people)
  return { list, percent, volumeTotal: percent === null ? null : Math.round((list * (100 - percent)) / 100) }
}

// ── Refusals ────────────────────────────────────────────────────────────────

/** Every refusal the 071 functions raise, said in French for the administrator. */
export const ENTERPRISE_ERROR_MESSAGES: Record<string, string> = {
  enterprise_schema_missing:
    'Les commandes entreprise ne sont pas encore activées sur la plateforme. Rien n’a été enregistré.',
  enterprise_actor_not_admin: 'Action réservée à un administrateur actif de la plateforme.',
  enterprise_organization_not_found: 'Entreprise introuvable.',
  enterprise_contact_invalid: 'Indiquez le nom et l’adresse e-mail du contact responsable dans l’entreprise.',
  enterprise_lines_invalid: `Commande invalide : choisissez les formations et des quantités entières, ${MAX_LICENSES} licences au plus.`,
  enterprise_lines_duplicate_course: 'Une formation apparaît deux fois dans la commande.',
  enterprise_course_not_found: 'Formation introuvable.',
  enterprise_course_not_sellable: 'Cette formation ne peut pas être commandée : elle est gratuite, retirée du catalogue ou sans prix.',
  enterprise_people_invalid:
    'Nombre de personnes incohérent : il ne peut être ni inférieur au nombre de licences d’une même formation, ni supérieur au total des licences.',
  enterprise_agreed_total_required: 'À partir de 50 personnes, le prix se fait sur devis : indiquez le montant total convenu.',
  enterprise_agreed_total_invalid: 'Le montant convenu doit être un nombre entier de francs, sans dépasser le prix du catalogue.',
  enterprise_agreed_total_not_lower:
    'La remise de volume est déjà au moins aussi avantageuse que ce montant. Laissez le montant convenu vide.',
  enterprise_reason_required: 'Indiquez un motif (quelques mots suffisent).',
  enterprise_order_not_found: 'Commande introuvable.',
  enterprise_order_cancelled: 'Cette commande est annulée.',
  enterprise_order_unpaid: 'Commande impayée : aucun accès ne peut être ouvert avant le paiement complet.',
  enterprise_order_already_paid: 'Cette commande est déjà payée.',
  enterprise_billing_invalid: 'Indiquez la raison sociale de l’entreprise, et vérifiez la longueur des autres champs.',
  enterprise_invoice_before_payment: 'Le numéro de facture s’enregistre une fois la commande payée.',
  enterprise_invoice_already_used: 'Ce numéro de facture est déjà enregistré sur une autre commande.',
  enterprise_payment_method_invalid: 'Choisissez le moyen de paiement.',
  enterprise_link_reference_invalid: 'Indiquez le numéro du lien Bictorys. Il commence par LIN-.',
  enterprise_payment_reference_invalid:
    'Référence de paiement invalide. Indiquez la référence du virement donnée par la banque, ou choisissez « Lien de paiement Bictorys » pour un numéro LIN-.',
  enterprise_note_too_long: 'La note est trop longue (500 caractères au plus).',
  enterprise_amount_inconsistent: 'Le montant de la commande ne correspond plus à ses lignes. Contactez le support technique.',
  enterprise_amount_mismatch:
    'Le montant reçu n’est pas exactement celui de la commande. Un paiement partiel ou différent ne peut pas être enregistré.',
  enterprise_payment_date_future: 'Indiquez la date du paiement. Elle ne peut pas être dans le futur.',
  enterprise_payment_date_too_old: 'Cette date est antérieure de plus de 60 jours au devis. Vérifiez-la.',
  enterprise_quote_expired:
    'Le paiement est postérieur à la fin de validité du devis (30 jours). Créez une nouvelle commande, puis enregistrez-y ce paiement.',
  enterprise_confirmation_mismatch: 'Pour confirmer, recopiez exactement la référence de la commande.',
  enterprise_reference_already_used: 'Ce paiement est déjà enregistré sur une autre commande. Un paiement ne peut servir qu’une fois.',
  enterprise_payment_not_recorded: 'Aucun paiement n’est enregistré sur cette commande.',
  enterprise_payment_reversal_refused:
    'Correction impossible : au moins une licence de cette commande a déjà été attribuée.',
  enterprise_period_ended: 'Le délai de 6 mois est terminé : les licences non attribuées ont expiré, sans prolongation.',
  enterprise_course_not_ordered: 'Cette formation ne fait pas partie de la commande.',
  enterprise_start_in_past: 'La date de début est passée.',
  enterprise_start_after_period: 'La date de début tombe après la date limite d’attribution de la commande.',
  enterprise_end_before_start: 'L’échéance précède la date de début.',
  enterprise_end_beyond_six_months: 'L’échéance dépasse 6 mois après la date de début.',
  enterprise_already_has_access: 'Cette personne a déjà un accès actif à cette formation.',
  enterprise_no_license_left: 'Plus de licences disponibles pour cette formation.',
  enterprise_email_invalid: 'E-mail invalide.',
  enterprise_holder_mismatch: 'Le compte ne correspond pas à l’e-mail indiqué.',
  enterprise_account_inactive: 'Le compte de cette personne n’est pas actif.',
  enterprise_license_not_found: 'Licence introuvable.',
  enterprise_license_not_assigned: 'Cette licence n’est plus attribuée à cette personne : elle ne peut pas être transférée.',
  enterprise_access_ended: 'L’accès lié à cette licence est terminé : il ne peut pas être transféré.',
  enterprise_same_holder: 'La licence est déjà attribuée à cette personne.',
  enterprise_already_assigned: 'Cette personne a déjà une licence de cette formation sur cette commande.',
  enterprise_open_tracking_unavailable:
    'Transfert refusé : la plateforme ne peut pas vérifier que cette formation n’a jamais été ouverte par son titulaire. La licence reste à son nom.',
  enterprise_license_opened:
    'Transfert refusé : le titulaire a déjà ouvert cette formation. La licence est devenue nominative et ne peut plus être transférée.',
}

const GENERIC = 'L’opération n’a pas pu être effectuée. Réessayez ou contactez le support technique.'

/** The `enterprise_*` code a database refusal carries, or null. */
export function enterpriseErrorCode(err: unknown): string | null {
  const message = (err as { message?: unknown } | null)?.message
  const m = /\b(enterprise_[a-z_]+)\b/.exec(typeof message === 'string' ? message : '')
  return m && m[1] in ENTERPRISE_ERROR_MESSAGES ? m[1] : null
}

/** From a code, or from the error itself. A missing 071 object is « not enabled yet ». */
export function enterpriseErrorMessage(codeOrErr: unknown): string {
  if (isMissingObject(codeOrErr)) return ENTERPRISE_ERROR_MESSAGES.enterprise_schema_missing
  const code = typeof codeOrErr === 'string' ? codeOrErr : enterpriseErrorCode(codeOrErr)
  return (code && ENTERPRISE_ERROR_MESSAGES[code]) || GENERIC
}

// ── Formats ─────────────────────────────────────────────────────────────────

/** Whole francs, French grouping: 180000 → « 180 000 FCFA ». */
export function formatFcfa(amount: number | string): string {
  return `${Math.round(Number(amount)).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} FCFA`
}

/** Add calendar months the way PostgreSQL does: the day is clamped to the month's end. */
export function addMonthsUtc(date: Date, months: number): Date {
  const y = date.getUTCFullYear()
  const m = date.getUTCMonth() + months
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate()
  return new Date(Date.UTC(y, m, Math.min(date.getUTCDate(), last),
    date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds(), date.getUTCMilliseconds()))
}

/** YYYY-MM-DD of a UTC instant. Senegal is UTC+0, so this is also the local day. */
export function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10)
}

/** « 30 juin 2027 », from a day or an instant. */
export function frenchDay(value: string | null | undefined): string {
  if (!value) return '—'
  return new Date(value.length === 10 ? `${value}T00:00:00Z` : value)
    .toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
    .replace(/^1 /, '1er ')
}

/** The last day of a window that ends AT this instant (access, or assignment). */
export function lastDay(endsAt: string): string {
  return isoDay(new Date(new Date(endsAt).getTime() - 1))
}

/** Six calendar months later, as the database counts them: 31 August gives the last day of February. */
export function sixMonthsAfter(startsAt: string): string {
  const d = new Date(startsAt)
  const day = d.getUTCDate()
  d.setUTCDate(1)
  d.setUTCMonth(d.getUTCMonth() + ACCESS_MONTHS)
  d.setUTCDate(Math.min(day, new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate()))
  return d.toISOString()
}

/** An unpaid quote past its 30 days. A payment made in time can still be recorded. */
export function isQuoteExpired(order: { status: string; quote_valid_until: string }, today = isoDay(new Date())): boolean {
  return order.status === 'unpaid' && order.quote_valid_until < today
}

/** The status shown for an order: an expired quote is not merely « unpaid ». */
export function orderLabel(order: { status: string; quote_valid_until: string }, today?: string): string {
  if (isQuoteExpired(order, today)) return 'Devis expiré'
  return ORDER_STATUS_LABELS[order.status as EnterpriseOrderStatus] ?? order.status
}

export interface QuoteTextInput {
  reference: string
  company: string
  contact: string
  lines: { label: string; quantity: number; unitPrice: number; total: number }[]
  people: number
  list: number
  percent: number
  agreed: boolean
  total: number
  validUntil: string
  assignUntil: string
}

/** The quote as plain text, to paste into an e-mail. It says what art. 10 requires, nothing more. */
export function quoteText(q: QuoteTextInput): string {
  return [
    `Devis ${q.reference}`,
    `Entreprise : ${q.company}`,
    `Contact responsable : ${q.contact}`,
    '',
    ...q.lines.map(l => `- ${l.label} : ${l.quantity} licence${l.quantity > 1 ? 's' : ''} × ${formatFcfa(l.unitPrice)} = ${formatFcfa(l.total)}`),
    '',
    `Nombre de personnes : ${q.people}`,
    ...(q.total < q.list ? [`Prix du catalogue : ${formatFcfa(q.list)}`] : []),
    ...(q.agreed && q.total < q.list ? [`Tarif convenu : ${formatFcfa(q.total)}`] : []),
    ...(!q.agreed && q.percent > 0 ? [`Remise de volume : ${q.percent} %`] : []),
    `Total à payer : ${formatFcfa(q.total)}`,
    '',
    `Devis valable jusqu’au ${frenchDay(q.validUntil)}.`,
    'Les accès sont ouverts après le paiement complet.',
    `Les licences peuvent être attribuées jusqu’au ${frenchDay(q.assignUntil)}. Chaque accès dure 6 mois à partir de son attribution.`,
  ].join('\n')
}
