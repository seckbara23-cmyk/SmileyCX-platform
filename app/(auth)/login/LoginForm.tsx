'use client'
import { useState, useMemo, useEffect } from 'react'
import Link from 'next/link'
import { Eye, EyeOff, Loader2 } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { Input } from '@/components/ui/Input'
import { resendVerification } from '@/app/actions/auth'

const AUTH_ERROR_MESSAGES: Record<string, string> = {
  reset_expired: 'Votre lien de réinitialisation a expiré. Demandez-en un nouveau ci-dessous.',
  auth_error:    "Le lien de confirmation est invalide ou a déjà été utilisé. Essayez de vous connecter.",
  // CX-AUTH-1: shown after the middleware signs out an authenticated
  // non-owner on the administration portal.
  forbidden:     'Accès non autorisé.',
  // XPA-6A email verification (app/auth/verify).
  verify_invalid: "Ce lien de confirmation n'est pas valide. Saisissez votre adresse ci-dessous pour en recevoir un nouveau.",
  verify_expired: 'Ce lien de confirmation a expiré ou a déjà été utilisé. Essayez de vous connecter ; si votre adresse n’est pas encore confirmée, demandez un nouvel email ci-dessous.',
}

/**
 * XPA-6A: sign-in failure message.
 *
 * Deliberately does NOT distinguish "wrong password" from "email not
 * confirmed", even though Supabase returns different error codes for them.
 * Distinguishing would turn the login form into an account-enumeration oracle —
 * an attacker could confirm that an address is registered without knowing its
 * password. The verification hint is appended unconditionally instead: it helps
 * the legitimate unverified user and tells an attacker nothing.
 */
const SIGN_IN_FAILED =
  "Email ou mot de passe incorrect — ou votre adresse email n'a pas encore été confirmée."

/**
 * S2-06: what the visitor reads when the sign-in request itself fails (no
 * network, the 10-second timeout). The raw error used to be shown, which put
 * English such as « Failed to fetch » or « Auth timeout 10 s » on the page.
 */
const SIGN_IN_TIMED_OUT =
  'La connexion prend trop de temps. Vérifiez votre accès à internet, puis réessayez.'
const SIGN_IN_UNREACHABLE =
  'Le service de connexion ne répond pas. Vérifiez votre accès à internet, puis réessayez.'
const AUTH_TIMEOUT = 'auth-timeout'

interface Props {
  next?: string
  error?: string
  /** True when served from the private administration hostname (CX-AUTH-1). */
  adminPortal?: boolean
}

export default function LoginForm({ next, error: callbackErrorProp, adminPortal = false }: Props) {
  // CX-AUTH-2: on the private portal the destination is the portal root — the
  // dashboard renders there directly, so /admin never appears in the URL.
  const fallback     = adminPortal ? '/' : '/dashboard'
  const rawNext      = next || fallback
  const nextUrl      =
    rawNext.startsWith('/') && !rawNext.startsWith('//') && !rawNext.startsWith('/login')
      ? rawNext
      : fallback
  const callbackError = callbackErrorProp ?? ''

  const supabase = useMemo(() => createClient(), [])

  const [email,    setEmail]    = useState('')
  const [password, setPassword] = useState('')
  const [showPass, setShowPass] = useState(false)
  const [error,    setError]    = useState('')
  const [loading,  setLoading]  = useState(false)
  const [resend,   setResend]   = useState<'idle' | 'no-email' | 'sending' | 'done' | 'failed'>('idle')

  // The button stays busy through the redirect (see handleSubmit). A page the
  // browser restores from its back-forward cache would come back still busy,
  // so release it then.
  useEffect(() => {
    const release = (e: PageTransitionEvent) => { if (e.persisted) setLoading(false) }
    window.addEventListener('pageshow', release)
    return () => window.removeEventListener('pageshow', release)
  }, [])

  // Offered after any failed sign-in and after a refused confirmation link, never
  // because of what the server knows about the address: the answer below is the
  // same whether or not an account is waiting for its confirmation.
  const offerResend = !adminPortal && (error === SIGN_IN_FAILED || callbackError.startsWith('verify_'))

  async function handleResend() {
    if (!email.includes('@')) { setResend('no-email'); return }
    setResend('sending')
    try {
      const r = await resendVerification({ email })
      setResend(r.ok ? 'done' : 'failed')
    } catch { setResend('failed') }
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault()
    setError('')
    setLoading(true)

    try {
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error(AUTH_TIMEOUT)), 10_000)
      )

      const result = await Promise.race([
        supabase.auth.signInWithPassword({ email, password }),
        timeout,
      ])

      const { data, error: authError } = result as Awaited<ReturnType<typeof supabase.auth.signInWithPassword>>

      if (authError) {
        setLoading(false)
        setError(SIGN_IN_FAILED)
        return
      }

      // XP-PERF-01: keep the button busy until the next page replaces this one.
      // Resetting it here left an idle form on screen for the whole dashboard
      // load, which reads as "nothing happened" and invites a second submit.
      window.location.href = nextUrl

    } catch (err) {
      setLoading(false)
      setError(err instanceof Error && err.message === AUTH_TIMEOUT ? SIGN_IN_TIMED_OUT : SIGN_IN_UNREACHABLE)
    }
  }

  return (
    <div className="w-full max-w-md px-2 sm:px-0">
      <div className="bg-white rounded-2xl shadow-md border border-black/[0.06] p-5 sm:p-8">
        <div className="text-center mb-8">
          <h1 className="text-2xl font-extrabold text-dark mb-1">
            {adminPortal ? 'Administration' : 'Connexion'}
          </h1>
          <p className="text-sm text-cx-gray">
            {adminPortal
              ? 'Espace réservé — XP Client Academy'
              : 'Accédez à votre espace XP Client Academy'}
          </p>
        </div>

        {callbackError && AUTH_ERROR_MESSAGES[callbackError] && (
          <div className="mb-4 px-4 py-3 rounded-cx bg-amber-50 border border-amber-200 text-sm text-amber-800">
            {AUTH_ERROR_MESSAGES[callbackError]}
            {callbackError === 'reset_expired' && (
              <> {' '}<Link href="/forgot-password" className="font-semibold underline">Réinitialiser</Link></>
            )}
          </div>
        )}

        {/* S2-07: `break-all` split « adresse » into « adres / se ». These are
            sentences, so they wrap between words; `break-words` only splits a
            single word that could not fit on a line at all. */}
        {error && (
          <div role="alert" className="mb-4 px-4 py-3 rounded-cx bg-red-50 border border-red-200 text-sm text-red-700 break-words">
            {error}
          </div>
        )}

        <form onSubmit={handleSubmit} className="flex flex-col gap-5" noValidate>
          <Input
            label="Email"
            type="email"
            placeholder="votre@email.com"
            value={email}
            onChange={e => setEmail(e.target.value)}
            required
            autoComplete="email"
          />

          <div className="flex flex-col gap-1.5">
            <div className="flex justify-between items-center">
              <label htmlFor="password" className="text-sm font-semibold text-dark">
                Mot de passe
              </label>
              <Link href="/forgot-password" className="text-xs text-primary hover:underline">
                Mot de passe oublié ?
              </Link>
            </div>
            <div className="relative">
              <input
                id="password"
                type={showPass ? 'text' : 'password'}
                placeholder="••••••••"
                value={password}
                onChange={e => setPassword(e.target.value)}
                required
                autoComplete="current-password"
                className="w-full pr-10 px-3.5 py-3 rounded-cx border border-[#dde2f0] text-dark text-sm focus:border-primary focus:ring-3 focus:ring-primary/15 outline-none transition-all"
              />
              <button
                type="button"
                onClick={() => setShowPass(s => !s)}
                className="absolute right-3 top-1/2 -translate-y-1/2 text-cx-gray hover:text-dark"
                aria-label={showPass ? 'Masquer' : 'Afficher'}
              >
                {showPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <button
            type="submit"
            disabled={loading}
            className="mt-1 w-full inline-flex items-center justify-center gap-2 font-semibold rounded-cx px-6 py-3 text-base transition-all duration-300 select-none bg-secondary text-footer border-2 border-secondary hover:bg-secondary-dark hover:border-secondary-dark hover:-translate-y-0.5 hover:shadow-btn active:translate-y-0 disabled:opacity-60 disabled:cursor-not-allowed"
          >
            {loading ? (
              <><Loader2 className="w-4 h-4 animate-spin" /> Connexion en cours…</>
            ) : (
              'Se connecter'
            )}
          </button>
        </form>

        {offerResend && (
          <div className="mt-5 p-4 rounded-cx bg-light text-sm text-cx-gray text-center" aria-live="polite">
            {resend === 'done' ? (
              <p className="text-dark">
                Si un compte attend sa confirmation à cette adresse, un nouvel email vient de partir.
                Pensez à regarder vos spams.
              </p>
            ) : (
              <>
                <p>Vous n&apos;avez pas encore confirmé votre adresse&nbsp;?</p>
                <button
                  type="button"
                  onClick={handleResend}
                  disabled={resend === 'sending'}
                  className="mt-1 py-1 font-semibold text-primary underline disabled:opacity-50"
                >
                  {resend === 'sending' ? 'Envoi…' : "Renvoyer l'email de confirmation"}
                </button>
                {resend === 'no-email' && <p className="mt-1 text-error">Saisissez d&apos;abord votre adresse email ci-dessus.</p>}
                {resend === 'failed' && <p className="mt-1 text-error">L&apos;envoi n&apos;a pas abouti. Réessayez dans quelques minutes.</p>}
              </>
            )}
          </div>
        )}

        {/*
          AUTH-02: this said "Accès sur invitation uniquement", which stopped
          being true when XPA-6A shipped public learner registration. The
          CX-AUTH-1 note it replaces was correct when written — self-service
          signup WAS closed then — but registration has since been rebuilt as a
          server-owned action and has been live on the commercial domain.

          The SEC-2/HOTFIX-3 control is NOT being unwound and is not what this
          text was describing. Supabase `disable_signup` stays TRUE, so
          POST /auth/v1/signup remains closed to the internet; registration goes
          through `registerLearner`, which uses the admin API behind Zod
          validation, a CAPTCHA seam, per-IP and per-email rate limits,
          versioned legal acceptance and auditing, with `platform_role` written
          server-side from a literal.

          So the accurate statement is that creating an account is free and
          open, and that an account grants no course access by itself.
        */}
        <p className="text-center text-sm text-cx-gray mt-6">
          Pas encore de compte ?{' '}
          <Link href="/signup" className="text-primary font-semibold hover:underline">
            Créez gratuitement votre compte
          </Link>{' '}
          pour accéder à votre espace étudiant.
        </p>
      </div>
    </div>
  )
}
