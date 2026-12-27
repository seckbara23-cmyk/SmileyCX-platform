/**
 * CX-RAPID-09 S2-06 and S2-07 — the registration and sign-in messages a
 * visitor reads are French, and a sentence never breaks inside a word.
 *
 * S2-06: an invalid e-mail on registration read « Invalid email », Zod's
 * English default. The registration action shows the first issue of each field
 * as-is, so the schemas themselves must carry French messages.
 * S2-07: the sign-in error used `break-all`, which split « adresse » into
 * « adres / se ».
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react'
import {
  EmailSchema, ForgotPasswordSchema, INVALID_EMAIL_MESSAGE, RegistrationSchema, ResendVerificationSchema,
} from '@/lib/validation/schemas'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

/** Zod's English defaults, any of which on a form is the defect. */
const ZOD_ENGLISH = /Invalid|Required|String must|Expected|must contain|character\(s\)|at least|at most/i

/** First message per field, exactly as `registerLearner` builds its `errors`. */
function fieldErrors(input: Record<string, unknown>): Record<string, string> {
  const r = RegistrationSchema.safeParse(input)
  expect(r.success).toBe(false)
  const errors: Record<string, string> = {}
  if (!r.success) {
    for (const issue of r.error.issues) {
      const key = String(issue.path[0] ?? '_form')
      if (!errors[key]) errors[key] = issue.message
    }
  }
  return errors
}

const VALID = {
  firstName: 'Awa', lastName: 'Ndiaye', email: 'awa@example.test',
  password: 'Correct-Horse-42', confirmPassword: 'Correct-Horse-42',
  acceptedTermsVersion: '1.1', acceptedPrivacyVersion: '1.1',
}

describe('S2-06 · registration messages are French', () => {
  it('an invalid e-mail reads « Adresse e-mail invalide »', () => {
    expect(INVALID_EMAIL_MESSAGE).toBe('Adresse e-mail invalide')
    expect(fieldErrors({ ...VALID, email: 'pas-une-adresse' }).email).toBe('Adresse e-mail invalide')
  })

  it('an empty e-mail asks for one, and a too-long one says so, in French', () => {
    expect(fieldErrors({ ...VALID, email: '' }).email).toBe('Saisissez votre adresse e-mail')
    expect(fieldErrors({ ...VALID, email: `${'a'.repeat(250)}@example.test` }).email).toMatch(/^Adresse e-mail trop longue/)
  })

  it('the empty form, the short password and the mismatch: not one English message', () => {
    const empty = fieldErrors({ firstName: '', lastName: '', email: '', password: '', confirmPassword: 'x',
      acceptedTermsVersion: '', acceptedPrivacyVersion: '' })
    expect(Object.keys(empty)).toEqual(expect.arrayContaining(['firstName', 'lastName', 'email', 'password', 'confirmPassword']))
    for (const m of Object.values(empty)) expect(m).not.toMatch(ZOD_ENGLISH)
    expect(fieldErrors({ ...VALID, password: 'court', confirmPassword: 'court' }).password)
      .toBe('Le mot de passe doit contenir au moins 12 caractères')
    expect(fieldErrors({ ...VALID, confirmPassword: 'autre-chose-42A' }).confirmPassword).toBe('Les mots de passe ne correspondent pas.')
  })

  it('a missing field is not « Required »', () => {
    const missing = fieldErrors({})
    for (const m of Object.values(missing)) expect(m).not.toMatch(ZOD_ENGLISH)
  })

  it('the other e-mail schemas share the French message', () => {
    for (const schema of [ResendVerificationSchema, ForgotPasswordSchema]) {
      const r = schema.safeParse({ email: 'abc' })
      expect(r.success).toBe(false)
      if (!r.success) expect(r.error.issues[0].message).toBe(INVALID_EMAIL_MESSAGE)
    }
    expect(EmailSchema.parse('Awa@Example.Test')).toBe('awa@example.test')
  })

  it('the resend action and the forgot-password page say it in French too', () => {
    expect(read('app/actions/auth.ts')).toContain('message: `${INVALID_EMAIL_MESSAGE}.`')
    expect(read('app/actions/auth.ts')).not.toContain('Adresse email invalide')
    expect(read('app/(auth)/forgot-password/page.tsx')).toContain('Veuillez saisir une adresse e-mail valide.')
  })

  it('the free-enrolment action and the course video fallback carry no English', () => {
    const enrol = read('app/actions/enrollment.ts')
    for (const s of ['Free enrollment is not available', 'Invalid course ID', 'Not authenticated', 'Course not found']) {
      expect(enrol).not.toContain(s)
    }
    expect(read('app/(public)/courses/[slug]/page.tsx')).not.toContain('Your browser does not support')
  })
})

// ── The sign-in form ──────────────────────────────────────────────────────

const auth = vi.hoisted(() => ({ impl: async (): Promise<unknown> => ({ data: {}, error: null }) }))
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { signInWithPassword: () => auth.impl() } }),
}))

afterEach(() => { cleanup(); vi.useRealTimers() })

async function submit() {
  const { default: LoginForm } = await import('@/app/(auth)/login/LoginForm')
  render(<LoginForm />)
  fireEvent.change(screen.getByLabelText(/^Email/), { target: { value: 'awa@example.test' } })
  fireEvent.change(screen.getByLabelText('Mot de passe'), { target: { value: 'un-mot-de-passe' } })
  fireEvent.click(screen.getByRole('button', { name: 'Se connecter' }))
}

describe('S2-06 / S2-07 · the sign-in errors', () => {
  it('a network failure is explained in French, never as the raw « Failed to fetch »', async () => {
    auth.impl = async () => { throw new TypeError('Failed to fetch') }
    await submit()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toBe('Le service de connexion ne répond pas. Vérifiez votre accès à internet, puis réessayez.')
    expect(alert.textContent).not.toMatch(/fetch|timeout/i)
  })

  it('the 10-second timeout is explained in French, never as « Auth timeout »', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    auth.impl = () => new Promise(() => {})
    await submit()
    await vi.advanceTimersByTimeAsync(10_001)
    await waitFor(() => expect(screen.getByRole('alert').textContent)
      .toBe('La connexion prend trop de temps. Vérifiez votre accès à internet, puis réessayez.'))
  })

  it('wrong credentials: the message wraps between words, not inside « adresse » (S2-07)', async () => {
    auth.impl = async () => ({ data: {}, error: { message: 'Invalid login credentials' } })
    await submit()
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain('votre adresse email n\'a pas encore été confirmée')
    expect(alert.className).toContain('break-words')
    expect(alert.className).not.toContain('break-all')
    expect(read('app/(auth)/login/LoginForm.tsx')).not.toMatch(/className="[^"]*break-all/)
  })
})
