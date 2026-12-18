// @vitest-environment node
/**
 * CX-RAPID-09 B2B-03 — the enterprise payment link and its IPN, against the
 * real route handler, real HMAC and the real settlement contract in force.
 *
 * Only Supabase and the network are faked. What must hold:
 *   * the order is marked paid only when PayTech's own status answer says paid
 *     for EXACTLY the stored amount; a partial amount, a different claimed
 *     amount, a forged signature or an unknown answer never pays it;
 *   * a duplicate notification is idempotent;
 *   * the learner payment path (public.payments, complete_payment) is never
 *     touched, and the link's amount comes from the database, never the caller.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import { createHash, createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const API_KEY = 'pk_test_enterprise_key'
const API_SECRET = 'sk_test_enterprise_secret'
const TOKEN = 'tok_ENTERPRISE_123456'
const REFERENCE = 'XPENT-2611271200-ABCDEF0123'
const AMOUNT = 180_000
const JSON_HEADERS = { 'content-type': 'application/json' }

interface Row { [k: string]: unknown }
const state: {
  payment: Row | null
  order: Row | null
  fromCalls: string[]
  rpcCalls: { fn: string; args: Row }[]
  rpc: Record<string, { data?: unknown; error?: unknown }>
  settlement: Row | null
  fetches: { url: string; body: Row | null }[]
} = { payment: null, order: null, fromCalls: [], rpcCalls: [], rpc: {}, settlement: null, fetches: [] }

vi.mock('@/lib/payments/payment-database-guard', () => ({
  paymentDatabaseAuthority: async () => ({ allowed: true, reason: null }),
}))
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: async () => true }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from(table: string) {
      state.fromCalls.push(table)
      const chain: Record<string, unknown> = {}
      for (const m of ['select', 'eq', 'in', 'not', 'order', 'limit']) chain[m] = () => chain
      chain.maybeSingle = async () => {
        if (table === 'enterprise_order_payments') return { data: state.payment, error: null }
        if (table === 'enterprise_orders') return { data: state.order, error: null }
        if (table === 'organizations') return { data: { name: 'Transit Dakar' }, error: null }
        return { data: null, error: null }
      }
      return chain
    },
    async rpc(fn: string, args: Row) {
      state.rpcCalls.push({ fn, args })
      return state.rpc[fn] ?? { data: null, error: null }
    },
  }),
}))

const sha = (s: string) => createHash('sha256').update(s).digest('hex')
function signed(over: Row = {}, signedAmount = AMOUNT): Row {
  return {
    type_event: 'sale_complete', token: TOKEN, ref_command: REFERENCE, item_price: String(AMOUNT), currency: 'XOF',
    api_key_sha256: sha(API_KEY), api_secret_sha256: sha(API_SECRET),
    hmac_compute: createHmac('sha256', API_SECRET).update(`${signedAmount}|${REFERENCE}|${API_KEY}`).digest('hex'),
    ...over,
  }
}
const paidAnswer = (amount = AMOUNT, word = 'success') =>
  ({ success: 1, payment: { state: word, item_price: amount, ref_command: REFERENCE, token: TOKEN } })

async function post(body: Row) {
  const { POST } = await import('@/app/api/payments/paytech/enterprise-ipn/route')
  return POST(new Request('https://example.test/api/payments/paytech/enterprise-ipn', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }))
}
const completions = () => state.rpcCalls.filter(c => c.fn === 'enterprise_payment_complete')

// The first import compiles the route and its graph; it must not eat a test's time budget.
beforeAll(async () => {
  await import('@/app/api/payments/paytech/enterprise-ipn/route')
  await import('@/lib/enterprise/payments')
}, 60_000)

beforeEach(() => {
  state.payment = {
    id: 'pay-1', order_id: 'order-1', organization_id: 'org-1', reference: REFERENCE, amount: AMOUNT, currency: 'XOF',
    provider: 'paytech', provider_mode: 'test', provider_token: TOKEN, checkout_url: 'https://paytech.sn/payment/checkout/x',
    status: 'processing', created_at: '2026-11-27T12:00:00Z',
  }
  state.order = { id: 'order-1', reference: 'ENT-261127-ABC123', status: 'unpaid', organization_id: 'org-1' }
  state.fromCalls = []
  state.rpcCalls = []
  state.rpc = { enterprise_payment_complete: { data: { result: 'completed' }, error: null } }
  state.settlement = paidAnswer()
  state.fetches = []
  vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: { body?: string }) => {
    const u = String(url)
    state.fetches.push({ url: u, body: init?.body ? JSON.parse(init.body) : null })
    if (u.includes('/payment/get-status')) {
      if (state.settlement === null) throw new Error('network down')
      return new Response(JSON.stringify(state.settlement), { status: 200, headers: JSON_HEADERS })
    }
    if (u.includes('/payment/request-payment')) {
      return new Response(JSON.stringify({ success: 1, token: 'tok_NEWLINK_987654', redirect_url: 'https://paytech.sn/payment/checkout/new' }), { status: 200, headers: JSON_HEADERS })
    }
    throw new Error(`unexpected fetch ${u}`)
  }))
  vi.stubEnv('PAYTECH_MODE', 'test')
  vi.stubEnv('PAYTECH_TEST_API_KEY', API_KEY)
  vi.stubEnv('PAYTECH_TEST_API_SECRET', API_SECRET)
  vi.stubEnv('VERCEL_ENV', 'preview')
  vi.stubEnv('ENTERPRISE_PAYTECH_LINKS_ENABLED', 'true')
})

describe('B2B-03 · the enterprise IPN marks the order paid only at the exact amount', () => {
  it('refuses every method but POST', async () => {
    const mod = await import('@/app/api/payments/paytech/enterprise-ipn/route')
    for (const m of ['GET', 'PUT', 'PATCH', 'DELETE'] as const) expect((await (mod[m] as () => Promise<Response>)()).status).toBe(405)
  })

  it('a notification failing the shared secret reads nothing', async () => {
    const res = await post(signed({ api_secret_sha256: sha('wrong') }))
    expect(res.status).toBe(401)
    expect(state.fromCalls).toEqual([])
  })

  it('an unknown token is 404 and completes nothing', async () => {
    state.payment = null
    expect((await post(signed())).status).toBe(404)
    expect(completions()).toEqual([])
  })

  it('completes on PayTech\'s own paid answer, with the STORED amount, and reads no learner payment', async () => {
    const res = await post(signed())
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ detail: 'completed' })
    expect(completions()).toEqual([{ fn: 'enterprise_payment_complete', args: {
      p_reference: REFERENCE, p_provider_token: TOKEN, p_provider_mode: 'test', p_amount: AMOUNT, p_currency: 'XOF' } }])
    expect(state.fetches.some(f => f.url.includes('/payment/get-status'))).toBe(true)
    expect(state.fromCalls).not.toContain('payments')
    expect(state.rpcCalls.map(c => c.fn)).not.toContain('complete_payment')
  })

  it('a duplicate notification is idempotent', async () => {
    state.rpc.enterprise_payment_complete = { data: { result: 'already_completed' }, error: null }
    expect(await (await post(signed())).json()).toMatchObject({ detail: 'already_completed' })
    state.payment = { ...state.payment!, status: 'completed' }
    state.rpcCalls = []
    expect(await (await post(signed())).json()).toMatchObject({ detail: 'already_completed' })
    expect(completions()).toEqual([])
  })

  it('a PARTIAL payment confirmed by PayTech never marks the order paid', async () => {
    state.settlement = paidAnswer(90_000)
    const res = await post(signed())
    expect(await res.json()).toMatchObject({ detail: 'refused:settlement_amount_mismatch' })
    expect(completions()).toEqual([])
  })

  it('a notification claiming another amount is refused before PayTech is even asked', async () => {
    const res = await post(signed({ item_price: '90000' }))
    expect(await res.json()).toMatchObject({ detail: 'amount_mismatch' })
    expect(completions()).toEqual([])
    expect(state.fetches).toEqual([])
  })

  it('a signature over another amount is not authentic for this order', async () => {
    const res = await post(signed({ item_price: '90000' }, 90_000))
    expect(await res.json()).toMatchObject({ detail: 'unverified' })
    expect(completions()).toEqual([])
  })

  it('a forged « sale_complete » is only a hint: PayTech saying « running » pays nothing', async () => {
    state.settlement = paidAnswer(AMOUNT, 'running')
    expect(await (await post(signed())).json()).toMatchObject({ detail: 'pending' })
    expect(completions()).toEqual([])
  })

  it('no answer from PayTech asks to retry, and pays nothing', async () => {
    state.settlement = null
    const res = await post(signed())
    expect(res.status).toBe(503)
    expect(completions()).toEqual([])
  })

  it('a database refusal (amount no longer the order total) leaves the order unpaid', async () => {
    state.rpc.enterprise_payment_complete = { data: null, error: { code: 'P0001', message: 'enterprise_amount_mismatch' } }
    expect(await (await post(signed())).json()).toMatchObject({ detail: 'refused:enterprise_amount_mismatch' })
  })

  it('a test-mode payment is never a sale on production', async () => {
    vi.stubEnv('VERCEL_ENV', 'production')
    vi.stubEnv('PAYTECH_MODE', 'prod')
    vi.stubEnv('PAYTECH_PROD_API_KEY', API_KEY)
    vi.stubEnv('PAYTECH_PROD_API_SECRET', API_SECRET)
    expect(await (await post(signed())).json()).toMatchObject({ detail: 'ineligible:test_payment_in_production' })
    expect(completions()).toEqual([])
  })
})

describe('B2B-03 · the payment link', () => {
  it('is refused while the sales switch is off, and nothing is written or asked', async () => {
    vi.stubEnv('ENTERPRISE_PAYTECH_LINKS_ENABLED', '')
    const { openEnterprisePaymentLink } = await import('@/lib/enterprise/payments')
    const r = await openEnterprisePaymentLink({ orderId: 'order-1', actorId: 'admin-1' })
    expect(r.ok).toBe(false)
    expect(state.rpcCalls).toEqual([])
    expect(state.fetches).toEqual([])
  })

  it('bills the amount the DATABASE computed, with its own reference and the enterprise IPN URL', async () => {
    state.payment = null
    state.rpc.enterprise_payment_open = { data: { paymentId: 'pay-2', reference: REFERENCE, amount: AMOUNT, currency: 'XOF' }, error: null }
    state.rpc.enterprise_payment_attach_token = { data: true, error: null }
    const { openEnterprisePaymentLink } = await import('@/lib/enterprise/payments')
    const r = await openEnterprisePaymentLink({ orderId: 'order-1', actorId: 'admin-1' })
    expect(r).toMatchObject({ ok: true, url: 'https://paytech.sn/payment/checkout/new', reference: REFERENCE, amount: AMOUNT, resumed: false })
    const req = state.fetches.find(f => f.url.includes('/payment/request-payment'))!
    expect(req.body).toMatchObject({ item_price: AMOUNT, ref_command: REFERENCE, currency: 'XOF' })
    expect(String(req.body!.ipn_url)).toMatch(/\/api\/payments\/paytech\/enterprise-ipn$/)
    expect(state.rpcCalls.find(c => c.fn === 'enterprise_payment_attach_token')!.args)
      .toMatchObject({ p_payment_id: 'pay-2', p_token: 'tok_NEWLINK_987654' })
  })

  it('re-offers the SAME link while PayTech says it is still payable', async () => {
    state.settlement = paidAnswer(AMOUNT, 'running')
    const { openEnterprisePaymentLink } = await import('@/lib/enterprise/payments')
    const r = await openEnterprisePaymentLink({ orderId: 'order-1', actorId: 'admin-1' })
    expect(r).toMatchObject({ ok: true, url: 'https://paytech.sn/payment/checkout/x', resumed: true })
    expect(state.rpcCalls.map(c => c.fn)).not.toContain('enterprise_payment_open')
  })
})

describe('B2B-03 · the learner payment path is untouched', () => {
  const code = (p: string) => readFileSync(join(process.cwd(), p), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
  it('the enterprise modules never read public.payments nor call complete_payment', () => {
    for (const f of ['lib/enterprise/payments.ts', 'app/api/payments/paytech/enterprise-ipn/route.ts', 'app/actions/enterprise.ts']) {
      expect(code(f), f).not.toMatch(/from\(\s*['"]payments['"]\)|['"]complete_payment['"]/)
    }
  })
})
