// @vitest-environment node
/**
 * Company orders — the server actions, with Supabase and the mailer faked.
 *
 * The rules are the database's and are proved in the migration suite. What must
 * hold here: only an administrator gets in; nothing is created while the
 * feature is not enabled, before payment, or for a refused transfer; what the
 * administrator typed reaches the database unchanged, with who they are; and
 * the learner payment path is never touched.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

type Row = Record<string, unknown>
const ORDER = '0a000000-0000-4000-8000-000000000001'
const ORG = '0a000000-0000-4000-8000-000000000002'
const BATCH = '0a000000-0000-4000-8000-000000000003'
const LICENSE = '0a000000-0000-4000-8000-000000000004'
const COURSE = '0a000000-0000-4000-8000-000000000005'
const ADMIN = { id: 'admin-1', email: 'admin@example.test' }

const s: {
  admin: boolean; tables: Record<string, Row[]>; tableError: Record<string, unknown>
  rpc: Record<string, { data?: unknown; error?: unknown }>; rpcCalls: { fn: string; args: Row }[]
  inserts: { table: string; rows: unknown }[]; created: string[]; audits: Row[]; mails: { kind: string; to: string; data: Row }[]
  mailOk: boolean; signedIn: boolean; orgs: number; limited: boolean
} = {} as never

vi.mock('next/cache', () => ({ revalidatePath: () => undefined }))
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-forwarded-for': '192.0.2.7, 10.0.0.1', 'user-agent': 'vitest' }) }))
vi.mock('@/lib/auth/session', () => ({
  requirePlatformAdmin: async () => { if (!s.admin) throw new Error('NEXT_REDIRECT'); return ADMIN },
}))
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: async (e: Row) => { s.audits.push(e); return true } }))
vi.mock('@/lib/rate-limit', () => ({ rateLimitDb: async () => ({ success: !s.limited }) }))
vi.mock('@/app/actions/organizations', () => ({ createOrganization: async () => { s.orgs++; return { ok: true, id: ORG } } }))
vi.mock('@/lib/email', () => ({
  sendEnterpriseInvitationEmail: async (to: string, data: Row) => { s.mails.push({ kind: 'invitation', to, data }); return { success: s.mailOk } },
  sendEnterpriseAccessEmail: async (to: string, data: Row) => { s.mails.push({ kind: 'access', to, data }); return { success: s.mailOk } },
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from(table: string) {
      const eq: [string, unknown][] = []
      let max = Infinity
      let patch: Row | null = null
      let head = false
      const rows = () => (s.tables[table] ?? []).filter(r => eq.every(([k, v]) => !(k in r) || (Array.isArray(v) ? v.includes(r[k]) : r[k] === v)))
      const answer = () => {
        const error = s.tableError[table] ?? null
        const hit = error ? [] : rows()
        if (patch) hit.forEach(r => Object.assign(r, patch))
        return { data: error || head ? null : hit.slice(0, max), error, count: error ? null : hit.length }
      }
      const chain: Row = {
        select: (_c?: string, o?: { head?: boolean }) => { head = Boolean(o?.head); return chain },
        eq: (k: string, v: unknown) => { eq.push([k, v]); return chain },
        in: (k: string, v: unknown[]) => { eq.push([k, v]); return chain },
        ilike: (k: string, v: string) => { eq.push([k, v]); return chain },
        limit: (n: number) => { max = n; return chain },
        range: () => chain, order: () => chain, not: () => chain, neq: () => chain,
        update: (p: Row) => { patch = p; return chain },
        upsert: async () => ({ error: null }),
        insert: (r: unknown) => { s.inserts.push({ table, rows: r }); return { select: () => ({ single: async () => ({ data: { id: BATCH }, error: null }) }), then: (f: (_v: unknown) => unknown) => f({ error: null }) } },
        maybeSingle: async () => { const a = answer(); return { data: (a.data as Row[] | null)?.[0] ?? null, error: a.error } },
        then: (f: (_v: unknown) => unknown) => Promise.resolve(answer()).then(f),
      }
      return chain
    },
    async rpc(fn: string, args: Row) { s.rpcCalls.push({ fn, args }); return s.rpc[fn] ?? { data: null, error: null } },
    auth: { admin: {
      createUser: async ({ email, ...rest }: Row) => { expect(rest).not.toHaveProperty('password'); s.created.push(String(email)); return { data: { user: { id: `new-${email}` } }, error: null } },
      getUserById: async (id: string) => ({ data: { user: { id, last_sign_in_at: s.signedIn ? '2026-01-01T00:00:00Z' : null } }, error: null }),
      generateLink: async () => ({ data: { properties: { hashed_token: 'hashed' } }, error: null }),
    } },
  }),
}))

import {
  cancelEnterpriseOrder, commitEnterpriseImport, createEnterpriseOrder, expireEnterpriseLicenses, previewEnterpriseImport,
  recordEnterprisePayment, reverseEnterprisePayment, saveEnterpriseBilling, transferEnterpriseLicense,
} from '@/app/actions/enterprise'

const newOrder = {
  newOrganization: { name: 'Transit Dakar' }, contact: { name: 'Awa Ndiaye', email: 'awa@example.test' }, lines: [{ courseId: COURSE, quantity: 2 }], people: 2,
}
const payment = { orderId: ORDER, method: 'payment_link', externalReference: ' LIN-0001234', amount: 180000, paidOn: '2026-12-30', confirmation: 'ENT-261230-ABC123' }
const transfer = { licenseId: LICENSE, email: 'bob@example.test', firstName: 'Bob', lastName: 'Fall', reason: 'Départ' }
const MISSING = { code: 'PGRST205', message: "Could not find the table 'public.enterprise_orders' in the schema cache" }
const window = { startsAt: '2026-12-31T10:00:00Z', expiresAt: '2027-06-30T10:00:00Z' }

beforeEach(() => {
  Object.assign(s, {
    admin: true, tableError: {}, rpcCalls: [], inserts: [], created: [], audits: [], mails: [], mailOk: true, signedIn: true, orgs: 0, limited: false,
    rpc: {
      admin_create_enterprise_order: { data: { id: ORDER, reference: 'ENT-261230-ABC123', totalAmount: 180000, licenses: 2 } },
      enterprise_record_payment: { data: { result: 'recorded' } }, enterprise_reverse_payment: { data: { result: 'reversed' } },
      enterprise_assign_license: { data: { result: 'assigned', licenseId: LICENSE, ...window } },
      enterprise_transfer_license: { data: { result: 'transferred', ...window } },
      enterprise_license_open_states: { data: [{ license_id: LICENSE, open_state: 'not_opened' }] },
      enterprise_expire_unassigned_licenses: { data: 3 },
    },
    tables: {
      enterprise_orders: [{ id: ORDER, reference: 'ENT-261230-ABC123', organization_id: ORG, status: 'paid', quote_valid_until: '2027-01-29', licenses_expire_at: '2099-07-01T00:00:00Z' }],
      enterprise_import_batches: [{ id: BATCH, order_id: ORDER, status: 'previewed' }],
      enterprise_import_rows: [], profiles: [], entitlements: [],
      enterprise_licenses: [{ id: LICENSE, order_id: ORDER, organization_id: ORG, course_id: COURSE, holder_email: 'alice@example.test', status: 'unassigned' }],
      courses: [{ id: COURSE, code: 'C1-F1', title: 'Accueil' }], organizations: [{ id: ORG, name: 'Transit Dakar' }],
    } as Record<string, Row[]>,
  })
})
const rowsReady = (n: number) => Array.from({ length: n }, (_, i) => ({
  id: `row-${i}`, batch_id: BATCH, status: 'ready', email: `p${i}@example.test`, first_name: 'P', last_name: `${i}`, course_codes: ['C1-F1'], start_date: null, end_date: null }))
const calls = (fn: string) => s.rpcCalls.filter(c => c.fn === fn)

describe('who may act, and when the feature is not enabled', () => {
  it('every action stops for anyone but a platform administrator, before anything is read or written', async () => {
    s.admin = false
    const all = [() => createEnterpriseOrder(newOrder), () => cancelEnterpriseOrder({ orderId: ORDER, reason: 'motif' }),
      () => saveEnterpriseBilling({ orderId: ORDER, name: 'X SA', address: '', ninea: '', invoiceNumber: '' }), () => recordEnterprisePayment(payment),
      () => reverseEnterprisePayment({ orderId: ORDER, reason: 'motif', confirmation: 'x' }), () => previewEnterpriseImport({ orderId: ORDER, csv: 'a' }),
      () => commitEnterpriseImport(BATCH), () => transferEnterpriseLicense(transfer), () => expireEnterpriseLicenses(ORDER)]
    for (const f of all) await expect(f()).rejects.toThrow('NEXT_REDIRECT')
    expect([s.rpcCalls, s.inserts, s.created, s.audits, s.mails]).toEqual([[], [], [], [], []])
  })

  it('without the migration, an order is refused with a clear sentence and NO company is created', async () => {
    s.tableError.enterprise_orders = MISSING
    const r = await createEnterpriseOrder(newOrder)
    expect(r).toEqual({ ok: false, message: 'Les commandes entreprise ne sont pas encore activées sur la plateforme. Rien n’a été enregistré.' })
    expect(s.orgs).toBe(0)
    expect(s.rpcCalls).toEqual([])
  })
})

describe('the order', () => {
  it('sends quantities and people, never a price', async () => {
    expect(await createEnterpriseOrder({ ...newOrder, lines: [{ courseId: COURSE, quantity: 2, unitPrice: 1 } as never] })).toEqual({ ok: true, id: ORDER })
    expect(calls('admin_create_enterprise_order')[0].args).toMatchObject({ p_lines: [{ courseId: COURSE, quantity: 2 }], p_people: 2, p_agreed_total: null, p_actor_id: ADMIN.id })
    expect(s.audits).toHaveLength(1)
  })

  it('gives back the company it just created when the order is refused, so that it is not created twice', async () => {
    s.rpc.admin_create_enterprise_order = { data: null, error: { code: '22023', message: 'enterprise_people_invalid' } }
    const r = await createEnterpriseOrder(newOrder)
    expect(r).toMatchObject({ ok: false, organizationId: ORG })
    expect(r.message).toMatch(/Nombre de personnes incohérent/)
  })
})

describe('the recorded payment', () => {
  it('passes what was typed, unchanged, with the administrator, and calls nothing else', async () => {
    expect((await recordEnterprisePayment(payment)).message).toMatch(/la commande est payée/)
    expect(s.rpcCalls).toEqual([{ fn: 'enterprise_record_payment', args: {
      p_order_id: ORDER, p_method: 'payment_link', p_external_reference: ' LIN-0001234', p_amount: 180000, p_paid_on: '2026-12-30',
      p_confirmation: 'ENT-261230-ABC123', p_note: null, p_actor_id: ADMIN.id, p_actor_email: ADMIN.email, p_ip: '192.0.2.7', p_user_agent: 'vitest' } }])
    expect(s.audits).toEqual([])   // the database writes the success, in the same transaction
  })

  it('a refusal is said in French and recorded with its author', async () => {
    s.rpc.enterprise_record_payment = { data: null, error: { code: 'P0001', message: 'enterprise_amount_mismatch' } }
    const r = await recordEnterprisePayment({ ...payment, amount: 90000 })
    expect(r).toMatchObject({ ok: false, message: expect.stringMatching(/paiement partiel ou différent ne peut pas être enregistré/) })
    expect(s.audits).toMatchObject([{ eventType: 'enterprise.payment_record_refused', outcome: 'failure', actorId: ADMIN.id, reason: 'enterprise_amount_mismatch' }])
  })

  it('a correction needs a reason, and its refusal is recorded', async () => {
    expect((await reverseEnterprisePayment({ orderId: ORDER, reason: '  ', confirmation: 'x' })).ok).toBe(false)
    expect(s.rpcCalls).toEqual([])
    s.rpc.enterprise_reverse_payment = { data: null, error: { message: 'enterprise_payment_reversal_refused' } }
    expect((await reverseEnterprisePayment({ orderId: ORDER, reason: 'Erreur de saisie', confirmation: 'x' })).message).toMatch(/déjà été attribuée/)
    expect(s.audits).toMatchObject([{ eventType: 'enterprise.payment_reversal_refused', outcome: 'failure' }])
  })
})

describe('the import', () => {
  it('a preview stores the checked rows and creates no account, no access, no e-mail', async () => {
    const r = await previewEnterpriseImport({ orderId: ORDER, fileName: 'liste.csv', csv: 'Prénom;Nom;E-mail;Téléphone;Formations\nAwa;Ndiaye;awa@example.test;770000000;C1-F1' })
    expect(r).toMatchObject({ ok: true, ready: 1, errors: 0 })
    expect(s.inserts.map(i => i.table)).toEqual(['enterprise_import_batches', 'enterprise_import_rows'])
    expect((s.inserts[1].rows as Row[])[0]).toMatchObject({ email: 'awa@example.test', phone: '770000000', status: 'ready' })
    expect([s.created, s.mails, s.rpcCalls]).toEqual([[], [], []])
  })

  it('when something cannot be read, it says so instead of marking every row wrong', async () => {
    s.tableError.enterprise_licenses = { code: '08006', message: 'down' }
    expect((await previewEnterpriseImport({ orderId: ORDER, csv: 'Prénom;Nom;E-mail;Formations\nA;B;a@example.test;C1-F1' })).message).toMatch(/n’ont pas pu être lues/)
    expect(s.inserts).toEqual([])
  })

  it.each([['unpaid', /impayée/i], ['cancelled', /annulée/]])('an order that is %s creates nothing at all, not even an account', async (status, re) => {
    s.tables.enterprise_orders[0].status = status
    s.tables.enterprise_import_rows = rowsReady(1)
    expect((await commitEnterpriseImport(BATCH)).message).toMatch(re)
    expect([s.created, s.mails, s.rpcCalls]).toEqual([[], [], []])
  })

  it('creates the account without a password, opens the access, then sends one invitation with the end date', async () => {
    s.tables.enterprise_import_rows = rowsReady(1)
    const r = await commitEnterpriseImport(BATCH)
    expect(r).toMatchObject({ ok: true, remaining: 0, failures: [], message: 'Import terminé : 1 collaborateur a accès à ses formations.' })
    expect(s.created).toEqual(['p0@example.test'])
    expect(calls('enterprise_assign_license')[0].args).toMatchObject({ p_order_id: ORDER, p_email: 'p0@example.test', p_actor_id: ADMIN.id })
    expect(s.mails).toMatchObject([{ kind: 'invitation', to: 'p0@example.test', data: { until: '30 juin 2027', from: null, courseTitles: ['Accueil'] } }])
    expect(s.tables.enterprise_import_batches[0]).toMatchObject({ status: 'committed', committed_count: 1 })
  })

  it('handles a long list a few people at a time, each once', async () => {
    s.tables.enterprise_import_rows = rowsReady(20)
    const left: (number | undefined)[] = []
    for (let i = 0; i < 5; i++) { const r = await commitEnterpriseImport(BATCH); left.push(r.remaining); if (!r.remaining) break }
    expect(left).toEqual([12, 4, 0])
    expect(new Set(s.mails.map(m => m.to)).size).toBe(20)
    expect(s.mails).toHaveLength(20)
    expect((await commitEnterpriseImport(BATCH)).message).toMatch(/déjà terminé/)
  })

  it('one refused person does not stop the others, and is named', async () => {
    s.tables.enterprise_import_rows = rowsReady(2)
    s.tables.profiles = [{ id: 'u0', email: 'p0@example.test', account_status: 'suspended' }]
    const r = await commitEnterpriseImport(BATCH)
    expect(r.failures).toEqual([{ email: 'p0@example.test', message: 'Le compte existant de cette personne n\'est pas actif.' }])
    expect(s.mails.map(m => m.to)).toEqual(['p1@example.test'])
  })

  it('an account in use keeps its password; one nobody ever opened still gets the link to choose one', async () => {
    s.tables.enterprise_import_rows = rowsReady(1)
    s.tables.profiles = [{ id: 'u0', email: 'p0@example.test', account_status: 'active' }]
    await commitEnterpriseImport(BATCH)
    expect(s.mails[0].kind).toBe('access')
    s.tables.enterprise_import_rows = rowsReady(1)
    s.tables.enterprise_import_batches[0].status = 'previewed'
    s.signedIn = false
    await commitEnterpriseImport(BATCH)
    expect(s.mails[1].kind).toBe('invitation')
    expect(s.created).toEqual([])
  })

  it('an e-mail that did not leave is said, and the access stays open', async () => {
    s.tables.enterprise_import_rows = rowsReady(1)
    s.mailOk = false
    const r = await commitEnterpriseImport(BATCH)
    expect(r.failures?.[0].message).toMatch(/L’accès est ouvert, mais l’e-mail/)
    expect(s.tables.enterprise_import_rows[0].status).toBe('committed')
  })
})

describe('the transfer', () => {
  it.each([
    ['opened', /déjà ouvert cette formation/], ['unavailable', /ne peut pas vérifier/],
  ])('state « %s »: refused in French, recorded, and no account is created', async (state, re) => {
    s.rpc.enterprise_license_open_states = { data: [{ license_id: LICENSE, open_state: state }] }
    expect((await transferEnterpriseLicense(transfer)).message).toMatch(re)
    expect([s.created, s.mails, calls('enterprise_transfer_license')]).toEqual([[], [], []])
    expect(s.audits).toMatchObject([{ eventType: 'enterprise.license_transfer_refused', outcome: 'failure', actorId: ADMIN.id }])
  })

  it('to the same person: refused before anything else', async () => {
    expect((await transferEnterpriseLicense({ ...transfer, email: 'Alice@example.test' })).message).toMatch(/déjà attribuée à cette personne/)
    expect(s.rpcCalls).toEqual([])
  })

  it('accepted: the new holder is told the ORIGINAL end date, and the decision is recorded with its reason', async () => {
    expect((await transferEnterpriseLicense(transfer)).message).toMatch(/La date de fin d’accès ne change pas/)
    expect(s.mails).toMatchObject([{ kind: 'invitation', to: 'bob@example.test', data: { until: '30 juin 2027' } }])
    expect(s.audits).toMatchObject([{ eventType: 'enterprise.license_transferred', outcome: 'success', reason: 'Départ' }])
  })
})

describe('the learner payment path is not involved', () => {
  const files = (dir: string): string[] => readdirSync(join(process.cwd(), dir)).flatMap(f => {
    const p = `${dir}/${f}`
    return statSync(join(process.cwd(), p)).isDirectory() ? files(p) : [p]
  })
  const own = [...files('lib/enterprise'), ...files('app/(admin)/admin/enterprise'), 'app/actions/enterprise.ts']
  it('no company-order file imports a payment module, reads public.payments, completes a payment or calls a provider', () => {
    expect(own.length).toBeGreaterThan(7)
    for (const f of own) {
      const code = readFileSync(join(process.cwd(), f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
      expect(code, f).not.toMatch(/@\/lib\/payments|from\(\s*['"]payments['"]\)|complete_payment|\bfetch\(|paytech/i)
    }
  })
  it('there is no company payment route: nothing confirms such a payment but an administrator', () => {
    expect(files('app/api').filter(f => /enterprise/i.test(f))).toEqual([])
  })
})
