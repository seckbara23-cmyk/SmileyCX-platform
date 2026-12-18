/**
 * CX-RAPID-09 ACH-07 — checkout box 2 (the express request for immediate
 * access) lives in ONE named constant, ready for the lawyer's text.
 *
 * The client found box 2 different from her reference wording and from CGV
 * art. 7.1. The definitive text comes from the lawyer; nothing here invents
 * or changes legal wording. This pins the wording AS PUBLISHED TODAY so that
 * replacing it is a deliberate, reviewed change: the day the approved text
 * arrives, `IMMEDIATE_ACCESS_CONSENT_WORDING` is replaced, this pin is updated,
 * and the CGV version is bumped with CGV art. 7.1 (lib/legal/versions.ts).
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen, cleanup } from '@testing-library/react'
import {
  IMMEDIATE_ACCESS_CONSENT_WORDING, IMMEDIATE_ACCESS_SCOPE, immediateAccessConsentText,
} from '@/lib/legal/checkout-consent'

afterEach(() => cleanup())

describe('ACH-07 · one constant for box 2', () => {
  it('holds the wording published today, word for word, with one placeholder for what is bought', () => {
    expect(IMMEDIATE_ACCESS_CONSENT_WORDING).toBe(
      'Je demande expressément l’activation immédiate de mon accès {scope} dès la validation du paiement, '
      + 'avant l’expiration éventuelle du délai légal de rétractation. Cette demande ne me prive pas des droits '
      + 'que me reconnaît la législation sénégalaise (CGV, article 7.1).',
    )
    expect(IMMEDIATE_ACCESS_SCOPE).toEqual({ course: 'à la formation', pack: 'aux formations du pack' })
    expect(immediateAccessConsentText('pack')).toContain('mon accès aux formations du pack dès la validation')
    expect(immediateAccessConsentText('course')).not.toContain('{scope}')
  })

  it('the checkout box renders exactly that text, for a course and for a pack', async () => {
    const { default: CheckoutConsents } = await import('@/components/payment/CheckoutConsents')
    for (const scope of ['course', 'pack'] as const) {
      render(<CheckoutConsents scope={scope} onChange={vi.fn()} />)
      expect(screen.getByRole('checkbox', { name: immediateAccessConsentText(scope) })).toBeTruthy()
      cleanup()
    }
  })

  it('the component holds no copy of its own', () => {
    const src = readFileSync(join(process.cwd(), 'components/payment/CheckoutConsents.tsx'), 'utf8')
    expect(src).toContain('immediateAccessConsentText(scope)')
    expect(src).not.toContain('Je demande expressément')
  })
})
