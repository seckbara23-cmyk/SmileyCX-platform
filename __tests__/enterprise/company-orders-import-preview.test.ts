/**
 * Company orders — the CSV reader, the per-row import preview, the price
 * forecast, the quote text and the employee e-mails.
 *
 * Pure functions, so every rule is exercised directly: required columns, e-mail
 * as identifier, duplicates in the file, unknown courses, licences running out,
 * and the two date columns read the safe way. Rows in error never block others.
 */
import { describe, it, expect } from 'vitest'
import { parseCsv, decodeCsv, detectSeparator, CsvError } from '@/lib/enterprise/csv'
import { buildPreview, parseFrenchDate, normaliseHeader, type ImportContext } from '@/lib/enterprise/import-preview'
import {
  ENTERPRISE_ERROR_MESSAGES, addMonthsUtc, enterpriseErrorCode, enterpriseErrorMessage, formatFcfa, frenchDay, lastDay, orderLabel, priceQuote, quoteText,
} from '@/lib/enterprise'
import {
  enterpriseAccessEmailHtml, enterpriseAccessEmailText, enterpriseAccessSubject, enterpriseInvitationEmailHtml, enterpriseInvitationEmailText,
} from '@/lib/email/templates/enterprise-invitation'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const C1 = 'course-c1'
const C2 = 'course-c2'
const C3 = 'course-c3'

function ctx(over: Partial<ImportContext> = {}): ImportContext {
  return {
    today: '2026-12-01',
    periodLastDay: '2027-05-31',
    periodEnded: false,
    catalogue: new Map([['C1-F1', C1], ['C1-F2', C2], ['C1-F3', C3]]),
    seatsLeft: new Map([[C1, 2], [C2, 1]]),
    alreadyAssigned: new Set(),
    liveAccess: new Set(),
    inactiveEmails: new Set(),
    ...over,
  }
}

const HEADER = 'Prénom;Nom;E-mail;Téléphone;Fonction;Formations;Date de début;Échéance'

describe('CSV reader (RFC 4180, French Excel)', () => {
  it('reads the ; separator, a UTF-8 BOM and CRLF line endings', () => {
    const r = parseCsv('﻿Prénom;Nom\r\nAïssa;Diop\r\n')
    expect(r.separator).toBe(';')
    expect(r.records).toEqual([['Prénom', 'Nom'], ['Aïssa', 'Diop']])
  })

  it('reads the , separator when the header has no ;', () => {
    expect(detectSeparator('a,b,c\n1,2,3')).toBe(',')
    expect(parseCsv('a,b\n1,2').records).toEqual([['a', 'b'], ['1', '2']])
  })

  it('keeps separators, doubled quotes and line breaks inside quoted fields', () => {
    const r = parseCsv('Nom;Note\n"Ba; Fall";"Il a dit ""oui""\nensuite"\nX;Y')
    expect(r.records).toEqual([['Nom', 'Note'], ['Ba; Fall', 'Il a dit "oui"\nensuite'], ['X', 'Y']])
    expect(r.lines).toEqual([1, 2, 4])
  })

  it('drops blank lines and handles a lone CR', () => {
    expect(parseCsv('a;b\r\r\n1;2\r\n\r\n').records).toEqual([['a', 'b'], ['1', '2']])
  })

  it('reads the Windows-1252 file that French Excel saves, and a UTF-8 one', () => {
    const ansi = Uint8Array.from([...'Prénom;Nom\r\nAïssa;Diop'].map(ch => ch.charCodeAt(0)))
    expect(decodeCsv(ansi)).toBe('Prénom;Nom\r\nAïssa;Diop')
    expect(parseCsv(decodeCsv(new TextEncoder().encode('\uFEFFPrénom;Nom\nAïssa;Diop'))).records[1]).toEqual(['Aïssa', 'Diop'])
  })

  it('refuses an unterminated quote rather than guessing', () => {
    expect(() => parseCsv('a;b\n"open;2')).toThrow(CsvError)
  })
})

describe('preview: the file', () => {
  it('names a missing required column', () => {
    const p = buildPreview('Prénom;Nom;Formations\nA;B;C1-F1', ctx())
    expect(p.fileError).toBe('Colonne obligatoire absente : E-mail.')
  })

  it('accepts header spellings without accents or with other punctuation', () => {
    expect(normaliseHeader('  E-MAIL ')).toBe('email')
    expect(normaliseHeader('Date de début')).toBe('datededebut')
    const p = buildPreview('prenom,nom,email,formations\nAwa,Ndiaye,awa@ex.sn,C1-F1', ctx())
    expect(p.rows[0].status).toBe('ready')
  })

  it('refuses a file with no employee', () => {
    expect(buildPreview(HEADER, ctx()).fileError).toMatch(/aucune ligne/)
  })
})

describe('preview: each row is « prête » or a clear French error, and errors never block valid rows', () => {
  const file = [
    HEADER,
    'Awa;Ndiaye;Awa@Ex.SN;770000000;Conseillère;C1-F1;;',     // ready
    'Moussa;Fall;pas-un-email;;;C1-F1;;',                      // invalid e-mail
    'Fatou;Sarr;awa@ex.sn;;;C1-F2;;',                          // duplicate e-mail
    ';Diallo;ibou@ex.sn;;;C1-F1;;',                            // required column empty
    'Ibou;Ba;ibou.ba@ex.sn;;;C9-F9;;',                         // unknown course
    'Ali;Kane;ali@ex.sn;;;C1-F3;;',                            // known but not ordered
    'Rama;Sy;rama@ex.sn;;;C1-F2;;',                            // ready, takes the last C1-F2 seat
    'Oumar;Gaye;oumar@ex.sn;;;C1-F1, C1-F2;;',                 // no C1-F2 seat left
    'Khady;Diouf;khady@ex.sn;;;C1-F1;;',                       // ready, takes the last C1-F1 seat
  ].join('\n')

  const p = buildPreview(file, ctx())
  const at = (n: number) => p.rows.find(r => r.rowNumber === n)!

  it('marks the valid rows ready and counts them', () => {
    expect(at(2)).toMatchObject({ status: 'ready', email: 'awa@ex.sn', courseIds: [C1], startDate: null, endDate: null })
    expect(at(8).status).toBe('ready')
    expect(at(10).status).toBe('ready')
    expect(p).toMatchObject({ ready: 3, errors: 6 })
  })

  it.each([
    [3, 'E-mail invalide.'],
    [4, 'E-mail déjà présent dans le fichier (ligne 2).'],
    [5, 'Colonne obligatoire vide : Prénom.'],
    [6, 'Formation inconnue : C9-F9.'],
    [7, 'Formation non incluse dans cette commande : C1-F3.'],
    [9, 'Plus de licences disponibles pour : C1-F2.'],
  ])('line %i: %s', (line, message) => {
    expect(at(line as number).status).toBe('error')
    expect(at(line as number).messages).toContain(message)
  })

  it('a refused row consumes no seat: the next row still gets one', () => {
    // Row 9 asked for C1-F1 and C1-F2 and was refused whole, so row 10 got C1-F1.
    expect(at(10).courseIds).toEqual([C1])
  })
})

describe('preview: dates read the safe way', () => {
  const row = (start: string, end: string, c: Partial<ImportContext> = {}) =>
    buildPreview(`${HEADER}\nA;B;a@ex.sn;;;C1-F1;${start};${end}`, ctx(c)).rows[0]

  it('defaults to the import day and six months', () => {
    expect(row('', '')).toMatchObject({ status: 'ready', startDate: null, endDate: null })
  })

  it('accepts a later start and an earlier « Échéance »', () => {
    expect(row('15/12/2026', '15/03/2027')).toMatchObject({ status: 'ready', startDate: '2026-12-15', endDate: '2027-03-15' })
  })

  it('accepts « Échéance » exactly six months after the start, and refuses one day more', () => {
    expect(row('01/12/2026', '01/06/2027').status).toBe('ready')
    expect(row('01/12/2026', '02/06/2027').messages[0]).toMatch(/dépasse 6 mois/)
  })

  it.each([
    ['30/11/2026', '', 'Date de début passée.'],
    ['01/06/2027', '', 'Date de début après la date limite d’attribution.'],
    ['31/02/2027', '', 'Date de début invalide (format JJ/MM/AAAA).'],
    ['', '15/11/2026', "L'échéance précède la date de début."],
    ['', 'demain', 'Échéance invalide (format JJ/MM/AAAA).'],
  ])('start %s, end %s → %s', (s, e, m) => {
    expect(row(s, e).messages).toContain(m)
  })

  it('refuses every row once the period is over (B2B-05)', () => {
    expect(row('', '', { periodEnded: true }).messages).toContain('Délai de 6 mois terminé : les licences non attribuées ont expiré.')
  })

  it('parses French and ISO dates and rejects impossible ones', () => {
    expect(parseFrenchDate('5/1/2027')).toBe('2027-01-05')
    expect(parseFrenchDate('2027-01-05')).toBe('2027-01-05')
    expect(parseFrenchDate('29/02/2027')).toBeNull()
  })
})

describe('preview: accounts and existing access', () => {
  it('a seat already given to this e-mail on this order is « déjà attribuée », and costs nothing', () => {
    const p = buildPreview(`${HEADER}\nA;B;a@ex.sn;;;C1-F1;;`, ctx({ alreadyAssigned: new Set([`a@ex.sn|${C1}`]) }))
    expect(p.rows[0].status).toBe('already_assigned')
    expect(p.alreadyAssigned).toBe(1)
  })

  it('refuses a person who already has live access, and a suspended account', () => {
    const p = buildPreview(`${HEADER}\nA;B;a@ex.sn;;;C1-F1;;\nC;D;c@ex.sn;;;C1-F1;;`,
      ctx({ liveAccess: new Set([`a@ex.sn|${C1}`]), inactiveEmails: new Set(['c@ex.sn']) }))
    expect(p.rows[0].messages).toEqual(['A déjà un accès actif à : C1-F1.'])
    expect(p.rows[1].messages).toContain("Le compte existant de cette personne n'est pas actif.")
  })
})

describe('domain helpers', () => {
  it('adds months the way PostgreSQL does', () => {
    expect(addMonthsUtc(new Date('2026-08-31T10:00:00Z'), 6).toISOString()).toBe('2027-02-28T10:00:00.000Z')
  })

  it('formats whole francs with no tax line', () => {
    expect(formatFcfa(180000)).toBe('180 000 FCFA')
  })

  it('maps a database refusal to its French message, and a missing migration to « not enabled yet »', () => {
    const err = { code: 'P0001', message: 'enterprise_license_opened' }
    expect(enterpriseErrorCode(err)).toBe('enterprise_license_opened')
    expect(enterpriseErrorMessage(err)).toMatch(/Transfert refusé : le titulaire a déjà ouvert/)
    expect(enterpriseErrorMessage({ message: 'enterprise_open_tracking_unavailable' })).toMatch(/ne peut pas vérifier/)
    for (const code of ['PGRST205', 'PGRST202', '42P01', '42883']) {
      expect(enterpriseErrorMessage({ code, message: "Could not find 'public.enterprise_orders'" })).toMatch(/pas encore activées/)
    }
    expect(enterpriseErrorMessage({ code: '08006', message: 'connection lost in enterprise_orders' })).toMatch(/n’a pas pu être effectuée/)
  })

  it('has a French sentence for every refusal the migration can raise to an administrator', () => {
    const sql = readFileSync(join(process.cwd(), 'supabase', 'migrations', '071_enterprise_orders.sql'), 'utf8')
    const guards = /immutable|illegal|delete_refused|out_of_range|paid_without_payment/
    const raised = [...new Set([...sql.matchAll(/raise exception '(enterprise_[a-z_]+)'/g)].map(m => m[1]))].filter(c => !guards.test(c))
    expect(raised.length).toBeGreaterThan(35)
    expect(raised.filter(c => !(c in ENTERPRISE_ERROR_MESSAGES))).toEqual([])
  })

  it('shows technical words, PayTech or a first name basis nowhere', () => {
    for (const m of Object.values(ENTERPRISE_ERROR_MESSAGES)) expect(m).not.toMatch(/migration|base de données|\bSQL\b|PayTech|\b(tu|ton|ta|tes)\b/i)
  })
})

describe('the price, forecast as the database computes it', () => {
  it.each([[4, 0], [5, 5], [10, 10], [20, 15], [49, 15]])('%i people: %i %%', (people, percent) => {
    const q = priceQuote([{ quantity: people, unitPrice: 9900 }], people)
    expect(q).toEqual({ list: people * 9900, percent, volumeTotal: Math.round(people * 9900 * (100 - percent) / 100) })
  })
  it('from 50 people there is no computed price', () => {
    expect(priceQuote([{ quantity: 50, unitPrice: 9900 }], 50)).toEqual({ list: 495000, percent: null, volumeTotal: null })
  })
})

describe('dates and statuses', () => {
  it('an access ends on the day before the instant it stops at midnight, and on the day itself otherwise', () => {
    expect(lastDay('2027-07-01T00:00:00Z')).toBe('2027-06-30')
    expect(lastDay('2027-06-30T15:20:00Z')).toBe('2027-06-30')
    expect(frenchDay('2027-06-30')).toBe('30 juin 2027')
  })
  it('an unpaid quote past its 30 days is « Devis expiré »; a paid order never is', () => {
    expect(orderLabel({ status: 'unpaid', quote_valid_until: '2027-01-30' }, '2027-01-30')).toBe('Impayée')
    expect(orderLabel({ status: 'unpaid', quote_valid_until: '2027-01-30' }, '2027-01-31')).toBe('Devis expiré')
    expect(orderLabel({ status: 'paid', quote_valid_until: '2027-01-30' }, '2027-06-01')).toBe('Payée')
  })
})

describe('the quote text', () => {
  const q = {
    reference: 'ENT-270101-ABC123', company: 'Transit Dakar', contact: 'Awa Ndiaye, awa@example.test', people: 5, list: 49500, percent: 5, agreed: false,
    total: 47025, validUntil: '2027-01-31', assignUntil: '2027-07-01', lines: [{ label: 'Accueil', quantity: 5, unitPrice: 9900, total: 49500 }],
  }
  it('names the company, the contact, the courses, the quantities, the price and the 30 days', () => {
    const t = quoteText(q)
    for (const part of ['Devis ENT-270101-ABC123', 'Transit Dakar', 'Awa Ndiaye', 'Accueil : 5 licences × 9 900 FCFA = 49 500 FCFA', 'Remise de volume : 5 %',
      'Total à payer : 47 025 FCFA', 'valable jusqu’au 31 janvier 2027', 'après le paiement complet', 'jusqu’au 1er juillet 2027']) expect(t).toContain(part)
    expect(t).not.toMatch(/TVA|PayTech/i)
  })
  it('an agreed total is not presented as a volume discount', () => {
    const t = quoteText({ ...q, agreed: true, percent: 0, total: 40000 })
    expect(t).toContain('Tarif convenu : 40 000 FCFA')
    expect(t).not.toContain('Remise de volume')
  })
})

describe('the e-mails to employees', () => {
  const base = { firstName: 'Awa', companyName: 'Ba & <Fils>', courseTitles: ['Accueil', 'Réclamations'], from: null, until: '30 juin 2027' }
  it('say who opened what and until when, escape the company name, and give the right link', () => {
    const html = enterpriseInvitationEmailHtml({ ...base, setupUrl: 'https://example.test/auth/recover?a=1&b=2' })
    expect(html).toContain('Ba &amp; &lt;Fils&gt; vous donne accès aux formations suivantes, jusqu’au 30 juin 2027')
    expect(html).toContain('href="https://example.test/auth/recover?a=1&amp;b=2"')
    expect(html).not.toContain('<Fils>')
    const text = enterpriseInvitationEmailText({ ...base, setupUrl: 'https://example.test/x' })
    for (const part of ['Bonjour Awa,', '- Accueil', '- Réclamations', 'choisissez votre mot de passe', 'https://example.test/x', 'peut voir votre progression']) expect(text).toContain(part)
  })
  it('an existing account is never told to choose a password; a later start is written out', () => {
    const d = { ...base, courseTitles: ['Accueil'], from: '15 janvier 2027', loginUrl: 'https://example.test/login' }
    expect(enterpriseAccessEmailText(d)).toContain('à la formation suivante, du 15 janvier 2027 au 30 juin 2027')
    expect(enterpriseAccessEmailText(d) + enterpriseAccessEmailHtml(d)).not.toMatch(/choisi\w* .*mot de passe/i)
    expect(enterpriseAccessSubject(d)).toBe('Ba & <Fils> vous donne accès à une nouvelle formation')
  })
})
