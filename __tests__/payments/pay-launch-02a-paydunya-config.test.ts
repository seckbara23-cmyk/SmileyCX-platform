// @vitest-environment node
/**
 * PAY-LAUNCH-02A — the PayDunya TEST/LIVE configuration boundary.
 *
 * ── WHY THIS SLICE EXISTS BEFORE ANY PAYMENT CODE ─────────────────────────
 *
 * The costly failure in a payment integration is not a bug in the checkout
 * call. It is a deployment that charges real money while everyone believes it is
 * in test mode, or one that silently stops charging because a credential went
 * missing. Both are configuration failures. So the boundary is built — and
 * tested — before anything can take a payment.
 *
 * Two layers, deliberately different:
 *
 *   RUNTIME   `resolvePaydunyaConfig()` refuses to resolve at all unless the
 *             mode is exactly 'test' or 'live' AND all three credentials for
 *             THAT mode are present. Names are built from the mode, so test
 *             mode is structurally unable to read a LIVE variable.
 *
 *   DEPLOY    `verify-prod-config.mjs` refuses the BUILD when LIVE credentials
 *             are merely PRESENT outside live mode. Presence is the risk: a key
 *             in the environment is one dashboard edit away from charging real
 *             money, whatever the flag says today.
 *
 * Every environment here is a plain object passed in, so no test mutates the
 * real `process.env` and none can leak a value into a snapshot.
 *
 * This slice adds no PayDunya client, no route and no schema. The payment
 * feature flag stays off, and the final describe pins that.
 */
import { describe, it, expect, vi } from 'vitest'
import { readFileSync, readdirSync, existsSync } from 'fs'
import { join } from 'path'
import { execFileSync } from 'child_process'

// `server-only` has no resolvable module under vitest; the repository's other
// server-module suites shim it the same way. Its real effect — a build error if
// a client component imports this file — is asserted on the source text below.
vi.mock('server-only', () => ({}))

import {
  resolvePaydunyaConfig,
  paydunyaConfigError,
  describePaydunyaConfig,
  paydunyaEnvName,
  paydunyaEnvNames,
  paydunyaCredentialsPresent,
  PaydunyaConfigError,
  PAYDUNYA_MODES,
  type EnvLike,
} from '@/lib/payments/paydunya-config'

const ROOT = process.cwd()
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8')

/** Obvious non-secrets. No real credential appears in this file. */
const T = { master: 'test-master-xxx', priv: 'test-private-xxx', tok: 'test-token-xxx' }
const L = { master: 'live-master-xxx', priv: 'live-private-xxx', tok: 'live-token-xxx' }

const TEST_SET: EnvLike = {
  PAYDUNYA_TEST_MASTER_KEY:  T.master,
  PAYDUNYA_TEST_PRIVATE_KEY: T.priv,
  PAYDUNYA_TEST_TOKEN:       T.tok,
}
const LIVE_SET: EnvLike = {
  PAYDUNYA_LIVE_MASTER_KEY:  L.master,
  PAYDUNYA_LIVE_PRIVATE_KEY: L.priv,
  PAYDUNYA_LIVE_TOKEN:       L.tok,
}

// ═══════════════════════════════════════════════════════════════════════════
describe('PAY-LAUNCH-02A — the resolver fails closed', () => {
  it('1. a missing mode fails — there is deliberately no default', () => {
    for (const env of [{}, { ...TEST_SET }, { PAYDUNYA_MODE: '', ...TEST_SET }, { PAYDUNYA_MODE: '   ', ...TEST_SET }]) {
      expect(() => resolvePaydunyaConfig(env)).toThrow(PaydunyaConfigError)
      expect(paydunyaConfigError(env)).toMatch(/PAYDUNYA_MODE is not set/)
    }
  })

  it('2. an invalid mode fails, and near-misses are NOT interpreted', () => {
    for (const mode of ['TEST', 'Test', 'live ', ' test', 'sandbox', 'prod', 'production', 'true', '1', 'testing']) {
      const env = { PAYDUNYA_MODE: mode, ...TEST_SET, ...LIVE_SET }
      expect(() => resolvePaydunyaConfig(env), `accepted mode ${JSON.stringify(mode)}`)
        .toThrow(PaydunyaConfigError)
    }
    // Only these two, exactly.
    expect([...PAYDUNYA_MODES]).toEqual(['test', 'live'])
  })

  it('3. TEST mode with a complete TEST set resolves', () => {
    const cfg = resolvePaydunyaConfig({ PAYDUNYA_MODE: 'test', ...TEST_SET })
    expect(cfg.mode).toBe('test')
    expect(cfg.isLive).toBe(false)
    expect(cfg.masterKey).toBe(T.master)
    expect(cfg.privateKey).toBe(T.priv)
    expect(cfg.token).toBe(T.tok)
  })

  it('4. TEST mode with ANY missing TEST credential fails, naming the variable', () => {
    for (const drop of Object.keys(TEST_SET)) {
      const env: EnvLike = { PAYDUNYA_MODE: 'test', ...TEST_SET }
      delete env[drop]
      expect(() => resolvePaydunyaConfig(env), `resolved without ${drop}`).toThrow(PaydunyaConfigError)
      expect(paydunyaConfigError(env)).toContain(drop)
    }
    // A blank string is not a credential.
    for (const blank of ['', '   ']) {
      const env = { PAYDUNYA_MODE: 'test', ...TEST_SET, PAYDUNYA_TEST_TOKEN: blank }
      expect(() => resolvePaydunyaConfig(env)).toThrow(PaydunyaConfigError)
    }
  })

  it('5. TEST mode never reads a LIVE credential, even when one is present', () => {
    // Only LIVE values exist — test mode must NOT fall back to them.
    const onlyLive = { PAYDUNYA_MODE: 'test', ...LIVE_SET }
    expect(() => resolvePaydunyaConfig(onlyLive)).toThrow(PaydunyaConfigError)
    expect(paydunyaConfigError(onlyLive)).toContain('PAYDUNYA_TEST_MASTER_KEY')

    // Both sets exist — the resolved credentials must be the TEST ones.
    const both = resolvePaydunyaConfig({ PAYDUNYA_MODE: 'test', ...TEST_SET, ...LIVE_SET })
    expect(both.masterKey).toBe(T.master)
    expect(both.privateKey).toBe(T.priv)
    expect(both.token).toBe(T.tok)
    for (const live of Object.values(L)) {
      expect(JSON.stringify([both.masterKey, both.privateKey, both.token]),
        'a LIVE value reached a TEST resolution').not.toContain(live)
    }
  })

  it('5b. LIVE mode symmetrically never reads a TEST credential', () => {
    const onlyTest = { PAYDUNYA_MODE: 'live', ...TEST_SET }
    expect(() => resolvePaydunyaConfig(onlyTest)).toThrow(PaydunyaConfigError)
    const both = resolvePaydunyaConfig({ PAYDUNYA_MODE: 'live', ...TEST_SET, ...LIVE_SET })
    expect(both.masterKey).toBe(L.master)
    expect(both.isLive).toBe(true)
  })

  it('7/8. LIVE mode without a complete LIVE set fails, including partial sets', () => {
    expect(() => resolvePaydunyaConfig({ PAYDUNYA_MODE: 'live' })).toThrow(PaydunyaConfigError)
    for (const keep of Object.keys(LIVE_SET)) {
      const env: EnvLike = { PAYDUNYA_MODE: 'live', [keep]: LIVE_SET[keep] }
      expect(() => resolvePaydunyaConfig(env), `resolved with only ${keep}`).toThrow(PaydunyaConfigError)
    }
    for (const drop of Object.keys(LIVE_SET)) {
      const env: EnvLike = { PAYDUNYA_MODE: 'live', ...LIVE_SET }
      delete env[drop]
      expect(() => resolvePaydunyaConfig(env), `resolved without ${drop}`).toThrow(PaydunyaConfigError)
    }
  })

  it('names are derived from the mode, never hand-written', () => {
    expect(paydunyaEnvName('test', 'PRIVATE_KEY')).toBe('PAYDUNYA_TEST_PRIVATE_KEY')
    expect(paydunyaEnvName('live', 'MASTER_KEY')).toBe('PAYDUNYA_LIVE_MASTER_KEY')
    expect(paydunyaEnvNames().sort()).toEqual([
      'PAYDUNYA_LIVE_MASTER_KEY', 'PAYDUNYA_LIVE_PRIVATE_KEY', 'PAYDUNYA_LIVE_TOKEN',
      'PAYDUNYA_MODE',
      'PAYDUNYA_TEST_MASTER_KEY', 'PAYDUNYA_TEST_PRIVATE_KEY', 'PAYDUNYA_TEST_TOKEN',
    ])
    expect(paydunyaCredentialsPresent('test', { PAYDUNYA_MODE: 'test', ...TEST_SET })).toBe(3)
    expect(paydunyaCredentialsPresent('live', { PAYDUNYA_MODE: 'test', ...TEST_SET })).toBe(0)
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('PAY-LAUNCH-02A — a secret cannot leave by accident', () => {
  const cfg = () => resolvePaydunyaConfig({ PAYDUNYA_MODE: 'test', ...TEST_SET })

  it('the config redacts itself when logged, serialised or interpolated', () => {
    const c = cfg()
    expect(JSON.stringify(c)).not.toContain(T.priv)
    expect(JSON.stringify(c)).toContain('redacted')
    expect(String(c)).not.toContain(T.priv)
    expect(`${c}`).not.toContain(T.priv)
    expect(require('util').inspect(c)).not.toContain(T.priv)
  })

  it('no error message or diagnostic ever contains a value', () => {
    const envs: EnvLike[] = [
      {},
      { PAYDUNYA_MODE: 'nope', ...TEST_SET, ...LIVE_SET },
      { PAYDUNYA_MODE: 'test', PAYDUNYA_TEST_MASTER_KEY: T.master },
      { PAYDUNYA_MODE: 'live', ...LIVE_SET, PAYDUNYA_LIVE_TOKEN: undefined },
    ]
    for (const env of envs) {
      const msg = paydunyaConfigError(env) ?? ''
      const described = JSON.stringify(describePaydunyaConfig(env))
      for (const secret of [...Object.values(T), ...Object.values(L)]) {
        expect(msg, 'an error message leaked a value').not.toContain(secret)
        expect(described, 'a diagnostic leaked a value').not.toContain(secret)
      }
    }
  })

  it('describePaydunyaConfig reports presence only', () => {
    const d = describePaydunyaConfig({ PAYDUNYA_MODE: 'test', ...TEST_SET, ...LIVE_SET })
    expect(d).toEqual({ mode: 'test', valid: true, error: null, present: { test: 3, live: 3 } })
  })

  it('9. no PayDunya credential is exposed through NEXT_PUBLIC_', () => {
    // Source: nothing may read a public PayDunya variable.
    for (const f of ['lib/payments/paydunya-config.ts',
                     'scripts/security/verify-prod-config.mjs',
                     'scripts/security/check-bundle-secrets.mjs']) {
      expect(read(f), `${f} references a public PayDunya variable`)
        .not.toMatch(/NEXT_PUBLIC_[A-Z0-9_]*PAYDUNYA/)
    }
    // Repository-wide: no SHIPPED file may define or read one.
    //
    // `__tests__` is excluded on purpose — and only here. This suite names
    // `NEXT_PUBLIC_PAYDUNYA_TOKEN` once, in the negative case that proves the
    // deploy gate REJECTS it. Scanning itself would make this assertion
    // impossible to satisfy while that proof exists, so the scope is the code
    // that actually ships.
    let hits = ''
    try {
      hits = execFileSync('git', ['grep', '-lE', 'NEXT_PUBLIC_[A-Za-z0-9_]*PAYDUNYA',
        '--', 'app', 'components', 'lib', 'types', 'scripts', 'supabase', 'docs'],
        { cwd: ROOT, encoding: 'utf8' }).trim()
    } catch { hits = '' }   // git grep exits 1 when nothing matches
    expect(hits, `public PayDunya variable found in shipped code: ${hits}`).toBe('')

    // And the real environment must not have one either.
    expect(Object.keys(process.env).filter(k => k.startsWith('NEXT_PUBLIC_') && /PAYDUNYA/i.test(k)))
      .toEqual([])
  })

  it('10. the bundle scanner forbids every PayDunya variable', () => {
    const scanner = read('scripts/security/check-bundle-secrets.mjs')
    expect(scanner).toMatch(/PAYDUNYA_\(MODE\|TEST_\|LIVE_\)/)
    // Proof the pattern matches what it must, rather than merely existing.
    const re = /PAYDUNYA_(MODE|TEST_|LIVE_)/
    for (const name of paydunyaEnvNames()) expect(re.test(name), `scanner misses ${name}`).toBe(true)
  })

  it('the resolver is server-only by the repository mechanism', () => {
    const src = read('lib/payments/paydunya-config.ts')
    expect(src.startsWith("import 'server-only'")).toBe(true)
    // The CONFIG module itself still makes no network call. PAY-2D-1 put the
    // HTTP transport in a separate module precisely so this stays true: the
    // file that holds credentials does not also talk to the provider.
    expect(src).not.toMatch(/\bfetch\s*\(/)
    expect(src).not.toMatch(/paydunya\.com|https?:\/\//i)
    // The module must be the ONLY place a PayDunya ENVIRONMENT VARIABLE is
    // named. `git grep` searches TRACKED files only and this module was new, so
    // walk the filesystem instead — otherwise the assertion passes vacuously.
    //
    // PAY-2D-1 NARROWED the pattern from `PAYDUNYA_[A-Z]` to the actual
    // variable names. The old pattern matched any identifier with that prefix,
    // so the transport module's own constants (PAYDUNYA_HOST,
    // PAYDUNYA_TIMEOUT_MS, PAYDUNYA_STATUSES) tripped it — a false positive
    // that said nothing about credential handling. The property worth guarding
    // is unchanged and still enforced: no module other than this one may name
    // PAYDUNYA_MODE or a PAYDUNYA_TEST_*/PAYDUNYA_LIVE_* credential.
    const ENV_VAR_RE = /\bPAYDUNYA_(MODE|TEST_[A-Z_]+|LIVE_[A-Z_]+)\b/
    const { readdirSync, statSync } = require('fs') as typeof import('fs')
    const readers: string[] = []
    const walk = (dir: string) => {
      for (const name of readdirSync(join(ROOT, dir))) {
        if (name === 'node_modules' || name === '.next') continue
        const rel = `${dir}/${name}`
        if (statSync(join(ROOT, rel)).isDirectory()) { walk(rel); continue }
        if (!/\.(ts|tsx)$/.test(name)) continue
        if (ENV_VAR_RE.test(read(rel))) readers.push(rel)
      }
    }
    for (const d of ['app', 'components', 'lib', 'types']) walk(d)
    expect(readers).toEqual(['lib/payments/paydunya-config.ts'])
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('PAY-LAUNCH-02A — the deploy gate refuses dangerous configurations', () => {
  const GATE = 'scripts/security/verify-prod-config.mjs'

  /** Run the real gate with a controlled environment. Returns code + output. */
  function runGate(env: Record<string, string>) {
    try {
      const out = execFileSync('node', [GATE], {
        cwd: ROOT, encoding: 'utf8', stdio: 'pipe',
        env: { ...process.env, ...env, NEXT_PUBLIC_SUPABASE_URL: 'https://placeholder.example.com' },
      })
      return { code: 0, out }
    } catch (e) {
      const err = e as { status?: number; stdout?: string; stderr?: string }
      return { code: err.status ?? 1, out: `${err.stdout ?? ''}${err.stderr ?? ''}` }
    }
  }

  it('6. PAYDUNYA_MODE=test with ANY live credential is REJECTED', () => {
    for (const [name, v] of Object.entries(LIVE_SET)) {
      const r = runGate({ PAYDUNYA_MODE: 'test', ...TEST_SET as Record<string, string>, [name]: v as string })
      expect(r.code, `gate accepted test mode with ${name}`).toBe(1)
      expect(r.out).toMatch(/PAYDUNYA_CONFIG|DEPLOYMENT BLOCKED/)
      expect(r.out).toContain(name)
      // The gate must name the variable, never its value.
      expect(r.out).not.toContain(v as string)
    }
  })

  it('a live credential is refused even when the mode is UNSET', () => {
    const r = runGate({ PAYDUNYA_LIVE_TOKEN: L.tok })
    expect(r.code).toBe(1)
    expect(r.out).toContain('PAYDUNYA_LIVE_TOKEN')
  })

  it('an invalid mode is rejected at deploy time', () => {
    const r = runGate({ PAYDUNYA_MODE: 'sandbox', ...TEST_SET as Record<string, string> })
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/exactly 'test' or 'live'/)
  })

  it('a partial TEST set is rejected at deploy time', () => {
    const r = runGate({ PAYDUNYA_MODE: 'test', PAYDUNYA_TEST_MASTER_KEY: T.master })
    expect(r.code).toBe(1)
    expect(r.out).toContain('PAYDUNYA_TEST_PRIVATE_KEY')
    expect(r.out).toContain('PAYDUNYA_TEST_TOKEN')
  })

  it('a NEXT_PUBLIC_ PayDunya variable is rejected at deploy time', () => {
    const r = runGate({ NEXT_PUBLIC_PAYDUNYA_TOKEN: 'anything' })
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/exposed to the browser/)
  })

  it('the current repository configuration PASSES the gate', () => {
    // No PayDunya variable is set anywhere today, which is the valid state for
    // this slice: the boundary exists, payments do not.
    const r = runGate({})
    expect(r.code, r.out).toBe(0)
    expect(r.out).toMatch(/PayDunya not configured/)
  })

  it('a complete TEST configuration PASSES, with no live credential present', () => {
    const r = runGate({ PAYDUNYA_MODE: 'test', ...TEST_SET as Record<string, string> })
    expect(r.code, r.out).toBe(0)
    expect(r.out).toMatch(/mode='test'/)
    expect(r.out).toMatch(/0 live credentials present/)
    for (const v of Object.values(T)) expect(r.out).not.toContain(v)
  })

  it('the PayDunya gate runs BEFORE the Supabase placeholder short-circuit', () => {
    // Otherwise the invariants would be skipped on CI and local builds, which is
    // where a stray live credential is most likely to appear.
    const src = read(GATE)
    expect(src.indexOf('PAYDUNYA_CONFIG')).toBeLessThan(src.indexOf('Skipping production Auth config check'))
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('PAY-LAUNCH-02A — scope guard: nothing else moved', () => {
  it('11. the payment feature flag is RETIRED and remains OFF', () => {
    // XP-PAYTECH-04 retired NEXT_PUBLIC_PAYMENTS_ENABLED: a browser-visible flag
    // no longer decides whether money can be taken. It is not exported, not
    // read by any shipped code, and still not set.
    const pilot = read('lib/pilot.ts').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')
    expect(pilot).not.toMatch(/export const PAYMENTS_ENABLED/)
    expect(pilot).not.toMatch(/NEXT_PUBLIC_PAYMENTS_ENABLED/)
    expect(process.env.NEXT_PUBLIC_PAYMENTS_ENABLED ?? 'unset').not.toBe('true')
    if (existsSync(join(ROOT, '.env.local'))) {
      expect(read('.env.local')).not.toMatch(/^NEXT_PUBLIC_PAYMENTS_ENABLED\s*=\s*true/m)
    }
  })

  it('no migration was added by this slice; 058 is PAY-1 and carries no PayDunya API', () => {
    const { readdirSync } = require('fs') as typeof import('fs')
    const files = readdirSync(join(ROOT, 'supabase', 'migrations')).filter(f => f.endsWith('.sql'))
    const nums = files.map(f => /^(\d{3})_/.exec(f)?.[1]).filter(Boolean).map(Number)
    // 02A itself shipped against 57 and authored nothing. PAY-1 later authored
    // 058, PAY-1B(b) 059 and PAY-2B 060, so the rule is not "no migration above
    // 057" but "every migration above 057 is a payment slice that does not do
    // 02A's job or 02's". 061 is PAY-2C's and does not exist yet.
    expect(files.filter(f => parseInt(f, 10) > 57))
      .toEqual(['058_payment_provider_foundation.sql', '059_payment_column_select_security.sql',
                '060_payment_completion_contract.sql', '061_audit_log_privilege_hardening.sql',
                '062_atomic_payment_completion.sql', '063_payment_state_machine.sql', '064_payment_exceptions.sql', '065_commercial_offers.sql', '066_voice_training_foundation.sql', '067_commercial_price_audit.sql', '068_prospect_requests.sql', '069_certificate_eligibility.sql', '070_lesson_opens.sql', '072_admin_support.sql', '073_shared_counter_privileges.sql'])
    expect(Math.max(...nums)).toBe(73)  // CX-RAPID-09 authored 069 (certificate eligibility); 066 and 068 are authored on other branches
    // 061 went to AUDIT-SEC-01, not PAY-2C: the audit_log TRUNCATE exposure was
    // found during the PAY-2C preflight and fixed first. PAY-2C landed as 062.
    // XP-PAYTECH-04 authored 063, the payment state machine — admitted by
    // name, and held to the same no-PayDunya-material rule below.
    expect(files.filter(f => f.startsWith('063'))).toEqual(['063_payment_state_machine.sql'])

    // NO payment migration may carry PayDunya API material. The TEST/LIVE
    // boundary stays in the application module this slice owns: no credential,
    // no endpoint and no key may appear in SQL, where it would be committed in
    // clear text and live in history for good.
    const FORBIDDEN = [
      /PAYDUNYA_(MODE|TEST_|LIVE_)/,        // an environment variable name
      /MASTER_KEY|PRIVATE_KEY/i,            // a credential of any kind
      /https?:\/\//,                        // an endpoint
      /paydunya\.com/i,
      /NEXT_PUBLIC_PAYMENTS_ENABLED/,       // nor may SQL flip the feature flag
    ]
    for (const name of ['058_payment_provider_foundation.sql',
                        '059_payment_column_select_security.sql',
                        '060_payment_completion_contract.sql',
                        '061_audit_log_privilege_hardening.sql',
                        '062_atomic_payment_completion.sql', '063_payment_state_machine.sql', '064_payment_exceptions.sql', '065_commercial_offers.sql', '066_voice_training_foundation.sql', '067_commercial_price_audit.sql', '068_prospect_requests.sql', '069_certificate_eligibility.sql', '070_lesson_opens.sql', '072_admin_support.sql', '073_shared_counter_privileges.sql']) {
      const sql = read(`supabase/migrations/${name}`)
      for (const forbidden of FORBIDDEN) {
        expect(sql, `${name} contains PayDunya API material: ${forbidden}`).not.toMatch(forbidden)
      }
    }

    // 058 may NAME the resolver in prose, but the mode vocabulary it enforces
    // must be exactly the one PAYDUNYA_MODES declares — the two layers agree.
    const m058 = read('supabase/migrations/058_payment_provider_foundation.sql')
    expect(m058).toMatch(/provider_mode in \('test', 'live'\)/)
    expect([...PAYDUNYA_MODES]).toEqual(['test', 'live'])
  })

  it('payment behaviour, schema and completion are untouched', () => {
    // No route and no IPN handler. PAY-2D-1 authorised a TRANSPORT module
    // (lib/payments/paydunya-client.ts), so its existence is no longer the
    // signal — a notification handler or a completion module would be, and
    // neither exists. The client's own suite proves it has no caller, imports
    // no Supabase client and cannot reach the completion authority.
    expect(existsSync(join(ROOT, 'app/api/webhooks/paydunya'))).toBe(false)
    expect(existsSync(join(ROOT, 'app/api/webhooks'))).toBe(false)
    expect(existsSync(join(ROOT, 'lib/payments/completion.ts'))).toBe(false)
    // XP-PAYTECH-04 retired the legacy action into a refusal: no record at all.
    const action = read('app/actions/payment.ts')
    expect(action).toMatch(/RETIRED by XP-PAYTECH-04/)
    expect(action).not.toMatch(/\.insert\(|\.update\(|from\(/)
    expect(action).not.toMatch(/PAYDUNYA|entitlement/i)
    // The confirm page still grants nothing.
    const confirm = read('app/(platform)/checkout/confirm/page.tsx')
    expect(confirm).not.toMatch(/\.insert\(|\.update\(|complete_payment|entitlement/i)
  })

  it('the pre-existing Stripe/Wave/Orange variables are read by NO code anywhere', () => {
    // Deliberate: unrelated environment cleanup must not ride along in a
    // payment-configuration gate. The invariant that matters is that no CODE
    // reads them.
    //
    // PAY-2D-0 STRENGTHENED this. It used to be asserted against the contents
    // of `lib/payments/index.ts` alone — the stub module that was the only
    // place naming those variables. That stub is now DELETED, so the assertion
    // is re-aimed at the whole source tree: the question was never "does one
    // file avoid reading them", it was "does anything read them". Sweeping
    // every file answers the real question and cannot be satisfied by deleting
    // a file, which is exactly the failure mode a single-file read invited.
    const LEGACY = ['STRIPE_SECRET_KEY', 'WAVE_API_KEY', 'ORANGE_MONEY_CLIENT_SECRET',
                    'ORANGE_MONEY_CLIENT_ID', 'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY'] as const
    const readers: string[] = []
    const walk = (d: string) => {
      let entries
      try { entries = readdirSync(join(ROOT, d), { withFileTypes: true }) } catch { return }
      for (const e of entries) {
        const p = `${d}/${e.name}`
        if (e.isDirectory()) { walk(p); continue }
        if (!/\.(ts|tsx)$/.test(e.name)) continue
        const src = read(p)
        for (const name of LEGACY) {
          if (new RegExp(`process\\.env\\.${name}\\b|process\\.env\\[\\s*['"\`]${name}`).test(src)) {
            readers.push(`${p}:${name}`)
          }
        }
      }
    }
    ;['app', 'components', 'lib', 'types'].forEach(walk)
    expect(readers, `legacy gateway credentials are now read by: ${readers.join(', ')}`).toEqual([])

    // And the deleted stub has not returned with its wrong-authority grant path.
    expect(existsSync(join(ROOT, 'lib/payments/index.ts')),
      'the deleted payment stub is back').toBe(false)
  })
})
