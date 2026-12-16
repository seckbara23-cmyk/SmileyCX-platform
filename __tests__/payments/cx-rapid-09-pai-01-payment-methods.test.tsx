/**
 * CX-RAPID-09 PAI-01 — no customer-facing text offers card payment.
 *
 * Card payment is not available through PayTech, yet the checkout said « Orange
 * Money, Wave, Free Money ou carte bancaire » and the privacy policy art. 4 said
 * « Wave, Orange Money, carte ». The CGU art. 10, CGV art. 4 and CGV art. 10.1
 * named it too. The texts are versioned, so taking card out is a new version of
 * the three texts concerned (1.1), with nothing else changed in them.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen, cleanup } from '@testing-library/react'
import { CGU, CGV, PRIVACY, LEGAL_NOTICE, legalTextPlain, type LegalText } from '@/lib/legal/documents'
import { PRIVACY_VERSION, SALES_TERMS_VERSION, TERMS_VERSION } from '@/lib/legal/versions'
import { CUSTOMER_PAYMENT_METHODS, customerPaymentMethodsPhrase } from '@/lib/commerce/payment-methods'

vi.mock('@/app/actions/paytech-checkout', () => ({
  startPaytechCheckout: vi.fn(),
  startPaytechPackCheckout: vi.fn(),
}))

afterEach(() => cleanup())

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

/** Card named as a way to pay: « carte » next to a payment method or a payment verb. */
const CARD_AS_METHOD =
  /(wave|orange money|free money|mobile money|payer|payez|régler|paiement)[^.\n]{0,60}\bcartes?\b|\bcartes?\b( bancaire)?[^.\n]{0,40}(wave|orange money|free money|mobile money)|💳/i

const row = (doc: LegalText, sectionId: string, provider: string) => {
  const s = doc.sections.find(x => x.id === sectionId)!
  for (const b of s.blocks) {
    if ('table' in b) {
      const r = b.table.rows.find(x => x.includes(provider))
      if (r) return r
    }
  }
  throw new Error(`no ${provider} row in ${sectionId}`)
}

describe('PAI-01 · the published texts name no card payment', () => {
  it.each([['CGU', CGU], ['CGV', CGV], ['privacy', PRIVACY], ['legal notice', LEGAL_NOTICE]] as const)(
    '%s: card is never offered as a way to pay', (_n, doc) => {
      expect(legalTextPlain(doc)).not.toMatch(CARD_AS_METHOD)
    })

  // CX-BICTORYS-02: Bictorys replaces PayTech as the payment processor (texts 1.2).
  it('privacy policy art. 4: Bictorys handles Wave and Orange Money', () => {
    expect(row(PRIVACY, 'destinataires', 'Bictorys')).toEqual(['Bictorys', 'Paiement en ligne (Wave, Orange Money)'])
    expect(legalTextPlain(PRIVACY)).not.toMatch(/PayTech/)
  })

  it('CGU art. 10: the Bictorys row lists Wave and Orange Money only', () => {
    expect(row(CGU, 'article-10', 'Bictorys')).toEqual(['Paiement en ligne', 'Bictorys', 'Traiter les paiements Wave et Orange Money'])
    expect(legalTextPlain(CGU)).not.toMatch(/PayTech/)
  })

  it('CGV art. 4 and 10.1: the methods shown at payment, and the B2B payment link, without card', () => {
    const cgv = legalTextPlain(CGV)
    expect(cgv).toContain('via notre prestataire de paiement Bictorys, avec les moyens affichés au moment du paiement (Wave ou Orange Money).')
    expect(cgv).not.toMatch(/PayTech/)
    expect(cgv).toContain('par lien de paiement sécurisé (mobile money) via notre prestataire.')
  })

  it('what stays true stays: XP never keeps card or payment-account data', () => {
    expect(legalTextPlain(PRIVACY)).toContain('Nous ne conservons pas vos données de carte bancaire ni de compte de paiement.')
    expect(legalTextPlain(CGV)).toContain('XP ne conserve pas vos données de carte ou de compte de paiement')
  })

  it('a changed text is a new version: CGU, CGV and privacy policy at 1.2, as recorded', () => {
    for (const [doc, constant] of [[CGU, TERMS_VERSION], [CGV, SALES_TERMS_VERSION], [PRIVACY, PRIVACY_VERSION]] as const) {
      expect(doc.version).toBe('1.2')
      expect(constant).toBe(doc.version)
    }
    expect(read('lib/legal/versions.ts')).toMatch(/VERSION HISTORY[\s\S]*1\.2 \(CGU, CGV, privacy policy\)[\s\S]*Bictorys[\s\S]*1\.1 \(CGU, CGV, privacy policy\)[\s\S]*PAI-01/)
  })

  it('the legal pages describe themselves at the version they render', () => {
    for (const [page, doc] of [['terms', 'CGU'], ['cgv', 'CGV'], ['privacy', 'PRIVACY']]) {
      const src = read(`app/(public)/${page}/page.tsx`)
      expect(src).toContain(`version \${${doc}.version}`)
      expect(src).not.toMatch(/version 1\.0/)
    }
  })
})

describe('PAI-01 · the checkout and the course page', () => {
  it('one list of customer methods, without card, phrased in French', () => {
    // CX-BICTORYS-02: Free Money is not offered by Bictorys in Senegal, so it is not promised.
    expect(CUSTOMER_PAYMENT_METHODS).toEqual(['Orange Money', 'Wave'])
    expect(CUSTOMER_PAYMENT_METHODS.join(' ')).not.toMatch(/Free/i)
    expect(CUSTOMER_PAYMENT_METHODS.join(' ')).not.toMatch(/carte|card/i)
    expect(customerPaymentMethodsPhrase()).toBe('Orange Money ou Wave')
    expect(customerPaymentMethodsPhrase(['Wave'])).toBe('Wave')
    expect(customerPaymentMethodsPhrase(['Wave', 'Orange Money'])).toBe('Wave ou Orange Money')
  })

  it('the PayTech button announces the real methods and no card', async () => {
    const { default: PaytechCheckoutButton } = await import('@/components/payment/PaytechCheckoutButton')
    const { container } = render(<PaytechCheckoutButton courseId="00000000-0000-4000-8000-0000000000c1" />)
    expect(screen.getByText(/pour régler par Orange Money ou Wave\./)).toBeTruthy()
    expect(container.textContent).not.toMatch(/Free Money/)
    expect(container.textContent).not.toMatch(CARD_AS_METHOD)
  })

  it('the course page draws its payment chips from the same list, never a card chip', () => {
    const src = read('app/(public)/courses/[slug]/page.tsx')
    expect(src).toContain('CUSTOMER_PAYMENT_METHODS.map(')
    expect(src).not.toMatch(/💳|'[^']*Carte'/)
  })

  it('no customer-facing payment surface announces card payment', () => {
    for (const f of [
      'components/payment/PaytechCheckoutButton.tsx', 'components/payment/CourseCheckoutPanel.tsx',
      'components/payment/PackCheckoutPanel.tsx', 'components/payment/CheckoutConsents.tsx',
      'app/(platform)/checkout/page.tsx', 'app/(public)/courses/[slug]/page.tsx',
      'components/catalogue/CommercialOffers.tsx', 'app/payment/success/page.tsx', 'app/payment/cancel/page.tsx',
      'data/seed.ts',
    ]) {
      expect(read(f), f).not.toMatch(CARD_AS_METHOD)
    }
  })
})
