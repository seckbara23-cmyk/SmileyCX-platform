/**
 * The e-mail a contact or quote request becomes — CX-RAPID-09 (ADM-17).
 *
 * Addressed to the academy's own mailbox, never to the visitor. Every field the
 * visitor filled in is printed, labelled in French, so the manager can answer
 * without opening the dashboard. Reply-To is the visitor (set by the sender), so
 * « Répondre » reaches them directly.
 *
 * Everything the visitor typed is escaped in the HTML part and kept on one line
 * in the subject.
 */
import { SERVICE_LABELS, type ProspectRequest } from '@/lib/prospects/request'

export interface ProspectEmailData {
  readonly request: ProspectRequest
  /** The stored request's id, when it was stored, so the admin page can find it. */
  readonly reference: string | null
  /** When it was received, already formatted for a French reader. */
  readonly receivedAt: string
}

export const QUOTE_SUBJECT_TAG = '[Demande de devis entreprise]'
export const CONTACT_SUBJECT_TAG = '[Contact XP Client]'

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

function oneLine(s: string, max = 120): string {
  const flat = s.replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function licences(n: number): string {
  return `${n.toLocaleString('fr-FR')} ${n > 1 ? 'personnes ou licences' : 'personne ou licence'}`
}

export function prospectRequestSubject({ request }: ProspectEmailData): string {
  if (request.kind === 'quote') {
    return `${QUOTE_SUBJECT_TAG} ${oneLine(request.company, 80)} — ${licences(request.headcount)}`
  }
  return `${CONTACT_SUBJECT_TAG} ${oneLine(request.subject)}`
}

/** Label/value pairs in reading order. Empty optional values are left out. */
function rows(data: ProspectEmailData): [string, string][] {
  const r = data.request
  const out: [string, string][] = []
  if (r.kind === 'quote') {
    out.push(['Entreprise', r.company])
    out.push(['Nom du contact', r.name])
    out.push(['E-mail', r.email])
    out.push(['Téléphone', r.phone])
    out.push(['Nombre de collaborateurs ou de licences', r.headcount.toLocaleString('fr-FR')])
    out.push(['Formations souhaitées', r.courses])
  } else {
    out.push(['Nom', r.name])
    out.push(['E-mail', r.email])
    out.push(['Service', r.service ? (SERVICE_LABELS[r.service] ?? r.service) : 'Non précisé'])
    out.push(['Sujet', r.subject])
  }
  if (r.offer) out.push(['Offre consultée', r.offer === 'pack-entreprises' ? 'Pack Entreprises' : r.offer])
  out.push(['Reçue le', data.receivedAt])
  out.push(['Référence de la demande', data.reference ?? 'non enregistrée'])
  return out
}

function heading(data: ProspectEmailData): string {
  return data.request.kind === 'quote'
    ? 'Nouvelle demande de devis entreprise reçue sur le site.'
    : 'Nouveau message reçu par le formulaire de contact du site.'
}

function messageOf(data: ProspectEmailData): string {
  return data.request.message.trim()
}

const FOOTER = 'Pour répondre, utilisez simplement « Répondre » : la réponse part vers l’adresse du demandeur.'

export function prospectRequestText(data: ProspectEmailData): string {
  const lines = [heading(data), '']
  for (const [label, value] of rows(data)) lines.push(`${label} : ${value}`)
  const message = messageOf(data)
  lines.push('', 'Message :', message || '(aucun message)', '', FOOTER)
  return lines.join('\n')
}

export function prospectRequestHtml(data: ProspectEmailData): string {
  const body = rows(data).map(([label, value]) =>
    `<tr><th align="left" style="padding:4px 12px 4px 0;vertical-align:top;white-space:nowrap;">${escapeHtml(label)}</th>` +
    `<td style="padding:4px 0;">${escapeHtml(value).replace(/\n/g, '<br />')}</td></tr>`).join('\n      ')
  const message = messageOf(data)
  return `<!doctype html>
<html lang="fr">
  <body style="font-family: Arial, sans-serif; color: #1f2937; line-height: 1.5;">
    <p><strong>${escapeHtml(heading(data))}</strong></p>
    <table role="presentation" style="border-collapse:collapse;font-size:14px;">
      ${body}
    </table>
    <p><strong>Message&nbsp;:</strong></p>
    <p>${message ? escapeHtml(message).replace(/\n/g, '<br />') : '(aucun message)'}</p>
    <p style="color:#6b7280;font-size:12px;">${escapeHtml(FOOTER)}</p>
  </body>
</html>`
}
