import 'server-only'
import { createAdminClient } from '@/lib/supabase/admin'
import { createLogger } from '@/lib/logger'
import { publicUrl } from '@/lib/brand'
import { sendEnterpriseInvitationEmail, sendEnterpriseAccessEmail } from '@/lib/email'
import { enterpriseErrorCode, enterpriseErrorMessage, frenchDay, isoDay, lastDay } from '@/lib/enterprise'
import { readAll } from '@/lib/admin/payments-report'
import type { ImportContext } from '@/lib/enterprise/import-preview'

/**
 * Server side of the import of a company's employees.
 *
 * The database decides (071). This module reads what the preview needs,
 * finds or creates the accounts, calls `enterprise_assign_license` once per
 * (row, course) — idempotent per (order, e-mail, course) — and sends each
 * employee one e-mail. Every call goes through the service-role client, after
 * the calling action has verified a platform administrator.
 */

const log = createLogger('enterprise/server')

type Db = ReturnType<typeof createAdminClient>

export interface OrderSummary {
  id: string
  reference: string
  organization_id: string
  status: string
  quote_valid_until: string
  licenses_expire_at: string
}

export async function loadOrder(db: Db, orderId: string): Promise<{ order: OrderSummary | null; error: unknown }> {
  const { data, error } = await db
    .from('enterprise_orders')
    .select('id, reference, organization_id, status, quote_valid_until, licenses_expire_at')
    .eq('id', orderId)
    .maybeSingle()
  return { order: (data as OrderSummary | null) ?? null, error }
}

/** Escape a value for an exact ILIKE: `_` and `%` are wildcards, `\` the escape. */
function likeExact(v: string): string {
  return v.replace(/[\\%_]/g, m => `\\${m}`)
}

export interface Account { id: string; status: string }

/** The account with exactly this e-mail, null when none, or 'error' when it cannot be told. */
export async function findAccount(db: Db, email: string): Promise<Account | null | 'error'> {
  const { data, error } = await db.from('profiles').select('id, email, account_status').ilike('email', likeExact(email)).limit(5)
  if (error) return 'error'
  const hit = ((data ?? []) as { id: string; email: string | null; account_status: string | null }[])
    .find(p => (p.email ?? '').trim().toLowerCase() === email)
  return hit ? { id: hit.id, status: hit.account_status ?? 'active' } : null
}

/** What the preview needs to forecast every row; null when something could not be read. */
export async function loadImportContext(db: Db, order: OrderSummary, emails: string[]): Promise<ImportContext | null> {
  const now = new Date()
  const [{ data: courses, error: coursesError }, { rows: seats, complete: seatsComplete }] = await Promise.all([
    db.from('courses').select('id, code').not('code', 'is', null),
    readAll<{ course_id: string; status: string; holder_email: string | null }>((from, to) => db
      .from('enterprise_licenses').select('course_id, status, holder_email').eq('order_id', order.id)
      .order('id', { ascending: true }).range(from, to)),
  ])
  if (coursesError || !seatsComplete) return null
  const catalogue = new Map<string, string>()
  for (const c of (courses ?? []) as { id: string; code: string }[]) catalogue.set(String(c.code).toUpperCase(), c.id)

  const seatsLeft = new Map<string, number>()
  const alreadyAssigned = new Set<string>()
  for (const s of seats) {
    if (!seatsLeft.has(s.course_id)) seatsLeft.set(s.course_id, 0)
    if (s.status === 'unassigned') seatsLeft.set(s.course_id, seatsLeft.get(s.course_id)! + 1)
    if (s.status === 'assigned' && s.holder_email) alreadyAssigned.add(`${s.holder_email}|${s.course_id}`)
  }

  const liveAccess = new Set<string>()
  const inactiveEmails = new Set<string>()
  const unique = [...new Set(emails.filter(Boolean))]
  const byId = new Map<string, string>()
  for (let i = 0; i < unique.length; i += 200) {
    const { data, error } = await db.from('profiles').select('id, email, account_status').in('email', unique.slice(i, i + 200))
    if (error) return null
    for (const p of (data ?? []) as { id: string; email: string; account_status: string | null }[]) {
      const e = p.email.trim().toLowerCase()
      byId.set(p.id, e)
      if ((p.account_status ?? 'active') !== 'active') inactiveEmails.add(e)
    }
  }
  const ids = [...byId.keys()]
  for (let i = 0; i < ids.length; i += 200) {
    const { rows, complete } = await readAll<{ user_id: string; course_id: string; status: string; expires_at: string | null }>((from, to) => db
      .from('entitlements').select('user_id, course_id, status, expires_at')
      .in('user_id', ids.slice(i, i + 200)).in('status', ['PENDING', 'ACTIVE', 'SUSPENDED'])
      .order('id', { ascending: true }).range(from, to))
    if (!complete) return null
    for (const e of rows) {
      // A lapsed ACTIVE row is materialised as EXPIRED at commit and does not block.
      if (e.status === 'ACTIVE' && e.expires_at && new Date(e.expires_at) <= now) continue
      liveAccess.add(`${byId.get(e.user_id)}|${e.course_id}`)
    }
  }
  // Seats this order already gave are not "access from elsewhere".
  for (const k of alreadyAssigned) liveAccess.delete(k)

  const end = new Date(order.licenses_expire_at)
  return {
    today: isoDay(now),
    periodLastDay: lastDay(order.licenses_expire_at),
    periodEnded: end.getTime() <= now.getTime(),
    catalogue,
    seatsLeft,
    alreadyAssigned,
    liveAccess,
    inactiveEmails,
  }
}

// ── Accounts ────────────────────────────────────────────────────────────────

export type AccountOutcome =
  /** `needsPassword`: nobody ever signed in to this account, so the person still has to choose one. */
  | { kind: 'existing'; userId: string; needsPassword: boolean }
  | { kind: 'created'; userId: string; needsPassword: true }
  | { kind: 'refused'; message: string }

async function existing(db: Db, userId: string): Promise<AccountOutcome> {
  const { data } = await db.auth.admin.getUserById(userId)
  return { kind: 'existing', userId, needsPassword: Boolean(data?.user) && !data.user!.last_sign_in_at }
}

/**
 * Find the employee's account, or create it.
 *
 * An existing account is associated as it is: its password, e-mail and role are
 * never touched. A new account is created confirmed and WITHOUT a password, so
 * nobody can sign in until the employee sets one from the invitation link; its
 * role is forced to 'user' here, from a literal, never from the file.
 */
export async function ensureAccount(
  db: Db,
  person: { email: string; firstName: string; lastName: string },
): Promise<AccountOutcome> {
  const found = await findAccount(db, person.email)
  if (found === 'error') return { kind: 'refused', message: 'Comptes illisibles pour le moment. Réessayez.' }
  if (found) {
    if (found.status !== 'active') return { kind: 'refused', message: "Le compte existant de cette personne n'est pas actif." }
    return existing(db, found.id)
  }

  const fullName = `${person.firstName} ${person.lastName}`.trim()
  const { data, error } = await db.auth.admin.createUser({
    email: person.email,
    email_confirm: true,
    user_metadata: { full_name: fullName, first_name: person.firstName, last_name: person.lastName },
  })
  if (error || !data?.user) {
    // Most likely an auth account with no profile row yet: look once more.
    const again = await findAccount(db, person.email)
    if (again && again !== 'error' && again.status === 'active') return existing(db, again.id)
    log.error({ err: error?.message }, 'enterprise import could not create an account')
    return { kind: 'refused', message: "Le compte n'a pas pu être créé." }
  }
  const userId = data.user.id
  // The telephone stays in the import list: a profile has no field for it.
  const { error: profileError } = await db.from('profiles').upsert(
    {
      id: userId, email: person.email, full_name: fullName, first_name: person.firstName,
      last_name: person.lastName, display_name: person.firstName, platform_role: 'user', account_status: 'active',
    },
    { onConflict: 'id' },
  )
  if (profileError) log.error({ err: profileError.message, userId }, 'profile upsert failed after enterprise account creation')
  return { kind: 'created', userId, needsPassword: true }
}

// ── Assignment ──────────────────────────────────────────────────────────────

export type AssignOutcome =
  | { kind: 'assigned' | 'already_assigned'; licenseId: string; startsAt: string; expiresAt: string }
  | { kind: 'refused'; code: string | null; message: string }

export async function assignLicense(db: Db, args: {
  orderId: string; courseId: string; userId: string; email: string
  startDate: string | null; endDate: string | null; actorId: string
}): Promise<AssignOutcome> {
  const { data, error } = await db.rpc('enterprise_assign_license', {
    p_order_id: args.orderId, p_course_id: args.courseId, p_user_id: args.userId, p_email: args.email,
    p_start_date: args.startDate, p_end_date: args.endDate, p_actor_id: args.actorId,
  })
  if (error) {
    const code = enterpriseErrorCode(error)
    return { kind: 'refused', code, message: enterpriseErrorMessage(code) }
  }
  const r = data as { result: string; licenseId: string; startsAt: string; expiresAt: string }
  return {
    kind: r.result === 'already_assigned' ? 'already_assigned' : 'assigned',
    licenseId: r.licenseId, startsAt: r.startsAt, expiresAt: r.expiresAt,
  }
}

// ── Invitations ─────────────────────────────────────────────────────────────

/**
 * One e-mail per employee. An account nobody ever used receives a link to set
 * its password (a hashed recovery token for /auth/recover, as password recovery
 * does); any other is told which courses were opened, and keeps its password.
 */
export async function notifyEmployee(db: Db, args: {
  email: string; firstName: string; needsPassword: boolean; companyName: string; courseTitles: string[]
  startsAt: string; expiresAt: string
}): Promise<boolean> {
  const common = {
    firstName: args.firstName, companyName: args.companyName, courseTitles: args.courseTitles,
    from: isoDay(new Date(args.startsAt)) > isoDay(new Date()) ? frenchDay(args.startsAt) : null,
    until: frenchDay(lastDay(args.expiresAt)),
  }
  try {
    if (!args.needsPassword) {
      const sent = await sendEnterpriseAccessEmail(args.email, { ...common, loginUrl: publicUrl('/login') })
      return sent.success
    }
    const { data, error } = await db.auth.admin.generateLink({ type: 'recovery', email: args.email })
    const hashed = data?.properties?.hashed_token
    if (error || !hashed) {
      log.error({ err: error?.message }, 'could not generate the password-setup link of an enterprise invitation')
      return false
    }
    const setupUrl = publicUrl(`/auth/recover?token_hash=${encodeURIComponent(hashed)}&type=recovery`)
    const sent = await sendEnterpriseInvitationEmail(args.email, { ...common, setupUrl })
    return sent.success
  } catch (err) {
    log.error({ err: (err as Error).message }, 'enterprise notification failed')
    return false
  }
}
