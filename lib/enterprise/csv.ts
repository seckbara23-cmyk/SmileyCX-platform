/**
 * A small RFC 4180 CSV reader for the import of a company's employees.
 *
 * No dependency on purpose. What it handles, because French spreadsheets
 * produce all of it:
 *   * the `;` separator of a French Excel export, and `,` otherwise, detected
 *     on the header line outside quotes;
 *   * the Windows-1252 letters of « CSV (séparateur : point-virgule) », and a
 *     UTF-8 byte-order mark;
 *   * quoted fields with doubled quotes, separators and line breaks inside;
 *   * CRLF, LF and lone CR line endings, and blank lines.
 * A quote left open at the end of the file is an error, not a guess.
 */

export const CSV_MAX_BYTES = 1_000_000
export const CSV_MAX_ROWS = 1_000

export type CsvSeparator = ';' | ','

export interface CsvParseResult {
  separator: CsvSeparator
  /** Every record, header included, as trimmed cells. Blank records are dropped. */
  records: string[][]
  /** 1-based line on which each record starts, for messages. */
  lines: number[]
}

export class CsvError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CsvError'
  }
}

/**
 * The text of a file. French Excel saves its plain CSV in Windows-1252: read as
 * UTF-8, « Prénom » would lose its accent and the column would seem missing.
 */
export function decodeCsv(bytes: ArrayBuffer | Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return new TextDecoder('windows-1252').decode(bytes)
  }
}

/** Count a character outside quoted sections of the first record. */
function countOutsideQuotes(text: string, ch: string): number {
  let n = 0
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (c === '"') quoted = !quoted
    else if (!quoted && (c === '\n' || c === '\r')) break
    else if (!quoted && c === ch) n++
  }
  return n
}

export function detectSeparator(text: string): CsvSeparator {
  const semicolons = countOutsideQuotes(text, ';')
  return semicolons > 0 && semicolons >= countOutsideQuotes(text, ',') ? ';' : ','
}

export function parseCsv(input: string): CsvParseResult {
  if (input.length > CSV_MAX_BYTES) throw new CsvError('Fichier trop volumineux (1 Mo au plus).')
  const text = input.charCodeAt(0) === 0xfeff ? input.slice(1) : input
  const separator = detectSeparator(text)

  const records: string[][] = []
  const lines: number[] = []
  let record: string[] = []
  let field = ''
  let quoted = false
  let afterQuote = false
  let line = 1
  let recordLine = 1

  const endField = () => { record.push(field.trim()); field = ''; afterQuote = false }
  const endRecord = () => {
    endField()
    if (record.some(c => c.length > 0)) {
      records.push(record)
      lines.push(recordLine)
      if (records.length > CSV_MAX_ROWS + 1) throw new CsvError(`Trop de lignes (${CSV_MAX_ROWS} au plus).`)
    }
    record = []
  }

  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++ } else { quoted = false; afterQuote = true }
      } else {
        if (c === '\n' || (c === '\r' && text[i + 1] !== '\n')) line++
        field += c
      }
      continue
    }
    if (c === '"') {
      // A quote opens a field only at its start; elsewhere it is kept as text.
      if (field.trim().length === 0 && !afterQuote) { field = ''; quoted = true } else field += c
    } else if (c === separator) {
      endField()
    } else if (c === '\r' || c === '\n') {
      if (c === '\r' && text[i + 1] === '\n') i++
      endRecord()
      line++
      recordLine = line
    } else {
      field += c
    }
  }
  if (quoted) throw new CsvError(`Guillemet non refermé (ligne ${recordLine}).`)
  endRecord()
  return { separator, records, lines }
}
