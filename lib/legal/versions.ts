/**
 * Versioned legal documents (XPA-6A, XP-LAUNCH-FINAL-11).
 *
 * Acceptance is recorded against a VERSION, not against "the terms". Without a
 * version the record is worthless the moment the text changes: you can prove
 * someone clicked a box, but not what they agreed to.
 *
 * ── HOW TO PUBLISH A NEW VERSION ──────────────────────────────────────────
 * 1. Update the text in ./documents (the pages render it).
 * 2. Bump the constant below, and the `version` of that text.
 * 3. Nothing else. Existing acceptances keep pointing at the old version:
 *    `legal_acceptances` gains a new row when a user accepts the new terms at
 *    registration, and each order keeps the versions accepted at checkout
 *    (`payments.metadata.legal`, see ./checkout-consent).
 *
 * ⚠️ NOT LAWYER-APPROVED. Version 1.0 of the four texts is XP CLIENT's launch
 * text (CGU/CGV v0.3, privacy policy and legal notice v0.2, each published as
 * 1.0). It was drafted with the help of AI tools and a lawyer's review is
 * planned; nothing published may claim otherwise.
 *
 * ── VERSION HISTORY ───────────────────────────────────────────────────────
 * 1.2 (CGU, CGV, privacy policy) — the payment processor is now Bictorys,
 *     which replaces PayTech (CGU art. 10, CGV art. 4, privacy policy art. 4).
 *     The payment methods named stay Wave and Orange Money. Nothing else moved.
 *     A change of processor changes who handles payment data, so new accounts
 *     and every purchase record 1.2; existing acceptances keep their version.
 * 1.1 (CGU, CGV, privacy policy) — card payment is not available through
 *     PayTech, so no text names it as a way to pay any more (PAI-01): CGU
 *     art. 10, CGV art. 4 and 10.1, privacy policy art. 4. Nothing else moved.
 *     No re-acceptance is asked of existing accounts: the change only stops
 *     describing a method that was never offered, adds no obligation and takes
 *     no right away. Every purchase from now on records CGU/CGV 1.1 on its
 *     order, and every new account records CGU/privacy 1.1.
 * 1.1 (legal notice; CGU art. 1 within the same CGU 1.1) — the commercial name
 *     is XP Client Academy, as in the client's reference legal notice (CAT-06);
 *     the intellectual-property sentence names it alone. The registered
 *     company, XP CLIENT SUARL, with its RCCM and NINEA, is unchanged.
 *
 * Dependency-free so client and server components can both import it.
 */

/** Conditions générales d'utilisation. Bump when the published text changes. */
export const TERMS_VERSION = '1.2'

/** Politique de confidentialité. Bump when the published text changes. */
export const PRIVACY_VERSION = '1.2'

/**
 * Conditions générales de vente, accepted at checkout before every purchase
 * (CGV art. 4). Deliberately NOT in LEGAL_DOCUMENTS: the acceptance is recorded
 * on the order itself, so registration and migration 035's list are untouched.
 */
export const SALES_TERMS_VERSION = '1.2'

/** Mentions légales. Displayed only; nobody accepts them. */
export const LEGAL_NOTICE_VERSION = '1.1'

/**
 * True while the published texts await the lawyer's review. Drives a factual
 * notice on the legal pages. Set to false only once that review has happened.
 */
export const LEGAL_TEXT_PENDING_REVIEW = true

/** Document identifiers, matching the `document` check constraint in migration 035. */
export const LEGAL_DOCUMENTS = ['terms', 'privacy'] as const
export type LegalDocument = (typeof LEGAL_DOCUMENTS)[number]

/** Current version for each document. */
export const CURRENT_LEGAL_VERSIONS: Record<LegalDocument, string> = {
  terms:   TERMS_VERSION,
  privacy: PRIVACY_VERSION,
}
