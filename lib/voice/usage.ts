import { VOICE_MAX_CONVERSATION_SECONDS } from '@/lib/voice/limits'

/**
 * CX-RAPID-09 (VOC-08) — the voice usage an administrator can measure in the
 * platform, to set beside the provider's own figures.
 *
 * Attempts come from the ledger (`voice_attempts`, one row per started
 * attempt, kept even after a learner erases their data), so they are the
 * attempts that could cost something. Minutes come from the SERVER's own
 * timestamps of each finished voice session (`started_at` → `completed_at`),
 * never from the browser's figure, and each is capped at the conversation
 * limit the agents enforce: a session the server closed late (a closed tab) is
 * not counted beyond what the provider can bill.
 *
 * What the platform cannot know is the price: the provider bills in credits on
 * its own plan. The cost of one attempt is the provider's credits for the
 * period divided by the attempts counted here (see the activation evidence).
 */

export interface VoiceSessionLike {
  scenario_id: string
  mode?: string | null
  status: string
  started_at?: string | null
  completed_at?: string | null
  /** 0 when the conversation never started (VOC-07): nothing was billed for it. */
  duration_seconds?: number | null
}

export interface VoiceUsage {
  /** Started attempts in the ledger; null when the ledger cannot be read. */
  attempts: number | null
  /** Finished voice sessions (completed or abandoned). */
  finishedSessions: number
  /** Server-measured seconds of those sessions, each capped at the conversation limit. */
  measuredSeconds: number
  /** measuredSeconds per finished session; null when there is none. */
  averageSecondsPerSession: number | null
  capSeconds: number
}

/** Seconds the server saw for one finished voice session, capped; null when it cannot tell. */
export function measuredSeconds(s: VoiceSessionLike, cap = VOICE_MAX_CONVERSATION_SECONDS): number | null {
  if (s.mode !== 'voice' || s.status === 'active' || !s.started_at || !s.completed_at) return null
  if (s.duration_seconds === 0) return null
  const span = (Date.parse(s.completed_at) - Date.parse(s.started_at)) / 1000
  if (!Number.isFinite(span) || span < 0) return null
  return Math.min(Math.round(span), cap)
}

export function summarizeVoiceUsage(
  sessions: readonly VoiceSessionLike[],
  attempts: number | null,
  cap = VOICE_MAX_CONVERSATION_SECONDS,
): VoiceUsage {
  const seconds = sessions.map(s => measuredSeconds(s, cap)).filter((n): n is number => n !== null)
  const total = seconds.reduce((a, b) => a + b, 0)
  return {
    attempts,
    finishedSessions: seconds.length,
    measuredSeconds: total,
    averageSecondsPerSession: seconds.length ? Math.round(total / seconds.length) : null,
    capSeconds: cap,
  }
}

/** « 12 min 30 s », for the administrator's screen. */
export function formatMinutesFr(seconds: number | null): string {
  if (seconds === null) return '—'
  const m = Math.floor(seconds / 60)
  const s = seconds % 60
  return m === 0 ? `${s} s` : `${m} min${s ? ` ${String(s).padStart(2, '0')} s` : ''}`
}
