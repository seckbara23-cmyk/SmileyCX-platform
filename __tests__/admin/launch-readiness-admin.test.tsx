/**
 * Launch readiness — the administration: a figure is whole or said to be
 * missing, a deletion is asked for and refused for a customer who paid, and a
 * customer is found by what they give (name, address, order reference).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { csvCell, paidThrough, readAll, sumRevenue, toCsv } from '@/lib/admin/payments-report'
import { countOrders, orderConsentFromMetadata, ordersByUser, toOrderRow } from '@/lib/admin/customer-evidence'
import ConfirmedAction from '@/components/admin/ConfirmedAction'

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

// ── One fake database for the action and the route ──────────────────────────
const db = vi.hoisted(() => ({
  rows: [] as unknown[], error: null as null | { message: string },
  filters: [] as unknown[][], deleted: [] as string[], audit: [] as Record<string, unknown>[],
}))
vi.mock('@/lib/auth/session', () => ({ requirePlatformAdmin: async () => ({ id: 'admin-1', email: 'admin@example.test' }) }))
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: async (e: Record<string, unknown>) => { db.audit.push(e); return true } }))
vi.mock('next/navigation', () => ({ redirect: (to: string) => { throw new Error(`REDIRECT:${to}`) }, usePathname: () => '/admin' }))
vi.mock('next/headers', () => ({ headers: async () => new Headers() }))
vi.mock('next/cache', () => ({ revalidatePath: () => {} }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    auth: { admin: { deleteUser: async (id: string) => { db.deleted.push(id); return { error: null } } } },
    from: (table: string) => {
      let range: [number, number] | null = null
      const q: Record<string, unknown> = {}
      for (const m of ['select', 'order', 'limit', 'update']) q[m] = () => q
      for (const m of ['eq', 'in']) q[m] = (...a: unknown[]) => { db.filters.push([table, m, ...a]); return q }
      q.range = (a: number, b: number) => { range = [a, b]; return q }
      q.maybeSingle = async () => ({ data: null, error: null })
      q.then = (res: (_v: unknown) => unknown) => Promise.resolve(
        table !== 'payments' ? { data: [], error: null }
          : { data: db.error ? null : range ? db.rows.slice(range[0], range[1] + 1) : db.rows, error: db.error }).then(res)
      return q
    },
  }),
}))

beforeEach(() => { db.rows = []; db.error = null; db.filters = []; db.deleted = []; db.audit = [] })
afterEach(() => { cleanup(); vi.restoreAllMocks() })

describe('payment figures', () => {
  const page = (n: number, failAt = -1) => async (from: number, to: number) =>
    from / 1000 === failAt ? { data: null, error: { message: 'x' } }
      : { data: Array.from({ length: Math.max(0, Math.min(n, to + 1) - from) }, () => ({ amount: 10, provider_mode: 'live' })), error: null }

  it('are summed over every row, beyond the first thousand', async () => {
    for (const n of [0, 1, 999, 1000, 1001, 2500]) {
      const r = await readAll<{ amount: number; provider_mode: string }>(page(n))
      expect(r.complete, String(n)).toBe(true)
      expect(sumRevenue(r.rows).total, String(n)).toBe(n * 10)
    }
  })

  it('are reported incomplete when a page cannot be read', async () => {
    expect((await readAll(page(2500, 1))).complete).toBe(false)
  })

  it('leave tests out, and say how many', () => {
    expect(sumRevenue([{ amount: '9900', provider_mode: 'live' }, { amount: 500, provider_mode: 'test' }, { amount: 100, provider_mode: null }]))
      .toEqual({ total: 10000, testExcluded: 1 })
  })

  it('name who took the payment, never the placeholder « card »', () => {
    expect(paidThrough({ provider: 'bictorys', method: 'card' })).toBe('Bictorys')
    expect(paidThrough({ provider: null, method: 'wave' })).toBe('Wave')
    expect(read('app/(admin)/admin/page.tsx')).not.toMatch(/p\.method\.replace/)
  })
})

describe('the export', () => {
  it('neutralises a name that a spreadsheet would run as a formula', () => {
    expect(csvCell('=HYPERLINK("http://x")')).toBe('"\'=HYPERLINK(""http://x"")"')
    for (const s of ['+1', '-1', '@a']) expect(csvCell(s)).toBe(`"'${s}"`)
    expect(csvCell('Awa; "Diop"')).toBe('"Awa; ""Diop"""')
    expect(csvCell(null)).toBe('""')
    expect(toCsv(['é'], [[1]])).toBe('\uFEFF"é"\r\n"1"\r\n')
  })

  it('answers a file, and records who took it', async () => {
    db.rows = [{ reference: 'SCX-1', created_at: '2026-12-25T10:00:00Z', completed_at: null, status: 'completed', amount: '9900', currency: 'XOF', method: 'card', provider: 'bictorys', provider_mode: 'live', provider_reference: null, profiles: { full_name: 'Awa', email: 'awa@example.test' }, courses: null, course_packs: { title: 'Pack' } }]
    const { GET } = await import('@/app/(admin)/admin/payments/export/route')
    const res = await GET()
    const text = await res.text()
    expect(res.headers.get('content-disposition')).toMatch(/attachment; filename="paiements-/)
    expect(text).toContain('"SCX-1";"Awa";"awa@example.test";"Pack";"9900";"XOF";"Confirmé";"Bictorys";"réel"')
    expect(db.audit).toMatchObject([{ eventType: 'payments.exported', actorId: 'admin-1', metadata: { rows: 1 } }])
  })

  it('refuses rather than hand over a partial file', async () => {
    db.error = { message: 'x' }
    const { GET } = await import('@/app/(admin)/admin/payments/export/route')
    expect((await GET()).status).toBe(503)
    expect(db.audit).toEqual([])
  })
})

describe('deleting an account', () => {
  const remove = async () => {
    const { deleteUser } = await import('@/app/(admin)/admin/users/[id]/actions')
    const f = new FormData(); f.set('userId', 'u-1')
    return deleteUser(f).then(() => null, (e: Error) => e.message)
  }

  it('is refused for a customer with a payment, and the refusal is recorded', async () => {
    db.rows = [{ id: 'p-1' }]
    expect(await remove()).toBe('REDIRECT:/admin/users/u-1?refus=has_payment')
    expect(db.deleted).toEqual([])
    expect(db.filters).toContainEqual(['payments', 'eq', 'user_id', 'u-1'])
    expect(db.audit).toMatchObject([{ eventType: 'user.deleted', outcome: 'failure' }])
  })

  it('is refused when the payments cannot be read', async () => {
    db.error = { message: 'x' }
    expect(await remove()).toBe('REDIRECT:/admin/users/u-1?refus=unreadable')
    expect(db.deleted).toEqual([])
  })

  it('still works for an account that never paid', async () => {
    expect(await remove()).toBe('REDIRECT:/admin/users')
    expect(db.deleted).toEqual(['u-1'])
  })

  it('and every other deletion asks first', () => {
    for (const [f, action] of [
      ['app/(admin)/admin/users/[id]/page.tsx', 'deleteUser'], ['app/(admin)/admin/modules/[id]/edit/page.tsx', 'deleteModule'],
      ['app/(admin)/admin/quizzes/[id]/page.tsx', 'deleteQuiz'], ['app/(admin)/admin/exercises/[id]/page.tsx', 'deleteExercise'],
    ]) {
      expect(read(f), f).toMatch(new RegExp(`<ConfirmedAction\\s+action=\\{${action}\\}`))
      expect(read(f), f).not.toMatch(new RegExp(`<form action=\\{${action}\\}`))
    }
  })
})

describe('the confirmation', () => {
  const show = () => {
    const submitted = vi.fn((e: Event) => e.preventDefault())
    const { container } = render(<ConfirmedAction action={'/x' as never} name="id" value="7" question="Supprimer ?">Supprimer</ConfirmedAction>)
    const form = container.querySelector('form')!
    let prevented = false
    form.addEventListener('submit', e => { queueMicrotask(() => { prevented = e.defaultPrevented }) })
    void submitted
    return { form, prevented: () => prevented }
  }

  it('"Annuler" sends nothing', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { form, prevented } = show()
    expect(fireEvent.submit(form)).toBe(false)
    await waitFor(() => expect(prevented()).toBe(true))
    expect(window.confirm).toHaveBeenCalledWith('Supprimer ?')
  })

  it('"OK" lets the form go, with its value', () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { form } = show()
    expect(fireEvent.submit(form)).toBe(true)
    expect(new FormData(form).get('id')).toBe('7')
  })
})

describe('revoking an access', () => {
  it('needs a reason, on the server too', async () => {
    const { revokeEntitlement } = await import('@/app/actions/entitlements')
    for (const r of [undefined, '', '  ok ']) expect(await revokeEntitlement('e-1', r)).toMatchObject({ ok: false })
    expect(db.filters).toEqual([])
  })
})

describe('the customer record', () => {
  it('shows each order with the conditions accepted on it', () => {
    const o = toOrderRow({ id: 'p', reference: 'SCX-1', status: 'completed', amount: '9900', currency: 'XOF', course_id: 'c', courses: { title: 'Accueil', code: 'C1-F1' }, metadata: { legal: { cgu: '1.2', cgv: '1.2', acceptedAt: '2026-12-25T10:00:00Z', immediateAccessRequested: true, adultOrGuardianCertified: true } } })
    expect(o).toMatchObject({ product: 'C1-F1 — Accueil', amount: 9900, consent: { termsAccepted: true, cguVersion: '1.2', immediateAccessRequested: true } })
    expect(orderConsentFromMetadata({})).toBeNull()
    expect(countOrders(['completed', 'expired', 'processing', 'refunded'])).toEqual({ total: 4, completed: 1, inFlight: 1, closed: 1, refunded: 1 })
    expect(ordersByUser([{ user_id: 'a', status: 'completed' }, { user_id: 'a', status: 'expired' }]).get('a')).toEqual({ total: 2, completed: 1 })
  })
})

describe('the menu on a phone', () => {
  it('is closed until asked for, and the fixed column is for wide screens', () => {
    const layout = read('app/(admin)/layout.tsx')
    expect(layout).toMatch(/<MobileMenu>\{nav\}\{footer\}<\/MobileMenu>/)
    expect(layout).toMatch(/<aside className="hidden lg:flex/)
    expect(read('components/admin/MobileMenu.tsx')).toMatch(/<details key=\{pathname\} className="lg:hidden/)
  })
})
