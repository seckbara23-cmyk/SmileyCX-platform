import 'server-only'
import type { createAdminClient } from '@/lib/supabase/admin'
import { isMissingObject } from '@/lib/supabase/missing-object'
import { lastDay, sixMonthsAfter } from '@/lib/enterprise'

/**
 * The end promised by contract, and the end after an extension.
 *
 * A licence keeps the end it was given with: that is the contract. An extension
 * moves the ACCESS only (`entitlements.expires_at`). Whoever shows a company
 * access must be able to say both, so neither is ever written over the other.
 */
type Db = ReturnType<typeof createAdminClient>

export interface CompanyAccessTerms {
  /** The end given with the licence. Null for an access granted by hand, without an order. */
  contractEnd: string | null
  /** Six months after the seat was first given, transfers included. Null when its start is unknown. */
  sixMonths: string | null
}

/** Null when the terms cannot be read: the caller refuses rather than guesses. */
export async function companyAccessTerms(db: Db, access: { id: string; starts_at: string | null }): Promise<CompanyAccessTerms | null> {
  const byHand: CompanyAccessTerms = { contractEnd: null, sixMonths: access.starts_at ? sixMonthsAfter(access.starts_at) : null }
  const { data: licence, error } = await db
    .from('enterprise_licenses')
    .select('line_id, seat_no, access_expires_at')
    .eq('entitlement_id', access.id)
    .maybeSingle()
  // Before migration 071 no licence exists: every company access was granted by hand.
  if (error) return isMissingObject(error) ? byHand : null
  if (!licence) return byHand

  // A seat taken over from a colleague starts later and still ends with the first one.
  const { data: first, error: firstError } = await db
    .from('enterprise_licenses')
    .select('access_starts_at')
    .eq('line_id', licence.line_id)
    .eq('seat_no', licence.seat_no)
    .not('access_starts_at', 'is', null)
    .order('access_starts_at', { ascending: true })
    .limit(1)
    .maybeSingle()
  if (firstError || !first?.access_starts_at) return null
  return { contractEnd: licence.access_expires_at as string, sixMonths: sixMonthsAfter(first.access_starts_at as string) }
}

/**
 * The accesses whose end is no longer the one of the contract, by access id.
 * Null when one of them cannot be read: a contract date alone would pass for the
 * present one.
 */
export async function revisedEnds(
  db: Db,
  seats: { entitlement_id: string | null; access_expires_at: string | null }[],
): Promise<Map<string, string> | null> {
  const contract = new Map(seats.flatMap(s => (s.entitlement_id && s.access_expires_at ? [[s.entitlement_id, s.access_expires_at] as const] : [])))
  const ids = [...contract.keys()]
  const revised = new Map<string, string>()
  for (let i = 0; i < ids.length; i += 100) {
    const { data, error } = await db.from('entitlements').select('id, expires_at').in('id', ids.slice(i, i + 100))
    if (error || !data) return null
    for (const e of data as { id: string; expires_at: string | null }[]) {
      if (e.expires_at && lastDay(e.expires_at) !== lastDay(contract.get(e.id)!)) revised.set(e.id, e.expires_at)
    }
  }
  return revised
}
