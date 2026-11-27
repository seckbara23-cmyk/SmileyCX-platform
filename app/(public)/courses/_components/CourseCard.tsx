import Link from 'next/link'
import Image from 'next/image'
import { ArrowRight, Clock, GraduationCap, Lock } from 'lucide-react'
import { formatPrice } from '@/lib/utils/cn'
import type { CourseItem } from '../content'

/**
 * Catalogue card (CAT-02).
 *
 * ── WHY THE PRICE IS SHOWN BUT THE CTA IS NOT PERSONALISED ────────────────
 *
 * This card renders inside `/courses`, which is a CACHED page
 * (`export const revalidate = 60`) served identically to every visitor by the
 * cookie-less anon client. So it cannot know whether the person reading it is a
 * guest, a registered student or already entitled — and it must not try: a
 * per-viewer CTA on a shared cached page would either leak one visitor's state
 * to the next or force the whole catalogue to go dynamic.
 *
 * The price IS viewer-independent, so it belongs here. Everything that depends
 * on who is asking — "Continuer", "S'inscrire", "bientôt disponible" — belongs
 * on the course DETAIL page, which is rendered per request and already resolves
 * access through `resolveCourseAccess`. This card's job is to state the price
 * honestly and send the visitor somewhere that can answer the rest.
 */
export default function CourseCard({ course }: { course: CourseItem }) {
  return (
    <div className="cx-card flex flex-col rounded-2xl overflow-hidden hover:-translate-y-1 hover:shadow-md transition-all duration-300">

      {/* Image */}
      <div className="relative w-full h-44 bg-light shrink-0">
        {course.image ? (
          <Image
            src={course.image}
            alt=""
            fill
            sizes="(max-width: 640px) 100vw, (max-width: 1024px) 50vw, 33vw"
            className="object-cover"
          />
        ) : (
          <div className="absolute inset-0 flex items-center justify-center">
            <GraduationCap className="w-12 h-12 text-primary/20" aria-hidden />
          </div>
        )}
        {!course.available && (
          <div className="absolute inset-0 bg-dark/35 flex items-center justify-center">
            <span className="bg-white text-dark text-xs font-bold px-3 py-1.5 rounded-full inline-flex items-center gap-1.5">
              <Lock className="w-3 h-3" aria-hidden /> &Agrave; venir
            </span>
          </div>
        )}
      </div>

      {/* Body */}
      <div className="flex flex-col flex-1 p-5">
        <h3 className="text-[15px] font-bold text-dark leading-snug mb-2">{course.title}</h3>
        <p className="text-[13px] text-cx-gray leading-relaxed line-clamp-3 flex-1 mb-4">{course.desc}</p>

        {/* Price — straight from the database row, never a mode-dependent caption.
            ACC-06: a course to come has no price at all. */}
        {course.available && (
        <div className="flex items-baseline gap-2 mb-3">
          {course.isFree ? (
            // S2-18: charter colours, dark text on orange (AA), never green.
            <span className="text-sm font-extrabold px-2.5 py-0.5 rounded-full bg-secondary text-footer">Gratuit</span>
          ) : (
            <span className="text-base font-extrabold text-dark">
              {formatPrice(course.price, course.currency)}
            </span>
          )}
          {/* XP-LAUNCH-FINAL-08 (D1, D3): six months for a paid course, no end for the free one. */}
          <span className="text-[11px] text-cx-gray">{course.isFree ? 'Accès sans limite de durée' : 'Accès 6 mois'}</span>
        </div>
        )}

        {/* Footer: meta + CTA */}
        <div className="border-t border-black/[0.06] pt-4 flex items-center justify-between gap-3 flex-wrap">
          <span className="flex items-center gap-3 text-xs text-cx-gray">
            {course.duration && (
              <span className="flex items-center gap-1.5">
                <Clock className="w-3.5 h-3.5" aria-hidden /> {course.duration}
              </span>
            )}
            <span className="font-medium">{course.level}</span>
          </span>

          {course.available && course.slug ? (
            <Link
              href={`/courses/${course.slug}`}
              className="inline-flex items-center gap-1.5 px-4 py-2 bg-secondary text-footer text-[13px] font-bold rounded-cx hover:bg-secondary-dark transition-all"
            >
              Voir la formation <ArrowRight className="w-3.5 h-3.5" aria-hidden />
            </Link>
          ) : (
            // ACC-06: a course to come is announced, never sold: no link, no button.
            <span className="inline-flex items-center px-3 py-1.5 bg-light border border-black/[0.08] text-cx-gray text-[12px] font-semibold rounded-full">
              &Agrave; venir
            </span>
          )}
        </div>
      </div>

    </div>
  )
}
