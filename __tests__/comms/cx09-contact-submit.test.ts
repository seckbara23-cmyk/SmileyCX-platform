// @vitest-environment node
/**
 * CX-RAPID-09 · ADM-17 — the contact and quote form tells the truth, and reaches the academy.
 *
 * Client's words: « Devis des entreprises non reçu par mail … Le message envoyé par le
 * formulaire de contact du LMS n'est pas reçu non plus. »
 *
 * The defect: the action never read the provider's answer, and delivered to a mailbox
 * whose domain does not resolve. So every visitor saw « Message envoyé » and nothing
 * arrived. These tests drive the real procedure (lib/prospects/submit.ts) and the real
 * server action; only the provider seam (`sendProspectRequestEmail`), the shared rate
 * limiter and `next/headers` are replaced. No e-mail leaves the process.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

const h = vi.hoisted(() => ({
  sends: [] as { from: string | undefined; to: string; replyTo: string; data: { request: Record<string, unknown>; reference: string | null } }[],
  receipt: { accepted: true, messageId: 'msg_test_1' } as { accepted: true; messageId: string } | { accepted: false; code: string },
  /** Holds the provider until released, to put two submissions in flight together. */
  gate: null as null | Promise<void>,
  throws: false,
  limits: [] as string[],
  limited: new Set<string>(),
  logs: [] as { level: string; args: unknown[] }[],
  headers: new Headers({ 'x-forwarded-for': '203.0.113.7, 10.0.0.1' }),
}))

vi.mock('@/lib/email', () => ({
  sendProspectRequestEmail: async (p: (typeof h.sends)[number]) => {
    h.sends.push(p)
    if (h.gate) await h.gate
    if (h.throws) throw new Error('provider exploded: secret detail')
    return h.receipt
  },
}))
vi.mock('@/lib/rate-limit', () => ({
  rateLimitDb: async (key: string) => {
    h.limits.push(key)
    const blocked = [...h.limited].some(prefix => key.startsWith(prefix))
    return { success: !blocked, remaining: blocked ? 0 : 1, resetAt: Date.now() + 1000 }
  },
}))
vi.mock('@/lib/logger', () => {
  const rec = (level: string) => (...args: unknown[]) => { h.logs.push({ level, args }) }
  const l = { info: rec('info'), warn: rec('warn'), error: rec('error'), debug: rec('debug') }
  return { createLogger: () => l, logger: l }
})
vi.mock('next/headers', () => ({ headers: async () => h.headers }))

import {
  submitProspectRequest,
  resetProspectDuplicateMemory,
  notSentMessage,
  TOO_FAST_MESSAGE,
  RATE_LIMITED_MESSAGE,
  type ProspectSubmitContext,
} from '@/lib/prospects/submit'
import { ELAPSED_FIELD, HONEYPOT_FIELD, initialProspectKind, cleanOffer } from '@/lib/prospects/request'

const CTX: ProspectSubmitContext = { recipient: 'contact@xpclient-academy.com', sender: 'XP <noreply@mail.example.test>', ip: '203.0.113.7' }

const CONTACT = {
  kind: 'contact', name: 'Awa Ndiaye', email: 'Awa.Ndiaye@Example.test', service: 'online',
  subject: 'Formation pour mon équipe', message: 'Bonjour,\nnous aimerions former 10 agents.',
  [ELAPSED_FIELD]: '8000', [HONEYPOT_FIELD]: '',
}
const QUOTE = {
  kind: 'quote', name: 'Moussa Sow', email: 'moussa@entreprise.test', company: 'Banque Exemple SA',
  headcount: '45', courses: 'Pack Conseiller, C1-F1', phone: '+221 77 123 45 67', message: 'Démarrage en janvier.',
  offer: 'pack-entreprises', [ELAPSED_FIELD]: '12000', [HONEYPOT_FIELD]: '',
}

beforeEach(() => {
  h.sends = []; h.limits = []; h.limited = new Set(); h.logs = []; h.gate = null; h.throws = false
  h.receipt = { accepted: true, messageId: 'msg_test_1' }
  resetProspectDuplicateMemory()
})

describe('ADM-17 · success only when the provider accepted the message', () => {
  it('a question is sent once, to the academy, answerable by « Répondre »', async () => {
    expect(await submitProspectRequest(CONTACT, CTX)).toEqual({ ok: true })
    expect(h.sends).toHaveLength(1)
    const [send] = h.sends
    expect(send.to).toBe('contact@xpclient-academy.com')
    expect(send.from).toBe(CTX.sender)
    expect(send.replyTo).toBe('awa.ndiaye@example.test')
    expect(send.data.request).toMatchObject({ kind: 'contact', name: 'Awa Ndiaye', subject: 'Formation pour mon équipe', service: 'online' })
  })

  it('a quote request is sent once, with every quote field', async () => {
    expect(await submitProspectRequest(QUOTE, CTX)).toEqual({ ok: true })
    expect(h.sends).toHaveLength(1)
    expect(h.sends[0].data.request).toEqual({
      kind: 'quote', name: 'Moussa Sow', email: 'moussa@entreprise.test', company: 'Banque Exemple SA', headcount: 45,
      courses: 'Pack Conseiller, C1-F1', phone: '+221 77 123 45 67', message: 'Démarrage en janvier.', offer: 'pack-entreprises',
    })
    expect(h.sends[0].replyTo).toBe('moussa@entreprise.test')
  })

  for (const code of ['provider_validation_error', 'mailer_disabled', 'sender_unconfigured', 'provider_no_message_id', 'provider_unreachable']) {
    it(`a message the provider did not accept (${code}) is an error the visitor can act on`, async () => {
      h.receipt = { accepted: false, code }
      const r = await submitProspectRequest(CONTACT, CTX)
      expect(r.ok).toBe(false)
      if (r.ok) return
      expect(r.error).toBe(notSentMessage('contact'))
      expect(r.error).toMatch(/Réessayez/)
      expect(r.error).toContain('contact@xpclient-academy.com')
      expect(r.error).toMatch(/WhatsApp/)
      expect(r.error).not.toContain(code)
    })
  }

  it('a failed quote says « demande de devis », not « message »', async () => {
    h.receipt = { accepted: false, code: 'provider_application_error' }
    const r = await submitProspectRequest(QUOTE, CTX)
    expect(r).toEqual({ ok: false, error: notSentMessage('quote') })
    expect(notSentMessage('quote')).toMatch(/^Votre demande de devis n’a pas pu être envoyée\./)
  })

  it('a send that throws is a failure, never a success, and its text is not shown', async () => {
    h.throws = true
    const r = await submitProspectRequest(CONTACT, CTX)
    expect(r).toEqual({ ok: false, error: notSentMessage('contact') })
    expect(JSON.stringify(h.logs)).not.toContain('secret detail')
  })
})

describe('ADM-17 · abuse protection', () => {
  it('a filled honeypot sends nothing', async () => {
    const r = await submitProspectRequest({ ...CONTACT, [HONEYPOT_FIELD]: 'http://spam.example' }, CTX)
    expect(r.ok).toBe(false)
    expect(h.sends).toHaveLength(0)
    expect(h.limits).toHaveLength(0)
  })

  it('a form sent faster than a person could fill it sends nothing, and says why', async () => {
    const r = await submitProspectRequest({ ...CONTACT, [ELAPSED_FIELD]: '900' }, CTX)
    expect(r).toEqual({ ok: false, error: TOO_FAST_MESSAGE })
    expect(h.sends).toHaveLength(0)
  })

  for (const bad of [undefined, '', 'abc', '-5', String(8 * 24 * 60 * 60 * 1000)]) {
    it(`a missing or absurd form timer (${String(bad)}) sends nothing`, async () => {
      const raw: Record<string, unknown> = { ...CONTACT }
      if (bad === undefined) delete raw[ELAPSED_FIELD]
      else raw[ELAPSED_FIELD] = bad
      expect((await submitProspectRequest(raw, CTX)).ok).toBe(false)
      expect(h.sends).toHaveLength(0)
    })
  }

  it('rate-limits per network address and per e-mail address, the address hashed in the key', async () => {
    await submitProspectRequest(CONTACT, CTX)
    expect(h.limits).toHaveLength(2)
    expect(h.limits[0]).toBe('prospect:ip:203.0.113.7')
    expect(h.limits[1]).toMatch(/^prospect:email:[0-9a-f]{32}$/)
    expect(h.limits.join(' ')).not.toContain('example.test')
  })

  it('refuses when the network address is over its limit, and sends nothing', async () => {
    h.limited.add('prospect:ip:')
    expect(await submitProspectRequest(CONTACT, CTX)).toEqual({ ok: false, error: RATE_LIMITED_MESSAGE })
    expect(h.sends).toHaveLength(0)
  })

  it('refuses when the e-mail address is over its limit, and sends nothing', async () => {
    h.limited.add('prospect:email:')
    expect(await submitProspectRequest(QUOTE, CTX)).toEqual({ ok: false, error: RATE_LIMITED_MESSAGE })
    expect(h.sends).toHaveLength(0)
  })

  it('refuses an oversized post before validating it', async () => {
    const r = await submitProspectRequest({ ...CONTACT, message: 'x'.repeat(20_000) }, CTX)
    expect(r.ok).toBe(false)
    expect(h.sends).toHaveLength(0)
    expect(h.limits).toHaveLength(0)
  })

  it('a double click sends ONE message, and both clicks hear the same answer', async () => {
    let release!: () => void
    h.gate = new Promise<void>(r => { release = r })
    const both = Promise.all([submitProspectRequest(CONTACT, CTX), submitProspectRequest({ ...CONTACT }, CTX)])
    await new Promise(r => setTimeout(r, 10))
    release()
    expect(await both).toEqual([{ ok: true }, { ok: true }])
    expect(h.sends).toHaveLength(1)
  })

  it('sending the same request again soon after it was accepted does not send it twice', async () => {
    await submitProspectRequest(CONTACT, CTX)
    // Spacing and case do not make it a different request.
    const again = { ...CONTACT, subject: '  formation POUR mon équipe ', [ELAPSED_FIELD]: '60000' }
    expect(await submitProspectRequest(again, CTX)).toEqual({ ok: true })
    expect(h.sends).toHaveLength(1)
  })

  it('the same request after the window is a new request', async () => {
    const t0 = Date.now()
    await submitProspectRequest(CONTACT, { ...CTX, now: t0 })
    await submitProspectRequest(CONTACT, { ...CTX, now: t0 + 11 * 60 * 1000 })
    expect(h.sends).toHaveLength(2)
  })

  it('a retry after a failure is sent again — the error invited it', async () => {
    h.receipt = { accepted: false, code: 'provider_rate_limit_exceeded' }
    expect((await submitProspectRequest(CONTACT, CTX)).ok).toBe(false)
    h.receipt = { accepted: true, messageId: 'msg_test_2' }
    expect(await submitProspectRequest(CONTACT, CTX)).toEqual({ ok: true })
    expect(h.sends).toHaveLength(2)
  })

  it('different requests are each sent', async () => {
    await submitProspectRequest(CONTACT, CTX)
    await submitProspectRequest({ ...CONTACT, message: 'Une autre question, différente.' }, CTX)
    expect(h.sends).toHaveLength(2)
  })
})

describe('ADM-17 · validation (zod, French messages)', () => {
  it('names each missing quote field, and sends nothing', async () => {
    const r = await submitProspectRequest({ kind: 'quote', name: 'Moussa Sow', email: 'moussa@entreprise.test', [ELAPSED_FIELD]: '9000' }, CTX)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(Object.keys(r.fieldErrors ?? {}).sort()).toEqual(['company', 'courses', 'headcount', 'phone'])
    expect(r.fieldErrors?.company).toMatch(/obligatoire/)
    expect(h.sends).toHaveLength(0)
  })

  it('refuses an invalid e-mail, phone or headcount', async () => {
    const r = await submitProspectRequest({ ...QUOTE, email: 'pas-une-adresse', phone: '12', headcount: '0' }, CTX)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.fieldErrors?.email).toBe('Adresse e-mail invalide.')
    expect(r.fieldErrors?.phone).toBe('Numéro de téléphone invalide.')
    expect(r.fieldErrors?.headcount).toMatch(/entre 1 et 100 000/)
    expect(h.sends).toHaveLength(0)
  })

  it('refuses a line break in a one-line field', async () => {
    const r = await submitProspectRequest({ ...CONTACT, subject: 'Bonjour\r\nBcc: x@example.test' }, CTX)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(r.fieldErrors?.subject).toMatch(/caractères non autorisés/)
  })

  it('a question still needs its subject and message', async () => {
    const r = await submitProspectRequest({ ...CONTACT, subject: '', message: '' }, CTX)
    expect(r.ok).toBe(false)
    if (r.ok) return
    expect(Object.keys(r.fieldErrors ?? {}).sort()).toEqual(['message', 'subject'])
  })

  it('an unknown request kind is refused', async () => {
    expect((await submitProspectRequest({ ...CONTACT, kind: 'spam' }, CTX)).ok).toBe(false)
    expect(h.sends).toHaveLength(0)
  })

  it('an offer is kept only when it is a plain catalogue code', () => {
    expect(cleanOffer('pack-entreprises')).toBe('pack-entreprises')
    expect(cleanOffer('PACK-Manager')).toBe('pack-manager')
    expect(cleanOffer('<script>')).toBeNull()
    expect(cleanOffer('')).toBeNull()
  })

  it('« Demander un devis » (offre=pack-entreprises) and type=devis open the quote form; anything else the question form', () => {
    expect(initialProspectKind({ offre: 'pack-entreprises' })).toBe('quote')
    expect(initialProspectKind({ offre: 'PACK-ENTREPRISES' })).toBe('quote')
    expect(initialProspectKind({ type: 'devis' })).toBe('quote')
    expect(initialProspectKind({ offre: 'pack-conseiller' })).toBe('contact')
    expect(initialProspectKind({})).toBe('contact')
  })
})

describe('ADM-17 · the server log names no one', () => {
  it('logs the kind, the outcome and a code, never what the visitor typed', async () => {
    await submitProspectRequest(QUOTE, CTX)
    h.receipt = { accepted: false, code: 'provider_validation_error' }
    await submitProspectRequest(CONTACT, CTX)
    await submitProspectRequest({ ...CONTACT, [HONEYPOT_FIELD]: 'x' }, CTX)
    const all = JSON.stringify(h.logs)
    expect(h.logs.length).toBeGreaterThanOrEqual(3)
    for (const pii of ['moussa', 'Moussa', 'Banque Exemple', '77 123', 'awa', 'Awa', 'Formation pour', 'Démarrage', '203.0.113.7']) {
      expect(all, `the log contains ${pii}`).not.toContain(pii)
    }
    expect(all).toContain('provider_validation_error')
    expect(h.logs.some(l => l.level === 'error' && JSON.stringify(l.args).includes('NOT sent'))).toBe(true)
  })
})

describe('ADM-17 · the server action routes to the official mailbox', () => {
  const ENV = { ...process.env }
  afterEach(() => { process.env = { ...ENV } })

  async function action(env: Record<string, string | undefined>) {
    for (const k of ['CONTACT_EMAIL', 'NEXT_PUBLIC_CONTACT_EMAIL', 'EMAIL_FROM']) delete process.env[k]
    for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v
    vi.resetModules()
    return (await import('@/app/(public)/contact/actions')).sendContactMessage
  }
  const form = (o: Record<string, string>) => {
    const fd = new FormData()
    for (const [k, v] of Object.entries(o)) fd.set(k, v)
    // Not a field: read by nothing, and must not reach the procedure.
    fd.set('injected', 'x')
    return fd
  }

  it('delivers to contact@xpclient-academy.com with no variable set, from EMAIL_FROM, reply-to the visitor', async () => {
    const send = await action({ EMAIL_FROM: 'XP <noreply@mail.example.test>' })
    expect(await send(form(QUOTE))).toEqual({ ok: true })
    expect(h.sends).toHaveLength(1)
    expect(h.sends[0]).toMatchObject({ to: 'contact@xpclient-academy.com', from: 'XP <noreply@mail.example.test>', replyTo: 'moussa@entreprise.test' })
    expect(h.limits[0]).toBe('prospect:ip:203.0.113.7')
    expect(h.sends[0].data.request).not.toHaveProperty('injected')
  })

  it('a display setting does not move delivery', async () => {
    const send = await action({ EMAIL_FROM: 'XP <noreply@mail.example.test>', NEXT_PUBLIC_CONTACT_EMAIL: 'shown@example.test' })
    await send(form(CONTACT))
    expect(h.sends[0].to).toBe('contact@xpclient-academy.com')
  })

  it('honours a valid CONTACT_EMAIL override', async () => {
    const send = await action({ EMAIL_FROM: 'XP <noreply@mail.example.test>', CONTACT_EMAIL: 'ventes@example.test' })
    await send(form(CONTACT))
    expect(h.sends[0].to).toBe('ventes@example.test')
  })

  it('ignores an override that is not one valid address', async () => {
    const send = await action({ EMAIL_FROM: 'XP <noreply@mail.example.test>', CONTACT_EMAIL: 'a@example.test, b@example.test' })
    await send(form(CONTACT))
    expect(h.sends[0].to).toBe('contact@xpclient-academy.com')
  })

  it('passes no sender when EMAIL_FROM is unset — never a fallback domain', async () => {
    const send = await action({})
    await send(form(CONTACT))
    expect(h.sends[0].from).toBeUndefined()
  })
})
