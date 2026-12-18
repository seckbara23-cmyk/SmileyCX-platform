import 'server-only'

/**
 * Mailbox that actually RECEIVES contact-form, quote and waitlist mail, and the
 * manager's sale notifications.
 *
 * Kept out of `lib/brand.ts` on purpose. That module is imported by client
 * components (the Footer), so a server-only `process.env.CONTACT_EMAIL` read
 * there would be `undefined` in the browser bundle and the two halves of the
 * app would quietly disagree — a trap `xpa-1-branding` guards against.
 *
 * ── WHY THE DEFAULT IS THE OFFICIAL MAILBOX NOW (CX-RAPID-09, ADM-17) ──────
 *
 * Delivery used to fall back to the last mailbox of the previous brand, on the
 * theory that it was "known to receive" (decision Q-C). It was not: its domain
 * no longer resolves, so with no variable set every contact and quote request
 * was handed to the provider and lost, while the visitor was told it was sent.
 * The client asked for every request to reach the official address, which is
 * hosted on a working mail service. That address is now the default, and no
 * fallback to the old domain remains.
 *
 * Resolution order:
 *   1. CONTACT_EMAIL — an operator override, used only when it is ONE valid
 *      address. A typo or a list must not silently redirect delivery, so
 *      anything else is ignored and the official mailbox is used.
 *   2. the official mailbox.
 *
 * NEXT_PUBLIC_CONTACT_EMAIL is deliberately not read here: it decides what the
 * pages DISPLAY, and a display setting must not be able to move delivery.
 */
export const OFFICIAL_CONTACT_MAILBOX = 'contact@xpclient-academy.com'

/** One plain address: no display name, no list, no whitespace, a dotted domain. */
const SINGLE_ADDRESS = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/

export function isDeliverableAddress(value: string): boolean {
  return value.length <= 254 && SINGLE_ADDRESS.test(value)
}

/** Read at call time, so a test (or a future runtime switch) sees the current value. */
export function resolveContactRecipient(raw: string | undefined = process.env.CONTACT_EMAIL): string {
  const candidate = raw?.trim() ?? ''
  return candidate && isDeliverableAddress(candidate) ? candidate : OFFICIAL_CONTACT_MAILBOX
}

export const CONTACT_RECIPIENT_EMAIL: string = resolveContactRecipient()
