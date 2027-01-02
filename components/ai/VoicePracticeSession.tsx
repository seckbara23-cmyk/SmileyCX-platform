'use client'

import { useEffect, useRef, useState } from 'react'
import { Mic, Loader2, PhoneOff, AlertTriangle, RotateCcw, ArrowRight } from 'lucide-react'
import {
  startVoiceSession,
  saveAiTurns,
  completeAiSession,
  reportVoiceNotStarted,
} from '@/app/actions/ai-practice'
import {
  VOICE_ATTEMPTS_PER_LESSON, VOICE_CLIENT_GRACE_SECONDS, VOICE_CONNECT_TIMEOUT_SECONDS, VOICE_MAX_CONVERSATION_SECONDS,
  VOICE_UNAVAILABLE_FR, formatVoiceDurationFr,
} from '@/lib/voice/limits'

/**
 * CX-RAPID-09 (VOC-03): what the learner reads when the microphone cannot be
 * used. The browser is asked BEFORE the server, so none of these uses an attempt.
 */
export const NO_ATTEMPT_USED_FR = 'Aucun essai n’a été décompté.'
export function microphoneErrorFr(name: string): string {
  switch (name) {
    case 'NotFoundError':
    case 'OverconstrainedError':
      return `Aucun micro n’a été détecté. Branchez un micro, puis réessayez. ${NO_ATTEMPT_USED_FR}`
    case 'NotReadableError':
    case 'AbortError':
      return `Le micro est déjà utilisé par une autre application. Fermez-la, puis réessayez. ${NO_ATTEMPT_USED_FR}`
    default:
      return `Accès au micro refusé. Autorisez le microphone dans votre navigateur, puis réessayez. ${NO_ATTEMPT_USED_FR}`
  }
}

/** After the server started the attempt, an interruption still counts it (proposed CGV art. 8). */
export const ATTEMPT_USED_FR = 'Cet essai a été décompté.'

/**
 * VOC-07: the conversation never started. What the learner reads depends on the
 * server's answer, never on a guess: given back, counted, or unknown when even
 * the report could not get through.
 */
export const OTHER_NETWORK_FR = 'Si cela se répète, essayez avec un autre réseau : certains réseaux d’entreprise bloquent la voix.'
export function notStartedFr(res: { counted?: boolean; error?: string } | null): string {
  if (!res || res.error || res.counted === undefined) {
    return 'La connexion a échoué. Vérifiez votre connexion internet, puis rechargez la page : elle vous dira combien d’essais il vous reste.'
  }
  return res.counted
    ? `La connexion au service vocal a échoué. ${ATTEMPT_USED_FR} ${OTHER_NETWORK_FR}`
    : `${VOICE_UNAVAILABLE_FR} ${OTHER_NETWORK_FR}`
}

const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`

// ── Voice state machine (French-labelled) ─────────────────────────────────────
type VoiceState = 'micro' | 'connexion' | 'ecoute' | 'client' | 'termine' | 'erreur'

interface StateMeta { label: string; dot: string }

function stateMeta(s: VoiceState, personaName: string): StateMeta {
  switch (s) {
    case 'micro':     return { label: 'Micro requis…',              dot: 'bg-amber-400 animate-pulse' }
    case 'connexion': return { label: 'Connexion…',                 dot: 'bg-amber-400 animate-pulse' }
    case 'ecoute':    return { label: 'Écoute — à vous de parler',  dot: 'bg-green-400 animate-pulse' }
    case 'client':    return { label: `${personaName} répond…`,     dot: 'bg-sky-400 animate-pulse' }
    case 'termine':   return { label: 'Terminé',                    dot: 'bg-white/40' }
    case 'erreur':    return { label: 'Erreur',                     dot: 'bg-red-400' }
  }
}

interface TranscriptLine { speaker: 'learner' | 'agent'; text: string }
interface BufferedTurn { speaker: 'learner' | 'agent'; transcript: string; turnIndex: number }

interface Conversation {
  endSession: () => Promise<void>
}

// Diagnostic logger for the voice startup flow. Always logs to the console
// (works in production too — open DevTools to see the exact failing step).
function vlog(step: string, data?: unknown) {
  // eslint-disable-next-line no-console
  console.log(`[voice] ${step}`, data ?? '')
}
function verror(step: string, data?: unknown) {
  // eslint-disable-next-line no-console
  console.error(`[voice] FAILED at ${step}`, data ?? '')
}

const IS_DEV = process.env.NODE_ENV === 'development'

/** In dev, append the technical detail to the learner-facing message. */
function withDetail(message: string, detail?: string): string {
  return IS_DEV && detail ? `${message} [${detail}]` : message
}

interface Props {
  scenarioId:  string
  personaName: string
  pilotMode:   boolean
  anonId?:     string
  onComplete:  (_sessionId: string) => void
  /** XP-F2-01: the server needs the learner's voice consent first. */
  onConsentRequired?: () => void
  onCancel:    () => void
  /** CX-RAPID-09 (VOC-04): attempts per lesson, for « Essais restants : n sur 5 ». */
  attemptsLimit?: number
  /** CX-RAPID-09 (VOC-04): the server started an attempt; `remaining` is after this one. */
  onAttemptsUsed?: (_remaining: number) => void
  /** CX-RAPID-09 (VOC-05): the server refused because no attempt can start. */
  onAttemptsRefused?: (_reason: 'attempts_exhausted' | 'no_access_period', _messageFr: string) => void
}

export default function VoicePracticeSession({
  scenarioId, personaName, pilotMode, anonId, onComplete, onCancel, onConsentRequired,
  attemptsLimit = VOICE_ATTEMPTS_PER_LESSON, onAttemptsUsed, onAttemptsRefused,
}: Props) {
  const [state,      setState]      = useState<VoiceState>('micro')
  const [error,      setError]      = useState('')
  const [lines,      setLines]      = useState<TranscriptLine[]>([])
  /** CX-RAPID-09: seconds since the call connected, against the per-attempt cap. */
  const [elapsed,    setElapsed]    = useState<number | null>(null)
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  const conversationRef = useRef<Conversation | null>(null)
  /** XP-F2-01: the visible attempt counter. */
  const [attemptsRemaining, setAttemptsRemaining] = useState<number | null>(null)
  const sessionIdRef    = useRef<string | null>(null)
  const startedAtRef    = useRef(0)
  const bufferRef       = useRef<BufferedTurn[]>([])
  const turnIndexRef    = useRef(0)
  const saveChainRef    = useRef<Promise<void>>(Promise.resolve())
  const endingRef       = useRef(false)   // learner clicked Terminer (normal end)
  // VOICE-A1 F-2: two distinct facts, previously conflated into one ref.
  //   finalizingRef — a finalisation is IN FLIGHT (re-entrancy lock)
  //   finalizedRef  — the server has CONFIRMED a terminal state
  // Collapsing them let a caller claim finalisation it never performed, which
  // is exactly how a navigated-away session stayed `active` for ever.
  const finalizingRef   = useRef(false)
  const finalizedRef    = useRef(false)
  const unmountedRef    = useRef(false)
  /**
   * VOC-07: each start is a run of its own. `launchedRef` turns true when the
   * conversation really starts; a run that was given up (`runRef` moved on) can
   * no longer change the screen, and a line that opens late is closed at once,
   * so the microphone never stays open behind a page that says it is over.
   */
  const runRef          = useRef(0)
  const launchedRef     = useRef(false)
  /** The provider's id of the running conversation, known as soon as it starts. */
  const conversationIdRef = useRef<string | undefined>(undefined)
  const transcriptRef   = useRef<HTMLDivElement>(null)

  const anon = pilotMode ? anonId : undefined

  // ── Persistence (serialized to avoid races) ────────────────────────────────
  function flushTurns(): Promise<void> {
    saveChainRef.current = saveChainRef.current.then(async () => {
      const sid = sessionIdRef.current
      if (!sid || bufferRef.current.length === 0) return
      const batch = bufferRef.current.splice(0)
      const res = await saveAiTurns({ sessionId: sid, anonId: anon, turns: batch })
      if (res.error) bufferRef.current.unshift(...batch)  // re-queue on failure
    })
    return saveChainRef.current
  }

  function addTurn(speaker: 'learner' | 'agent', text: string) {
    const trimmed = text.trim()
    if (!trimmed) return
    bufferRef.current.push({ speaker, transcript: trimmed, turnIndex: turnIndexRef.current++ })
    if (!unmountedRef.current) setLines(prev => [...prev, { speaker, text: trimmed }])
    if (bufferRef.current.length >= 2) void flushTurns()
  }

  /**
   * The single lifecycle authority. Every terminal path goes through here.
   *
   * VOICE-A1 F-2: finalisation is only CLAIMED once the server has confirmed
   * it. The old code set the guard on entry, so any path that set it without
   * persisting — the unmount cleanup did exactly that — permanently blocked
   * every later attempt and left the row `active`.
   *
   * `flushTurns()` is awaited BEFORE the terminal write so the last learner and
   * agent turns are never lost to a finalisation that raced ahead of them.
   *
   * Provider-independent by design: the application session becomes terminal
   * whether or not ElevenLabs acknowledges shutdown. The server is idempotent,
   * so a duplicate reaching it is a no-op rather than a rewrite.
   */
  /**
   * CX-RAPID-09: the per-attempt cap, on the screen. The agent ends the call at
   * the cap; if it was provisioned without one, the screen ends it a few seconds
   * later as a normal end, so an attempt never runs on unbounded.
   */
  function startTimer() {
    stopTimer()
    const t0 = Date.now()
    setElapsed(0)
    timerRef.current = setInterval(() => {
      const s = Math.floor((Date.now() - t0) / 1000)
      if (!unmountedRef.current) setElapsed(s)
      if (s >= VOICE_MAX_CONVERSATION_SECONDS + VOICE_CLIENT_GRACE_SECONDS) void handleEnd()
    }, 1000)
  }
  function stopTimer() {
    if (timerRef.current) clearInterval(timerRef.current)
    timerRef.current = null
  }

  async function finalize(status: 'completed' | 'abandoned', isError: boolean, message?: string) {
    stopTimer()
    if (finalizedRef.current || finalizingRef.current) return
    finalizingRef.current = true
    const sid = sessionIdRef.current
    const durationSeconds = startedAtRef.current
      ? Math.round((Date.now() - startedAtRef.current) / 1000)
      : undefined
    try {
      await flushTurns()
      if (sid) {
        // XP-F2-01: the provider's conversation id, so the post-call analysis can be read.
        const providerConversationId = conversationIdRef.current
        const res = await completeAiSession({ sessionId: sid, anonId: anon, status, durationSeconds, providerConversationId })
        // Claim finalisation ONLY on a confirmed terminal state. On failure the
        // flag stays false so a later path (unmount, disconnect) can retry.
        if (!res?.error) finalizedRef.current = true
      } else {
        // No session row was ever created — there is nothing to make terminal.
        finalizedRef.current = true
      }
    } finally {
      finalizingRef.current = false
    }
    if (unmountedRef.current) return
    if (isError) { setError(message ?? 'Une erreur est survenue.'); setState('erreur') }
    else setState('termine')
  }

  /**
   * VOC-07: ends a run whose conversation never started. The server closes the
   * session and says whether the attempt is given back; the counter follows it.
   * Safe to call twice: only the first call reports.
   */
  async function giveUpBeforeStart(): Promise<{ counted?: boolean; error?: string } | null> {
    runRef.current++
    const sid = sessionIdRef.current
    if (!sid) return null
    sessionIdRef.current = null
    finalizedRef.current = true
    const res = await reportVoiceNotStarted({ sessionId: sid }).catch(() => null)
    if (!unmountedRef.current && typeof res?.attemptsRemaining === 'number') {
      setAttemptsRemaining(res.attemptsRemaining)
      onAttemptsUsed?.(res.attemptsRemaining)
    }
    return res
  }

  // ── Start the live session ──────────────────────────────────────────────────
  async function start() {
    const run = ++runRef.current
    const stale = () => run !== runRef.current || unmountedRef.current
    launchedRef.current = false
    conversationRef.current = null
    conversationIdRef.current = undefined
    setError('')
    finalizedRef.current = false
    endingRef.current    = false
    setState('micro')

    // 1. Microphone permission / browser support.
    vlog('1/4 getUserMedia: requesting microphone')
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) {
      verror('getUserMedia', 'navigator.mediaDevices.getUserMedia unavailable (unsupported browser or insecure context)')
      setError('Votre navigateur ne prend pas en charge le microphone. Essayez Chrome, Edge ou Firefox à jour.')
      setState('erreur')
      return
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
      stream.getTracks().forEach(t => t.stop())
      vlog('1/4 getUserMedia: OK (permission granted)')
    } catch (e) {
      const err = e as DOMException
      verror('getUserMedia', { name: err.name, message: err.message })
      setError(withDetail(microphoneErrorFr(err.name), `${err.name}: ${err.message}`))
      setState('erreur')
      return
    }

    // 2. Server: create session + signed URL (API key never leaves the server).
    vlog('2/4 startVoiceSession: calling server action', { scenarioId })
    const res = await startVoiceSession({ scenarioId, anonId: anon })
    // VOC-07: the learner left while the server was answering. Nothing started.
    if (stale()) {
      if (res.sessionId) void reportVoiceNotStarted({ sessionId: res.sessionId }).catch(() => {})
      return
    }
    // XP-F2-01: no consent yet — the parent shows the consent step.
    if (res.reason === 'consent_required' && onConsentRequired) {
      onConsentRequired()
      return
    }
    if (typeof res.attemptsRemaining === 'number') {
      setAttemptsRemaining(res.attemptsRemaining)
      onAttemptsUsed?.(res.attemptsRemaining)
    }
    if ((res.reason === 'attempts_exhausted' || res.reason === 'no_access_period') && res.error) {
      setAttemptsRemaining(0)
      onAttemptsRefused?.(res.reason, res.error)
    }
    if (res.error || !res.sessionId || !res.signedUrl) {
      verror('startVoiceSession (server)', {
        error:  res.error,
        reason: res.reason,
        detail: res.detail,
        hasSessionId: !!res.sessionId,
        hasSignedUrl: !!res.signedUrl,
      })
      setError(withDetail(
        res.reason === 'not_configured'
          ? "La pratique vocale n'est pas encore configurée pour cette leçon."
          : (res.error ?? 'Connexion à la pratique vocale impossible.'),
        res.detail
      ))
      setState('erreur')
      return
    }
    try {
      const u = new URL(res.signedUrl)
      vlog('2/4 startVoiceSession: OK', { sessionId: res.sessionId, wsHost: u.host, wsPath: u.pathname })
    } catch { vlog('2/4 startVoiceSession: OK (signed URL unparseable for logging)') }
    sessionIdRef.current = res.sessionId
    startedAtRef.current = Date.now()
    setState('connexion')

    // 3. Connect the ElevenLabs conversation.
    try {
      vlog('3/4 SDK: importing @11labs/client')
      const { Conversation } = await import('@11labs/client')
      vlog('3/4 SDK: imported — starting session (WebSocket connect)')
      const opening = Conversation.startSession({
        signedUrl: res.signedUrl,
        onConnect:      ({ conversationId }: { conversationId: string }) => {
          vlog('4/4 WebSocket: connected', { conversationId })
          if (stale()) return
          launchedRef.current = true
          conversationIdRef.current = conversationId
          setState('ecoute')
          startTimer()
        },
        onStatusChange: ({ status }: { status: string }) => {
          vlog('WebSocket status', status)
          if (!stale() && status === 'connecting') setState('connexion')
        },
        onModeChange:   ({ mode }: { mode: 'speaking' | 'listening' }) => {
          if (!stale()) setState(mode === 'speaking' ? 'client' : 'ecoute')
        },
        onMessage:      ({ message, source }: { message: string; source: 'user' | 'ai' }) => {
          if (run === runRef.current) addTurn(source === 'ai' ? 'agent' : 'learner', message)
        },
        onError:        (message: string, context?: unknown) => {
          verror('conversation onError', { message, context })
          if (run !== runRef.current || !launchedRef.current) return
          void finalize('abandoned', true, withDetail(`Une erreur est survenue pendant la conversation. ${ATTEMPT_USED_FR}`, message))
        },
        onDisconnect:   (details: { reason: string; message?: string; context?: Event | CloseEvent }) => {
          const closeEvent = details.context as CloseEvent | undefined
          verror('onDisconnect', {
            reason:      details.reason,
            message:     details.message,
            closeCode:   closeEvent?.code,
            closeReason: closeEvent?.reason,
            wasClean:    closeEvent?.wasClean,
          })
          // Normal end (learner pressed Terminer) → completed; otherwise a drop.
          // CX-RAPID-09: the agent closing the call (its ending, or the duration
          // cap) is a normal end too, not an interruption.
          if (finalizedRef.current || run !== runRef.current || !launchedRef.current) return
          if (endingRef.current || details.reason === 'agent') void finalize('completed', false)
          else void finalize('abandoned', true, withDetail(
            `La connexion a été interrompue. ${ATTEMPT_USED_FR}`,
            `${details.reason}${closeEvent?.code ? ` ws-close ${closeEvent.code} ${closeEvent.reason ?? ''}` : ''}${details.message ? ` — ${details.message}` : ''}`
          ))
        },
      }) as unknown as Promise<Conversation>
      // A line that opens after the run was given up is closed, never used.
      opening.then(late => { if (stale()) late.endSession().catch(() => {}) }, () => {})
      let timer: ReturnType<typeof setTimeout> | undefined
      const opened = await Promise.race([
        opening,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('no answer in time')), VOICE_CONNECT_TIMEOUT_SECONDS * 1000)
        }),
      ]).finally(() => clearTimeout(timer))
      if (stale()) return
      conversationRef.current = opened
      vlog('3/4 SDK: startSession resolved (conversation object ready)')
    } catch (e) {
      const err = e as Error
      verror('SDK startSession threw', { name: err?.name, message: err?.message, stack: err?.stack })
      // « Terminer » or leaving the page already dealt with it.
      if (stale()) return
      const outcome = await giveUpBeforeStart()
      if (unmountedRef.current) return
      setError(withDetail(notStartedFr(outcome), `SDK: ${err?.message ?? 'connection'}`))
      setState('erreur')
    }
  }

  async function handleEnd() {
    // VOC-07: ending before the conversation started is not a completed exercise,
    // and it is not an attempt either: back to the start, with the counter.
    if (!launchedRef.current) {
      await giveUpBeforeStart()
      if (!unmountedRef.current) onCancel()
      return
    }
    endingRef.current = true
    try { await conversationRef.current?.endSession() } catch { /* onDisconnect handles it */ }
    // Safety net if the SDK never fires onDisconnect.
    if (!finalizedRef.current) await finalize('completed', false)
  }

  // Auto-start on mount; clean up on unmount.
  useEffect(() => {
    void start()
    return () => {
      unmountedRef.current = true
      stopTimer()
      const conv = conversationRef.current

      // ── VOICE-A1 F-2 ────────────────────────────────────────────────────
      //
      // Leaving the exercise is NOT completing it. A learner who navigates
      // away without using the completion flow abandons the session, and that
      // is a real lifecycle outcome which must be PERSISTED — not merely
      // flagged locally, which is what this cleanup used to do:
      //
      //     finalizedRef.current = true          // claimed…
      //     void flushTurns().then(() => conv.endSession())   // …never wrote
      //
      // That poisoned `finalize()` for the rest of the component's life, so
      // the `onDisconnect` its own `endSession()` triggered returned early and
      // the row stayed `active` for ever.
      //
      // `abandoned` deliberately grants no lesson credit and does not run the
      // competency engine — both are reserved for `completed`, and time spent
      // talking is not completion.
      //
      // The provider is told to stop AFTER our own state is settled: the
      // application lifecycle does not depend on ElevenLabs acknowledging it.
      const stopProvider = () => { conv?.endSession().catch(() => {}) }

      // VOC-07: left before the conversation started — reported as such, not as a used attempt.
      if (sessionIdRef.current && !launchedRef.current) void giveUpBeforeStart()
      else if (!finalizedRef.current) void finalize('abandoned', false).finally(stopProvider)
      else stopProvider()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Keep the transcript scrolled to the latest line.
  useEffect(() => {
    transcriptRef.current?.scrollTo({ top: transcriptRef.current.scrollHeight })
  }, [lines])

  const meta   = stateMeta(state, personaName)
  const active = state === 'connexion' || state === 'ecoute' || state === 'client'

  return (
    <div className="flex flex-col gap-4">
      {attemptsRemaining !== null && (
        <p className="text-xs text-white/55">
          Essais restants : {attemptsRemaining} sur {attemptsLimit}
        </p>
      )}
      {elapsed !== null && active && (
        <p className="text-xs text-white/55">
          Durée : {mmss(Math.min(elapsed, VOICE_MAX_CONVERSATION_SECONDS))} sur {mmss(VOICE_MAX_CONVERSATION_SECONDS)}.
          La conversation s’arrête d’elle-même après {formatVoiceDurationFr(VOICE_MAX_CONVERSATION_SECONDS)}.
        </p>
      )}
      {/* Status bar */}
      <div className="flex items-center justify-between gap-3 px-4 py-3 rounded-xl bg-white/[0.03] border border-white/10">
        <span className="flex items-center gap-2.5 text-sm font-semibold text-white/85">
          <span className={`w-2.5 h-2.5 rounded-full ${meta.dot}`} />
          {meta.label}
        </span>
        {active && (
          <button
            type="button"
            onClick={handleEnd}
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-red-500/15 text-red-300 text-xs font-semibold hover:bg-red-500/25 transition-colors"
          >
            <PhoneOff className="w-3.5 h-3.5" /> {state === 'connexion' ? 'Annuler' : 'Terminer la conversation'}
          </button>
        )}
      </div>

      {/* Error */}
      {state === 'erreur' && error && (
        <div className="flex items-start gap-2.5 px-4 py-3 rounded-xl bg-red-500/10 border border-red-500/30">
          <AlertTriangle className="w-4 h-4 text-red-300 shrink-0 mt-0.5" />
          <p className="text-sm text-red-200/90 leading-relaxed">{error}</p>
        </div>
      )}

      {/* Live transcript */}
      {lines.length > 0 && (
        <div
          ref={transcriptRef}
          className="max-h-72 overflow-y-auto flex flex-col gap-3 pr-1"
        >
          {lines.map((l, i) => (
            <div key={i} className={l.speaker === 'learner' ? 'text-right' : 'text-left'}>
              <p className={`text-[10px] font-bold uppercase tracking-widest mb-0.5 ${
                l.speaker === 'learner' ? 'text-white/70' : 'text-white/60'
              }`}>
                {l.speaker === 'learner' ? 'Vous' : personaName}
              </p>
              <p className={`inline-block text-sm leading-relaxed px-3.5 py-2 rounded-2xl ${
                l.speaker === 'learner'
                  ? 'bg-secondary/15 text-white/90'
                  : 'bg-white/[0.05] text-white/80'
              }`}>
                {l.text}
              </p>
            </div>
          ))}
        </div>
      )}

      {(state === 'connexion' || state === 'micro') && lines.length === 0 && (
        <div className="flex items-center gap-2.5 text-sm text-white/45 py-4">
          <Loader2 className="w-4 h-4 animate-spin" /> Préparation de la conversation…
        </div>
      )}

      {/* Terminal actions */}
      {(state === 'termine' || state === 'erreur') && (
        <div className="flex flex-wrap items-center gap-3">
          {sessionIdRef.current && (
            <button
              type="button"
              onClick={() => onComplete(sessionIdRef.current as string)}
              className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-primary text-white text-sm font-semibold hover:bg-primary/90 transition-all"
            >
              Passer à l&apos;auto-évaluation <ArrowRight className="w-4 h-4" />
            </button>
          )}
          {/* CX-RAPID-09 (VOC-05): no retry offered once no attempt remains. */}
          {attemptsRemaining !== 0 && (
            <button
              type="button"
              onClick={() => { setLines([]); setElapsed(null); bufferRef.current = []; turnIndexRef.current = 0; sessionIdRef.current = null; void start() }}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white/10 text-white/70 text-sm font-medium hover:bg-white/15 hover:text-white transition-all"
            >
              <RotateCcw className="w-4 h-4" /> Réessayer
            </button>
          )}
          {!sessionIdRef.current && (
            <button
              type="button"
              onClick={onCancel}
              className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl text-white/50 text-sm font-medium hover:text-white/80 transition-colors"
            >
              Retour
            </button>
          )}
        </div>
      )}

      {/* Hint while active */}
      {state === 'ecoute' && (
        <p className="flex items-center gap-2 text-xs text-white/40">
          <Mic className="w-3.5 h-3.5" /> Parlez naturellement — {personaName} vous écoute.
        </p>
      )}
    </div>
  )
}
