/**
 * The manager's sale notices — CX-RAPID-09 (ADM-17): « Je suis prévenue par e-mail de
 * chaque événement, sans ouvrir le tableau de bord. »
 *
 * To the academy's own mailbox. What was bought, for how much, the order reference and
 * when. Nothing about the buyer: like the payment exception alert, mail passes through
 * other systems, so the learner's identity stays in the admin page, found by reference.
 */

export type ManagerPaymentKind = 'order_completed' | 'payment_failed'

export interface ManagerPaymentEmailData {
  readonly kind: ManagerPaymentKind
  /** For a failed payment: what the provider said. */
  readonly outcome?: 'failed' | 'cancelled'
  readonly productTitle: string
  /** Already formatted, e.g. « 9 900 FCFA ». */
  readonly amount: string
  readonly reference: string
  /** Already formatted for a French reader. */
  readonly occurredAt: string
}

function escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function oneLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

export function managerPaymentSubject(d: ManagerPaymentEmailData): string {
  if (d.kind === 'order_completed') return `Nouvelle commande — ${oneLine(d.productTitle)} — ${d.amount}`
  return `${d.outcome === 'cancelled' ? 'Paiement annulé' : 'Paiement échoué'} — ${oneLine(d.productTitle)} — ${d.reference}`
}

function lines(d: ManagerPaymentEmailData): { intro: string; rows: [string, string][]; after: string } {
  const rows: [string, string][] = [
    ['Formation ou pack', d.productTitle],
    ['Montant', d.amount],
    ['Référence', d.reference],
    ['Date', d.occurredAt],
  ]
  if (d.kind === 'order_completed') {
    return {
      intro: 'Une nouvelle commande vient d’être payée et confirmée par le prestataire de paiement.',
      rows,
      after: 'L’accès de l’apprenant est ouvert automatiquement. Le détail est dans Admin > Paiements.',
    }
  }
  return {
    intro: d.outcome === 'cancelled'
      ? 'Un paiement a été annulé : le prestataire de paiement indique qu’il n’a pas abouti.'
      : 'Un paiement a échoué : le prestataire de paiement indique qu’il n’a pas abouti.',
    rows,
    after: 'Aucun accès n’a été ouvert. L’apprenant peut recommencer son achat. Le détail est dans Admin > Paiements.',
  }
}

export function managerPaymentText(d: ManagerPaymentEmailData): string {
  const l = lines(d)
  return [l.intro, '', ...l.rows.map(([k, v]) => `${k} : ${v}`), '', l.after].join('\n')
}

export function managerPaymentHtml(d: ManagerPaymentEmailData): string {
  const l = lines(d)
  const rows = l.rows.map(([k, v]) => `<li>${escapeHtml(k)}&nbsp;: <strong>${escapeHtml(v)}</strong></li>`).join('')
  return `<!doctype html>
<html lang="fr">
  <body style="font-family: Arial, sans-serif; color: #1f2937; line-height: 1.5;">
    <p><strong>${escapeHtml(l.intro)}</strong></p>
    <ul>${rows}</ul>
    <p>${escapeHtml(l.after)}</p>
  </body>
</html>`
}
