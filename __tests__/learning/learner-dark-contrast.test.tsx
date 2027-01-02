/**
 * XP-UAT-FINAL-01 · what a learner must be able to see on the dark lesson pages,
 * and a header that never offers « Se connecter » to somebody already signed in.
 *
 * The colours are measured, not listed: every mark that carries a meaning must
 * reach 3:1 against the ground it is drawn on (WCAG 1.4.11).
 */
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import config from '../../tailwind.config'

const auth = vi.hoisted(() => ({
  user: { id: 'u-1' } as { id: string } | null,
  profile: { full_name: 'Awa Diop', email: 'awa@example.test', platform_role: 'user' } as Record<string, unknown> | null,
  release: [] as (() => void)[],
}))
vi.mock('@/lib/supabase/client', () => {
  const client = {
    auth: {
      getUser: () => new Promise(r => auth.release.push(() => r({ data: { user: auth.user } }))),
      onAuthStateChange: () => ({ data: { subscription: { unsubscribe: () => {} } } }),
      signOut: async () => ({}),
    },
    from: () => ({ select: () => ({ eq: () => ({ single: async () => ({ data: auth.profile }) }) }) }),
  }
  return { createClient: () => client }
})
vi.mock('next/navigation', () => ({ usePathname: () => '/dashboard' }))
vi.mock('@/lib/pilot', async orig => ({ ...(await orig<object>()), PILOT_MODE: true }))

import Header from '@/components/layout/Header'
import LessonSidebar from '@/components/lms/LessonSidebar'
import AnswerOutcome from '@/components/quiz/AnswerOutcome'

const ROOT = join(__dirname, '../..')
const src = (p: string) => readFileSync(join(ROOT, p), 'utf8')
const palette = (config.theme!.extend as { colors: Record<string, unknown> }).colors
const hex = (name: string) => { const v = palette[name]; return typeof v === 'string' ? v : (v as { DEFAULT: string }).DEFAULT }
const lum = (h: string) => {
  const [r, g, b] = [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255).map(c => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}
const ratio = (a: string, b: string) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05) }
const MENU = '#1a1d27', PAGE = '#0f1117'

describe('colours on the dark lesson pages', () => {
  it('the navy of the charter cannot be seen there; the green and the orange can', () => {
    expect(ratio(hex('primary'), MENU)).toBeLessThan(1.5)
    for (const ground of [MENU, PAGE]) for (const c of ['success', 'secondary']) expect(ratio(hex(c), ground)).toBeGreaterThan(3)
    expect(ratio(hex('footer'), hex('secondary'))).toBeGreaterThan(3)   // the tick inside a chosen box
  })

  it('no mark that carries a meaning is navy: lesson menu, questions, exercises', () => {
    const LEARN = 'app/(learn)/learn/[courseSlug]'
    const pages = readdirSync(join(ROOT, LEARN), { recursive: true }).map(f => String(f).replace(/\\/g, '/')).filter(f => f.endsWith('page.tsx'))
    const files = ['components/lms/LessonSidebar.tsx', 'components/lms/ExerciseBlock.tsx', 'components/quiz/DragMatchQuestion.tsx', ...pages.map(f => `${LEARN}/${f}`)]
    expect(files.length).toBeGreaterThanOrEqual(6)
    for (const f of files) {
      expect(src(f), f).not.toMatch(/border-primary|ring-primary|text-primary/)
      // A navy button is readable by its white label; a navy tick, dot or bar is not.
      for (const [line] of src(f).matchAll(/[^\n]*\bbg-primary\b[^\n]*/g)) expect(line, f).toMatch(/text-white/)
    }
  })

  it('the menu: green for the lessons done and the course bar, orange for the present one', () => {
    const lesson = (id: string, n: number) => ({ id, slug: id, title: `Leçon ${id}`, order_index: n, duration_minutes: 3 })
    const modules = [{ id: 'm1', title: 'Accueil', order_index: 1, lessons: [lesson('a', 1), lesson('b', 2), lesson('c', 3)] }]
    const props = {
      courseSlug: 'c1-f1', modules, progress: { a: true }, activeLessonId: 'b', activeModuleId: 'm1',
      validatedModules: new Set(), modulesWithQuiz: new Set(), hasFinalExam: false, finalExamPassed: false, sideOpen: true, onClose: () => {},
    } as unknown as React.ComponentProps<typeof LessonSidebar>
    render(<LessonSidebar {...props} />)
    const row = (t: string) => screen.getByText(t).closest('a')!
    expect(row('Leçon a').querySelector('.bg-success')).not.toBeNull()
    expect(row('Leçon b').className).toContain('border-secondary')
    expect(row('Leçon b').querySelector('.border-secondary')).not.toBeNull()
    expect(row('Leçon c').querySelector('.bg-success, .border-secondary')).toBeNull()
    expect(screen.getByRole('progressbar', { name: 'Progression des leçons' }).firstElementChild!.className).toContain('bg-success')
  })
})

describe('the header of a page for signed-in people', () => {
  beforeEach(() => { auth.user = { id: 'u-1' }; auth.release = [] })
  afterEach(cleanup)
  const answer = () => act(async () => { auth.release.forEach(f => f()) })

  it('never shows « Se connecter » while the account is being read, then shows the name', async () => {
    render(<Header signedIn />)
    expect(screen.queryByText('Se connecter')).toBeNull()
    expect(screen.getByTestId('account-pending')).toBeTruthy()
    await answer()
    await waitFor(() => expect(screen.getByText('Awa Diop')).toBeTruthy())
    expect(screen.queryByTestId('account-pending')).toBeNull()
  })
  it('a session that has ended gets the button back', async () => {
    auth.user = null
    render(<Header signedIn />)
    await answer()
    await waitFor(() => expect(screen.getByText('Se connecter')).toBeTruthy())
  })
  it('a public page offers it at once, as before', () => {
    render(<Header />)
    expect(screen.getByText('Se connecter')).toBeTruthy()
    expect(screen.queryByTestId('account-pending')).toBeNull()
  })
  it('is asked for by the learner pages, and by no public one', () => {
    expect(src('app/(platform)/layout.tsx')).toContain('<Header signedIn />')
    expect(src('app/(learn)/layout.tsx')).toContain('<Header compact signedIn />')
    for (const f of ['app/(public)/layout.tsx', 'app/page.tsx', 'app/payment/layout.tsx', 'app/not-found.tsx']) expect(src(f), f).not.toContain('signedIn')
  })
})

describe('the answers of a quiz and of the final exam, without relying on colour', () => {
  const PAGES = ['app/(learn)/learn/[courseSlug]/[moduleId]/quiz/page.tsx', 'app/(learn)/learn/[courseSlug]/final-exam/page.tsx']

  it('every choice says whether it is chosen, and every kind of question says which choice was right', () => {
    for (const f of PAGES) {
      const choices = src(f).split('<button key={oi}').slice(1).map(b => b.slice(0, b.indexOf('</button>')))
      expect(choices.length, f).toBe(4)
      for (const c of choices) {
        expect(c, f).toContain('aria-pressed={isSelected}')
        expect(c, f).toContain('<AnswerOutcome correct={isCorrectOpt} wrong={isWrongOpt} />')
      }
      // Nothing tells the right answer before the server has corrected the answers.
      expect(src(f).match(/isCorrectOpt\s*= submitted && /g)?.length, f).toBe(4)
      // And nothing is called wrong when the server kept the key to itself (final exam).
      expect(src(f).match(/isWrongOpt\s*= submitted && isSelected && (?:serverCorrect !== undefined|!!maCorrect) && /g)?.length, f).toBe(4)
    }
  })

  it('the sign and the words: right, wrong, and nothing for the others', () => {
    const { container, rerender } = render(<AnswerOutcome correct wrong={false} />)
    expect(container.textContent).toBe('✓ Bonne réponse')
    rerender(<AnswerOutcome correct={false} wrong />)
    expect(container.textContent).toBe('✗ Votre réponse, incorrecte')
    rerender(<AnswerOutcome correct={undefined} wrong={false} />)
    expect(container.innerHTML).toBe('')
  })

  it('no sentence is too faint to read: 4.5:1 or more on the dark pages', () => {
    const white = (alpha: number) => '#' + [1, 3, 5].map(i => Math.round(255 * alpha + parseInt(MENU.slice(i, i + 2), 16) * (1 - alpha)).toString(16).padStart(2, '0')).join('')
    expect(ratio(white(0.3), MENU)).toBeLessThan(4.5)
    expect(ratio(white(0.5), MENU)).toBeGreaterThan(4.5)
    for (const f of [...PAGES, 'components/lms/ExerciseBlock.tsx', 'components/lms/LessonSidebar.tsx', 'components/quiz/DragMatchQuestion.tsx'])
      for (const [line] of src(f).matchAll(/<(?:p|span)[^>]*text-white\/(?:\d|[1-4]\d)\b[^\n]*/g)) expect(line, f).toMatch(/select-none">·</)
  })
})
