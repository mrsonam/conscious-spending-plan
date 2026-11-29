/**
 * For one account, fix income entries whose stored split adds up to more than
 * the income (old per-pillar rounding overshoot) by taking the excess out of
 * savings only. Other pillars and the split logic for those months are left
 * as stored. Then envelopes and month closings are recomputed from the first
 * affected month to the current month WITHOUT re-splitting any income.
 *
 * Usage:
 *   npx tsx scripts/fix-allocation-overshoot.ts <email>          # dry run
 *   npx tsx scripts/fix-allocation-overshoot.ts <email> --apply  # write
 */
import { prisma } from "../lib/prisma"
import { upsertEnvelopeBalancesForMonth } from "../lib/envelope-balance-recompute"
import { ensureMonthClosing, getCurrentMonthYear } from "../lib/monthly-tracking"
import { getUserDisplayCurrency } from "../lib/user-currency"
import { coerceMinor } from "../lib/money"
import { serializeMoneyForApi } from "../lib/money-api"

async function main() {
  const email = process.argv[2]
  const apply = process.argv.includes("--apply")
  if (!email) throw new Error("Usage: <email> [--apply]")
  const user = await prisma.user.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true },
  })
  if (!user) throw new Error("No user found for that email")
  const currency = await getUserDisplayCurrency(user.id)
  const d = (m: bigint) => serializeMoneyForApi(m, currency).toFixed(2)

  const entries = await prisma.incomeEntry.findMany({
    where: { userId: user.id, excludeFromAllocation: false },
    orderBy: { date: "asc" },
  })
  const fixes = entries.flatMap((e) => {
    const sum =
      coerceMinor(e.allocationFixedCosts) +
      coerceMinor(e.allocationSavings) +
      coerceMinor(e.allocationInvestment) +
      coerceMinor(e.allocationGuiltFreeSpending)
    const over = sum - coerceMinor(e.amount)
    if (over <= 0n) return []
    if (coerceMinor(e.allocationSavings) < over) {
      console.log(`${e.date.toISOString().slice(0, 10)}: over by ${d(over)} but savings too small, skipped`)
      return []
    }
    return [{ e, over, newSavings: coerceMinor(e.allocationSavings) - over }]
  })

  for (const { e, over, newSavings } of fixes) {
    console.log(
      `${e.date.toISOString().slice(0, 10)} income ${d(coerceMinor(e.amount))}: over by ${d(over)}, savings ${d(coerceMinor(e.allocationSavings))} → ${d(newSavings)}`,
    )
  }
  if (fixes.length === 0) {
    console.log("Nothing to fix.")
    return
  }
  if (!apply) {
    console.log("Dry run only. Re-run with --apply to write.")
    return
  }

  await prisma.$transaction(
    fixes.map(({ e, newSavings }) =>
      prisma.incomeEntry.update({ where: { id: e.id }, data: { allocationSavings: newSavings } }),
    ),
  )

  const first = fixes[0]!.e.date
  let year = first.getFullYear()
  let month = first.getMonth() + 1
  const now = getCurrentMonthYear()
  while (year < now.year || (year === now.year && month <= now.month)) {
    await upsertEnvelopeBalancesForMonth(user.id, month, year, currency)
    await ensureMonthClosing(user.id, month, year, currency)
    console.log(`Recomputed ${month}/${year}`)
    month++
    if (month > 12) {
      month = 1
      year++
    }
  }
}

main()
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
