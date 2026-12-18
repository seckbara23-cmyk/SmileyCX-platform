/**
 * CX-RAPID-09 — the public catalogue: CON-12, ACC-06 and S2-18.
 *
 * CON-12: the catalogue opened on the Fondations pathway only; the client wants
 * all eight courses at once, a pathway filter only when its « Voir les
 * formations » is clicked, and « 1 h » rather than « 1h ».
 * ACC-06: the two intermediate courses not yet produced (C2-F3, C2-F6) were
 * invisible; they are shown as « À venir », with no price, link or button.
 * S2-18: « Fondations » (title) and « Gratuit » were green, outside the charter
 * (navy #1B2A4A, orange #E8741E).
 */
import { describe, it, expect, vi, afterEach } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { render, screen, fireEvent, within, cleanup } from '@testing-library/react'
import {
  PARCOURS, UPCOMING_COURSES, durationLabel, parcoursAvailability, upcomingCourseItem, withUpcomingCourses,
  type CourseItem, type ParcoursId,
} from '@/app/(public)/courses/content'

vi.mock('next/image', () => ({
  // eslint-disable-next-line @next/next/no-img-element, jsx-a11y/alt-text
  default: (p: Record<string, unknown>) => <img src={String(p.src)} alt={String(p.alt ?? '')} />,
}))

// jsdom has no scrollIntoView; the pathway buttons call it.
Element.prototype.scrollIntoView = vi.fn()

afterEach(() => cleanup())

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8')

const course = (code: string, parcours: ParcoursId, extra: Partial<CourseItem> = {}): CourseItem => ({
  code, slug: code.toLowerCase(), title: `Formation ${code}`, desc: 'Une description', duration: '1 h',
  level: parcours === 'debutant' ? 'Fondations' : 'Intermédiaire', image: null, available: true, parcours,
  price: 9900, currency: 'XOF', isFree: false, ...extra,
})

const PUBLISHED: CourseItem[] = [
  course('C1-F4', 'debutant', { price: 0, isFree: true }), course('C1-F1', 'debutant'),
  course('C1-F2', 'debutant'), course('C1-F3', 'debutant'),
  course('C2-F4', 'intermediaire'), course('C2-F1', 'intermediaire'),
  course('C2-F2', 'intermediaire'), course('C2-F5', 'intermediaire'),
]

describe('ACC-06 · the two intermediate courses not yet produced', () => {
  it('are C2-F3 and C2-F6, in the intermediate pathway, under their registry titles', () => {
    expect(UPCOMING_COURSES).toEqual([
      { code: 'C2-F3', title: 'Piloter la Voix du Client (VoC)', parcours: 'intermediaire' },
      { code: 'C2-F6', title: 'Expérience digitale & omnicanale', parcours: 'intermediaire' },
    ])
  })

  it('become cards that cannot lead anywhere: no slug, no price, not available', () => {
    const item = upcomingCourseItem(UPCOMING_COURSES[0])
    expect(item).toMatchObject({ code: 'C2-F3', slug: null, available: false, price: 0, isFree: false, image: null })
  })

  it('are added after the published courses, and dropped the day the course is published', () => {
    const all = withUpcomingCourses(PUBLISHED)
    expect(all.map(c => c.code)).toEqual([...PUBLISHED.map(c => c.code), 'C2-F3', 'C2-F6'])
    const published = [...PUBLISHED, course('C2-F3', 'intermediaire')]
    expect(withUpcomingCourses(published).filter(c => c.code === 'C2-F3')).toHaveLength(1)
    expect(withUpcomingCourses(published).find(c => c.code === 'C2-F3')!.available).toBe(true)
  })

  it('never make a pathway look open on their own', () => {
    expect(parcoursAvailability(withUpcomingCourses([])).intermediaire).toBe('upcoming')
  })

  it('the card says « À venir » and offers no price, no link and no button', async () => {
    const { default: CourseCard } = await import('@/app/(public)/courses/_components/CourseCard')
    const { container } = render(<CourseCard course={upcomingCourseItem(UPCOMING_COURSES[1])} />)
    expect(screen.getByText('Expérience digitale & omnicanale')).toBeTruthy()
    expect(screen.getAllByText('À venir').length).toBeGreaterThan(0)
    expect(container.querySelectorAll('a, button, form')).toHaveLength(0)
    expect(container.textContent).not.toMatch(/FCFA|XOF|Gratuit|Accès 6 mois|Voir la formation|Être notifié|Bientôt disponible/)
  })

  it('the catalogue page adds them to what the database publishes', () => {
    expect(read('app/(public)/courses/page.tsx')).toMatch(/<CoursesView courses=\{withUpcomingCourses\(courses\)\} \/>/)
  })
})

describe('CON-12 · all courses first, a pathway only on request', () => {
  async function view() {
    const { default: CoursesView } = await import('@/app/(public)/courses/CoursesView')
    render(<CoursesView courses={withUpcomingCourses(PUBLISHED)} />)
    return within(document.getElementById('formations')!)
  }

  it('opens on every course: the eight available ones first, then the two to come', async () => {
    const list = await view()
    expect(list.getByRole('heading', { level: 2 }).textContent).toBe('Toutes les formations')
    const titles = list.getAllByRole('heading', { level: 3 }).map(h => h.textContent)
    expect(titles).toHaveLength(10)
    expect(titles.slice(0, 8)).toEqual(PUBLISHED.map(c => c.title))
    expect(titles.slice(8)).toEqual(['Piloter la Voix du Client (VoC)', 'Expérience digitale & omnicanale'])
  })

  it('« Voir les formations » of a pathway filters to it; « Voir toutes les formations » comes back', async () => {
    const list = await view()
    const [fondations, intermediaire] = screen.getAllByRole('button', { name: /Voir les formations/ })
    fireEvent.click(fondations)
    expect(list.getAllByRole('heading', { level: 3 }).map(h => h.textContent))
      .toEqual(PUBLISHED.slice(0, 4).map(c => c.title))
    fireEvent.click(intermediaire)
    expect(list.getAllByRole('heading', { level: 3 })).toHaveLength(6)
    fireEvent.click(screen.getByRole('button', { name: /Voir toutes les formations/ }))
    expect(list.getAllByRole('heading', { level: 3 })).toHaveLength(10)
  })

  it('durations read « 1 h », with a non-breaking space, everywhere', () => {
    expect(durationLabel(1)).toBe('1 h')
    expect(durationLabel(1.5)).toBe('1,5 h')
    expect(durationLabel(null)).toBe('')
    expect(read('app/(public)/courses/page.tsx')).toContain('durationLabel(c.duration_hours)')
    const detail = read('app/(public)/courses/[slug]/page.tsx')
    expect(detail).toContain('durationLabel(durationHours)')
    expect(detail).not.toMatch(/\{durationHours\}h/)
  })
})

describe('S2-18 · the catalogue keeps to the charter', () => {
  const GREEN_OR_VIOLET = /success|green|emerald|violet|purple/

  it('no pathway is drawn in green or violet', () => {
    for (const p of PARCOURS) {
      for (const cls of [p.badgeClass, p.iconWrapClass, p.iconClass, p.checkClass, p.ctaClass, p.accentTextClass]) {
        expect(cls, `${p.id}: ${cls}`).not.toMatch(GREEN_OR_VIOLET)
      }
    }
    expect(read('app/(public)/courses/CoursesView.tsx')).not.toMatch(GREEN_OR_VIOLET)
  })

  it('« Fondations » in the list title is orange, « Gratuit » is an orange label with dark text', async () => {
    expect(PARCOURS.find(p => p.id === 'debutant')!.accentTextClass).toBe('text-secondary')
    const { default: CourseCard } = await import('@/app/(public)/courses/_components/CourseCard')
    render(<CourseCard course={PUBLISHED[0]} />)
    const gratuit = screen.getByText('Gratuit')
    expect(gratuit.className).toContain('bg-secondary')
    expect(gratuit.className).toContain('text-footer')
    expect(gratuit.className).not.toMatch(GREEN_OR_VIOLET)
  })

  it('the course page draws « Gratuit » and « Formation gratuite » in the charter too', () => {
    const detail = read('app/(public)/courses/[slug]/page.tsx')
    expect(detail).not.toMatch(/text-success">Gratuit|bg-green-100 text-green-700 text-xs font-bold px-3 py-1 rounded-full">\s*Formation gratuite/)
  })

  it('the sign-in pages show the official logo, not a typed wordmark', () => {
    const layout = read('app/(auth)/layout.tsx')
    expect(layout).toContain('src="/brand/xp-client-academy-logo.png"')
    expect(layout).toMatch(/width=\{600\}/)
    expect(layout).toMatch(/height=\{432\}/)
    expect(layout).toMatch(/w-auto/)
    expect(layout).not.toMatch(/XP<span/)
    expect(layout).not.toContain('© 2025')
  })
})
