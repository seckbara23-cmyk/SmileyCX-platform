/**
 * Payment figures for the administration: every row, not the first thousand.
 *
 * The database answers at most 1,000 rows at a time, so a sum over one answer is
 * silently short beyond that. `readAll` asks again until a page comes back
 * incomplete, and says when it could not finish: a figure is then shown as
 * unavailable, never as a smaller amount.
 */
const PAGE = 1000
const MAX_PAGES = 100

export async function readAll<T>(
  page: (_from: number, _to: number) => PromiseLike<{ data: unknown; error: unknown }>,
): Promise<{ rows: T[]; complete: boolean }> {
  const rows: T[] = []
  for (let i = 0; i < MAX_PAGES; i++) {
    const { data, error } = await page(i * PAGE, (i + 1) * PAGE - 1)
    if (error || !Array.isArray(data)) return { rows, complete: false }
    rows.push(...(data as T[]))
    if (data.length < PAGE) return { rows, complete: true }
  }
  return { rows, complete: false }
}

export interface RevenueRow { amount: number | string; provider_mode: string | null }

/** Money that moved in live mode, or a sale recorded before any provider. A test is never revenue. */
export function sumRevenue(rows: readonly RevenueRow[]): { total: number; testExcluded: number } {
  const live = rows.filter(r => r.provider_mode !== 'test')
  return { total: live.reduce((s, r) => s + Number(r.amount), 0), testExcluded: rows.length - live.length }
}

/** Every status a payment can have, as the administration names it. */
export const PAYMENT_STATUS_LABEL: Record<string, string> = {
  completed:  'Confirmé',
  pending:    'En attente',
  processing: 'En cours',
  failed:     'Échoué',
  cancelled:  'Annulé',
  expired:    'Expiré',
  refunded:   'Remboursé',
}

export const PROVIDER_LABEL: Record<string, string> = { bictorys: 'Bictorys', paytech: 'PayTech' }

const METHOD_LABEL: Record<string, string> = { orange_money: 'Orange Money', wave: 'Wave', card: 'Carte' }

/**
 * Who took the payment. An online order carries a placeholder method, since the
 * customer picks Wave or Orange Money on the provider's page: the provider is
 * named, and the method only for a sale recorded without one.
 */
export function paidThrough(p: { provider?: string | null; method?: string | null }): string {
  if (p.provider) return PROVIDER_LABEL[p.provider] ?? p.provider
  return p.method ? METHOD_LABEL[p.method] ?? p.method : '—'
}

/**
 * One CSV cell. Quoted, and never a formula: a spreadsheet runs a cell that
 * starts with = + - @, and a learner chooses their own name.
 */
export function csvCell(value: unknown): string {
  const s = value === null || value === undefined ? '' : String(value)
  return `"${(/^[=+\-@\t\r]/.test(s) ? `'${s}` : s).replace(/"/g, '""')}"`
}

/** Semicolons and a byte-order mark: what Excel in French opens with its accents and columns. */
export function toCsv(header: readonly string[], rows: readonly (readonly unknown[])[]): string {
  return '\uFEFF' + [header, ...rows].map(r => r.map(csvCell).join(';')).join('\r\n') + '\r\n'
}
