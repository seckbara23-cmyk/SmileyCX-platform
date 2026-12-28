// @vitest-environment node
/**
 * The card notice: when payment methods are confirmed and the card is not one of them, the
 * learner reads it before leaving for the hosted page, which may still show other tabs.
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
  it('Wave only: says the card is unavailable and to use Wave alone, whatever the tabs', async () => {
    const text = await page('wave')
    expect(text).toContain('Moyen de paiement disponible pour le moment : Wave.')
    expect(text).toMatch(NOTICE)
    expect(text).toContain('n’utilisez que Wave, même si d’autres onglets y apparaissent, comme « Carte » ou « MaxIt »')
  })

  it('several methods without the card: names them all', async () => {
    const text = await page('orange_money,wave')
    expect(text).toContain('Moyens de paiement disponibles pour le moment : Wave, Orange Money.')
    expect(text).toContain('n’utilisez que ces moyens')
    expect(text).toMatch(NOTICE)
  })

  it('is shown again to a learner who resumes a payment', async () => {
    expect(await page('wave', { resumable: true })).toMatch(NOTICE)
    expect(await page('wave', { resumable: false })).toMatch(NOTICE)
  })

  it('disappears by itself once the card is confirmed', async () => {
    const text = await page('wave,card')
    expect(text).not.toMatch(NOTICE)
    expect(text).toContain('pour régler par Wave ou carte bancaire')
  })

  it('claims nothing when no method is confirmed, or the setting is not valid', async () => {
    for (const setting of [undefined, '', 'wave,paypal']) expect(await page(setting)).not.toMatch(NOTICE)
  })
})
