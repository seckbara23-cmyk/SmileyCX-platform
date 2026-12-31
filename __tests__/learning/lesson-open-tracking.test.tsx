/**
 * S2-17 — the player's half: it reports, resumes, and never gets in the way.
 */
import { useRef } from 'react'
import { render, screen, act, fireEvent, cleanup } from '@testing-library/react'
import { forgetServerAnswer, SAVE_EVERY_MS, useLessonOpenTracking } from '@/components/lms/useLessonOpenTracking'
import ResumeNotice from '@/components/lms/ResumeNotice'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

type Body = { lessonId: string; position?: number }
let sent: Body[] = []
let options: RequestInit[] = []
let answer: (b: Body) => unknown = () => ({ ok: true, resumeAt: 0 })

/** A stand-in for the video element: jsdom plays nothing. */
const video = { currentTime: 0, duration: 300, readyState: 4 }

function Player({ lesson, signedIn = true }: { lesson: string | null; signedIn?: boolean }) {
  const ref = useRef(video as unknown as HTMLVideoElement)
  const t = useLessonOpenTracking({ lessonId: lesson, enabled: signedIn, videoRef: ref })
  return (
    <div>
      <button onClick={t.onTimeUpdate}>tick</button>
      <button onClick={t.onPause}>pause</button>
      <button onClick={t.onLoadedMetadata}>metadata</button>
      {t.resumedAt !== null && <ResumeNotice at={t.resumedAt} onRestart={t.restart} />}
      <p>lesson content</p>
    </div>
  )
}
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole('button', { name }))
const settle = () => act(async () => { for (let i = 0; i < 5; i++) await Promise.resolve() })
const saves = () => sent.filter(b => b.position !== undefined)

beforeEach(() => {
  forgetServerAnswer()
  sent = []; options = []
  answer = () => ({ ok: true, resumeAt: 0 })
  Object.assign(video, { currentTime: 0, duration: 300, readyState: 4 })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    expect(url).toBe('/api/learn/lesson-opens')
    const body = JSON.parse(String(init.body)) as Body
    sent.push(body); options.push(init)
    const a = answer(body)
    if (a instanceof Error) throw a
    return { json: async () => a }
  }))
})
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals() })

describe('without migration 070: the lesson is what it was', () => {
  it('asks once, is told it is not enabled, and stays silent for every later lesson', async () => {
    answer = () => ({ ok: false, enabled: false })
    const { rerender } = render(<Player lesson="a" />)
    await settle()
    video.currentTime = 50; click('pause')
    rerender(<Player lesson="b" />)
    video.currentTime = 90; click('tick'); click('pause')
    await settle()
    expect(sent).toEqual([{ lessonId: 'a' }])
    expect(video.currentTime).toBe(90)
    expect(screen.queryByRole('status')).toBeNull()
    expect(screen.getByText('lesson content')).toBeInTheDocument()
  })
})

describe('it never gets in the way', () => {
  it('a request that fails, or an answer that is not one, changes nothing', async () => {
    for (const bad of [new Error('offline'), null, 'x', { ok: true, resumeAt: '62' }]) {
      answer = () => bad
      const { unmount } = render(<Player lesson="a" />)
      await settle()
      expect(video.currentTime).toBe(0)
      expect(screen.getByText('lesson content')).toBeInTheDocument()
      unmount()
    }
  })

  it('records nothing for a visitor who is not signed in', async () => {
    render(<Player lesson="a" signedIn={false} />)
    await settle()
    video.currentTime = 50; click('pause')
    expect(sent).toEqual([])
  })

  it('never reports a completion (source)', () => {
    for (const f of ['components/lms/useLessonOpenTracking.ts', 'app/api/learn/lesson-opens/route.ts']) {
      expect(readFileSync(join(process.cwd(), f), 'utf8'), f).not.toMatch(/completeLesson|lesson_progress|markComplete/)
    }
  })
})

describe('resuming', () => {
  it('puts the video back where it was left, says so, and offers the start', async () => {
    answer = () => ({ ok: true, resumeAt: 62 })
    render(<Player lesson="a" />)
    await settle()
    expect(video.currentTime).toBe(62)
    expect(screen.getByRole('status')).toHaveTextContent('Lecture reprise à 1:02')
    click(/reprendre du début/i)
    expect(video.currentTime).toBe(0)
    expect(screen.queryByRole('status')).toBeNull()
  })

  it('waits for the video to load, and leaving before that keeps the saved position', async () => {
    video.readyState = 0
    answer = () => ({ ok: true, resumeAt: 62 })
    const { unmount } = render(<Player lesson="a" />)
    await settle()
    click('pause')
    expect(video.currentTime).toBe(0)
    unmount()
    expect(saves()).toEqual([])

    render(<Player lesson="a" />)
    await settle()
    video.readyState = 1; click('metadata')
    expect(video.currentTime).toBe(62)
  })

  it('never moves a learner who already started, nor to the last seconds, which would finish the lesson', async () => {
    video.currentTime = 20
    answer = () => ({ ok: true, resumeAt: 62 })
    const first = render(<Player lesson="a" />)
    await settle()
    expect(video.currentTime).toBe(20)
    first.unmount()

    video.currentTime = 0
    answer = () => ({ ok: true, resumeAt: 295 })
    render(<Player lesson="b" />)
    await settle()
    expect(video.currentTime).toBe(0)
  })

  it('ignores the answer of a lesson already left', async () => {
    answer = b => (b.lessonId === 'a' ? { ok: true, resumeAt: 62 } : { ok: true, resumeAt: 0 })
    const { rerender } = render(<Player lesson="a" />)
    rerender(<Player lesson="b" />)
    await settle()
    expect(video.currentTime).toBe(0)
  })
})

describe('saving', () => {
  it('while playing, at most once per interval; on pause, at once; and it survives the page closing', async () => {
    render(<Player lesson="a" />)
    await settle()
    video.currentTime = 10; click('tick')
    expect(saves()).toEqual([])
    vi.setSystemTime(Date.now() + SAVE_EVERY_MS)
    video.currentTime = 40.7; click('tick')
    video.currentTime = 41; click('tick')
    expect(saves()).toEqual([{ lessonId: 'a', position: 40 }])
    click('pause')
    expect(saves()).toHaveLength(2)
    expect(options.every(o => o.keepalive === true && o.method === 'POST')).toBe(true)
  })

  it('files the last position under the lesson left, not the next one', async () => {
    const { rerender } = render(<Player lesson="a" />)
    await settle()
    video.currentTime = 80; click('tick')
    video.currentTime = 0
    rerender(<Player lesson="b" />)
    await settle()
    expect(saves()).toEqual([{ lessonId: 'a', position: 80 }])
  })

  it('a video watched to the end has nothing left to resume, whatever its announced duration', async () => {
    render(<Player lesson="a" />)
    await settle()
    video.currentTime = 298; click('pause')
    expect(saves()).toEqual([{ lessonId: 'a', position: 0 }])
  })

  it('hiding the tab saves; a glance at the first second does not', async () => {
    render(<Player lesson="a" />)
    await settle()
    video.currentTime = 1
    act(() => { window.dispatchEvent(new Event('pagehide')) })
    expect(saves()).toEqual([])
    video.currentTime = 33
    act(() => { window.dispatchEvent(new Event('pagehide')) })
    expect(saves()).toEqual([{ lessonId: 'a', position: 33 }])
  })
})

describe('the player page', () => {
  const page = readFileSync(join(process.cwd(), 'app/(learn)/learn/[courseSlug]/[moduleId]/[lessonId]/page.tsx'), 'utf8')
  it('tracks signed-in learners only, and shows the notice only after a resume', () => {
    expect(page).toMatch(/useLessonOpenTracking\(\{ lessonId: lesson\?\.id \?\? null, enabled: userId !== null, videoRef \}\)/)
    expect(page).toMatch(/tracking\.resumedAt !== null && \(/)
    expect(page).toMatch(/onPause=\{tracking\.onPause\}/)
    expect(page).not.toMatch(/await tracking/)
  })
})
