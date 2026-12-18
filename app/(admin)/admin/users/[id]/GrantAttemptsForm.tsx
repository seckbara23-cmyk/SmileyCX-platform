'use client'
import { useState, useTransition } from 'react'
import { RotateCcw } from 'lucide-react'
import { grantFinalExamAttempts } from '@/app/actions/admin-support'

/**
 * QUI-14 — allow a learner more attempts at one final exam.
 *
 * The reason is mandatory and journaled. The confirmation says plainly what the
 * action does NOT do: no attempt and no score is deleted.
 */
export default function GrantAttemptsForm({
  userId,
  quizId,
  examTitle,
}: {
  userId: string
  quizId: string
  examTitle: string
}) {
  const [pending, startTransition] = useTransition()
  const [extra, setExtra] = useState('1')
  const [reason, setReason] = useState('')
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null)

  function submit(e: React.FormEvent) {
    e.preventDefault()
    setResult(null)
    const n = Number(extra)
    const ok = window.confirm(
      `Accorder ${n} tentative${n > 1 ? 's' : ''} supplémentaire${n > 1 ? 's' : ''} pour « ${examTitle} » ?\n\n` +
      'Les tentatives et les scores déjà enregistrés sont conservés. Cette décision est journalisée.',
    )
    if (!ok) return
    startTransition(async () => {
      const r = await grantFinalExamAttempts({ userId, quizId, extraAttempts: n, reason })
      setResult(r)
      if (r.ok) setReason('')
    })
  }

  return (
    <form onSubmit={submit} className="mt-3 flex flex-col gap-2 rounded-xl border border-gray-100 bg-gray-50/60 p-3">
      <p className="text-xs font-semibold text-gray-700 flex items-center gap-1.5">
        <RotateCcw className="w-3.5 h-3.5" /> Accorder des tentatives supplémentaires
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-[11px] font-semibold text-gray-600">
          Nombre
          <select
            value={extra}
            onChange={e => setExtra(e.target.value)}
            className="px-2 py-1.5 rounded-lg border border-gray-200 text-xs bg-white"
          >
            <option value="1">1</option>
            <option value="2">2</option>
            <option value="3">3</option>
          </select>
        </label>
        <label className="flex flex-1 min-w-[200px] flex-col gap-1 text-[11px] font-semibold text-gray-600">
          Motif (journalisé)
          <input
            type="text"
            required
            minLength={5}
            maxLength={500}
            value={reason}
            onChange={e => setReason(e.target.value)}
            placeholder="ex. demande de l’apprenant par e-mail du 26/11"
            className="px-2 py-1.5 rounded-lg border border-gray-200 text-xs bg-white"
          />
        </label>
        <button
          type="submit"
          disabled={pending}
          className="px-3 py-1.5 rounded-lg bg-primary text-white text-xs font-semibold hover:bg-primary/90 disabled:opacity-50"
        >
          {pending ? 'Enregistrement…' : 'Accorder'}
        </button>
      </div>
      {result && (
        <p role="status" className={`text-[11px] ${result.ok ? 'text-green-700' : 'text-red-600'}`}>
          {result.message}
        </p>
      )}
    </form>
  )
}
