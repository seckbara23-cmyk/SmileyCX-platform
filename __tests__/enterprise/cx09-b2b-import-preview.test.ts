/**
 * CX-RAPID-09 B2B — the CSV reader and the per-row import preview.
 *
 * Pure functions, so every rule of the cahier des charges §2 is exercised
 * directly: required columns, e-mail as identifier, duplicates in the file,
 * unknown courses, seats running out, and the two date columns read the safe
 * way. Error rows never block valid rows.
 */
import { describe, it, expect } from 'vitest'
import { parseCsv, detectSeparator, CsvError } from '@/lib/enterprise/csv'
import { buildPreview, parseFrenchDate, normaliseHeader, type ImportContext } from '@/lib/enterprise/import-preview'
import { addMonthsUtc, enterpriseErrorCode, enterpriseErrorMessage, formatFcfa, isSchemaMissing } from '@/lib/enterprise'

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
    ['01/06/2027', '', 'Date de début après la fin de période de la commande.'],
    ['31/02/2027', '', 'Date de début invalide (format JJ/MM/AAAA).'],
    ['', '15/11/2026', "L'échéance précède la date de début."],
    ['', 'demain', 'Échéance invalide (format JJ/MM/AAAA).'],
  ])('start %s, end %s → %s', (s, e, m) => {
    expect(row(s, e).messages).toContain(m)
  })

  it('refuses every row once the period is over (B2B-05)', () => {
    expect(row('', '', { periodEnded: true }).messages).toContain('Période de la commande terminée : les licences non attribuées ont expiré.')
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
    expect(formatFcfa(180000)).toBe('180 000 FCFA')
  })

  it('maps a database refusal to its French message, and a missing schema to a notice', () => {
    const err = { code: 'P0001', message: 'enterprise_license_opened' }
    expect(enterpriseErrorCode(err)).toBe('enterprise_license_opened')
    expect(enterpriseErrorMessage(err)).toMatch(/Transfert refusé : le titulaire a déjà ouvert/)
    expect(enterpriseErrorMessage({ message: 'enterprise_open_tracking_unavailable' })).toMatch(/suivi d'ouverture indisponible/)
    expect(isSchemaMissing({ code: 'PGRST205', message: "Could not find the table 'public.enterprise_orders'" })).toBe(true)
    expect(isSchemaMissing({ code: 'P0001', message: 'enterprise_order_unpaid' })).toBe(false)
  })
})
