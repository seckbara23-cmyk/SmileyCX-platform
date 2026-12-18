/**
 * The payment methods the site names to a customer before they pay — PAI-01.
 *
 * Card payment is not available through PayTech, yet the checkout and the
 * course page used to announce it. The learner chooses the method on PayTech's
 * own hosted page, which shows only what is enabled; nothing on this site may
 * promise more than that page delivers. Every customer-facing surface reads
 * this one list, so adding a method later is one line, and a test refuses any
 * card wording near a payment description.
 *
 * The published legal texts are not built from this list: they are versioned
 * documents and are changed only as a new version (`lib/legal/versions.ts`).
 *
 * Dependency-free so client and server components can both import it.
 */
// CX-BICTORYS-02: Free Money is not offered by Bictorys in Senegal (neither priced nor
// listed), so it is no longer promised. « carte bancaire » is added only once Bictorys
// confirms card payment for the merchant account.
export const CUSTOMER_PAYMENT_METHODS = ['Orange Money', 'Wave'] as const

/** « Orange Money, Wave ou Free Money » — the list as one French phrase. */
export function customerPaymentMethodsPhrase(
  methods: readonly string[] = CUSTOMER_PAYMENT_METHODS,
): string {
  if (methods.length <= 1) return methods[0] ?? ''
  return `${methods.slice(0, -1).join(', ')} ou ${methods[methods.length - 1]}`
}
