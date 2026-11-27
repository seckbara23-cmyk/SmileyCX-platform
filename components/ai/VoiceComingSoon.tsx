import { Mic } from 'lucide-react'

/**
 * CX-RAPID-09 — what a learner sees in a C1-F2 voice lesson (marked 🎤 in its
 * title) while voice practice is not open to them.
 *
 * Before, the lesson showed nothing: the 🎤 promised an exercise that was
 * absent, with no word about it. Now it says plainly that the exercise is not
 * open yet, in the privacy policy's own words, and that the lesson is complete
 * without it. No button, no microphone request, no server call: it is shown
 * from the title the page already has.
 */
export const VOICE_COMING_SOON_TITLE_FR = 'Entraînement vocal : bientôt disponible'
export const VOICE_COMING_SOON_BODY_FR =
  'L’entraînement vocal de cette leçon n’est pas encore ouvert. Le reste de la leçon est entièrement accessible, ' +
  'et vous pouvez la terminer normalement.'

export default function VoiceComingSoon() {
  return (
    <section
      aria-label={VOICE_COMING_SOON_TITLE_FR}
      className="mt-10 pt-8 border-t border-white/10"
    >
      <div className="flex items-start gap-3 px-4 py-3 rounded-xl bg-white/[0.03] border border-white/10">
        <div className="w-7 h-7 rounded-lg bg-white/10 flex items-center justify-center shrink-0">
          <Mic className="w-4 h-4 text-white/50" aria-hidden />
        </div>
        <div>
          <p className="text-sm font-semibold text-white/80">{VOICE_COMING_SOON_TITLE_FR}</p>
          <p className="text-xs text-white/55 leading-relaxed mt-0.5">{VOICE_COMING_SOON_BODY_FR}</p>
        </div>
      </div>
    </section>
  )
}
