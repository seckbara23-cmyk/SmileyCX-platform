'use client'
import { useState } from 'react'
import { Loader2, Lock, RotateCcw } from 'lucide-react'
import { startCheckout, startPackCheckout } from '@/app/actions/bictorys-checkout'
import type { CheckoutConsent } from '@/lib/legal/checkout-consent'

/**
 * The payment button — CX-BICTORYS-02.
 *
 * It sends only the course id or pack code and the ticked boxes. Everything
 * else is derived on the server. It renders no input and collects no payment
 * data: the learner pays on the Bictorys hosted page. It only ever navigates to
 * an HTTPS page on bictorys.com or to a path on this site.
 *
 * `methods` are the labels of the payment methods CONFIRMED for the merchant
 * account (BICTORYS_PAYMENT_METHODS, read on the server). With none confirmed it
 * names no method rather than a wrong one. When methods are confirmed and the card is
 * not one of them, the page says so: the hosted page may still show a card tab.
 */

/** What the checkout page knows of an attempt in flight. Never a URL or a token. */
export interface ResumeNotice {
  /** A Bictorys hosted page is stored for it, so the same page can be offered again. */
  resumable: boolean
}

function isSafeDestination(url: string): boolean {
  if (url.startsWith('/') && !url.startsWith('//')) return true
  try {
    const u = new URL(url)
    const host = u.hostname.toLowerCase()
    return u.protocol === 'https:' && (host === 'bictorys.com' || host.endsWith('.bictorys.com'))
  } catch {
    return false
  }
}

/** Labels of BICTORYS_METHOD_LABELS, which is server-only. A test keeps them equal. */
const CARD_LABEL = 'carte bancaire'
const ORANGE_MONEY_LABEL = 'Orange Money'

const FALLBACK = 'Le paiement n’a pas pu être lancé. Veuillez réessayer.'

function methodSentence(methods: readonly string[]): string {
  if (methods.length === 0) return ''
  if (methods.length === 1) return ` pour régler par ${methods[0]}`
  return ` pour régler par ${methods.slice(0, -1).join(', ')} ou ${methods[methods.length - 1]}`
}

export default function CheckoutButton({
  courseId,
  packCode,
  acknowledgedCourseIds,
  consent = null,
  blocked = false,
  resume = null,
  methods = [],
}: {
  courseId?: string
  packCode?: string
  acknowledgedCourseIds?: string[]
  consent?: CheckoutConsent | null
  blocked?: boolean
  resume?: ResumeNotice | null
  methods?: readonly string[]
}) {
  const [loading, setLoading] = useState(false)
  const [resuming, setResuming] = useState(false)
  const [error, setError] = useState('')
  const [reference, setReference] = useState<string | null>(null)

  async function pay() {
    if (blocked) return
    setLoading(true)
    setResuming(false)
    setError('')
    setReference(null)
    try {
      const result = packCode
        ? await startPackCheckout({ packCode, acknowledgedCourseIds: acknowledgedCourseIds ?? [], consent })
        : await startCheckout({ courseId: courseId ?? '', consent })
      const destination = result.redirectUrl ?? result.accessUrl
      if (destination && isSafeDestination(destination)) {
        if (result.resumed === true) setResuming(true)
        window.location.assign(destination)
        return
      }
      setError(result.error ?? FALLBACK)
      setReference(result.reference ?? null)
    } catch {
      setError(FALLBACK)
    }
    setLoading(false)
  }

  const label = resume?.resumable
    ? 'Reprendre le paiement'
    : resume
      ? 'Vérifier l’état de mon paiement'
      : 'Payer en ligne'
  const busyLabel = resuming ? 'Reprise de votre paiement en cours…' : 'Redirection vers la page de paiement…'

  return (
    <div className="flex flex-col gap-4">
      {resume?.resumable ? (
        <p className="text-sm text-cx-gray">
          Vous allez retrouver <strong className="text-dark">votre session de paiement en cours</strong> pour
          cette formation, là où vous l&apos;aviez laissée. Aucune nouvelle commande n&apos;est créée.
        </p>
      ) : resume ? (
        <p className="text-sm text-cx-gray">
          Un paiement est déjà en cours de vérification pour cette formation. Nous vérifions son état
          avant toute nouvelle commande.
        </p>
      ) : (
        <p className="text-sm text-cx-gray">
          Vous allez être redirigé vers la page de paiement sécurisée de{' '}
          <strong className="text-dark">Bictorys</strong>, notre prestataire de paiement{methodSentence(methods)}.
        </p>
      )}
      {methods.length > 0 && !methods.includes(CARD_LABEL) && (
        <div role="note" className="rounded-cx border border-warning/40 bg-warning/10 p-4 text-sm text-dark">
          <p className="font-semibold">
            {methods.length === 1 ? 'Moyen de paiement disponible' : 'Moyens de paiement disponibles'} pour
            le moment&nbsp;:{' '}
            {methods.map(m => (m === ORANGE_MONEY_LABEL ? 'Orange Money (Max It)' : m)).join(' et ')}.
          </p>
          <p className="mt-1">
            {methods.includes(ORANGE_MONEY_LABEL) && (
              <>Pour Orange Money, choisissez «&nbsp;MaxIt&nbsp;» sur la page de Bictorys. </>
            )}
            Le paiement par carte bancaire est temporairement indisponible, même si la page de Bictorys
            affiche un onglet «&nbsp;Carte&nbsp;».
          </p>
        </div>
      )}
      <p className="text-xs text-cx-gray flex items-start gap-1.5">
        <Lock className="w-3.5 h-3.5 mt-0.5 text-success shrink-0" aria-hidden="true" />
        XP Client Academy ne demande ni ne conserve jamais vos coordonnées bancaires ou
        de paiement mobile : elles sont saisies uniquement sur la page de paiement Bictorys.
      </p>

      {error && (
        <p role="alert" className="text-sm text-error font-medium">
          {error}
          {reference && (
            <span className="block mt-1 text-xs font-normal text-cx-gray">
              Référence : <span className="font-mono">{reference}</span>
            </span>
          )}
        </p>
      )}

      <button
        type="button"
        onClick={pay}
        disabled={loading || blocked}
        className={`w-full flex items-center justify-center gap-2 py-4 rounded-cx font-bold text-base transition-all ${
          loading || blocked
            ? 'bg-cx-gray/40 text-dark cursor-not-allowed'
            : 'bg-secondary text-footer hover:bg-secondary-dark hover:-translate-y-0.5 shadow-btn'
        }`}
      >
        {loading ? (
          <>
            <Loader2 className="w-5 h-5 animate-spin" aria-hidden="true" />
            {busyLabel}
          </>
        ) : (
          <>
            {resume?.resumable && <RotateCcw className="w-5 h-5" aria-hidden="true" />}
            {label}
          </>
        )}
      </button>
    </div>
  )
}
