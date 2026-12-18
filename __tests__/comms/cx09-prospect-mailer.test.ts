// @vitest-environment node
/**
 * CX-RAPID-09 · ADM-17 — the provider seam for contact and quote mail.
 *
 * The seam is the `resend` PACKAGE: everything in lib/email (dry-run predicate, the
 * receipt, the composition) is the real code. The old contact action ignored the
 * `{ error }` the SDK returns instead of throwing; here acceptance requires no error
 * AND an id, and every other answer is a short code with no provider text.
 */
import { describe, it, expect, vi, beforeEach, afterAll } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

interface SendCall { from: string; to: string; reply_to?: string; subject: string; html: string; text: string; tags?: unknown }
const provider = {
  calls: [] as SendCall[],
  result: { data: { id: 'msg_1' }, error: null } as unknown,
  throws: null as Error | null,
}
vi.mock('resend', () => ({
  Resend: class {
    emails = {
      send: async (p: SendCall) => {
        provider.calls.push(p)
        if (provider.throws) throw provider.throws
        return provider.result
      },
    }
  },
}))

const ORIGINAL_ENV = { ...process.env }
async function loadEmail(env: Record<string, string | undefined>) {
  for (const k of ['RESEND_API_KEY', 'EMAIL_DRY_RUN', 'EMAIL_FROM']) delete process.env[k]
  for (const [k, v] of Object.entries(env)) if (v !== undefined) process.env[k] = v
  vi.resetModules()
  return import('@/lib/email')
}
const KEY = { RESEND_API_KEY: 'test-key-not-a-real-credential' }
const FROM = 'XP Client Academy <noreply@mail.example.test>'

const QUOTE = {
  kind: 'quote' as const, name: 'Moussa Sow', email: 'moussa@entreprise.test', company: 'Banque <Exemple> & Fils',
  headcount: 1200, courses: 'Pack Conseiller\nC1-F1', phone: '+221 77 123 45 67', message: 'Démarrage en janvier.',
  offer: 'pack-entreprises',
}
const CONTACT = {
  kind: 'contact' as const, name: 'Awa Ndiaye', email: 'awa@example.test', service: 'online' as const,
  subject: 'Question sur C1-F1', message: 'Bonjour,\n<script>alert(1)</script>', offer: null,
}
const params = (request: typeof QUOTE | typeof CONTACT) => ({
  from: FROM, to: 'contact@xpclient-academy.com', replyTo: request.email,
  data: { request, reference: 'req-123', receivedAt: '27 novembre 2026 à 10:00' },
})

beforeEach(() => {
  provider.calls = []
  provider.result = { data: { id: 'msg_1' }, error: null }
  provider.throws = null
})
afterAll(() => { process.env = { ...ORIGINAL_ENV } })

describe('ADM-17 · sendProspectRequestEmail — accepted means an id', { timeout: 30_000 }, () => {
  it('sends once, from the verified sender, to the academy, reply-to the visitor, and returns the id', async () => {
    const { sendProspectRequestEmail } = await loadEmail(KEY)
    expect(await sendProspectRequestEmail(params(QUOTE))).toEqual({ accepted: true, messageId: 'msg_1' })
    expect(provider.calls).toHaveLength(1)
    const [call] = provider.calls
    expect(call.from).toBe(FROM)
    expect(call.to).toBe('contact@xpclient-academy.com')
    expect(call.reply_to).toBe('moussa@entreprise.test')
  })

  it('a provider error is NOT accepted, and comes back as a code without the provider text', async () => {
    provider.result = { data: null, error: { name: 'validation_error', message: 'The domain is not verified for this key' } }
    const { sendProspectRequestEmail } = await loadEmail(KEY)
    const r = await sendProspectRequestEmail(params(CONTACT))
    expect(r).toEqual({ accepted: false, code: 'provider_validation_error' })
  })

  it('an answer with no id is NOT accepted', async () => {
    provider.result = { data: null, error: null }
    const { sendProspectRequestEmail } = await loadEmail(KEY)
    expect(await sendProspectRequestEmail(params(CONTACT))).toEqual({ accepted: false, code: 'provider_no_message_id' })
  })

  it('a thrown exception is NOT accepted', async () => {
    provider.throws = new Error('socket hang up')
    const { sendProspectRequestEmail } = await loadEmail(KEY)
    expect(await sendProspectRequestEmail(params(CONTACT))).toEqual({ accepted: false, code: 'provider_unreachable' })
  })

  it('dry-run is NOT accepted, and nothing reaches the provider', async () => {
    const { sendProspectRequestEmail } = await loadEmail({})
    expect(await sendProspectRequestEmail(params(CONTACT))).toEqual({ accepted: false, code: 'mailer_disabled' })
    expect(provider.calls).toHaveLength(0)
  })

  it('no sender is NOT accepted, and nothing reaches the provider — there is no fallback domain', async () => {
    const { sendProspectRequestEmail } = await loadEmail(KEY)
    expect(await sendProspectRequestEmail({ ...params(CONTACT), from: undefined })).toEqual({ accepted: false, code: 'sender_unconfigured' })
    expect(await sendProspectRequestEmail({ ...params(CONTACT), from: '  ' })).toEqual({ accepted: false, code: 'sender_unconfigured' })
    expect(provider.calls).toHaveLength(0)
  })

  it('normalises provider error names to a storable code', async () => {
    const { providerErrorCode } = await loadEmail(KEY)
    expect(providerErrorCode('rate_limit_exceeded')).toBe('provider_rate_limit_exceeded')
    expect(providerErrorCode('invalid_api_Key')).toBe('provider_invalid_api_key')
    expect(providerErrorCode(undefined)).toBe('provider_error')
    expect(providerErrorCode('x'.repeat(200))).toMatch(/^[a-z0-9_]{1,64}$/)
  })
})

describe('ADM-17 · what the manager reads', { timeout: 30_000 }, () => {
  it('a quote is tagged « [Demande de devis entreprise] » and carries every field, in French', async () => {
    const { sendProspectRequestEmail } = await loadEmail(KEY)
    await sendProspectRequestEmail(params(QUOTE))
    const [call] = provider.calls
    expect(call.subject).toMatch(/^\[Demande de devis entreprise\] Banque <Exemple> & Fils — 1\s?200 personnes ou licences$/)
    for (const s of ['Entreprise : Banque <Exemple> & Fils', 'Nom du contact : Moussa Sow', 'E-mail : moussa@entreprise.test',
      'Téléphone : +221 77 123 45 67', 'Formations souhaitées : Pack Conseiller', 'Offre consultée : Pack Entreprises',
      'Référence de la demande : req-123', 'Démarrage en janvier.']) {
      expect(call.text).toContain(s)
    }
    expect(call.text).toMatch(/Nombre de collaborateurs ou de licences : 1\s?200/)
    expect(call.html).toContain('Banque &lt;Exemple&gt; &amp; Fils')
    expect(call.html).not.toContain('<Exemple>')
  })

  it('a question is tagged « [Contact XP Client] » with its subject, and its message is escaped', async () => {
    const { sendProspectRequestEmail } = await loadEmail(KEY)
    await sendProspectRequestEmail(params(CONTACT))
    const [call] = provider.calls
    expect(call.subject).toBe('[Contact XP Client] Question sur C1-F1')
    for (const s of ['Nom : Awa Ndiaye', 'E-mail : awa@example.test', 'Service : Formation en ligne', 'Sujet : Question sur C1-F1']) {
      expect(call.text).toContain(s)
    }
    expect(call.html).not.toContain('<script>')
    expect(call.html).toContain('&lt;script&gt;')
  })
})

describe('ADM-17 · no fallback to the old domain anywhere on the contact path', () => {
  const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')
  it('the recipient, the action, the procedure and the template never name it', () => {
    for (const f of ['lib/email/contact-recipient.ts', 'app/(public)/contact/actions.ts', 'app/(public)/contact/ContactForm.tsx',
      'lib/prospects/submit.ts', 'lib/prospects/request.ts', 'lib/email/templates/prospect-request.ts']) {
      expect(read(f), f).not.toMatch(/smileycx/i)
    }
  })

  it('the contact action reads the provider answer through the receipt, never a bare await', () => {
    const src = read('lib/prospects/submit.ts')
    expect(src).toMatch(/receipt\.accepted/)
    expect(read('app/(public)/contact/actions.ts')).not.toMatch(/new Resend\(/)
  })
})

describe('ADM-17 · the manager is told of each sale and failed payment', { timeout: 30_000 }, () => {
  const ORDER = { kind: 'order_completed' as const, productTitle: 'Pack Conseiller', amount: '37 900 FCFA', reference: 'XP-REF-1', occurredAt: '27 novembre 2026 à 10:00' }

  it('a new order: from EMAIL_FROM, to the academy, with product, amount and reference', async () => {
    const { sendManagerPaymentNotification } = await loadEmail({ ...KEY, EMAIL_FROM: FROM })
    expect(await sendManagerPaymentNotification('contact@xpclient-academy.com', ORDER)).toEqual({ accepted: true, messageId: 'msg_1' })
    const [call] = provider.calls
    expect(call).toMatchObject({ from: FROM, to: 'contact@xpclient-academy.com', subject: 'Nouvelle commande — Pack Conseiller — 37 900 FCFA' })
    for (const s of ['Formation ou pack : Pack Conseiller', 'Montant : 37 900 FCFA', 'Référence : XP-REF-1', 'Admin > Paiements']) {
      expect(call.text).toContain(s)
    }
  })

  it('a failed and a cancelled payment are named as such', async () => {
    const { sendManagerPaymentNotification } = await loadEmail({ ...KEY, EMAIL_FROM: FROM })
    await sendManagerPaymentNotification('contact@xpclient-academy.com', { ...ORDER, kind: 'payment_failed', outcome: 'failed' })
    await sendManagerPaymentNotification('contact@xpclient-academy.com', { ...ORDER, kind: 'payment_failed', outcome: 'cancelled' })
    expect(provider.calls[0].subject).toBe('Paiement échoué — Pack Conseiller — XP-REF-1')
    expect(provider.calls[1].subject).toBe('Paiement annulé — Pack Conseiller — XP-REF-1')
    expect(provider.calls[0].text).toMatch(/Aucun accès n’a été ouvert/)
  })

  it('without EMAIL_FROM nothing is sent — no fallback sender', async () => {
    const { sendManagerPaymentNotification } = await loadEmail(KEY)
    expect(await sendManagerPaymentNotification('contact@xpclient-academy.com', ORDER)).toEqual({ accepted: false, code: 'sender_unconfigured' })
    expect(provider.calls).toHaveLength(0)
  })
})
