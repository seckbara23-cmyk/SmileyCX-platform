/**
 * E-mails to the employees of a company that ordered licences.
 *
 * Two messages. A NEW account receives an invitation with a link to choose its
 * password; an EXISTING account is told which courses its company opened, and
 * its password is not touched. Links are composed by the caller from
 * PUBLIC_SITE_URL, as for password recovery.
 *
 * The end date is always written out: a licence taken over from a colleague
 * keeps its original end, so « 6 mois » would not be true for everyone. What the
 * company can see is what the terms of use say (CGU, art. 10).
 */
import { BRAND_NAME, PUBLIC_SITE_URL, CONTACT_EMAIL } from '@/lib/brand'

interface EnterpriseEmailData {
  firstName: string
  companyName: string
  courseTitles: string[]
  /** « 15 janvier 2027 » when the access starts later; null when it is already open. */
  from: string | null
  /** Last day of access, written out. */
  until: string
}
export interface EnterpriseInvitationEmailData extends EnterpriseEmailData { setupUrl: string }
export interface EnterpriseAccessEmailData extends EnterpriseEmailData { loginUrl: string }

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function layout(title: string, body: string, cta: { url: string; label: string }, notes: string[]): string {
  const url = escapeHtml(cta.url)
  return `<!doctype html>
<html lang="fr">
  <body style="margin:0;padding:0;background:#f4f5f7;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:32px 16px;">
      <tr><td align="center">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:16px;padding:32px;">
          <tr><td>
            <h1 style="margin:0 0 16px;font-size:22px;font-weight:800;color:#151b26;">${escapeHtml(title)}</h1>
            ${body}
            <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
              <tr><td style="border-radius:10px;background:#2563eb;">
                <a href="${url}" style="display:inline-block;padding:14px 28px;font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;">${escapeHtml(cta.label)}</a>
              </td></tr>
            </table>
            <p style="margin:0 0 4px;font-size:12px;line-height:1.5;color:#6b7280;">Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur :</p>
            <p style="margin:0 0 16px;font-size:12px;line-height:1.5;color:#2563eb;word-break:break-all;">${url}</p>
            ${notes.map(n => `<p style="margin:0 0 8px;font-size:13px;line-height:1.6;color:#6b7280;">${escapeHtml(n)}</p>`).join('')}
          </td></tr>
        </table>
        <p style="margin:20px 0 0;font-size:12px;color:#8b94a5;">
          ${escapeHtml(BRAND_NAME)} — <a href="${PUBLIC_SITE_URL}" style="color:#8b94a5;">${PUBLIC_SITE_URL.replace(/^https:\/\//, '')}</a>
          &nbsp;·&nbsp; ${escapeHtml(CONTACT_EMAIL)}
        </p>
      </td></tr>
    </table>
  </body>
</html>`
}

const p = (s: string) => `<p style="margin:0 0 12px;font-size:15px;line-height:1.6;color:#4a5262;">${s}</p>`
const list = (titles: string[]) =>
  `<ul style="margin:0 0 20px;padding-left:20px;font-size:15px;line-height:1.6;color:#151b26;">${titles.map(t => `<li>${escapeHtml(t)}</li>`).join('')}</ul>`
const hello = (firstName: string) => (firstName ? `Bonjour ${firstName},` : 'Bonjour,')
const several = (d: EnterpriseEmailData) => d.courseTitles.length > 1
const opened = (d: EnterpriseEmailData) =>
  `${d.companyName} vous donne accès ${several(d) ? 'aux formations suivantes' : 'à la formation suivante'}, ${d.from ? `du ${d.from} au ${d.until}` : `jusqu’au ${d.until}`} :`
const FOLLOW_UP = 'Votre entreprise peut voir votre progression, vos résultats et vos certificats pour ces formations.'
const SETUP_NOTE = 'Ce lien est personnel, à usage unique, et expire au bout d’une heure. S’il a expiré, utilisez « Mot de passe oublié » sur la page de connexion avec cette adresse e-mail.'

export function enterpriseInvitationSubject(d: EnterpriseInvitationEmailData): string {
  return `${d.companyName} vous donne accès à ${BRAND_NAME}`
}

export function enterpriseInvitationEmailHtml(d: EnterpriseInvitationEmailData): string {
  return layout(
    'Votre accès à la formation',
    p(escapeHtml(hello(d.firstName)))
      + p(escapeHtml(opened(d)))
      + list(d.courseTitles)
      + p(escapeHtml(`Votre compte ${BRAND_NAME} est créé. Pour commencer, choisissez votre mot de passe :`)),
    { url: d.setupUrl, label: 'Choisir mon mot de passe' },
    [SETUP_NOTE, FOLLOW_UP],
  )
}

export function enterpriseInvitationEmailText(d: EnterpriseInvitationEmailData): string {
  return text(d, `Votre compte ${BRAND_NAME} est créé. Pour commencer, choisissez votre mot de passe :`, d.setupUrl, [SETUP_NOTE, FOLLOW_UP])
}

export function enterpriseAccessSubject(d: EnterpriseAccessEmailData): string {
  return `${d.companyName} vous donne accès à ${several(d) ? 'de nouvelles formations' : 'une nouvelle formation'}`
}

export function enterpriseAccessEmailHtml(d: EnterpriseAccessEmailData): string {
  return layout(
    several(d) ? 'De nouvelles formations vous attendent' : 'Une nouvelle formation vous attend',
    p(escapeHtml(hello(d.firstName)))
      + p(escapeHtml(opened(d)))
      + list(d.courseTitles)
      + p('Connectez-vous avec votre compte habituel. Votre mot de passe ne change pas.'),
    { url: d.loginUrl, label: 'Me connecter' },
    [FOLLOW_UP],
  )
}

export function enterpriseAccessEmailText(d: EnterpriseAccessEmailData): string {
  return text(d, 'Connectez-vous avec votre compte habituel. Votre mot de passe ne change pas.', d.loginUrl, [FOLLOW_UP])
}

function text(d: EnterpriseEmailData, action: string, url: string, notes: string[]): string {
  return `${hello(d.firstName)}

${opened(d)}
${d.courseTitles.map(t => `- ${t}`).join('\n')}

${action}
${url}

${notes.join('\n')}

${BRAND_NAME} — ${PUBLIC_SITE_URL}
${CONTACT_EMAIL}
`
}
