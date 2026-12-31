// @vitest-environment node
/**
 * S2-17 / REM-04 — POST /api/learn/lesson-opens.
 *
 * It answers, whatever happens: the player never waits for it, and a database
 * without migration 070 must be told apart from a broken one, so that the
 * player stops asking.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const LESSON = '11111111-1111-4111-8111-111111111111'
const state = vi.hoisted(() => ({
  reply: { data: 0, error: null } as { data: unknown; error: unknown } | Error,
  calls: [] as { name: string; args: unknown }[],
}))
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {} }) }))
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => { throw new Error('the service role has no place here') } }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: async () => ({
    rpc: async (name: string, args: unknown) => {
      state.calls.push({ name, args })
      if (state.reply instanceof Error) throw state.reply
      return state.reply
    },
  }),
}))

const { POST } = await import('@/app/api/learn/lesson-opens/route')

const post = (body: unknown, type = 'application/json') => POST(new Request('https://example.test/api/learn/lesson-opens', {
  method: 'POST', headers: { 'content-type': type }, body: typeof body === 'string' ? body : JSON.stringify(body),
}) as never)

beforeEach(() => { state.reply = { data: 0, error: null }; state.calls = [] })

describe('recording an opening', () => {
  it('calls the one write path with the learner’s own session, and gives the saved position', async () => {
    state.reply = { data: 62, error: null }
    const res = await post({ lessonId: LESSON })
    expect(await res.json()).toEqual({ ok: true, resumeAt: 62 })
    expect(res.headers.get('cache-control')).toContain('no-store')
    expect(state.calls).toEqual([{ name: 'record_lesson_open', args: { p_lesson_id: LESSON, p_position_seconds: null } }])
  })

  it('saves a position, in whole seconds', async () => {
    await post({ lessonId: LESSON, position: 95.7 })
    expect(state.calls[0].args).toEqual({ p_lesson_id: LESSON, p_position_seconds: 95 })
  })

  it('a refusal by the database (no session, no access) is a plain no', async () => {
    state.reply = { data: null, error: null }
    expect(await (await post({ lessonId: LESSON })).json()).toMatchObject({ ok: false })
  })
})

describe('without migration 070', () => {
  it.each(['PGRST202', '42883'])('%s: says recording is not enabled, without an error status', async code => {
    state.reply = { data: null, error: { code } }
    const res = await post({ lessonId: LESSON })
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: false, enabled: false })
  })

  it('a broken database is not « not enabled »', async () => {
    for (const reply of [{ data: null, error: { code: '57014' } }, new Error('network')]) {
      state.reply = reply
      const body = await (await post({ lessonId: LESSON })).json()
      expect(body.ok).toBe(false)
      expect(body.enabled).toBeUndefined()
    }
  })
})

describe('what it refuses before the database', () => {
  it.each([
    ['a form post from another site', () => post(`{"lessonId":"${LESSON}"}`, 'text/plain'), 415],
    ['an oversized body', () => post({ lessonId: LESSON, x: 'a'.repeat(400) }), 413],
    ['something that is not JSON', () => post('{'), 400],
    ['a lesson id that is not one', () => post({ lessonId: 'x' }), 400],
    ['a negative position', () => post({ lessonId: LESSON, position: -1 }), 400],
    ['a position that is not a number', () => post({ lessonId: LESSON, position: '12' }), 400],
  ])('%s', async (_l, send, status) => {
    expect((await send()).status).toBe(status)
    expect(state.calls).toEqual([])
  })
})
