'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { sendContactMessage } from './actions'
import { CheckCircle, Loader2 } from 'lucide-react'
import {
  HONEYPOT_FIELD,
  PROSPECT_LIMITS,
  SERVICE_OPTIONS,
  ELAPSED_FIELD,
  type ProspectKind,
} from '@/lib/prospects/request'

const INPUT =
  'w-full px-4 py-2.5 rounded-xl border border-black/[0.1] text-sm focus:border-primary focus:ring-2 focus:ring-primary/20 outline-none transition-all'
const INPUT_ERROR = 'border-red-400'

interface Props {
  defaultService?: string
  /** The form a visitor lands on: `quote` from « Demander un devis ». */
  initialKind?: ProspectKind
  /** The catalogue offer the visitor came from, already cleaned by the page. */
  offer?: string | null
}

function Required() {
  return <span className="text-red-500" aria-hidden="true">*</span>
}

export default function ContactForm({ defaultService, initialKind = 'contact', offer = null }: Props) {
  const [pending, startTransition] = useTransition()
  const [kind, setKind] = useState<ProspectKind>(initialKind)
  const [sent, setSent] = useState<ProspectKind | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({})
  // A second click can land before React re-renders the disabled button.
  const inFlight = useRef(false)
  // When the form appeared. The server refuses one sent faster than a person could fill it.
  const shownAt = useRef<number | null>(null)
  useEffect(() => { shownAt.current = performance.now() }, [])

  function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (inFlight.current) return
    inFlight.current = true
    setError(null)
    setFieldErrors({})
    const data = new FormData(e.currentTarget)
    const now = performance.now()
    data.set(ELAPSED_FIELD, String(Math.round(now - (shownAt.current ?? now))))
    startTransition(async () => {
      try {
        const result = await sendContactMessage(data)
        if (result.ok) {
          setSent(kind)
        } else {
          setError(result.error)
          setFieldErrors(result.fieldErrors ?? {})
        }
      } catch {
        // The action itself could not be reached: nothing was sent.
        setError('Votre demande n’a pas pu être envoyée. Vérifiez votre connexion et réessayez.')
      } finally {
        inFlight.current = false
      }
    })
  }

  if (sent) {
    return (
      <div className="flex flex-col items-center justify-center gap-4 py-16 text-center" role="status">
        <div className="w-16 h-16 rounded-full bg-success/10 flex items-center justify-center">
          <CheckCircle className="w-8 h-8 text-success" aria-hidden="true" />
        </div>
        <h2 className="text-xl font-bold text-dark">
          {sent === 'quote' ? 'Demande de devis envoyée !' : 'Message envoyé !'}
        </h2>
        <p className="text-cx-gray max-w-sm">
          {sent === 'quote'
            ? 'Merci. Nous préparons votre devis et revenons vers vous rapidement, par e-mail ou par téléphone.'
            : 'Merci pour votre message. Nous vous répondrons dans les plus brefs délais.'}
        </p>
      </div>
    )
  }

  const isQuote = kind === 'quote'
  const err = (name: string) => fieldErrors[name]
  const describedBy = (name: string) => (err(name) ? `${name}-error` : undefined)
  const fieldClass = (name: string) => `${INPUT} ${err(name) ? INPUT_ERROR : ''}`
  const fieldError = (name: string) =>
    err(name) ? <p id={`${name}-error`} className="text-xs text-red-600">{err(name)}</p> : null

  return (
    <form onSubmit={handleSubmit} className="flex flex-col gap-5">
      <input type="hidden" name="kind" value={kind} />
      {offer && <input type="hidden" name="offer" value={offer} />}

      {/* A field people never see. Anything that fills it in is not a person. */}
      <div aria-hidden="true" className="absolute -left-[10000px] top-auto w-px h-px overflow-hidden">
        <label htmlFor={HONEYPOT_FIELD}>Ne pas remplir ce champ</label>
        <input id={HONEYPOT_FIELD} name={HONEYPOT_FIELD} type="text" tabIndex={-1} autoComplete="off" defaultValue="" />
      </div>

      <fieldset className="flex flex-col gap-2">
        <legend className="text-sm font-semibold text-dark mb-1">Votre demande</legend>
        <div className="flex flex-col sm:flex-row gap-2 sm:gap-6">
          <label className="inline-flex items-center gap-2 text-sm text-dark">
            <input type="radio" name="request-type" value="contact" checked={!isQuote} onChange={() => setKind('contact')} />
            Une question
          </label>
          <label className="inline-flex items-center gap-2 text-sm text-dark">
            <input type="radio" name="request-type" value="quote" checked={isQuote} onChange={() => setKind('quote')} />
            Un devis pour mon entreprise
          </label>
        </div>
      </fieldset>

      {isQuote && (
        <div className="grid sm:grid-cols-2 gap-5">
          <div className="flex flex-col gap-1.5">
            <label htmlFor="company" className="text-sm font-semibold text-dark">Entreprise <Required /></label>
            <input id="company" name="company" type="text" required maxLength={PROSPECT_LIMITS.company}
              autoComplete="organization" placeholder="Nom de votre entreprise"
              aria-invalid={err('company') ? true : undefined} aria-describedby={describedBy('company')}
              className={fieldClass('company')} />
            {fieldError('company')}
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="headcount" className="text-sm font-semibold text-dark">
              Nombre de collaborateurs ou de licences <Required />
            </label>
            <input id="headcount" name="headcount" type="text" inputMode="numeric" pattern="[0-9]*" required maxLength={6}
              placeholder="Ex. : 25"
              aria-invalid={err('headcount') ? true : undefined} aria-describedby={describedBy('headcount')}
              className={fieldClass('headcount')} />
            {fieldError('headcount')}
          </div>
        </div>
      )}

      <div className="grid sm:grid-cols-2 gap-5">
        <div className="flex flex-col gap-1.5">
          <label htmlFor="name" className="text-sm font-semibold text-dark">
            {isQuote ? 'Nom du contact' : 'Nom complet'} <Required />
          </label>
          <input id="name" name="name" type="text" required maxLength={PROSPECT_LIMITS.name} autoComplete="name"
            placeholder="Aminata Diallo"
            aria-invalid={err('name') ? true : undefined} aria-describedby={describedBy('name')}
            className={fieldClass('name')} />
          {fieldError('name')}
        </div>
        <div className="flex flex-col gap-1.5">
          <label htmlFor="email" className="text-sm font-semibold text-dark">Adresse e-mail <Required /></label>
          <input id="email" name="email" type="email" required maxLength={PROSPECT_LIMITS.email} autoComplete="email"
            placeholder="aminata@exemple.com"
            aria-invalid={err('email') ? true : undefined} aria-describedby={describedBy('email')}
            className={fieldClass('email')} />
          {fieldError('email')}
        </div>
      </div>

      {isQuote ? (
        <>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="phone" className="text-sm font-semibold text-dark">Téléphone <Required /></label>
            <input id="phone" name="phone" type="tel" required maxLength={PROSPECT_LIMITS.phone} autoComplete="tel"
              placeholder="+221 77 000 00 00"
              aria-invalid={err('phone') ? true : undefined} aria-describedby={describedBy('phone')}
              className={fieldClass('phone')} />
            {fieldError('phone')}
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="courses" className="text-sm font-semibold text-dark">Formations souhaitées <Required /></label>
            <textarea id="courses" name="courses" required rows={3} maxLength={PROSPECT_LIMITS.courses}
              placeholder="Ex. : Pack Conseiller, C1-F1… ou « à définir avec vous »"
              aria-invalid={err('courses') ? true : undefined} aria-describedby={describedBy('courses')}
              className={`${fieldClass('courses')} resize-none`} />
            {fieldError('courses')}
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="message" className="text-sm font-semibold text-dark">Précisions (facultatif)</label>
            <textarea id="message" name="message" rows={4} maxLength={PROSPECT_LIMITS.message}
              placeholder="Calendrier, objectifs, questions…"
              aria-invalid={err('message') ? true : undefined} aria-describedby={describedBy('message')}
              className={`${fieldClass('message')} resize-none`} />
            {fieldError('message')}
          </div>
        </>
      ) : (
        <>
          <div className="grid sm:grid-cols-2 gap-5">
            <div className="flex flex-col gap-1.5">
              <label htmlFor="service" className="text-sm font-semibold text-dark">Service</label>
              <select id="service" name="service" defaultValue={defaultService ?? ''}
                aria-invalid={err('service') ? true : undefined} aria-describedby={describedBy('service')}
                className={`${fieldClass('service')} bg-white`}>
                {SERVICE_OPTIONS.map(s => (
                  <option key={s.value} value={s.value}>{s.label}</option>
                ))}
              </select>
              {fieldError('service')}
            </div>
            <div className="flex flex-col gap-1.5">
              <label htmlFor="subject" className="text-sm font-semibold text-dark">Sujet <Required /></label>
              <input id="subject" name="subject" type="text" required maxLength={PROSPECT_LIMITS.subject}
                placeholder="Formation équipe service client"
                aria-invalid={err('subject') ? true : undefined} aria-describedby={describedBy('subject')}
                className={fieldClass('subject')} />
              {fieldError('subject')}
            </div>
          </div>
          <div className="flex flex-col gap-1.5">
            <label htmlFor="message" className="text-sm font-semibold text-dark">Message <Required /></label>
            <textarea id="message" name="message" required rows={5} maxLength={PROSPECT_LIMITS.message}
              placeholder="Décrivez votre besoin ou posez votre question…"
              aria-invalid={err('message') ? true : undefined} aria-describedby={describedBy('message')}
              className={`${fieldClass('message')} resize-none`} />
            {fieldError('message')}
          </div>
        </>
      )}

      {error && (
        <p role="alert" className="text-sm text-red-600 bg-red-50 border border-red-200 rounded-xl px-4 py-3">{error}</p>
      )}

      <button
        type="submit"
        disabled={pending}
        aria-disabled={pending}
        className="inline-flex items-center justify-center gap-2 px-7 py-3.5 bg-secondary text-footer font-bold rounded-cx hover:bg-secondary-dark disabled:opacity-60 transition-all w-full sm:w-auto"
      >
        {pending && <Loader2 className="w-4 h-4 animate-spin" aria-hidden="true" />}
        {isQuote ? 'Envoyer la demande de devis' : 'Envoyer le message'}
      </button>
    </form>
  )
}
