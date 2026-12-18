'use server'

import { headers } from 'next/headers'
import { createAdminClient } from '@/lib/supabase/admin'
import { rateLimit, rateLimitDb } from '@/lib/rate-limit'
import {
  PUBLIC_VERIFICATION_COLUMNS,
  evaluateCertificate,
  normalizeCertificateNumber,
  type CertificateVerificationRow,
  type NumberVerification,
} from '@/lib/certificates/verification'

/**
 * CX-RAPID-09 (CER-04) — verify a certificate by its number (XPC-YYYY-NNNNNN).
 *
 * Public, so three rules hold:
 *
 *   * EXACT match only. The input is normalised (spaces, case, typographic
 *     dashes) and must have the exact XPC-YYYY-NNNNNN shape; there is no
 *     prefix, partial or fuzzy search, and a number that matches more than one
 *     row verifies nothing.
 *   * RATE-LIMITED per client address. The numbers are enumerable (six digits
 *     a year), so each address gets a handful of lookups per window: a per-
 *     instance counter first, then the shared database counter.
 *   * MINIMAL data. The answer carries first name and last-name initial,
 *     course, date, number and status. Never an e-mail, a user id or the
 *     certificate's internal id; the same policy module that serves the QR
 *     link decides what is valid and what may be shown.
 */
const LOOKUP_LIMIT = { limit: 10, windowMs: 10 * 60 * 1000 }

export async function verifyCertificateNumber(input: { number: string }): Promise<NumberVerification> {
  const raw = typeof input?.number === 'string' ? input.number.slice(0, 64) : ''
  const number = normalizeCertificateNumber(raw)
  if (!number) return { outcome: 'invalid' }

  const h = await headers()
  const ip = h.get('x-forwarded-for')?.split(',')[0].trim() || h.get('x-real-ip') || 'unknown'
  if (!rateLimit(`verify-number:${ip}`, LOOKUP_LIMIT).success) return { outcome: 'rate_limited' }
  const shared = await rateLimitDb(`verify-number:ip:${ip}`, LOOKUP_LIMIT)
  if (!shared.success) return { outcome: 'rate_limited' }

  const { data, error } = await createAdminClient()
    .from('certificates')
    .select(PUBLIC_VERIFICATION_COLUMNS)
    .eq('certificate_number', number)
    .limit(2)

  if (error) return { outcome: 'unavailable' }
  const rows = (data ?? []) as unknown as CertificateVerificationRow[]
  if (rows.length !== 1) return { outcome: 'unknown' }

  const verdict = evaluateCertificate(rows[0])
  if (verdict.outcome !== 'valid') return { outcome: verdict.outcome }
  const { certificateNumber, courseTitle, issuedAt, holderName } = verdict.facts
  return { outcome: 'valid', facts: { certificateNumber, courseTitle, issuedAt, holderName, status: 'valid' } }
}
