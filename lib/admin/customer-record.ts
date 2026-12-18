import 'server-only'
/**
 * Loads the support sections of the admin customer record — CX-RAPID-09.
 *
 * Service-role reads of ONE learner's orders, acceptance evidence, lesson
 * openings and final-exam attempts. The page that renders them has already
 * called requirePlatformAdmin(); nothing here is reachable otherwise.
 *
 * Each section carries its own state, so one unreadable or not-yet-migrated
 * source never blanks the others:
 *   ok           read and shaped;
 *   not_enabled  its migration is not applied (070 lesson_opens, 072 grants);
 *   unavailable  the read failed — shown as such, never as "nothing".
 */
import { createAdminClient } from '@/lib/supabase/admin'
import { isMissingRelation } from '@/lib/supabase/missing-object'
import { FINAL_EXAM_MAX_ATTEMPTS } from '@/lib/learn/assessment'
import { sumGranted } from '@/lib/learn/attempt-grants'
import { createLogger } from '@/lib/logger'
import {
  toOrderRow,
  toRegistrationAcceptance,
  summariseCourseActivity,
  examBudget,
  countOrders,
  type OrderRow,
  type OrderCounts,
  type RegistrationAcceptance,
  type CourseActivity,
  type ExamBudget,
  type LessonMeta,
} from './customer-evidence'

const log = createLogger('admin/customer-record')

export type SectionState = 'ok' | 'not_enabled' | 'unavailable'

export interface ExamAttempt { at: string; score: number | null; passed: boolean }
export interface ExamGrant { at: string; extra: number; reason: string; by: string | null }
export interface FinalExamRecord {
  quizId: string
  title: string
  courseId: string
  courseTitle: string
  budget: ExamBudget
  bestScore: number | null
  passed: boolean
  attempts: ExamAttempt[]
  grants: ExamGrant[]
}

export interface CustomerRecord {
  orders: { state: SectionState; rows: OrderRow[]; counts: OrderCounts }
  registration: {
    state: SectionState
    acceptances: RegistrationAcceptance[]
    profileTermsVersion: string | null
    profilePrivacyVersion: string | null
  }
  activity: { state: SectionState; completionsState: SectionState; courses: (CourseActivity & { courseTitle: string })[] }
  exams: { state: SectionState; grantsState: SectionState; exams: FinalExamRecord[] }
}

const ORDER_COLUMNS =
  'id, reference, provider_reference, status, amount, currency, provider, provider_mode, created_at, completed_at, metadata, course_id, pack_id, courses(title, code), course_packs(title, code)'

function one<T>(v: unknown): T | null {
  if (Array.isArray(v)) return (v[0] as T) ?? null
  return (v as T) ?? null
}

const rowsOf = (data: unknown) => (Array.isArray(data) ? (data as Record<string, unknown>[]) : [])

export async function loadCustomerRecord(userId: string): Promise<CustomerRecord> {
  const db = createAdminClient()

  const [payments, acceptances, profile, enrollments, opens, completions, grants] = await Promise.all([
    db.from('payments').select(ORDER_COLUMNS).eq('user_id', userId).order('created_at', { ascending: false }).limit(200),
    db.from('legal_acceptances').select('document, version, accepted_at, ip, user_agent').eq('user_id', userId)
      .order('accepted_at', { ascending: true }),
    db.from('profiles').select('accepted_terms_version, accepted_privacy_version').eq('id', userId).maybeSingle(),
    db.from('enrollments').select('course_id, courses(title, code)').eq('user_id', userId),
    // Contract (AGENT-RULES, migration 070): service role only, absent table = no opening known.
    db.from('lesson_opens').select('lesson_id, course_id, first_opened_at, last_opened_at').eq('user_id', userId),
    db.from('lesson_progress').select('lesson_id, completed_at').eq('user_id', userId).eq('is_completed', true),
    db.from('quiz_attempt_grants').select('quiz_id, extra_attempts, reason, granted_at, granted_by_email')
      .eq('user_id', userId).order('granted_at', { ascending: true }),
  ])

  // ── Orders (PAI-07) and their acceptance evidence (ADM-02) ──
  if (payments.error) log.error({ err: payments.error.message }, 'customer orders unreadable')
  const orderRows = rowsOf(payments.data).map(toOrderRow)
  const orders = {
    state: (payments.error ? 'unavailable' : 'ok') as SectionState,
    rows: orderRows,
    counts: countOrders(orderRows.map(o => o.status)),
  }

  // ── Registration acceptance (ADM-02) ──
  if (acceptances.error) log.error({ err: acceptances.error.message }, 'legal acceptances unreadable')
  const p = (profile.data ?? null) as { accepted_terms_version?: string | null; accepted_privacy_version?: string | null } | null
  const registration = {
    state: (acceptances.error ? 'unavailable' : 'ok') as SectionState,
    acceptances: rowsOf(acceptances.data).map(toRegistrationAcceptance),
    profileTermsVersion: p?.accepted_terms_version ?? null,
    profilePrivacyVersion: p?.accepted_privacy_version ?? null,
  }

  // ── Courses this learner is in ──
  const courseTitle = new Map<string, string>()
  for (const e of rowsOf(enrollments.data)) {
    const c = one<{ title?: string; code?: string | null }>(e.courses)
    if (typeof e.course_id === 'string') {
      courseTitle.set(e.course_id, c ? [c.code, c.title].filter(Boolean).join(' — ') || '—' : '—')
    }
  }

  // ── Openings (REM-04) versus completions ──
  const opensState: SectionState = opens.error
    ? (isMissingRelation(opens.error) ? 'not_enabled' : 'unavailable')
    : 'ok'
  if (opensState === 'unavailable') log.error({ err: opens.error?.message }, 'lesson openings unreadable')
  const openRows = opensState === 'ok' ? rowsOf(opens.data) : []
  const completionRows = completions.error ? [] : rowsOf(completions.data)

  for (const o of openRows) {
    if (typeof o.course_id === 'string' && !courseTitle.has(o.course_id)) courseTitle.set(o.course_id, '')
  }
  const lessonIds = [...new Set([...openRows, ...completionRows]
    .map(r => r.lesson_id).filter((v): v is string => typeof v === 'string'))]
  const lessons = await loadLessons(db, lessonIds)
  // An opening may name a course the learner is no longer enrolled in: give it a title.
  const untitled = [...courseTitle].filter(([, t]) => t === '').map(([id]) => id)
  if (untitled.length > 0) {
    const { data } = await db.from('courses').select('id, title, code').in('id', untitled)
    for (const c of rowsOf(data)) courseTitle.set(String(c.id), [c.code, c.title].filter(Boolean).join(' — ') || '—')
  }

  const activity = {
    state: opensState,
    completionsState: (completions.error ? 'unavailable' : 'ok') as SectionState,
    courses: summariseCourseActivity([...courseTitle.keys()], openRows, completionRows, lessons)
      .map(a => ({ ...a, courseTitle: courseTitle.get(a.courseId) || '—' })),
  }

  // ── Final exams and their budget (QUI-14) ──
  const exams = await loadExams(db, userId, courseTitle, grants)

  return { orders, registration, activity, exams }
}

async function loadLessons(db: ReturnType<typeof createAdminClient>, ids: string[]): Promise<Map<string, LessonMeta>> {
  const out = new Map<string, LessonMeta>()
  if (ids.length === 0) return out
  const { data, error } = await db.from('lessons').select('id, title, modules(title, course_id)').in('id', ids)
  if (error) {
    log.error({ err: error.message }, 'lesson titles unreadable')
    return out
  }
  for (const l of rowsOf(data)) {
    const m = one<{ title?: string; course_id?: string }>(l.modules)
    out.set(String(l.id), {
      id: String(l.id),
      title: String(l.title ?? '—'),
      moduleTitle: m?.title ?? null,
      courseId: m?.course_id ?? null,
    })
  }
  return out
}

async function loadExams(
  db: ReturnType<typeof createAdminClient>,
  userId: string,
  courseTitle: Map<string, string>,
  grants: { data: unknown; error: { message: string } | null },
): Promise<CustomerRecord['exams']> {
  const grantsState: SectionState = grants.error
    ? (isMissingRelation(grants.error) ? 'not_enabled' : 'unavailable')
    : 'ok'
  if (grantsState === 'unavailable') log.error({ err: grants.error?.message }, 'attempt grants unreadable')

  const courseIds = [...courseTitle.keys()]
  if (courseIds.length === 0) return { state: 'ok', grantsState, exams: [] }

  // A course-scoped quiz IS the final exam (lib/learn/assessment.ts).
  const { data: quizzes, error: quizErr } = await db.from('quizzes')
    .select('id, title, course_id, created_at').in('course_id', courseIds).order('created_at', { ascending: true })
  if (quizErr) {
    log.error({ err: quizErr.message }, 'final exams unreadable')
    return { state: 'unavailable', grantsState, exams: [] }
  }
  const examRows = rowsOf(quizzes)
  if (examRows.length === 0) return { state: 'ok', grantsState, exams: [] }

  const { data: attempts, error: attErr } = await db.from('quiz_attempts')
    .select('quiz_id, score, passed, created_at').eq('user_id', userId)
    .in('quiz_id', examRows.map(q => String(q.id))).order('created_at', { ascending: true })
  if (attErr) {
    log.error({ err: attErr.message }, 'final exam attempts unreadable')
    return { state: 'unavailable', grantsState, exams: [] }
  }

  const grantRows = grantsState === 'ok' ? rowsOf(grants.data) : []
  const exams: FinalExamRecord[] = examRows.map(q => {
    const quizId = String(q.id)
    const mine = rowsOf(attempts).filter(a => a.quiz_id === quizId)
    const myGrants = grantRows.filter(g => g.quiz_id === quizId)
    const scores = mine.map(a => (typeof a.score === 'number' ? a.score : Number(a.score))).filter(n => Number.isFinite(n))
    return {
      quizId,
      title: String(q.title ?? 'Examen final'),
      courseId: String(q.course_id),
      courseTitle: courseTitle.get(String(q.course_id)) || '—',
      budget: examBudget(FINAL_EXAM_MAX_ATTEMPTS, mine.length, sumGranted(myGrants)),
      bestScore: scores.length > 0 ? Math.max(...scores) : null,
      passed: mine.some(a => a.passed === true),
      attempts: mine.map(a => ({
        at: String(a.created_at ?? ''),
        score: Number.isFinite(Number(a.score)) ? Number(a.score) : null,
        passed: a.passed === true,
      })),
      grants: myGrants.map(g => ({
        at: String(g.granted_at ?? ''),
        extra: Number(g.extra_attempts ?? 0),
        reason: String(g.reason ?? ''),
        by: typeof g.granted_by_email === 'string' ? g.granted_by_email : null,
      })),
    }
  })
  return { state: 'ok', grantsState, exams }
}
