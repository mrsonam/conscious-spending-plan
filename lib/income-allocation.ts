import {
  addMinor,
  coerceMinor,
  percentOfMinor,
  subtractMinor,
  type MinorAmount,
} from "@/lib/money"
import { serializeMoneyForApi } from "@/lib/money-api"
import {
  FUND_CATEGORIES,
  fundCategoryFixedMinor,
  fundCategoryPercentBps,
  type FundCategory,
} from "@/lib/fund-allocation-fields"
import type { FundAllocation } from "@prisma/client"

export type CategoryKey = FundCategory

export type IncomeAllocationMinor = Record<CategoryKey, MinorAmount>

function isFixedCategory(
  fundAllocation: FundAllocation,
  category: CategoryKey
): boolean {
  const typeKey = `${category}Type` as keyof FundAllocation
  return (fundAllocation[typeKey] as string) === "fixed"
}

/**
 * What this entry would give the pillar before caps and the income limit.
 * Fixed pillars are a monthly target: each entry only tops up what earlier
 * entries this month have not already covered.
 */
function desiredCategoryAmount(
  fundAllocation: FundAllocation,
  category: CategoryKey,
  incomeMinor: MinorAmount,
  allocatedSoFar: MinorAmount
): MinorAmount {
  if (isFixedCategory(fundAllocation, category)) {
    const monthlyTarget = fundCategoryFixedMinor(fundAllocation, category) ?? 0n
    const outstanding = subtractMinor(monthlyTarget, allocatedSoFar)
    return outstanding > 0n ? outstanding : 0n
  }
  const bps = fundCategoryPercentBps(fundAllocation, category)
  const amount = percentOfMinor(incomeMinor, bps / 100)
  return amount > 0n ? amount : 0n
}

function categoryCap(
  fundAllocation: FundAllocation,
  category: CategoryKey
): bigint | null | undefined {
  return fundAllocation[`${category}Cap` as keyof FundAllocation] as
    | bigint
    | null
    | undefined
}

function applyCap(
  amount: MinorAmount,
  cap: bigint | null | undefined,
  alreadyAllocated: MinorAmount
): { amount: MinorAmount; excess: MinorAmount } {
  if (cap == null) return { amount, excess: 0n }
  const room = cap > alreadyAllocated ? cap - alreadyAllocated : 0n
  if (amount <= room) return { amount, excess: 0n }
  return { amount: room, excess: amount - room }
}

function assignmentTotal(amounts: IncomeAllocationMinor): MinorAmount {
  return addMinor(
    amounts.fixedCosts,
    amounts.savings,
    amounts.investment,
    amounts.guiltFreeSpending
  )
}

export type IncomeEntryAllocationSource = {
  excludeFromAllocation?: boolean | null
  amount: bigint
  allocationFixedCosts?: bigint | null
  allocationSavings?: bigint | null
  allocationInvestment?: bigint | null
  allocationGuiltFreeSpending?: bigint | null
}

/** Income excluded from the fund plan still lands in the savings bucket. */
export function excludedIncomeSavingsAllocationMinor(
  incomeMinor: MinorAmount
): IncomeAllocationMinor {
  return {
    fixedCosts: 0n,
    savings: incomeMinor,
    investment: 0n,
    guiltFreeSpending: 0n,
  }
}

function savingsFromExcludedEntry(entry: IncomeEntryAllocationSource): MinorAmount {
  if (entry.allocationSavings != null) {
    return coerceMinor(entry.allocationSavings)
  }
  return coerceMinor(entry.amount)
}

/** Sum prior income-entry allocations for cap checks on the next entry. */
export function buildAllocatedSoFarFromEntries(
  entries: IncomeEntryAllocationSource[],
  fundAllocation: FundAllocation,
  currencyCode: string
): Record<CategoryKey, MinorAmount> {
  const allocatedSoFar: Record<CategoryKey, MinorAmount> = {
    fixedCosts: 0n,
    savings: 0n,
    investment: 0n,
    guiltFreeSpending: 0n,
  }

  for (const entry of entries) {
    if (entry.excludeFromAllocation) {
      allocatedSoFar.savings = addMinor(
        allocatedSoFar.savings,
        savingsFromExcludedEntry(entry)
      )
      continue
    }

    const hasStored =
      entry.allocationFixedCosts != null ||
      entry.allocationSavings != null ||
      entry.allocationInvestment != null ||
      entry.allocationGuiltFreeSpending != null

    if (hasStored) {
      allocatedSoFar.fixedCosts = addMinor(
        allocatedSoFar.fixedCosts,
        coerceMinor(entry.allocationFixedCosts ?? 0n)
      )
      allocatedSoFar.savings = addMinor(
        allocatedSoFar.savings,
        coerceMinor(entry.allocationSavings ?? 0n)
      )
      allocatedSoFar.investment = addMinor(
        allocatedSoFar.investment,
        coerceMinor(entry.allocationInvestment ?? 0n)
      )
      allocatedSoFar.guiltFreeSpending = addMinor(
        allocatedSoFar.guiltFreeSpending,
        coerceMinor(entry.allocationGuiltFreeSpending ?? 0n)
      )
      continue
    }

    const incomeMinor = coerceMinor(entry.amount)
    const alloc = computeIncomeAllocationsMinor(
      incomeMinor,
      fundAllocation,
      currencyCode,
      (cat) => allocatedSoFar[cat]
    )
    allocatedSoFar.fixedCosts = addMinor(
      allocatedSoFar.fixedCosts,
      alloc.fixedCosts
    )
    allocatedSoFar.savings = addMinor(allocatedSoFar.savings, alloc.savings)
    allocatedSoFar.investment = addMinor(
      allocatedSoFar.investment,
      alloc.investment
    )
    allocatedSoFar.guiltFreeSpending = addMinor(
      allocatedSoFar.guiltFreeSpending,
      alloc.guiltFreeSpending
    )
  }

  return allocatedSoFar
}

export function computeIncomeAllocationsMinor(
  incomeMinor: MinorAmount,
  fundAllocation: FundAllocation,
  currencyCode: string,
  getAllocatedFromIncomeSoFar: (cat: CategoryKey) => MinorAmount
): IncomeAllocationMinor {
  const amounts: IncomeAllocationMinor = {
    fixedCosts: 0n,
    savings: 0n,
    investment: 0n,
    guiltFreeSpending: 0n,
  }

  // Zero or negative income has nothing to split; keep the books balanced.
  if (incomeMinor <= 0n) {
    amounts.savings = incomeMinor
    return amounts
  }

  // 1. Desired amount per pillar, limited by its cap. Cap excess is simply
  //    left unassigned and falls through to savings in step 4.
  const desired = {} as IncomeAllocationMinor
  for (const cat of FUND_CATEGORIES) {
    const soFar = getAllocatedFromIncomeSoFar(cat)
    desired[cat] = applyCap(
      desiredCategoryAmount(fundAllocation, cat, incomeMinor, soFar),
      categoryCap(fundAllocation, cat),
      soFar
    ).amount
  }

  // 2. Fixed pillars are commitments: fund them first, in pillar order,
  //    never more than the income on hand.
  let available = incomeMinor
  for (const cat of FUND_CATEGORIES) {
    if (!isFixedCategory(fundAllocation, cat)) continue
    const take = desired[cat] < available ? desired[cat] : available
    amounts[cat] = take
    available = subtractMinor(available, take)
  }

  // 3. Percentage pillars share what is left. If they ask for more than that
  //    (e.g. percentages over 100%, or fixed pillars ate into the income),
  //    scale them down proportionally so the split never exceeds the income.
  const percentCats = FUND_CATEGORIES.filter(
    (cat) => !isFixedCategory(fundAllocation, cat)
  )
  for (const cat of percentCats) amounts[cat] = desired[cat]
  let shortfall = subtractMinor(
    addMinor(...percentCats.map((cat) => desired[cat])),
    available
  )
  // Savings is the overflow bucket, so it gives way first. This also absorbs
  // per-pillar rounding (e.g. 40/20/20/20 of $1,524.28 rounds to 1¢ over).
  if (shortfall > 0n && percentCats.includes("savings")) {
    const fromSavings = shortfall < amounts.savings ? shortfall : amounts.savings
    amounts.savings = subtractMinor(amounts.savings, fromSavings)
    shortfall = subtractMinor(shortfall, fromSavings)
  }
  // Still over: scale the remaining percentage pillars down proportionally.
  if (shortfall > 0n) {
    const others = percentCats.filter((cat) => cat !== "savings")
    const wanted = addMinor(...others.map((cat) => amounts[cat]))
    const room = subtractMinor(wanted, shortfall)
    for (const cat of others) {
      amounts[cat] = wanted > 0n ? (amounts[cat] * room) / wanted : 0n
    }
  }

  // 4. Whatever is left (rounding, caps, unassigned %) lands in savings, so
  //    the four pillars always add up to exactly the income.
  const unallocated = subtractMinor(incomeMinor, assignmentTotal(amounts))
  if (unallocated > 0n) {
    amounts.savings = addMinor(amounts.savings, unallocated)
  }

  return amounts
}

export function incomeAllocationToApi(
  incomeMinor: MinorAmount,
  alloc: IncomeAllocationMinor,
  currencyCode: string
) {
  const toD = (m: MinorAmount) => serializeMoneyForApi(m, currencyCode)
  const income = toD(incomeMinor)
  return {
    income,
    fixedCosts: toD(alloc.fixedCosts),
    savings: toD(alloc.savings),
    investment: toD(alloc.investment),
    guiltFreeSpending: toD(alloc.guiltFreeSpending),
    total: income,
  }
}
