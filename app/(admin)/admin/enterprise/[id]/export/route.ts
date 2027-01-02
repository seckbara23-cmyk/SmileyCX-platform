import { z } from 'zod'
import { requirePlatformAdmin } from '@/lib/auth/session'
import { createAdminClient } from '@/lib/supabase/admin'
import { logAuditEvent } from '@/lib/audit/log'
import { readAll, toCsv } from '@/lib/admin/payments-report'
import { frenchDay, lastDay } from '@/lib/enterprise'
import { revisedEnds } from '@/lib/enterprise/access-terms'

export const dynamic = 'force-dynamic'

type One<T> = T | T[] | null
const one = <T,>(v: One<T>): T | null => (Array.isArray(v) ? v[0] ?? null : v)
const plain = (status: number, text: string) => new Response(text, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' } })

interface Seat {
  course_id: string; holder_user_id: string | null; holder_email: string | null; entitlement_id: string | null
  access_starts_at: string | null; access_expires_at: string | null
}
interface Line { course_id: string; courses: One<{ code: string | null; title: string }> }
interface Certificate { user_id: string; course_id: string; certificate_number: string; issued_at: string | null }

/**
 * The follow-up of one company order (sales terms, art. 10.4): who has which
 * course, how far, and the certificates. For the administrator to pass on to
 * the person the company named.
 *
 * The end of the contract and the end after an extension are two columns: the
 * second is empty unless an administrator gave more time.
 *
 * Only what art. 10.4 lists, only this order's courses and present holders.
 * Lesson openings and exam scores are deliberately absent: the privacy policy
 * says the employer does not see the first, and art. 10.4 does not promise the
 * second.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requirePlatformAdmin()
  const { id } = await params
  if (!z.string().uuid().safeParse(id).success) return plain(404, 'Commande introuvable.')
  const db = createAdminClient()

  const order = await db.from('enterprise_orders').select('id, reference, organization_id').eq('id', id).maybeSingle()
  // A short file would pass for a full one: any unreadable part refuses the whole.
  const refused = () => plain(503, 'Le suivi n’a pas pu être lu en entier. Réessayez.')
  if (order.error) return refused()
  if (!order.data) return plain(404, 'Commande introuvable.')

  const [seats, lines] = await Promise.all([
    readAll<Seat>((from, to) => db.from('enterprise_licenses')
      .select('course_id, holder_user_id, holder_email, entitlement_id, access_starts_at, access_expires_at')
      .eq('order_id', id).eq('status', 'assigned').order('course_id').order('seat_no').order('id').range(from, to)),
    // A licence knows its course through the order line; only the line is linked to the catalogue.
    readAll<Line>((from, to) => db.from('enterprise_order_lines').select('course_id, courses(code, title)').eq('order_id', id).order('id').range(from, to)),
  ])
  if (!seats.complete || !lines.complete) return refused()
  const titles = new Map(lines.rows.map(l => [l.course_id, [one(l.courses)?.code, one(l.courses)?.title].filter(Boolean).join(' — ')]))

  const revised = await revisedEnds(db, seats.rows)
  if (!revised) return refused()

  const courseIds = [...new Set(seats.rows.map(s => s.course_id))]
  const holders = [...new Set(seats.rows.map(s => s.holder_user_id).filter((v): v is string => Boolean(v)))]
  const courseOf = new Map<string, string>()
  const lessonCount = new Map<string, number>()
  if (courseIds.length) {
    const lessons = await readAll<{ id: string; modules: One<{ course_id: string }> }>((from, to) => db.from('lessons')
      .select('id, modules!inner(course_id)').in('modules.course_id', courseIds).order('id').range(from, to))
    if (!lessons.complete) return refused()
    for (const l of lessons.rows) {
      const course = one(l.modules)?.course_id
      if (!course) continue
      courseOf.set(l.id, course)
      lessonCount.set(course, (lessonCount.get(course) ?? 0) + 1)
    }
  }

  const key = (user: string | null, course: string) => `${user}|${course}`
  const names = new Map<string, string | null>()
  const done = new Map<string, number>()
  const certificates = new Map<string, Certificate>()
  for (let i = 0; i < holders.length; i += 100) {
    const some = holders.slice(i, i + 100)
    const [people, progress, certs] = await Promise.all([
      readAll<{ id: string; full_name: string | null }>((from, to) => db.from('profiles').select('id, full_name').in('id', some).order('id').range(from, to)),
      readAll<{ user_id: string; lesson_id: string }>((from, to) => db.from('lesson_progress').select('user_id, lesson_id')
        .in('user_id', some).eq('is_completed', true).order('user_id').order('lesson_id').range(from, to)),
      readAll<Certificate>((from, to) => db.from('certificates').select('user_id, course_id, certificate_number, issued_at')
        .in('user_id', some).in('course_id', courseIds).eq('status', 'valid').order('id').range(from, to)),
    ])
    if (!people.complete || !progress.complete || !certs.complete) return refused()
    for (const p of people.rows) names.set(p.id, p.full_name)
    for (const p of progress.rows) {
      const course = courseOf.get(p.lesson_id)
      if (course) done.set(key(p.user_id, course), (done.get(key(p.user_id, course)) ?? 0) + 1)
    }
    for (const c of certs.rows) certificates.set(key(c.user_id, c.course_id), c)
  }

  const rows = seats.rows.map(s => {
    const total = lessonCount.get(s.course_id) ?? 0
    const finished = done.get(key(s.holder_user_id, s.course_id)) ?? 0
    const certificate = certificates.get(key(s.holder_user_id, s.course_id))
    const end = s.entitlement_id ? revised.get(s.entitlement_id) : undefined
    return [
      s.holder_user_id ? names.get(s.holder_user_id) ?? '' : 'Compte supprimé', s.holder_email,
      titles.get(s.course_id) ?? '',
      s.access_starts_at ? frenchDay(s.access_starts_at) : '', s.access_expires_at ? frenchDay(lastDay(s.access_expires_at)) : '',
      end ? frenchDay(lastDay(end)) : '',
      finished, total, total ? `${Math.floor((finished / total) * 100)} %` : '',
      certificate ? 'oui' : 'non', certificate?.certificate_number, certificate?.issued_at ? frenchDay(certificate.issued_at) : '',
    ]
  })

  // Names and results leave as a file: who took it, for which company, is kept.
  const { reference, organization_id } = order.data as { reference: string; organization_id: string }
  await logAuditEvent({
    eventType: 'enterprise.followup_exported', actorType: 'admin', actorId: admin.id, actorEmail: admin.email,
    method: 'admin_panel', outcome: 'success', metadata: { orderId: id, reference, organizationId: organization_id, rows: rows.length },
  })
  const csv = toCsv(
    ['Collaborateur', 'E-mail', 'Formation', 'Accès du', 'Fin prévue au contrat', 'Fin révisée de l’accès', 'Leçons terminées', 'Leçons de la formation', 'Avancement', 'Certificat obtenu', 'Numéro du certificat', 'Date du certificat'],
    rows,
  )
  return new Response(csv, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="suivi-${reference}-${new Date().toISOString().slice(0, 10)}.csv"`,
      'cache-control': 'no-store',
    },
  })
}
