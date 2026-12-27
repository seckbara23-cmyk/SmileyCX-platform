'use client'
import Link from 'next/link'
import { ClipboardList, ChevronRight } from 'lucide-react'

/**
 * CX-RAPID-09 LIV-01 — the lesson's formative warm-up, shown in the lesson.
 *
 * C1-F1's « Échauffement — Repérez le niveau » existed in the database and in
 * the admin, but the learner could reach it only through the end-of-video
 * countdown, and that link opened the module quiz instead. It is now named in
 * the lesson it belongs to, with its own link, and says plainly that it is
 * practice: no minimum score, nothing blocked.
 */
export default function LessonQuizCard({
  title, href, attempted,
}: { title: string; href: string; attempted: boolean }) {
  return (
    <div className="mt-8 rounded-xl border border-white/10 bg-white/5 p-4">
      <p className="mb-1 flex items-center gap-2 text-sm font-semibold text-white">
        <ClipboardList className="h-4 w-4 shrink-0" aria-hidden /> Exercice d’entraînement
      </p>
      <p className="mb-3 text-sm text-white/75">
        {title} · sans note minimale, il ne bloque pas la suite du cours.
        {attempted && ' Vous l’avez déjà fait : vous pouvez le refaire.'}
      </p>
      <Link
        href={href}
        className="inline-flex items-center gap-2 rounded-lg bg-primary px-4 py-2.5 text-sm font-bold text-white transition-opacity hover:opacity-90"
      >
        {attempted ? 'Refaire l’exercice' : 'Faire l’exercice'} <ChevronRight className="h-4 w-4" aria-hidden />
      </Link>
    </div>
  )
}
