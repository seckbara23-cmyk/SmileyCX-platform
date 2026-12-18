/**
 * Email service layer.
 *
 * Provider: Resend (https://resend.com).
 * All sending is server-side only — never import this in client components.
 *
 * Setup:
 *   1. Create a Resend account and verify your sending domain.
 *   2. Add RESEND_API_KEY to .env.local (and Vercel env vars).
 *   3. Set EMAIL_FROM to your verified sender address on the academy domain.
 *
 * In development without a real API key, emails are logged to the console
 * instead of sent. Set EMAIL_DRY_RUN=true to force this behavior in any env.
 */

import { Resend } from 'resend'
import { createLogger } from '@/lib/logger'
import {
  welcomeEmailHtml,
  welcomeEmailText,
  type WelcomeEmailData,
} from './templates/welcome'
import {
  enrollmentEmailHtml,
  enrollmentEmailText,
  type EnrollmentEmailData,
} from './templates/enrollment'
import {
  verificationEmailHtml,
  verificationEmailText,
  type VerificationEmailData,
} from './templates/verification'
import {
  paymentExceptionEmailHtml,
  paymentExceptionEmailText,
  type PaymentExceptionEmailData,
} from './templates/payment-exception'
import {
  passwordResetEmailHtml,
  passwordResetEmailText,
  type PasswordResetEmailData,
} from './templates/password-reset'
import {
  paymentConfirmationEmailHtml,
  paymentConfirmationEmailText,
  paymentConfirmationSubject,
  type PaymentConfirmationEmailData,
} from './templates/payment-confirmation'
import {
  commercialPriceAlertHtml,
  commercialPriceAlertSubject,
  commercialPriceAlertText,
  type CommercialPriceAlertData,
  commercialIntegrityAlertHtml,
  commercialIntegrityAlertSubject,
  commercialIntegrityAlertText,
  type CommercialIntegrityAlertData,
} from './templates/price-change'
import {
  prospectRequestHtml,
  prospectRequestSubject,
  prospectRequestText,
  type ProspectEmailData,
} from './templates/prospect-request'
import {
  managerPaymentHtml,
  managerPaymentSubject,
  managerPaymentText,
  type ManagerPaymentEmailData,
} from './templates/manager-payment'

import {
  enterpriseInvitationEmailHtml,
  enterpriseInvitationEmailText,
  enterpriseInvitationSubject,
  type EnterpriseInvitationEmailData,
  enterpriseAccessEmailHtml,
  enterpriseAccessEmailText,
  enterpriseAccessSubject,
  type EnterpriseAccessEmailData,
} from './templates/enterprise-invitation'

const log = createLogger('email')

/**
 * Sender identity.
 *
 * XPA-1 corrected the DISPLAY NAME to the full brand. The sending ADDRESS is
 * deliberately left on its current domain and driven entirely by EMAIL_FROM.
 *
 * Rationale (decision register Q-D): Resend only delivers from a domain it has
 * verified. Switching this fallback to @xpclient-academy.com before that domain
 * is verified would make every transactional email fail — welcome, enrollment
 * and password mail — with no error surfaced to the user. Completing the
 * migration is a one-variable operator action: verify the domain in Resend,
 * then set EMAIL_FROM. No code change is required.
 */
const FROM = process.env.EMAIL_FROM ?? 'XP Client Academy <noreply@smileycx.com>'
const DRY_RUN =
  process.env.EMAIL_DRY_RUN === 'true' || !process.env.RESEND_API_KEY

function getResend(): Resend {
  if (!process.env.RESEND_API_KEY) {
    throw new Error('RESEND_API_KEY is not set')
  }
  return new Resend(process.env.RESEND_API_KEY)
}

interface SendResult {
  success: boolean
  error?:  string
  /** Nothing left this process. A caller that must know delivery happened checks this. */
  dryRun?: boolean
}

async function sendEmail(params: {
  to:      string
  subject: string
  html:    string
  text:    string
}): Promise<SendResult> {
  if (DRY_RUN) {
    log.info({ to: params.to, subject: params.subject }, '[DRY RUN] Email not sent')
    return { success: true, dryRun: true }
  }

  try {
    const resend = getResend()
    const { error } = await resend.emails.send({
      from:    FROM,
      to:      params.to,
      subject: params.subject,
      html:    params.html,
      text:    params.text,
    })

    if (error) {
      log.error({ error, to: params.to }, 'Resend error sending email')
      return { success: false, error: error.message }
    }

    log.info({ to: params.to, subject: params.subject }, 'Email sent')
    return { success: true }
  } catch (err) {
    log.error({ err, to: params.to }, 'Unexpected email send failure')
    return { success: false, error: 'Unexpected error' }
  }
}

// ── Sends whose caller must know the provider took the message ────────────────

/**
 * CX-RAPID-09 (ADM-17). What the provider answered, for a caller that must not
 * report success on anything less than an accepted message.
 *
 * `sendEmail` above answers `success: true` in dry-run and does not return the
 * provider's id, which is right for its callers and wrong for the contact form:
 * that form told visitors « Message envoyé » while every message was lost. So
 * acceptance here means one thing only — the provider returned no error AND an
 * id. Dry-run, a missing sender, an error, an exception and a missing id are all
 * `accepted: false`, each with a short code that names the cause and carries no
 * provider text, so it can be stored and shown to an operator safely.
 *
 * Accepted is not delivered: delivery is confirmed by the provider's events, or
 * by the recipient.
 */
export type SendReceipt =
  | { readonly accepted: true;  readonly messageId: string }
  | { readonly accepted: false; readonly code: string }

/** A provider error name as a storable code: lower-case `[a-z0-9_]`, at most 64 characters. */
export function providerErrorCode(name: unknown): string {
  const raw = typeof name === 'string' ? name : ''
  const clean = raw.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return `provider_${clean || 'error'}`.slice(0, 64)
}

async function sendWithReceipt(params: {
  from:     string | undefined
  to:       string
  replyTo?: string
  subject:  string
  html:     string
  text:     string
  tags?:    { name: string; value: string }[]
}): Promise<SendReceipt> {
  if (DRY_RUN) {
    // The subject may carry what a visitor typed, so only the fact is logged.
    log.info('[DRY RUN] Email not sent; the caller is told it was not accepted')
    return { accepted: false, code: 'mailer_disabled' }
  }
  const from = params.from?.trim()
  if (!from) {
    log.error('Email not sent: no sender is configured')
    return { accepted: false, code: 'sender_unconfigured' }
  }

  try {
    const { data, error } = await getResend().emails.send({
      from,
      to:      params.to,
      subject: params.subject,
      html:    params.html,
      text:    params.text,
      ...(params.replyTo ? { reply_to: params.replyTo } : {}),
      ...(params.tags ? { tags: params.tags } : {}),
    })
    if (error) {
      const code = providerErrorCode((error as { name?: unknown }).name)
      log.error({ code }, 'Resend refused the message')
      return { accepted: false, code }
    }
    const id = typeof data?.id === 'string' ? data.id.trim() : ''
    if (!id) {
      log.error('Resend answered without a message id; treated as not accepted')
      return { accepted: false, code: 'provider_no_message_id' }
    }
    return { accepted: true, messageId: id }
  } catch {
    // The exception text may quote the request; it is not logged.
    log.error('Resend send threw')
    return { accepted: false, code: 'provider_unreachable' }
  }
}

/**
 * A contact or quote request, to the academy's mailbox, answerable by « Répondre ».
 * The sender is passed in: the contact action resolves it from EMAIL_FROM and never
 * falls back to an unverified domain.
 */
export async function sendProspectRequestEmail(params: {
  from:    string | undefined
  to:      string
  replyTo: string
  data:    ProspectEmailData
}): Promise<SendReceipt> {
  return sendWithReceipt({
    from:    params.from,
    to:      params.to,
    replyTo: params.replyTo,
    subject: prospectRequestSubject(params.data),
    html:    prospectRequestHtml(params.data),
    text:    prospectRequestText(params.data),
    tags:    [{ name: 'category', value: params.data.request.kind === 'quote' ? 'prospect_quote' : 'prospect_contact' }],
  })
}

/**
 * CX-RAPID-09 (ADM-17) — to the academy's mailbox: a new order, or a failed payment.
 * From EMAIL_FROM only, like the contact form: no fallback sender. No buyer data.
 */
export async function sendManagerPaymentNotification(
  to: string,
  data: ManagerPaymentEmailData,
): Promise<SendReceipt> {
  return sendWithReceipt({
    from:    process.env.EMAIL_FROM,
    to,
    subject: managerPaymentSubject(data),
    html:    managerPaymentHtml(data),
    text:    managerPaymentText(data),
    tags:    [{ name: 'category', value: data.kind }],
  })
}

// ── Public API ────────────────────────────────────────────────────────────────

export async function sendWelcomeEmail(
  to: string,
  data: WelcomeEmailData,
): Promise<SendResult> {
  return sendEmail({
    to,
    subject: 'Bienvenue sur XP Client Academy !',
    html:    welcomeEmailHtml(data),
    text:    welcomeEmailText(data),
  })
}

/** To an allowlisted administrator only. Carries the order reference and nothing else. */
export async function sendPaymentExceptionAlert(
  to: string,
  data: PaymentExceptionEmailData,
): Promise<SendResult> {
  return sendEmail({
    to,
    subject: `Paiement à vérifier — ${data.reference}`,
    html:    paymentExceptionEmailHtml(data),
    text:    paymentExceptionEmailText(data),
  })
}

/** XP-LAUNCH-FINAL-11 — to the learner, once, when their payment is completed (CGV art. 4.4). */
export async function sendPaymentConfirmationEmail(
  to: string,
  data: PaymentConfirmationEmailData,
): Promise<SendResult> {
  return sendEmail({
    to,
    subject: paymentConfirmationSubject(data),
    html:    paymentConfirmationEmailHtml(data),
    text:    paymentConfirmationEmailText(data),
  })
}

/** XP-PAYTECH-P7 — to an owner (ADMIN_OWNER_EMAILS) when a commercial price changes. No learner data. */
export async function sendCommercialPriceAlert(
  to: string,
  data: CommercialPriceAlertData,
): Promise<SendResult> {
  return sendEmail({
    to,
    subject: commercialPriceAlertSubject(data),
    html:    commercialPriceAlertHtml(data),
    text:    commercialPriceAlertText(data),
  })
}

/** XP-PAYTECH-P7 — the daily integrity summary, to an owner, only when something is found. */
export async function sendCommercialIntegrityAlert(
  to: string,
  data: CommercialIntegrityAlertData,
): Promise<SendResult> {
  return sendEmail({
    to,
    subject: commercialIntegrityAlertSubject(data),
    html:    commercialIntegrityAlertHtml(data),
    text:    commercialIntegrityAlertText(data),
  })
}

/** CX-RAPID-09 B2B — a new employee account: the link to choose a password. */
export async function sendEnterpriseInvitationEmail(
  to: string,
  data: EnterpriseInvitationEmailData,
): Promise<SendResult> {
  return sendEmail({
    to,
    subject: enterpriseInvitationSubject(data),
    html:    enterpriseInvitationEmailHtml(data),
    text:    enterpriseInvitationEmailText(data),
  })
}

/** CX-RAPID-09 B2B — an existing account: which courses the company opened. Password untouched. */
export async function sendEnterpriseAccessEmail(
  to: string,
  data: EnterpriseAccessEmailData,
): Promise<SendResult> {
  return sendEmail({
    to,
    subject: enterpriseAccessSubject(data),
    html:    enterpriseAccessEmailHtml(data),
    text:    enterpriseAccessEmailText(data),
  })
}

export async function sendEnrollmentEmail(
  to: string,
  data: EnrollmentEmailData,
): Promise<SendResult> {
  return sendEmail({
    to,
    subject: `Inscription confirmée — ${data.courseTitle}`,
    html:    enrollmentEmailHtml(data),
    text:    enrollmentEmailText(data),
  })
}

/**
 * XPA-6A — account email verification.
 *
 * ⚠️ OPERATIONAL DEPENDENCY, stated rather than assumed: this is the only
 * channel by which a learner can activate an account, so if Resend is in dry-run
 * (no RESEND_API_KEY, or an unverified sender domain — decision register Q-D)
 * every public registration produces an account that can never be used. The
 * caller treats a send failure as non-fatal and surfaces "resend"; the failure
 * is logged and audited, never silent.
 */
export async function sendVerificationEmail(
  to: string,
  data: VerificationEmailData,
): Promise<SendResult> {
  return sendEmail({
    to,
    subject: 'Confirmez votre adresse email — XP Client Academy',
    html:    verificationEmailHtml(data),
    text:    verificationEmailText(data),
  })
}

/**
 * XP-LAUNCH-01 — password recovery.
 *
 * Sent by `requestPasswordReset` with a link the platform generated itself
 * (a hashed recovery token for /auth/recover), so that the link works in
 * whichever browser or device it is opened. The same operational dependency
 * as verification applies: in dry-run nothing is delivered, and the neutral
 * answer the learner sees does not change.
 */
export async function sendPasswordResetEmail(
  to: string,
  data: PasswordResetEmailData,
): Promise<SendResult> {
  return sendEmail({
    to,
    subject: 'Réinitialisation de votre mot de passe — XP Client Academy',
    html:    passwordResetEmailHtml(data),
    text:    passwordResetEmailText(data),
  })
}
