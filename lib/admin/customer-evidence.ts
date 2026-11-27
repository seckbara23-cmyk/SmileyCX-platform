/**
 * The customer record's evidence, shaped for display — CX-RAPID-09.
 *
 *   ADM-02  acceptance of the CGU / CGV: at registration (`legal_acceptances`)
 *           and on every order (`payments.metadata.legal`, written by checkout);
 *   PAI-07  how many orders a learner has, and in which state;
 *   REM-04  the first lesson OPENED per course (`lesson_opens`, migration 070),
 *           kept apart from the first lesson COMPLETED (`lesson_progress`);
 *   QUI-14  a final exam's attempt budget, base plus administrator grants.
 *
 * Pure and dependency-free: the loader (./customer-record) reads, this shapes,
 * and the tests exercise the shaping without a database.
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

// ── REM-04 · first opening versus first completion ─────────────────────────

export interface LessonMeta {
  id: string
  title: string
  moduleTitle: string | null
  courseId: string | null
}

export interface LessonMoment {
  lessonId: string
  title: string
  moduleTitle: string | null
  at: string
}

export interface CourseActivity {
  courseId: string
  /** min(first_opened_at) for (learner, course) — the contract's "first opening". */
  firstOpened: LessonMoment | null
  /** The row with the latest last_opened_at — the contract's "resume". */
  lastOpened: LessonMoment | null
  openedLessons: number
  /** Earliest lesson_progress completion in the course. Not an opening. */
  firstCompleted: LessonMoment | null
  completedLessons: number
}

interface OpeningRow { lesson_id?: unknown; course_id?: unknown; first_opened_at?: unknown; last_opened_at?: unknown }
interface CompletionRow { lesson_id?: unknown; completed_at?: unknown }

function moment(lessonId: string, at: string, lessons: Map<string, LessonMeta>): LessonMoment {
  const l = lessons.get(lessonId)
  return { lessonId, title: l?.title ?? 'Leçon supprimée', moduleTitle: l?.moduleTitle ?? null, at }
}

const time = (v: unknown) => (typeof v === 'string' ? new Date(v).getTime() : NaN)

/**
 * Per course: the first and latest opening (lesson_opens) and, separately, the
 * first completion (lesson_progress). A completion is attributed to a course
 * through its lesson; an opening carries its own course_id (contract).
 */
export function summariseCourseActivity(
  courseIds: readonly string[],
  openings: readonly OpeningRow[],
  completions: readonly CompletionRow[],
  lessons: Map<string, LessonMeta>,
): CourseActivity[] {
  return courseIds.map(courseId => {
    const opened = openings.filter(o => o.course_id === courseId && typeof o.lesson_id === 'string'
      && !Number.isNaN(time(o.first_opened_at)))
    let first: OpeningRow | null = null
    let last: OpeningRow | null = null
    for (const o of opened) {
      if (!first || time(o.first_opened_at) < time(first.first_opened_at)) first = o
      const lastAt = Number.isNaN(time(o.last_opened_at)) ? time(o.first_opened_at) : time(o.last_opened_at)
      const curLast = last ? (Number.isNaN(time(last.last_opened_at)) ? time(last.first_opened_at) : time(last.last_opened_at)) : -Infinity
      if (lastAt > curLast) last = o
    }

    const done = completions.filter(c => typeof c.lesson_id === 'string'
      && lessons.get(c.lesson_id)?.courseId === courseId)
    let firstDone: CompletionRow | null = null
    for (const c of done) {
      if (Number.isNaN(time(c.completed_at))) continue
      if (!firstDone || time(c.completed_at) < time(firstDone.completed_at)) firstDone = c
    }

    return {
      courseId,
      firstOpened: first ? moment(first.lesson_id as string, first.first_opened_at as string, lessons) : null,
      lastOpened: last
        ? moment(last.lesson_id as string, (typeof last.last_opened_at === 'string' ? last.last_opened_at : last.first_opened_at) as string, lessons)
        : null,
      openedLessons: new Set(opened.map(o => o.lesson_id)).size,
      firstCompleted: firstDone ? moment(firstDone.lesson_id as string, firstDone.completed_at as string, lessons) : null,
      completedLessons: new Set(done.map(c => c.lesson_id)).size,
    }
  })
}

// ── QUI-14 · a final exam's budget ──────────────────────────────────────────

export interface ExamBudget {
  used: number
  granted: number
  allowed: number
  remaining: number
  exhausted: boolean
}

/** The same arithmetic the grader applies (app/actions/quiz.ts): base + granted. */
export function examBudget(base: number, used: number, granted: number): ExamBudget {
  const allowed = base + Math.max(0, granted)
  return { used, granted: Math.max(0, granted), allowed, remaining: Math.max(0, allowed - used), exhausted: used >= allowed }
}
