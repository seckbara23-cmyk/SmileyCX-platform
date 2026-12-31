/**
 * XP-LAUNCH-FINAL-18 — the published texts promise only what the platform does.
 *
 *   * Certificates (CGU art. 6): every lesson completed, plus the final
 *     evaluation only where the course has one — the rule
 *     `resolveCertificateEligibility` applies. No artificial exam requirement.
 *   * Voice practice (CGU art. 7, CGV art. 8, privacy policy art. 3 and 6): not
 *     open yet. No five-attempt counter and no consent step exist, so the texts
 *     promise neither as a present feature, and the code keeps voice practice
 *     closed whatever the environment flag says.
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CGU, CGV, PRIVACY, legalTextPlain } from '@/lib/legal/documents'

const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8')
const section = (doc: typeof CGU, id: string) => {
  const s = doc.sections.find(x => x.id === id)
  if (!s) throw new Error(`no section ${id}`)
  return JSON.stringify(s.blocks)
}

describe('certificates: the CGU state the rule the platform applies', () => {
  const art6 = section(CGU, 'article-6')

  it('a certificate follows the completion of every lesson, and the final evaluation only where the course has one', () => {
    expect(art6).toContain('suivi toutes les leçons')
    expect(art6).toContain('si cette formation comporte une évaluation finale')
    expect(art6).not.toMatch(/À la fin d’une formation et après réussite à l’évaluation finale/)
  })

  it('keeps what was already true: QR verification, not a state diploma, valid after access ends', () => {
    expect(art6).toContain('QR code')
    expect(art6).toContain('ni d’un diplôme d’État')
    expect(art6).toContain('reste valide après la fin de votre accès')
  })

  // CX-RAPID-09 (CER-06): the code no longer reads requires_final_exam. Every
  // course with a final exam requires it; a course without one issues no
  // certificate. The CGU wording for exam-less courses is an owner decision
  // recorded in the CX-RAPID-09 notes; this pins the code side only.
  it('matches the code: every lesson, and the final evaluation wherever the course has one', () => {
    const src = read('lib/certificates/eligibility.ts')
    expect(src).toContain('lessons_incomplete')
    expect(src).toMatch(/if \(!f\.finalExam\)/)
  })
})

describe('voice practice: no text promises it as a present feature', () => {
  const all = [legalTextPlain(CGU), legalTextPlain(CGV), legalTextPlain(PRIVACY)].join('\n')

  it('nowhere a five-attempt counter or a remaining-attempts display', () => {
    expect(all).not.toMatch(/5 essais/)
    expect(all).not.toMatch(/compteur/i)
    expect(all).not.toMatch(/essais restants/)
  })

  it('each voice passage says it is not open yet', () => {
    for (const s of [section(CGU, 'article-7'), section(CGV, 'article-8'), section(PRIVACY, 'entrainement-vocal')]) {
      expect(s).toContain('n’est pas encore ouvert')
    }
  })

  it('consent is a condition of the future opening, and the conditions come in a new version of the texts', () => {
    expect(section(PRIVACY, 'entrainement-vocal')).toContain('Vous ne pourrez utiliser l’entraînement qu’après avoir accepté ce traitement')
    expect(section(CGU, 'article-7')).toContain('seront publiées dans une nouvelle version')
    expect(section(CGV, 'article-8')).toContain('ne réduiront rien de ce qui a déjà été acheté')
  })
})

describe('identity: XP CLIENT SUARL is the entity, XP Client Academy its brand (CAT-06)', () => {
  it('the CGU and the legal notice name the entity with its registration and the brand as commercial name', async () => {
    const { LEGAL_NOTICE } = await import('@/lib/legal/documents')
    for (const s of [section(CGU, 'article-1'), section(LEGAL_NOTICE, 'editeur')]) {
      expect(s).toContain('XP CLIENT')
      expect(s).toContain('SUARL')
      expect(s).toContain('SN.DKR.2026.B.38780')
      expect(s).toContain('Nom commercial : XP Client Academy')
    }
  })

  it('CGU 1.3 and legal notice 1.1 carry the change; the notice keeps the company\'s other names protected', async () => {
    const { LEGAL_NOTICE } = await import('@/lib/legal/documents')
    const { LEGAL_NOTICE_VERSION, TERMS_VERSION } = await import('@/lib/legal/versions')
    expect(TERMS_VERSION).toBe('1.3')
    expect(LEGAL_NOTICE_VERSION).toBe('1.1')
    expect(section(LEGAL_NOTICE, 'propriete-intellectuelle')).toContain(
      'le nom XP Client Academy et les autres noms et logos de la société appartiennent à XP CLIENT')
  })

  it('no other commercial name is left in what visitors, learners and buyers read', async () => {
    const { LEGAL_NOTICE } = await import('@/lib/legal/documents')
    const { sellerLine } = await import('@/lib/email/templates/payment-confirmation')
    const { welcomeEmailHtml, welcomeEmailText } = await import('@/lib/email/templates/welcome')
    const { enrollmentEmailHtml, enrollmentEmailText } = await import('@/lib/email/templates/enrollment')
    const who = { fullName: 'Awa Diallo', loginUrl: 'https://example.com', courseTitle: 'T', courseUrl: 'https://example.com' }
    const mails = [welcomeEmailHtml(who), welcomeEmailText(who), enrollmentEmailHtml(who), enrollmentEmailText(who)]
    for (const text of [legalTextPlain(CGU), legalTextPlain(CGV), legalTextPlain(PRIVACY), legalTextPlain(LEGAL_NOTICE), sellerLine(), ...mails]) {
      expect(text).not.toMatch(/XP Client Consulting/i)
    }
    for (const mail of mails) expect(mail.replace(/XP Client Academy/g, '')).not.toContain('XP Client')
    expect(sellerLine()).toMatch(/^Vendeur : XP CLIENT SUARL \(XP Client Academy\), /)
  })

  it('the footer shows the brand beside the entity; certificates name XP Client Academy as issuer', async () => {
    const brand = await import('@/lib/brand')
    expect(brand.BRAND_LEGAL_NAME).toBe('XP Client Academy')
    expect(brand.BRAND_LEGAL_ENTITY).toBe('XP CLIENT SUARL')
    expect(brand.CERTIFICATE_ISSUER_NAME).toBe('XP Client Academy')
    expect(read('components/layout/Footer.tsx')).toContain('© {year} {BRAND_LEGAL_NAME} — {BRAND_LEGAL_ENTITY}.')
    expect(read('lib/pdf/CertificatePDF.tsx')).toContain('CERTIFICATE_ISSUER_NAME')
    expect(read('app/(platform)/certificates/[certificateId]/CertificateView.tsx')).toContain('CERTIFICATE_ISSUER_NAME')
  })
})

describe('voice practice is closed in code, whatever the environment says', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.resetModules() })

  it('the legal conditions are not built, so the switch is off even with the env flag on', async () => {
    vi.stubEnv('NEXT_PUBLIC_AI_VOICE_ENABLED', 'true')
    vi.resetModules()
    const flags = await import('@/lib/ai/flags')
    expect(flags.AI_VOICE_ENABLED).toBe(true)
    expect(flags.VOICE_LEGAL_CONDITIONS_BUILT).toBe(false)
    expect(flags.VOICE_PRACTICE_OPEN).toBe(false)
  })

  it('the lesson page consults only the closed switch', () => {
    const page = read('app/(learn)/learn/[courseSlug]/[moduleId]/[lessonId]/page.tsx')
    expect(page).toContain('VOICE_PRACTICE_OPEN')
    expect(page).not.toMatch(/\bAI_VOICE_ENABLED\b/)
  })

  it('both actions that open a voice session refuse first, before any identity or provider call', () => {
    const src = read('app/actions/ai-practice.ts')
    for (const fn of ['createAiSession', 'startVoiceSession']) {
      const body = src.slice(src.indexOf(`export async function ${fn}(`))
      const guard = body.indexOf('if (!VOICE_PRACTICE_OPEN) return')
      expect(guard, fn).toBeGreaterThan(-1)
      expect(guard, fn).toBeLessThan(body.indexOf('createClient()'))
      expect(guard, fn).toBeLessThan(body.indexOf('safeParse('))
    }
  })
})
