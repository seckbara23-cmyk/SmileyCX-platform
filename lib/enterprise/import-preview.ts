/**
 * The per-row preview of an import of employees.
 *
 * Pure: the server reads the order, the catalogue and the existing accounts,
 * and this decides, row by row, « prête » or a clear French error. Error rows
 * never block the valid ones. The database re-checks everything at commit
 * (071 `enterprise_assign_license`), so this is a faithful forecast, not the
 * authority.
 *
 * ── THE TWO AMBIGUITIES, READ THE SAFE WAY ────────────────────────────────
 *   * « Échéance » (optional) is the last day of access. It can SHORTEN the
 *     six months, never extend them: past start + 6 months the row is refused,
 *     not silently clamped.
 *   * « Date de début » (optional, default the import day) cannot be in the
 *     past, nor after the order's period end: attributing a seat later than
 *     the period would be the extension the rules forbid.
 */
import { parseCsv, CsvError } from '@/lib/enterprise/csv'
import { ACCESS_MONTHS, addMonthsUtc, isoDay } from '@/lib/enterprise'

export const IMPORT_COLUMNS = {
  firstName: 'Prénom',
  lastName: 'Nom',
  email: 'E-mail',
  phone: 'Téléphone',
  jobTitle: 'Fonction',
  courses: 'Formations',
  startDate: 'Date de début',
  endDate: 'Échéance',
} as const
type Column = keyof typeof IMPORT_COLUMNS
const REQUIRED: Column[] = ['firstName', 'lastName', 'email', 'courses']

/** Header spellings accepted, compared without accents, case or punctuation. */
const ALIASES: Record<string, Column> = {
  prenom: 'firstName', prenoms: 'firstName', firstname: 'firstName',
  nom: 'lastName', nomdefamille: 'lastName', lastname: 'lastName',
  email: 'email', mail: 'email', courriel: 'email', adresseemail: 'email', adressemail: 'email',
  telephone: 'phone', tel: 'phone', phone: 'phone', portable: 'phone',
  fonction: 'jobTitle', poste: 'jobTitle',
  formations: 'courses', formation: 'courses', codesformations: 'courses', codeformation: 'courses',
  datededebut: 'startDate', debut: 'startDate', datedebut: 'startDate',
  echeance: 'endDate', datedecheance: 'endDate', datedefin: 'endDate', fin: 'endDate',
}

export function normaliseHeader(raw: string): string {
  return raw.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z]/g, '')
}

export const EMAIL_RE = /^[^\s@;,<>"]+@[^\s@;,<>"]+\.[A-Za-z]{2,}$/
const CODE_RE = /^[A-Z0-9][A-Z0-9-]{0,31}$/

/** JJ/MM/AAAA, JJ-MM-AAAA, JJ.MM.AAAA or AAAA-MM-JJ → YYYY-MM-DD, or null if not a real date. */
export function parseFrenchDate(raw: string): string | null {
  const s = raw.trim()
  let y: number, m: number, d: number
  let match = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/.exec(s)
  if (match) { d = +match[1]; m = +match[2]; y = +match[3] } else {
    match = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s)
    if (!match) return null
    y = +match[1]; m = +match[2]; d = +match[3]
  }
  const dt = new Date(Date.UTC(y, m - 1, d))
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null
  return isoDay(dt)
}

export interface ImportContext {
  /** Today, YYYY-MM-DD in UTC (Dakar time). */
  today: string
  /** Last day a seat may start: the order's period end. */
  periodLastDay: string
  periodEnded: boolean
  /** Every catalogue course with a code: code → id. */
  catalogue: ReadonlyMap<string, string>
  /** Courses of THIS order: id → unassigned seats left. */
  seatsLeft: ReadonlyMap<string, number>
  /** `${email}|${courseId}` already holding a seat on this order. */
  alreadyAssigned: ReadonlySet<string>
  /** `${email}|${courseId}` with a live access from elsewhere. */
  liveAccess: ReadonlySet<string>
  /** E-mails of accounts that exist and are not active. */
  inactiveEmails: ReadonlySet<string>
}

export type PreviewStatus = 'ready' | 'error' | 'already_assigned'

export interface PreviewRow {
  rowNumber: number
  firstName: string
  lastName: string
  email: string
  phone: string
  jobTitle: string
  courseCodes: string[]
  courseIds: string[]
  startDate: string | null
  endDate: string | null
  status: PreviewStatus
  messages: string[]
}

export interface Preview {
  fileError: string | null
  rows: PreviewRow[]
  ready: number
  errors: number
  alreadyAssigned: number
}

const fail = (fileError: string): Preview => ({ fileError, rows: [], ready: 0, errors: 0, alreadyAssigned: 0 })

export function buildPreview(csvText: string, ctx: ImportContext): Preview {
  let parsed
  try {
    parsed = parseCsv(csvText)
  } catch (e) {
    return fail(e instanceof CsvError ? e.message : 'Fichier illisible.')
  }
  if (parsed.records.length < 2) return fail('Le fichier ne contient aucune ligne de collaborateur.')

  const index: Partial<Record<Column, number>> = {}
  parsed.records[0].forEach((h, i) => {
    const col = ALIASES[normaliseHeader(h)]
    if (col && index[col] === undefined) index[col] = i
  })
  const missing = REQUIRED.filter(c => index[c] === undefined).map(c => IMPORT_COLUMNS[c])
  if (missing.length) return fail(`Colonne obligatoire absente : ${missing.join(', ')}.`)

  const seats = new Map(ctx.seatsLeft)
  const firstLineOf = new Map<string, number>()
  const rows: PreviewRow[] = []

  for (let r = 1; r < parsed.records.length; r++) {
    const rec = parsed.records[r]
    const cell = (c: Column) => (index[c] === undefined ? '' : (rec[index[c]!] ?? '').trim())
    const messages: string[] = []
    const email = cell('email').toLowerCase()
    const row: PreviewRow = {
      rowNumber: parsed.lines[r],
      firstName: cell('firstName').slice(0, 120), lastName: cell('lastName').slice(0, 120),
      email: email.slice(0, 254), phone: cell('phone').slice(0, 40), jobTitle: cell('jobTitle').slice(0, 120),
      courseCodes: [], courseIds: [], startDate: null, endDate: null, status: 'ready', messages,
    }
    rows.push(row)

    const empty = REQUIRED.filter(c => cell(c) === '').map(c => IMPORT_COLUMNS[c])
    if (empty.length) messages.push(`Colonne obligatoire vide : ${empty.join(', ')}.`)

    if (email && !EMAIL_RE.test(email)) messages.push('E-mail invalide.')
    else if (email) {
      const first = firstLineOf.get(email)
      if (first !== undefined) messages.push(`E-mail déjà présent dans le fichier (ligne ${first}).`)
      else firstLineOf.set(email, row.rowNumber)
      if (ctx.inactiveEmails.has(email)) messages.push("Le compte existant de cette personne n'est pas actif.")
    }

    // Formations: codes such as C1-F1, separated by commas, semicolons, slashes or spaces.
    const codes = [...new Set(cell('courses').toUpperCase().split(/[\s,;|/]+/).filter(Boolean))]
    row.courseCodes = codes
    for (const code of codes) {
      const id = CODE_RE.test(code) ? ctx.catalogue.get(code) : undefined
      if (!id) messages.push(`Formation inconnue : ${code}.`)
      else if (!ctx.seatsLeft.has(id)) messages.push(`Formation non incluse dans cette commande : ${code}.`)
      else row.courseIds.push(id)
    }

    const startRaw = cell('startDate')
    const endRaw = cell('endDate')
    const start = startRaw ? parseFrenchDate(startRaw) : ctx.today
    const end = endRaw ? parseFrenchDate(endRaw) : null
    if (!start) messages.push('Date de début invalide (format JJ/MM/AAAA).')
    if (endRaw && !end) messages.push('Échéance invalide (format JJ/MM/AAAA).')
    if (start) {
      if (start < ctx.today) messages.push('Date de début passée.')
      else if (start > ctx.periodLastDay) messages.push('Date de début après la date limite d’attribution.')
      row.startDate = startRaw ? start : null
      if (end) {
        const max = isoDay(addMonthsUtc(new Date(start + 'T00:00:00Z'), ACCESS_MONTHS))
        if (end < start) messages.push("L'échéance précède la date de début.")
        else if (end > max) messages.push(`L'échéance dépasse 6 mois après la date de début (au plus tard le ${max.split('-').reverse().join('/')}).`)
        row.endDate = end
      }
    }
    if (ctx.periodEnded) messages.push('Délai de 6 mois terminé : les licences non attribuées ont expiré.')

    if (messages.length) { row.status = 'error'; continue }

    const toAssign = row.courseIds.filter(id => !ctx.alreadyAssigned.has(`${email}|${id}`))
    if (toAssign.length === 0) { row.status = 'already_assigned'; continue }
    const blocked = toAssign.filter(id => ctx.liveAccess.has(`${email}|${id}`))
    if (blocked.length) {
      messages.push(`A déjà un accès actif à : ${codesOf(blocked, ctx)}.`)
      row.status = 'error'
      continue
    }
    const short = toAssign.filter(id => (seats.get(id) ?? 0) < 1)
    if (short.length) {
      messages.push(`Plus de licences disponibles pour : ${codesOf(short, ctx)}.`)
      row.status = 'error'
      continue
    }
    for (const id of toAssign) seats.set(id, (seats.get(id) ?? 0) - 1)
  }

  return {
    fileError: null,
    rows,
    ready: rows.filter(r => r.status === 'ready').length,
    errors: rows.filter(r => r.status === 'error').length,
    alreadyAssigned: rows.filter(r => r.status === 'already_assigned').length,
  }
}

function codesOf(ids: string[], ctx: ImportContext): string {
  const byId = new Map([...ctx.catalogue].map(([code, id]) => [id, code]))
  return ids.map(id => byId.get(id) ?? id).join(', ')
}
