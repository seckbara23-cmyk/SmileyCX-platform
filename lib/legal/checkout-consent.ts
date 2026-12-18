/**
 * The three boxes ticked before every purchase — XP-LAUNCH-FINAL-11 (CGV art. 4).
 *
 *   1. acceptance of the CGU and the CGV, at the versions on screen;
 *   2. the express request for immediate access (CGV 7.1), which does NOT
 *      deprive the buyer of the rights Senegalese law gives them;
 *   3. the certification of being 18 or older, or of buying as the parent or
 *      legal representative of the learner (CGV 9).
 *
 * None is pre-ticked. The browser sends what was ticked and the version it was
 * shown; the server accepts only all three, for the current version, and then
 * records them on the order with the SERVER's clock (a browser's time proves
 * nothing). A stale page — a version the server no longer offers — is refused
 * and asked to reload, never silently upgraded.
 *
 * Dependency-free so the checkout components and the server action share it.
 */
import { SALES_TERMS_VERSION, TERMS_VERSION } from './versions'

/**
 * The version pair the checkout shows, CGU then CGV. A page shown at another
 * pair is refused as stale, so bumping either text re-asks the boxes.
 */
export const CHECKOUT_TERMS_VERSION = `${TERMS_VERSION}+${SALES_TERMS_VERSION}`

/**
 * Box 2 — the express request for immediate access (CGV 7.1). ACH-07.
 *
 * ⚠️ AWAITING THE LAWYER'S TEXT. The client found this wording different from
 * her reference text and from CGV art. 7.1 (the mention of the exceptions to
 * the right of withdrawal is missing). The definitive wording comes from the
 * lawyer and is NOT to be invented here. When it arrives:
 *   1. replace this constant (keep `{scope}` where the course or the pack is named);
 *   2. align CGV art. 7.1 in ./documents if the lawyer changes it too;
 *   3. bump SALES_TERMS_VERSION and the CGV `version` (./versions, VERSION
 *      HISTORY), so every order records which wording was accepted
 *      (`payments.metadata.legal.cgv`) and open checkout pages are refused as stale;
 *   4. update the pin in __tests__/legal/cx-rapid-09-ach-07-immediate-access-wording.test.tsx
 *      and the box-2 regex in __tests__/legal/xp-launch-final-11-legal-checkout.test.tsx.
 */
export const IMMEDIATE_ACCESS_CONSENT_WORDING =
  'Je demande expressément l’activation immédiate de mon accès {scope} dès la validation du paiement, '
  + 'avant l’expiration éventuelle du délai légal de rétractation. Cette demande ne me prive pas des droits '
  + 'que me reconnaît la législation sénégalaise (CGV, article 7.1).'

/** What `{scope}` reads: one course, or the courses of a pack. */
export const IMMEDIATE_ACCESS_SCOPE = {
  course: 'à la formation',
  pack:   'aux formations du pack',
} as const

/** Box 2 as shown at checkout. */
export function immediateAccessConsentText(scope: keyof typeof IMMEDIATE_ACCESS_SCOPE): string {
  return IMMEDIATE_ACCESS_CONSENT_WORDING.replace('{scope}', IMMEDIATE_ACCESS_SCOPE[scope])
}

/** What the browser sends: the three boxes and the version they were shown at. */
export interface CheckoutConsent {
  readonly version: string
  readonly terms: boolean
  readonly immediateAccess: boolean
  readonly adultOrGuardian: boolean
}

/** What is recorded on the order (`payments.metadata.legal`). */
export interface CheckoutConsentRecord {
  readonly cgu: string
  readonly cgv: string
  /** Server time at which the attempt carrying this acceptance was created. */
  readonly acceptedAt: string
  readonly immediateAccessRequested: true
  readonly adultOrGuardianCertified: true
}

export type ConsentCheck = 'accepted' | 'incomplete' | 'stale'

/** Strict: an object, the current version, and all three boxes exactly `true`. */
export function checkCheckoutConsent(raw: unknown): ConsentCheck {
  if (!raw || typeof raw !== 'object') return 'incomplete'
  const c = raw as Partial<Record<keyof CheckoutConsent, unknown>>
  if (c.terms !== true || c.immediateAccess !== true || c.adultOrGuardian !== true) return 'incomplete'
  if (c.version !== CHECKOUT_TERMS_VERSION) return 'stale'
  return 'accepted'
}

/** The record written on the order once the consent has been checked. */
export function checkoutConsentRecord(acceptedAt: Date): CheckoutConsentRecord {
  return {
    cgu: TERMS_VERSION,
    cgv: SALES_TERMS_VERSION,
    acceptedAt: acceptedAt.toISOString(),
    immediateAccessRequested: true,
    adultOrGuardianCertified: true,
  }
}

/** The consent of three ticked boxes at the current version: what the checkout sends. */
export function tickedCheckoutConsent(): CheckoutConsent {
  return { version: CHECKOUT_TERMS_VERSION, terms: true, immediateAccess: true, adultOrGuardian: true }
}
