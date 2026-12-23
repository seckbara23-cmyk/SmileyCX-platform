import 'server-only'

/**
 * How a Bictorys transaction is read — CX-BICTORYS-02, confirmed by CX-BICTORYS-03.
 *
 * Settlement is decided ONLY from `GET /pay/v1/transactions` with the secret key, read
 * through this contract. A webhook body or a browser redirect never settles anything.
 *
 * ── WHAT THE SANDBOX CONFIRMED (2026-12-22) ─────────────────────────────────
 *
 * The reference describes `amount` as « net of fees ». It is not, on an account where the
 * merchant pays the fees: 9 900 and 14 900 XOF charged came back as exactly 9900 and
 * 14900, with the fees beside them in `merchantFees` and `customerFees` 0. So the gross
 * price is `amount`. Were the account ever switched to customer-paid fees and `amount`
 * to include them, it would no longer equal our price: nothing would complete, and every
 * payment would reach a person. It fails closed.
 *
 * Observed: succeeded (card, Wave), failed (declined card; a payment cancelled on the
 * mobile-money page is ALSO `failed`), pending. Documented but not observed: cancelled,
 * processing. `authorized` (captured or not?) and `reversed` (refund or chargeback) are
 * deliberately NOT mapped: an unmapped word fails closed and reaches a person.
 *
 * The list also returns refunds and payouts, told apart by `type` alone, and nothing
 * documented links a refund to the payment it returns. Only a `payment` counts as money
 * received: a refund carrying our reference would otherwise read as a second payment.
 * Anything else beside our reference reaches a person, like an unmapped word.
 */
export interface BictorysSettlementContract {
  /** Where this contract was observed: the sandbox run and its fixture files. */
  readonly confirmedBy: string
  /** Dotted paths summed to obtain the gross amount the learner paid. */
  readonly grossAmountPaths: readonly string[]
  /** What kind of transaction it is, and the one kind that is money received. */
  readonly typePath: string
  readonly paymentType: string
  readonly statusPath: string
  readonly currencyPath: string
  /** Must echo our order reference. */
  readonly referencePath: string
  readonly paid: readonly string[]
  readonly failed: readonly string[]
  readonly cancelled: readonly string[]
  readonly pending: readonly string[]
}

/** The contract in force. `null` would turn automatic completion off. */
export const BICTORYS_SETTLEMENT_CONTRACT: BictorysSettlementContract | null = Object.freeze({
  confirmedBy: 'Bictorys sandbox, 2026-12-22; answers kept in __tests__/fixtures/bictorys-sandbox.json',
  grossAmountPaths: Object.freeze(['amount']),
  typePath: 'type',
  paymentType: 'payment',
  statusPath: 'status',
  currencyPath: 'currency',
  referencePath: 'merchantReference',
  paid: Object.freeze(['succeeded']),
  failed: Object.freeze(['failed']),
  cancelled: Object.freeze(['cancelled']),
  pending: Object.freeze(['pending', 'processing']),
})

const PATH_RE = /^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*){0,3}$/
const WORD_RE = /^[a-z][a-z0-9_ -]{0,39}$/

/** Why a contract is unusable. An empty list means it may be used. */
export function bictorysContractProblems(c: BictorysSettlementContract): string[] {
  const problems: string[] = []
  if (typeof c.confirmedBy !== 'string' || c.confirmedBy.trim().length < 10) {
    problems.push('confirmedBy must cite the sandbox run and its fixtures')
  }
  if (!Array.isArray(c.grossAmountPaths) || c.grossAmountPaths.length === 0 || c.grossAmountPaths.length > 3) {
    problems.push('grossAmountPaths must name one to three fields')
  } else if (c.grossAmountPaths.some(p => typeof p !== 'string' || !PATH_RE.test(p))) {
    problems.push('grossAmountPaths must be dotted paths')
  }
  for (const [name, path] of [
    ['typePath', c.typePath], ['statusPath', c.statusPath], ['currencyPath', c.currencyPath],
    ['referencePath', c.referencePath],
  ] as const) {
    if (typeof path !== 'string' || !PATH_RE.test(path)) problems.push(`${name} is not a dotted path`)
  }
  if (typeof c.paymentType !== 'string' || !WORD_RE.test(c.paymentType)) problems.push('paymentType must be one normalised word')
  if (!Array.isArray(c.paid) || c.paid.length === 0) problems.push('paid must name at least one status')
  const seen = new Map<string, string>()
  for (const [name, words] of Object.entries({ paid: c.paid, failed: c.failed, cancelled: c.cancelled, pending: c.pending })) {
    if (!Array.isArray(words)) { problems.push(`${name} must be a list`); continue }
    for (const w of words) {
      if (typeof w !== 'string' || !WORD_RE.test(w)) problems.push(`${name} contains a non-normalised word`)
      const other = seen.get(w)
      if (other && other !== name) problems.push(`"${w}" is listed as both ${other} and ${name}`)
      seen.set(w, name)
    }
  }
  for (const unsafe of ['authorized', 'reversed']) {
    if (seen.has(unsafe)) problems.push(`"${unsafe}" must not be mapped automatically`)
  }
  return problems
}
