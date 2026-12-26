/**
 * The intermediate courses not produced yet, announced as « À venir » — ACC-06.
 *
 * The client asked for them to be visible in the intermediate pathway, without
 * a purchase button, a link or a price; this narrows decision Q-E (only
 * published courses) for these two, at her request. They exist only as codes
 * in the administrators' registry (`course_codes`, closed to visitors): no
 * course row, no lesson, nothing to sell. So they are named here, by code and
 * registry title, rather than by opening the registry to the public.
 *
 * This is NOT an ordering of the catalogue (CAT-ARCH-02 keeps order in the
 * database, and the catalogue files must not hardcode codes): these cards are
 * only ever appended after the published courses, and each one disappears the
 * day a course with its code is published (`withUpcomingCourses`).
 *
 * Dependency-free so the catalogue's client components can read it.
 */
export interface UpcomingCourse {
  code: string
  title: string
  parcours: 'debutant' | 'intermediaire' | 'avance'
}

export const UPCOMING_COURSES: readonly UpcomingCourse[] = [
  { code: 'C2-F3', title: 'Piloter la Voix du Client (VoC)', parcours: 'intermediaire' },
  { code: 'C2-F6', title: 'Expérience digitale & omnicanale', parcours: 'intermediaire' },
]
