import 'server-only'

/**
 * How a Bictorys transaction answer is read — CX-BICTORYS-02.
 *
 * Settlement is decided ONLY from `GET /pay/v1/transactions/{transactionId}`
 * (docs.bictorys.com/reference/gettransactiondetails), read through this
 * contract. A webhook body or a browser redirect never settles anything.
 *
 * ── WHY THE CONTRACT IS NULL ────────────────────────────────────────────────
 *
 * The reference describes `amount` as « amount received or paid by the
 * merchant, net of fees », and also returns `merchantFees` and `customerFees`.
 * Which field (or sum) equals the GROSS price the learner was charged is not
 * established. Completing on the wrong one would either refuse every real
 * payment or accept a short one. Until a sandbox payment has been read and its
 * sanitised answer recorded as a fixture, the contract stays `null`: every
 * status check answers `unknown('contract_unconfirmed')`, nothing completes and
 * nothing is closed automatically. The PayTech integration used the same rule.
 *
 * Statuses documented for a transaction: succeeded, failed, cancelled, pending,
 * processing, reversed, authorized. `authorized` (captured or not?) and
 * `reversed` (refund or chargeback) are deliberately NOT mapped: an unmapped
 * word fails closed and reaches a person through the exception queue.
 */
export interface BictorysSettlementContract {
  /** Where this contract was observed: the sandbox run and its fixture files. */
  readonly confirmedBy: string
  /** Dotted paths summed to obtain the gross amount the learner paid. */
  readonly grossAmountPaths: readonly string[]
  readonly statusPath: string
  readonly currencyPath: string
  /** Must echo our order reference. */
  readonly referencePath: string
  readonly paid: readonly string[]
  readonly failed: readonly string[]
  readonly cancelled: readonly string[]
  readonly pending: readonly string[]
}

/** The contract in force. `null` until the sandbox confirms the gross-amount field. */
export const BICTORYS_SETTLEMENT_CONTRACT: BictorysSettlementContract | null = null

/**
 * The documented candidate, used by the test suite to exercise every path with
 * simulated answers. It is NOT in force: `grossAmountPaths` is the open question.
 */
export const BICTORYS_CANDIDATE_CONTRACT: BictorysSettlementContract = Object.freeze({
  confirmedBy: 'SIMULATION ONLY — documented field names (gettransactiondetails); gross amount unconfirmed',
  grossAmountPaths: Object.freeze(['amount']),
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
    ['statusPath', c.statusPath], ['currencyPath', c.currencyPath], ['referencePath', c.referencePath],
  ] as const) {
    if (typeof path !== 'string' || !PATH_RE.test(path)) problems.push(`${name} is not a dotted path`)
  }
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
