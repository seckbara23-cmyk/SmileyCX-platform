/**
 * Enterprise (B2B) orders — CX-RAPID-09, migration 071.
 *
 * Dependency-free so server and client components can both import it. The
 * rules themselves live in the database; this module only names them and says
 * them in French.
 */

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

export const PAYMENT_STATUS_LABELS: Record<string, string> = {
  pending: 'Lien en préparation',
  processing: 'Lien envoyé, en attente',
  completed: 'Payé',
  failed: 'Échoué',
  cancelled: 'Annulé',
  expired: 'Expiré',
}

/** Access lasts six months from attribution (cahier des charges B2B, §3). */
export const ACCESS_MONTHS = 6

/** The prefix that keeps enterprise payments apart from learner payments (SCX-). */
export const ENTERPRISE_PAYMENT_PREFIX = 'XPENT-'
export const ENTERPRISE_PAYMENT_REFERENCE_RE = /^XPENT-\d{10}-[0-9A-F]{10}$/

/** Every refusal the 071 functions raise, said in French for the administrator. */
export const ENTERPRISE_ERROR_MESSAGES: Record<string, string> = {
  enterprise_actor_not_admin: 'Action réservée à un administrateur de la plateforme.',
  enterprise_organization_not_found: 'Entreprise introuvable.',
  enterprise_lines_invalid: 'Lignes de commande invalides : quantités et prix entiers et positifs, 50 lignes au plus.',
  enterprise_lines_duplicate_course: 'Une formation apparaît deux fois dans la commande.',
  enterprise_course_not_found: 'Formation introuvable ou sans code.',
  enterprise_period_invalid: 'La fin de période doit être dans le futur, et à 24 mois au plus.',
  enterprise_order_not_found: 'Commande introuvable.',
  enterprise_order_not_payable: "Cette commande n'est plus payable.",
  enterprise_order_unpaid: 'Commande impayée : aucun accès ne peut être activé avant le paiement complet.',
  enterprise_order_already_paid: 'Cette commande est déjà payée.',
  enterprise_amount_inconsistent: 'Le montant de la commande ne correspond plus à ses lignes. Contactez le support technique.',
  enterprise_amount_mismatch: 'Le montant payé ne correspond pas exactement au montant de la commande.',
  enterprise_currency_mismatch: "La devise du paiement n'est pas le franc CFA.",
  enterprise_payment_in_flight: 'Un lien de paiement est déjà en cours pour cette commande.',
  enterprise_payment_not_found: 'Paiement introuvable.',
  enterprise_payment_closed: 'Ce paiement est clos.',
  enterprise_token_mismatch: 'Ce paiement ne correspond pas à la transaction PayTech.',
  enterprise_provider_mode_mismatch: 'Ce paiement a été ouvert dans un autre mode PayTech.',
  enterprise_payment_environment_mismatch: 'Ce paiement de test ne peut pas être validé sur cette base.',
  enterprise_period_ended: 'La période de la commande est terminée : les licences non attribuées ont expiré.',
  enterprise_course_not_ordered: "Cette formation ne fait pas partie de la commande.",
  enterprise_start_in_past: 'La date de début est passée.',
  enterprise_start_after_period: 'La date de début tombe après la fin de période de la commande.',
  enterprise_end_before_start: "L'échéance précède la date de début.",
  enterprise_end_beyond_six_months: "L'échéance dépasse 6 mois après la date de début.",
  enterprise_already_has_access: 'Cette personne a déjà un accès actif à cette formation.',
  enterprise_no_license_left: 'Plus de licences disponibles pour cette formation.',
  enterprise_email_invalid: 'E-mail invalide.',
  enterprise_holder_mismatch: "Le compte ne correspond pas à l'e-mail indiqué.",
  enterprise_account_inactive: "Le compte de cette personne n'est pas actif.",
  enterprise_reason_required: 'Indiquez un motif (3 caractères au moins).',
  enterprise_license_not_found: 'Licence introuvable.',
  enterprise_license_not_assigned: "Cette licence n'est pas attribuée : elle ne peut pas être transférée.",
  enterprise_same_holder: 'La licence est déjà attribuée à cette personne.',
  enterprise_already_assigned: 'Cette personne a déjà une licence de cette formation sur cette commande.',
  enterprise_open_tracking_unavailable:
    "Transfert refusé : suivi d'ouverture indisponible. Impossible de vérifier que le premier titulaire n'a rien ouvert.",
  enterprise_license_opened:
    'Transfert refusé : le titulaire a déjà ouvert cette formation. Une licence ouverte ne peut plus être transférée.',
  enterprise_schema_missing:
    "Le module Commandes entreprise n'est pas encore activé sur cette base (migration 071 non appliquée).",
}

const GENERIC = "L'opération n'a pas pu être effectuée. Réessayez ou contactez le support technique."

/** The `enterprise_*` code a database refusal carries, or null. */
export function enterpriseErrorCode(err: unknown): string | null {
  const e = err as { message?: unknown; details?: unknown } | null
  const text = `${typeof e?.message === 'string' ? e.message : ''} ${typeof e?.details === 'string' ? e.details : ''}`
  const m = /\b(enterprise_[a-z_]+)\b/.exec(text)
  return m ? m[1] : null
}

export function enterpriseErrorMessage(codeOrErr: unknown): string {
  const code = typeof codeOrErr === 'string' ? codeOrErr : enterpriseErrorCode(codeOrErr)
  return (code && ENTERPRISE_ERROR_MESSAGES[code]) || GENERIC
}

/**
 * Is this error "the 071 objects do not exist here"? PostgREST answers a
 * missing table with PGRST205 (or 42P01) and a missing function with PGRST202
 * (or 42883). The admin pages degrade to a notice instead of crashing.
 */
export function isSchemaMissing(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null
  const code = typeof e?.code === 'string' ? e.code : ''
  if (['PGRST205', 'PGRST202', '42P01', '42883'].includes(code)) return true
  const msg = typeof e?.message === 'string' ? e.message : ''
  return /enterprise_[a-z_]+.*(does not exist|could not find)|could not find the (table|function) 'public\.(enterprise_|admin_create_enterprise)/i.test(msg)
}

/** Whole francs, French grouping: 180000 → « 180 000 FCFA ». No tax line, on purpose. */
export function formatFcfa(amount: number | string): string {
  const n = Math.round(Number(amount))
  return `${n.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ' ')} FCFA`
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

/** The last day of an order's period: `licenses_expire_at` is the instant it ends. */
export function periodLastDay(licensesExpireAt: string): string {
  return isoDay(new Date(new Date(licensesExpireAt).getTime() - 1))
}
