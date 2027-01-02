import type { ReactNode } from 'react'
import { cn } from '@/lib/utils/cn'
import {
  finalExamLabel,
  lessonProgressLabel,
  moduleQuizLabel,
  type CourseProgression,
} from '@/lib/learn/progression'

/**
 * CX-RAPID-09 S2-10 — the progress block, identical on every screen.
 *
 * The dashboard card, the course page and the player's sidebar render THIS
 * component from THIS rule (`summariseProgression`), so they cannot show
 * different totals again. The bar and the percentage are lessons only; the
 * assessments sit underneath, as their own facts.
 *
 * `certificate` is a slot, not a computation. Eligibility is decided server-
 * side by the certificates workstream; when a caller has that answer it passes
 * the rendered line in, and nothing is shown otherwise.
 */
interface Props {
  progression: CourseProgression
  tone?: 'light' | 'dark'
  /** Heading on the left of the percentage; omitted when the caller has its own. */
  title?: string
  certificate?: ReactNode
  className?: string
}

export default function CourseProgressSummary({
  progression: p, tone = 'light', title, certificate, className,
}: Props) {
  const dark = tone === 'dark'
  const quizzes = moduleQuizLabel(p)
  const exam    = finalExamLabel(p)

  return (
    <div className={className} data-testid="course-progress">
      <div className="flex items-center justify-between gap-3 mb-1.5">
        {title ? (
          <span className={cn('text-xs font-bold', dark ? 'text-white/80 uppercase tracking-widest' : 'text-dark')}>
            {title}
          </span>
        ) : (
          <span className={cn('text-xs', dark ? 'text-white/75' : 'text-cx-gray')}>
            {lessonProgressLabel(p)}
          </span>
        )}
        <span className={cn('text-sm font-extrabold tabular-nums', dark ? 'text-white' : 'text-primary')}>
          {p.lessons.percent}%
        </span>
      </div>
      <div
        className={cn('w-full h-2 rounded-full overflow-hidden', dark ? 'bg-white/10' : 'bg-black/[0.07]')}
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={p.lessons.percent}
        aria-label="Progression des leçons"
      >
        <div
          className={cn('h-full rounded-full transition-[width] duration-700 ease-out', dark ? 'bg-success' : 'bg-primary')}
          style={{ width: `${p.lessons.percent}%` }}
        />
      </div>
      {title && (
        <p className={cn('text-xs mt-2 tabular-nums', dark ? 'text-white/75' : 'text-cx-gray')}>
          {lessonProgressLabel(p)}
        </p>
      )}
      {(quizzes || exam) && (
        <p className={cn('text-xs mt-1 tabular-nums', dark ? 'text-white/75' : 'text-cx-gray')}>
          {[quizzes, exam].filter(Boolean).join(' · ')}
        </p>
      )}
      {certificate}
    </div>
  )
}
