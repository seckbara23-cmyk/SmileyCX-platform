import Link from 'next/link'
import { PAYMENT_STATUS_LABEL } from '@/lib/admin/payments-report'

/**
 * Find an order by reference, e-mail, name or course, and keep one status.
 *
 * A plain GET form to this same page: it reads, never posts, and reaches no
 * server action. The search itself runs in the database (lib/admin/search.ts).
 */
export default function PaymentSearchForm({ q, status, active }: { q: string; status: string; active: boolean }) {
  return (
    <form action="/admin/payments" method="get" role="search" className="mt-3 flex flex-wrap items-center gap-2">
      <label htmlFor="payment-search" className="sr-only">Rechercher une commande</label>
      <input
        id="payment-search" name="q" type="search" defaultValue={q} maxLength={100}
        placeholder="Référence, e-mail, nom ou formation…"
        className="w-72 max-w-full px-3 py-1.5 rounded-xl border border-gray-200 text-sm bg-white"
      />
      <label htmlFor="payment-status" className="sr-only">Statut</label>
      <select id="payment-status" name="statut" defaultValue={status} className="px-3 py-1.5 rounded-xl border border-gray-200 text-sm bg-white">
        <option value="">Tous les statuts</option>
        {Object.entries(PAYMENT_STATUS_LABEL).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
      </select>
      <button type="submit" className="px-3 py-1.5 rounded-xl bg-gray-800 text-white text-sm font-semibold">Rechercher</button>
      {active && <Link href="/admin/payments" className="text-xs text-gray-500 underline">Effacer</Link>}
      <a href="/admin/payments/export" className="text-xs text-gray-500 underline">Exporter tout (CSV)</a>
    </form>
  )
}
