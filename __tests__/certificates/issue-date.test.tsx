/**
 * XP-UAT-FINAL-01 · a certificate bears one date, wherever it is read.
 *
 * The learner's page and the public check by number are drawn in the browser: they
 * wrote the date in the viewer's time zone, the PDF in Dakar's.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { formatIssueDate, issueYearMonth } from '@/lib/certificates/issue-date'

const LATE = '2026-12-31T23:30:00+00:00'   // 31 December in Dakar, 1 January in Paris
vi.mock('@/app/actions/verify-certificate', () => ({
  verifyCertificateNumber: async () => ({ outcome: 'valid', facts: { holderName: 'Awa D.', courseTitle: 'Accueil', issuedAt: LATE, certificateNumber: 'XPC-2026-000001' } }),
}))
import CertificateView from '@/app/(platform)/certificates/[certificateId]/CertificateView'
import VerifyByNumberForm from '@/app/(public)/verify-certificate/VerifyByNumberForm'

// A browser in Paris: what names no time zone is written in the time of Paris.
const Real = Intl.DateTimeFormat
beforeEach(() => { Intl.DateTimeFormat = function (locale?: string, o?: Intl.DateTimeFormatOptions) { return new Real(locale, { timeZone: 'Europe/Paris', ...o }) } as unknown as typeof Real })
afterEach(() => { cleanup(); Intl.DateTimeFormat = Real })

describe('issue date of a certificate', () => {
  it('this test really reads the date as a browser in Paris does', () => {
    expect(new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long' }).format(new Date(LATE))).toBe('1 janvier 2027')
  })

  it('is the date in Dakar', () => {
    expect(formatIssueDate(LATE)).toBe('31 décembre 2026')
    expect(issueYearMonth(LATE)).toEqual({ year: 2026, month: 12 })
    expect(issueYearMonth('2027-01-01T00:00:00Z')).toEqual({ year: 2027, month: 1 })
  })

  it('on the learner page, and in the link that adds it to LinkedIn', () => {
    render(<CertificateView certId="c1" certNumber="XPC-2026-000001" issuedAt={LATE} learnerName="Awa Diop" courseTitle="Accueil" />)
    expect(document.body.textContent).toContain('Délivré le 31 décembre 2026')
    const href = screen.getByRole('link', { name: 'Ajouter à LinkedIn' }).getAttribute('href')!
    expect(href).toContain('&issueYear=2026&issueMonth=12&')
  })

  it('in the public check by number', async () => {
    render(<VerifyByNumberForm />)
    fireEvent.change(screen.getByLabelText('Numéro du certificat'), { target: { value: 'XPC-2026-000001' } })
    fireEvent.click(screen.getByRole('button', { name: 'Vérifier' }))
    expect(await screen.findByText('31 décembre 2026')).toBeTruthy()
  })

  it('can be read: no pale grey in the small texts of the certificate', () => {
    const css = readFileSync(join(__dirname, '../../app/globals.css'), 'utf8')
    for (const name of ['cert-footer', 'cert-sig-role']) expect(css.match(new RegExp(`\\.${name} \\{[^}]*\\}`))![0], name).toMatch(/color: var\(--xp-text-muted\)/)
  })

  it('no page of a certificate formats the date by itself', () => {
    const src = (p: string) => readFileSync(join(__dirname, '../..', p), 'utf8')
    for (const p of ['app/(platform)/certificates/[certificateId]/CertificateView.tsx', 'app/(public)/verify-certificate/VerifyByNumberForm.tsx', 'app/(public)/verify-certificate/[certificateId]/page.tsx']) {
      expect(src(p), p).not.toMatch(/DateTimeFormat|toLocaleDateString|getMonth|getFullYear/)
      expect(src(p), p).toContain('@/lib/certificates/issue-date')
    }
  })
})
