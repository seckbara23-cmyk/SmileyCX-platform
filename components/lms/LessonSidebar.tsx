'use client'
import Link from 'next/link'
import { Check, CheckCircle, ClipboardList } from 'lucide-react'
import { cn } from '@/lib/utils/cn'
import { buildSidebarStructure } from './sidebarStructure'
import CourseProgressSummary from '@/components/learn/CourseProgressSummary'
import { summariseProgression } from '@/lib/learn/progression'
import { lessonQuizHref } from '@/lib/learn/routes'
import type { LessonMediaSource } from '@/lib/media/paths'

export interface SidebarLessonRow {
  id: string; slug: string; title: string; order_index: number
  content: string | null; duration_minutes: number | null
  // XPA-8 WC-2B: the browser-safe media contract (migration 054). Each kind
  // says WHAT it is — 'protected' (delivered by /api/media/lesson/<id>/<kind>
  // behind the entitlement check), 'external' (the URL below), or null — and
  // never WHERE a protected asset is stored. The object paths and the legacy
  // URLs stay server-side; migration 055 withdraws them from this role.
  video_source?: LessonMediaSource
  video_external_url?: string | null
  subtitle_source?: LessonMediaSource
  subtitle_external_url?: string | null
  pdf_source?: LessonMediaSource
  pdf_external_url?: string | null
}
export interface SidebarModuleRow {
  id: string; slug: string; title: string; order_index: number
  lessons: SidebarLessonRow[]
}

interface Props {
  modules:            SidebarModuleRow[]
  courseSlug:         string
  activeLessonId:     string | null
  activeModuleId:     string | null
  progress:           Record<string, boolean>
  validatedModules:   Set<string>
  modulesWithQuiz:    Set<string>
  /** LIV-01: lesson id -> its formative warm-up. Optional so older callers compile. */
  lessonQuizzes?:     Map<string, { id: string; title: string }>
  attemptedQuizzes?:  Set<string>
  hasFinalExam:       boolean
  finalExamPassed:    boolean
  isFinalExamActive:  boolean
  pilotMode:          boolean
  sideOpen:           boolean
  onClose:            () => void
}

export default function LessonSidebar({
  modules, courseSlug, activeLessonId, activeModuleId,
  progress, validatedModules, modulesWithQuiz,
  lessonQuizzes, attemptedQuizzes,
  hasFinalExam, finalExamPassed, isFinalExamActive,
  pilotMode, sideOpen, onClose,
}: Props) {
  // Split into a standalone intro section + numbered modules.
  const { standalone, modules: numberedModules } = buildSidebarStructure(modules)

  // CX-RAPID-09 S2-10: the ONE progression rule (lib/learn/progression.ts).
  // This used to count module quizzes and the final exam as "lessons" (C1-F1:
  // 22 instead of 18) while the dashboard did not. Lessons make the figure;
  // the assessments are listed beside it. A module stands in for its quiz id:
  // the sidebar knows quizzes per module, and passing is per module.
  const lessonIds = [
    ...standalone.map(s => s.lesson.id),
    ...numberedModules.flatMap(m => m.lessons.map(l => l.id)),
  ]
  const passed = new Set<string>(Array.from(validatedModules))
  if (finalExamPassed) passed.add('final-exam')
  const progression = summariseProgression({
    lessonIds,
    completedLessonIds: new Set(lessonIds.filter(id => !!progress[id])),
    moduleQuizIds:      numberedModules.filter(m => modulesWithQuiz.has(m.id)).map(m => m.id),
    finalExamId:        hasFinalExam ? 'final-exam' : null,
    passedQuizIds:      passed,
  })
  const totalLessons = progression.lessons.total

  // On this dark menu: green for what is done, orange for where you are. The
  // navy of the charter is for light grounds; here it cannot be seen.

  // ── Shared lesson-link renderer (used by both the standalone section and the
  //    numbered modules) ─────────────────────────────────────────────────────
  function renderLessonLink(les: SidebarLessonRow, moduleId: string) {
    const isActive = les.id === activeLessonId
    const isDone   = !!progress[les.id]
    return (
      <Link
        key={les.id}
        href={`/learn/${courseSlug}/${moduleId}/${les.id}`}
        onClick={onClose}
        className={cn(
          'flex items-start gap-3 mx-2.5 px-3.5 py-3 rounded-lg transition-all duration-150 border-l-2',
          isActive
            ? 'bg-secondary/[0.12] border-secondary'
            : 'border-transparent hover:bg-white/[0.06] hover:border-white/20'
        )}
      >
        {/* State indicator */}
        {isDone ? (
          <div className="w-5 h-5 rounded-full bg-success flex items-center justify-center shrink-0 mt-0.5">
            <Check className="w-3 h-3 text-white" strokeWidth={3} />
          </div>
        ) : isActive ? (
          <div className="w-5 h-5 rounded-full border-2 border-secondary bg-secondary/20 ring-2 ring-secondary/20 shrink-0 mt-0.5" />
        ) : (
          <div className="w-5 h-5 rounded-full border-2 border-white/35 shrink-0 mt-0.5" />
        )}

        <span className={cn(
          'leading-snug line-clamp-2 text-[0.9375rem]',
          isActive  ? 'text-white font-semibold'
          : isDone  ? 'text-white/95 font-medium'
                    : 'text-white/90 font-medium'
        )}>
          {les.title}
        </span>
      </Link>
    )
  }

  // LIV-01: a lesson's formative warm-up, listed under its lesson in the
  // programme. It was in the database and the admin but nowhere a learner
  // could see it. Practice only: it carries no tick toward progress.
  function renderLessonQuiz(les: SidebarLessonRow, moduleId: string) {
    const q = lessonQuizzes?.get(les.id)
    const href = q ? lessonQuizHref(courseSlug, moduleId, q.id) : null
    if (!q || !href) return null
    const done = !!attemptedQuizzes?.has(q.id)
    return (
      <Link
        key={`${les.id}-quiz`}
        href={href}
        onClick={onClose}
        className="flex items-start gap-3 ml-10 mr-2.5 px-3.5 py-2 rounded-lg border-l-2 border-transparent hover:bg-white/[0.06] hover:border-white/20 transition-all duration-150"
      >
        <ClipboardList className={cn('w-4 h-4 shrink-0 mt-0.5', done ? 'text-success' : 'text-white/60')} aria-hidden />
        <span className="leading-snug text-sm text-white/85">
          Exercice : {q.title}{done && <span className="sr-only"> (déjà fait)</span>}
        </span>
      </Link>
    )
  }

  function renderLessonWithQuiz(les: SidebarLessonRow, moduleId: string) {
    return [renderLessonLink(les, moduleId), renderLessonQuiz(les, moduleId)]
  }

  return (
    <>
      {/* Mobile backdrop */}
      {sideOpen && (
        <div
          className="md:hidden fixed inset-0 z-30 bg-black/60"
          onClick={onClose}
          aria-hidden
        />
      )}

      <aside className={cn(
        'lms-sidebar bg-[#1a1d27] border-r border-white/10 overflow-y-auto overflow-x-hidden shrink-0',
        'transition-all duration-300 z-40',
        'fixed md:static top-[48px] md:top-0 bottom-0 left-0 md:h-full',
        sideOpen ? 'w-[21.5rem] shadow-2xl shadow-black/50' : 'w-0 md:w-[21.5rem]',
      )}>
        {/* ── Header ─────────────────────────────────────────────────────── */}
        <div className="px-6 pt-5 pb-6 border-b border-white/[0.08]">
          <Link
            href={pilotMode ? '/courses' : '/dashboard'}
            className="text-xs text-white/60 hover:text-white transition-colors"
          >
            ← {pilotMode ? 'Les formations' : 'Mon espace'}
          </Link>

          {totalLessons > 0 && (
            <CourseProgressSummary
              className="mt-6"
              tone="dark"
              title={pilotMode ? 'Progression' : 'Ma progression'}
              progression={progression}
            />
          )}

          {pilotMode && totalLessons === 0 && (
            <p className="text-[10px] text-white/60 mt-2 leading-tight">
              Explorez librement toutes les leçons.
            </p>
          )}
        </div>

        <nav className="pt-2 pb-8">
          {/* ── Standalone intro lessons (before all modules) ──────────────── */}
          {standalone.length > 0 && (
            <div className="mt-3">
              <div className="px-6 pt-4 pb-3 bg-white/[0.03] border-t border-white/[0.06]">
                <p className="text-xs font-bold text-white/90 uppercase tracking-wide leading-tight">
                  Introduction
                </p>
              </div>
              {standalone.map(s => renderLessonWithQuiz(s.lesson, s.moduleId))}
            </div>
          )}

          {/* ── Numbered modules ────────────────────────────────────────────── */}
          {numberedModules.map((mod, mi) => {
            const isValidated = validatedModules.has(mod.id)
            const hasQuiz     = modulesWithQuiz.has(mod.id)
            // Lessons only, like the course figure; the quiz has its own row.
            const modDone     = mod.lessons.filter(l => !!progress[l.id]).length
            const modTotal    = mod.lessons.length
            const modPct      = modTotal > 0 ? Math.round((modDone / modTotal) * 100) : 0

            return (
              <div key={mod.id} className="mt-4">
                {/* Module header */}
                <div className="px-6 pt-4 pb-3 bg-white/[0.03] border-t border-white/[0.06]">
                  <div className="flex items-start justify-between gap-2 mb-2.5">
                    <p className="text-xs font-bold text-white/90 uppercase tracking-wide leading-snug flex-1 [overflow-wrap:anywhere]">
                      {mi + 1}. {mod.title}
                    </p>
                    {isValidated ? (
                      <span className="flex items-center gap-1 shrink-0 text-[10px] font-bold text-success mt-0.5">
                        <CheckCircle className="w-3 h-3" /> Validé
                      </span>
                    ) : (
                      <span className="text-[11px] text-white/50 shrink-0 mt-0.5 tabular-nums">
                        {modDone}/{modTotal}
                      </span>
                    )}
                  </div>
                  {modTotal > 0 && (
                    <div className="w-full h-2 bg-white/[0.08] rounded-full overflow-hidden">
                      <div
                        className={cn(
                          'h-full rounded-full transition-[width] duration-700 ease-out',
                          isValidated ? 'bg-success' : 'bg-success/70'
                        )}
                        style={{ width: `${modPct}%` }}
                      />
                    </div>
                  )}
                </div>

                {/* Lesson list */}
                {mod.lessons.map(les => renderLessonWithQuiz(les, mod.id))}

                {/* Quiz link */}
                {hasQuiz && (() => {
                  const isQuizActive = activeModuleId === mod.id && activeLessonId === null
                  return (
                    <Link
                      href={`/learn/${courseSlug}/${mod.id}/quiz`}
                      onClick={onClose}
                      className={cn(
                        'flex items-center gap-3 mx-2.5 px-3.5 py-2.5 rounded-lg transition-all duration-150 border-l-2',
                        isQuizActive
                          ? 'bg-secondary/[0.12] border-secondary'
                          : 'border-transparent hover:bg-white/[0.06] hover:border-white/20'
                      )}
                    >
                      {/* 3-state indicator matching lessons */}
                      {isValidated ? (
                        <div className="w-5 h-5 rounded-full bg-success flex items-center justify-center shrink-0">
                          <Check className="w-3 h-3 text-white" strokeWidth={3} />
                        </div>
                      ) : isQuizActive ? (
                        <div className="w-5 h-5 rounded-full border-2 border-secondary bg-secondary/20 ring-2 ring-secondary/20 shrink-0" />
                      ) : (
                        <ClipboardList className="w-4 h-4 shrink-0 text-white/50" />
                      )}
                      <span className={cn(
                        'leading-snug text-[0.9375rem] italic',
                        isQuizActive  ? 'text-secondary font-semibold'
                        : isValidated ? 'text-white/95 font-medium'
                                      : 'text-white/90 font-medium'
                      )}>
                        Quiz du module
                      </span>
                    </Link>
                  )
                })()}
              </div>
            )
          })}
          {/* ── Final exam ──────────────────────────────────────────────── */}
          {hasFinalExam && (
            <div className="border-t border-white/[0.08] mt-4">
              <div className="px-6 pt-4 pb-3 bg-white/[0.03]">
                <p className="text-xs font-bold text-white/90 uppercase tracking-wide">
                  Examen final
                </p>
              </div>
              <Link
                href={`/learn/${courseSlug}/final-exam`}
                onClick={onClose}
                className={cn(
                  'flex items-center gap-3 mx-2.5 px-3.5 py-3 rounded-lg transition-all duration-150 border-l-2',
                  isFinalExamActive
                    ? 'bg-amber-500/[0.12] border-amber-400'
                    : 'border-transparent hover:bg-white/[0.06] hover:border-white/20'
                )}
              >
                {finalExamPassed ? (
                  <div className="w-5 h-5 rounded-full bg-success flex items-center justify-center shrink-0">
                    <Check className="w-3 h-3 text-white" strokeWidth={3} />
                  </div>
                ) : isFinalExamActive ? (
                  <div className="w-5 h-5 rounded-full border-2 border-amber-400 bg-amber-400/20 ring-2 ring-amber-400/20 shrink-0" />
                ) : (
                  <div className="w-5 h-5 rounded-full border-2 border-white/35 shrink-0" />
                )}
                <span className={cn(
                  'leading-snug text-[0.9375rem] font-semibold',
                  isFinalExamActive ? 'text-amber-300'
                  : finalExamPassed ? 'text-white/95'
                                    : 'text-white/90'
                )}>
                  Examen final
                </span>
              </Link>
            </div>
          )}
        </nav>
      </aside>
    </>
  )
}
