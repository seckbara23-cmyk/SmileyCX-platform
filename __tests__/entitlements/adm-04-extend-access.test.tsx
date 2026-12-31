/**
 * ADM-04 — an administrator moves the end of a live access to a later day.
 *
 * Only later, only live accesses, always with a reason, always on record, and
 * nothing else about the access moves: same order, same progress.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react'
import { extendedExpiry, MAX_EXTENSION_DAYS } from '@/lib/entitlements'

type Row = Record<string, unknown>
const db = vi.hoisted(() => ({
  row: null as Record<string, unknown> | null, readError: null as unknown, writeError: null as unknown,
  /** What another administrator does between the read and the write. */
  meanwhile: null as Record<string, unknown> | null,
  writes: [] as { table: string; patch: Record<string, unknown> }[], tables: new Set<string>(),
  audit: [] as Record<string, unknown>[], admin: true,
}))
vi.mock('@/lib/auth/session', () => ({
  requirePlatformAdmin: async () => { if (!db.admin) throw new Error('REDIRECT:/login'); return { id: 'admin-1', email: 'admin@example.test' } },
}))
vi.mock('@/lib/audit/log', () => ({ logAuditEvent: async (e: Row) => { db.audit.push(e); return true } }))
vi.mock('@/lib/rate-limit', () => ({ rateLimitDb: async () => ({ success: true }) }))
vi.mock('next/headers', () => ({ headers: async () => new Headers({ 'x-forwarded-for': '203.0.113.9' }) }))
vi.mock('next/cache', () => ({ revalidatePath: () => {} }))
vi.mock('@/lib/supabase/admin', () => ({
  createAdminClient: () => ({
    from: (table: string) => {
      db.tables.add(table)
      let patch: Row | null = null
      const where: [string, unknown][] = []
      const matches = () => !!db.row && where.every(([k, v]) => db.row![k] === v)
      const q: Record<string, unknown> = {
        select: () => q,
        update: (p: Row) => { patch = p; return q },
        eq: (k: string, v: unknown) => { where.push([k, v]); return q },
        maybeSingle: async () => {
          const data = matches() ? { ...db.row } : null
          if (db.meanwhile) db.row = { ...db.row, ...db.meanwhile }
          return { data: db.readError ? null : data, error: db.readError }
        },
        then: (ok: (_v: unknown) => unknown) => {
          if (db.writeError) return Promise.resolve({ data: null, error: db.writeError }).then(ok)
          const hit = matches()
          if (hit && patch) { db.writes.push({ table, patch }); db.row = { ...db.row, ...patch } }
          return Promise.resolve({ data: hit ? [{ id: 'e-1' }] : [], error: null }).then(ok)
        },
      }
      return q
    },
  }),
}))

import { extendEntitlement } from '@/app/actions/entitlements'
import { EntitlementControls } from '@/app/(admin)/admin/entitlements/EntitlementControls'

const inDays = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString()
const day = (iso: string) => iso.slice(0, 10)
const END = inDays(20)

beforeEach(() => {
  Object.assign(db, {
    row: { id: 'e-1', user_id: 'u-1', course_id: 'c-1', status: 'ACTIVE', source: 'INDIVIDUAL_PURCHASE', starts_at: inDays(-160), expires_at: END },
    readError: null, writeError: null, meanwhile: null, writes: [], tables: new Set(), audit: [], admin: true,
  })
})
afterEach(cleanup)

describe('the new end date', () => {
  const NOW = new Date('2027-06-01T10:00:00Z')
  const cur = '2027-06-30T13:25:59.34391+00:00'

  it('keeps the time of day of the current end', () => {
    expect(extendedExpiry(cur, '2027-07-30', NOW)).toEqual({ ok: true, expiresAt: '2027-07-30T13:25:59.343Z' })
  })
  it('crosses the end of February and of the year', () => {
    expect(extendedExpiry('2028-01-31T08:00:00Z', '2028-02-29', new Date('2028-01-20T00:00:00Z'))).toMatchObject({ ok: true, expiresAt: '2028-02-29T08:00:00.000Z' })
    expect(extendedExpiry('2027-12-15T08:00:00Z', '2028-01-14', new Date('2027-12-01T00:00:00Z'))).toMatchObject({ ok: true })
  })
  it.each(['2027-06-30', '2027-06-29', '2026-07-30'])('never shortens or repeats: %s', d => {
    expect(extendedExpiry(cur, d, NOW).ok).toBe(false)
  })
  it.each(['', '30/07/2027', '2027-02-30', '2027-13-01', '2027-07-30T00:00:00Z', 'demain'])('refuses « %s »', d => {
    expect(extendedExpiry(cur, d, NOW).ok).toBe(false)
  })
  it('reopens an access that ended yesterday, only towards the future', () => {
    const after = new Date('2027-07-10T10:00:00Z')
    expect(extendedExpiry(cur, '2027-07-05', after).ok).toBe(false)
    expect(extendedExpiry(cur, '2027-08-09', after).ok).toBe(true)
  })
  it('stops at a year', () => {
    expect(extendedExpiry(cur, '2028-06-30', NOW).ok).toBe(true)
    expect(extendedExpiry(cur, '2029-06-30', NOW).ok).toBe(false)
    expect(MAX_EXTENSION_DAYS).toBe(366)
  })
  it('has nothing to extend without an end date', () => {
    expect(extendedExpiry(null, '2027-07-30', NOW).ok).toBe(false)
  })
})

describe('extending an access', () => {
  it('moves the end date, and only that', async () => {
    const to = day(inDays(50))
    expect(await extendEntitlement('e-1', to, 'Panne de trois jours')).toEqual({ ok: true, message: 'Accès prolongé.' })
    expect(db.writes).toHaveLength(1)
    expect(Object.keys(db.writes[0].patch)).toEqual(['expires_at'])
    expect(day(db.writes[0].patch.expires_at as string)).toBe(to)
    expect([...db.tables]).toEqual(['entitlements'])
  })
  it('is recorded with both dates, who, for whom and why', async () => {
    await extendEntitlement('e-1', day(inDays(50)), '  Panne de trois jours ')
    expect(db.audit).toEqual([expect.objectContaining({
      eventType: 'entitlement.extended', outcome: 'success', actorId: 'admin-1', subjectUserId: 'u-1', reason: 'Panne de trois jours', ip: '203.0.113.9',
      metadata: expect.objectContaining({ entitlementId: 'e-1', previousExpiresAt: END, newExpiresAt: db.writes[0].patch.expires_at, source: 'INDIVIDUAL_PURCHASE' }),
    })])
  })
  it('keeps a suspended access suspended', async () => {
    db.row!.status = 'SUSPENDED'
    expect((await extendEntitlement('e-1', day(inDays(50)), 'Accord écrit')).ok).toBe(true)
    expect(db.row!.status).toBe('SUSPENDED')
  })
  it.each(['REVOKED', 'EXPIRED', 'CANCELLED', 'PENDING'])('refuses an access that is %s', async status => {
    db.row!.status = status
    expect((await extendEntitlement('e-1', day(inDays(50)), 'Accord écrit')).ok).toBe(false)
    expect(db.writes).toEqual([])
  })
  it('needs a reason, an existing access and a readable one', async () => {
    for (const r of ['', '   ok ', undefined as unknown as string]) expect((await extendEntitlement('e-1', day(inDays(50)), r)).ok).toBe(false)
    expect(db.tables.size).toBe(0)
    expect((await extendEntitlement('e-2', day(inDays(50)), 'Accord écrit')).ok).toBe(false)
    db.readError = { message: 'x' }
    expect((await extendEntitlement('e-1', day(inDays(50)), 'Accord écrit')).ok).toBe(false)
    expect(db.writes).toEqual([])
  })
  it('does nothing when the access changed in the meantime', async () => {
    for (const change of [{ status: 'REVOKED' }, { expires_at: inDays(50) }]) {
      db.meanwhile = change
      expect(await extendEntitlement('e-1', day(inDays(60)), 'Accord écrit')).toEqual({ ok: false, message: 'Cet accès a changé entre-temps. Actualisez la page.' })
      db.row = { ...db.row, status: 'ACTIVE', expires_at: END }
    }
    expect(db.writes).toEqual([])
    expect(db.audit).toEqual([])
  })
  it('records a failed write as a failure', async () => {
    db.writeError = { message: 'boom' }
    expect((await extendEntitlement('e-1', day(inDays(50)), 'Accord écrit')).ok).toBe(false)
    expect(db.audit).toEqual([expect.objectContaining({ outcome: 'failure', reason: 'boom' })])
  })
  it('is for administrators', async () => {
    db.admin = false
    await expect(extendEntitlement('e-1', day(inDays(50)), 'Accord écrit')).rejects.toThrow('REDIRECT')
    expect(db.tables.size).toBe(0)
  })
})

describe('the button', () => {
  it('proposes 30 more days, asks why, and closes once saved', async () => {
    render(<EntitlementControls entitlementId="e-1" status="ACTIVE" expiresAt={END} />)
    fireEvent.click(screen.getByRole('button', { name: /Prolonger/ }))
    expect((screen.getByLabelText('Nouvelle date de fin') as HTMLInputElement).value).toBe(day(new Date(new Date(END).getTime() + 30 * 86_400_000).toISOString()))
    fireEvent.change(screen.getByLabelText(/Motif/), { target: { value: 'Panne de trois jours' } })
    fireEvent.click(screen.getByRole('button', { name: 'Prolonger cet accès' }))
    await waitFor(() => expect(screen.queryByLabelText('Nouvelle date de fin')).toBeNull())
    expect(db.writes).toHaveLength(1)
  })
  it('shows a refusal and keeps what was typed', async () => {
    db.meanwhile = { status: 'REVOKED' }
    render(<EntitlementControls entitlementId="e-1" status="ACTIVE" expiresAt={END} />)
    fireEvent.click(screen.getByRole('button', { name: /Prolonger/ }))
    fireEvent.change(screen.getByLabelText(/Motif/), { target: { value: 'Accord écrit' } })
    fireEvent.click(screen.getByRole('button', { name: 'Prolonger cet accès' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('a changé entre-temps')
    expect((screen.getByLabelText(/Motif/) as HTMLInputElement).value).toBe('Accord écrit')
  })
  it('opens a window naming the learner and the course, and closes without saving', () => {
    render(<EntitlementControls entitlementId="e-1" status="ACTIVE" expiresAt={END} label="Awa Test · Accueil client" />)
    const open = screen.getByRole('button', { name: 'Prolonger' })
    for (const leave of [
      () => fireEvent.keyDown(document, { key: 'Escape' }),
      () => fireEvent.click(screen.getByRole('button', { name: 'Annuler' })),
    ]) {
      open.focus()
      fireEvent.click(open)
      expect(screen.getByRole('dialog')).toHaveTextContent('Awa Test · Accueil client')
      expect(screen.getByLabelText('Nouvelle date de fin')).toHaveFocus()
      leave()
      expect(screen.queryByRole('dialog')).toBeNull()
      expect(open).toHaveFocus()
    }
    expect(db.writes).toHaveLength(0)
  })
  it.each([['ACTIVE', null], ['PENDING', END], ['REVOKED', END], ['EXPIRED', END]])('is absent for %s with end %s', (status, end) => {
    render(<EntitlementControls entitlementId="e-1" status={status} expiresAt={end} />)
    expect(screen.queryByRole('button', { name: /Prolonger/ })).toBeNull()
  })
})
