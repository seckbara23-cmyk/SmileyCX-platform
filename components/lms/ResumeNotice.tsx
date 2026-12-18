'use client'
import { RotateCcw } from 'lucide-react'
import { formatPosition } from '@/lib/learn/resume'

/** CX-RAPID-09 S2-17 — says the video resumed, and offers the start instead. */
export default function ResumeNotice({ at, onRestart }: { at: number; onRestart: () => void }) {
  return (
    <p role="status" className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-white/75">
      <span>Lecture reprise à {formatPosition(at)}, là où vous vous étiez arrêté.</span>
      <button
        type="button"
        onClick={onRestart}
        className="inline-flex items-center gap-1.5 font-semibold text-white underline underline-offset-2 hover:text-white/85"
      >
        <RotateCcw className="w-3.5 h-3.5" aria-hidden /> Reprendre du début
      </button>
    </p>
  )
}
