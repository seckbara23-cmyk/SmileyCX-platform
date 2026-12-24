import type { ReactElement } from 'react'
import { Document, Page, Text, View, StyleSheet, Svg, Path, Circle, Line, Rect, Image } from '@react-pdf/renderer'
import { qrModules } from '@/lib/pdf/qr-matrix'
import { CERTIFICATE_ISSUER_NAME, CERTIFICATE_SIGNATORY_TITLE, CERTIFICATE_SIGNATORY_ROLE } from '@/lib/brand'

interface Props {
  learnerName: string
  courseTitle: string
  certNumber: string
  issuedAt: string
  /**
   * Public verification URL (XPA-1). Optional so existing callers keep working.
   * When supplied it is printed in the footer, which is what makes a downloaded
   * certificate independently checkable — the PDF previously carried only a
   * number and a date, with no way to reach the verification page.
   * Callers build this with certificateVerifyUrl() so it always resolves on the
   * public academy domain, never the private admin portal host.
   */
  verifyUrl?: string
  /**
   * CX-RAPID-09 (CER-02) — the official logo, as PNG bytes read on the server
   * (lib/certificates/assets.ts). Absent: the text wordmark is drawn instead.
   */
  logo?: Buffer | null
  /**
   * The scanned signature, only when the owner has supplied the file. Absent:
   * the signatory's title is shown alone, with no stand-in signature.
   */
  signature?: Buffer | null
}

function formatDateFR(dateStr: string) {
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long' }).format(new Date(dateStr))
}

/** A long name is set smaller, so that the certificate always holds on one page. */
const nameSize = (name: string) => (name.length > 60 ? 18 : name.length > 36 ? 22 : 30)

const PRIMARY = '#1B2A4A'   // --xp-primary
const AMBER   = '#E8741E'   // --xp-accent
const GRAY    = '#64748B'   // --xp-text-muted
const DARK    = '#111827'
const LIGHT   = '#64748B'   // --xp-text-muted

const s = StyleSheet.create({
  page: {
    backgroundColor: '#FFFFFF',
    fontFamily: 'Helvetica',
    position: 'relative',
  },
  frame: { position: 'absolute', top: 0, left: 0, width: 842, height: 595 },
  body: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 60,
    paddingVertical: 36,
  },
  brand: {
    fontSize: 18,
    fontFamily: 'Helvetica-Bold',
    color: PRIMARY,
    marginBottom: 2,
  },
  brandCX: { color: AMBER },
  brandAcademy: { color: GRAY, fontSize: 11, fontFamily: 'Helvetica' },
  divider: { width: 60, height: 2, backgroundColor: PRIMARY, marginVertical: 5, alignSelf: 'center' },
  titleLabel: {
    fontSize: 7,
    color: GRAY,
    letterSpacing: 2,
    textTransform: 'uppercase',
    marginBottom: 18,
    textAlign: 'center',
  },
  awardedTo: { fontSize: 9, color: GRAY, marginBottom: 5, textAlign: 'center' },
  name: {
    fontFamily: 'Helvetica-Bold',
    color: DARK,
    textAlign: 'center',
    marginBottom: 4,
  },
  nameLine: { width: 140, height: 1, backgroundColor: '#E2E8F0', marginBottom: 14, alignSelf: 'center' },
  forCompleting: { fontSize: 9, color: GRAY, marginBottom: 5, textAlign: 'center' },
  course: {
    fontSize: 15,
    fontFamily: 'Helvetica-Bold',
    color: PRIMARY,
    textAlign: 'center',
    maxWidth: 520,
    marginBottom: 24,
  },
  sigRow: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: 80,
    paddingTop: 14,
    borderTopWidth: 1,
    borderTopColor: '#E2E8F0',
    width: '100%',
    marginBottom: 18,
  },
  sigBlock: { alignItems: 'center' },
  logo: { width: 83, height: 60, marginBottom: 4, alignSelf: 'center' },
  sigImage: { width: 110, height: 36, objectFit: 'contain', marginBottom: 2 },
  sigLine: { width: 90, height: 1, backgroundColor: '#E2E8F0', marginBottom: 4 },
  sigName: { fontSize: 7, fontFamily: 'Helvetica-Bold', color: '#1B2A4A', textAlign: 'center' },
  sigRole: { fontSize: 6, color: '#64748B', marginTop: 1, textAlign: 'center' },
  footer: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    paddingTop: 10,
    borderTopWidth: 1,
    borderTopColor: '#E2E8F0',
    width: '100%',
  },
  footerText: { fontSize: 7, color: '#64748B' },
  verify: { marginTop: 6, alignItems: 'center' as const },
  certNum: { fontSize: 7, fontFamily: 'Courier', color: PRIMARY },
})

/**
 * The verification URL as a QR code (XP-LAUNCH-FINAL-02), drawn module by
 * module from the same encoder as the on-screen certificate, so a printed or
 * downloaded certificate can be scanned straight to the public verification
 * page. A two-module quiet zone on a white field keeps it readable on any
 * background.
 */
function QrSvg({ value, size = 64 }: { value: string; size?: number }) {
  const modules = qrModules(value, 'M')
  const quiet = 2
  const box = modules.length + quiet * 2
  const rects: ReactElement[] = []
  modules.forEach((row, r) => row.forEach((dark, c) => {
    if (dark) rects.push(<Rect key={`${r}-${c}`} x={c + quiet} y={r + quiet} width={1} height={1} fill={PRIMARY} />)
  }))
  return (
    <Svg width={size} height={size} viewBox={`0 0 ${box} ${box}`} style={{ marginBottom: 4 }}>
      <Rect x={0} y={0} width={box} height={box} fill="#FFFFFF" />
      {rects}
    </Svg>
  )
}

function MedalSvg() {
  return (
    <Svg width="60" height="60" viewBox="0 0 60 60" style={{ marginBottom: 12 }}>
      <Circle cx="30" cy="30" r="28" fill={AMBER} />
      <Circle cx="30" cy="30" r="24" fill="none" stroke="#FFFFFF" strokeOpacity="0.3" strokeWidth="1" />
      <Path d="M30 14 L33 24 L44 24 L35 31 L38 42 L30 36 L22 42 L25 31 L16 24 L27 24 Z" fill="white" />
    </Svg>
  )
}

export function CertificatePDFDocument({ learnerName, courseTitle, certNumber, issuedAt, verifyUrl, logo, signature }: Props) {
  return (
    <Document title={`Certificat — ${learnerName}`} author="XP Client Academy">
      <Page size="A4" orientation="landscape" style={s.page}>

        {/* Outer border frame. In its own absolute View: positioned directly, the drawing still
            took the whole page in the flow and pushed the certificate onto a second one. */}
        <View style={s.frame}>
        <Svg width={842} height={595} viewBox="0 0 842 595">
          <Rect x="12" y="12" width="818" height="571" rx="10" ry="10"
            stroke={PRIMARY} strokeWidth="2.5" fill="none" />
          <Rect x="20" y="20" width="802" height="555" rx="7" ry="7"
            stroke={PRIMARY} strokeWidth="0.5" strokeOpacity="0.25" fill="none" />
          {/* Corner ornaments */}
          <Path d="M12 60 L12 12 L60 12" stroke={PRIMARY} strokeWidth="3" fill="none" strokeLinecap="round" />
          <Path d="M12 40 L12 12 L40 12" stroke={AMBER} strokeWidth="1.5" strokeOpacity="0.6" fill="none" strokeLinecap="round" />
          <Circle cx="12" cy="12" r="3" fill={AMBER} />
          <Path d="M830 60 L830 12 L782 12" stroke={PRIMARY} strokeWidth="3" fill="none" strokeLinecap="round" />
          <Path d="M830 40 L830 12 L802 12" stroke={AMBER} strokeWidth="1.5" strokeOpacity="0.6" fill="none" strokeLinecap="round" />
          <Circle cx="830" cy="12" r="3" fill={AMBER} />
          <Path d="M12 535 L12 583 L60 583" stroke={PRIMARY} strokeWidth="3" fill="none" strokeLinecap="round" />
          <Path d="M12 555 L12 583 L40 583" stroke={AMBER} strokeWidth="1.5" strokeOpacity="0.6" fill="none" strokeLinecap="round" />
          <Circle cx="12" cy="583" r="3" fill={AMBER} />
          <Path d="M830 535 L830 583 L782 583" stroke={PRIMARY} strokeWidth="3" fill="none" strokeLinecap="round" />
          <Path d="M830 555 L830 583 L802 583" stroke={AMBER} strokeWidth="1.5" strokeOpacity="0.6" fill="none" strokeLinecap="round" />
          <Circle cx="830" cy="583" r="3" fill={AMBER} />
        </Svg>
        </View>

        <View style={s.body}>
          {/* Brand — the official logo when available (CER-02), else the wordmark */}
          {logo ? (
            // eslint-disable-next-line jsx-a11y/alt-text -- react-pdf Image, not an HTML img
            <Image src={{ data: logo, format: 'png' }} style={s.logo} />
          ) : (
            <Text style={s.brand}>
              <Text>XP</Text>
              <Text style={s.brandCX}> Client</Text>
              <Text style={s.brandAcademy}> Academy</Text>
            </Text>
          )}
          <View style={s.divider} />
          <Text style={s.titleLabel}>Certificat de Réussite</Text>

          {/* Medal */}
          <MedalSvg />

          {/* Recipient */}
          <Text style={s.awardedTo}>Ce certificat est décerné à</Text>
          <Text style={{ ...s.name, fontSize: nameSize(learnerName) }}>{learnerName}</Text>
          <View style={s.nameLine} />
          <Text style={s.forCompleting}>pour avoir complété avec succès la formation</Text>
          <Text style={s.course}>{courseTitle}</Text>

          {/* Signatures */}
          <View style={s.sigRow}>
            <View style={s.sigBlock}>
              <View style={s.sigLine} />
              <Text style={s.sigName}>{CERTIFICATE_ISSUER_NAME}</Text>
              <Text style={s.sigRole}>Organisation</Text>
            </View>
            <View style={s.sigBlock}>
              {signature ? (
                // eslint-disable-next-line jsx-a11y/alt-text -- react-pdf Image, not an HTML img
                <Image src={{ data: signature, format: 'png' }} style={s.sigImage} />
              ) : null}
              <View style={s.sigLine} />
              <Text style={s.sigName}>{CERTIFICATE_SIGNATORY_TITLE}</Text>
              <Text style={s.sigRole}>{CERTIFICATE_SIGNATORY_ROLE}</Text>
            </View>
          </View>

          {/* Footer */}
          <View style={s.footer}>
            <Text style={s.footerText}>Délivré le {formatDateFR(issuedAt)}</Text>
            <Text style={s.certNum}>N° {certNumber}</Text>
          </View>
          {verifyUrl ? (
            <View style={s.verify}>
              <QrSvg value={verifyUrl} />
              <Text style={s.footerText}>Vérifier l&apos;authenticité : {verifyUrl}</Text>
            </View>
          ) : null}
        </View>
      </Page>
    </Document>
  )
}
