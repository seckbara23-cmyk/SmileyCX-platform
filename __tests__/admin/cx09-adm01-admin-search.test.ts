/**
 * CX-RAPID-09 ADM-01 — server-side admin search for learners and orders.
 *
 * Runs the real search against a small in-memory table store whose ILIKE
 * follows Postgres semantics (`%`, `_`, `\` escape), so the escaping is tested
 * by behaviour: "50%" must not match everything.
 */
import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { normaliseSearchTerm, ilikePattern, searchPaymentIds, searchLearnerIds } from '@/lib/admin/search'

type Row = Record<string, unknown>
const tables: Record<string, Row[]> = {
  profiles: [
    { id: 'u1', email: 'awa.diop@example.test', full_name: 'Awa Diop', first_name: 'Awa', last_name: 'Diop' },
    { id: 'u2', email: 'moussa@example.test', full_name: 'Moussa Fall', first_name: 'Moussa', last_name: 'Fall' },
    { id: 'u3', email: 'rate_50%@example.test', full_name: 'Test Échappement', first_name: null, last_name: null },
  ],
  courses: [
    { id: 'c1', title: 'Accueil client', code: 'C1-F1' },
    { id: 'c2', title: 'Gestion des réclamations', code: 'C1-F2' },
  ],
  course_packs: [{ id: 'k1', title: 'Pack Conseiller', code: 'PACK-CONSEILLER' }],
  course_pack_courses: [{ pack_id: 'k1', course_id: 'c2' }],
  payments: [
    { id: 'p1', user_id: 'u1', reference: 'XPA-7Q2K', provider_reference: 'XPA-7Q2K', course_id: 'c1', pack_id: null },
    { id: 'p2', user_id: 'u1', reference: 'XPA-9ZZZ', provider_reference: null, course_id: 'c1', pack_id: null },
    { id: 'p3', user_id: 'u2', reference: 'XPA-PK01', provider_reference: 'XPA-PK01', course_id: null, pack_id: 'k1' },
  ],
  enrollments: [{ user_id: 'u3', course_id: 'c2' }],
  entitlements: [],
}

/** Postgres ILIKE: % any run, _ one char, \ escapes the next character. */
function ilike(value: unknown, pattern: string): boolean {
  if (typeof value !== 'string') return false
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '\\' && i + 1 < pattern.length) { re += pattern[++i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); continue }
    if (ch === '%') re += '.*'
    else if (ch === '_') re += '.'
    else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, 'is').test(value)
}

const calls: string[] = []
const failing = new Set<string>()
const fakeDb = {
  from(table: string) {
    let rows = [...(tables[table] ?? [])]
    let column = ''
    const q = {
      select(col: string) { column = col; return q },
      ilike(col: string, pattern: string) { calls.push(`${table}.${col} ilike ${pattern}`); rows = rows.filter(r => ilike(r[col], pattern)); return q },
      in(col: string, values: unknown[]) { rows = rows.filter(r => values.includes(r[col])); return q },
      limit() { return q },
      then(res: (v: unknown) => unknown) {
        if (failing.has(table)) return Promise.resolve({ data: null, error: { message: 'boom' } }).then(res)
        return Promise.resolve({ data: rows.map(r => ({ [column]: r[column] })), error: null }).then(res)
      },
    }
    return q
  },
}

const sorted = (ids: string[]) => [...ids].sort()

describe('ADM-01 · the term', () => {
  it('is trimmed, single-spaced, cut at 100 and refused under 2 characters', () => {
    expect(normaliseSearchTerm('  Awa   Diop ')).toBe('Awa Diop')
    expect(normaliseSearchTerm('a')).toBeNull()
    expect(normaliseSearchTerm(undefined)).toBeNull()
    expect(normaliseSearchTerm('x'.repeat(300))).toHaveLength(100)
    expect(normaliseSearchTerm('ab*cd')).toBe('abcd')
  })

  it('escapes LIKE metacharacters', () => {
    expect(ilikePattern('50%_a\\b')).toBe('%50\\%\\_a\\\\b%')
  })
})

describe('ADM-01 · finding an order', () => {
  it('by order reference, partial and case-insensitive', async () => {
    expect((await searchPaymentIds(fakeDb, 'xpa-7q')).ids).toEqual(['p1'])
  })

  it('by learner e-mail', async () => {
    expect(sorted((await searchPaymentIds(fakeDb, 'awa.diop@')).ids)).toEqual(['p1', 'p2'])
  })

  it('by learner name', async () => {
    expect((await searchPaymentIds(fakeDb, 'moussa fall')).ids).toEqual(['p3'])
  })

  it('by course code, including a pack that contains the course', async () => {
    expect((await searchPaymentIds(fakeDb, 'C1-F2')).ids).toEqual(['p3'])
    expect(sorted((await searchPaymentIds(fakeDb, 'accueil')).ids)).toEqual(['p1', 'p2'])
  })

  it('treats % and _ literally', async () => {
    expect((await searchPaymentIds(fakeDb, '50%')).ids).toEqual([])
    expect((await searchPaymentIds(fakeDb, 'XPA_7Q2K')).ids).toEqual([])
  })

  it('reports a partial search instead of pretending nothing matched', async () => {
    failing.add('profiles')
    const r = await searchPaymentIds(fakeDb, 'XPA-7Q2K')
    failing.clear()
    expect(r).toEqual({ ids: ['p1'], failed: true })
  })

  it('a too-short term searches nothing', async () => {
    calls.length = 0
    expect(await searchPaymentIds(fakeDb, ' x ')).toEqual({ ids: [], failed: false })
    expect(calls).toHaveLength(0)
  })
})

describe('ADM-01 · finding a learner', () => {
  it('by e-mail, name, order reference or course', async () => {
    expect((await searchLearnerIds(fakeDb, 'diop')).ids).toEqual(['u1'])
    expect((await searchLearnerIds(fakeDb, 'XPA-PK01')).ids).toEqual(['u2'])
    // u3 is enrolled in C1-F2; u2 bought the pack that contains it.
    expect(sorted((await searchLearnerIds(fakeDb, 'réclamations')).ids)).toEqual(['u2', 'u3'])
  })
})

describe('ADM-01 · wiring', () => {
  it('the users and payments pages search the database, behind requirePlatformAdmin', () => {
    const users = readFileSync(join(process.cwd(), 'app', '(admin)', 'admin', 'users', 'page.tsx'), 'utf8')
    const payments = readFileSync(join(process.cwd(), 'app', '(admin)', 'admin', 'payments', 'page.tsx'), 'utf8')
    expect(users).toMatch(/searchLearnerIds\(supabase, q\)/)
    expect(payments).toMatch(/searchPaymentIds\(supabase, q\)/)
    for (const src of [users, payments]) expect(src.indexOf('await requirePlatformAdmin()')).toBeGreaterThan(-1)
    expect(payments.indexOf('await requirePlatformAdmin()')).toBeLessThan(payments.indexOf('searchPaymentIds(supabase'))
  })

  it('never builds a PostgREST or= filter from the term', () => {
    const src = readFileSync(join(process.cwd(), 'lib', 'admin', 'search.ts'), 'utf8')
    expect(src).not.toMatch(/\.or\(/)
  })
})
