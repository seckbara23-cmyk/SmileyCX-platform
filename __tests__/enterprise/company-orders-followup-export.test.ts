// @vitest-environment node
/**
 * Company orders — the follow-up file (sales terms, art. 10.4).
 *
 * What must hold: administrators only; exactly what art. 10.4 promises the
 * company, for this order's present holders; never a lesson opening or a score;
 * refused rather than partial; and who took it is recorded.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readFileSync } from 'node:fs'

type Row = Record<string, unknown>
const ORDER = '0a000000-0000-4000-8000-000000000001'
const s: { admin: boolean; tables: Record<string, Row[]>; fail: string | null; read: string[]; filters: [string, string, unknown][]; audits: Row[] } = {} as never

vi.mock('@/lib/auth/session', () => ({ requirePlatformAdmin: async () => { if (!s.admin) throw new Error('NEXT_REDIRECT'); return { id: 'admin-1', email: 'admin@example.test' } } }))
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: async (e: Row) => { s.audits.push(e); return true } }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from(table: string) {
      s.read.push(table)
      const where: [string, unknown][] = []
      const add = (k: string, v: unknown) => { where.push([k, v]); s.filters.push([table, k, v]); return chain }
      const answer = () => (s.fail === table ? { data: null, error: { message: 'x' } } : {
        data: (s.tables[table] ?? []).filter(r => where.every(([k, v]) => !(k in r) || (Array.isArray(v) ? v.includes(r[k]) : r[k] === v))), error: null })
      const chain: Row = {
        select: () => chain, order: () => chain, range: () => chain, eq: add, in: add,
        maybeSingle: async () => { const a = answer(); return { data: (a.data as Row[] | null)?.[0] ?? null, error: a.error } },
        then: (f: (_v: unknown) => unknown) => Promise.resolve(answer()).then(f),
      }
      return chain
    },
  }),
}))

import { GET } from '@/app/(admin)/admin/enterprise/[id]/export/route'

const get = (id = ORDER) => GET(new Request('http://localhost/x'), { params: Promise.resolve({ id }) })
const seat = (o: Row) => ({ order_id: ORDER, status: 'assigned', course_id: 'c-1', access_starts_at: '2027-01-02T09:00:00Z', access_expires_at: '2027-07-02T09:00:00Z', ...o })

beforeEach(() => {
  Object.assign(s, {
    admin: true, fail: null, read: [], filters: [], audits: [],
    tables: {
      enterprise_orders: [{ id: ORDER, reference: 'ENT-261230-ABC123', organization_id: 'org-1' }],
      enterprise_licenses: [
        seat({ holder_user_id: 'u-1', holder_email: 'awa@example.test', entitlement_id: 'e-1' }), seat({ holder_user_id: 'u-2', holder_email: 'bob@example.test', entitlement_id: 'e-2' }),
        seat({ status: 'transferred', holder_user_id: 'u-3', holder_email: 'former@example.test' }), seat({ status: 'unassigned', holder_user_id: null, holder_email: null }),
      ],
      entitlements: [{ id: 'e-1', expires_at: '2027-07-02T09:00:00+00:00' }, { id: 'e-2', expires_at: '2027-07-02T09:00:00+00:00' }],
      enterprise_order_lines: [{ order_id: ORDER, course_id: 'c-1', courses: { code: 'C1-F1', title: 'Accueil' } }],
      lessons: [1, 2, 3].map(n => ({ id: `l-${n}`, modules: { course_id: 'c-1' } })),
      profiles: [{ id: 'u-1', full_name: 'Awa Ndiaye' }, { id: 'u-2', full_name: '=cmd()' }],
      lesson_progress: [
        ...[1, 2, 3].map(n => ({ user_id: 'u-1', lesson_id: `l-${n}`, is_completed: true })),
        { user_id: 'u-2', lesson_id: 'l-1', is_completed: true }, { user_id: 'u-2', lesson_id: 'elsewhere', is_completed: true },
      ],
      certificates: [{ user_id: 'u-1', course_id: 'c-1', status: 'valid', certificate_number: 'XPC-2027-1', issued_at: '2027-02-01T10:00:00Z' }],
    },
  })
})

describe('the follow-up of a company order', () => {
  it('gives each present holder, their progress and certificate', async () => {
    const res = await get()
    const lines = (await res.text()).trim().split('\r\n')
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('content-disposition')).toMatch(/^attachment; filename="suivi-ENT-261230-ABC123-\d{4}-\d\d-\d\d\.csv"$/)
    expect(lines).toHaveLength(3)
    expect(lines[1]).toBe('"Awa Ndiaye";"awa@example.test";"C1-F1 — Accueil";"2 janvier 2027";"2 juillet 2027";"";"3";"3";"100 %";"oui";"XPC-2027-1";"1er février 2027"')
    // A lesson of another course is not counted, and a name cannot become a formula.
    expect(lines[2]).toContain('"\'=cmd()";"bob@example.test"')
    expect(lines[2]).toContain('"1";"3";"33 %";"non";"";""')
  })

  it('after an extension, gives the end of the contract and the revised end, each in its column', async () => {
    s.tables.entitlements[0].expires_at = '2027-07-20T09:00:00+00:00'
    const lines = (await (await get()).text()).trim().split('\r\n')
    expect(lines[0]).toContain('"Accès du";"Fin prévue au contrat";"Fin révisée de l’accès"')
    expect(lines[1]).toContain('"2 janvier 2027";"2 juillet 2027";"20 juillet 2027"')
    expect(lines[2]).toContain('"2 janvier 2027";"2 juillet 2027";""')
    // The reason is the platform's record, not the company's.
    expect(s.read).not.toContain('audit_log')
  })

  it('never reads an opening or a score', async () => {
    const text = await (await get()).text()
    expect(s.read).not.toContain('lesson_opens')
    expect(s.read).not.toContain('quiz_attempts')
    expect(text).not.toMatch(/ouvert|score|note/i)
    expect(text).not.toContain('former@example.test')
  })

  it('asks the catalogue through the order lines: a licence has no direct link to a course', () => {
    const src = readFileSync('app/(admin)/admin/enterprise/[id]/export/route.ts', 'utf8')
    expect(/from\('enterprise_licenses'\)\s*\.select\('([^']*)'/.exec(src)?.[1]).not.toMatch(/courses/)
  })

  it('reads this order only, and records who took the file', async () => {
    await get()
    expect(s.filters).toContainEqual(['enterprise_licenses', 'order_id', ORDER])
    expect(s.audits).toMatchObject([{ eventType: 'enterprise.followup_exported', actorId: 'admin-1', metadata: { orderId: ORDER, organizationId: 'org-1', rows: 2 } }])
    expect(JSON.stringify(s.audits)).not.toContain('example.test"}')
  })

  it.each(['enterprise_orders', 'enterprise_licenses', 'enterprise_order_lines', 'entitlements', 'lessons', 'profiles', 'lesson_progress', 'certificates'])('refuses rather than hand over a partial file: %s unreadable', async table => {
    s.fail = table
    expect((await get()).status).toBe(503)
    expect(s.audits).toEqual([])
  })

  it('is closed to anyone else, and an unknown order gives nothing', async () => {
    expect((await get('not-an-id')).status).toBe(404)
    expect((await get('0a000000-0000-4000-8000-0000000000ff')).status).toBe(404)
    s.admin = false; s.read = []
    await expect(get()).rejects.toThrow('NEXT_REDIRECT')
    expect(s.read).toEqual([])
    expect(s.audits).toEqual([])
  })

  it('still answers when no licence was given yet', async () => {
    s.tables.enterprise_licenses = []
    expect((await (await get()).text()).trim().split('\r\n')).toHaveLength(1)
  })
})
