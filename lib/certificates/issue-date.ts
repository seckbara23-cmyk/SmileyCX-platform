/**
 * The issue date of a certificate, in Dakar time everywhere. A date written in the
 * viewer's own time zone could be one day away from the PDF: in Paris, a certificate
 * issued on 2 January at 23:30 in Dakar was « délivré le 3 janvier ».
 */
const TIME_ZONE = 'Africa/Dakar'

export function formatIssueDate(iso: string): string {
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long', timeZone: TIME_ZONE }).format(new Date(iso))
}

/** Year and month (1 to 12), as LinkedIn asks for them. */
export function issueYearMonth(iso: string): { year: number; month: number } {
  const parts = new Intl.DateTimeFormat('en-US', { year: 'numeric', month: 'numeric', timeZone: TIME_ZONE }).formatToParts(new Date(iso))
  const get = (type: string) => Number(parts.find(p => p.type === type)?.value)
  return { year: get('year'), month: get('month') }
}
