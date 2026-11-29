/**
 * Snapshot the tables that scripts/reallocate-all-income.ts writes to, so the
 * rebuild can be undone with scripts/restore-allocation-tables.ts.
 *
 * Usage:
 *   npx tsx scripts/backup-allocation-tables.ts
 * Writes backups/allocation-backup-<timestamp>.json (gitignored).
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { prisma } from "../lib/prisma"

// BigInt/Date safe JSON: bigints become { $bigint: "123" }, dates ISO strings.
function replacer(_key: string, value: unknown) {
  return typeof value === "bigint" ? { $bigint: value.toString() } : value
}

async function main() {
  const [incomeEntries, categoryBalances, categoryMonthClosings] = await Promise.all([
    prisma.incomeEntry.findMany({
      select: {
        id: true,
        userId: true,
        allocationFixedCosts: true,
        allocationSavings: true,
        allocationInvestment: true,
        allocationGuiltFreeSpending: true,
      },
    }),
    prisma.categoryBalance.findMany(),
    prisma.categoryMonthClosing.findMany(),
  ])

  const backup = {
    createdAt: new Date().toISOString(),
    counts: {
      incomeEntries: incomeEntries.length,
      categoryBalances: categoryBalances.length,
      categoryMonthClosings: categoryMonthClosings.length,
    },
    incomeEntries,
    categoryBalances,
    categoryMonthClosings,
  }

  const dir = join(process.cwd(), "backups")
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `allocation-backup-${backup.createdAt.replace(/[:.]/g, "-")}.json`)
  writeFileSync(file, JSON.stringify(backup, replacer, 2))
  console.log(`Backup written: ${file}`)
  console.log(backup.counts)
}

main()
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
