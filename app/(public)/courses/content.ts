import {
  UserRound, BarChart3, Rocket, Laptop, BadgeCheck,
  Users, MonitorSmartphone, Award, ClipboardList,
  type LucideIcon,
} from 'lucide-react'

// ── Types ─────────────────────────────────────────────────────────────────────

/**
 * Internal parcours identity. PILOT-UX-1 renamed the FIRST journey's
 * learner-facing label from "Débutant" to "Fondations" per Marième's pilot
 * corrections; the id stays `debutant` on purpose. It is a stable key used for
 * selection state and for the catalogue mapping (C1 → debutant), and renaming
 * a key to match a caption is how presentation quietly becomes schema.
 */
export type ParcoursId = 'debutant' | 'intermediaire' | 'avance'

export type CourseItem = {
  /** Academic code (C1-F1…). Null only for a row that has none. */
  code: string | null
  slug: string | null
  title: string
  desc: string
  duration: string
  level: string
  image: string | null
  available: boolean
  parcours: ParcoursId
  /**
   * CAT-02 — the authoritative commercial price, from `courses.price`.
   *
   * Carried on the item rather than fetched by the card, because the catalogue
   * is a cached server-rendered page: the card is a presentation component and
   * must not open its own database read.
   */
  price: number
  currency: string
  /** True only for a deliberately free course. Rendered as "Gratuit". */
  isFree: boolean
}

export type ParcoursConfig = {
  id: ParcoursId
  badge: string
  label: string
  title: string
  desc: string
  bullets: string[]
  tagline: string
  Icon: LucideIcon
  // Static Tailwind classes (never computed — required by the JIT compiler)
  badgeClass: string
  iconWrapClass: string
  iconClass: string
  checkClass: string
  ctaClass: string
  accentTextClass: string
}

// ── Hero ──────────────────────────────────────────────────────────────────────

export const HERO_CHIPS: { Icon: LucideIcon; label: string }[] = [
  { Icon: Laptop,     label: 'Formation en ligne' },
  { Icon: BadgeCheck, label: 'Certificats de réussite' },
]

// ── Parcours ──────────────────────────────────────────────────────────────────

export const PARCOURS: ParcoursConfig[] = [
  {
    id:     'debutant',
    badge:  'Parcours Fondations',
    label:  'Fondations',
    title:  "Pour découvrir les bases de l'expérience client",
    desc:   'Une approche accessible pour poser des fondations solides.',
    bullets: [
      // Pilot correction: the narrower persona list ("Agents, assistants,
      // clients, entrepreneurs") excluded the people the course is actually
      // for. The approved wording is deliberately role-agnostic.
      'Toute personne en contact avec des clients, quel que soit son métier',
      'Approche humaine et structurée',
      'Fondamentaux indispensables',
    ],
    tagline: 'Les fondamentaux indispensables.',
    Icon:    UserRound,
    // S2-18: the charter is navy and orange; green was off-charter. Small text
    // uses the dark orange (soon-fg, AA on light orange); the large title word
    // and the icons use the brand orange.
    badgeClass:      'bg-secondary/10 text-soon-fg',
    iconWrapClass:   'bg-secondary/10',
    iconClass:       'text-secondary',
    checkClass:      'text-secondary',
    ctaClass:        'text-soon-fg hover:text-primary',
    accentTextClass: 'text-secondary',
  },
  {
    id:     'intermediaire',
    badge:  'Parcours Intermédiaire',
    label:  'Intermédiaire',
    title:  "Pour améliorer et piloter l'expérience client",
    desc:   'Des méthodes concrètes pour élever la qualité de service.',
    bullets: [
      'Superviseurs, managers, responsables CX',
      "Pilotage et qualité de l'expérience",
      'Mesurer, analyser et optimiser son service',
    ],
    tagline: "Pilotage et qualité de l'expérience.",
    Icon:    BarChart3,
    badgeClass:      'bg-primary/10 text-primary',
    iconWrapClass:   'bg-primary/10',
    iconClass:       'text-primary',
    checkClass:      'text-primary',
    ctaClass:        'text-primary hover:text-primary-dark',
    accentTextClass: 'text-primary',
  },
  {
    id:     'avance',
    badge:  'Parcours Avancé',
    label:  'Avancé',
    title:  "Pour transformer l'expérience client et créer de la valeur",
    desc:   'Stratégie, gouvernance et transformation centrée sur le client.',
    bullets: [
      'Managers CX, dirigeants, consultants',
      'Stratégie et transformation',
      "Culture centrée sur l'expérience",
    ],
    tagline: 'Stratégie et transformation client.',
    Icon:    Rocket,
    // S2-18: violet was off-charter; navy, filled, to stay distinct from Intermédiaire.
    badgeClass:      'bg-primary text-white',
    iconWrapClass:   'bg-primary/10',
    iconClass:       'text-primary',
    checkClass:      'text-primary',
    ctaClass:        'text-primary hover:text-primary-dark',
    accentTextClass: 'text-primary',
  },
]

// ── Journey availability (UAT-FU-3) ───────────────────────────────────────────

/**
 * Whether a journey can be opened right now. Presentation state only.
 *
 * UAT-FU-3 (Marième): a journey with nothing published must say so, rather
 * than offer "Voir les formations" onto an empty list. The answer is DERIVED
 * from the course list the page already holds — published courses only, read
 * under RLS (`is_published = true`) — so no journey is ever marked by hand. The
 * day the first C3 course is published, Avancé becomes available on its own.
 *
 * Deliberately two values and nothing more: no count, no titles, no planned
 * total. Decision Q-E keeps the roadmap private, and a journey-level
 * "Bientôt disponible" discloses nothing the empty list did not already.
 */
export type ParcoursAvailability = 'available' | 'upcoming'

export function parcoursAvailability(
  courses: ReadonlyArray<Pick<CourseItem, 'parcours' | 'available'>>,
): Record<ParcoursId, ParcoursAvailability> {
  const state = {} as Record<ParcoursId, ParcoursAvailability>
  for (const { id } of PARCOURS) {
    // Everything /courses supplies is available today. Checking the flag anyway
    // means a placeholder card could never make an empty journey look open.
    state[id] = courses.some(c => c.parcours === id && c.available) ? 'available' : 'upcoming'
  }
  return state
}

// ── Courses to come (ACC-06) ──────────────────────────────────────────────────

/**
 * The intermediate courses not produced yet, announced as « À venir » — ACC-06.
 *
 * The client asked for them to be visible in the intermediate pathway, without
 * a purchase button, a link or a price; this narrows decision Q-E (only
 * published courses) for these two at her request. They exist only as codes
 * in the administrators' registry (`course_codes`, closed to visitors): no
 * course row, no lesson, nothing to sell. So they are named here, by code and
 * registry title, rather than by opening the registry to the public. A card
 * built from them has no slug and no price, so it can lead nowhere; the
 * checkout only ever accepts a published course row. The day a course with
 * one of these codes is published, its placeholder disappears on its own
 * (`withUpcomingCourses`).
 */
export interface UpcomingCourse {
  code: string
  title: string
  parcours: ParcoursId
}

export const UPCOMING_COURSES: readonly UpcomingCourse[] = [
  { code: 'C2-F3', title: 'Piloter la Voix du Client (VoC)', parcours: 'intermediaire' },
  { code: 'C2-F6', title: 'Expérience digitale & omnicanale', parcours: 'intermediaire' },
]

/** A card for a course to come: not available, no slug, no price, no image. */
export function upcomingCourseItem(u: UpcomingCourse): CourseItem {
  return {
    code: u.code, slug: null, title: u.title,
    desc: 'Cette formation est en préparation.',
    duration: '', level: PARCOURS.find(p => p.id === u.parcours)?.label ?? '',
    image: null, available: false, parcours: u.parcours,
    price: 0, currency: 'XOF', isFree: false,
  }
}

/** The published courses, then each course to come that is not published yet. */
export function withUpcomingCourses(
  published: CourseItem[],
  upcoming: readonly UpcomingCourse[] = UPCOMING_COURSES,
): CourseItem[] {
  const codes = new Set(published.map(c => c.code))
  return [...published, ...upcoming.filter(u => !codes.has(u.code)).map(upcomingCourseItem)]
}

/**
 * « 1 h », the French way (CON-12): the cards said « 1h » and the course page
 * « 1 h ». A no-break space keeps the number and its unit on one line.
 */
export function durationLabel(hours: number | string | null | undefined): string {
  if (hours === null || hours === undefined || hours === '') return ''
  const n = Number(hours)
  if (!Number.isFinite(n)) return ''
  return `${n.toLocaleString('fr-FR')} h`
}

// ───────────────────────────────────────────────────────
// CAT-02 removed `STATIC_CATALOG`, the pilot-era hardcoded course list.
//
// CAT-ARCH-01 had already stopped the catalogue reading it: /courses is driven
// by `public_catalogue_courses` plus the `courses` rows, and per decision Q-E
// the public site shows only published courses that exist - no placeholder
// cards. The array survived as dead data with zero importers, carrying invented
// titles, `available: false` placeholders and no price at all.
//
// It had to go rather than be extended: CourseItem now requires a price, and
// the only honest price is the one in the database. Adding figures to
// hardcoded rows would have invented prices for courses that do not exist.
// ───────────────────────────────────────────────────────

// ── Pricing ───────────────────────────────────────────────────────────────────
//
// The subscription plans that stood here (« Parcours Fondations 29 000 FCFA/mois »,
// « Intermédiaire 59 000 FCFA/mois », a monthly/annual toggle) were never sold:
// the platform sells single courses for six months and two packs, at the prices
// in the database and in CGV art. 2 and 3. They were removed so /courses no
// longer advertises an offer that does not exist. Prices are shown per course
// and per pack, from the database.

// ── Benefits strip ────────────────────────────────────────────────────────────

export const BENEFITS: { Icon: LucideIcon; title: string; desc: string }[] = [
  {
    Icon:  Users,
    title: 'Apprentissage pratique',
    desc:  'Des méthodes concrètes et applicables immédiatement.',
  },
  {
    Icon:  MonitorSmartphone,
    title: 'En ligne, à votre rythme',
    desc:  'Apprenez quand vous voulez, où que vous soyez.',
  },
  {
    Icon:  Award,
    title: 'Certificat de réussite',
    desc:  'Valorisez vos compétences avec un certificat.',
  },
  {
    Icon:  ClipboardList,
    title: 'Cas réels & exercices',
    desc:  'Des situations concrètes pour des résultats concrets.',
  },
]

// ── Helpers ───────────────────────────────────────────────────────────────────

export function levelLabel(level: string): string {
  // 'Débutant' is still accepted as INPUT so any legacy row or cached payload
  // still resolves; the OUTPUT is the approved label.
  if (level === 'beginner' || level === 'Débutant' || level === 'Fondations') return 'Fondations'
  if (level === 'intermediate' || level === 'Intermédiaire') return 'Intermédiaire'
  if (level === 'advanced'     || level === 'Avancé')        return 'Avancé'
  return level
}
