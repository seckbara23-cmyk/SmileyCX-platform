/**
 * QUI-14 — what the exam page announces: three tries, plus what our team added.
 */
import { render, screen, waitFor, cleanup, fireEvent } from '@testing-library/react'

const state = vi.hoisted(() => ({
  attempts: [] as { score: number; max_score: number }[],
  allowance: null as null | { allowed: number; remaining: number } | Error,
  asked: 0,
  result: {} as Record<string, unknown>,
}))
vi.mock('next/link', () => ({ default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a> }))
const router = { push: () => {} }
vi.mock('next/navigation', () => ({ useParams: () => ({ courseSlug: 'c1-f1' }), useRouter: () => router }))
vi.mock('@/components/certificates/CertificateNextStep', () => ({ default: () => null }))
vi.mock('@/app/actions/quiz', () => ({
  submitQuizAnswers: async () => state.result,
  finalExamAllowance: async () => {
    state.asked++
    if (state.allowance instanceof Error) throw state.allowance
    return state.allowance
  },
}))
const client = vi.hoisted(() => ({ value: null as unknown }))
vi.mock('@/lib/supabase/client', () => ({ createClient: () => client.value }))

const rows: Record<string, () => unknown> = {
  courses:        () => ({ id: 'c1' }),
  modules:        () => [],
  quizzes:        () => ({ id: 'exam', title: 'Examen', passing_score: 80 }),
  quiz_attempts:  () => state.attempts,
  quiz_questions: () => [{ id: 'q1', question: 'Q ?', options: ['a', 'b'], order_index: 1, question_type: 'multiple_choice', question_image_url: null }],
}
client.value = {
  auth: { getUser: async () => ({ data: { user: { id: 'u1' } } }) },
  from: (t: string) => {
    const b: Record<string, unknown> = {}
    for (const m of ['select', 'eq', 'order', 'limit', 'maybeSingle']) b[m] = () => b
    b.then = (ok: (_v: unknown) => unknown) => Promise.resolve({ data: rows[t](), error: null }).then(ok)
    return b
  },
}

import FinalExamPage from '@/app/(learn)/learn/[courseSlug]/final-exam/page'

const failed = (n: number) => Array.from({ length: n }, () => ({ score: 40, max_score: 100 }))
const line = async () => (await screen.findByText(/Vous disposez de/)).textContent!.replace(/\u00a0/g, ' ')
const TODAY = '• Vous disposez de 3 tentatives pour cet examen : prenez le temps de revoir les leçons avant chacune'

beforeEach(() => { state.attempts = []; state.allowance = null; state.asked = 0; state.result = {} })
afterEach(cleanup)

it('before three tries: today’s text, and the server is not even asked', async () => {
  state.attempts = failed(2)
  render(<FinalExamPage />)
  expect(await line()).toBe(TODAY)
  expect(state.asked).toBe(0)
})

it.each([
  ['the server cannot say', null],
  ['the request fails', new Error('offline')],
])('after three tries, %s: today’s text', async (_l, allowance) => {
  state.attempts = failed(3)
  state.allowance = allowance
  render(<FinalExamPage />)
  await waitFor(() => expect(state.asked).toBe(1))
  expect(await line()).toBe(TODAY)
  expect(screen.queryByText(/Il vous reste/)).toBeNull()
})

it.each([[3, 3], [5, 5]])('no try left out of %i: says it before the learner answers', async (n, allowed) => {
  state.attempts = failed(n)
  state.allowance = { allowed, remaining: 0 }
  render(<FinalExamPage />)
  expect(await screen.findByRole('status')).toHaveTextContent(`Vous avez utilisé vos ${allowed} tentatives pour cet examen.`)
  expect(screen.getByRole('link', { name: 'Nous contacter' })).toHaveAttribute('href', '/contact')
  expect(screen.queryByText(/Q \?/)).toBeNull()
  expect(screen.queryByRole('button', { name: /Vérifier mes réponses/ })).toBeNull()
})

it('the last try just failed: the corrections stay on screen, then no new exam opens', async () => {
  state.attempts = failed(2)
  state.result = { score: 0, correctCount: 0, passed: false, attemptsRemaining: 0, correctAnswers: { q1: 1 } }
  render(<FinalExamPage />)
  fireEvent.click(await screen.findByRole('button', { name: /A\./ }))
  fireEvent.click(screen.getByRole('button', { name: /Vérifier mes réponses/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Recommencer/ }))
  expect(await screen.findByRole('status')).toHaveTextContent('Vous avez utilisé vos 3 tentatives')
  expect(screen.queryByText(/Q \?/)).toBeNull()
})

it('a learner who already passed can still sit it again on screen', async () => {
  state.attempts = [...failed(2), { score: 90, max_score: 100 }]
  render(<FinalExamPage />)
  expect(await screen.findByText(/Q \?/)).toBeInTheDocument()
  expect(screen.queryByRole('status')).toBeNull()
})

it('after three tries, with two granted: says so, and how many are left', async () => {
  state.attempts = failed(3)
  state.allowance = { allowed: 5, remaining: 2 }
  render(<FinalExamPage />)
  expect(await screen.findByText('Il vous reste 2 tentatives.')).toBeInTheDocument()
  expect(await line()).toContain('3 tentatives pour cet examen, plus 2 accordées par notre équipe : prenez')
})
