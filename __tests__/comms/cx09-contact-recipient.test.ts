// @vitest-environment node
/**
 * CX-RAPID-09 · ADM-17 — where contact, quote and waitlist mail is delivered.
 *
 * With no variable set, delivery used to fall back to a mailbox on a domain that no
 * longer resolves. The official mailbox is the default now, and an override is used
 * only when it is one valid address.
 */
import { describe, it, expect } from 'vitest'
import {
  OFFICIAL_CONTACT_MAILBOX,
  isDeliverableAddress,
  resolveContactRecipient,
} from '@/lib/email/contact-recipient'

describe('ADM-17 · the delivery mailbox', () => {
  it('is contact@xpclient-academy.com by default', () => {
    expect(OFFICIAL_CONTACT_MAILBOX).toBe('contact@xpclient-academy.com')
    expect(resolveContactRecipient(undefined)).toBe('contact@xpclient-academy.com')
    expect(resolveContactRecipient('')).toBe('contact@xpclient-academy.com')
    expect(resolveContactRecipient('   ')).toBe('contact@xpclient-academy.com')
  })

  it('takes one valid override, trimmed', () => {
    expect(resolveContactRecipient(' ventes@example.test ')).toBe('ventes@example.test')
  })

  for (const bad of ['not-an-address', 'a@b', 'a@example.test, b@example.test', 'XP <a@example.test>',
                     'a b@example.test', '@example.test', 'a@-example.test', `${'a'.repeat(65)}@example.test`]) {
    it(`ignores an override that is not one valid address: ${bad.slice(0, 40)}`, () => {
      expect(isDeliverableAddress(bad)).toBe(false)
      expect(resolveContactRecipient(bad)).toBe('contact@xpclient-academy.com')
    })
  }
})
