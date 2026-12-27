import type { MetadataRoute } from 'next'
import { publicUrl } from '@/lib/brand'
import { getPublicPaths, getPublishedCoursesByCatalogue, pathHref } from '@/lib/queries/catalogue'
import { coursePageHref } from '@/lib/learn/routes'
import { PUBLIC_PATHWAYS_VISIBLE } from '@/lib/catalogue/visibility'
import { getPublishedPacks, packHref } from '@/lib/commerce/packs'

/**
 * sitemap.xml (XPA-1, extended in XPA-3).
 *
 * Lists PUBLIC, publicly-renderable pages only, on the canonical academy domain.
 *
 * Path URLs are included from XPA-3, but only for paths that actually render:
 * the projection views already exclude paths with no published course, and the
 * extra check below guards against advertising a page that would 404. Listing
 * an unbuilt path would also disclose roadmap composition, which Q-E forbids.
 *
 * Course pages are what the academy sells, so each published course is listed.
 * They were left out while the catalogue was being restructured; it no longer is.
 */
/** Rebuilt hourly: a course published or withdrawn between two releases shows. */
export const revalidate = 3600

export default async function sitemap(): Promise<MetadataRoute.Sitemap> {
  const now = new Date()

  type Entry = { path: string; priority: number; changeFrequency: MetadataRoute.Sitemap[number]['changeFrequency'] }

  const staticRoutes: Entry[] = [
    { path: '/',              priority: 1.0, changeFrequency: 'weekly'  },
    { path: '/courses',       priority: 0.9, changeFrequency: 'weekly'  },
    ...(PUBLIC_PATHWAYS_VISIBLE ? [{ path: '/parcours',      priority: 0.8, changeFrequency: 'weekly'  } as Entry] : []),
    ...(PUBLIC_PATHWAYS_VISIBLE ? [{ path: '/secteurs',      priority: 0.8, changeFrequency: 'weekly'  } as Entry] : []),
    { path: '/about',         priority: 0.7, changeFrequency: 'monthly' },
    { path: '/about/founder', priority: 0.5, changeFrequency: 'yearly'  },
    { path: '/contact',       priority: 0.6, changeFrequency: 'monthly' },
    { path: '/verify-certificate', priority: 0.4, changeFrequency: 'yearly' },
    { path: '/privacy',       priority: 0.3, changeFrequency: 'yearly'  },
    { path: '/terms',         priority: 0.3, changeFrequency: 'yearly'  },
    { path: '/cgv',           priority: 0.3, changeFrequency: 'yearly'  },
    { path: '/mentions-legales', priority: 0.2, changeFrequency: 'yearly' },
  ]

  const pathRoutes: Entry[] = []
  // XP-LAUNCH-FINAL-08 (requirements V4 §13): no pathway page is public at launch.
  if (PUBLIC_PATHWAYS_VISIBLE) try {
    // `public_learning_paths` already excludes paths with no published course,
    // so membership in that view IS the "will actually render" guarantee. No
    // per-path course query is needed — that would be an N+1 for no extra
    // safety, since the detail page 404s on an empty path regardless.
    const [professional, sector] = await Promise.all([
      getPublicPaths('professional'),
      getPublicPaths('sector'),
    ])
    for (const p of [...professional, ...sector]) {
      pathRoutes.push({ path: pathHref(p), priority: 0.7, changeFrequency: 'monthly' })
    }
  } catch {
    // Projection unavailable (e.g. migration 031 not yet applied): emit the
    // static routes rather than failing the whole sitemap.
  }

  // XP-LAUNCH-FINAL-08: the published packs (V4 §17). None is listed if they cannot be read.
  const packRoutes: Entry[] = (await getPublishedPacks()).map(p => ({
    path: packHref(p.code), priority: 0.8, changeFrequency: 'weekly' as const,
  }))

  // The published courses, read as the catalogue page reads them. None if it fails.
  let courseRoutes: Entry[] = []
  try {
    courseRoutes = Array.from((await getPublishedCoursesByCatalogue()).values()).flat()
      .filter(c => c.slug)
      .map(c => ({ path: coursePageHref(c.slug), priority: 0.9, changeFrequency: 'weekly' as const }))
  } catch { /* the static routes still stand */ }

  return [...staticRoutes, ...courseRoutes, ...pathRoutes, ...packRoutes].map(r => ({
    url:             publicUrl(r.path),
    lastModified:    now,
    changeFrequency: r.changeFrequency,
    priority:        r.priority,
  }))
}
