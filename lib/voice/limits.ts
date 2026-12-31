/**
 * CX-RAPID-09 — the voice exercise's limits, shared by the server, the agent
 * manifest and the learner's screen.
 *
 * Client-safe on purpose (no secret, no server import): the exercise shows the
 * limits before the learner starts, the agents are provisioned with the same
 * duration, and the server closes a session left open once it cannot be live
 * any more.
 */

/** Started voice attempts per lesson within one access period. */
export const VOICE_ATTEMPTS_PER_LESSON = 5

/**
 * VOC-05: what the learner reads once the attempts are used. Here rather than in
 * the server-only policy because the screen says it too, the moment the last
 * attempt starts; the server's refusal uses this same text.
 */
export const VOICE_ATTEMPTS_EXHAUSTED_FR =
  `Vous avez utilisé vos ${VOICE_ATTEMPTS_PER_LESSON} essais d’entraînement vocal pour cette leçon pendant votre période d’accès. ` +
  'Le reste de la leçon reste entièrement accessible.'

/**
 * The longest a conversation may last. The agents enforce it at the provider
 * (`conversation_config.conversation.max_duration_seconds`, lib/voice/provisioning.ts),
 * so it bounds the provider minutes, and therefore the cost, of one attempt.
 * The learner's screen enforces it too, with a short grace, in case an agent
 * was provisioned without it.
 */
export const VOICE_MAX_CONVERSATION_SECONDS = 300

/**
 * When an attempt is used, in the words proposed for the CGV, article 8
 *, so the screen and the
 * conditions say the same thing.
 */
export const ATTEMPT_RULE_FR =
  'Un essai est décompté au lancement de la conversation, même si elle est interrompue ensuite. ' +
  'Un refus d’accès au micro, ou une erreur survenue avant le lancement, ne consomme pas d’essai.'

/**
 * VOC-07: every outage before the conversation starts reads the same, and none
 * of them uses an attempt. The server's refusals and the screen share this text.
 */
export const VOICE_UNAVAILABLE_FR =
  'L’entraînement vocal est momentanément indisponible. Aucun essai n’a été décompté. Réessayez dans quelques minutes.'

/**
 * VOC-07: the server records an attempt just before the browser connects. If the
 * conversation then never starts (the provider's line is down, or a company
 * network blocks it), the attempt is given back (`releaseUnstartedVoiceAttempt`).
 * The server has only the browser's word for it, so it gives back at most this
 * many per lesson and access period: that bounds what a false report could cost.
 */
export const VOICE_UNSTARTED_MAX = VOICE_ATTEMPTS_PER_LESSON

/** How long the screen waits for the conversation to start before it gives up. */
export const VOICE_CONNECT_TIMEOUT_SECONDS = 30

/** A report that the conversation never started is only accepted this soon after the start. */
export const VOICE_UNSTARTED_REPORT_SECONDS = 120

/** Extra time the screen allows past the cap before it ends the call itself. */
export const VOICE_CLIENT_GRACE_SECONDS = 15

/** « 5 minutes », « 1 minute 30 » — for the learner's screen. */
export function formatVoiceDurationFr(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  const m = Math.floor(s / 60)
  const r = s % 60
  if (m === 0) return `${r} seconde${r > 1 ? 's' : ''}`
  const minutes = `${m} minute${m > 1 ? 's' : ''}`
  return r === 0 ? minutes : `${minutes} ${String(r).padStart(2, '0')}`
}
