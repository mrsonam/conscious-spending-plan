/**
 * Regression tests for calculation bugs found in the Nov 2026 review.
 * Run with TZ=Australia/Sydney to exercise the daylight-saving cases
 * (the npm test script sets it).
 */
import assert from "node:assert/strict"
import type { FundAllocation } from "@prisma/client"

import { dollarsToMinor, minorToDollars } from "../lib/money"
import { calculateMonthClosing, calculateCategoryTracking } from "../lib/category-tracking-calculation"
import { computeIncomeAllocationsMinor } from "../lib/income-allocation"
import { computeMonthIncomeReallocations } from "../lib/reallocate-month-income"
import { computeHoldingAmountMinor } from "../lib/investment-money"
import { computePurchaseTotalInput, purchasePriceForEdit, tryParseUnitPriceInput } from "../lib/money-input"
import { getDueDatesBetween, isDueOnDay, nextChargeDate } from "../lib/recurring-expense-schedule"
import { computeOptimisticBreakdown } from "../lib/income-optimistic"

const AUD = "AUD"
const m = (d: number | string) => dollarsToMinor(d, AUD)

// ── 1. Float noise must never turn into dollars ──────────────────────────
{
  assert.equal(dollarsToMinor(0.1 + 0.2 - 0.3, AUD), 0n) // was 555n ($5.55)
  assert.equal(dollarsToMinor(0.3 - 0.1 - 0.2, AUD), 0n) // was -278n
  assert.equal(dollarsToMinor(1e-7, AUD), 0n) // used to throw
  assert.equal(dollarsToMinor(0.1 + 0.2, AUD), 30n)
  assert.equal(dollarsToMinor(1.005, AUD), 101n)
  assert.equal(dollarsToMinor(-1.005, AUD), -101n)
  assert.equal(dollarsToMinor(1234.56, AUD), 123456n)
  assert.equal(dollarsToMinor("12.345", AUD), 1235n)
  assert.equal(dollarsToMinor("+5", AUD), 500n)
  assert.equal(dollarsToMinor(".5", AUD), 50n)
  assert.equal(dollarsToMinor(1500, "JPY"), 1500n)
  assert.throws(() => dollarsToMinor("1e5", AUD))
  assert.throws(() => dollarsToMinor("12abc", AUD))
  assert.throws(() => dollarsToMinor("1.2.3", AUD))
  assert.equal(Object.is(minorToDollars(dollarsToMinor(-0.001, AUD), AUD), -0), false)
  for (const cents of [1n, 7n, 99n, 123456n, 100000001n, -4599n]) {
    assert.equal(dollarsToMinor(minorToDollars(cents, AUD), AUD), cents)
  }
  assert.equal(minorToDollars(123456n, AUD), 1234.56)
  assert.equal(minorToDollars(5n, AUD), 0.05)
}

// Spending exactly the budget closes the month at zero
{
  const r = calculateMonthClosing({
    categoryBalances: [{ category: "guiltFreeSpending", balance: 0.3 }],
    expenses: [
      { category: "guiltFreeSpending", amount: 0.1 },
      { category: "guiltFreeSpending", amount: 0.2 },
    ],
    transfers: [],
    investments: [],
    previousOverspentByCategory: {},
  })
  assert.equal(r.remaining.guiltFreeSpending, 0)
  assert.equal(r.overspent.guiltFreeSpending, 0) // was 5.55e-17 → stored $5.55
}

// ── 5. Overspending beyond the envelope carries forward ──────────────────
{
  const closing = calculateMonthClosing({
    categoryBalances: [{ category: "guiltFreeSpending", balance: 100 }],
    expenses: [],
    transfers: [],
    investments: [],
    previousOverspentByCategory: { guiltFreeSpending: 300 },
  })
  assert.equal(closing.remaining.guiltFreeSpending, 0)
  assert.equal(closing.overspent.guiltFreeSpending, 200) // was 0 (debt vanished)

  const tracking = calculateCategoryTracking({
    categoryBalances: [{ category: "guiltFreeSpending", balance: 100 }],
    expenses: [],
    transfers: [],
    investments: [],
    carryoverByCategory: {},
    overspentByCategory: { guiltFreeSpending: 300 },
  })
  // Live view and month close now agree.
  assert.equal(tracking.guiltFreeSpending.overspent, closing.overspent.guiltFreeSpending)
}

// ── 2. Allocations never exceed income; fixed pillars are monthly ────────
const basePlan = {
  id: "fa",
  userId: "u",
  fixedCostsType: "percentage",
  fixedCostsPercentBps: 5000,
  fixedCostsFixedMinor: null,
  fixedCostsCap: null,
  savingsType: "percentage",
  savingsPercentBps: 2000,
  savingsFixedMinor: null,
  savingsCap: null,
  investmentType: "percentage",
  investmentPercentBps: 1000,
  investmentFixedMinor: null,
  investmentCap: null,
  guiltFreeSpendingType: "percentage",
  guiltFreeSpendingPercentBps: 2000,
  guiltFreeSpendingFixedMinor: null,
  guiltFreeSpendingCap: null,
  createdAt: new Date(),
  updatedAt: new Date(),
} satisfies FundAllocation

const total = (a: Record<string, bigint>) => Object.values(a).reduce((x, y) => x + y, 0n)

{
  const fixedPlan: FundAllocation = {
    ...basePlan,
    fixedCostsType: "fixed",
    fixedCostsFixedMinor: m(2000),
  }
  // $500 with a $2,000 fixed pillar: was $2,250 allocated
  const small = computeIncomeAllocationsMinor(m(500), fixedPlan, AUD, () => 0n)
  assert.equal(total(small), m(500))
  assert.equal(small.fixedCosts, m(500))
  assert.equal(small.savings + small.investment + small.guiltFreeSpending, 0n)

  // Two paychecks in a month fund the fixed pillar once, not twice
  const { reallocations, incomeTotals } = computeMonthIncomeReallocations(
    [
      { id: "a", amount: m(3000) },
      { id: "b", amount: m(3000) },
    ],
    fixedPlan,
    AUD,
  )
  assert.equal(incomeTotals.fixedCosts, m(2000))
  assert.equal(reallocations[1]!.alloc.fixedCosts, 0n)
  for (const r of reallocations) assert.equal(total(r.alloc), r.amount)
  // Paycheck 1: fixed $2,000 first; 20/10/20% (=$1,500) must fit in the
  // $1,000 left, so savings gives up $500. Paycheck 2: full percentages.
  assert.equal(reallocations[0]!.alloc.guiltFreeSpending, m(600))
  assert.equal(reallocations[0]!.alloc.investment, m(300))
  assert.equal(reallocations[0]!.alloc.savings, m(100))
  assert.equal(reallocations[1]!.alloc.guiltFreeSpending, m(600))
  assert.equal(reallocations[1]!.alloc.savings, m(2100)) // 20% ($600) + unassigned $1,500

  // Partial first paycheck: second one tops up the rest of the fixed amount
  const partial = computeMonthIncomeReallocations(
    [
      { id: "a", amount: m(1200) },
      { id: "b", amount: m(3000) },
    ],
    fixedPlan,
    AUD,
  )
  assert.equal(partial.reallocations[0]!.alloc.fixedCosts, m(1200))
  assert.equal(partial.reallocations[1]!.alloc.fixedCosts, m(800))
  assert.equal(partial.incomeTotals.fixedCosts, m(2000))
}

// Percentages above 100% are scaled down to the income
{
  const over: FundAllocation = { ...basePlan, guiltFreeSpendingPercentBps: 5000 } // 130%
  const a = computeIncomeAllocationsMinor(m(1000), over, AUD, () => 0n)
  assert.equal(total(a), m(1000))
  // Savings (20%) gives way first, then the rest scale down proportionally.
  assert.equal(a.fixedCosts, m(454.54))
  assert.equal(a.guiltFreeSpending, m(454.54))
  assert.equal(a.investment, m(90.9))
  assert.equal(a.savings, m(0.02)) // only the scaling's rounding leftovers
}

// Rounding overshoot comes out of savings only, not every pillar
{
  const plan40: FundAllocation = {
    ...basePlan,
    fixedCostsPercentBps: 4000,
    investmentPercentBps: 2000,
  }
  const a = computeIncomeAllocationsMinor(m(1524.28), plan40, AUD, () => 0n)
  assert.equal(a.fixedCosts, m(609.71))
  assert.equal(a.investment, m(304.86))
  assert.equal(a.guiltFreeSpending, m(304.86))
  assert.equal(a.savings, m(304.85))
  assert.equal(total(a), m(1524.28))
}

// Plain percentage plan unchanged
{
  const a = computeIncomeAllocationsMinor(m(1000), basePlan, AUD, () => 0n)
  assert.equal(a.fixedCosts, m(500))
  assert.equal(a.savings, m(200))
  assert.equal(a.investment, m(100))
  assert.equal(a.guiltFreeSpending, m(200))
}

// Client preview uses the same rules
{
  const preview = computeOptimisticBreakdown(
    500,
    {
      id: "fa",
      fixedCostsType: "fixed",
      fixedCostsValue: 2000,
      savingsType: "percentage",
      savingsValue: 20,
      investmentType: "percentage",
      investmentValue: 10,
      guiltFreeSpendingType: "percentage",
      guiltFreeSpendingValue: 20,
    },
    { allocateToBudget: true, account: null, currencyCode: AUD },
  )
  assert.equal(preview.fixedCosts, 500)
  assert.equal(preview.fixedCosts + preview.savings + preview.investment + preview.guiltFreeSpending, 500)
}

// ── 3. Share prices keep full precision ──────────────────────────────────
{
  assert.equal(computeHoldingAmountMinor({ numberOfShares: "1000", pricePerUnit: 1.2345 }, AUD).amountMinor, 123450n)
  assert.equal(computeHoldingAmountMinor({ numberOfShares: "5000", pricePerUnit: "0.004" }, AUD).amountMinor, 2000n)
  assert.equal(computeHoldingAmountMinor({ numberOfShares: "3", pricePerUnit: 10.1, brokerageFee: 9.5 }, AUD).amountMinor, 3980n)
  assert.equal(computeHoldingAmountMinor({ numberOfShares: "0.5", pricePerUnit: "0.01" }, AUD).amountMinor, 1n) // half rounds up
  assert.throws(() => computeHoldingAmountMinor({ numberOfShares: "10", pricePerUnit: 0 }, AUD))
  assert.throws(() => computeHoldingAmountMinor({ numberOfShares: "10", pricePerUnit: "abc" }, AUD))

  assert.equal(tryParseUnitPriceInput("1.2345"), 1.2345)
  assert.equal(tryParseUnitPriceInput("0.004"), 0.004)
  assert.equal(tryParseUnitPriceInput(""), null)
  assert.equal(computePurchaseTotalInput("1.2345", "1000", "", AUD), "1234.50")
  assert.equal(computePurchaseTotalInput("0.004", "5000", "9.95", AUD), "29.95")
  assert.equal(computePurchaseTotalInput("", "5", "", AUD), "")

  // Editing a purchase prefills the exact price, not the cents-rounded one
  assert.equal(
    purchasePriceForEdit({ amount: 1234.5, numberOfShares: "1000", pricePerUnit: 1.23 }, AUD),
    "1.2345",
  )
  assert.equal(
    purchasePriceForEdit({ amount: 29.95, brokerageFee: 9.95, numberOfShares: "5000", pricePerUnit: 0 }, AUD),
    "0.004",
  )
}

// ── 4. Recurring dates are calendar-correct across DST and short months ──
{
  const day = (d: Date) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`
  const start = new Date(2026, 2, 2) // Mon 2 Mar 2026 (AEDT)
  const next = nextChargeDate(start, "weekly", new Date(2026, 3, 10)) // after DST ends 5 Apr
  assert.equal(day(next), "2026-4-13")
  assert.equal(next.getHours(), 0)
  assert.equal(day(nextChargeDate(start, "fortnightly", new Date(2026, 3, 10))), "2026-4-13")

  // Across DST start (4 Oct 2026)
  assert.ok(isDueOnDay({ frequency: "weekly", startDate: new Date(2026, 8, 28) }, new Date(2026, 9, 5)))
  assert.ok(isDueOnDay({ frequency: "weekly", startDate: start }, new Date(2026, 3, 13)))

  const weekly = getDueDatesBetween({ frequency: "weekly", startDate: start }, new Date(2026, 3, 1), new Date(2026, 3, 30))
  assert.deepEqual(weekly.map(day), ["2026-4-6", "2026-4-13", "2026-4-20", "2026-4-27"])

  // A 31st monthly charge lands on the last day of short months
  const jan31 = new Date(2026, 0, 31)
  const monthly = getDueDatesBetween({ frequency: "monthly", startDate: jan31 }, new Date(2026, 0, 31), new Date(2026, 5, 30))
  assert.deepEqual(monthly.map(day), ["2026-2-28", "2026-3-31", "2026-4-30", "2026-5-31", "2026-6-30"])
  assert.ok(isDueOnDay({ frequency: "monthly", startDate: jan31 }, new Date(2026, 1, 28)))
  assert.equal(day(nextChargeDate(jan31, "monthly", new Date(2026, 1, 1))), "2026-2-28")
  assert.equal(day(nextChargeDate(jan31, "monthly", new Date(2026, 1, 28))), "2026-3-31")

  // 29 Feb yearly → 28 Feb in non-leap years
  const leap = new Date(2028, 1, 29)
  assert.equal(day(nextChargeDate(leap, "yearly", new Date(2028, 2, 1))), "2029-2-28")
  const yearly = getDueDatesBetween({ frequency: "yearly", startDate: leap }, new Date(2028, 2, 1), new Date(2032, 2, 1))
  assert.deepEqual(yearly.map(day), ["2029-2-28", "2030-2-28", "2031-2-28", "2032-2-29"])
}

console.log("calculation-regressions.test.ts: all assertions passed")
