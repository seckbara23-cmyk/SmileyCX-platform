// @vitest-environment node
/**
 * CX-RAPID-09 — what the learner and a verifier see (CER-02, CER-03, CER-04).
 *
 *   CER-02  the issuer is « XP Client Academy » on the page and in the PDF; the
 *           PDF embeds the official logo; the signature appears only once a
 *           file is supplied, and no person's name is invented.
 *   CER-03  « Télécharger » returns the PDF itself, as an attachment named
 *           Certificat-XP-Client-Academy-<numéro>.pdf, to its owner only.
 *   CER-04  verification by number: exact match, rate-limited, minimal data
 *           (first name and last-name initial, course, date, number, status).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('server-only', () => ({}))

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const code = (p: string) => read(p).replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/.*$/gm, '$1')

const OWNER = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'
const CERT  = '33333333-3333-4333-8333-333333333333'

const st = vi.hoisted(() => ({
  user: null as null | { id: string },
  certRows: [] as Record<string, unknown>[],
  profile: { full_name: 'Awa Diallo', first_name: 'Awa', last_name: 'Diallo' } as Record<string, unknown>,
  selected: [] as string[],
  rl: { mem: true, db: true },
  ip: '203.0.113.7',
}))

/** A PostgREST stand-in that projects nothing it was not asked for is overkill here; it filters by equality. */
const client = () => ({
  auth: { getUser: async () => ({ data: { user: st.user } }) },
  from: (table: string) => {
    const filters: [string, unknown][] = []
    const b: Record<string, unknown> = {}
    const rows = () => (table === 'profiles' ? [st.profile] : st.certRows).filter(r => filters.every(([c, v]) => r[c] === v))
    Object.assign(b, {
      select: (c: string) => { st.selected.push(c); return b },
      eq: (c: string, v: unknown) => { filters.push([c, v]); return b },
      limit: () => b,
      maybeSingle: async () => ({ data: rows()[0] ?? null, error: null }),
      then: (ok: (v: unknown) => unknown) => Promise.resolve({ data: rows(), error: null }).then(ok),
    })
    return b
  },
})
vi.mock('@/lib/supabase/server', () => ({ createClient: async () => client() }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => client() }))
vi.mock('@/lib/rate-limit', () => ({
  rateLimit: () => ({ success: st.rl.mem, remaining: 0, resetAt: 0 }),
  rateLimitDb: async (key: string) => { st.selected.push(`rl:${key}`); return { success: st.rl.db, remaining: 0, resetAt: 0 } },
}))
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-forwarded-for': `${st.ip}, 10.0.0.1` }) }))

const certRow = (o: Record<string, unknown> = {}) => ({
  id: CERT, user_id: OWNER, certificate_number: 'XPC-2026-777001', issued_at: '2026-11-21T10:15:00Z',
  status: 'valid', revoked_at: null, courses: { title: 'Les fondamentaux de l’expérience client' },
  profiles: { first_name: 'Awa', last_name: 'Diallo', full_name: 'Awa Diallo', email: 'awa@example.com' }, ...o,
})

beforeEach(() => {
  st.user = { id: OWNER }; st.certRows = [certRow()]; st.selected = []; st.rl = { mem: true, db: true }
})

// ═══════════════════════════════════════════════════════════════════════════
describe('CER-02 · the issuer, the logo and the signature', () => {
  it('the certificate issuer is XP Client Academy, and the legal brand stays where it belongs', async () => {
    const brand = await import('@/lib/brand')
    expect(brand.CERTIFICATE_ISSUER_NAME).toBe('XP Client Academy')
    // CAT-06 (PUBLIC stream) aligned the footer and metadata name too.
    expect(brand.BRAND_LEGAL_NAME).toBe('XP Client Academy')
    for (const f of ['lib/pdf/CertificatePDF.tsx', 'app/(platform)/certificates/[certificateId]/CertificateView.tsx']) {
      expect(code(f), `${f} still names XP Client Consulting`).not.toContain('XP Client Consulting')
      expect(code(f)).toContain('CERTIFICATE_ISSUER_NAME')
    }
  })

  it('the web certificate shows the official logo asset', () => {
    expect(code('app/(platform)/certificates/[certificateId]/CertificateView.tsx')).toMatch(/src=\{CERTIFICATE_LOGO_PATH\}/)
    expect(read('lib/brand.ts')).toContain("CERTIFICATE_LOGO_PATH = '/brand/xp-client-academy-logo.png'")
  })

  it('reads the official logo; no signature file ships, so none is drawn', async () => {
    const { certificatePdfAssets, certificateSignatureSrc } = await import('@/lib/certificates/assets')
    const { logo, signature } = certificatePdfAssets()
    expect(logo?.readUInt32BE(0)).toBe(0x89504e47)
    expect(signature).toBeNull()
    expect(certificateSignatureSrc()).toBeNull()
  })

  it('no person is named as signatory; the title stands alone', async () => {
    const brand = await import('@/lib/brand')
    expect(brand.CERTIFICATE_SIGNATORY_TITLE).toBe('Directrice de Formation')
    expect(brand.CERTIFICATE_SIGNATORY_ROLE).toBe('Responsable pédagogique')
  })

  it('the PDF renders with the logo and with a signature image when one is supplied', async () => {
    const { renderToBuffer } = await import('@react-pdf/renderer')
    const { createElement } = await import('react')
    const { CertificatePDFDocument } = await import('@/lib/pdf/CertificatePDF')
    const { certificatePdfAssets } = await import('@/lib/certificates/assets')
    const { logo } = certificatePdfAssets()
    const base = { learnerName: 'Awa Diallo', courseTitle: 'Cours', certNumber: 'XPC-2026-777001', issuedAt: '2026-11-23T12:00:00Z' }
    const plain = await renderToBuffer(createElement(CertificatePDFDocument, base) as never)
    const withLogo = await renderToBuffer(createElement(CertificatePDFDocument, { ...base, logo }) as never)
    const withSig = await renderToBuffer(createElement(CertificatePDFDocument, { ...base, logo, signature: logo }) as never)
    expect(withLogo.subarray(0, 5).toString('latin1')).toBe('%PDF-')
    expect(withLogo.length).toBeGreaterThan(plain.length)
    expect(withSig.length).toBeGreaterThan(withLogo.length)
  }, 60_000)
})

// ═══════════════════════════════════════════════════════════════════════════
describe('CER-03 · a real download', () => {
  const call = async (id = CERT) => {
    const { GET } = await import('@/app/api/certificates/[id]/download/route')
    return GET(new Request(`http://localhost/api/certificates/${id}/download`) as never, { params: Promise.resolve({ id }) })
  }

  it('names the file clearly and keeps only safe characters', async () => {
    const { certificateFileName } = await import('@/lib/certificates/assets')
    expect(certificateFileName('XPC-2026-777001')).toBe('Certificat-XP-Client-Academy-XPC-2026-777001.pdf')
    // A quote, a semicolon or a space can never reach the header.
    expect(certificateFileName('XPC-2026-777001"; x=y')).toBe('Certificat-XP-Client-Academy-XPC-2026-777001xy.pdf')
    expect(certificateFileName(null)).toBe('Certificat-XP-Client-Academy.pdf')
  })

  it('returns the PDF itself, as an attachment, to its owner', async () => {
    const res = await call()
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('application/pdf')
    expect(res.headers.get('content-disposition')).toBe('attachment; filename="Certificat-XP-Client-Academy-XPC-2026-777001.pdf"')
    expect(res.headers.get('cache-control')).toContain('no-store')
    const body = Buffer.from(await res.arrayBuffer())
    expect(body.subarray(0, 5).toString('latin1')).toBe('%PDF-')
  }, 60_000)

  it('refuses a signed-out caller, another learner, an unknown id and a revoked certificate', async () => {
    st.user = null
    expect((await call()).status).toBe(401)
    st.user = { id: OTHER }
    expect((await call()).status).toBe(403)
    st.user = { id: OWNER }
    expect((await call('44444444-4444-4444-8444-444444444444')).status).toBe(404)
    expect((await call('not-an-id')).status).toBe(404)
    st.certRows = [certRow({ status: 'revoked', revoked_at: '2026-11-25T00:00:00Z' })]
    expect((await call()).status).toBe(410)
  })

  it('the certificate page offers « Télécharger le PDF » unconditionally, beside « Imprimer »', () => {
    const view = code('app/(platform)/certificates/[certificateId]/CertificateView.tsx')
    expect(view).toMatch(/\/api\/certificates\/\$\{certId\}\/download/)
    expect(view).toContain('Télécharger le PDF')
    expect(view).toContain('Imprimer')
    expect(view, 'the download still waits for a background generation').not.toMatch(/generatingPdf|setPdfUrl/)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('CER-04 · verification by number', () => {
  it('normalises spaces, case and typographic dashes, and nothing else', async () => {
    const { normalizeCertificateNumber } = await import('@/lib/certificates/verification')
    expect(normalizeCertificateNumber('XPC-2026-777001')).toBe('XPC-2026-777001')
    expect(normalizeCertificateNumber('  xpc–2026–777001 ')).toBe('XPC-2026-777001')
    expect(normalizeCertificateNumber('XPC 2026 - 777001')).toBe('XPC-2026-777001')
    for (const bad of ['XPC-2026-77700', 'XPC-2026-7770011', 'XPC-2026-%', 'XPC-2026-*', 'XPC-26-777001', '777001', '', 'XPC-2026-777001 OR 1=1', null]) {
      expect(normalizeCertificateNumber(bad), String(bad)).toBeNull()
    }
  })

  it('shows first name and last-name initial, never the full name or an e-mail', async () => {
    const { publicHolderName } = await import('@/lib/certificates/verification')
    expect(publicHolderName({ first_name: 'Awa', last_name: 'Diallo' })).toBe('Awa D.')
    expect(publicHolderName({ first_name: 'Marie Claire', last_name: 'Ndiaye Sow' })).toBe('Marie N.')
    expect(publicHolderName({ full_name: 'Awa Diallo' })).toBe('Awa D.')
    expect(publicHolderName({ full_name: 'Awa' })).toBe('Awa')
    expect(publicHolderName({ full_name: '  ' })).toBeNull()
    expect(publicHolderName(null)).toBeNull()
  })

  const verify = async (number: string) => (await import('@/app/actions/verify-certificate')).verifyCertificateNumber({ number })

  it('a valid number answers with the minimal facts only', async () => {
    const r = await verify('xpc-2026-777001')
    expect(r).toEqual({
      outcome: 'valid',
      facts: { certificateNumber: 'XPC-2026-777001', courseTitle: 'Les fondamentaux de l’expérience client',
               issuedAt: '2026-11-21T10:15:00Z', holderName: 'Awa D.', status: 'valid' },
    })
    const json = JSON.stringify(r)
    for (const leak of ['Diallo', 'awa@example.com', CERT, OWNER]) expect(json).not.toContain(leak)
    for (const c of st.selected.filter(s => !s.startsWith('rl:'))) expect(c).not.toMatch(/email|user_id|revoked_reason/)
  })

  it('exact match only: a malformed or partial number is refused before any lookup', async () => {
    expect(await verify('XPC-2026-7158')).toEqual({ outcome: 'invalid' })
    expect(st.selected).toEqual([])
  })

  it('an unknown number, and a revoked certificate, say so without facts', async () => {
    st.certRows = []
    expect(await verify('XPC-2026-000000')).toEqual({ outcome: 'unknown' })
    st.certRows = [certRow({ status: 'revoked', revoked_at: '2026-11-25T00:00:00Z' })]
    expect(await verify('XPC-2026-777001')).toEqual({ outcome: 'not-valid' })
  })

  it('a number matching two rows verifies nothing', async () => {
    st.certRows = [certRow(), certRow({ id: '55555555-5555-4555-8555-555555555555' })]
    expect(await verify('XPC-2026-777001')).toEqual({ outcome: 'unknown' })
  })

  it('is rate-limited per client address, in memory and in the shared counter', async () => {
    st.rl = { mem: false, db: true }
    expect(await verify('XPC-2026-777001')).toEqual({ outcome: 'rate_limited' })
    st.rl = { mem: true, db: false }
    expect(await verify('XPC-2026-777001')).toEqual({ outcome: 'rate_limited' })
    expect(st.selected).toContain('rl:verify-number:ip:203.0.113.7')
  })

  it('the public page offers the field, and the QR route links to it', () => {
    expect(read('app/(public)/verify-certificate/VerifyByNumberForm.tsx')).toContain('XPC-2026-123456')
    expect(read('app/(public)/verify-certificate/[certificateId]/page.tsx')).toContain('href="/verify-certificate"')
  })
})
