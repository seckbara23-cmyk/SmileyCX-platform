/**
 * CX-RAPID-09 LMS — resume point (S2-17), one progression rule (S2-10),
 * « Suivante » (S2-11), the warm-up route (LIV-01) and the readability fixes
 * (S2-16, S2-21). Every case runs the real exported code.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen } from '@testing-library/react'
import {
  resolveCourseEntry, courseEntryLabel, formatPosition, latestOpen, reviewHref,
  type OutlineModule, type CourseEntryInput,
} from '@/lib/learn/resume'
import {
  summariseProgression, progressPercent, classifyCourseQuizzes,
  lessonProgressLabel, moduleQuizLabel, finalExamLabel,
} from '@/lib/learn/progression'
import { lessonQuizHref } from '@/lib/learn/routes'
import { lessonOpensFromResult } from '@/lib/learn/lesson-opens'
import { isMissingObject } from '@/lib/supabase/missing-object'
import CourseProgressSummary from '@/components/learn/CourseProgressSummary'

vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) =>
    <a href={href} {...rest}>{children}</a>,
}))
import LessonNavigation from '@/components/lms/LessonNavigation'

// ── A course shaped like production: the Introduction sits inside module 1 ──
const L = (id: string, order: number, title = `Leçon ${id}`, duration = 5) =>
  ({ id, slug: id, title, order_index: order, duration_minutes: duration })
const OUTLINE: OutlineModule[] = [
  { id: 'm2', order_index: 2, lessons: [L('m2l1', 1), L('m2l2', 2)] },
  { id: 'm1', order_index: 1, lessons: [L('m1l2', 3), L('intro', 1, 'Introduction'), L('m1l1', 2)] },
  { id: 'm3', order_index: 3, lessons: [L('m3l1', 1), L('concl', 2, 'Conclusion')] },
]
const input = (over: Partial<CourseEntryInput> = {}): CourseEntryInput => ({
  courseSlug: 'c1-f1',
  modules: OUTLINE,
  completedLessonIds: new Set(),
  opens: null,
  moduleQuizByModule: new Map([['m1', 'q1'], ['m2', 'q2']]),
  finalExamId: 'exam',
  passedQuizIds: new Set(),
  ...over,
})
const open = (lesson: string, at: string, pos: number) =>
  ({ lesson_id: lesson, course_id: 'c', last_opened_at: at, last_position_seconds: pos })

// ══════════════════════════════════════════════════════════════════════════
describe('S2-17 · « Commencer » opens the first step', () => {
  it('a fresh course starts at the Introduction, whatever order the rows arrive in', () => {
    const e = resolveCourseEntry(input())
    expect(e).toEqual({ kind: 'start', href: '/learn/c1-f1/m1/intro' })
    expect(courseEntryLabel(e.kind)).toBe('Commencer')
  })

  it('a course without modules degrades to the course page, never a broken route', () => {
    expect(resolveCourseEntry(input({ modules: [] })).href).toBe('/courses/c1-f1')
  })
})

describe('S2-17 · « Continuer » opens the last lesson left', () => {
  it('UAT: left M1 L2 at 1:02 → M1 L2, with the position carried', () => {
    const e = resolveCourseEntry(input({
      completedLessonIds: new Set(['intro', 'm1l1']),
      opens: [open('m2l2', '2026-11-20T08:00:00Z', 0), open('m1l2', '2026-11-20T09:00:00Z', 62)],
    }))
    expect(e).toEqual({ kind: 'resume', href: '/learn/c1-f1/m1/m1l2', positionSeconds: 62 })
    expect(courseEntryLabel(e.kind)).toBe('Continuer')
    expect(formatPosition(e.positionSeconds!)).toBe('1:02')
  })

  it('UAT: never the Conclusion just because it is first in database order', () => {
    const e = resolveCourseEntry(input({ completedLessonIds: new Set(['intro']) }))
    expect(e.href).toBe('/learn/c1-f1/m1/m1l1')
  })

  it('a lesson finished and watched to the end continues to the step after it', () => {
    const e = resolveCourseEntry(input({
      completedLessonIds: new Set(['intro', 'm1l1']),
      opens: [open('m1l1', '2026-11-20T09:00:00Z', 5 * 60 - 3)],
    }))
    expect(e.href).toBe('/learn/c1-f1/m1/m1l2')
  })

  it('the last lesson of a module, finished → the module quiz', () => {
    const e = resolveCourseEntry(input({
      completedLessonIds: new Set(['intro', 'm1l1', 'm1l2']),
      opens: [open('m1l2', '2026-11-20T09:00:00Z', 0)],
    }))
    expect(e).toEqual({ kind: 'module-quiz', href: '/learn/c1-f1/m1/quiz' })
  })

  it('a completed lesson re-opened and left midway is resumed, not skipped', () => {
    const e = resolveCourseEntry(input({
      completedLessonIds: new Set(['intro', 'm1l1']),
      opens: [open('m1l1', '2026-11-20T09:00:00Z', 90)],
    }))
    expect(e.kind).toBe('resume')
    expect(e.href).toBe('/learn/c1-f1/m1/m1l1')
  })

  it('openings of lessons outside the outline are ignored', () => {
    expect(latestOpen([open('gone', '2026-11-21T00:00:00Z', 10)], new Set(['intro']))).toBeNull()
  })

  it('without recorded openings (opens = null: migration 070 not applied) the ordered fallback applies and progress is untouched', () => {
    const done = new Set(['intro', 'm1l1'])
    const e = resolveCourseEntry(input({ completedLessonIds: done, opens: null }))
    expect(e).toEqual({ kind: 'lesson', href: '/learn/c1-f1/m1/m1l2' })
    expect(done.size).toBe(2)
  })

  it('every lesson done → module quizzes in module order, then the exam, then the certificate', () => {
    const all = new Set(OUTLINE.flatMap(m => m.lessons.map(l => l.id)))
    expect(resolveCourseEntry(input({ completedLessonIds: all })).href).toBe('/learn/c1-f1/m1/quiz')
    expect(resolveCourseEntry(input({ completedLessonIds: all, passedQuizIds: new Set(['q1']) })).href)
      .toBe('/learn/c1-f1/m2/quiz')
    expect(resolveCourseEntry(input({ completedLessonIds: all, passedQuizIds: new Set(['q1', 'q2']) })).kind)
      .toBe('final-exam')
    expect(resolveCourseEntry(input({ completedLessonIds: all, passedQuizIds: new Set(['q1', 'q2', 'exam']) })))
      .toEqual({ kind: 'certificate', href: '/certificate/c1-f1' })
  })

  it('every lesson done, then one re-read midway: the exam and the certificate stay the next step', () => {
    const all   = new Set(OUTLINE.flatMap(m => m.lessons.map(l => l.id)))
    const opens = [open('m1l1', '2026-11-20T09:00:00Z', 90)]
    expect(resolveCourseEntry(input({ completedLessonIds: all, opens, passedQuizIds: new Set(['q1', 'q2']) })).kind)
      .toBe('final-exam')
    expect(resolveCourseEntry(input({ completedLessonIds: all, opens, passedQuizIds: new Set(['q1', 'q2', 'exam']) })).kind)
      .toBe('certificate')
  })

  it('opened but nothing recorded for this course: the ordered rule, as without openings', () => {
    const done = new Set(['intro', 'm1l1'])
    expect(resolveCourseEntry(input({ completedLessonIds: done, opens: [] })))
      .toEqual(resolveCourseEntry(input({ completedLessonIds: done, opens: null })))
  })

  it('an unreadable or missing table reads as « unknown », never as an empty history', () => {
    expect(lessonOpensFromResult({ data: null, error: { code: 'PGRST205' } })).toBeNull()
    expect(lessonOpensFromResult(null)).toBeNull()
    expect(lessonOpensFromResult({ data: [], error: null })).toEqual([])
  })

  it.each(['42P01', '42883', 'PGRST205', 'PGRST202'])('%s means « not migrated yet »', code => {
    expect(isMissingObject({ code })).toBe(true)
  })
  it('no other error does', () => {
    for (const e of [{ code: '42501' }, { code: '57014' }, {}, null, new Error('relation does not exist')]) {
      expect(isMissingObject(e)).toBe(false)
    }
  })
})

describe('« Revoir » a finished course opens its lessons, not the certificate', () => {
  it('goes to the first lesson in the player order, whatever order the rows arrive in', () => {
    expect(reviewHref('c1-f1', OUTLINE)).toBe('/learn/c1-f1/m1/intro')
  })

  it('degrades to the course page when no lesson is readable', () => {
    expect(reviewHref('c1-f1', [])).toBe('/courses/c1-f1')
    expect(reviewHref('c1-f1', [{ id: 'm1', order_index: 1, lessons: [] }])).toBe('/courses/c1-f1')
  })

  it('is what the dashboard and the course page link to', () => {
    const read = (f: string) => readFileSync(join(process.cwd(), f), 'utf8').replace(/\r\n/g, '\n')
    const finished = read('app/(platform)/dashboard/page.tsx').split('{completedCourses.map(')[1]
    expect(finished.split('Revoir')[0]).toMatch(/href=\{reviewUrl\}/)
    expect(finished.split('Revoir')[0]).not.toMatch(/href=\{continueUrl\}/)
    expect(read('app/(public)/courses/[slug]/page.tsx')).toMatch(/lessonsComplete && enrolledProgress\.nextStep !== 'done'\n\s+\? reviewHref\(/)
  })

  it('no sentence is glued to the link that follows it', () => {
    for (const f of ['app/(platform)/dashboard/page.tsx', 'app/payment/success/page.tsx']) {
      const src = readFileSync(join(process.cwd(), f), 'utf8').replace(/\r\n/g, '\n')
      expect(src.match(/[a-zà-ÿ][,.;:]\n\s*<Link[^\n]*/gi) ?? [], f).toEqual([])
    }
  })
})

// ══════════════════════════════════════════════════════════════════════════
describe('S2-10 · one progression rule, checked against production counts', () => {
  // Lead-verified counts: C1-F1 = 18 lessons, 3 module quizzes, 1 final exam.
  const lessons = Array.from({ length: 18 }, (_, i) => `l${i}`)
  const p = (done: number, passed: string[] = []) => summariseProgression({
    lessonIds: lessons,
    completedLessonIds: new Set(lessons.slice(0, done)),
    moduleQuizIds: ['q1', 'q2', 'q3'],
    finalExamId: 'exam',
    passedQuizIds: new Set(passed),
  })

  it('C1-F1 with 3 lessons done: 3 / 18 and 17 %, everywhere — not 22 steps and 14 %', () => {
    const r = p(3)
    expect(r.lessons).toEqual({ completed: 3, total: 18, percent: 17 })
    expect(lessonProgressLabel(r)).toBe('3 / 18 leçons terminées')
    expect(moduleQuizLabel(r)).toBe('Quiz de module : 0 / 3 réussi')
    expect(finalExamLabel(r)).toBe('Examen final : à passer')
  })

  it('quizzes never change the percentage; they are reported beside it', () => {
    expect(p(3, ['q1', 'q2']).lessons.percent).toBe(p(3).lessons.percent)
    expect(moduleQuizLabel(p(3, ['q1', 'q2']))).toBe('Quiz de module : 2 / 3 réussis')
  })

  it('all lessons is 100 %, but the journey is complete only with the assessments', () => {
    expect(p(18).lessons.percent).toBe(100)
    expect(p(18).journeyComplete).toBe(false)
    expect(p(18, ['q1', 'q2', 'q3']).journeyComplete).toBe(false)
    expect(p(18, ['q1', 'q2', 'q3', 'exam']).journeyComplete).toBe(true)
  })

  it('C1-F4 (8 lessons, no quiz, no exam): no assessment line at all', () => {
    const r = summariseProgression({
      lessonIds: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'], completedLessonIds: new Set(['a']),
      moduleQuizIds: [], finalExamId: null, passedQuizIds: new Set(),
    })
    expect(r.lessons.percent).toBe(13)
    expect(moduleQuizLabel(r)).toBeNull()
    expect(finalExamLabel(r)).toBeNull()
  })

  it('never shows 100 % one lesson early, nor 0 % after real work', () => {
    expect(progressPercent(199, 200)).toBe(99)
    expect(progressPercent(1, 300)).toBe(1)
    expect(progressPercent(0, 18)).toBe(0)
  })

  it('a lesson warm-up is neither a module quiz nor the final exam', () => {
    const c = classifyCourseQuizzes([
      { id: 'warm', module_id: null, course_id: null },
      { id: 'q1', module_id: 'm1', course_id: null },
      { id: 'exam', module_id: null, course_id: 'cA' },
      { id: 'other', module_id: 'mX', course_id: null },
      { id: 'otherExam', module_id: null, course_id: 'cB' },
    ], new Set(['m1']), 'cA')
    expect(Array.from(c.moduleQuizByModule.entries())).toEqual([['m1', 'q1']])
    expect(c.finalExamId).toBe('exam')
  })

  it('the same summary block renders the same figures on every screen', () => {
    render(<CourseProgressSummary progression={p(3, ['q1'])} certificate={<span>slot</span>} />)
    expect(screen.getByText('3 / 18 leçons terminées')).toBeInTheDocument()
    expect(screen.getByText('17%')).toBeInTheDocument()
    expect(screen.getByText('Quiz de module : 1 / 3 réussi · Examen final : à passer')).toBeInTheDocument()
    expect(screen.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '17')
    expect(screen.getByText('slot')).toBeInTheDocument()
  })

  it('the dashboard, the course page and the sidebar all use it', () => {
    for (const f of [
      'app/(platform)/dashboard/page.tsx',
      'app/(public)/courses/[slug]/page.tsx',
      'components/lms/LessonSidebar.tsx',
    ]) {
      const src = readFileSync(join(process.cwd(), f), 'utf8')
      expect(src, f).toMatch(/summariseProgression\(/)
      expect(src, f).toMatch(/<CourseProgressSummary/)
    }
  })
})

// ══════════════════════════════════════════════════════════════════════════
describe('LIV-01 · the warm-up has its own route', () => {
  it('names the quiz, and refuses a broken one', () => {
    expect(lessonQuizHref('c1-f1', 'm1', 'abc')).toBe('/learn/c1-f1/m1/quiz?quiz=abc')
    expect(lessonQuizHref('c1-f1', null, 'abc')).toBeNull()
    expect(lessonQuizHref('c1-f1', 'm1', undefined)).toBeNull()
  })

  it('the quiz page serves a requested warm-up only from a lesson of its own module', () => {
    const q = readFileSync(join(process.cwd(), 'app/(learn)/learn/[courseSlug]/[moduleId]/quiz/page.tsx'), 'utf8')
    expect(q).toMatch(/useSearchParams\(\)\?\.get\('quiz'\)/)
    expect(q).toMatch(/curLessons\.some\(\(l: LessonMeta\) => l\.id === rq\.lesson_id\)/)
    expect(q).toMatch(/let quizData = requested \?\? modQuiz/)
    // A warm-up validates no module, so it is never filed under one.
    expect(q).toMatch(/moduleId: quizLessonId \? null : resolvedModId/)
  })
})

// ══════════════════════════════════════════════════════════════════════════
describe('S2-11 / S2-21 · lesson navigation', () => {
  const props = {
    courseSlug: 'c1-f1',
    prevLesson: { id: 'p', title: 'Précédente', module: { id: 'm1' } },
    nextLesson: { id: 'n', title: 'Suivante', module: { id: 'm1' } },
    completed: false, justCompleted: false, isLastLesson: false, isLastLessonInModule: false,
    currentModHasQuiz: false, currentModPassed: false, moduleId: 'm1',
    canComplete: true, hasFinalExam: false, finalExamPassed: false, onMarkComplete: () => {},
  }

  it('an uncompleted lesson shows « Suivante » next to « Précédente »', () => {
    render(<LessonNavigation {...props} nextStep={{ href: '/learn/c1-f1/m1/n', label: 'Leçon suivante' }} />)
    expect(screen.getByText('Leçon précédente')).toBeInTheDocument()
    const next = screen.getAllByRole('link').find(a => a.getAttribute('href') === '/learn/c1-f1/m1/n' && /Leçon suivante/.test(a.textContent ?? ''))
    expect(next).toBeTruthy()
  })

  it('at a module boundary « Suivante » is the module quiz, and nothing is locked', () => {
    render(<LessonNavigation {...props} isLastLessonInModule currentModHasQuiz
      nextStep={{ href: '/learn/c1-f1/m1/quiz', label: 'Quiz du module' }} />)
    expect(screen.getAllByText('Quiz du module').length).toBeGreaterThan(0)
    expect(screen.queryByText(/Quiz requis pour continuer/)).toBeNull()
  })

  it('« Suivante » in the phone bar is white on its own ground, not navy on a dark bar', () => {
    render(<LessonNavigation {...props} nextLesson={{ id: 'n', title: 'N', module: { id: 'm1' } } as never} nextStep={null} />)
    const next = screen.getByText('Suivante').closest('a')!
    expect(next).toHaveAttribute('href', '/learn/c1-f1/m1/n')
    expect(next.className).toMatch(/(^| )bg-primary( |$)/)
    expect(next.className).toMatch(/(^| )text-white( |$)/)
  })

  it('the "progress is saved" caption is readable: 14 px, contrast ≥ 4.5:1', () => {
    render(<LessonNavigation {...props} nextStep={null} />)
    const caption = screen.getByText('Votre progression est sauvegardée automatiquement.')
    expect(caption.className).toContain('text-sm')
    const alpha = Number(/text-white\/(\d+)/.exec(caption.className)![1]) / 100
    // white at `alpha` over the player background #0f1117.
    const bg = [0x0f, 0x11, 0x17]
    const fg = bg.map(c => c + (255 - c) * alpha)
    const lum = (rgb: number[]) => rgb.map(v => v / 255)
      .map(v => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4))
      .reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0)
    const ratio = (lum(fg) + 0.05) / (lum(bg) + 0.05)
    expect(ratio).toBeGreaterThanOrEqual(4.5)
  })

  it('S2-16: « Recommencer le quiz » is a visible button, not dark-blue text', () => {
    const q = readFileSync(join(process.cwd(), 'app/(learn)/learn/[courseSlug]/[moduleId]/quiz/page.tsx'), 'utf8')
    const btn = q.slice(q.indexOf('onClick={handleRetry}'), q.indexOf('Recommencer le quiz'))
    expect(btn).toMatch(/text-white/)
    expect(btn).toMatch(/border-white\/40/)
    expect(btn).not.toMatch(/text-primary/)
  })
})
