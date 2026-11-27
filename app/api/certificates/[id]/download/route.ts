import { NextRequest, NextResponse } from 'next/server'
import { renderToBuffer } from '@react-pdf/renderer'
import React from 'react'
import { createClient } from '@/lib/supabase/server'
import { CertificatePDFDocument } from '@/lib/pdf/CertificatePDF'
import { certificateVerifyUrl } from '@/lib/brand'
import { certificatePdfAssets, certificateFileName } from '@/lib/certificates/assets'
import { isPubliclyVerifiable, type CertificateVerificationRow } from '@/lib/certificates/verification'

// @react-pdf/renderer does not run on Edge.
export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

interface RouteContext { params: Promise<{ id: string }> }

/**
 * CX-RAPID-09 (CER-03) — « Télécharger » returns the certificate itself.
 *
 * The certificate page offered only « Imprimer »: its download button appeared
 * after a background generation that stored a copy in Storage, and that copy
 * kept whatever branding it was generated with. This route renders the PDF on
 * request, with today's branding, and returns it as an attachment with a clear
 * name. It reads and writes nothing else.
 *
 * Owner only, like the other certificate PDF routes, and only for a
 * certificate the platform still vouches for: a revoked or duplicate row is not
 * handed out as a document to present.
 */
export async function GET(_req: NextRequest, { params }: RouteContext) {
  const { id } = await params
  if (!/^[0-9a-f-]{36}$/i.test(id)) return NextResponse.json({ error: 'Introuvable' }, { status: 404 })

  const supabase = await createClient()
  const { data: { user } } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Connexion requise' }, { status: 401 })

  const { data: cert } = await supabase
    .from('certificates')
    .select('id, user_id, certificate_number, issued_at, status, revoked_at, courses(title)')
    .eq('id', id)
    .maybeSingle()

  if (!cert) return NextResponse.json({ error: 'Introuvable' }, { status: 404 })
  if (cert.user_id !== user.id) return NextResponse.json({ error: 'Accès refusé' }, { status: 403 })
  if (!isPubliclyVerifiable(cert as unknown as CertificateVerificationRow)) {
    return NextResponse.json({ error: 'Ce certificat n’est plus valide.' }, { status: 410 })
  }

  const { data: profile } = await supabase
    .from('profiles')
    .select('full_name, first_name, last_name')
    .eq('id', user.id)
    .maybeSingle()

  const named = [profile?.first_name, profile?.last_name].filter(Boolean).join(' ').trim()
  const learnerName = (profile?.full_name as string | null)?.trim() || named || 'Apprenant'
  const courseTitle = (cert.courses as unknown as { title: string } | null)?.title ?? 'Formation XP Client Academy'
  const { logo, signature } = certificatePdfAssets()

  const buffer = await renderToBuffer(React.createElement(CertificatePDFDocument, {
    learnerName,
    courseTitle,
    certNumber: cert.certificate_number as string,
    issuedAt:   cert.issued_at as string,
    verifyUrl:  certificateVerifyUrl(cert.id as string),
    logo,
    signature,
  }) as React.ReactElement)

  return new NextResponse(new Uint8Array(buffer), {
    status: 200,
    headers: {
      'Content-Type':        'application/pdf',
      'Content-Disposition': `attachment; filename="${certificateFileName(cert.certificate_number as string)}"`,
      'Content-Length':      String(buffer.length),
      'Cache-Control':       'private, no-store, max-age=0',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
