/**
 * Enterprise employee e-mails — CX-RAPID-09 B2B.
 *
 * Two messages. A NEW account receives an invitation with a link to choose its
 * password; an EXISTING account is told which courses its company opened, and
 * its password is not touched. Links are composed by the caller from
 * PUBLIC_SITE_URL, as for password recovery.
 */
import { BRAND_NAME, PUBLIC_SITE_URL, CONTACT_EMAIL } from '@/lib/brand'

export interface EnterpriseInvitationEmailData {
  firstName: string
  companyName: string
  courseTitles: string[]
  setupUrl: string
}

export interface EnterpriseAccessEmailData {
  firstName: string
  companyName: string
  courseTitles: string[]
  loginUrl: string
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function layout(title: string, body: string, cta: { url: string; label: string }, footnote: string): string {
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
            <p style="margin:0 0 8px;font-size:13px;line-height:1.6;color:#6b7280;">${escapeHtml(footnote)}</p>
            <p style="margin:0 0 24px;font-size:12px;line-height:1.5;color:#2563eb;word-break:break-all;">${url}</p>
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
const hello = (firstName: string) => (firstName ? `Bonjour ${escapeHtml(firstName)},` : 'Bonjour,')

export function enterpriseInvitationSubject(d: EnterpriseInvitationEmailData): string {
  return `${d.companyName} vous ouvre l'accès à ${BRAND_NAME}`
}

export function enterpriseInvitationEmailHtml(d: EnterpriseInvitationEmailData): string {
  return layout(
    'Votre accès à la formation est prêt',
    p(hello(d.firstName))
      + p(`${escapeHtml(d.companyName)} vous a inscrit(e) sur ${escapeHtml(BRAND_NAME)}. Votre accès est ouvert pour 6 mois aux formations suivantes :`)
      + list(d.courseTitles)
      + p('Pour commencer, choisissez votre mot de passe :'),
    { url: d.setupUrl, label: 'Choisir mon mot de passe' },
    "Ce lien est personnel, à usage unique, et expire au bout d'une heure. S'il a expiré, utilisez « Mot de passe oublié » sur la page de connexion avec cette adresse e-mail.",
  )
}

export function enterpriseInvitationEmailText(d: EnterpriseInvitationEmailData): string {
  return `${d.firstName ? `Bonjour ${d.firstName},` : 'Bonjour,'}

${d.companyName} vous a inscrit(e) sur ${BRAND_NAME}. Votre accès est ouvert pour 6 mois aux formations suivantes :
${d.courseTitles.map(t => `- ${t}`).join('\n')}

Choisissez votre mot de passe en ouvrant ce lien :
${d.setupUrl}

Ce lien est personnel, à usage unique, et expire au bout d'une heure. S'il a expiré, utilisez « Mot de passe oublié » sur la page de connexion avec cette adresse e-mail.

${BRAND_NAME} — ${PUBLIC_SITE_URL}
${CONTACT_EMAIL}
`
}

export function enterpriseAccessSubject(d: EnterpriseAccessEmailData): string {
  return `${d.companyName} vous ouvre de nouvelles formations sur ${BRAND_NAME}`
}

export function enterpriseAccessEmailHtml(d: EnterpriseAccessEmailData): string {
  return layout(
    'De nouvelles formations vous attendent',
    p(hello(d.firstName))
      + p(`${escapeHtml(d.companyName)} vous a ouvert l'accès, pour 6 mois, aux formations suivantes :`)
      + list(d.courseTitles)
      + p('Connectez-vous avec votre compte habituel : votre mot de passe ne change pas.'),
    { url: d.loginUrl, label: 'Me connecter' },
    'Si le bouton ne fonctionne pas, copiez ce lien dans votre navigateur :',
  )
}

export function enterpriseAccessEmailText(d: EnterpriseAccessEmailData): string {
  return `${d.firstName ? `Bonjour ${d.firstName},` : 'Bonjour,'}

${d.companyName} vous a ouvert l'accès, pour 6 mois, aux formations suivantes :
${d.courseTitles.map(t => `- ${t}`).join('\n')}

Connectez-vous avec votre compte habituel : votre mot de passe ne change pas.
${d.loginUrl}

${BRAND_NAME} — ${PUBLIC_SITE_URL}
${CONTACT_EMAIL}
`
}
