/**
 * CX-RAPID-09 — the voice exercise's limits, shared by the server, the agent
 * manifest and the learner's screen.
 *
 * Client-safe on purpose (no secret, no server import): the exercise shows the
 * limits before the learner starts, the agents are provisioned with the same
 * duration, and the server closes a session left open once it cannot be live
 * any more.
 */

/** Started voice attempts per lesson within one access period (decision D9). */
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
 * (docs/voice/F2-04-TEXTES-JURIDIQUES-PROPOSES.md), so the screen and the
 * conditions say the same thing.
 */
export const ATTEMPT_RULE_FR =
  'Un essai est décompté au lancement de la conversation, même si elle est interrompue ensuite. ' +
  'Un refus d’accès au micro, ou une erreur survenue avant le lancement, ne consomme pas d’essai.'

/** Extra time the screen allows past the cap before it ends the call itself. */
export const VOICE_CLIENT_GRACE_SECONDS = 15

/**
 * The content team marks every voice lesson with a 🎤 in its title (migration
 * 033). Where that mark is shown and the exercise is not, the lesson says the
 * exercise is not open yet, so the mark never promises a button that is absent.
 */
export const VOICE_LESSON_MARK = '🎤'

export function isVoiceMarkedLesson(title: string | null | undefined): boolean {
  return typeof title === 'string' && title.includes(VOICE_LESSON_MARK)
}

/** « 5 minutes », « 1 minute 30 » — for the learner's screen. */
export function formatVoiceDurationFr(seconds: number): string {
  const s = Math.max(0, Math.round(seconds))
  const m = Math.floor(s / 60)
  const r = s % 60
  if (m === 0) return `${r} seconde${r > 1 ? 's' : ''}`
  const minutes = `${m} minute${m > 1 ? 's' : ''}`
  return r === 0 ? minutes : `${minutes} ${String(r).padStart(2, '0')}`
}
