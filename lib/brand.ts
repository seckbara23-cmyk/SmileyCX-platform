/**
 * XP Client Academy brand and domain constants (XPA-1).
 *
 * Single source of truth for the public identity. Before XPA-1 these values were
 * duplicated as literals across ~15 files, which is how the platform ended up
 * with three different legacy fallback domains all claiming to be canonical.
 *
 * ── Domain policy (ratified, D-DOMAIN) ────────────────────────────────────
 * The dual-domain architecture is PRESERVED and deliberate:
 *
 *   www.xpclient-academy.com  → canonical PUBLIC academy. Every user-facing
 *                               URL, certificate link, metadata entry and
 *                               canonical link uses this.
 *   the Vercel deployment host → technical deployment / private admin portal.
 *                               NOT a brand surface, and never named here.
 *
 * The deployment hostname is defined once, in `lib/hosts.ts`, and consumed by
 * the middleware host boundary. It is infrastructure, must NOT be "rebranded",
 * and is deliberately absent from this module so that a brand-wide search never
 * surfaces it as something to change. Only user-facing URLs live here.
 *
 * Dependency-free by design so both server and client components can import it.
 */

/**
 * Canonical public academy origin. Never the Vercel deployment host.
 *
 * NEXT_PUBLIC_SITE_URL is the single override, and it is purpose-built for this.
 * NEXT_PUBLIC_APP_URL is deliberately NOT consulted: it is a legacy variable
 * that previously carried legacy-domain values, and its production value cannot
 * be read from the repository. Letting it participate would mean a stale
 * setting could silently poison every canonical URL, OG tag, sitemap entry and
 * certificate link — exactly the class of drift XPA-1 exists to remove. If the
 * variable is unset, the hardcoded canonical domain is correct by construction.
 */
export const PUBLIC_SITE_URL: string =
  process.env.NEXT_PUBLIC_SITE_URL ?? 'https://www.xpclient-academy.com'

/** Product name, as shown to users. */
export const BRAND_NAME = 'XP Client Academy'

/**
 * Commercial name of XP CLIENT SUARL, shown in the footer and in metadata
 * authorship. CAT-06: the client's reference legal notice gives XP Client
 * Academy, which replaces the name XP-LAUNCH-FINAL-19 had used. NOT the
 * certificate issuer: see CERTIFICATE_ISSUER_NAME.
 */
export const BRAND_LEGAL_NAME = 'XP Client Academy'

/**
 * CX-RAPID-09 (CER-02) — the organisation named on certificates, on screen, in
 * the PDF and on the verification page. The client's UAT: « XP Client
 * Academy », as on the rest of the site (CAT-06).
 */
export const CERTIFICATE_ISSUER_NAME = BRAND_NAME

/** The official logo (XP-BRAND-01), 600×432 transparent PNG, also used by the PDF. */
export const CERTIFICATE_LOGO_PATH = '/brand/xp-client-academy-logo.png'

/**
 * Where the scanned signature goes when the owner supplies it. Optional: until
 * the file exists, certificates show the signatory's title alone — never a
 * placeholder signature and never an invented name.
 */
export const CERTIFICATE_SIGNATURE_PATH = '/brand/certificate-signature.png'

/** The signatory as certificates have always named her: a title, not a person. */
export const CERTIFICATE_SIGNATORY_TITLE = 'Directrice de Formation'
export const CERTIFICATE_SIGNATORY_ROLE  = 'Responsable pédagogique'

/**
 * The registered legal entity (RCCM SN.DKR.2026.B.38780): publisher of the
 * platform, seller under the CGV and copyright holder. The legal texts name it
 * in full, with its registration details (lib/legal/documents.ts).
 */
export const BRAND_LEGAL_ENTITY = 'XP CLIENT SUARL'

/**
 * Public contact address DISPLAYED in the UI.
 *
 * The charte graphique (XP-BRAND-01 §8) makes contact@xpclient-academy.com the
 * official public address, which settles the display half of decision Q-C.
 *
 * Reads ONLY NEXT_PUBLIC_CONTACT_EMAIL. A server-only variable cannot be
 * inlined into client bundles, so using one here would make the Footer (a
 * client component) show a different address from the server.
 */
export const CONTACT_EMAIL: string =
  process.env.NEXT_PUBLIC_CONTACT_EMAIL ?? 'contact@xpclient-academy.com'

/**
 * Delivery recipient for contact and waitlist mail lives in
 * `lib/email/contact-recipient.ts`, which is server-only: it reads a
 * server-side variable, and this module must stay client-safe.
 */

/** Official public phone number, display form (XP-BRAND-01 §8). */
export const CONTACT_PHONE = '+221 78 685 78 78'
/** Official public phone number, tel: link form. */
export const CONTACT_PHONE_HREF = 'tel:+221786857878'
/** Official public location. */
export const CONTACT_LOCATION = 'Dakar, Sénégal'

/**
 * The seller's legal identity, as published in CGU art. 1 and the mentions légales.
 * Printed on the purchase receipt (CGV art. 11: a receipt for each sale, with its
 * RCCM and NINEA). A test keeps these equal to the published legal texts.
 */
export const SELLER_IDENTITY = {
  legalName: 'XP CLIENT SUARL',
  tradeName: 'XP Client Academy',
  address:   'Ngor Cité SOCABEG, villa n° 16, Dakar (Sénégal)',
  rccm:      'SN.DKR.2026.B.38780',
  ninea:     '013427788',
} as const

/** Absolute URL on the canonical public domain. */
export function publicUrl(path: string): string {
  const base = PUBLIC_SITE_URL.replace(/\/+$/, '')
  return `${base}${path.startsWith('/') ? path : `/${path}`}`
}

/** Public certificate verification URL — always on the academy domain. */
export function certificateVerifyUrl(certificateId: string): string {
  return publicUrl(`/verify-certificate/${certificateId}`)
}

/** Public certificate view URL — always on the academy domain. */
export function certificateViewUrl(certificateId: string): string {
  return publicUrl(`/certificates/${certificateId}`)
}
