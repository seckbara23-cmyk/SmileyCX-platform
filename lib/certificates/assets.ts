import 'server-only'
/**
 * CX-RAPID-09 (CER-02) — the images a certificate may carry.
 *
 * The logo is the official asset already shipped for the header and footer
 * (XP-BRAND-01). The signature is OPTIONAL: the owner will supply a scanned
 * signature later. Until that file exists, nothing is drawn in its place — no
 * placeholder, no handwriting font, no invented name — and the certificate
 * shows the signatory's title alone, as it does today.
 *
 * To enable the signature, add the scanned image (PNG, transparent background)
 * at `public/brand/certificate-signature.png` and redeploy. Nothing else.
 *
 * Read from disk on the server. `next.config.mjs` traces `public/brand` into
 * the functions that render certificates, so the files exist where they run.
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CERTIFICATE_LOGO_PATH, CERTIFICATE_SIGNATURE_PATH } from '@/lib/brand'

const onDisk = (publicPath: string) => join(process.cwd(), 'public', publicPath.replace(/^\/+/, ''))

function readPng(publicPath: string): Buffer | null {
  try {
    const file = onDisk(publicPath)
    if (!existsSync(file)) return null
    const buf = readFileSync(file)
    // PNG signature: a renamed or truncated file is treated as absent.
    return buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47 ? buf : null
  } catch {
    return null
  }
}

/** The public URL of the signature image, or null when none is configured. */
export function certificateSignatureSrc(): string | null {
  return readPng(CERTIFICATE_SIGNATURE_PATH) ? CERTIFICATE_SIGNATURE_PATH : null
}

/** The images the PDF embeds. Either may be null; the PDF degrades to text. */
export function certificatePdfAssets(): { logo: Buffer | null; signature: Buffer | null } {
  return { logo: readPng(CERTIFICATE_LOGO_PATH), signature: readPng(CERTIFICATE_SIGNATURE_PATH) }
}

/** `Certificat-XP-Client-Academy-XPC-2026-123456.pdf` — only safe characters reach the header. */
export function certificateFileName(certificateNumber: string | null | undefined): string {
  const number = (certificateNumber ?? '').replace(/[^A-Za-z0-9-]/g, '')
  return `Certificat-XP-Client-Academy${number ? `-${number}` : ''}.pdf`
}
