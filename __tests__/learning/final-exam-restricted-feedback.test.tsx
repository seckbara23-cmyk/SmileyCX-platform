/**
 * XP-UAT-FINAL-01 — after a final exam is sent, the server gives the score and
 * never the key (XPA-8 B-2.3A). The page compared each answer with that missing
 * key and painted every chosen answer red, even for a learner with 100 %.
 */
import { render, screen, cleanup, fireEvent } from '@testing-library/react'

const state = vi.hoisted(() => ({ result: {} as Record<string, unknown>, client: null as unknown }))
vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }))
const router = { push: () => {} }
vi.mock('next/navigation', () => ({ useParams: () => ({ courseSlug: 'c1-f1' }), useRouter: () => router }))
vi.mock('@/components/certificates/CertificateNextStep', () => ({ default: () => null }))
vi.mock('@/app/actions/quiz', () => ({ submitQuizAnswers: async () => state.result, finalExamAllowance: async () => null }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => state.client }))

const q = (id: string, question: string, options: string[], question_type: string, order_index: number) => ({ id, question, options, question_type, order_index, question_image_url: null })
const rows: Record<string, unknown> = {
  courses: { id: 'c1' }, modules: [], quiz_attempts: [],
  quizzes: { id: 'exam', title: 'Examen', passing_score: 80 },
  quiz_questions: [
    q('one', 'Une seule ?', ['Saluer', 'Attendre'], 'multiple_choice', 1),
    q('many', 'Plusieurs ?', ['Sourire', 'Regarder', 'Soupirer'], 'multiple_answer', 2),
    q('tf', 'Vrai ou faux ?', ['Vrai', 'Faux'], 'true_false', 3),
    q('pic', 'Quelle image ?', ['Accueil', 'Rayon'], 'visual_choice', 4),
  ],
}
state.client = {
  auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
  from: (t: string) => {
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'order', 'limit', 'maybeSingle']) b[m] = () => b
    b.then = (ok: (_v: unknown) => unknown) => Promise.resolve({ data: rows[t], error: null }).then(ok)
    return b
  },
}

import FinalExamPage from '@/app/(learn)/learn/[courseSlug]/final-exam/page'

const CHOSEN = ['Saluer', 'Sourire', 'Regarder', 'Vrai', 'Accueil']
const button = (t: string) => screen.getByText((_c, el) => el?.tagName === 'BUTTON' && el.textContent!.includes(t))
async function sit(result: Record<string, unknown>) {
  state.result = result
  render(<FinalExamPage />)
  await screen.findByText(/Une seule/)
  for (const t of CHOSEN) fireEvent.click(button(t))
  for (const t of CHOSEN) expect(button(t)).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(screen.getByRole('button', { name: /Vérifier mes réponses/ }))
  await screen.findByText(/Score/)
}
const answers = () => screen.getAllByRole('button').filter(b => b.hasAttribute('aria-pressed'))
afterEach(cleanup)

it.each([
  ['100 %, passed', { score: 100, passed: true, correctCount: 4 }],
  ['25 %, failed', { score: 25, passed: false, correctCount: 1 }],
])('%s, no key received: no answer is called right or wrong, and the page says why', async (_l, outcome) => {
  await sit({ ...outcome, totalQuestions: 4, attemptsRemaining: 2, restrictedFeedback: true })
  expect(answers()).toHaveLength(9)
  for (const b of answers()) {
    expect(b.className, b.textContent!).not.toMatch(/red|success/)
    expect(b.textContent).not.toMatch(/✓|✗|réponse/)
  }
  for (const t of CHOSEN) expect(button(t).className).toContain('bg-amber-500/20')   // still shown as chosen
  expect(screen.getByText(/La correction question par question n’est pas affichée/)).toBeInTheDocument()
})

it('if a key is ever received, right and wrong are marked as in a module quiz', async () => {
  await sit({ score: 50, passed: false, correctCount: 2, attemptsRemaining: 2, correctAnswers: { one: 0, tf: 1, pic: 0 }, multipleAnswerCorrect: { many: [0, 2] } })
  const said = Object.fromEntries(['Saluer', 'Attendre', 'Sourire', 'Regarder', 'Soupirer', 'Vrai', 'Faux', 'Accueil', 'Rayon'].map(t => [t, button(t).textContent!.match(/[✓✗].*/)?.[0] ?? '']))
  const right = '✓ Bonne réponse', wrong = '✗ Votre réponse, incorrecte'
  expect(said).toEqual({ Saluer: right, Attendre: '', Sourire: right, Regarder: wrong, Soupirer: right, Vrai: wrong, Faux: right, Accueil: right, Rayon: '' })
  expect(screen.queryByText(/La correction question par question/)).toBeNull()
})
