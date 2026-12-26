// @vitest-environment node
/**
 * CX-RAPID-09 LIV-09 / S2-15 — a downloaded lesson PDF is named after its
 * lesson, not after its internal storage code.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { pdfDownloadName } from '@/lib/media/download-name'

vi.mock('server-only', () => ({}))

const state = {
  lesson: null as Record<string, unknown> | null,
  selected: '' as string,
  signedWith: [] as unknown[][],
}

vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: () => {
      const chain: Record<string, unknown> = {}
      chain.select = (cols: string) => { state.selected = cols; return chain }
      chain.eq = () => chain
      chain.maybeSingle = async () => ({ data: state.lesson, error: null })
      return chain
    },
  }),
}))
vi.mock('@/lib/auth/course-access', () => ({ resolveCourseAccessById: async () => ({ allowed: true }) }))
vi.mock('@/lib/media/storage', async (orig) => ({
  ...(await orig<typeof import('@/lib/media/storage')>()),
  signObject: async (...args: unknown[]) => { state.signedWith.push(args); return 'https://storage.test/signed' },
}))

const { GET } = await import('@/app/api/media/lesson/[lessonId]/[kind]/route')
const UUID = '11111111-2222-4333-8444-555555555555'
const get = (kind: string) =>
  GET(new Request('https://x.test/api/media') as never, { params: Promise.resolve({ lessonId: UUID, kind }) } as never)

beforeEach(() => {
  state.signedWith = []
  state.lesson = {
    id: UUID, title: 'Émotions, frictions & mini-cartographie 📥',
    video_object_path: 'video/abc123.mp4', pdf_object_path: 'pdf/7f3e9c1a-internal.pdf', subtitle_object_path: null,
    modules: { course_id: 'course-1' },
  }
})

describe('LIV-09 · the file name', () => {
  it('is the lesson title, slugified, with its accents, and .pdf', () => {
    expect(pdfDownloadName('Émotions, frictions & mini-cartographie 📥')).toBe('émotions-frictions-mini-cartographie.pdf')
    expect(pdfDownloadName('Ma mini-cartographie du parcours client')).toBe('ma-mini-cartographie-du-parcours-client.pdf')
    expect(pdfDownloadName('Cas pratique : le dossier d’Awa')).toBe('cas-pratique-le-dossier-d-awa.pdf')
  })

  it('cannot carry a path, a forbidden character or a control character', () => {
    const name = pdfDownloadName('../../etc/passwd: <x> "y" | z? *\u0000\n')
    expect(name).toBe('etc-passwd-x-y-z.pdf')
    expect(name).not.toMatch(/[\\/:*?"<>|\u0000-\u001f]/)
  })

  it('stays short, and never empty', () => {
    expect(pdfDownloadName('a'.repeat(300)).length).toBeLessThanOrEqual(84)
    expect(pdfDownloadName('')).toBe('support-xp-client-academy.pdf')
    expect(pdfDownloadName(null)).toBe('support-xp-client-academy.pdf')
    expect(pdfDownloadName('📥 — !')).toBe('support-xp-client-academy.pdf')
  })
})

describe('LIV-09 · the media route', () => {
  it('signs the PDF with the lesson title as download name', async () => {
    const res = await get('pdf')
    expect(res.status).toBe(302)
    expect(state.selected).toContain('title')
    expect(state.signedWith).toHaveLength(1)
    expect(state.signedWith[0][1]).toBe('pdf/7f3e9c1a-internal.pdf')
    expect(state.signedWith[0][3]).toBe('émotions-frictions-mini-cartographie.pdf')
  })

  it('leaves the video stream alone: no forced download', async () => {
    await get('video')
    expect(state.signedWith[0][3]).toBeUndefined()
  })
})
