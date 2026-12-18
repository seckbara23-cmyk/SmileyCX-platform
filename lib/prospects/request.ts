import { z } from 'zod'

/**
 * What a visitor may send through /contact — CX-RAPID-09 (ADM-17).
 *
 * Client-safe on purpose: the form reads the same bounds, labels and messages the
 * server enforces, so the two cannot drift. Nothing here reads the environment.
 *
 * Two kinds of request share one page:
 *   * `contact` — a question;
 *   * `quote`   — a company asking for a quote (the « Pack Entreprises » offer). The
 *                 CGV say a quote names the company, the person responsible, the
 *                 courses and the quantities, so those fields are required here.
 */

export const PROSPECT_KINDS = ['contact', 'quote'] as const
export type ProspectKind = (typeof PROSPECT_KINDS)[number]

/** The offer the catalogue's « Demander un devis » links to. */
export const ENTERPRISE_QUOTE_OFFER = 'pack-entreprises'

/** A person cannot read the form and fill it in faster than this; a script can. */
export const MIN_FILL_MS = 3_000

export const PROSPECT_LIMITS = {
  name:      120,
  email:     254,
  subject:   150,
  message:   5_000,
  company:   150,
  headcount: 100_000,
  courses:   1_000,
  phone:     30,
  offer:     60,
} as const

export const SERVICE_OPTIONS = [
  { value: '',           label: 'Choisir un service…' },
  { value: 'online',     label: 'Formation en ligne' },
  { value: 'presentiel', label: 'Formation en présentiel' },
  { value: 'autre',      label: 'Autre' },
] as const

export const SERVICE_LABELS: Readonly<Record<string, string>> = {
  online:     'Formation en ligne',
  presentiel: 'Formation en présentiel',
  autre:      'Autre',
}

/** The form fields, by name. The honeypot and the timer travel beside them. */
export const PROSPECT_FIELDS = ['kind', 'name', 'email', 'service', 'subject', 'message',
  'company', 'headcount', 'courses', 'phone', 'offer'] as const
export const HONEYPOT_FIELD = 'website_confirm'
/** How long the form was open before it was sent, measured by the page itself (no clock skew). */
export const ELAPSED_FIELD = 'form_elapsed_ms'

/** Which form a visitor lands on: the enterprise offer, or an explicit `type=devis`, opens the quote. */
export function initialProspectKind(params: { offre?: string | null; type?: string | null }): ProspectKind {
  const offre = (params.offre ?? '').trim().toLowerCase()
  const type = (params.type ?? '').trim().toLowerCase()
  return offre === ENTERPRISE_QUOTE_OFFER || type === 'devis' || type === 'quote' ? 'quote' : 'contact'
}

/** A catalogue code or slug, nothing else, so it can be echoed in a subject safely. */
export function cleanOffer(raw: string | null | undefined): string | null {
  const v = (raw ?? '').trim().toLowerCase()
  return /^[a-z0-9][a-z0-9-]{0,59}$/.test(v) ? v : null
}

// ── validation ──────────────────────────────────────────────────────────────

// Control characters are refused in one-line fields: they have no business in a name
// or a subject, and a line break there could split a header somewhere downstream.
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/
// Multi-line fields keep tabs and line breaks only.
// eslint-disable-next-line no-control-regex
const CONTROL_EXCEPT_LINES = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

const line = (label: string, max: number, min = 1) =>
  z.string({ required_error: `${label} est obligatoire.`, invalid_type_error: `${label} est obligatoire.` })
    .trim()
    .min(min, min > 1 ? `${label} : au moins ${min} caractères.` : `${label} est obligatoire.`)
    .max(max, `${label} : ${max} caractères au maximum.`)
    .refine(v => !CONTROL.test(v), `${label} contient des caractères non autorisés.`)

const text = (label: string, max: number, min = 1) =>
  z.string({ required_error: `${label} est obligatoire.`, invalid_type_error: `${label} est obligatoire.` })
    .trim()
    .min(min, min > 1 ? `${label} : au moins ${min} caractères.` : `${label} est obligatoire.`)
    .max(max, `${label} : ${max} caractères au maximum.`)
    .refine(v => !CONTROL_EXCEPT_LINES.test(v), `${label} contient des caractères non autorisés.`)

const email = z.string({ required_error: 'L’adresse e-mail est obligatoire.' })
  .trim()
  .toLowerCase()
  .min(1, 'L’adresse e-mail est obligatoire.')
  .max(PROSPECT_LIMITS.email, 'Adresse e-mail trop longue.')
  .email('Adresse e-mail invalide.')

/** Digits with the usual separators, 8 to 15 digits in all (E.164 allows 15). */
const phone = z.string({ required_error: 'Le téléphone est obligatoire.' })
  .trim()
  .min(1, 'Le téléphone est obligatoire.')
  .max(PROSPECT_LIMITS.phone, 'Numéro de téléphone trop long.')
  .refine(v => /^\+?[0-9][0-9 ().-]*$/.test(v), 'Numéro de téléphone invalide.')
  .refine(v => { const n = v.replace(/\D/g, '').length; return n >= 8 && n <= 15 }, 'Numéro de téléphone invalide.')

const offer = z.string().optional().transform(v => cleanOffer(v))

const ContactRequestSchema = z.object({
  kind:    z.literal('contact'),
  name:    line('Le nom', PROSPECT_LIMITS.name, 2),
  email,
  service: z.enum(['', 'online', 'presentiel', 'autre'], { errorMap: () => ({ message: 'Service inconnu.' }) })
    .optional()
    .transform(v => v ?? ''),
  subject: line('Le sujet', PROSPECT_LIMITS.subject, 2),
  message: text('Le message', PROSPECT_LIMITS.message, 5),
  offer,
})

const QuoteRequestSchema = z.object({
  kind:      z.literal('quote'),
  name:      line('Le nom du contact', PROSPECT_LIMITS.name, 2),
  email,
  company:   line('L’entreprise', PROSPECT_LIMITS.company, 2),
  headcount: z.string({ required_error: 'Le nombre de collaborateurs ou de licences est obligatoire.' })
    .trim()
    .regex(/^[0-9]{1,6}$/, 'Indiquez un nombre entier de collaborateurs ou de licences.')
    .transform(v => Number(v))
    .refine(n => n >= 1 && n <= PROSPECT_LIMITS.headcount, 'Indiquez un nombre entre 1 et 100 000.'),
  courses:   text('Les formations souhaitées', PROSPECT_LIMITS.courses, 2),
  phone,
  message:   z.string().optional().transform(v => (v ?? '').trim())
    .refine(v => v.length <= PROSPECT_LIMITS.message, `Le message : ${PROSPECT_LIMITS.message} caractères au maximum.`)
    .refine(v => !CONTROL_EXCEPT_LINES.test(v), 'Le message contient des caractères non autorisés.'),
  offer,
})

export const ProspectRequestSchema = z.discriminatedUnion('kind', [ContactRequestSchema, QuoteRequestSchema], {
  errorMap: () => ({ message: 'Type de demande inconnu.' }),
})

export type ContactRequest = z.infer<typeof ContactRequestSchema>
export type QuoteRequest = z.infer<typeof QuoteRequestSchema>
export type ProspectRequest = z.infer<typeof ProspectRequestSchema>

/** One message per field, the first one Zod reports, for the form to show beside it. */
export function fieldErrorsOf(error: z.ZodError): Record<string, string> {
  const out: Record<string, string> = {}
  for (const issue of error.issues) {
    const key = String(issue.path[0] ?? 'form')
    if (!out[key]) out[key] = issue.message
  }
  return out
}
