import Link from 'next/link'

/**
 * CX-RAPID-09 ADM-01 — find an order by reference, e-mail, name or course.
 *
 * A plain GET form to this same page: it reads, never posts, and reaches no
 * server action. The search itself runs in the database (lib/admin/search.ts).
 */
export default function PaymentSearchForm({
  defaultValue,
  reconcileOnly,
  active,
}: {
  defaultValue: string
  reconcileOnly: boolean
  active: boolean
}) {
  const base = reconcileOnly ? '/admin/payments?filter=reconcile' : '/admin/payments'
  return (
    <form action="/admin/payments" method="get" role="search" className="mt-3 flex flex-wrap items-center gap-2">
      {reconcileOnly && <input type="hidden" name="filter" value="reconcile" />}
      <label htmlFor="payment-search" className="sr-only">Rechercher une commande</label>
      <input
        id="payment-search" name="q" type="search" defaultValue={defaultValue} maxLength={100}
        placeholder="Référence, e-mail, nom ou formation…"
        className="w-72 max-w-full px-3 py-1.5 rounded-xl border border-gray-200 text-sm bg-white"
      />
      <button type="submit" className="px-3 py-1.5 rounded-xl bg-gray-800 text-white text-sm font-semibold">
        Rechercher
      </button>
      {active && <Link href={base} className="text-xs text-gray-500 underline">Effacer</Link>}
    </form>
  )
}
