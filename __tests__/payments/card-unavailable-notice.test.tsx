// @vitest-environment node
/**
 * The card notice: when payment methods are confirmed and the card is not one of them, the
 * learner reads it before leaving for the hosted page, which may still show a card tab.
 * Orange Money appears there as « MaxIt », so the notice names it both ways.
 */
import { describe, it, expect, vi } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import type { ResumeNotice } from '@/components/payment/CheckoutButton'

vi.mock('server-only', () => ({}))
vi.mock('@/app/actions/bictorys-checkout', () => ({ startCheckout: vi.fn(), startPackCheckout: vi.fn() }))

const NOTICE = /Le paiement par carte bancaire est temporairement indisponible/

/** Rendered as the payment pages do it: from BICTORYS_PAYMENT_METHODS, through the labels. */
async function page(setting: string | undefined, resume: ResumeNotice | null = null) {
  const { BICTORYS_METHOD_LABELS, confirmedPaymentMethods } = await import('@/lib/payments/bictorys/config')
  const { default: CheckoutButton } = await import('@/components/payment/CheckoutButton')
  const methods = confirmedPaymentMethods({ BICTORYS_PAYMENT_METHODS: setting }).map(m => BICTORYS_METHOD_LABELS[m])
  return renderToStaticMarkup(createElement(CheckoutButton, { courseId: 'c', methods, resume }))
    .replace(/<[^>]+>/g, '').replace(/[\s\u00a0]+/g, ' ')
}

describe('the card notice before checkout', () => {
  it('Wave and Orange Money: names both, says where Orange Money is, and that the card is unavailable', async () => {
    const text = await page('wave,orange_money')
    expect(text).toContain('pour régler par Wave ou Orange Money')
    expect(text).toContain('Moyens de paiement disponibles pour le moment : Wave et Orange Money (Max It).')
    expect(text).toContain('Pour Orange Money, choisissez « MaxIt » sur la page de Bictorys.')
    expect(text).toMatch(NOTICE)
    expect(text).toContain('même si la page de Bictorys affiche un onglet « Carte »')
  })

  it('Wave only: names Wave, and says nothing of Orange Money', async () => {
    const text = await page('wave')
    expect(text).toContain('Moyen de paiement disponible pour le moment : Wave.')
    expect(text).toMatch(NOTICE)
    expect(text).not.toMatch(/Orange Money|MaxIt/)
  })

  it('is shown again to a learner who resumes a payment', async () => {
    expect(await page('wave,orange_money', { resumable: true })).toMatch(NOTICE)
    expect(await page('wave,orange_money', { resumable: false })).toMatch(NOTICE)
  })

  it('disappears by itself once the card is confirmed', async () => {
    const text = await page('wave,orange_money,card')
    expect(text).not.toMatch(NOTICE)
    expect(text).toContain('pour régler par Wave, Orange Money ou carte bancaire')
  })

  it('claims nothing when no method is confirmed, or the setting is not valid', async () => {
    for (const setting of [undefined, '', 'wave,paypal']) expect(await page(setting)).not.toMatch(NOTICE)
  })
})
