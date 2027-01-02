// @vitest-environment node
/**
 * PAY-2C-0 — the legacy admin payment-activation path is disabled.
 *
 * ── THE FINDING ───────────────────────────────────────────────────────────
 *
 * `activateEnrollment` set `payments.status = 'completed'` and then upserted a
 * row into `enrollments`. Since XPA-6B (migration 037) an enrollment authorizes
 * NOTHING — `has_course_access()` reads `entitlements` alone. So the action
 * marked a payment PAID and granted the learner no access at all. It was also
 * non-atomic (two unguarded statements), and it never checked that
 * `payments.user_id` / `payments.course_id` were non-NULL, though both are
 * nullable.
 *
 * It was the ONLY code path in the repository that wrote
 * `payments.status = 'completed'`.
 *
 * ── WHAT THIS SUITE PROVES, AND WHAT IT CANNOT ────────────────────────────
 *
 * It reads SOURCE TEXT. That is the right instrument for "no code path exists",
 * which is a property of the repository rather than of a running database — and
 * it is the only instrument available for a server action, which cannot be
 * invoked from a unit test without a Next request scope, an authenticated admin
 * session and a live database.
 *
 * What it therefore CANNOT prove: that a POST to the deployed action id is
 * refused in production. That needs an authenticated admin session against the
 * deployed app and belongs to the post-deploy check. What makes the source
 * reading sufficient meanwhile is that the action constructs NO Supabase client
 * of any kind, so there is no reachable statement that could write — asserted
 * below rather than asserted of itself.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync, readdirSync, existsSync } from 'fs'
import { join } from 'path'

const ROOT = process.cwd()
const read = (p: string) => readFileSync(join(ROOT, p), 'utf8').replace(/\r\n/g, '\n')

const ACTION = 'app/(admin)/admin/payments/actions.ts'
const PAGE   = 'app/(admin)/admin/payments/page.tsx'
const SRC_DIRS = ['app', 'components', 'lib'] as const

/** Every tracked .ts/.tsx source file under the shipped directories. */
function sourceFiles(): string[] {
  const out: string[] = []
  const walk = (d: string) => {
    let entries
    try { entries = readdirSync(join(ROOT, d), { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const p = `${d}/${e.name}`
      if (e.isDirectory()) { walk(p); continue }
      if (/\.tsx?$/.test(e.name)) out.push(p)
    }
  }
  SRC_DIRS.forEach(walk)
  return out
}
/** Comments blanked, length preserved, so prose cannot satisfy an assertion. */
const strip = (s: string) =>
  s.replace(/\/\*[\s\S]*?\*\//g, m => ' '.repeat(m.length))
   .replace(/\/\/[^\n]*/g, m => ' '.repeat(m.length))

// ═══════════════════════════════════════════════════════════════════════════
describe('PAY-2C-0 — the action refuses and cannot write', () => {
  const raw = read(ACTION)
  const code = strip(raw)

  it('still exists as a server action, so a stale invocation meets a refusal', () => {
    // Deleting the export would also deny the write, but with a framework error
    // and no record of why. An explicit refusal is deliberate and testable.
    expect(raw.split('\n')[0]).toBe("'use server'")
    expect(code).toMatch(/export async function activateEnrollment\s*\(/)
  })

  it('refuses every caller: it throws and returns nothing', () => {
    expect(code).toMatch(/throw new Error\(/)
    // The refusal is the only outcome — there is no branch that proceeds.
    expect(code).not.toMatch(/\breturn\b(?!\s*;?\s*$)/)
  })

  it('checks administrator authorization BEFORE the refusal', () => {
    // A non-admin must be refused as a non-admin — redirected, learning nothing
    // about payment features. Ordering is the assertion, not mere presence.
    const authAt = code.indexOf('requirePlatformAdmin()')
    const throwAt = code.indexOf('throw new Error(')
    expect(authAt).toBeGreaterThan(0)
    expect(throwAt).toBeGreaterThan(0)
    expect(authAt, 'the refusal must come after the admin check').toBeLessThan(throwAt)
  })

  it('constructs NO Supabase client, so no write is reachable from it', () => {
    // This is what makes a source-text proof sufficient here.
    expect(code).not.toContain('createAdminClient')
    expect(code).not.toContain('createClient')
    expect(code).not.toContain('supabase')
    expect(code).not.toContain('SERVICE_ROLE')
  })

  it('names no table and performs no mutation', () => {
    for (const t of ['payments', 'entitlements', 'enrollments', 'audit_log', 'profiles']) {
      expect(code, `the disabled action still names ${t}`).not.toContain(t)
    }
    for (const verb of ['.update(', '.upsert(', '.insert(', '.delete(', '.rpc(']) {
      expect(code, `the disabled action still calls ${verb}`).not.toContain(verb)
    }
    expect(code).not.toContain('completed')
    expect(code).not.toContain('revalidatePath')
  })

  it('explains itself in French to the administrator who used the button', () => {
    expect(raw).toMatch(/PayDunya/)
    expect(raw).toMatch(/désactivée|indisponible/i)
    // It must point somewhere useful rather than just refusing.
    expect(raw).toMatch(/Accès/)
  })

  it('does not become a different grant path', () => {
    // The tempting "fix" is to insert an entitlement here instead. That would
    // recreate the same defect with the opposite sign: a human recording an
    // INDIVIDUAL_PURCHASE that no payment system produced.
    expect(code).not.toContain('INDIVIDUAL_PURCHASE')
    expect(code).not.toContain('MANUAL_ADMIN')
    expect(code).not.toContain('complete_payment')
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('PAY-2C-0 — the admin interface offers no activation control', () => {
  const raw = read(PAGE)
  const code = strip(raw)

  it('the page no longer imports or renders the action', () => {
    expect(code).not.toContain('activateEnrollment')
    expect(code).not.toMatch(/from\s+'\.\/actions'/)
    // XP-PAYTECH-04 re-expression. This read "no form at all", because a form
    // was how the activation was reachable. The page now carries exactly two
    // forms, and both post to the reconciliation actions — neither of which can
    // mark a payment paid (pinned in the next describe). Every form's action is
    // named, so a form reaching anything else still fails.
    const actions = [...code.matchAll(/<form\s+action=\{(\w+)\}/g)].map(m => m[1]).sort()
    expect(actions).toEqual(['closeUnpaidPaytechPayment', 'verifyPaytechPayment'])
    expect((code.match(/<form/g) ?? []).length).toBe(2)
    expect(code).toMatch(/from '\.\/reconcile-actions'/)
  })

  it('both call sites are gone — desktop and mobile', () => {
    // The action was rendered TWICE. Removing one and missing the other would
    // leave the control live on phones, which is where Marieme works.
    expect(code.match(/activateEnrollment/g) ?? []).toEqual([])
    // No interactive element survives anywhere on the page. "Activer" may still
    // appear as PROSE in the explanation (« Activer » a été retiré), so the
    // assertion is about a rendered LABEL — a JSX text node that is the word
    // itself — not about the string appearing at all.
    expect(code).not.toMatch(/>\s*Activer\s*</)
    expect(code).not.toContain('onClick')
    // XP-PAYTECH-04: the only buttons are the two reconciliation submits.
    expect((code.match(/<button/g) ?? []).length).toBe(2)
    expect(code).not.toMatch(/Marquer comme pay|Valider le paiement|Confirmer le paiement/)
  })

  it('tells the administrator, in French, why it is gone and what to use', () => {
    // XP-PAYTECH-04 (READY-A1) replaced the PayDunya wording: activation did
    // not "return with PayDunya" — it is now provider-confirmed only.
    expect(raw).toMatch(/Aucun paiement ne peut être marqué « payé » à la main/)
    // CX-BICTORYS-04: whichever provider took the payment.
    expect(raw).toMatch(/le prestataire de paiement \(Bictorys, ou PayTech pour les\s+paiements plus anciens\) le confirme, de serveur à serveur/)
    expect(raw).toMatch(/Admin → Accès/)
    expect(raw).not.toMatch(/PayDunya/)
  })

  it('payment VIEWING is preserved — the page still lists and totals', () => {
    expect(code).toContain("from('payments')")
    expect(code).toContain('.select(')
    expect(code).toContain('totalRevenue')
    expect(code).toContain('requirePlatformAdmin()')
    // Still read-only: every payments call on this page is a select.
    const calls = [...code.matchAll(/from\(\s*['"]payments['"]\s*\)/g)]
    expect(calls.length, 'the page no longer reads payments at all').toBeGreaterThan(0)
    for (const m of calls) {
      const window = code.slice(m.index!, m.index! + 250)
      expect(window, 'the listing page mutates payments')
        .not.toMatch(/\.(update|upsert|insert|delete)\(/)
    }
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('PAY-2C-0 — repository-wide: no unauthorized payment-completion writer', () => {
  /**
   * The standing assertion. Any future file that marks a payment completed
   * fails here, in CI, instead of shipping a payment that grants no access.
   */
  it('NOTHING in app/, components/ or lib/ writes payments.status = completed', () => {
    const offenders: string[] = []
    for (const f of sourceFiles()) {
      const code = strip(read(f))
      // Each payments call, with the window of code that follows it.
      for (const m of code.matchAll(/from\(\s*['"]payments['"]\s*\)/g)) {
        const window = code.slice(m.index!, m.index! + 400)
        const mutates = /\.(update|upsert|insert)\(/.test(window)
        // A WRITE of 'completed', not a mention of it. XP-PAYTECH-01's
        // `recordTerminalFailure()` filters with `.neq('status','completed')`
        // precisely so a late cancellation cannot revoke a verified purchase —
        // the literal appears there as a GUARD, and flagging it would punish
        // the safety check. So the match now requires assignment shape.
        const completes =
          /status:\s*['"]completed['"]/.test(window) || /completed_at/.test(window)
        if (mutates && completes) offenders.push(`${f} @${m.index}`)
      }
    }
    expect(offenders, `payment-completion writer(s) found: ${offenders.join(', ')}`).toEqual([])
  })

  it('no payments status write can be `completed`, even through a variable', () => {
    // The guard above matches literals. The one status write that uses a
    // variable is `recordTerminalFailure()`, so its union type is pinned here:
    // TypeScript, not a regex, is what stops 'completed' reaching it.
    const src = strip(read('lib/payments/payment-completion.ts'))
    // XP-PAYTECH-04: the variable write is `recordTerminalFailure()`, now
    // 'cancelled' | 'failed' only; closure to 'expired' is a LITERAL in the
    // two close functions. Neither can be 'completed'.
    expect(src).toMatch(/status:\s*'cancelled'\s*\|\s*'failed'/)
    expect(src).not.toMatch(/status:\s*'cancelled'\s*\|\s*'failed'\s*\|\s*'completed'/)
    const literals = [...src.matchAll(/status:\s*'([a-z]+)',/g)].map(m => m[1])   // object-literal writes, not the type
    expect([...new Set(literals)].sort()).toEqual(['expired'])
    expect(src).not.toMatch(/status:\s*['"]completed['"]/)
    expect(src).not.toContain('completed_at')
  })

  it('the ONLY payments mutation anywhere is the pending-intent insert', () => {
    const mutators: string[] = []
    for (const f of sourceFiles()) {
      const code = strip(read(f))
      for (const m of code.matchAll(/from\(\s*['"]payments['"]\s*\)/g)) {
        const window = code.slice(m.index!, m.index! + 400)
        if (/\.(update|upsert|insert|delete)\(/.test(window)) mutators.push(f)
      }
    }
    // XP-PAYTECH-01 added two more mutation sites. The list stays EXACT — an
    // unreviewed fourth writer still fails — and each one is then pinned to
    // what it is allowed to do.
    // XP-PAYTECH-04 retired the legacy intent writer, so the exact list
    // SHRANK to two. An unreviewed third writer still fails.
    // CX-BICTORYS-02: the Bictorys checkout action is the one reviewed addition. It makes
    // exactly the same two writes as the PayTech one (pinned in 2b below).
    expect([...new Set(mutators)].sort()).toEqual([
      'app/actions/bictorys-checkout.ts',
      'app/actions/paytech-checkout.ts',
      'lib/payments/payment-completion.ts',
    ])

    // 1. the legacy intent writer is a refusal that imports nothing.
    const pay = strip(read('app/actions/payment.ts'))
    expect(pay).not.toMatch(/^\s*import\s/m)
    expect(pay).not.toMatch(/from\(|\.insert\(|\.update\(|\.rpc\(/)

    // 2. the PayTech checkout: creates a pending intent and attaches the
    //    provider token. It may reach 'processing' — an in-flight state — and
    //    nothing terminal.
    const checkout = strip(read('app/actions/paytech-checkout.ts'))
    expect(checkout).toMatch(/status:\s*'pending'/)
    expect(checkout).toMatch(/status:\s*'processing'/)
    expect(checkout).not.toMatch(/status:\s*['"](completed|refunded)['"]/)
    expect(checkout).not.toContain('completed_at')
    // The price comes from the course row, never from the caller.
    expect(checkout).toContain('course.price')

    // 2b. CX-BICTORYS-02 — the Bictorys checkout: the same two writes and nothing else.
    //     One insert of a pending intent, one compare-and-set update attaching the
    //     provider token ('processing'), nothing terminal, the price from the course row.
    const bictorys = strip(read('app/actions/bictorys-checkout.ts'))
    expect(bictorys.match(/\.insert\(/g) ?? []).toHaveLength(1)
    expect(bictorys.match(/\.update\(/g) ?? []).toHaveLength(1)
    expect(bictorys).not.toMatch(/\.(upsert|delete|rpc)\(/)
    expect(bictorys).toMatch(/\.insert\(\{[\s\S]{0,400}?status:\s*'pending'[\s\S]{0,200}?provider:\s*'bictorys'/)
    expect(bictorys).toMatch(/\.update\(\{[\s\S]{0,200}?provider_token:[\s\S]{0,200}?status:\s*'processing'[\s\S]{0,200}?\}\)\s*\.eq\('id', paymentId\)\s*\.eq\('status', 'pending'\)\s*\.is\('provider_token', null\)/)
    expect(bictorys).not.toMatch(/status:\s*['"](completed|refunded)['"]/)
    expect(bictorys).not.toContain('completed_at')
    expect(bictorys).toContain('course.price')

    // 3. the completion chokepoint: records forensics and terminal non-paid
    //    states. The grant itself happens inside migration 062, not here.
    const completion = strip(read('lib/payments/payment-completion.ts'))
    expect(completion).not.toMatch(/status:\s*['"]completed['"]/)
    expect(completion).not.toContain('completed_at')
    expect(completion).toMatch(/\.rpc\(\s*['"]complete_payment['"]/)
  })

  it('the completion authority is 062 alone, and exactly one module calls it', () => {
    // RE-EXPRESSED TWICE. PAY-2C moved it from "no authority exists" to "the
    // authority is in the database, and no application code calls it, because
    // no trusted caller exists yet". XP-PAYTECH-01 builds that trusted caller,
    // so the invariant becomes 062's obligation 5: EXACTLY ONE chokepoint.
    // That still forbids what this guard was written to forbid — an arbitrary
    // module reaching the authority — and now also forbids a second one.
    const callers = sourceFiles().filter(f =>
      /\.rpc\(\s*['"]complete_payment['"]/.test(strip(read(f))))
    expect(callers, `complete_payment callers: ${callers.join(', ')}`)
      .toEqual(['lib/payments/payment-completion.ts'])

    // ── migration 003 is the ONE known exception, and must stay the only one ──
    //
    // 003_payment_readiness.sql DEFINES complete_payment() at line 25 and was
    // NEVER APPLIED — verified against production: no such RPC exists, and
    // neither do its webhook_id / payment_intent_id / updated_at columns. 058's
    // operator note records the discovery and withdraws it: its body sets
    // `updated_at`, which this table does not have, so it would not even run.
    //
    // It is left in place as history rather than deleted, so this assertion
    // names it explicitly instead of weakening the pattern — and proves no
    // SECOND definition has appeared in any migration that IS applied.
    const WITHDRAWN = '003_payment_readiness.sql'
    const defines: string[] = []
    const migrations = readdirSync(join(ROOT, 'supabase', 'migrations'))
      .filter(f => f.endsWith('.sql'))
    for (const m of migrations) {
      const sql = read(`supabase/migrations/${m}`).replace(/--[^\n]*/g, '')
      if (/create\s+(or replace\s+)?function\s+\S*complete\S*payment/i.test(sql)) defines.push(m)
    }
    // 062 is the authority that REPLACES withdrawn 003. XP-LAUNCH-FINAL-08's 065
    // REPLACES 062's function in place (same signature, same single caller): six
    // months and packs. Exactly these files may define it, and 003 remains unapplied.
    expect(defines.sort()).toEqual([WITHDRAWN, '062_atomic_payment_completion.sql', '065_commercial_offers.sql'])
    // 003 stays withdrawn: nothing in the repository re-applies or references it.
    for (const f of sourceFiles()) {
      expect(read(f), `${f} references withdrawn migration 003`).not.toContain(WITHDRAWN)
    }
  })

  it('this fix added NO migration; 061 and 062 came later', () => {
    const f = readdirSync(join(ROOT, 'supabase', 'migrations')).filter(x => x.endsWith('.sql'))
    expect(f.filter(x => x.startsWith('060'))).toEqual(['060_payment_completion_contract.sql'])
    // PAY-2C-0 itself authored nothing. AUDIT-SEC-01 later authored 061 — a
    // privilege slice on audit_log, which must not become a completion path.
    expect(f.filter(x => parseInt(x, 10) > 60))
      .toEqual(['061_audit_log_privilege_hardening.sql', '062_atomic_payment_completion.sql', '063_payment_state_machine.sql', '064_payment_exceptions.sql',
                '065_commercial_offers.sql', '066_voice_training_foundation.sql', '067_commercial_price_audit.sql', '068_prospect_requests.sql', '069_certificate_eligibility.sql', '070_lesson_opens.sql', '072_admin_support.sql', '073_shared_counter_privileges.sql'])
    const m061 = read('supabase/migrations/061_audit_log_privilege_hardening.sql')
      .replace(/--[^\n]*/g, m => ' '.repeat(m.length))
    expect(m061, '061 writes a payment').not.toMatch(/public\.payments[\s\S]{0,120}completed/i)
    expect(m061, '061 creates a completion function')
      .not.toMatch(/create\s+(or replace\s+)?function/i)
    // 062 DOES complete payments — that is its purpose — but only inside a
    // function whose EXECUTE is service_role-only, never from a browser role.
    const m062 = read('supabase/migrations/062_atomic_payment_completion.sql')
    expect(m062).toMatch(/security invoker/)
    expect(m062).toMatch(/revoke all on function public\.complete_payment/)
    expect(m062).toMatch(/to service_role;/)
    const nums = f.map(x => /^(\d{3})_/.exec(x)?.[1]).filter(Boolean).map(Number)
    expect(Math.max(...nums)).toBe(73)  // CX-RAPID-09 authored 069 (certificate eligibility); 066 and 068 are authored on other branches
  })
})

// ═══════════════════════════════════════════════════════════════════════════
describe('PAY-2C-0 — learner access authority is untouched', () => {
  it('entitlements remain the sole authority, and this fix adds no writer', () => {
    // The whole point of the finding: enrollments authorize nothing.
    const m037 = read('supabase/migrations/037_entitlements.sql')
    expect(m037).toMatch(/Enrollment does not authorize access \(Q-L\)/)
    expect(m037).toMatch(/from public\.entitlements ent/)

    const writers: string[] = []
    for (const f of sourceFiles()) {
      const code = strip(read(f))
      for (const m of code.matchAll(/from\(\s*['"]entitlements['"]\s*\)/g)) {
        const window = code.slice(m.index!, m.index! + 300)
        if (/\.(update|upsert|insert|delete)\(/.test(window)) writers.push(f)
      }
    }
    // Exactly the pre-existing admin grant path — this slice adds nobody.
    // XP-LAUNCH-FINAL-18: the free course's self-service grant (free and published courses only, PROMOTIONAL_GRANT, audited).
    expect([...new Set(writers)].sort()).toEqual(['app/actions/entitlements.ts', 'lib/learn/free-course.ts'])
  })

  it('the admin grant path still refuses to assert a purchase', () => {
    // A human must not record an INDIVIDUAL_PURCHASE no payment system made.
    // The allowlist lives in lib/entitlements/index.ts and is parsed from
    // there rather than retyped, so a change to it fails here.
    const allow = /ADMIN_SELECTABLE_SOURCES[^=]*=\s*\[([^\]]*)\]/
      .exec(strip(read('lib/entitlements/index.ts')))
    expect(allow, 'ADMIN_SELECTABLE_SOURCES is no longer where this test looks').toBeTruthy()
    const sources = allow![1].split(',').map(s => s.trim().replace(/^'|'$/g, '')).filter(Boolean)
    expect(sources.length).toBeGreaterThan(0)
    expect(sources, 'INDIVIDUAL_PURCHASE became admin-selectable').not.toContain('INDIVIDUAL_PURCHASE')
    // ...and the action still enforces that allowlist behind an admin check.
    const src = read('app/actions/entitlements.ts')
    expect(src).toContain('ADMIN_SELECTABLE_SOURCES')
    expect(src).toContain('requirePlatformAdmin')
  })

  it('enrollment writers are unchanged, and none of them completes a payment', () => {
    const writers: string[] = []
    for (const f of sourceFiles()) {
      const code = strip(read(f))
      for (const m of code.matchAll(/from\(\s*['"]enrollments['"]\s*\)/g)) {
        const window = code.slice(m.index!, m.index! + 300)
        if (/\.(update|upsert|insert|delete)\(/.test(window)) writers.push(f)
      }
    }
    // The admin payments action is NO LONGER among them.
    const set = [...new Set(writers)].sort()
    // XP-LAUNCH-FINAL-18: the free course's self-service grant (free and published courses only, PROMOTIONAL_GRANT, audited).
    expect(set).toEqual(['app/actions/enrollment.ts', 'app/actions/entitlements.ts', 'lib/learn/free-course.ts'])
    expect(set).not.toContain(ACTION)
  })

  it('no module imports the deleted payment stub', () => {
    // N1, CLOSED by PAY-2D-0. lib/payments/index.ts exported unlockEnrollment,
    // which granted enrollments — the wrong authority since XPA-6B — and it was
    // imported by nothing. It is now DELETED, so the exclusion this guard used
    // to carry (`if (f === 'lib/payments/index.ts') continue`) is gone with it
    // and the sweep now covers the whole source surface with no carve-out.
    //
    // The assertion is unchanged in strength: a bare `@/lib/payments` import
    // would now also fail to resolve, but this keeps failing loudly at the
    // guard rather than only in the build.
    expect(existsSync(join(ROOT, 'lib/payments/index.ts')),
      'the deleted payment stub is back').toBe(false)
    const importers: string[] = []
    for (const f of sourceFiles()) {
      if (/from\s+['"](@\/lib\/payments|[^'"]*\/lib\/payments)['"]/.test(read(f))) importers.push(f)
    }
    expect(importers, `lib/payments is imported by: ${importers.join(', ')}`).toEqual([])
  })
})
