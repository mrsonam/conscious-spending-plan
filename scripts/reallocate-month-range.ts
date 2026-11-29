/**
 * Re-split income and recompute envelopes/month closings for one account over
 * a month range, in order, leaving months outside the range untouched (their
 * stored closings are used as the starting carryover).
 *
 * Usage:
 *   npx tsx scripts/reallocate-month-range.ts <email> <from YYYY-MM> <to YYYY-MM>
 */
import { prisma } from "../lib/prisma"
import { reallocateMonthIncomeForUser } from "../lib/reallocate-month-income"
import { ensureMonthClosing } from "../lib/monthly-tracking"
import { getUserDisplayCurrency } from "../lib/user-currency"
import { serializeMoneyForApi } from "../lib/money-api"

function parseYm(s: string | undefined) {
  const m = /^(\d{4})-(\d{2})$/.exec(s ?? "")
  if (!m) throw new Error(`Expected YYYY-MM, got: ${s}`)
  return { year: Number(m[1]), month: Number(m[2]) }
}

async function main() {
  const [email, fromArg, toArg] = process.argv.slice(2)
  if (!email) throw new Error("Usage: <email> <from YYYY-MM> <to YYYY-MM>")
  const from = parseYm(fromArg)
  const to = parseYm(toArg)
  const user = await prisma.user.findFirst({
    where: { email: { equals: email, mode: "insensitive" } },
    select: { id: true },
  })
  if (!user) throw new Error("No user found for that email")
  const currency = await getUserDisplayCurrency(user.id)

  let { year, month } = from
  while (year < to.year || (year === to.year && month <= to.month)) {
    const result = await reallocateMonthIncomeForUser(user.id, currency, month, year)
    await ensureMonthClosing(user.id, month, year, currency)
    console.log(
      `${month}/${year}: ${result.entryCount} entries, envelopes`,
      Object.fromEntries(
        Object.entries(result.envelopeTotals).map(([k, v]) => [k, serializeMoneyForApi(v, currency)]),
      ),
    )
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
