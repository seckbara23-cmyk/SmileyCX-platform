import { z } from 'zod'

// ── Shared primitives ─────────────────────────────────────────────────────────

export const UuidSchema = z.string().uuid()

/**
 * S2-06: every message a visitor can read is French. Zod's defaults are English
 * (« Invalid email », « String must contain at most 254 character(s) »), and the
 * registration action shows the first issue of each field as-is, so a schema
 * that reaches a form must name each of its messages.
 */
export const INVALID_EMAIL_MESSAGE = 'Adresse e-mail invalide'

export const EmailSchema = z
  .string({ required_error: 'Saisissez votre adresse e-mail', invalid_type_error: INVALID_EMAIL_MESSAGE })
  .min(1, 'Saisissez votre adresse e-mail')
  .email(INVALID_EMAIL_MESSAGE)
  .max(254, 'Adresse e-mail trop longue (254 caractères au maximum)')
  .toLowerCase()

export const PasswordSchema = z
  .string({ required_error: 'Saisissez votre mot de passe' })
  .min(8, 'Le mot de passe doit contenir au moins 8 caractères')
  .max(128, 'Le mot de passe ne peut pas dépasser 128 caractères')

/**
 * Password rules for NEW learner accounts (XPA-6A).
 *
 * Stricter than PasswordSchema, which stays as-is because it also governs
 * sign-IN, where re-validating an existing password would lock out accounts
 * created under the old rules.
 *
 * Length is weighted over character-class gymnastics deliberately: 12 characters
 * with three of four classes resists offline cracking far better than 8
 * characters with a mandatory punctuation mark, and produces fewer
 * `Password1!`-shaped passwords.
 */
export const NewPasswordSchema = z
  .string({ required_error: 'Saisissez un mot de passe' })
  .min(12,'Le mot de passe doit contenir au moins 12 caractères')
  .max(128, 'Le mot de passe ne peut pas dépasser 128 caractères')
  .refine(
    v => {
      const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[^A-Za-z0-9]/].filter(re => re.test(v)).length
      return classes >= 3
    },
    'Utilisez au moins trois types de caractères parmi : minuscules, majuscules, chiffres, symboles.',
  )

// ── Auth ──────────────────────────────────────────────────────────────────────

export const SignInSchema = z.object({
  email:    EmailSchema,
  password: PasswordSchema,
})

export const SignUpSchema = z.object({
  email:     EmailSchema,
  password:  PasswordSchema,
  full_name: z.string().min(2).max(100).trim(),
})

/**
 * Public learner registration (XPA-6A).
 *
 * Collects the minimum that the profile model actually uses. Notably absent,
 * and each absence is a decision: no date of birth, no phone number, no
 * address, no company, no marketing consent bundled into the terms checkbox.
 *
 * Legal acceptance is carried as the accepted VERSION, not a boolean. A boolean
 * proves a checkbox was ticked; a version proves what was agreed to. The server
 * re-checks the submitted version against the current one, so a stale form
 * cannot record acceptance of a document the user never saw.
 */
const NameSchema = z
  .string({ required_error: 'Champ obligatoire' })
  .trim()
  .min(2, 'Au moins 2 caractères')
  .max(80, 'Au maximum 80 caractères')

/** A hidden field, but its issue still travels back to the form: French too. */
const LegalVersionSchema = z
  .string({ required_error: 'Acceptez les conditions pour continuer.' })
  .min(1, 'Acceptez les conditions pour continuer.')
  .max(64, 'Version des conditions invalide.')

export const RegistrationSchema = z
  .object({
    firstName:       NameSchema,
    lastName:        NameSchema,
    email:           EmailSchema,
    password:        NewPasswordSchema,
    confirmPassword: z.string({ required_error: 'Confirmez votre mot de passe' }),
    acceptedTermsVersion:   LegalVersionSchema,
    acceptedPrivacyVersion: LegalVersionSchema,
    captchaToken:    z.string().max(4096).optional(),
  })
  .refine(v => v.password === v.confirmPassword, {
    message: 'Les mots de passe ne correspondent pas.',
    path:    ['confirmPassword'],
  })
  .refine(v => !v.password.toLowerCase().includes(v.email.split('@')[0].toLowerCase()), {
    message: 'Le mot de passe ne doit pas contenir votre adresse e-mail.',
    path:    ['password'],
  })

export const ResendVerificationSchema = z.object({
  email:        EmailSchema,
  captchaToken: z.string().max(4096).optional(),
})

export const ForgotPasswordSchema = z.object({
  email: EmailSchema,
})

export const ResetPasswordSchema = z.object({
  password: PasswordSchema,
})

// ── Admin login ───────────────────────────────────────────────────────────────

export const AdminLoginSchema = z.object({
  username: z.string().min(1).max(100).trim(),
  password: z.string().min(1).max(128),
})

// ── Enrollment ────────────────────────────────────────────────────────────────

export const EnrollSchema = z.object({
  courseId: UuidSchema,
})

// ── Lesson completion (XPA-8 B-2.6) ───────────────────────────────────────────

/**
 * `courseId` is REQUIRED and is not a convenience.
 *
 * The server resolves the owning course from the lesson itself and treats that
 * as authoritative; this field is the caller's claim about which course it
 * thinks it is in. The action refuses when the two disagree, so a client cannot
 * reach a lesson of course B while presenting itself as being in course A.
 */
export const LessonCompleteSchema = z.object({
  lessonId: UuidSchema,
  courseId: UuidSchema,
})

// ── File upload ───────────────────────────────────────────────────────────────

export const UploadUrlSchema = z.object({
  filename:    z.string().min(1).max(255),
  contentType: z.string().min(1),
  folder:      z.enum(['cover', 'video', 'pdf']),
})

// ── Course management (admin) ─────────────────────────────────────────────────

export const CourseSlugSchema = z
  .string()
  .min(2)
  .max(100)
  .regex(/^[a-z0-9-]+$/, 'Slug must be lowercase alphanumeric with hyphens only')

export const CourseCreateSchema = z.object({
  title:          z.string().min(3).max(200).trim(),
  slug:           CourseSlugSchema,
  description:    z.string().min(10).max(5000).trim(),
  price:          z.number().min(0),
  currency:       z.string().length(3).toUpperCase(),
  level:          z.enum(['beginner', 'intermediate', 'advanced']),
  duration_hours: z.number().min(0).max(1000).nullable(),
  is_published:   z.boolean(),
  is_free:        z.boolean(),
  cover_url:      z.string().url().nullable().optional(),
})

export const CourseUpdateSchema = CourseCreateSchema.partial()

// ── Type exports ──────────────────────────────────────────────────────────────

export type SignInInput          = z.infer<typeof SignInSchema>
export type SignUpInput          = z.infer<typeof SignUpSchema>
export type RegistrationInput    = z.infer<typeof RegistrationSchema>
export type ResendVerificationInput = z.infer<typeof ResendVerificationSchema>
export type ForgotPasswordInput  = z.infer<typeof ForgotPasswordSchema>
export type ResetPasswordInput   = z.infer<typeof ResetPasswordSchema>
export type AdminLoginInput      = z.infer<typeof AdminLoginSchema>
export type EnrollInput          = z.infer<typeof EnrollSchema>
export type LessonCompleteInput  = z.infer<typeof LessonCompleteSchema>
export type UploadUrlInput       = z.infer<typeof UploadUrlSchema>
export type CourseCreateInput    = z.infer<typeof CourseCreateSchema>
export type CourseUpdateInput    = z.infer<typeof CourseUpdateSchema>
