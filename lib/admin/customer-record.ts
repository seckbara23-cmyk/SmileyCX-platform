import 'server-only'
/**
 * One learner's orders, acceptances, account state, lesson openings and
 * final-exam tries, for the administration.
 *
 * Service-role reads. The page that renders them has already called
 * requirePlatformAdmin(). Each section carries its own state, so one unreadable
 * source is shown as unreadable, never as empty, and never blanks the others.
 * Openings (migration 070) and granted tries (072) have a third state: not
 * enabled yet.
 */
import { createAdminClient } from '@/lib/supabase/admin'
import { isMissingObject } from '@/lib/supabase/missing-object'
import { attemptMeetsThreshold, certificateExamThreshold } from '@/lib/certificates/eligibility'
import { FINAL_EXAM_MAX_ATTEMPTS } from '@/lib/learn/exam-attempts'
import { sumGranted } from '@/lib/learn/attempt-grants'
import { createLogger } from '@/lib/logger'
import {
  countOrders, examBudget, summariseCourseActivity, toOrderRow, toRegistrationAcceptance,
  type CourseActivity, type ExamBudget, type LessonMeta,
  type OrderCounts, type OrderRow, type RegistrationAcceptance,
} from './customer-evidence'

const log = createLogger('admin/customer-record')

export type FeatureState = 'ok' | 'not_enabled' | 'unavailable'

export interface FinalExamRecord {
  quizId: string
  title: string
  courseTitle: string
  budget: ExamBudget
  bestScore: number | null
  /** By the certificate's rule on the stored score, never by the stored flag. */
  passed: boolean
  attempts: { at: string; score: number | null; passed: boolean }[]
  grants: { at: string; extra: number; reason: string; by: string | null }[]
}

export interface CustomerRecord {
  orders: { readable: boolean; rows: OrderRow[]; counts: OrderCounts }
  acceptances: { readable: boolean; rows: RegistrationAcceptance[] }
  account: { readable: boolean; emailConfirmedAt: string | null; lastSignInAt: string | null }
  activity: {
    readable: boolean
    opensState: FeatureState
    completionsReadable: boolean
    courses: (CourseActivity & { courseTitle: string })[]
  }
  exams: { readable: boolean; grantsState: FeatureState; rows: FinalExamRecord[] }
}

const ORDER_COLUMNS =
  'id, reference, provider_reference, status, amount, currency, provider, provider_mode, created_at, completed_at, metadata, course_id, pack_id, courses(title, code), course_packs(title, code)'

const rowsOf = (data: unknown) => (Array.isArray(data) ? (data as Record<string, unknown>[]) : [])

function one<T>(v: unknown): T | null {
  return ((Array.isArray(v) ? v[0] : v) as T) ?? null
}

type Reply = { data: unknown; error: { message: string; code?: string } | null }

/** The state of a source that comes with a migration of its own. */
function featureState(reply: Reply, what: string): FeatureState {
  if (!reply.error) return 'ok'
  if (isMissingObject(reply.error)) return 'not_enabled'
  log.error({ err: reply.error.message }, `${what} unreadable`)
  return 'unavailable'
}

const courseLabel = (c: { title?: string; code?: string | null } | null) =>
  [c?.code, c?.title].filter(Boolean).join(' — ') || '—'

export async function loadCustomerRecord(userId: string): Promise<CustomerRecord> {
  const db = createAdminClient()
  const [payments, acceptances, account, enrollments, opens, completions, grants] = await Promise.all([
    db.from('payments').select(ORDER_COLUMNS).eq('user_id', userId).order('created_at', { ascending: false }).limit(200),
    db.from('legal_acceptances').select('document, version, accepted_at, ip, user_agent').eq('user_id', userId)
      .order('accepted_at', { ascending: true }),
    db.auth.admin.getUserById(userId),
    db.from('enrollments').select('course_id, courses(title, code)').eq('user_id', userId),
    db.from('lesson_opens').select('lesson_id, course_id, first_opened_at, last_opened_at').eq('user_id', userId),
    db.from('lesson_progress').select('lesson_id, completed_at').eq('user_id', userId).eq('is_completed', true),
    db.from('quiz_attempt_grants').select('quiz_id, extra_attempts, reason, granted_at, granted_by_email')
      .eq('user_id', userId).order('granted_at', { ascending: true }),
  ])
  if (payments.error) log.error({ err: payments.error.message }, 'customer orders unreadable')
  if (acceptances.error) log.error({ err: acceptances.error.message }, 'legal acceptances unreadable')

  const rows = rowsOf(payments.data).map(toOrderRow)
  const learning = await loadLearning(db, userId, { enrollments, opens, completions, grants })
  return {
    ...learning,
    orders: { readable: !payments.error, rows, counts: countOrders(rows.map(o => o.status)) },
    acceptances: { readable: !acceptances.error, rows: rowsOf(acceptances.data).map(toRegistrationAcceptance) },
    account: {
      readable: !account.error && !!account.data?.user,
      emailConfirmedAt: account.data?.user?.email_confirmed_at ?? null,
      lastSignInAt: account.data?.user?.last_sign_in_at ?? null,
    },
  }
}

/** Openings, completions and final exams, for the courses this learner is in. */
async function loadLearning(
  db: ReturnType<typeof createAdminClient>,
  userId: string,
  r: { enrollments: Reply; opens: Reply; completions: Reply; grants: Reply },
): Promise<Pick<CustomerRecord, 'activity' | 'exams'>> {
  const opensState  = featureState(r.opens, 'lesson openings')
  const grantsState = featureState(r.grants, 'attempt grants')
  if (r.completions.error) log.error({ err: r.completions.error.message }, 'lesson completions unreadable')
  if (r.enrollments.error) {
    log.error({ err: r.enrollments.error.message }, 'enrollments unreadable')
    return {
      activity: { readable: false, opensState, completionsReadable: false, courses: [] },
      exams:    { readable: false, grantsState, rows: [] },
    }
  }

  const openRows = opensState === 'ok' ? rowsOf(r.opens.data) : []
  const titles = new Map<string, string>()
  for (const e of rowsOf(r.enrollments.data)) titles.set(String(e.course_id), courseLabel(one(e.courses)))
  // An opening may belong to a course the learner is no longer enrolled in.
  const others = [...new Set(openRows.map(o => String(o.course_id)))].filter(id => !titles.has(id))
  if (others.length > 0) {
    const { data } = await db.from('courses').select('id, title, code').in('id', others)
    for (const id of others) titles.set(id, courseLabel(rowsOf(data).find(c => c.id === id) ?? null))
  }
  const courseIds = [...titles.keys()]
  if (courseIds.length === 0) {
    return {
      activity: { readable: true, opensState, completionsReadable: !r.completions.error, courses: [] },
      exams:    { readable: true, grantsState, rows: [] },
    }
  }

  const [lessonRows, quizRows] = await Promise.all([
    db.from('lessons').select('id, title, modules!inner(title, course_id)').in('modules.course_id', courseIds),
    // Ordered like the exam page: the first row of a course is the exam it serves.
    db.from('quizzes').select('id, title, course_id, passing_score').in('course_id', courseIds)
      .order('created_at', { ascending: true }).order('id', { ascending: true }),
  ])
  if (lessonRows.error) log.error({ err: lessonRows.error.message }, 'lesson titles unreadable')
  const lessons = new Map<string, LessonMeta>()
  for (const l of rowsOf(lessonRows.data)) {
    const m = one<{ title?: string; course_id?: string }>(l.modules)
    lessons.set(String(l.id), { title: String(l.title ?? '—'), moduleTitle: m?.title ?? null, courseId: m?.course_id ?? null })
  }

  return {
    activity: {
      readable: true,
      opensState,
      // Without the lessons, a completion cannot be attributed to a course.
      completionsReadable: !r.completions.error && !lessonRows.error,
      courses: summariseCourseActivity(courseIds, openRows, rowsOf(r.completions.data), lessons)
        .map(a => ({ ...a, courseTitle: titles.get(a.courseId) ?? '—' })),
    },
    exams: await loadExams(db, userId, titles, quizRows, grantsState, grantsState === 'ok' ? rowsOf(r.grants.data) : []),
  }
}

async function loadExams(
  db: ReturnType<typeof createAdminClient>,
  userId: string,
  titles: ReadonlyMap<string, string>,
  quizzes: Reply,
  grantsState: FeatureState,
  grantRows: Record<string, unknown>[],
): Promise<CustomerRecord['exams']> {
  if (quizzes.error) {
    log.error({ err: quizzes.error.message }, 'final exams unreadable')
    return { readable: false, grantsState, rows: [] }
  }
  // A course-scoped quiz is a final exam, and a course serves one.
  const served = new Map<string, Record<string, unknown>>()
  for (const q of rowsOf(quizzes.data)) if (!served.has(String(q.course_id))) served.set(String(q.course_id), q)
  if (served.size === 0) return { readable: true, grantsState, rows: [] }

  const attempts = await db.from('quiz_attempts').select('quiz_id, score, max_score, created_at')
    .eq('user_id', userId).in('quiz_id', [...served.values()].map(q => String(q.id)))
    .order('created_at', { ascending: true })
  if (attempts.error) {
    log.error({ err: attempts.error.message }, 'final exam attempts unreadable')
    return { readable: false, grantsState, rows: [] }
  }

  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null)
  return {
    readable: true,
    grantsState,
    rows: [...served.values()].map(q => {
      const threshold = certificateExamThreshold(num(q.passing_score))
      const mine = rowsOf(attempts.data).filter(a => a.quiz_id === q.id).map(a => ({
        at:     String(a.created_at ?? ''),
        score:  num(a.score),
        passed: attemptMeetsThreshold({ score: num(a.score), maxScore: num(a.max_score) }, threshold),
      }))
      const granted = grantRows.filter(g => g.quiz_id === q.id)
      const scores  = mine.map(a => a.score).filter((n): n is number => n !== null)
      return {
        quizId:      String(q.id),
        title:       String(q.title ?? 'Examen final'),
        courseTitle: titles.get(String(q.course_id)) ?? '—',
        budget:      examBudget(FINAL_EXAM_MAX_ATTEMPTS, mine.length, sumGranted(granted)),
        bestScore:   scores.length > 0 ? Math.max(...scores) : null,
        passed:      mine.some(a => a.passed),
        attempts:    mine,
        grants:      granted.map(g => ({
          at:     String(g.granted_at ?? ''),
          extra:  Number(g.extra_attempts),
          reason: String(g.reason ?? ''),
          by:     typeof g.granted_by_email === 'string' ? g.granted_by_email : null,
        })),
      }
    }),
  }
}
