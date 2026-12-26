/**
 * The customer record's evidence, shaped for display.
 *
 *   orders       how many a learner has, in which state, and the acceptance of
 *                the CGU / CGV recorded on each (`payments.metadata.legal`);
 *   acceptances  what was accepted at registration (`legal_acceptances`).
 *
 * Pure and dependency-free: ./customer-record reads, this shapes.
 */

/** Every timestamp on the record is shown in Dakar time (GMT, no daylight saving). */
export const RECORD_TIME_ZONE = 'Africa/Dakar'

const DATE_TIME = new Intl.DateTimeFormat('fr-FR', {
  dateStyle: 'short',
  timeStyle: 'medium',
  timeZone: RECORD_TIME_ZONE,
})

/** "23/11/2026 19:35:12", or "—" for a missing or unreadable value. */
export function formatDateTime(value: string | null | undefined): string {
  if (!value) return '—'
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? '—' : DATE_TIME.format(d)
}

// ── ADM-02 · acceptance on an order ─────────────────────────────────────────

/**
 * What checkout recorded on the order (lib/legal/checkout-consent.ts).
 *
 * `termsAccepted` is not a stored boolean: checkout refuses unless the CGU/CGV
 * box is ticked (checkCheckoutConsent), and only then writes the versions. A
 * record carrying both versions therefore proves the box was ticked.
 */
export interface OrderConsentEvidence {
  acceptedAt: string | null
  cguVersion: string | null
  cgvVersion: string | null
  termsAccepted: boolean
  immediateAccessRequested: boolean | null
  adultOrGuardianCertified: boolean | null
}

export function orderConsentFromMetadata(metadata: unknown): OrderConsentEvidence | null {
  if (!metadata || typeof metadata !== 'object') return null
  const legal = (metadata as { legal?: unknown }).legal
  if (!legal || typeof legal !== 'object' || Array.isArray(legal)) return null
  const l = legal as Record<string, unknown>
  const str = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v : null)
  const bool = (v: unknown) => (typeof v === 'boolean' ? v : null)
  const cguVersion = str(l.cgu)
  const cgvVersion = str(l.cgv)
  return {
    acceptedAt: str(l.acceptedAt),
    cguVersion,
    cgvVersion,
    termsAccepted: cguVersion !== null && cgvVersion !== null,
    immediateAccessRequested: bool(l.immediateAccessRequested),
    adultOrGuardianCertified: bool(l.adultOrGuardianCertified),
  }
}

// ── PAI-07 · orders ─────────────────────────────────────────────────────────

export interface OrderRow {
  id: string
  reference: string
  providerReference: string | null
  status: string
  amount: number
  currency: string
  provider: string | null
  providerMode: string | null
  createdAt: string
  completedAt: string | null
  product: string
  productKind: 'course' | 'pack' | 'unknown'
  consent: OrderConsentEvidence | null
}

function one<T>(v: unknown): T | null {
  if (Array.isArray(v)) return (v[0] as T) ?? null
  return (v as T) ?? null
}

/** A `payments` row (with its course / pack embedded) as the record shows it. */
export function toOrderRow(raw: Record<string, unknown>): OrderRow {
  const course = one<{ title?: string; code?: string | null }>(raw.courses)
  const pack = one<{ title?: string; code?: string | null }>(raw.course_packs)
  const label = (p: { title?: string; code?: string | null } | null) =>
    p ? [p.code, p.title].filter(Boolean).join(' — ') : ''
  const productKind: OrderRow['productKind'] = raw.pack_id ? 'pack' : raw.course_id ? 'course' : 'unknown'
  return {
    id: String(raw.id),
    reference: String(raw.reference ?? ''),
    providerReference: typeof raw.provider_reference === 'string' ? raw.provider_reference : null,
    status: String(raw.status ?? ''),
    amount: Number(raw.amount ?? 0),
    currency: String(raw.currency ?? ''),
    provider: typeof raw.provider === 'string' ? raw.provider : null,
    providerMode: typeof raw.provider_mode === 'string' ? raw.provider_mode : null,
    createdAt: String(raw.created_at ?? ''),
    completedAt: typeof raw.completed_at === 'string' ? raw.completed_at : null,
    product: (productKind === 'pack' ? label(pack) : label(course)) || '—',
    productKind,
    consent: orderConsentFromMetadata(raw.metadata),
  }
}

export interface OrderCounts {
  total: number
  completed: number
  inFlight: number
  closed: number
  refunded: number
}

/** Every payment row is an order attempt with its own reference; "completed" is what was paid. */
export function countOrders(statuses: readonly string[]): OrderCounts {
  const c: OrderCounts = { total: statuses.length, completed: 0, inFlight: 0, closed: 0, refunded: 0 }
  for (const s of statuses) {
    if (s === 'completed') c.completed++
    else if (s === 'pending' || s === 'processing') c.inFlight++
    else if (s === 'refunded') c.refunded++
    else c.closed++
  }
  return c
}

/** Per learner: orders placed and orders paid, from `payments` (user_id, status) rows. */
export function ordersByUser(rows: readonly { user_id?: unknown; status?: unknown }[]): Map<string, { total: number; completed: number }> {
  const out = new Map<string, { total: number; completed: number }>()
  for (const r of rows) {
    if (typeof r.user_id !== 'string') continue
    const cur = out.get(r.user_id) ?? { total: 0, completed: 0 }
    cur.total++
    if (r.status === 'completed') cur.completed++
    out.set(r.user_id, cur)
  }
  return out
}

export const ORDER_STATUS_LABEL: Record<string, string> = {
  completed:  'Payée',
  pending:    'En attente',
  processing: 'En cours',
  failed:     'Échouée',
  cancelled:  'Annulée',
  expired:    'Expirée',
  refunded:   'Remboursée',
}

// ── ADM-02 · acceptance at registration ─────────────────────────────────────

export interface RegistrationAcceptance {
  document: string
  label: string
  version: string
  acceptedAt: string | null
  ipRecorded: boolean
  userAgentRecorded: boolean
}

const DOCUMENT_LABEL: Record<string, string> = {
  terms:   "Conditions générales d'utilisation (CGU)",
  privacy: 'Politique de confidentialité',
}

export function toRegistrationAcceptance(raw: Record<string, unknown>): RegistrationAcceptance {
  const document = String(raw.document ?? '')
  return {
    document,
    label: DOCUMENT_LABEL[document] ?? document,
    version: String(raw.version ?? ''),
    acceptedAt: typeof raw.accepted_at === 'string' ? raw.accepted_at : null,
    ipRecorded: typeof raw.ip === 'string' && raw.ip !== '' && raw.ip !== 'unknown',
    userAgentRecorded: typeof raw.user_agent === 'string' && raw.user_agent !== '',
  }
}
