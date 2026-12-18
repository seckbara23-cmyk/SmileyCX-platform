'use client'
import { useEffect, useState, useCallback, useRef } from 'react'
import Link from 'next/link'
import { List, Loader2, Captions, FileText } from 'lucide-react'
import { createClient } from '@/lib/supabase/client'
import { useParams, useRouter } from 'next/navigation'
import { ensureAcademicEnrollment } from '@/app/actions/enrollment'
import { canOpenCourse } from '@/app/actions/course-access'
// UAT-ACCESS-01: FREE_ACCESS_MODE is deliberately no longer imported here.
// It was an access authority in this file and must never be one again.
import { PILOT_MODE } from '@/lib/pilot'
import { resolveAutoAdvanceTarget, resolveNextStep, type AdvanceTarget, type NextStepInput } from '@/lib/learn/auto-advance'
import { lessonAssetSrcFromSource } from '@/lib/media/paths'
import LessonSidebar, { type SidebarModuleRow, type SidebarLessonRow } from '@/components/lms/LessonSidebar'
import { buildSidebarStructure, buildLessonSequence } from '@/components/lms/sidebarStructure'
import LessonNavigation, { type NavLesson } from '@/components/lms/LessonNavigation'
import AutoAdvanceBanner from '@/components/lms/AutoAdvanceBanner'
import ExerciseBlock, { type ExerciseData } from '@/components/lms/ExerciseBlock'
import VoicePracticeBlock from '@/components/ai/VoicePracticeBlock'
import VoiceComingSoon from '@/components/ai/VoiceComingSoon'
import { VOICE_LESSON_PROBE } from '@/lib/ai/flags'
import { isVoiceMarkedLesson } from '@/lib/voice/limits'
import { fetchVoiceScenario, type VoiceScenario } from '@/app/actions/ai-practice'
import { completeLesson } from '@/app/actions/progress'
import { useLessonOpenTracking } from '@/components/lms/useLessonOpenTracking'
import ResumeNotice from '@/components/lms/ResumeNotice'
import LessonQuizCard from '@/components/lms/LessonQuizCard'
import { lessonQuizHref } from '@/lib/learn/routes'

// ── Types ─────────────────────────────────────────────────────────────────────
interface LessonRow extends SidebarLessonRow {}
interface ModuleRow extends SidebarModuleRow { lessons: LessonRow[] }
interface FlatLesson extends LessonRow { module: ModuleRow }

function fmtMinutes(mins: number): string {
  if (mins < 60) return `${mins} min`
  const h = Math.floor(mins / 60)
  const m = mins % 60
  return m > 0 ? `${h}h ${m} min` : `${h}h`
}

// ── Page ──────────────────────────────────────────────────────────────────────
export default function LessonPlayerPage() {
  const params   = useParams()
  const router   = useRouter()
  const supabase = createClient()

  const courseSlug = params.courseSlug as string
  const moduleId   = params.moduleId   as string
  const lessonId   = params.lessonId   as string

  const [modules,          setModules]          = useState<ModuleRow[]>([])
  const [lesson,           setLesson]           = useState<LessonRow | null>(null)
  const [module,           setModule]           = useState<ModuleRow | null>(null)
  const [completed,        setCompleted]        = useState(false)
  const [sideOpen,         setSideOpen]         = useState(false)
  const [userId,           setUserId]           = useState<string | null>(null)
  const [progress,         setProgress]         = useState<Record<string, boolean>>({})
  const [loading,          setLoading]          = useState(true)
  const [ccEnabled,        setCcEnabled]        = useState(true)

  const [validatedModules, setValidatedModules] = useState<Set<string>>(new Set())
  const [modulesWithQuiz,  setModulesWithQuiz]  = useState<Set<string>>(new Set())
  // QUIZ-1A: lesson-scoped formative quizzes, keyed by the lesson they hang off.
  // Kept SEPARATE from `modulesWithQuiz` on purpose — that set is the module
  // GATE, and a formative quiz is offered, never gating (Ruling 1).
  const [lessonQuizzes,    setLessonQuizzes]    = useState<Map<string, { id: string; title: string }>>(new Map())
  const [attemptedQuizzes, setAttemptedQuizzes] = useState<Set<string>>(new Set())
  const [hasFinalExam,     setHasFinalExam]     = useState(false)
  const [finalExamPassed,  setFinalExamPassed]  = useState(false)
  const [exercises,        setExercises]        = useState<ExerciseData[]>([])
  const [voiceScenario,    setVoiceScenario]    = useState<VoiceScenario | null>(null)
  // CX-RAPID-09: true once the server has answered (or was never asked), so a 🎤
  // lesson says « bientôt disponible » only when no exercise is coming.
  const [voiceSettled,     setVoiceSettled]     = useState(!VOICE_LESSON_PROBE)
  // XPA-8 B-2.6 — set when the server REFUSES a completion the UI had already
  // shown optimistically. Null in the overwhelmingly common case.
  const [completionError,  setCompletionError]  = useState<string | null>(null)

  // Auto-advance state — only active when completion fires in this session
  const [justCompleted,        setJustCompleted]        = useState(false)
  const [autoAdvanceCancelled, setAutoAdvanceCancelled] = useState(false)
  // Actual video duration in minutes, populated by loadedmetadata; overrides lesson.duration_minutes
  const [videoDuration,        setVideoDuration]        = useState<number | null>(null)

  const videoRef         = useRef<HTMLVideoElement>(null)
  const autoCompletedRef = useRef(false)
  const progressRef      = useRef<Record<string, boolean>>({})
  const courseIdRef      = useRef<string | null>(null)

  // CX-RAPID-09 S2-17: record the opening and the paused position, and resume
  // where the learner left off. Fire-and-forget; see the hook.
  const tracking = useLessonOpenTracking({ lessonId: lesson?.id ?? null, enabled: userId !== null, videoRef })

  // ── Progress persistence helpers ──────────────────────────────────────────
  // Key is scoped to the real course UUID so multiple courses never collide.
  const updateProgress = useCallback((map: Record<string, boolean>) => {
    progressRef.current = map
    setProgress(map)
    if (!courseIdRef.current) return
    try { localStorage.setItem(`lms_progress_${courseIdRef.current}`, JSON.stringify(map)) } catch {}
  }, [])

  // Called as soon as courseId is known (before the module/progress fetches
  // complete) so that PILOT_MODE progress and the auth-user warm cache are
  // available the moment the sidebar renders.
  // Also handles one-time migration from the old flat `lms_progress` key.
  const loadProgressFromCache = useCallback((courseId: string) => {
    courseIdRef.current = courseId
    const key = `lms_progress_${courseId}`
    try {
      // One-time migration: if the legacy flat key exists and the scoped key
      // has no data yet, copy it over, then delete the legacy key.
      const legacy = localStorage.getItem('lms_progress')
      if (legacy) {
        if (!localStorage.getItem(key)) localStorage.setItem(key, legacy)
        localStorage.removeItem('lms_progress')
      }
      const s = localStorage.getItem(key)
      if (s) { const m = JSON.parse(s); progressRef.current = m; setProgress(m) }
    } catch {}
  }, [])

  function toggleCC() {
    const track = videoRef.current?.textTracks[0]
    if (!track) return
    const next = !ccEnabled
    track.mode = next ? 'showing' : 'hidden'
    setCcEnabled(next)
  }

  // ── Resolve active module/lesson from sorted data ─────────────────────────
  function resolveLesson(sorted: ModuleRow[]) {
    setModules(sorted)
    for (const mod of sorted) {
      if (mod.id === moduleId || mod.slug === moduleId) {
        for (const les of mod.lessons) {
          if (les.id === lessonId || les.slug === lessonId) {
            setModule(mod); setLesson(les); return
          }
        }
        if (mod.lessons[0]) { setModule(mod); setLesson(mod.lessons[0]); return }
      }
    }
    // UX-1: fall back to the first module that actually HAS a lesson, not
    // simply the first module. Otherwise an empty leading module masks the
    // rest of the course and the page reports it as unavailable when it is
    // not — which is exactly the misclassification this fix is about.
    const firstWithLesson = sorted.find(m => m.lessons.length > 0)
    if (firstWithLesson) { setModule(firstWithLesson); setLesson(firstWithLesson.lessons[0]) }
  }

  // ── Data loading ──────────────────────────────────────────────────────────
  const loadCourseAnon = useCallback(async () => {
    const { data: course } = await supabase
      .from('courses').select('id')
      .eq('slug', courseSlug).eq('is_published', true).single()
    if (!course) { router.push('/courses'); return }

    // Hydrate from localStorage immediately with the now-known courseId,
    // before the (slower) module fetch completes.
    loadProgressFromCache(course.id)

    const { data: mods } = await supabase
      .from('modules')
      .select('id, slug, title, order_index, lessons(id, slug, title, content, video_source, video_external_url, subtitle_source, subtitle_external_url, pdf_source, pdf_external_url, duration_minutes, order_index)')
      .eq('course_id', course.id).order('order_index')
    if (!mods) return

    resolveLesson(mods.map(m => ({
      ...m, lessons: [...(m.lessons as LessonRow[])].sort((a, b) => a.order_index - b.order_index),
    })))
  }, [courseSlug, moduleId, lessonId, supabase, router, loadProgressFromCache]) // eslint-disable-line react-hooks/exhaustive-deps

  const loadCourse = useCallback(async (uid: string) => {
    const { data: course } = await supabase
      .from('courses').select('id').eq('slug', courseSlug).single()
    if (!course) return

    // Set courseId and warm the progress cache before the enrollment + module
    // fetches run; courseIdRef is also needed by updateProgress (DB path).
    loadProgressFromCache(course.id)

    // ── UAT-ACCESS-01: the ENTITLEMENT decides, not the enrollment ──────────
    //
    // This used to read `enrollments` and redirect when none existed, falling
    // back to `enrollForFree` under FREE_ACCESS_MODE. Two things were wrong:
    // an enrollment is academic state and never an authority (Q-L), and the
    // fallback made a mode flag decide access. A learner holding a valid
    // entitlement was bounced out of a player the layout had already admitted
    // them to — two gates disagreeing, with the wrong one winning.
    //
    // ── UAT-ADMIN-LESSON-VISIBILITY-01: ask the seam, do not re-derive it ──
    //
    // It then happened again, to the platform admin. This read
    // `my_course_access` directly — the learner-safe projection of
    // ENTITLEMENTS, which has no platform-admin arm, unlike
    // `resolveCourseAccessById` (the layout) and `has_course_access()` (RLS).
    // So the layout admitted the admin who authors the course and the player
    // redirected her back out of it, every course, every time.
    //
    // `canOpenCourse` delegates to that one seam instead of re-deriving the
    // decision here, so a third definition cannot drift away from the other
    // two. Entitlement semantics are untouched: an ordinary caller without a
    // valid entitlement is refused exactly as before.
    //
    // XP-PERF-01: the course outline is requested while the decision is being
    // made, not after it, so the learner waits for the slower of the two rather
    // than for both in a row. This grants nothing: RLS (`has_course_access()`)
    // decides which rows come back, exactly as it did when this read ran second,
    // and a refused caller is redirected below before anything is rendered.
    const modsRequest = supabase
      .from('modules')
      .select('id, slug, title, order_index, lessons(id, slug, title, content, video_source, video_external_url, subtitle_source, subtitle_external_url, pdf_source, pdf_external_url, duration_minutes, order_index)')
      .eq('course_id', course.id).order('order_index')
      .then(r => r, () => ({ data: null }))

    const access = await canOpenCourse(course.id)

    if (!access.allowed) { router.push(`/courses/${courseSlug}`); return }

    // Authorized. NOW give them somewhere to accumulate progress. This runs
    // after the decision, never as part of it, and its failure cannot deny
    // entry — `lesson_progress` is keyed on (user_id, lesson_id) and does not
    // reference an enrollment.
    void ensureAcademicEnrollment(course.id)

    const { data: mods } = await modsRequest
    if (!mods) return

    resolveLesson(mods.map(m => ({
      ...m, lessons: [...(m.lessons as LessonRow[])].sort((a, b) => a.order_index - b.order_index),
    })))
  }, [courseSlug, moduleId, lessonId, supabase, router, loadProgressFromCache]) // eslint-disable-line react-hooks/exhaustive-deps

  const loadUserProgress = useCallback(async (uid: string) => {
    const { data } = await supabase
      .from('lesson_progress').select('lesson_id')
      .eq('user_id', uid).eq('is_completed', true)
    const map: Record<string, boolean> = {}
    data?.forEach(p => { map[p.lesson_id] = true })
    updateProgress(map) // DB is source of truth for auth users; caches to localStorage
  }, [supabase, updateProgress])

  useEffect(() => {
    // UAT-ACCESS-01 — operating-mode independence.
    //
    // PILOT_MODE used to short-circuit here, so an authenticated learner never
    // reached `loadCourse` and their access was never evaluated against the
    // entitlement seam at all. A signed-in learner now always takes the
    // authorized path, in every mode; the anonymous branch survives only for
    // pilot browsing, and the layout redirects unauthenticated callers to
    // /login before this component renders anyway.
    supabase.auth.getUser().then(({ data: { user } }) => {
      if (!user) {
        if (PILOT_MODE) { loadCourseAnon().finally(() => setLoading(false)); return }
        router.push('/login')
        return
      }
      setUserId(user.id)
      Promise.all([loadCourse(user.id), loadUserProgress(user.id)]).finally(() => setLoading(false))
    })
  }, [supabase, router, loadCourse, loadCourseAnon, loadUserProgress])

  // ── Quiz metadata ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (modules.length === 0) return
    const modIds   = modules.map(m => m.id)
    const courseId = courseIdRef.current

    // ── XPA-8 B-2.3A: only a MODULE-SCOPED quiz gates a module ─────────────
    //
    // This used to add a module to the gated set if any of its LESSONS carried
    // a quiz. C1-F1 has exactly one quiz — "Echauffement — Reperez le niveau",
    // a 3-question lesson-scoped warm-up — so that rule quietly made a warm-up
    // a hard progression gate on the course's first module. It was invisible
    // only because `nextIsBlocked` is additionally `!PILOT_MODE`, i.e. the gate
    // would have armed itself the day the platform flipped to private. That is
    // the same latent mode coupling B-2.6 removed from completion.
    //
    // Ratified: the warm-up is FORMATIVE and ungated. It keeps its full
    // feedback and blocks nothing. Module-quiz infrastructure is preserved —
    // a genuine module-scoped quiz still gates its module — but a lesson-scoped
    // quiz never does, and neither gates certification (see
    // lib/learn/assessment.ts).
    supabase.from('quizzes').select('id, module_id').in('module_id', modIds)
      .then(({ data: modData }) => {
        const gated = new Set<string>()
        const moduleOfQuiz = new Map<string, string>()
        ;(modData ?? []).forEach(q => {
          if (q.module_id) { gated.add(q.module_id as string); moduleOfQuiz.set(q.id as string, q.module_id as string) }
        })
        setModulesWithQuiz(gated)

        // CX-RAPID-09: a module is validated by a passing attempt on ITS OWN
        // quiz. This used to read `quiz_attempts.module_id`, and the warm-up was
        // submitted under its module's id, so passing a 3-question warm-up
        // marked the whole module validated. Identity, not the operating mode,
        // decides where the record lives (B-2.6): a signed-in learner's attempts
        // are in the database, on every device.
        const modQuizIds = Array.from(moduleOfQuiz.keys())
        if (!userId) {
          const validated = new Set<string>()
          for (const mod of modules) {
            try {
              const s = localStorage.getItem(`quiz-${mod.id}`)
              if (s && JSON.parse(s).passed) validated.add(mod.id)
            } catch {}
          }
          setValidatedModules(validated)
          return
        }
        if (modQuizIds.length === 0) { setValidatedModules(new Set()); return }
        supabase.from('quiz_attempts').select('quiz_id')
          .eq('user_id', userId).eq('passed', true).in('quiz_id', modQuizIds)
          .then(({ data: a }) => setValidatedModules(new Set(
            (a ?? []).map(x => moduleOfQuiz.get(x.quiz_id as string)).filter((m): m is string => !!m))))
      })

    // ── QUIZ-1A: discover LESSON-scoped formative quizzes ──────────────────
    //
    // The gate query above keys on `module_id`, and the production warm-up has
    // `module_id = NULL` — so navigation could not see it at all. The lesson
    // finished, the auto-advance countdown fired, and the learner was carried
    // straight past the quiz. That is the "quizzes are skipped automatically"
    // report, and it is one query, not a design problem.
    //
    // This lookup is deliberately additive and deliberately separate: it feeds
    // an OFFER (the auto-advance target and the CTA), never `nextIsBlocked`.
    // A formative quiz must never require a passing score to continue.
    const lessonIds = modules.flatMap(m => (m.lessons ?? []).map(l => l.id))
    if (lessonIds.length > 0) {
      supabase.from('quizzes').select('id, lesson_id, title')
        .in('lesson_id', lessonIds)
        .is('module_id', null)
        .is('course_id', null)
        .then(({ data: lq }) => {
          const byLesson = new Map<string, { id: string; title: string }>()
          ;(lq ?? []).forEach(q => {
            if (q.lesson_id) byLesson.set(q.lesson_id as string, { id: q.id as string, title: (q.title as string) ?? 'Exercice' })
          })
          setLessonQuizzes(byLesson)

          // Which of them has this learner already attempted? An attempt — pass
          // or fail — is enough to stop re-offering, so finishing a quiz always
          // resolves forward and lesson -> quiz -> lesson can never cycle.
          const quizIds = Array.from(byLesson.values()).map(q => q.id)
          if (quizIds.length === 0) return
          if (!userId) {
            const done = new Set<string>()
            for (const id of quizIds) {
              try { if (localStorage.getItem(`quiz-lesson-${id}`)) done.add(id) } catch {}
            }
            setAttemptedQuizzes(done)
            return
          }
          supabase.auth.getUser().then(({ data: { user } }) => {
            if (!user) return
            supabase.from('quiz_attempts').select('quiz_id')
              .eq('user_id', user.id).in('quiz_id', quizIds)
              .then(({ data: at }) =>
                setAttemptedQuizzes(new Set((at ?? []).map(x => x.quiz_id as string))))
          })
        })
    }

    // Check for course-level final exam quiz
    if (courseId) {
      supabase.from('quizzes').select('id').eq('course_id', courseId).maybeSingle()
        .then(({ data: fq }) => {
          if (!fq) return
          setHasFinalExam(true)
          if (!userId) {
            try {
              const s = localStorage.getItem(`final-exam-${courseSlug}`)
              if (s && JSON.parse(s).passed) setFinalExamPassed(true)
            } catch {}
            return
          }
          supabase.auth.getUser().then(({ data: { user } }) => {
            if (!user) return
            supabase.from('quiz_attempts').select('id')
              .eq('user_id', user.id).eq('quiz_id', fq.id).eq('passed', true).limit(1)
              .then(({ data: a }) => { if ((a ?? []).length > 0) setFinalExamPassed(true) })
          })
        })
    }
  }, [modules]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Per-lesson reset + exercise load: fires when navigating to a new lesson
  useEffect(() => {
    autoCompletedRef.current = false
    setJustCompleted(false)
    setAutoAdvanceCancelled(false)
    setVideoDuration(null)
    setExercises([])
    setVoiceScenario(null)
    setCompletionError(null)

    if (!lesson?.id) return

    // Voice Practice: only query when the feature flag is enabled, so lessons
    // without the flag (i.e. production by default) make zero extra requests
    // and render exactly as before. Fails safe to null (no block) on any error.
    if (VOICE_LESSON_PROBE) {
      setVoiceSettled(false)
      fetchVoiceScenario(lesson.id).then(setVoiceScenario).catch(() => setVoiceScenario(null))
        .finally(() => setVoiceSettled(true))
    }

    supabase
      .from('exercises')
      // XPA-6D: `correct_category_id` must never be selected here. This is the
      // BROWSER client, so anything named in this projection is shipped to the
      // learner. Migration 038 also revokes the column, so adding it back turns
      // this query into a 42501 rather than a silent leak.
      .select('id, title, instructions, exercise_categories(id, name, color, order_index), exercise_items(id, label, order_index)')
      .eq('lesson_id', lesson.id)
      .eq('is_published', true)
      .order('order_index')
      .then(({ data }) => {
        if (!data) return
        type CatRow  = ExerciseData['categories'][number] & { order_index: number }
        type ItemRow = ExerciseData['items'][number]      & { order_index: number }
        setExercises(data.map(ex => ({
          id:           ex.id,
          title:        ex.title,
          instructions: ex.instructions,
          categories:   ([...(ex.exercise_categories as unknown as CatRow[])]).sort((a, b) => a.order_index - b.order_index),
          items:        ([...(ex.exercise_items      as unknown as ItemRow[])]).sort((a, b) => a.order_index - b.order_index),
        })))
      })
  }, [lesson?.id]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Sync completed state from persisted progress ──────────────────────────
  useEffect(() => {
    if (lesson) setCompleted(!!progress[lesson.id])
  }, [lesson?.id, progress]) // eslint-disable-line react-hooks/exhaustive-deps

  // ── Completion: save progress and optionally trigger auto-advance ─────────
  //
  // XPA-8 B-2.6 — this used to upsert `lesson_progress` straight from the
  // browser with the learner's own JWT. RLS enforced `user_id = auth.uid()` and
  // nothing else, so the write was authenticated but not AUTHORIZED: a single
  // API call let any account complete any lesson, in a course it had never been
  // entitled to, with an expired or revoked entitlement, or in a course
  // withdrawn from publication. Four of six production fixtures wrote
  // successfully with `has_course_access() = false`.
  //
  // Completion is now asserted through `completeLesson`, which re-checks the
  // entitlement seam server-side before writing. The browser proposes; the
  // server decides.
  //
  // The stale comment that used to sit here claimed "In PILOT_MODE userId is
  // null, so localStorage is the only persistence." That has been false since
  // UAT-ACCESS-01 — `userId` is set at line ~217 for any signed-in learner, in
  // every mode, and authenticated pilot learners have been persisting to the
  // database all along. It was the residue that made the mode coupling look
  // deliberate.
  async function markComplete(suppressAutoAdvance = false) {
    if (!lesson || completed) return
    const courseId = courseIdRef.current
    const snapshot = progressRef.current

    // Optimistic. The sidebar ticks, the remaining-time estimate and the
    // auto-advance banner all read this state, and a completion that is going
    // to be accepted should not wait a round trip to feel done.
    setCompleted(true)
    if (!suppressAutoAdvance) setJustCompleted(true)
    setCompletionError(null)
    updateProgress({ ...snapshot, [lesson.id]: true })

    // Anonymous pilot browsing has no identity to attribute progress to and no
    // entitlement to check; localStorage above is the whole of its persistence,
    // exactly as before. This is the one remaining branch and it turns on
    // IDENTITY, not on PLATFORM_MODE.
    if (!userId || !courseId) return

    const result = await completeLesson(lesson.id, courseId)
    if (result.ok) return

    // Refused. Put the UI back where it was rather than showing a tick the
    // server did not record — a learner whose access lapsed mid-course must not
    // be told they finished something the transcript will not contain.
    setCompleted(false)
    setJustCompleted(false)
    autoCompletedRef.current = false
    updateProgress(snapshot)
    setCompletionError(
      result.reason === 'access_ended'
        ? 'Votre accès à cette formation n’est plus actif. Votre progression est conservée — contactez-nous pour le rétablir.'
        : 'Votre progression n’a pas pu être enregistrée. Rechargez la page ou contactez-nous si cela persiste.'
    )
  }

  // ── Video: complete within final 2 s — save progress, suppress countdown ──
  function handleVideoTimeUpdate() {
    tracking.onTimeUpdate()
    if (completed || autoCompletedRef.current || !videoRef.current) return
    const { currentTime, duration, seeking } = videoRef.current
    if (seeking) return
    if (duration > 0 && currentTime > 0 && duration - currentTime <= 2) {
      autoCompletedRef.current = true
      markComplete(true) // suppress auto-advance; onEnded triggers the countdown
    }
  }

  // ── Video: capture real duration from metadata for the lesson info strip ──
  function handleVideoLoadedMetadata() {
    tracking.onLoadedMetadata()
    const dur = videoRef.current?.duration
    if (dur && isFinite(dur) && dur > 0) setVideoDuration(Math.ceil(dur / 60))
  }

  // ── Video: natural end — trigger auto-advance countdown ──────────────────
  function handleVideoEnded() {
    autoCompletedRef.current = true
    if (!completed) {
      markComplete(false) // short video or seeked to end before threshold
    } else if (!autoAdvanceCancelled) {
      setJustCompleted(true) // threshold already saved progress; start countdown
    }
  }

  // ── Derived navigation state ──────────────────────────────────────────────
  // Order lessons the same way the sidebar renders them: standalone intro
  // lessons first, then the numbered modules' remaining lessons. Each lesson
  // keeps its *raw* owning module (so its URL and quiz gating are unchanged).
  const sidebarStructure = buildSidebarStructure(modules)
  // MEDIA-INTRO-01: the sequence is derived by the same module that builds the
  // sidebar, so the prev/next controls cannot drift from what is rendered.
  const allLessons: FlatLesson[] = buildLessonSequence(modules)
  const currentIndex              = lesson ? allLessons.findIndex(l => l.id === lesson.id) : -1
  const prevLesson                = currentIndex > 0                       ? allLessons[currentIndex - 1] : null
  const nextLesson                = currentIndex < allLessons.length - 1  ? allLessons[currentIndex + 1] : null
  const isLastLesson              = currentIndex === allLessons.length - 1
  const isLastLessonInModule      = !!lesson && !!module &&
    module.lessons[module.lessons.length - 1]?.id === lesson.id

  const currentModHasQuiz  = modulesWithQuiz.has(module?.id ?? '')
  const currentModPassed   = validatedModules.has(module?.id ?? '')
  // QUIZ-1A: the formative quiz attached to THIS lesson, if any. Deliberately
  // absent from `nextIsBlocked` below — offered, never gating (Ruling 1).
  const lessonQuiz         = lesson ? lessonQuizzes.get(lesson.id) : undefined
  const lessonQuizId       = lessonQuiz?.id
  // CX-RAPID-09 S2-13 / S2-11: there is no `nextIsBlocked` any more. It was
  // `!PILOT_MODE && ...`, so the module quiz was skipped in production while a
  // lock appeared elsewhere. The module quiz is now a STEP in every mode (the
  // next step after a module's last lesson, until passed) and never a lock.
  const stepInput: NextStepInput = {
    courseSlug,
    module,
    nextLesson:           nextLesson ? { moduleId: nextLesson.module.id, lessonId: nextLesson.id } : null,
    isLastLesson,
    isLastLessonInModule,
    moduleHasQuiz:        currentModHasQuiz,
    moduleQuizPassed:     currentModPassed,
    hasFinalExam,
    finalExamPassed,
  }
  const nextStep = resolveNextStep(stepInput)

  // ── Lesson metadata ────────────────────────────────────────────────────────
  // moduleIndex is kept on the raw module list for the remaining-time / quiz math.
  const moduleIndex     = module ? modules.findIndex(m => m.id === module.id) : -1
  // Display numbering follows the visible (standalone-partitioned) structure.
  const activeIsStandalone = !!lesson && sidebarStructure.standalone.some(s => s.lesson.id === lesson.id)
  const numberedIndex   = module ? sidebarStructure.modules.findIndex(m => m.id === module.id) : -1
  const numberedModule  = numberedIndex >= 0 ? sidebarStructure.modules[numberedIndex] : undefined
  const moduleNumber    = numberedIndex + 1
  const lessonInModIdx  = lesson && numberedModule ? numberedModule.lessons.findIndex(l => l.id === lesson.id) : -1
  const lessonNumber    = lessonInModIdx + 1
  const totalModLessons = numberedModule?.lessons.length ?? 0
  // videoDuration (from loadedmetadata) is more accurate than the DB field; fall back gracefully
  const displayDuration = videoDuration ?? lesson?.duration_minutes ?? null

  // Remaining incomplete steps after the current lesson (lessons + unpassed quizzes)
  const FALLBACK_MINS = 5
  const remainingMinutes = (() => {
    if (currentIndex < 0 || moduleIndex < 0) return 0
    const lessonMins = allLessons
      .slice(currentIndex + 1)
      .filter(l => !progress[l.id])
      .reduce((s, l) => s + (l.duration_minutes ?? FALLBACK_MINS), 0)
    const quizMins = modules
      .filter((m, i) => i >= moduleIndex && modulesWithQuiz.has(m.id) && !validatedModules.has(m.id))
      .length * FALLBACK_MINS
    return lessonMins + quizMins
  })()

  // ── Auto-advance target ────────────────────────────────────────────────────
  //
  // QUIZ-1A FIX: the decision moved to `lib/learn/auto-advance.ts`. It used to
  // live here and opened with `if (PILOT_MODE) return nextLesson`, which sat
  // ABOVE every quiz branch. Production runs PLATFORM_MODE=pilot, so the
  // formative-quiz offer was unreachable and the player skipped the quiz — the
  // behaviour the UAT reproduced. Source-string tests could see the branch but
  // not that nothing could reach it; a pure resolver can be exercised directly.
  function getAutoAdvanceTarget(): AdvanceTarget | null {
    return resolveAutoAdvanceTarget({
      ...stepInput,
      lessonQuizId:         lessonQuizId ?? null,
      lessonQuizAttempted:  !!lessonQuizId && attemptedQuizzes.has(lessonQuizId),
    })
  }

  const autoAdvanceTarget   = getAutoAdvanceTarget()
  // LIV-01: the warm-up's own route, or null when it cannot be built.
  const lessonQuizHrefNow   = lessonQuiz ? lessonQuizHref(courseSlug, module?.id, lessonQuiz.id) : null
  const showAutoAdvance     = justCompleted && !autoAdvanceCancelled && autoAdvanceTarget !== null

  const navPrevLesson: NavLesson | null = prevLesson
    ? { id: prevLesson.id, title: prevLesson.title, module: { id: prevLesson.module.id } }
    : null
  const navNextLesson: NavLesson | null = nextLesson
    ? { id: nextLesson.id, title: nextLesson.title, module: { id: nextLesson.module.id } }
    : null

  // ── Loading / error ────────────────────────────────────────────────────────
  if (loading) {
    return (
      <div className="flex items-center justify-center h-[calc(100vh-48px)] bg-[#0f1117] text-white/40 gap-3">
        <Loader2 className="w-5 h-5 animate-spin" />
        <span className="text-sm">Chargement…</span>
      </div>
    )
  }

  if (!lesson) {
    return (
      <div className="flex flex-col items-center justify-center h-[calc(100vh-48px)] bg-[#0f1117] text-white/40 gap-4">
        {/*
          UX-1 — this is NOT a missing-lesson state.

          resolveLesson() falls back to a real lesson whenever the course has
          one, so an unknown lessonId in the URL never lands here. Reaching
          this branch means no lesson could be read AT ALL: the course row is
          not visible (withdrawn), the module/lesson read returned nothing, or
          the course has no lessons yet. Every one of those is "the formation
          is not available right now", which is what it now says.
        */}
        <p className="text-sm">Cette formation est temporairement indisponible.</p>
        <Link href="/courses" className="text-primary text-sm hover:underline">← Les formations</Link>
      </div>
    )
  }

  // ── XPA-8 WC-2B: where the media actually comes from ──────────────────────
  //
  // This browser reads the DERIVED fields (migration 054) and never the object
  // path or the legacy URL. `video_source = 'protected'` means "we host it":
  // the src becomes `/api/media/lesson/<id>/video`, which re-checks the
  // entitlement and 302s to a URL valid for five minutes, and the storage
  // location stays server-side. `'external'` hands over `video_external_url`
  // untouched. Null is no asset.
  //
  // The database decided which of those three it is, from one rule shared by
  // all three kinds, so the player and the delivery route cannot disagree —
  // and migration 055 can withdraw the raw columns from this session's role
  // without changing a line here.
  const isProtectedVideo = lesson.video_source === 'protected'
  const videoSrc    = lessonAssetSrcFromSource(lesson.id, 'video',    lesson.video_source,    lesson.video_external_url)
  const subtitleSrc = lessonAssetSrcFromSource(lesson.id, 'subtitle', lesson.subtitle_source, lesson.subtitle_external_url)
  // PDF-1. Same contract, same delivery route — a lesson support is protected
  // course content, not a download link. Null when the lesson has no PDF,
  // which is 118 of 127 lessons today.
  const pdfSrc      = lessonAssetSrcFromSource(lesson.id, 'pdf',      lesson.pdf_source,      lesson.pdf_external_url)

  return (
    <div className="relative flex h-[calc(100vh-48px)] bg-[#0f1117]">

      {/* ── Sidebar ──────────────────────────────────────────────────────── */}
      <LessonSidebar
        modules={modules}
        courseSlug={courseSlug}
        activeLessonId={lesson.id}
        activeModuleId={module?.id ?? null}
        progress={progress}
        validatedModules={validatedModules}
        modulesWithQuiz={modulesWithQuiz}
        lessonQuizzes={lessonQuizzes}
        attemptedQuizzes={attemptedQuizzes}
        hasFinalExam={hasFinalExam}
        finalExamPassed={finalExamPassed}
        isFinalExamActive={false}
        pilotMode={PILOT_MODE}
        sideOpen={sideOpen}
        onClose={() => setSideOpen(false)}
      />

      {/* ── Main area ─────────────────────────────────────────────────────── */}
      <div className="flex-1 flex flex-col overflow-hidden">

        {/* Top bar */}
        <div className="flex items-center gap-3 px-4 py-3 bg-[#1a1d27] border-b border-white/10 shrink-0">
          <button
            onClick={() => setSideOpen(o => !o)}
            className="md:hidden p-1.5 rounded text-white/60 hover:text-white hover:bg-white/10 transition-colors"
            aria-label="Ouvrir le menu"
          >
            <List className="w-5 h-5" />
          </button>
          <div className="flex-1 min-w-0">
            <p className="text-xs text-white/45 truncate">{activeIsStandalone ? 'Introduction' : module?.title}</p>
            <p className="text-sm font-semibold text-white truncate">{lesson.title}</p>
          </div>
          {/* XPA-8 B-2.6 — was `!PILOT_MODE &&`. The badge reports a fact about
              this learner's record, so it follows identity like every other
              completion affordance, not the operating mode. */}
          {userId !== null && completed && (
            <span className="hidden sm:flex items-center gap-1.5 text-xs text-success font-semibold shrink-0">
              <span className="w-1.5 h-1.5 rounded-full bg-success animate-pulse" />
              Complétée
            </span>
          )}
        </div>

        {/* Content area — internal scroll */}
        <div className="flex-1 overflow-y-auto bg-[#0f1117]">

          {/* Video */}
          <div className="lesson-video-wrapper max-w-4xl mx-auto mt-4">
            {videoSrc ? (
              /* XPA-8 W3 (F-2): a protected asset resolves to an application
                 route, not a Storage URL. `/api/media/...` has no file
                 extension, so it is matched explicitly here — the extension
                 test below still decides between <video> and an <iframe> for
                 EXTERNAL urls (a YouTube embed is not a media file). */
              isProtectedVideo
              || /\.(mp4|webm|mov|ogg)(\?|$)/i.test(videoSrc)
              || videoSrc.startsWith('/') ? (
                <>
                  {/* eslint-disable-next-line jsx-a11y/media-has-caption */}
                  <video
                    ref={videoRef}
                    key={videoSrc}
                    src={videoSrc}
                    controls
                    controlsList="nodownload"
                    className="absolute inset-0 w-full h-full bg-black"
                    title={lesson.title}
                    onLoadedMetadata={handleVideoLoadedMetadata}
                    onTimeUpdate={handleVideoTimeUpdate}
                    onPause={tracking.onPause}
                    onEnded={handleVideoEnded}
                  >
                    {subtitleSrc && (
                      <track kind="subtitles" src={subtitleSrc} label="Français" srcLang="fr" default />
                    )}
                  </video>
                  {subtitleSrc && (
                    <button
                      onClick={toggleCC}
                      title={ccEnabled ? 'Désactiver les sous-titres' : 'Activer les sous-titres'}
                      className={`absolute bottom-14 right-3 z-10 flex items-center gap-1.5 px-2.5 py-1.5 rounded text-xs font-bold transition-colors ${
                        ccEnabled ? 'bg-primary text-white' : 'bg-black/60 text-white/60 hover:text-white'
                      }`}
                    >
                      <Captions className="w-3.5 h-3.5" /> CC
                    </button>
                  )}
                </>
              ) : (
                <iframe
                  src={videoSrc}
                  className="absolute inset-0 w-full h-full"
                  allowFullScreen
                  allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture"
                  title={lesson.title}
                />
              )
            ) : (
              <div className="absolute inset-0 flex flex-col items-center justify-center text-white/40 gap-4">
                <div className="w-20 h-20 rounded-full bg-white/10 flex items-center justify-center">
                  <svg className="w-10 h-10" fill="currentColor" viewBox="0 0 24 24">
                    <path d="M8 5v14l11-7z" />
                  </svg>
                </div>
                <p className="text-sm">Vidéo à venir</p>
              </div>
            )}
          </div>

          {/* Lesson content + navigation */}
          <div className="max-w-3xl mx-auto px-4 pt-6 pb-28 md:pb-10">

            {/* Auto-advance banner — appears immediately after video on completion */}
            {showAutoAdvance && autoAdvanceTarget && (
              <div className="mb-6">
                <AutoAdvanceBanner
                  nextHref={autoAdvanceTarget.href}
                  nextLabel={autoAdvanceTarget.label}
                  delaySeconds={5}
                  onCancel={() => setAutoAdvanceCancelled(true)}
                />
              </div>
            )}

            {tracking.resumedAt !== null && (
              <ResumeNotice at={tracking.resumedAt} onRestart={tracking.restart} />
            )}

            <h1 className="text-2xl font-extrabold text-white mb-1.5">{lesson.title}</h1>

            {/* Lesson metadata strip */}
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 mb-6 text-[11px] text-white/35 font-medium select-none leading-relaxed">
              {activeIsStandalone ? (
                <span>Introduction</span>
              ) : moduleNumber > 0 && (
                <span>Module&nbsp;{moduleNumber}&ensp;·&ensp;Leçon&nbsp;{lessonNumber}&nbsp;/&nbsp;{totalModLessons}</span>
              )}
              {displayDuration !== null && displayDuration > 0 && (
                <>
                  <span className="text-white/15" aria-hidden>·</span>
                  <span>{displayDuration}&nbsp;min</span>
                </>
              )}
              {remainingMinutes > 0 && (
                <>
                  <span className="text-white/15" aria-hidden>·</span>
                  <span>~{fmtMinutes(remainingMinutes)}&nbsp;restantes</span>
                </>
              )}
            </div>

            {lesson.content && (
              <div
                className="prose prose-invert prose-sm max-w-none text-white/80"
                dangerouslySetInnerHTML={{ __html: lesson.content.replace(/\n/g, '<br/>') }}
              />
            )}

            {/*
              PDF-1 — lesson resources.

              Rendered ONLY when the lesson actually has a support document.
              115 of 118 lessons have none, so an always-present "no resources"
              panel would be noise on almost every screen.

              `pdfSrc` is an application URL, never a Storage URL: it resolves
              to /api/media/lesson/<id>/pdf, which re-checks the entitlement on
              every request and 302s to a URL valid for two minutes. Nothing
              durable is rendered, and this component signs nothing.
            */}
            {pdfSrc && (
              <div className="mt-8 rounded-xl border border-white/10 bg-white/5 p-4">
                <p className="mb-3 text-sm font-semibold text-white/90">Ressources</p>
                <a
                  href={pdfSrc}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-2 rounded-lg border border-white/10 bg-white/5 px-4 py-2.5 text-sm font-medium text-white/80 transition-colors hover:bg-white/10 hover:text-white"
                >
                  <FileText className="h-4 w-4 shrink-0" />
                  Télécharger le support PDF
                </a>
              </div>
            )}

            {exercises.map(ex => (
              <ExerciseBlock key={ex.id} exercise={ex} />
            ))}

            {lessonQuizHrefNow && lessonQuiz && (
              <LessonQuizCard
                title={lessonQuiz.title}
                href={lessonQuizHrefNow}
                attempted={attemptedQuizzes.has(lessonQuiz.id)}
              />
            )}

            {VOICE_LESSON_PROBE && voiceScenario && (
              <VoicePracticeBlock key={voiceScenario.id} scenario={voiceScenario} pilotMode={PILOT_MODE} />
            )}
            {!voiceScenario && voiceSettled && isVoiceMarkedLesson(lesson.title) && <VoiceComingSoon />}

            {completionError && (
              <p
                role="status"
                className="mt-6 rounded-xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs text-amber-200/90"
              >
                {completionError}
              </p>
            )}

            <LessonNavigation
              courseSlug={courseSlug}
              prevLesson={navPrevLesson}
              nextLesson={navNextLesson}
              completed={completed}
              justCompleted={justCompleted && !autoAdvanceCancelled}
              isLastLesson={isLastLesson}
              isLastLessonInModule={isLastLessonInModule}
              currentModHasQuiz={currentModHasQuiz}
              currentModPassed={currentModPassed}
              nextStep={nextStep}
              moduleId={module?.id ?? null}
              // XPA-8 B-2.6 — was `pilotMode={PILOT_MODE}`. An operating mode is
              // not an academic authority; identity is. A signed-in learner sees
              // the same completion control in pilot and in private mode, and
              // whether they may actually record it is decided server-side by
              // the entitlement seam, not here.
              canComplete={userId !== null}
              hasFinalExam={hasFinalExam}
              finalExamPassed={finalExamPassed}
              onMarkComplete={() => markComplete(false)}
            />
          </div>
        </div>
      </div>
    </div>
  )
}
