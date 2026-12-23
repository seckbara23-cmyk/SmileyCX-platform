/**
 * CX-BICTORYS-02 — the Bictorys provider boundary. SIMULATED.
 *
 * `fetch` is injected and nothing leaves the process. The answers follow the shapes
 * OBSERVED in the Bictorys sandbox, whose sanitised recordings are in
 * __tests__/fixtures/bictorys-sandbox.json and are replayed below.
 *
 * The journeys on a real PostgreSQL engine are in cx-bictorys-02-integration.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, statSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { inspect } from 'node:util'
import { join, relative } from 'node:path'
import { spawnSync } from 'node:child_process'
import {
  BICTORYS_BASE_URLS,
  bictorysConfigError,
  bictorysEnvNames,
  bictorysReturnUrls,
  confirmedPaymentMethods,
  resolveBictorysConfig,
} from '@/lib/payments/bictorys/config'
import {
  BictorysApiError,
  bictorysLinkResumable,
  confirmBictorysStatus,
  createHostedCharge,
  isValidBictorysRedirectUrl,
} from '@/lib/payments/bictorys/client'
import {
  BICTORYS_SETTLEMENT_CONTRACT,
  bictorysContractProblems,
  type BictorysSettlementContract,
} from '@/lib/payments/bictorys/settlement-contract'
import {
  BICTORYS_WEBHOOK_SECRET_HEADER,
  bictorysNotificationFingerprint,
  parseBictorysNotification,
  webhookSecretMatches,
} from '@/lib/payments/bictorys/webhook'
import {
  bictorysCheckoutAvailability,
  bictorysCheckoutAvailabilityFor,
  bictorysProcessingAvailability,
  paytechCheckoutAvailability,
} from '@/lib/payments/providers'

const ROOT = process.cwd()
const CONTRACT = BICTORYS_SETTLEMENT_CONTRACT as BictorysSettlementContract
const SANDBOX = JSON.parse(readFileSync(join(ROOT, '__tests__/fixtures/bictorys-sandbox.json'), 'utf8'))
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n')
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1')

const PUBLIC = 'test_public-harness-only-0001'
const SECRET = 'test_secret-harness-only-0002'
const HOOK = 'webhook-secret-harness-only-0123456789'
const TEST_ENV = { BICTORYS_MODE: 'test', BICTORYS_TEST_PUBLIC_KEY: PUBLIC, BICTORYS_TEST_SECRET_KEY: SECRET, BICTORYS_TEST_WEBHOOK_SECRET: HOOK }
const LIVE_PROD = {
  VERCEL_ENV: 'production', BICTORYS_MODE: 'live',
  BICTORYS_LIVE_PUBLIC_KEY: 'public-live-harness', BICTORYS_LIVE_SECRET_KEY: 'secret-live-harness', BICTORYS_LIVE_WEBHOOK_SECRET: HOOK,
}
const A = '10000000-0000-4000-8000-00000000000a'
const TX = '3f2b1c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d'
const REF = 'SCX-MX12AB-0011223344'

/** A recording fetch that answers with the given status and body. */
function fakeFetch(status: number, body: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }) {
  const calls: { url: string; method: string; headers: Record<string, string>; body: unknown }[] = []
  const impl = (async (url: string | URL, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: String(init?.method ?? 'GET'),
      headers: { ...(init?.headers as Record<string, string>) },
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    })
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers })
  }) as unknown as typeof fetch
  return { impl, calls }
}
const throwing = (name: string) => (async () => { throw Object.assign(new Error(name), { name }) }) as unknown as typeof fetch

// ═══════════════════════════════════════════════════════════════════════════
describe('CX-BICTORYS-02 · configuration', () => {
  it('fails closed without a mode, on a wrong word, or with a partial credential set — naming variables, never values', () => {
    expect(bictorysConfigError({})).toMatch(/BICTORYS_MODE is not set/)
    expect(bictorysConfigError({ ...TEST_ENV, BICTORYS_MODE: 'prod' })).toMatch(/exactly 'test' or 'live'/)
    const partial = bictorysConfigError({ BICTORYS_MODE: 'test', BICTORYS_TEST_PUBLIC_KEY: PUBLIC })
    expect(partial).toMatch(/BICTORYS_TEST_SECRET_KEY, BICTORYS_TEST_WEBHOOK_SECRET/)
    expect(partial).not.toContain(PUBLIC)
  })

  it('refuses a short webhook secret and two identical keys', () => {
    expect(bictorysConfigError({ ...TEST_ENV, BICTORYS_TEST_WEBHOOK_SECRET: 'short' })).toMatch(/shorter than 24/)
    expect(bictorysConfigError({ ...TEST_ENV, BICTORYS_TEST_SECRET_KEY: PUBLIC })).toMatch(/identical/)
  })

  it('resolves the documented base URL for the mode, and never prints a credential', () => {
    const c = resolveBictorysConfig(TEST_ENV)
    expect(c.baseUrl).toBe('https://api.test.bictorys.com')
    expect(BICTORYS_BASE_URLS.live).toBe('https://api.bictorys.com')
    expect(c.providerMode).toBe('test')
    for (const shown of [JSON.stringify(c), String(c), inspect(c)]) {
      for (const secret of [PUBLIC, SECRET, HOOK]) expect(shown).not.toContain(secret)
    }
    expect(bictorysEnvNames()).toContain('BICTORYS_LIVE_WEBHOOK_SECRET')
  })

  it('names only the payment methods confirmed for the account — never Free Money, never a guess', () => {
    expect(confirmedPaymentMethods({})).toEqual([])
    expect(confirmedPaymentMethods({ BICTORYS_PAYMENT_METHODS: 'card, WAVE ,orange_money' })).toEqual(['wave', 'orange_money', 'card'])
    expect(confirmedPaymentMethods({ BICTORYS_PAYMENT_METHODS: 'wave,free_money' })).toEqual([])
    expect(confirmedPaymentMethods({ BICTORYS_PAYMENT_METHODS: 'wave,wave' })).toEqual([])
  })

  it('returns the browser to the canonical site in production, with our own reference', () => {
    const prod = bictorysReturnUrls(REF, { VERCEL_ENV: 'production', BICTORYS_CALLBACK_BASE_URL: 'https://evil.example' })
    expect(prod.successUrl).toBe(`https://www.xpclient-academy.com/payment/success?ref=${REF}`)
    expect(prod.errorUrl).toBe(`https://www.xpclient-academy.com/payment/cancel?ref=${REF}`)
    expect(bictorysReturnUrls(REF, { BICTORYS_CALLBACK_BASE_URL: 'https://sandbox.example/' }).successUrl)
      .toBe(`https://sandbox.example/payment/success?ref=${REF}`)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('CX-BICTORYS-02 · availability: processing never depends on the sales switch', () => {
  it('processing needs the credentials, live in production, and never live elsewhere', () => {
    expect(bictorysProcessingAvailability({}).available).toBe(false)
    expect(bictorysProcessingAvailability(TEST_ENV).available).toBe(true)
    expect(bictorysProcessingAvailability({ ...TEST_ENV, VERCEL_ENV: 'production' }).available).toBe(false)
    expect(bictorysProcessingAvailability(LIVE_PROD).available).toBe(true)
    expect(bictorysProcessingAvailability({ ...LIVE_PROD, VERCEL_ENV: 'preview' }).available).toBe(false)
  })

  it('checkout needs exactly true, the production approval, and an audience', () => {
    const open = { ...TEST_ENV, BICTORYS_CHECKOUT_ENABLED: 'true', BICTORYS_CHECKOUT_AUDIENCE: 'public' }
    expect(bictorysCheckoutAvailability(open).available).toBe(true)
    for (const v of ['TRUE', '1', 'yes', '']) {
      expect(bictorysCheckoutAvailability({ ...open, BICTORYS_CHECKOUT_ENABLED: v }).available, v).toBe(false)
    }
    expect(bictorysCheckoutAvailability({ ...open, BICTORYS_CHECKOUT_AUDIENCE: undefined }).available).toBe(false)
    const prod = { ...LIVE_PROD, BICTORYS_CHECKOUT_ENABLED: 'true', BICTORYS_CHECKOUT_AUDIENCE: 'public' }
    expect(bictorysCheckoutAvailability(prod).available).toBe(false)
    expect(bictorysCheckoutAvailability({ ...prod, BICTORYS_ALLOW_PRODUCTION: 'true' }).available).toBe(true)
    // Closing sales never stops settlement.
    expect(bictorysProcessingAvailability({ ...prod, BICTORYS_CHECKOUT_ENABLED: 'false' }).available).toBe(true)
  })

  it('a pilot admits only its listed users, and an anonymous visitor never', () => {
    const pilot = { ...TEST_ENV, BICTORYS_CHECKOUT_ENABLED: 'true', BICTORYS_CHECKOUT_AUDIENCE: 'pilot', BICTORYS_PILOT_USER_IDS: A }
    expect(bictorysCheckoutAvailabilityFor(A, pilot).available).toBe(true)
    expect(bictorysCheckoutAvailabilityFor('10000000-0000-4000-8000-00000000000b', pilot).available).toBe(false)
    expect(bictorysCheckoutAvailabilityFor(null, pilot).available).toBe(false)
  })

  it('Bictorys settings never open PayTech checkout', () => {
    const open = { ...TEST_ENV, BICTORYS_CHECKOUT_ENABLED: 'true', BICTORYS_CHECKOUT_AUDIENCE: 'public' }
    expect(paytechCheckoutAvailability(open).available).toBe(false)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('CX-BICTORYS-02 · opening a hosted checkout (SIMULATED answers)', () => {
  const input = { amount: 9900, reference: REF, successUrl: 'https://x.test/s', errorUrl: 'https://x.test/e' }
  const ok = { type: 'CheckoutLinkObject', chargeId: TX, link: 'https://pay.test.bictorys.com/payment/v1/checkout?charge_id=abc', opToken: 'op-token-harness' }

  it('POSTs the documented body to /pay/v1/charges with the PUBLIC key, and no payment_type', async () => {
    const f = fakeFetch(202, ok)
    const charge = await createHostedCharge(input, { env: TEST_ENV, fetchImpl: f.impl })
    expect(charge).toEqual({ chargeId: TX, redirectUrl: ok.link, providerMode: 'test' })
    expect(f.calls).toHaveLength(1)
    expect(f.calls[0].url).toBe('https://api.test.bictorys.com/pay/v1/charges')
    expect(f.calls[0].method).toBe('POST')
    expect(f.calls[0].headers['X-API-Key']).toBe(PUBLIC)
    expect(f.calls[0].body).toEqual({
      amount: 9900, currency: 'XOF', country: 'SN', paymentReference: REF, merchantReference: REF,
      successRedirectUrl: 'https://x.test/s', errorRedirectUrl: 'https://x.test/e',
    })
  })

  it('refuses a bad amount, reference or return URL before any request', async () => {
    const f = fakeFetch(202, ok)
    for (const bad of [{ amount: 99 }, { amount: 100.5 }, { reference: 'x' }, { successUrl: 'http://x.test/s' }]) {
      await expect(createHostedCharge({ ...input, ...bad }, { env: TEST_ENV, fetchImpl: f.impl })).rejects.toMatchObject({ reason: 'invalid_input' })
    }
    await expect(createHostedCharge(input, { env: {}, fetchImpl: f.impl })).rejects.toMatchObject({ reason: 'config_invalid' })
    expect(f.calls).toHaveLength(0)
  })

  it('replays the sandbox answer: 202, a charge id and a link', async () => {
    const f = fakeFetch(SANDBOX.hostedCharge.status, SANDBOX.hostedCharge.body)
    const c = await createHostedCharge(input, { env: TEST_ENV, fetchImpl: f.impl })
    expect(c.chargeId).toBe(SANDBOX.hostedCharge.body.chargeId)
    expect(c.redirectUrl).toBe(SANDBOX.hostedCharge.body.link)
  })

  it('refuses an answer without a usable charge id and Bictorys payment link', async () => {
    const cases: unknown[] = [
      { transactionId: TX, redirectUrl: ok.link, merchantReference: REF },  // the 201 shape of a charge we never make
      { ...ok, link: 'https://evil.example/pay' },
      { ...ok, link: 'http://pay.bictorys.com/pay' },
      { ...ok, link: 'https://bictorys.com.evil.example/pay' },
      { ...ok, chargeId: 'not-a-uuid' },
    ]
    for (const body of cases) {
      const f = fakeFetch(201, body)
      await expect(createHostedCharge(input, { env: TEST_ENV, fetchImpl: f.impl }), JSON.stringify(body))
        .rejects.toMatchObject({ reason: 'unexpected_response' })
    }
  })

  it('maps transport failures to reasons, and no error carries a key', async () => {
    const failures: [typeof fetch, string][] = [
      [fakeFetch(401, { message: 'Wrong API key' }).impl, 'http_error'],
      [fakeFetch(201, '<html>', { 'content-type': 'text/html' }).impl, 'non_json_response'],
      [fakeFetch(201, '{not json').impl, 'malformed_json'],
      [throwing('TimeoutError'), 'timeout'],
      [throwing('TypeError'), 'network_error'],
    ]
    for (const [impl, reason] of failures) {
      const err = await createHostedCharge(input, { env: TEST_ENV, fetchImpl: impl }).catch(e => e)
      expect(err).toBeInstanceOf(BictorysApiError)
      expect(err.reason).toBe(reason)
      for (const secret of [PUBLIC, SECRET, HOOK]) expect(String(err.message)).not.toContain(secret)
    }
  })

  it('only https pages on bictorys.com and its subdomains are payment links', () => {
    expect(isValidBictorysRedirectUrl('https://bictorys.com/p')).toBe(true)
    expect(isValidBictorysRedirectUrl('https://checkout.bictorys.com/p')).toBe(true)
    for (const bad of ['https://evilbictorys.com/p', 'https://user:pw@checkout.bictorys.com/p', 'https://checkout.bictorys.com:8443/p', 'javascript:alert(1)']) {
      expect(isValidBictorysRedirectUrl(bad), bad).toBe(false)
    }
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('CX-BICTORYS-02 · the authoritative status read', () => {
  const NOW = Date.parse('2026-12-22T12:00:00Z')
  const HOUR = 60 * 60 * 1000
  const target = { reference: REF, openedAt: new Date(NOW - HOUR).toISOString() }
  const old = { reference: REF, openedAt: new Date(NOW - 2.5 * HOUR).toISOString() }
  const tx = (over: Record<string, unknown> = {}) => ({
    id: TX, type: 'payment', status: 'succeeded', amount: 9900, currency: 'XOF', merchantReference: REF, paymentReference: REF, ...over,
  })
  const ask = (body: unknown, o: { contract?: BictorysSettlementContract | null; status?: number; target?: typeof target } = {}) => {
    const f = fakeFetch(o.status ?? 200, body)
    return { f, run: confirmBictorysStatus(o.target ?? target, { env: TEST_ENV, fetchImpl: f.impl, now: NOW, ...('contract' in o ? { contract: o.contract } : {}) }) }
  }

  it('makes NO request when no contract is in force', async () => {
    const { f, run } = ask([tx()], { contract: null })
    expect(await run).toMatchObject({ outcome: 'unknown', reason: 'contract_unconfirmed' })
    expect(f.calls).toHaveLength(0)
  })

  it('asks for every transaction carrying our reference, with the SECRET key', async () => {
    const { f, run } = ask([tx()])
    expect(await run).toEqual({ outcome: 'paid', reason: null, amount: 9900, currency: 'XOF', shape: null })
    expect(f.calls[0].url).toBe(`https://api.test.bictorys.com/pay/v1/transactions?payment_reference=${REF}&page_size=50`)
    expect(f.calls[0].method).toBe('GET')
    expect(f.calls[0].headers['X-API-Key']).toBe(SECRET)
  })

  it('reads the recorded sandbox answers: the gross price is `amount`; a cancelled mobile payment says failed', async () => {
    for (const [name, outcome] of [['cardSucceeded', 'paid'], ['cardChallenge', 'paid'], ['waveSucceeded', 'paid'], ['cardFailed', 'failed'], ['mobileCancelled', 'failed']] as const) {
      const recorded = SANDBOX.transactions[name]
      const r = await ask([recorded], { target: { ...old, reference: recorded.merchantReference } }).run
      expect(r.outcome, name).toBe(outcome)
      if (outcome === 'paid') {
        expect(r.amount, name).toBe(SANDBOX.charged[name])
        expect(recorded.merchantFees, 'fees are beside the amount, not taken from it').toBeGreaterThan(0)
      }
    }
    expect((await ask(SANDBOX.pendingMobileListedAs).run).outcome).toBe('pending')
  })

  it('nothing closes while the link or a late mobile payment may still be paid; then a decline is failed, and silence expired', async () => {
    for (const status of ['failed', 'cancelled']) {
      expect((await ask([tx({ status })]).run).outcome, status).toBe('pending')
      expect((await ask([tx({ status })], { target: old }).run).outcome, status).toBe(status)
    }
    expect((await ask([tx({ status: 'cancelled' }), tx({ status: 'failed' })], { target: old }).run).outcome).toBe('failed')
    for (const status of ['pending', 'processing']) {
      expect((await ask([tx({ status: 'failed' }), tx({ status })], { target: old }).run).outcome, status).toBe('pending')
    }
    const almost = { ...old, openedAt: new Date(NOW - 2.5 * HOUR + 1000).toISOString() }
    for (const [at, empty, declined] of [[target, 'pending', 'pending'], [almost, 'pending', 'pending'], [old, 'expired', 'failed']] as const) {
      expect((await ask([], { target: at }).run).outcome).toBe(empty)
      expect((await ask([tx({ status: 'failed' })], { target: at }).run).outcome).toBe(declined)
    }
  })

  it('a link is offered again for 28 minutes: it works for 30', () => {
    const at = (min: number) => bictorysLinkResumable(new Date(NOW - min * 60_000).toISOString(), NOW)
    expect([at(0), at(27.9), at(28), at(31)]).toEqual([true, true, false, false])
    expect(bictorysLinkResumable('', NOW)).toBe(false)
  })

  it('a decline followed by a payment on the same link is paid, once', async () => {
    expect(await ask([tx(), tx({ status: 'failed' })]).run).toMatchObject({ outcome: 'paid', amount: 9900 })
  })

  it('two payments on one link are reported at their total, so they cannot match the price', async () => {
    expect(await ask([tx(), tx()]).run).toMatchObject({ outcome: 'paid', amount: 19800 })
    expect(await ask([tx(), tx({ currency: 'EUR' })]).run).toMatchObject({ outcome: 'paid', currency: 'EUR' })
  })

  it('only a payment is money received: a refund, a payout or a kind it does not name is left to a person', async () => {
    for (const type of ['refund', 'payout', 'transfer', 'settlement', 'Payment', null, undefined]) {
      for (const list of [[tx({ type })], [tx(), tx({ type })], [tx({ type, status: 'failed' }), tx()]]) {
        const r = await ask(list).run
        expect(r, String(type)).toMatchObject({ outcome: 'unknown', reason: 'status_unrecognised', amount: null })
      }
    }
    for (const recorded of Object.values(SANDBOX.transactions)) expect((recorded as { type: string }).type).toBe(CONTRACT.paymentType)
  })

  it('never maps authorized or reversed, and reports an unknown word by shape only', async () => {
    for (const status of ['authorized', 'reversed', 'expiré', 'refunded']) {
      const r = await ask([tx({ status, customerObject: { phone: '+221770000000' } })]).run
      expect(r.outcome, status).toBe('unknown')
      expect(r.reason).toBe('status_unrecognised')
      expect(JSON.stringify(r.shape)).not.toContain('+221770000000')
    }
    expect((await ask([tx({ status: 'failed' }), tx({ status: 'authorized' })], { target: old }).run).reason).toBe('status_unrecognised')
  })

  it('refuses another order reference, an unreadable payment, a full page, and transport failures', async () => {
    expect((await ask([tx(), tx({ merchantReference: 'SCX-OTHER' })]).run).reason).toBe('reference_mismatch')
    expect((await ask([tx({ merchantReference: null })]).run).reason).toBe('reference_mismatch')
    // An unreadable entry is never skipped, alone or beside a payment.
    for (const odd of [null, {}, 'x', { type: null, status: 'succeeded' }]) {
      expect((await ask([odd]).run).reason).toBe('reference_mismatch')
      expect((await ask([tx(), odd]).run).reason).toBe('reference_mismatch')
    }
    expect((await ask([tx(), tx({ type: 'refund', merchantReference: 'SCX-OTHER' })]).run).reason).toBe('reference_mismatch')
    expect((await ask([tx(), tx({ type: 'refund', merchantReference: null })]).run).reason).toBe('status_unrecognised')
    for (const over of [{ amount: undefined }, { amount: -5 }, { currency: null }]) {
      expect((await ask([tx(over)]).run).reason).toBe('amount_unreadable')
    }
    expect((await ask([tx({ status: null })]).run).reason).toBe('status_missing')
    expect((await ask(tx()).run).reason).toBe('malformed_json')
    expect((await ask(Array.from({ length: 50 }, () => tx({ status: 'failed' }))).run).reason).toBe('too_many_transactions')
    expect((await ask({ message: 'not found' }, { status: 404 }).run).reason).toBe('http_error')
    expect(await confirmBictorysStatus(target, { env: TEST_ENV, fetchImpl: throwing('TimeoutError') })).toMatchObject({ reason: 'timeout' })
    const f = fakeFetch(200, [tx()])
    for (const bad of [{ ...target, reference: 'x&y=1' }, { ...target, openedAt: 'never' }]) {
      expect(await confirmBictorysStatus(bad, { env: TEST_ENV, fetchImpl: f.impl })).toMatchObject({ reason: 'invalid_target' })
    }
    expect(f.calls).toHaveLength(0)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('CX-BICTORYS-02 · the settlement contract', () => {
  it('is in force, valid, and cites the sandbox run', () => {
    expect(CONTRACT.confirmedBy).toMatch(/sandbox/i)
    expect(bictorysContractProblems(CONTRACT)).toEqual([])
  })

  it('refuses to map authorized or reversed, overlapping words, and bad paths', () => {
    const c = CONTRACT
    expect(bictorysContractProblems({ ...c, paid: ['succeeded', 'authorized'] }).join()).toMatch(/authorized/)
    expect(bictorysContractProblems({ ...c, failed: ['failed', 'reversed'] }).join()).toMatch(/reversed/)
    expect(bictorysContractProblems({ ...c, pending: ['succeeded'] }).join()).toMatch(/both paid and pending/)
    expect(bictorysContractProblems({ ...c, grossAmountPaths: [] }).join()).toMatch(/grossAmountPaths/)
    expect(bictorysContractProblems({ ...c, statusPath: 'a..b' }).join()).toMatch(/statusPath/)
    expect(bictorysContractProblems({ ...c, typePath: '' }).join()).toMatch(/typePath/)
    expect(bictorysContractProblems({ ...c, paymentType: 'Payment!' }).join()).toMatch(/paymentType/)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('CX-BICTORYS-02 · webhook authentication and parsing', () => {
  it('accepts only the exact secret, in constant time', () => {
    expect(webhookSecretMatches(HOOK, HOOK)).toBe(true)
    for (const bad of [null, '', `${HOOK}x`, HOOK.slice(1), 'x'.repeat(600)]) {
      expect(webhookSecretMatches(bad as string | null, HOOK), String(bad).slice(0, 8)).toBe(false)
    }
    expect(read('lib/payments/bictorys/webhook.ts')).toMatch(/timingSafeEqual\(sha256\(presented\), sha256\(expected\)\)/)
  })

  it('reads the transaction id, our reference, the currency and the claimed status as a hint only', () => {
    const body = JSON.stringify({ id: TX, status: 'succeeded', merchantReference: ` ${REF} `, currency: 'xof', amount: 1 })
    expect(parseBictorysNotification(body)).toEqual({ transactionId: TX, reference: REF, referencesDisagree: false, currency: 'XOF', hint: 'paid', notAPayment: false })
    expect(parseBictorysNotification(JSON.stringify({ id: TX, type: 'refund', status: 'succeeded', merchantReference: REF }))).toMatchObject({ hint: null, notAPayment: true })
    expect(parseBictorysNotification(JSON.stringify({ id: TX, status: 'cancelled', paymentReference: REF }))?.hint).toBe('cancelled')
    expect(parseBictorysNotification(JSON.stringify({ id: TX, status: 'pending', merchantReference: REF }))?.hint).toBeNull()
    for (const bad of ['{', '[]', '"x"', JSON.stringify({ status: 'succeeded' }), JSON.stringify({ id: 'abc', merchantReference: REF }), JSON.stringify({ id: TX, status: 'succeeded' })]) {
      expect(parseBictorysNotification(bad), bad).toBeNull()
    }
  })

  it('reads the notification Bictorys itself delivered in the sandbox', () => {
    const n = parseBictorysNotification(JSON.stringify(SANDBOX.webhook.body))
    expect(n).toEqual({ transactionId: SANDBOX.webhook.body.id, reference: 'SCX-SANDBOX-0006', referencesDisagree: false, currency: 'XOF', hint: 'paid', notAPayment: false })
    expect(SANDBOX.webhook.headers).toContain(BICTORYS_WEBHOOK_SECRET_HEADER)
    expect(SANDBOX.webhook.headers).not.toContain('x-webhook-signature')
  })

  it('fingerprints exactly what was delivered, keyed with the secret', () => {
    const a = bictorysNotificationFingerprint('{"id":1}', HOOK)
    expect(a).toBe(bictorysNotificationFingerprint('{"id":1}', HOOK))
    expect(a).not.toBe(bictorysNotificationFingerprint('{"id":2}', HOOK))
    expect(a).not.toBe(bictorysNotificationFingerprint('{"id":1}', `${HOOK}2`))
    expect(a).toMatch(/^[0-9a-f]{64}$/)
  })

  it('the route checks the secret before any database access, and settles only through the API re-read', () => {
    const route = stripComments(read('app/api/payments/bictorys/webhook/route.ts'))
    const secret = route.indexOf('webhookSecretMatches(')
    expect(secret).toBeGreaterThan(-1)
    expect(secret).toBeLessThan(route.indexOf('paymentDatabaseAuthority()'))
    expect(secret).toBeLessThan(route.indexOf("from('payments')"))
    expect(route).toMatch(/reconcileBictorysPayment\(payment/)
    expect(route).not.toMatch(/completeVerifiedPayment|recordTerminalFailure\(|complete_payment/)
    expect(route).toMatch(/export async function GET\(\)[\s\S]*status: 405/)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('CX-BICTORYS-02 · the deploy gate, Bictorys section', () => {
  const MAILER = { RESEND_API_KEY: 're_harness', EMAIL_FROM: 'noreply@xpclient-academy.com' }
  function gate(env: Record<string, string>) {
    const clean: Record<string, string> = {}
    for (const [k, v] of Object.entries(process.env)) {
      if (v !== undefined && !/^(PAYTECH|PAYDUNYA|BICTORYS|CRON_SECRET|VERCEL_ENV|NEXT_PUBLIC_SUPABASE|RESEND|EMAIL_)/.test(k)) clean[k] = v
    }
    const cwd = mkdtempSync(join(tmpdir(), 'cx-bictorys-02-gate-'))
    const r = spawnSync(process.execPath, [join(ROOT, 'scripts/security/verify-prod-config.mjs')], { cwd, env: { ...clean, ...env }, encoding: 'utf8' })
    rmSync(cwd, { recursive: true, force: true })
    return { code: r.status, out: `${r.stdout}\n${r.stderr}` }
  }
  const PROD = { ...MAILER, ...LIVE_PROD, CRON_SECRET: 'cron-harness-0123456789' }

  it('passes an unconfigured deployment, a sandbox, and a correct production', () => {
    expect(gate({ VERCEL_ENV: 'preview' }).out).toMatch(/Bictorys not configured/)
    const sandbox = gate({ VERCEL_ENV: 'preview', ...TEST_ENV, BICTORYS_CHECKOUT_ENABLED: 'true', BICTORYS_CHECKOUT_AUDIENCE: 'public' })
    expect(sandbox.code, sandbox.out).toBe(0)
    expect(sandbox.out).toMatch(/Bictorys configuration verified: mode='test' for a non-production deployment, checkout enabled for the public/)
    const prod = gate(PROD)
    expect(prod.code, prod.out).toBe(0)
    expect(prod.out).toMatch(/mode='live' for production, checkout disabled/)
  })

  it('refuses mode/environment crossings, leaks, a missing sweep secret and short secrets', () => {
    const refused: Record<string, string>[] = [
      { ...PROD, BICTORYS_MODE: 'test', ...TEST_ENV },
      { ...PROD, BICTORYS_TEST_PUBLIC_KEY: 'x' },
      { ...PROD, CRON_SECRET: '' },
      { ...PROD, BICTORYS_CALLBACK_BASE_URL: 'https://x.vercel.app' },
      { VERCEL_ENV: 'preview', ...TEST_ENV, BICTORYS_LIVE_SECRET_KEY: 'x' },
      { VERCEL_ENV: 'preview', BICTORYS_MODE: 'live' },
      { VERCEL_ENV: 'preview', BICTORYS_ALLOW_PRODUCTION: 'true' },
      { VERCEL_ENV: 'preview', NEXT_PUBLIC_BICTORYS_KEY: 'x' },
      { VERCEL_ENV: 'preview', ...TEST_ENV, BICTORYS_TEST_WEBHOOK_SECRET: 'short' },
      { VERCEL_ENV: 'preview', ...TEST_ENV, BICTORYS_CHECKOUT_ENABLED: 'true' },
      { VERCEL_ENV: 'preview', ...TEST_ENV, BICTORYS_CALLBACK_BASE_URL: 'https://www.xpclient-academy.com' },
    ]
    for (const env of refused) {
      const g = gate(env)
      expect(g.code, JSON.stringify(Object.keys(env))).toBe(1)
      expect(g.out).toMatch(/BICTORYS_CONFIG\] DEPLOYMENT BLOCKED/)
      for (const secret of [PUBLIC, SECRET, HOOK, 'public-live-harness', 'secret-live-harness']) expect(g.out).not.toContain(secret)
    }
  })

  it('refuses Free Money and unknown methods, and accepts the confirmed ones', () => {
    expect(gate({ VERCEL_ENV: 'preview', BICTORYS_PAYMENT_METHODS: 'wave,free_money' }).out).toMatch(/Free Money/)
    expect(gate({ VERCEL_ENV: 'preview', BICTORYS_PAYMENT_METHODS: 'wave,paypal' }).code).toBe(1)
    expect(gate({ VERCEL_ENV: 'preview', BICTORYS_PAYMENT_METHODS: 'wave,orange_money,card' }).code).toBe(0)
  })
}, 60_000)

// ═══════════════════════════════════════════════════════════════════════════
describe('CX-BICTORYS-02 · no new PayTech checkout from any page', () => {
  function sourceFiles(dir: string): string[] {
    const out: string[] = []
    for (const name of readdirSync(join(ROOT, dir))) {
      const p = join(ROOT, dir, name)
      if (statSync(p).isDirectory()) out.push(...sourceFiles(relative(ROOT, p)))
      else if (/\.(ts|tsx)$/.test(name)) out.push(relative(ROOT, p).replace(/\\/g, '/'))
    }
    return out
  }
  const CUSTOMER_PAGES = [
    'app/(public)/courses/[slug]/page.tsx', 'app/(public)/packs/[code]/page.tsx',
    'app/(platform)/checkout/page.tsx', 'app/(platform)/checkout/PackCheckout.tsx',
    'app/payment/cancel/page.tsx', 'app/payment/success/page.tsx',
  ]

  it('every purchase entry point asks Bictorys availability, never PayTech', () => {
    for (const f of CUSTOMER_PAGES.slice(0, 5)) {
      const src = stripComments(read(f))
      expect(src, f).toMatch(/bictorysCheckoutAvailabilityFor\(/)
      expect(src, f).not.toMatch(/paytechCheckoutAvailability/)
    }
  })

  it('nothing renders the PayTech button or calls the PayTech checkout action, apart from that legacy pair', () => {
    const files = [...sourceFiles('app'), ...sourceFiles('components')]
      .filter(f => f !== 'components/payment/PaytechCheckoutButton.tsx' && f !== 'app/actions/paytech-checkout.ts')
    const offenders = files.filter(f => /PaytechCheckoutButton|startPaytech(Pack)?Checkout|actions\/paytech-checkout/.test(stripComments(read(f))))
    expect(offenders).toEqual([])
    for (const panel of ['components/payment/CourseCheckoutPanel.tsx', 'components/payment/PackCheckoutPanel.tsx']) {
      expect(read(panel)).toMatch(/import CheckoutButton/)
    }
  })

  it('the button navigates only to bictorys.com or this site', () => {
    const btn = stripComments(read('components/payment/CheckoutButton.tsx'))
    expect(btn).toMatch(/host === 'bictorys\.com' \|\| host\.endsWith\('\.bictorys\.com'\)/)
    expect(btn).not.toMatch(/paytech/i)
  })

  it('no customer-facing page names PayTech any more', () => {
    for (const f of CUSTOMER_PAGES) expect(stripComments(read(f)), f).not.toMatch(/PayTech/)
  })
})
