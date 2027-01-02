/**
 * CX-RAPID-09 — the client's voice scenarios VOC-01 to VOC-10 (and VOC-16) as
 * far as code can prove them, rendered in jsdom.
 *
 * Server actions and the ElevenLabs browser SDK are mocked: nothing here
 * reaches the provider. The server-side half (attempt ledger, outage, course
 * restriction) is in __tests__/security/xp-f2-voice-session-security.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, waitFor, cleanup, act } from '@testing-library/react'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('server-only', () => ({}))

type SdkOptions = {
  onConnect: (_a: { conversationId: string }) => void
  onDisconnect: (_d: { reason: string; message?: string }) => void
  onError: (_m: string) => void
}
const m = vi.hoisted(() => ({
  createAiSession: vi.fn(),
  completeAiSession: vi.fn(async () => ({ ok: true })),
  saveSelfAssessment: vi.fn(async () => ({ ok: true })),
  startVoiceSession: vi.fn(),
  saveAiTurns: vi.fn(async () => ({ ok: true })),
  reportVoiceNotStarted: vi.fn(),
  connect: null as null | ((_o: SdkOptions) => Promise<{ endSession: () => Promise<void> }>),
  getVoiceFeedback: vi.fn(),
  getSessionCoaching: vi.fn(async () => null),
  getVoiceConsentStatus: vi.fn(),
  acceptVoiceConsent: vi.fn(async () => ({ ok: true })),
  withdrawVoiceConsent: vi.fn(),
  deleteMyVoiceData: vi.fn(),
  endSession: vi.fn(async () => {}),
  sdk: [] as SdkOptions[],
}))
vi.mock('@/app/actions/ai-practice', () => ({
  createAiSession: m.createAiSession, completeAiSession: m.completeAiSession, saveSelfAssessment: m.saveSelfAssessment,
  startVoiceSession: m.startVoiceSession, reportVoiceNotStarted: m.reportVoiceNotStarted, saveAiTurns: m.saveAiTurns, getVoiceFeedback: m.getVoiceFeedback,
  getSessionCoaching: m.getSessionCoaching,
}))
vi.mock('@/app/actions/voice-consent', () => ({
  getVoiceConsentStatus: m.getVoiceConsentStatus, acceptVoiceConsent: m.acceptVoiceConsent,
  withdrawVoiceConsent: m.withdrawVoiceConsent, deleteMyVoiceData: m.deleteMyVoiceData,
}))
vi.mock('@/app/actions/ai-coach', () => ({ getSessionReport: vi.fn(), evaluateSessionWithClaude: vi.fn() }))
vi.mock('@11labs/client', () => ({
  Conversation: {
    startSession: vi.fn(async (o: SdkOptions) => {
      m.sdk.push(o)
      if (m.connect) return m.connect(o)
      return { endSession: m.endSession, getId: () => 'conv_test_0001' }
    }),
  },
}))

import VoicePracticeBlock from '@/components/ai/VoicePracticeBlock'
import { VOICE_CONSENT_ACK_FR } from '@/components/ai/VoiceConsentGate'
import type { VoiceScenario } from '@/app/actions/ai-practice'
import { personaById, publicPersona } from '@/lib/voice/personas'
import { personaSelfAssessment } from '@/lib/voice/self-assessment'
import {
  ATTEMPT_RULE_FR, VOICE_ATTEMPTS_EXHAUSTED_FR, VOICE_CLIENT_GRACE_SECONDS, VOICE_CONNECT_TIMEOUT_SECONDS, VOICE_MAX_CONVERSATION_SECONDS,
  formatVoiceDurationFr,
} from '@/lib/voice/limits'
import { measuredSeconds, summarizeVoiceUsage, formatMinutesFr } from '@/lib/voice/usage'

const root = process.cwd()
const read = (rel: string) => readFileSync(join(root, rel), 'utf8')
const amara = personaById('amara')
const UNAVAILABLE = 'L’entraînement vocal est momentanément indisponible. Aucun essai n’a été décompté. Réessayez dans quelques minutes.'

const scenario = (over: Partial<VoiceScenario> = {}): VoiceScenario => ({
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  slug: amara.scenarioSlug,
  title: 'Client confus',
  personaName: 'Amara',
  situation: amara.customer.situationFr,
  objectives: amara.observationCriteria.map(c => c.labelFr),
  selfAssessment: personaSelfAssessment(amara),
  voiceAvailable: true,
  briefing: null,
  persona: publicPersona(amara),
  attempts: { state: 'available', remaining: 5, limit: 5 },
  ...over,
})
const startButton = () => screen.getByRole('button', { name: /Commencer la conversation/ })
const microphone = (impl: () => Promise<unknown>) =>
  vi.stubGlobal('navigator', { ...navigator, mediaDevices: { getUserMedia: vi.fn(impl) } })
const micOk = () => microphone(async () => ({ getTracks: () => [] }))
let sessionCount = 0
const started = (remaining: number) => ({ sessionId: `S-${++sessionCount}`, signedUrl: 'wss://example.test/conv?token=T', attemptsRemaining: remaining })

/** Starts a conversation from the intro and waits for the SDK to be asked to connect. */
async function startConversation() {
  const before = m.sdk.length
  fireEvent.click(startButton())
  await waitFor(() => expect(m.sdk.length).toBe(before + 1))
  return m.sdk[m.sdk.length - 1]
}
/** Ends the call the way the agent does, then goes back to the start through the feedback screen. */
async function agentEndsThenBackToStart(sdk: SdkOptions) {
  await act(async () => { sdk.onConnect({ conversationId: 'conv_test_0001' }) })
  await act(async () => { sdk.onDisconnect({ reason: 'agent' }) })
  fireEvent.click(await screen.findByRole('button', { name: /Passer à l'auto-évaluation/ }))
  fireEvent.click(await screen.findByRole('button', { name: /Recommencer l’exercice/ }))
}

beforeEach(() => {
  for (const fn of Object.values(m)) if (typeof fn === 'function' && 'mockClear' in fn) (fn as ReturnType<typeof vi.fn>).mockClear()
  m.sdk.length = 0
  m.connect = null
  m.reportVoiceNotStarted.mockResolvedValue({ counted: false, attemptsRemaining: 5 })
  m.getVoiceConsentStatus.mockResolvedValue({ accepted: true, version: 'voix-1.0', textFr: 'Texte du consentement.' })
  m.getVoiceFeedback.mockResolvedValue({ feedback: { summaryFr: 'Résumé.', criteria: [], retryInvited: true } })
})
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.useRealTimers() })

describe('VOC-01: the message before the first attempt', () => {
  it('states the processing, asks « J’ai compris », links the privacy policy, and records the version only once ticked', async () => {
    m.getVoiceConsentStatus.mockResolvedValue({ accepted: false, version: 'voix-1.0', textFr: 'Texte du consentement.' })
    render(<VoicePracticeBlock scenario={scenario()} pilotMode={false} />)
    fireEvent.click(startButton())
    const accept = await screen.findByRole('button', { name: /Accepter et commencer/ })
    expect(screen.getByText(/Avant votre premier essai : le traitement de votre voix/)).toBeInTheDocument()
    expect(screen.getByText(/Texte du consentement\./)).toBeInTheDocument()
    const box = screen.getByRole('checkbox', { name: VOICE_CONSENT_ACK_FR })
    expect(VOICE_CONSENT_ACK_FR).toMatch(/^J’ai compris/)
    expect(box).not.toBeChecked()
    expect(accept).toBeDisabled()
    expect(screen.getByRole('link', { name: /Politique de confidentialité, article 6/ })).toHaveAttribute('href', '/privacy')
    fireEvent.click(box)
    fireEvent.click(accept)
    await waitFor(() => expect(m.acceptVoiceConsent).toHaveBeenCalledWith({ version: 'voix-1.0', accepted: true }))
    expect(m.startVoiceSession).not.toHaveBeenCalled() // jsdom has no microphone
  })
})

describe('VOC-02/04: microphone accepted, the exercise runs, and the counter goes down with each attempt', () => {
  it('« Essais restants : n sur 5 » before, during and after each attempt, without reloading the page', async () => {
    micOk()
    render(<VoicePracticeBlock scenario={scenario()} pilotMode={false} />)
    expect(screen.getByText(/^Essais restants : 5 sur 5\./)).toBeInTheDocument()
    expect(screen.getByText(ATTEMPT_RULE_FR, { exact: false })).toBeInTheDocument()

    m.startVoiceSession.mockResolvedValueOnce(started(4))
    const first = await startConversation()
    expect(await screen.findByText('Essais restants : 4 sur 5')).toBeInTheDocument()
    await agentEndsThenBackToStart(first)
    // The agent ending the call is a normal end, recorded as completed, without an error.
    expect(m.completeAiSession).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed', providerConversationId: 'conv_test_0001' }))
    expect(await screen.findByText(/^Essais restants : 4 sur 5\./)).toBeInTheDocument()

    m.startVoiceSession.mockResolvedValueOnce(started(3))
    await startConversation()
    expect(await screen.findByText('Essais restants : 3 sur 5')).toBeInTheDocument()
  })
})

describe('VOC-05: the sixth attempt is blocked, the lesson is not', () => {
  it('the fifth attempt leaves 0: no « Réessayer », and back at the start the button is disabled with the reason', async () => {
    micOk()
    render(<VoicePracticeBlock scenario={scenario({ attempts: { state: 'available', remaining: 1, limit: 5 } })} pilotMode={false} />)
    m.startVoiceSession.mockResolvedValueOnce(started(0))
    const last = await startConversation()
    expect(await screen.findByText('Essais restants : 0 sur 5')).toBeInTheDocument()
    await act(async () => { last.onConnect({ conversationId: 'conv_test_0001' }) })
    await act(async () => { last.onDisconnect({ reason: 'agent' }) })
    expect(await screen.findByRole('button', { name: /Passer à l'auto-évaluation/ })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Réessayer/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Passer à l'auto-évaluation/ }))
    fireEvent.click(await screen.findByRole('button', { name: /Recommencer l’exercice/ }))
    expect(await screen.findByRole('status')).toHaveTextContent(VOICE_ATTEMPTS_EXHAUSTED_FR)
    expect(VOICE_ATTEMPTS_EXHAUSTED_FR).toMatch(/Le reste de la leçon reste entièrement accessible/)
    expect(startButton()).toBeDisabled()
    expect(m.startVoiceSession).toHaveBeenCalledTimes(1)
  })

  it('a refusal at the start (used up in another tab) blocks the start button too', async () => {
    micOk()
    m.startVoiceSession.mockResolvedValueOnce({ error: VOICE_ATTEMPTS_EXHAUSTED_FR, reason: 'attempts_exhausted' })
    render(<VoicePracticeBlock scenario={scenario()} pilotMode={false} />)
    fireEvent.click(startButton())
    expect(await screen.findByText(VOICE_ATTEMPTS_EXHAUSTED_FR)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Réessayer/ })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: /Retour/ }))
    expect(await screen.findByRole('status')).toHaveTextContent(VOICE_ATTEMPTS_EXHAUSTED_FR)
    expect(startButton()).toBeDisabled()
  })
})

describe('VOC-03: microphone refused or missing', () => {
  for (const [name, text] of [
    ['NotAllowedError', /Accès au micro refusé/],
    ['SecurityError', /Accès au micro refusé/],
    ['NotFoundError', /Aucun micro n’a été détecté/],
    ['NotReadableError', /déjà utilisé par une autre application/],
  ] as const) {
    it(`${name}: a clear French message, no crash, the server never asked, no attempt used`, async () => {
      microphone(async () => { throw new DOMException('x', name) })
      render(<VoicePracticeBlock scenario={scenario()} pilotMode={false} />)
      fireEvent.click(startButton())
      expect(await screen.findByText(text)).toBeInTheDocument()
      expect(screen.getByText(/Aucun essai n’a été décompté\./)).toBeInTheDocument()
      expect(m.startVoiceSession).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: /Retour/ }))
      expect(await screen.findByText(/^Essais restants : 5 sur 5\./)).toBeInTheDocument()
    })
  }
})

describe('VOC-07: provider outage', () => {
  it('« momentanément indisponible », no attempt used: the counter is unchanged', async () => {
    micOk()
    m.startVoiceSession.mockResolvedValueOnce({ error: UNAVAILABLE })
    render(<VoicePracticeBlock scenario={scenario()} pilotMode={false} />)
    fireEvent.click(startButton())
    expect(await screen.findByText(UNAVAILABLE)).toBeInTheDocument()
    expect(m.sdk).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: /Retour/ }))
    expect(await screen.findByText(/^Essais restants : 5 sur 5\./)).toBeInTheDocument()
  })

  it('a drop after the start says so honestly: the attempt was used, and the session is closed as abandoned', async () => {
    micOk()
    m.startVoiceSession.mockResolvedValueOnce(started(4))
    render(<VoicePracticeBlock scenario={scenario()} pilotMode={false} />)
    const sdk = await startConversation()
    await act(async () => { sdk.onConnect({ conversationId: 'conv_test_0001' }) })
    await act(async () => { sdk.onDisconnect({ reason: 'error', message: 'network' }) })
    expect(await screen.findByText(/La connexion a été interrompue\. Cet essai a été décompté\./)).toBeInTheDocument()
    expect(m.completeAiSession).toHaveBeenCalledWith(expect.objectContaining({ status: 'abandoned' }))
  })
})

describe('VOC-07: the line never opens (outage after the start, or a network that blocks it)', () => {
  const block = (remaining = 5) => render(<VoicePracticeBlock scenario={scenario({ attempts: { state: 'available', remaining, limit: 5 } })} pilotMode={false} />)
  const refused = async () => { throw new Error('socket') }

  it('the attempt is given back, the counter goes up again, and the screen says so', async () => {
    micOk(); m.connect = refused
    m.startVoiceSession.mockResolvedValueOnce(started(4))
    block()
    fireEvent.click(startButton())
    expect(await screen.findByText(new RegExp(UNAVAILABLE))).toHaveTextContent(/essayez avec un autre réseau/)
    expect(screen.getByText('Essais restants : 5 sur 5')).toBeInTheDocument()
    expect(m.reportVoiceNotStarted).toHaveBeenCalledTimes(1)
    expect(m.completeAiSession).not.toHaveBeenCalled()
    // Nothing to assess: only « Réessayer » and « Retour ».
    expect(screen.queryByRole('button', { name: /Passer à l'auto-évaluation/ })).toBeNull()
    m.connect = null
    m.startVoiceSession.mockResolvedValueOnce(started(4))
    fireEvent.click(screen.getByRole('button', { name: /Réessayer/ }))
    await waitFor(() => expect(m.sdk).toHaveLength(2))
    expect(await screen.findByText('Essais restants : 4 sur 5')).toBeInTheDocument()
  })

  it('counted, or unknown: the screen repeats the server\'s answer and never guesses', async () => {
    micOk(); m.connect = refused
    m.startVoiceSession.mockResolvedValueOnce(started(3)).mockResolvedValueOnce(started(3))
    m.reportVoiceNotStarted.mockResolvedValueOnce({ counted: true, attemptsRemaining: 3 }).mockRejectedValueOnce(new Error('offline'))
    block()
    fireEvent.click(startButton())
    expect(await screen.findByText(/La connexion au service vocal a échoué\. Cet essai a été décompté\./)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Réessayer/ }))
    const unknown = await screen.findByText(/rechargez la page : elle vous dira combien d’essais il vous reste/)
    expect(unknown).not.toHaveTextContent(/décompté/)
  })

  it('no answer at all: the screen gives up by itself, and a line that opens later is closed at once', async () => {
    micOk()
    let open!: (_c: { endSession: () => Promise<void> }) => void
    m.connect = () => new Promise(r => { open = r })
    m.startVoiceSession.mockResolvedValueOnce(started(4))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    block()
    fireEvent.click(startButton())
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(m.sdk).toHaveLength(1)
    await act(async () => { await vi.advanceTimersByTimeAsync((VOICE_CONNECT_TIMEOUT_SECONDS - 2) * 1000) })
    expect(m.reportVoiceNotStarted).not.toHaveBeenCalled()
    await act(async () => { await vi.advanceTimersByTimeAsync(3000) })
    expect(m.reportVoiceNotStarted).toHaveBeenCalledTimes(1)
    expect(screen.getByText(new RegExp(UNAVAILABLE))).toBeInTheDocument()
    await act(async () => { m.sdk[0].onConnect({ conversationId: 'conv_late_0001' }); open({ endSession: m.endSession }) })
    expect(m.endSession).toHaveBeenCalledTimes(1)
    expect(screen.getByText(new RegExp(UNAVAILABLE))).toBeInTheDocument() // the late line changes nothing on screen
    expect(m.reportVoiceNotStarted).toHaveBeenCalledTimes(1)
  })

  it('« Annuler » while connecting goes back to the start: not a completed exercise, not an attempt', async () => {
    micOk()
    m.connect = () => new Promise(() => {})
    m.startVoiceSession.mockResolvedValueOnce(started(4))
    block()
    fireEvent.click(startButton())
    await waitFor(() => expect(m.sdk).toHaveLength(1))
    expect(screen.queryByRole('button', { name: /Terminer la conversation/ })).toBeNull()
    fireEvent.click(await screen.findByRole('button', { name: /Annuler/ }))
    expect(await screen.findByText(/^Essais restants : 5 sur 5\./)).toBeInTheDocument()
    expect(m.reportVoiceNotStarted).toHaveBeenCalledTimes(1)
    expect(m.completeAiSession).not.toHaveBeenCalled()
  })

  it('leaving the page while connecting, or while the server answers, reports it once', async () => {
    micOk()
    m.connect = () => new Promise(() => {})
    m.startVoiceSession.mockResolvedValueOnce(started(4))
    const page = block()
    fireEvent.click(startButton())
    await waitFor(() => expect(m.sdk).toHaveLength(1))
    page.unmount()
    await waitFor(() => expect(m.reportVoiceNotStarted).toHaveBeenCalledTimes(1))

    let answer!: (_r: unknown) => void
    m.startVoiceSession.mockImplementationOnce(() => new Promise(r => { answer = r }))
    const again = block()
    fireEvent.click(startButton())
    await waitFor(() => expect(m.startVoiceSession).toHaveBeenCalledTimes(2))
    again.unmount()
    await act(async () => { answer(started(4)) })
    await waitFor(() => expect(m.reportVoiceNotStarted).toHaveBeenCalledTimes(2))
    expect(m.sdk).toHaveLength(1) // no line was opened for a page that is gone
    expect(m.completeAiSession).not.toHaveBeenCalled()
  })
})

describe('VOC-14: the learner’s rights are reachable from the exercise', () => {
  it.each([false, true])('« Mes données vocales » opens, whatever the operating mode (pilot: %s)', async pilotMode => {
    render(<VoicePracticeBlock scenario={scenario()} pilotMode={pilotMode} />)
    fireEvent.click(screen.getByRole('button', { name: /Mes données vocales/ }))
    expect(await screen.findByRole('button', { name: /Supprimer mes données vocales/ })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Retirer/ })).toBeInTheDocument()
  })
})

describe('cost control: the per-attempt duration cap', () => {
  it('the screen shows the cap and ends the call itself just past it, as a normal end', async () => {
    micOk()
    m.startVoiceSession.mockResolvedValueOnce(started(4))
    render(<VoicePracticeBlock scenario={scenario()} pilotMode={false} />)
    expect(screen.getByText(new RegExp(`Chaque essai dure au plus ${formatVoiceDurationFr(VOICE_MAX_CONVERSATION_SECONDS)}`))).toBeInTheDocument()
    const sdk = await startConversation()
    vi.useFakeTimers()
    await act(async () => { sdk.onConnect({ conversationId: 'conv_test_0001' }) })
    expect(screen.getByText(/Durée : 0:00 sur 5:00/)).toBeInTheDocument()
    await act(async () => { vi.advanceTimersByTime((VOICE_MAX_CONVERSATION_SECONDS - 1) * 1000) })
    expect(m.endSession).not.toHaveBeenCalled()
    await act(async () => { vi.advanceTimersByTime((VOICE_CLIENT_GRACE_SECONDS + 2) * 1000) })
    expect(m.endSession).toHaveBeenCalled()
    vi.useRealTimers()
    await waitFor(() => expect(m.completeAiSession).toHaveBeenCalledWith(expect.objectContaining({ status: 'completed' })))
  })

  it('formats durations in French', () => {
    expect(formatVoiceDurationFr(300)).toBe('5 minutes')
    expect(formatVoiceDurationFr(90)).toBe('1 minute 30')
    expect(formatVoiceDurationFr(45)).toBe('45 secondes')
  })
})

describe('voice off: the lesson is exactly what it was', () => {
  const page = read('app/(learn)/learn/[courseSlug]/[moduleId]/[lessonId]/page.tsx')

  it('with no variable set, the lesson page neither asks for an exercise nor renders one', async () => {
    const flags = await import('@/lib/ai/flags')
    expect(flags.VOICE_PRACTICE_OPEN).toBe(false)
    expect(flags.VOICE_LESSON_PROBE).toBe(false)
  })

  it('one request and one block in the page, both behind the same flag, and no other word about voice', () => {
    expect(page.match(/fetchVoiceScenario\(/g)).toHaveLength(1)
    expect(page).toMatch(/if \(VOICE_LESSON_PROBE\) \{\s+fetchVoiceScenario\(lesson\.id\)/)
    expect(page.match(/^\s*<Voice[A-Z]\w*/gm)?.map(t => t.trim())).toEqual(['<VoicePracticeBlock'])
    expect(page).toMatch(/\{VOICE_LESSON_PROBE && voiceScenario && \(/)
    expect(page).not.toMatch(/bientôt disponible|🎤/)
  })
})

describe('VOC-08: cost per attempt is measurable', () => {
  const at = (s: number) => new Date(Date.UTC(2026, 10, 27, 10, 0, s)).toISOString()
  it('server timestamps, voice sessions only, finished only, each capped at the conversation limit', () => {
    const rows = [
      { scenario_id: 'A', mode: 'voice', status: 'completed', started_at: at(0), completed_at: at(150) },
      { scenario_id: 'A', mode: 'voice', status: 'abandoned', started_at: at(0), completed_at: at(3600) }, // closed late: capped
      { scenario_id: 'A', mode: 'voice', status: 'active', started_at: at(0), completed_at: null },
      { scenario_id: 'A', mode: 'self', status: 'completed', started_at: at(0), completed_at: at(900) },
      { scenario_id: 'A', mode: 'voice', status: 'abandoned', started_at: at(0), completed_at: at(30), duration_seconds: 0 }, // never started
    ]
    expect(rows.map(r => measuredSeconds(r))).toEqual([150, VOICE_MAX_CONVERSATION_SECONDS, null, null, null])
    expect(summarizeVoiceUsage(rows, 3)).toEqual({
      attempts: 3, finishedSessions: 2, measuredSeconds: 450, averageSecondsPerSession: 225, capSeconds: 300,
    })
    expect(summarizeVoiceUsage([], null)).toMatchObject({ attempts: null, averageSecondsPerSession: null })
    expect(formatMinutesFr(450)).toBe('7 min 30 s')
    expect(formatMinutesFr(null)).toBe('—')
  })

  it('the administrators\' voice page shows attempts and measured minutes, behind requirePlatformAdmin', () => {
    const admin = read('app/(admin)/admin/voice/page.tsx')
    expect(admin).toMatch(/await requirePlatformAdmin\(\)/)
    expect(admin).toContain(".from('voice_attempts').select('scenario_id')")
    expect(admin).toContain('summarizeVoiceUsage(')
    expect(admin).toContain('Usage et coût de l’entraînement vocal')
  })
})

describe('consistent texts', () => {
  it('the attempt rule on the screen is word for word the one the conditions of sale must state', () => {
    expect(ATTEMPT_RULE_FR).toBe(
      'Un essai est décompté au lancement de la conversation, même si elle est interrompue ensuite. ' +
      'Un refus d’accès au micro, ou une erreur survenue avant le lancement, ne consomme pas d’essai.')
  })
})
