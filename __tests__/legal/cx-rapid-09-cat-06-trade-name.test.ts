/**
 * CX-RAPID-09 CAT-06 — the commercial name is XP Client Academy.
 *
 * The legal notice said « Nom commercial : XP Client Consulting » and its
 * intellectual-property sentence named XP Client Consulting, where the client's
 * reference text (legal notice v0.2) says XP Client Academy. Both are replaced,
 * and so is every place that showed the old name as the product or the brand
 * (CGU art. 1, the footer, the receipt, the site metadata).
 *
 * What stays: the registered company, XP CLIENT (SUARL), with its RCCM and
 * NINEA — the legal identity tied to the registration, named as publisher,
 * seller and right holder. Certificates belong to the certificates workstream
 * (CER-02) and are not asserted here.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CGU, CGV, PRIVACY, LEGAL_NOTICE, legalTextPlain, type LegalText } from '@/lib/legal/documents'
import { LEGAL_NOTICE_VERSION } from '@/lib/legal/versions'
import { BRAND_LEGAL_ENTITY, BRAND_LEGAL_NAME, BRAND_NAME, SELLER_IDENTITY } from '@/lib/brand'
import { sellerLine } from '@/lib/email/templates/payment-confirmation'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
const section = (doc: LegalText, id: string) => JSON.stringify(doc.sections.find(s => s.id === id)!.blocks)

describe('CAT-06 · the legal notice', () => {
  it('gives XP Client Academy as the commercial name', () => {
    const editeur = section(LEGAL_NOTICE, 'editeur')
    expect(editeur).toContain('Nom commercial : XP Client Academy')
    expect(editeur).not.toContain('XP Client Consulting')
  })

  it('the intellectual-property sentence names XP Client Academy only, as the reference text does', () => {
    const ip = section(LEGAL_NOTICE, 'propriete-intellectuelle')
    expect(ip).toContain('voix et le nom XP Client Academy appartiennent à XP CLIENT ou sont utilisés avec autorisation.')
    expect(ip).not.toContain('XP Client Consulting')
  })

  it('keeps the registered company and its registration, unchanged', () => {
    for (const s of [section(LEGAL_NOTICE, 'editeur'), section(CGU, 'article-1')]) {
      expect(s).toContain('XP CLIENT')
      expect(s).toContain('SUARL')
      expect(s).toContain('SN.DKR.2026.B.38780')
      expect(s).toContain('013427788')
    }
  })

  it('is a new version of the notice, recorded as such', () => {
    expect(LEGAL_NOTICE.version).toBe('1.1')
    expect(LEGAL_NOTICE_VERSION).toBe('1.1')
    expect(read('lib/legal/versions.ts')).toMatch(/VERSION HISTORY[\s\S]*CAT-06/)
  })
})

describe('CAT-06 · the same name everywhere it denotes the brand', () => {
  it('no published text still names XP Client Consulting', () => {
    for (const doc of [CGU, CGV, PRIVACY, LEGAL_NOTICE]) expect(legalTextPlain(doc)).not.toContain('XP Client Consulting')
    expect(section(CGU, 'article-1')).toContain('Nom commercial : XP Client Academy')
  })

  it('the brand constants: the commercial name is the product name; the entity stays XP CLIENT SUARL', () => {
    expect(BRAND_LEGAL_NAME).toBe(BRAND_NAME)
    expect(BRAND_LEGAL_NAME).toBe('XP Client Academy')
    expect(BRAND_LEGAL_ENTITY).toBe('XP CLIENT SUARL')
    expect(SELLER_IDENTITY.tradeName).toBe('XP Client Academy')
    expect(SELLER_IDENTITY.legalName).toBe('XP CLIENT SUARL')
  })

  it('the receipt names the seller by its registered name and its commercial name', () => {
    expect(sellerLine()).toMatch(/^Vendeur : XP CLIENT SUARL \(XP Client Academy\), /)
  })

  it('no public-site source shows the old name', () => {
    for (const f of [
      'lib/brand.ts', 'app/layout.tsx', 'components/layout/Footer.tsx', 'components/layout/Header.tsx',
      'app/(public)/about/page.tsx', 'app/(public)/mentions-legales/page.tsx', 'app/page.tsx', 'app/(auth)/layout.tsx',
    ]) {
      expect(read(f), f).not.toContain('XP Client Consulting')
    }
  })
})
