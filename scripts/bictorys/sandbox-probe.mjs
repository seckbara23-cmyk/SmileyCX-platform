#!/usr/bin/env node
/**
 * Bictorys SANDBOX probe — CX-BICTORYS-02.
 *
 * Talks to the Bictorys TEST environment only (https://api.test.bictorys.com).
 * It reads credentials from a local secrets file passed with --env-file, and
 * never prints a credential: every value read from that file is redacted from
 * anything this script writes.
 *
 * Usage (from the repository root):
 *   node scripts/bictorys/sandbox-probe.mjs --env-file <path> check
 *       Which variables are present (names and lengths only).
 *   node scripts/bictorys/sandbox-probe.mjs --env-file <path> gen-webhook-secret
 *       Writes a random BICTORYS_TEST_WEBHOOK_SECRET into the file if it is empty.
 *   node scripts/bictorys/sandbox-probe.mjs --env-file <path> auth
 *       Authentication check: asks for a transaction that cannot exist with each
 *       key. 400 or 404 = the key was accepted; 401/403 = refused. The public key
 *       is expected to be refused: it only opens charges.
 *   node scripts/bictorys/sandbox-probe.mjs --env-file <path> charge [--amount 100] [--key public|secret] [--out <dir>]
 *       Opens ONE sandbox hosted checkout and prints its id and payment link.
 *   node scripts/bictorys/sandbox-probe.mjs --env-file <path> tx <transactionId> [--key secret|public] [--out <dir>]
 *       Reads a sandbox transaction: status, amounts, currency and references,
 *       and writes a redacted fixture to --out.
 *
 * Refuses unless BICTORYS_MODE=test in the file. Never contacts the live API.
 */
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { randomBytes, randomUUID } from 'node:crypto'
import { join } from 'node:path'

const TEST_BASE_URL = 'https://api.test.bictorys.com'
const TIMEOUT_MS = 15_000
const NAMES = ['BICTORYS_MODE', 'BICTORYS_TEST_PUBLIC_KEY', 'BICTORYS_TEST_SECRET_KEY', 'BICTORYS_TEST_WEBHOOK_SECRET']
/** Customer data never goes into a fixture. */
const PERSONAL_KEYS = /^(customerObject|customer|name|phone|email|customerId|cashier|originIp|deviceId)$/i

function fail(message) {
  process.stderr.write(`✗ ${message}\n`)
  process.exit(1)
}

function parseArgs(argv) {
  const args = { flags: {}, positional: [] }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a.startsWith('--')) {
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) { args.flags[a.slice(2)] = true } else { args.flags[a.slice(2)] = next; i++ }
    } else {
      args.positional.push(a)
    }
  }
  return args
}

function readEnvFile(path) {
  let text
  try { text = readFileSync(path, 'utf8') } catch { fail(`cannot read the secrets file given with --env-file`) }
  const env = {}
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*)\s*$/.exec(line)
    if (!m) continue
    let v = m[2]
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    env[m[1]] = v.trim()
  }
  return { env, text }
}

/** Redact every secret value from any text this script prints or writes. */
function makeRedactor(env) {
  const secrets = Object.entries(env)
    .filter(([k, v]) => k !== 'BICTORYS_MODE' && typeof v === 'string' && v.length >= 6)
    .map(([, v]) => v)
    .sort((a, b) => b.length - a.length)
  return text => secrets.reduce((t, s) => t.split(s).join('[redacted]'), String(text))
}

function keyFor(env, which) {
  const name = which === 'secret' ? 'BICTORYS_TEST_SECRET_KEY' : 'BICTORYS_TEST_PUBLIC_KEY'
  const v = env[name]
  if (!v) fail(`${name} is empty in the secrets file`)
  return { name, value: v }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

async function call(method, path, key, body) {
  const res = await fetch(`${TEST_BASE_URL}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'X-API-Key': key },
    ...(body ? { body: JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* not JSON */ }
  return { status: res.status, contentType: res.headers.get('content-type'), text, json }
}

/** Dotted key paths of a JSON value — the shape, never the values. */
function shapeOf(v, prefix = '', out = []) {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const k of Object.keys(v)) shapeOf(v[k], prefix ? `${prefix}.${k}` : k, out)
  } else if (Array.isArray(v)) {
    out.push(`${prefix}[]`)
  } else {
    out.push(`${prefix}:${v === null ? 'null' : typeof v}`)
  }
  return out
}

function redactPersonal(v) {
  if (Array.isArray(v)) return v.map(redactPersonal)
  if (v && typeof v === 'object') {
    const out = {}
    for (const [k, x] of Object.entries(v)) out[k] = PERSONAL_KEYS.test(k) ? '[personal-redacted]' : redactPersonal(x)
    return out
  }
  return v
}

function errorSummary(r, redact) {
  const msg = r.json && (r.json.message ?? r.json.error ?? r.json.details ?? r.json.code)
  return redact(typeof msg === 'string' ? msg.slice(0, 200) : JSON.stringify(msg ?? r.text.slice(0, 200)))
}

function mintSandboxReference() {
  return `SCX-SBX-${Date.now().toString(36).toUpperCase()}-${randomBytes(4).toString('hex').toUpperCase()}`
}

async function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2))
  const command = positional[0]
  if (typeof flags['env-file'] !== 'string') fail('pass the secrets file with --env-file <path>')
  const envPath = flags['env-file']
  const { env, text } = readEnvFile(envPath)
  const redact = makeRedactor(env)
  const say = s => process.stdout.write(`${redact(s)}\n`)

  if (command === 'gen-webhook-secret') {
    if (env.BICTORYS_TEST_WEBHOOK_SECRET) { say('• BICTORYS_TEST_WEBHOOK_SECRET is already set; left unchanged.'); return }
    const secret = randomBytes(36).toString('base64url')
    const line = `BICTORYS_TEST_WEBHOOK_SECRET=${secret}`
    const updated = /^\s*BICTORYS_TEST_WEBHOOK_SECRET\s*=.*$/m.test(text)
      ? text.replace(/^\s*BICTORYS_TEST_WEBHOOK_SECRET\s*=.*$/m, line)
      : `${text.replace(/\s*$/, '')}\n${line}\n`
    writeFileSync(envPath, updated, 'utf8')
    say(`✓ BICTORYS_TEST_WEBHOOK_SECRET written to the secrets file (${secret.length} characters). Not printed.`)
    return
  }

  if (command === 'check') {
    for (const n of NAMES) say(`${n.padEnd(30)} ${env[n] ? `set (${env[n].length} chars)` : 'MISSING'}`)
    const live = Object.keys(env).filter(k => k.startsWith('BICTORYS_LIVE_') && env[k])
    if (live.length) say(`⚠ live variables are present in this file (${live.join(', ')}). Keep live keys out of the sandbox file.`)
    return
  }

  if ((env.BICTORYS_MODE ?? '').trim() !== 'test') fail("BICTORYS_MODE must be exactly 'test' in the sandbox file")

  if (command === 'auth') {
    const probeId = randomUUID()
    for (const which of ['secret', 'public']) {
      const name = which === 'secret' ? 'BICTORYS_TEST_SECRET_KEY' : 'BICTORYS_TEST_PUBLIC_KEY'
      if (!env[name]) { say(`${name}: not set, skipped`); continue }
      const r = await call('GET', `/pay/v1/transactions/${probeId}`, env[name])
      const verdict = r.status === 404 || r.status === 400 ? 'ACCEPTED (unknown transaction, as expected)'
        : r.status === 401 || r.status === 403 ? 'REFUSED'
        : r.status === 200 ? 'ACCEPTED (unexpected 200)'
        : 'UNCLEAR'
      say(`${name}: GET /pay/v1/transactions/<random-uuid> → HTTP ${r.status} · ${verdict} · ${errorSummary(r, redact)}`)
      await sleep(5_000)
    }
    return
  }

  if (command === 'charge') {
    const amount = Number(flags.amount ?? 100)
    if (!Number.isInteger(amount) || amount < 100 || amount > 5_000) fail('--amount must be a whole number of XOF between 100 and 5000')
    const key = keyFor(env, flags.key === 'secret' ? 'secret' : 'public')
    const reference = mintSandboxReference()
    const body = {
      amount,
      currency: 'XOF',
      country: 'SN',
      paymentReference: reference,
      merchantReference: reference,
      successRedirectUrl: 'https://example.com/xp-sandbox/success',
      errorRedirectUrl: 'https://example.com/xp-sandbox/error',
    }
    const r = await call('POST', '/pay/v1/charges', key.value, body)
    say(`POST /pay/v1/charges (hosted, no payment_type) with ${key.name} → HTTP ${r.status}`)
    say(`reference sent: ${reference} · amount sent: ${amount} XOF`)
    if (!r.json) { say(`non-JSON answer (${r.contentType ?? 'no content type'}): ${redact(r.text.slice(0, 200))}`); return }
    say(`response shape: ${shapeOf(r.json).join(', ')}`)
    if (r.status >= 400) { say(`error: ${errorSummary(r, redact)}`); return }
    const j = r.json
    for (const f of ['transactionId', 'chargeId', 'merchantReference', 'type']) if (j[f] !== undefined) say(`${f}: ${redact(j[f])}`)
    const link = j.redirectUrl ?? j.link
    if (typeof link === 'string') say(`payment link (sandbox): ${redact(link)}`)
    if (typeof flags.out === 'string') {
      mkdirSync(flags.out, { recursive: true })
      const file = join(flags.out, `charge-${reference}.json`)
      writeFileSync(file, redact(JSON.stringify({ request: { ...body }, status: r.status, response: redactPersonal(j) }, null, 2)))
      say(`saved: ${file}`)
    }
    return
  }

  if (command === 'tx') {
    const id = positional[1]
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id ?? '')) fail('tx needs a transaction id (UUID)')
    const key = keyFor(env, flags.key === 'public' ? 'public' : 'secret')
    const r = await call('GET', `/pay/v1/transactions/${id}`, key.value)
    say(`GET /pay/v1/transactions/{id} with ${key.name} → HTTP ${r.status}`)
    if (!r.json) { say(`non-JSON answer: ${redact(r.text.slice(0, 200))}`); return }
    say(`response shape: ${shapeOf(r.json).join(', ')}`)
    if (r.status >= 400) { say(`error: ${errorSummary(r, redact)}`); return }
    const j = r.json
    for (const f of ['status', 'type', 'amount', 'currency', 'merchantFees', 'customerFees', 'transactionFeeAmountHT',
      'transactionFeeAmountTax', 'settledAmount', 'settledCurrency', 'paymentReference', 'merchantReference',
      'pspName', 'paymentMeans', 'paymentChannel', 'orderType', 'timestamp']) {
      if (j[f] !== undefined) say(`${f}: ${redact(JSON.stringify(j[f]))}`)
    }
    if (typeof flags.out === 'string') {
      mkdirSync(flags.out, { recursive: true })
      const file = join(flags.out, `transaction-${id}.json`)
      writeFileSync(file, redact(JSON.stringify(redactPersonal(j), null, 2)))
      say(`saved (personal fields redacted): ${file}`)
    }
    return
  }

  fail('unknown command. Use: check | gen-webhook-secret | auth | charge | tx <transactionId>')
}

main().catch(err => {
  process.stderr.write(`✗ ${err?.name === 'TimeoutError' ? 'timeout' : 'request failed'}\n`)
  process.exit(1)
})
