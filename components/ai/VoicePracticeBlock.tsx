'use client'

import { useState, useEffect, useTransition } from 'react'
import { Mic, Target, Loader2, Info, AlertCircle } from 'lucide-react'
import {
  createAiSession,
  completeAiSession,
  saveSelfAssessment,
  type VoiceScenario,
} from '@/app/actions/ai-practice'
import VoicePracticeSession from './VoicePracticeSession'
import SelfAssessmentForm from './SelfAssessmentForm'
import SessionSummary from './SessionSummary'
import CoachBriefing from './CoachBriefing'
import CoachDebrief from './CoachDebrief'
import VoiceConsentGate from './VoiceConsentGate'
import VoiceFeedbackPanel from './VoiceFeedbackPanel'
import VoiceDataControls from './VoiceDataControls'
import { getVoiceConsentStatus } from '@/app/actions/voice-consent'
import { AI_COACH_ENABLED } from '@/lib/ai/flags'
import { ATTEMPT_RULE_FR, VOICE_ATTEMPTS_EXHAUSTED_FR, VOICE_MAX_CONVERSATION_SECONDS, formatVoiceDurationFr } from '@/lib/voice/limits'

const ANON_ID_KEY = 'ai_practice_anon_id'

/** Stable per-browser id for pilot (anonymous) learners; kept only in localStorage. */
function getAnonId(): string | undefined {
  try {
    let id = localStorage.getItem(ANON_ID_KEY)
    if (!id) {
      id = crypto.randomUUID()
      localStorage.setItem(ANON_ID_KEY, id)
    }
    return id
  } catch {
    return undefined
  }
}

type Phase = 'intro' | 'consent' | 'voice' | 'feedback' | 'coached' | 'assessment' | 'summary'

/**
 * XP-VOICE-FIX-01 — the attempt counter, shown before the learner starts, so a
 * learner with no attempt left is told so instead of being asked for the
 * microphone and refused afterwards. The server re-checks at the start.
 */
function AttemptNotice({ attempts }: { attempts: NonNullable<VoiceScenario['attempts']> }) {
  if (attempts.state === 'available') {
    // CX-RAPID-09 (VOC-04): the client's wording, and the cap on each attempt.
    return (
      <p id="voice-attempts" className="text-xs text-white/55">
        Essais restants : {attempts.remaining} sur {attempts.limit}. Chaque essai dure au plus{' '}
        {formatVoiceDurationFr(VOICE_MAX_CONVERSATION_SECONDS)}.
      </p>
    )
  }
  return (
    <div id="voice-attempts" role="status" className="flex items-start gap-2.5 px-4 py-3 rounded-xl bg-amber-500/10 border border-amber-500/30">
      <AlertCircle className="w-4 h-4 text-amber-300 shrink-0 mt-0.5" />
      <p className="text-xs text-amber-200/90 leading-relaxed">{attempts.messageFr}</p>
    </div>
  )
}

interface Props {
  scenario:  VoiceScenario
  pilotMode: boolean
}

export default function VoicePracticeBlock({ scenario, pilotMode }: Props) {
  const [phase,     setPhase]     = useState<Phase>('intro')
  const [sessionId, setSessionId] = useState<string | null>(null)
  const [answers,   setAnswers]   = useState<Record<string, number | string>>({})
  const [error,     setError]     = useState('')
  const [startedAt, setStartedAt] = useState(0)
  const [isPending, startTransition] = useTransition()
  const [anonId,    setAnonId]    = useState<string | undefined>(undefined)
  const [consent,   setConsent]   = useState<{ version: string; textFr: string } | null>(null)
  // CX-RAPID-09 (VOC-04): the page reads the counter once; each attempt then
  // updates it from the server's own answer, so it goes down without a reload.
  const [attemptsView, setAttemptsView] = useState<VoiceScenario['attempts']>(scenario.attempts)
  const attempts     = scenario.voiceAvailable ? attemptsView : null
  const voiceBlocked = !!attempts && attempts.state !== 'available'

  function handleAttemptsUsed(remaining: number) {
    setAttemptsView(prev => {
      const limit = prev?.limit ?? scenario.persona?.attemptsPerLesson ?? 5
      return remaining > 0
        ? { state: 'available', remaining, limit }
        : { state: 'attempts_exhausted', remaining: 0, limit, messageFr: VOICE_ATTEMPTS_EXHAUSTED_FR }
    })
  }

  function handleAttemptsRefused(reason: 'attempts_exhausted' | 'no_access_period', messageFr: string) {
    setAttemptsView(prev => ({ state: reason, remaining: 0, limit: prev?.limit ?? scenario.persona?.attemptsPerLesson ?? 5, messageFr }))
  }

  useEffect(() => {
    if (pilotMode) setAnonId(getAnonId())
  }, [pilotMode])

  // Self-assessment fallback path (no live voice): create a session up front so
  // the self-assessment feedback has a session to attach to.
  function handleStartSelfAssessment() {
    setError('')
    startTransition(async () => {
      const { sessionId: id, error: err } = await createAiSession({
        scenarioId: scenario.id,
        anonId:     pilotMode ? anonId : undefined,
      })
      if (err || !id) {
        setError(err ?? 'Impossible de démarrer la session.')
        return
      }
      setSessionId(id)
      setStartedAt(Date.now())
      setPhase('assessment')
    })
  }

  // Live voice completed → coach debrief when the coach flag is on (Phase 2A),
  // otherwise straight to the deterministic self-assessment (Phase 1 behavior).
  /** XP-F2-01: the voice processing needs the learner's consent before the first conversation. */
  function handleStartVoice() {
    setError('')
    startTransition(async () => {
      const status = await getVoiceConsentStatus()
      if (!status) {
        setError('L’entraînement vocal n’est pas disponible.')
        return
      }
      setConsent({ version: status.version, textFr: status.textFr })
      setPhase(status.accepted ? 'voice' : 'consent')
    })
  }

  function handleConsentRequired() {
    startTransition(async () => {
      const status = await getVoiceConsentStatus()
      if (status) setConsent({ version: status.version, textFr: status.textFr })
      setPhase('consent')
    })
  }

  function handleVoiceComplete(voiceSessionId: string) {
    setSessionId(voiceSessionId)
    setStartedAt(Date.now())
    setError('')
    // XP-F2-01: the persona's qualitative feedback comes first.
    setPhase('feedback')
  }

  function handleSubmit(submitted: Record<string, number | string>) {
    if (!sessionId) return
    setError('')
    startTransition(async () => {
      const durationSeconds = startedAt ? Math.round((Date.now() - startedAt) / 1000) : undefined
      const [complete, feedback] = await Promise.all([
        completeAiSession({ sessionId, anonId: pilotMode ? anonId : undefined, status: 'completed', durationSeconds }),
        saveSelfAssessment({ sessionId, anonId: pilotMode ? anonId : undefined, answers: submitted }),
      ])
      if (feedback.error || complete.error) {
        setError(feedback.error ?? complete.error ?? 'Enregistrement impossible.')
        return
      }
      setAnswers(submitted)
      setPhase('summary')
    })
  }

  function handleRetry() {
    setSessionId(null)
    setAnswers({})
    setError('')
    setPhase('intro')
  }

  return (
    <div className="mt-10 pt-8 border-t border-white/10">

      {/* Section header */}
      <div className="flex items-center gap-2.5 mb-4">
        <div className="w-7 h-7 rounded-lg bg-secondary/20 flex items-center justify-center">
          <Mic className="w-4 h-4 text-white/80" />
        </div>
        <div>
          <p className="text-[11px] font-bold text-white/40 uppercase tracking-widest">Pratique — Relation client</p>
          <h3 className="text-base font-bold text-white leading-snug">{scenario.title}</h3>
        </div>
      </div>

      {/* Scenario brief (all phases) */}
      {scenario.situation && (
        <p className="text-sm text-white/70 leading-relaxed mb-4">{scenario.situation}</p>
      )}

      {error && (
        <div className="mb-4 px-4 py-3 rounded-xl bg-red-500/10 border border-red-500/30 text-sm text-red-300">
          {error}
        </div>
      )}

      {/* Phase 2A: coach briefing replaces the plain intro when configured */}
      {phase === 'intro' && AI_COACH_ENABLED && scenario.briefing && (
        <div className="flex flex-col gap-5">
          {!scenario.voiceAvailable && (
            <div className="flex items-start gap-2.5 px-4 py-3 rounded-xl bg-white/[0.03] border border-white/10">
              <Info className="w-4 h-4 text-white/60 shrink-0 mt-0.5" />
              <p className="text-xs text-white/55 leading-relaxed">
                La conversation vocale avec {scenario.personaName} est en cours de configuration.
                En attendant, préparez votre approche puis évaluez-vous.
              </p>
            </div>
          )}
          {attempts && <AttemptNotice attempts={attempts} />}
          <CoachBriefing
            briefing={scenario.briefing}
            pending={isPending}
            disabled={(pilotMode && !anonId) || (scenario.voiceAvailable && voiceBlocked)}
            startLabel={scenario.voiceAvailable ? 'Commencer la conversation' : "Commencer l'auto-évaluation"}
            onStart={scenario.voiceAvailable ? handleStartVoice : handleStartSelfAssessment}
          />
        </div>
      )}

      {phase === 'intro' && !(AI_COACH_ENABLED && scenario.briefing) && (
        <div className="flex flex-col gap-5">
          {scenario.objectives.length > 0 && (
            <div>
              <p className="text-[11px] font-bold text-white/40 uppercase tracking-widest mb-2 flex items-center gap-1.5">
                <Target className="w-3.5 h-3.5" /> Vos objectifs
              </p>
              <ul className="flex flex-col gap-1.5">
                {scenario.objectives.map((o, i) => (
                  <li key={i} className="flex items-start gap-2 text-sm text-white/70 leading-relaxed">
                    <span className="text-white/60 mt-0.5">•</span> {o}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {scenario.voiceAvailable ? (
            <>
              <div className="flex items-start gap-2.5 px-4 py-3 rounded-xl bg-white/[0.03] border border-white/10">
                <Info className="w-4 h-4 text-white/60 shrink-0 mt-0.5" />
                <p className="text-xs text-white/55 leading-relaxed">
                  Vous allez parler avec {scenario.personaName} à voix haute. Autorisez votre
                  microphone, gérez l&apos;échange, puis évaluez-vous. Cliquez sur «&nbsp;Terminer la conversation&nbsp;»
                  quand vous avez fini. {ATTEMPT_RULE_FR}
                </p>
              </div>
              {attempts && <AttemptNotice attempts={attempts} />}
              <div>
                <button
                  type="button"
                  onClick={handleStartVoice}
                  disabled={isPending || voiceBlocked || (pilotMode && !anonId)}
                  aria-describedby={attempts ? 'voice-attempts' : undefined}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-primary text-white text-sm font-semibold hover:bg-primary/90 disabled:opacity-40 disabled:cursor-not-allowed transition-all"
                >
                  <Mic className="w-4 h-4" /> Commencer la conversation
                </button>
              </div>
            </>
          ) : (
            <>
              {/* No agent configured / voice unavailable → French setup notice + self-assessment fallback */}
              <div className="flex items-start gap-2.5 px-4 py-3 rounded-xl bg-white/[0.03] border border-white/10">
                <Info className="w-4 h-4 text-white/60 shrink-0 mt-0.5" />
                <p className="text-xs text-white/55 leading-relaxed">
                  La conversation vocale avec {scenario.personaName} est en cours de configuration.
                  En attendant, préparez votre approche puis évaluez-vous ci-dessous.
                </p>
              </div>
              <div>
                <button
                  type="button"
                  onClick={handleStartSelfAssessment}
                  disabled={isPending || (pilotMode && !anonId)}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-primary text-white text-sm font-semibold hover:bg-primary/90 disabled:opacity-40 disabled:cursor-not-allowed transition-all"
                >
                  {isPending ? <Loader2 className="w-4 h-4 animate-spin" /> : <Mic className="w-4 h-4" />}
                  Commencer l&apos;auto-évaluation
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {phase === 'voice' && (
        <VoicePracticeSession
          scenarioId={scenario.id}
          personaName={scenario.personaName}
          pilotMode={pilotMode}
          anonId={anonId}
          onComplete={handleVoiceComplete}
          onCancel={() => setPhase('intro')}
          onConsentRequired={handleConsentRequired}
          attemptsLimit={attempts?.limit ?? scenario.persona?.attemptsPerLesson}
          onAttemptsUsed={handleAttemptsUsed}
          onAttemptsRefused={handleAttemptsRefused}
        />
      )}

      {/* Phase 2A: deterministic coach debrief (summary + replay), then the
          Phase 1 self-assessment continues below. */}
      {phase === 'consent' && consent && (
        <VoiceConsentGate
          version={consent.version}
          textFr={consent.textFr}
          onAccepted={() => setPhase('voice')}
          onCancel={() => setPhase('intro')}
        />
      )}

      {phase === 'feedback' && sessionId && (
        <VoiceFeedbackPanel
          sessionId={sessionId}
          onContinue={() => setPhase(AI_COACH_ENABLED ? 'coached' : 'assessment')}
          onRetry={handleRetry}
        />
      )}

      {phase === 'coached' && sessionId && (
        <CoachDebrief
          sessionId={sessionId}
          anonId={pilotMode ? anonId : undefined}
          personaName={scenario.personaName}
          onRetry={handleRetry}
          onContinue={() => setPhase('assessment')}
        />
      )}

      {phase === 'assessment' && (
        <SelfAssessmentForm
          questions={scenario.selfAssessment}
          submitting={isPending}
          onSubmit={handleSubmit}
        />
      )}

      {phase === 'summary' && (
        <SessionSummary
          questions={scenario.selfAssessment}
          answers={answers}
          onRetry={handleRetry}
        />
      )}

      {/* XP-F2-04: withdrawal and deletion, reachable wherever the exercise is, whatever the operating mode. */}
      {phase === 'intro' && <VoiceDataControls />}
    </div>
  )
}
