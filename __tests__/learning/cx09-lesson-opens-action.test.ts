// @vitest-environment node
/**
 * CX-RAPID-09 S2-17 — the player's tracking calls.
 *
 * They validate before touching the database, write only through
 * `record_lesson_open()` with the learner's OWN session (never the service
 * role), and are silent no-ops when migration 070 is absent. They never throw.
 */
const rpc = vi.hoisted(() => ({
  calls: [] as { fn: string; args: Record<string, unknown> }[],
  result: { data: 0 as unknown, error: null as null | { code: string; message?: string } },
  throws: false,
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async (fn: string, args: Record<string, unknown>) => {
      if (rpc.throws) throw new Error('network down')
      rpc.calls.push({ fn, args })
      return rpc.result
    },
  }),
}))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => { throw new Error('the service role must never record an opening') },
}))

import { recordLessonOpen, recordLessonPosition } from '@/app/actions/lesson-opens'

const LESSON = '11111111-2222-4333-8444-555555555555'

beforeEach(() => {
  rpc.calls = []
  rpc.result = { data: 0, error: null }
  rpc.throws = false
})

describe('recordLessonOpen', () => {
  it('records an opening through record_lesson_open, with a null position', async () => {
    expect(await recordLessonOpen(LESSON)).toEqual({ ok: true })
    expect(rpc.calls).toEqual([{ fn: 'record_lesson_open', args: { p_lesson_id: LESSON, p_position_seconds: null } }])
  })

  it('returns the previously saved position so the player can resume', async () => {
    rpc.result = { data: 62, error: null }
    expect(await recordLessonOpen(LESSON)).toEqual({ ok: true, resumeAt: 62 })
  })

  it('a refused call (no access, no session) is reported as not ok', async () => {
    rpc.result = { data: null, error: null }
    expect(await recordLessonOpen(LESSON)).toEqual({ ok: false })
  })

  it('rejects a malformed id without a database call', async () => {
    expect(await recordLessonOpen('not-a-uuid')).toEqual({ ok: false })
    expect(rpc.calls).toHaveLength(0)
  })

  it.each(['PGRST202', '42883'])('migration 070 absent (%s): a silent no-op', async code => {
    rpc.result = { data: null, error: { code } }
    expect(await recordLessonOpen(LESSON)).toEqual({ ok: false })
  })

  it('never throws, even when the network does', async () => {
    rpc.throws = true
    await expect(recordLessonOpen(LESSON)).resolves.toEqual({ ok: false })
  })
})

describe('recordLessonPosition', () => {
  it('saves a whole-second position', async () => {
    expect(await recordLessonPosition(LESSON, 62.7)).toEqual({ ok: true })
    expect(rpc.calls[0].args).toEqual({ p_lesson_id: LESSON, p_position_seconds: 62 })
  })

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 86_401])('refuses %s without a database call', async pos => {
    expect(await recordLessonPosition(LESSON, pos)).toEqual({ ok: false })
    expect(rpc.calls).toHaveLength(0)
  })
})
