/**
 * Admin search — CX-RAPID-09 ADM-01.
 *
 * An administrator used to find an order with Ctrl-F on the newest hundred
 * payments. These helpers search the DATABASE instead, so an order is found
 * however old it is: by the learner's e-mail or name, by the order reference,
 * or by the course (title or code, packs included).
 *
 * ── HOW THE TERM REACHES THE DATABASE ─────────────────────────────────────
 * One ILIKE filter per field, each its own query. No PostgREST `or=` string is
 * ever assembled from the term, so its commas and parentheses mean nothing, and
 * the LIKE metacharacters are escaped so "50%" or "C1_F2" match literally.
 *
 * The caller passes a service-role client and has already called
 * requirePlatformAdmin(): these read every learner's records.
 */

// Structural, so tests can pass a small fake and pages the real client.
type Db = { from: (_table: string) => any }

/** Longest term accepted; longer input is cut, never rejected. */
export const SEARCH_MAX_LENGTH = 100
/** Each sub-query is bounded so a one-letter-ish term cannot pull the whole table. */
const PER_FIELD_LIMIT = 200

/** Trimmed, single-spaced, control characters removed, at most 100 characters; null when under 2. */
export function normaliseSearchTerm(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const term = raw
    .normalize('NFC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    // PostgREST reads `*` in a LIKE pattern as `%`; drop it so the search stays literal.
    .replace(/\*/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, SEARCH_MAX_LENGTH)
  return term.length >= 2 ? term : null
}

/** A contains-pattern with `\`, `%` and `_` escaped (Postgres' default LIKE escape is `\`). */
export function ilikePattern(term: string): string {
  return `%${term.replace(/[\\%_]/g, c => `\\${c}`)}%`
}

interface Found { ids: string[]; failed: boolean }

async function idsWhere(db: Db, table: string, idColumn: string, column: string, pattern: string): Promise<Found> {
  const { data, error } = await db.from(table).select(idColumn).ilike(column, pattern).limit(PER_FIELD_LIMIT)
  if (error) return { ids: [], failed: true }
  return { ids: pluck(data, idColumn), failed: false }
}

async function idsIn(db: Db, table: string, idColumn: string, column: string, values: string[]): Promise<Found> {
  if (values.length === 0) return { ids: [], failed: false }
  const { data, error } = await db.from(table).select(idColumn).in(column, values.slice(0, PER_FIELD_LIMIT)).limit(PER_FIELD_LIMIT * 5)
  if (error) return { ids: [], failed: true }
  return { ids: pluck(data, idColumn), failed: false }
}

function pluck(rows: unknown, column: string): string[] {
  if (!Array.isArray(rows)) return []
  return rows
    .map(r => (r as Record<string, unknown> | null)?.[column])
    .filter((v): v is string => typeof v === 'string')
}

function union(...lists: Found[]): Found {
  return {
    ids: [...new Set(lists.flatMap(l => l.ids))],
    failed: lists.some(l => l.failed),
  }
}

/** Learners whose e-mail or name matches. */
async function matchingUsers(db: Db, pattern: string): Promise<Found> {
  return union(...await Promise.all(
    ['email', 'full_name', 'first_name', 'last_name'].map(col => idsWhere(db, 'profiles', 'id', col, pattern)),
  ))
}

/** Courses whose title or code matches, and packs whose title or code matches or that contain such a course. */
async function matchingProducts(db: Db, pattern: string): Promise<{ courses: Found; packs: Found }> {
  const [courseTitle, courseCode, packTitle, packCode] = await Promise.all([
    idsWhere(db, 'courses', 'id', 'title', pattern),
    idsWhere(db, 'courses', 'id', 'code', pattern),
    idsWhere(db, 'course_packs', 'id', 'title', pattern),
    idsWhere(db, 'course_packs', 'id', 'code', pattern),
  ])
  const courses = union(courseTitle, courseCode)
  const containing = await idsIn(db, 'course_pack_courses', 'pack_id', 'course_id', courses.ids)
  return { courses, packs: union(packTitle, packCode, containing) }
}

/**
 * Payment (order) ids matching the term: reference, learner e-mail or name,
 * course or pack. `failed` says a sub-query errored, so the page can say the
 * result may be incomplete rather than pretend nothing matched.
 */
export async function searchPaymentIds(db: Db, rawTerm: unknown): Promise<Found> {
  const term = normaliseSearchTerm(rawTerm)
  if (!term) return { ids: [], failed: false }
  const pattern = ilikePattern(term)

  const [byReference, byProviderReference, users, products] = await Promise.all([
    idsWhere(db, 'payments', 'id', 'reference', pattern),
    idsWhere(db, 'payments', 'id', 'provider_reference', pattern),
    matchingUsers(db, pattern),
    matchingProducts(db, pattern),
  ])
  const [byUser, byCourse, byPack] = await Promise.all([
    idsIn(db, 'payments', 'id', 'user_id', users.ids),
    idsIn(db, 'payments', 'id', 'course_id', products.courses.ids),
    idsIn(db, 'payments', 'id', 'pack_id', products.packs.ids),
  ])
  return union(byReference, byProviderReference, byUser, byCourse, byPack,
    failedOnly(users), failedOnly(products.courses), failedOnly(products.packs))
}

/**
 * Learner (profile) ids matching the term: e-mail or name, an order reference
 * of theirs, or a course they are enrolled in, hold an access to, or ordered.
 */
export async function searchLearnerIds(db: Db, rawTerm: unknown): Promise<Found> {
  const term = normaliseSearchTerm(rawTerm)
  if (!term) return { ids: [], failed: false }
  const pattern = ilikePattern(term)

  const [users, byReference, byProviderReference, products] = await Promise.all([
    matchingUsers(db, pattern),
    idsWhere(db, 'payments', 'user_id', 'reference', pattern),
    idsWhere(db, 'payments', 'user_id', 'provider_reference', pattern),
    matchingProducts(db, pattern),
  ])
  const [enrolled, entitled, orderedCourse, orderedPack] = await Promise.all([
    idsIn(db, 'enrollments', 'user_id', 'course_id', products.courses.ids),
    idsIn(db, 'entitlements', 'user_id', 'course_id', products.courses.ids),
    idsIn(db, 'payments', 'user_id', 'course_id', products.courses.ids),
    idsIn(db, 'payments', 'user_id', 'pack_id', products.packs.ids),
  ])
  return union(users, byReference, byProviderReference, enrolled, entitled, orderedCourse, orderedPack,
    failedOnly(products.courses), failedOnly(products.packs))
}

/** Carries a sub-query failure forward without contributing its ids (they are not ids of the result's kind). */
function failedOnly(f: Found): Found {
  return { ids: [], failed: f.failed }
}
