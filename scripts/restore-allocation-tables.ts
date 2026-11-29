/**
 * Undo scripts/reallocate-all-income.ts by restoring a backup made with
 * scripts/backup-allocation-tables.ts.
 *
 * Restores, for every user:
 *   - IncomeEntry allocation* columns (by id; amounts/dates are untouched)
 *   - CategoryBalance and CategoryMonthClosing (tables replaced wholesale)
 *
 * Usage:
 *   npx tsx scripts/restore-allocation-tables.ts <backup.json> [--user <email>]          # dry run
 *   npx tsx scripts/restore-allocation-tables.ts <backup.json> [--user <email>] --apply  # write
 *
 * Without --user every account is restored (rows other users created since
 * the backup would be lost). Prefer --user for a single account.
 */
import { readFileSync } from "node:fs"
import { prisma } from "../lib/prisma"

function reviver(_key: string, value: unknown) {
  if (value && typeof value === "object" && "$bigint" in value) {
    return BigInt((value as { $bigint: string }).$bigint)
  }
  return value
}

type Backup = {
  createdAt: string
  incomeEntries: Array<{
    id: string
    userId: string
    allocationFixedCosts: bigint | null
    allocationSavings: bigint | null
    allocationInvestment: bigint | null
    allocationGuiltFreeSpending: bigint | null
  }>
  categoryBalances: Array<{
    id: string
    userId: string
    category: string
    balance: bigint
    month: number
    year: number
    updatedAt: string
  }>
  categoryMonthClosings: Array<{
    id: string
    userId: string
    category: string
    month: number
    year: number
    remaining: bigint
    overspent: bigint
    updatedAt: string
  }>
}

const ALLOC_FIELDS = [
  "allocationFixedCosts",
  "allocationSavings",
  "allocationInvestment",
  "allocationGuiltFreeSpending",
] as const

async function main() {
  const file = process.argv[2]
  const apply = process.argv.includes("--apply")
  if (!file) {
    console.error("Usage: npx tsx scripts/restore-allocation-tables.ts <backup.json> [--apply]")
    process.exit(1)
  }
  const raw = JSON.parse(readFileSync(file, "utf8"), reviver) as Backup
  console.log(`Backup from ${raw.createdAt}`)

  const userFlag = process.argv.indexOf("--user")
  const email = userFlag > -1 ? process.argv[userFlag + 1]?.trim() : undefined
  let userId: string | undefined
  if (userFlag > -1) {
    if (!email) throw new Error("--user needs an email")
    const user = await prisma.user.findFirst({
      where: { email: { equals: email, mode: "insensitive" } },
      select: { id: true },
    })
    if (!user) throw new Error(`No user found for email: ${email}`)
    userId = user.id
    console.log("Scope: one account")
  } else {
    console.log("Scope: ALL accounts")
  }
  const mine = <T extends { userId: string }>(rows: T[]) =>
    userId ? rows.filter((r) => r.userId === userId) : rows
  const backup: Backup = {
    ...raw,
    incomeEntries: mine(raw.incomeEntries),
    categoryBalances: mine(raw.categoryBalances),
    categoryMonthClosings: mine(raw.categoryMonthClosings),
  }
  const where = userId ? { userId } : {}

  // ── Diff against the database ──
  const current = await prisma.incomeEntry.findMany({
    where,
    select: { id: true, ...Object.fromEntries(ALLOC_FIELDS.map((f) => [f, true])) },
  })
  const currentById = new Map(current.map((e) => [e.id, e as Record<string, unknown>]))
  const toUpdate = backup.incomeEntries.filter((b) => {
    const c = currentById.get(b.id)
    return c && ALLOC_FIELDS.some((f) => c[f] !== b[f])
  })
  const missing = backup.incomeEntries.filter((b) => !currentById.has(b.id)).length
  const backupIds = new Set(backup.incomeEntries.map((b) => b.id))
  const newSinceBackup = current.filter((e) => !backupIds.has(e.id)).length

  const [balanceCount, closingCount] = await Promise.all([
    prisma.categoryBalance.count({ where }),
    prisma.categoryMonthClosing.count({ where }),
  ])

  console.log(`IncomeEntry: ${toUpdate.length} to restore, ${missing} deleted since backup (skipped), ${newSinceBackup} added since backup (left as is)`)
  console.log(`CategoryBalance: replace ${balanceCount} rows with ${backup.categoryBalances.length}`)
  console.log(`CategoryMonthClosing: replace ${closingCount} rows with ${backup.categoryMonthClosings.length}`)

  if (!apply) {
    console.log("Dry run only. Re-run with --apply to write.")
    return
  }

  // One atomic batch: either everything is restored or nothing changes.
  await prisma.$transaction([
    ...toUpdate.map((b) =>
      prisma.incomeEntry.update({
        where: { id: b.id },
        data: Object.fromEntries(ALLOC_FIELDS.map((f) => [f, b[f]])),
      }),
    ),
    prisma.categoryBalance.deleteMany({ where }),
    prisma.categoryBalance.createMany({
      data: backup.categoryBalances.map((r) => ({ ...r, updatedAt: new Date(r.updatedAt) })),
    }),
    prisma.categoryMonthClosing.deleteMany({ where }),
    prisma.categoryMonthClosing.createMany({
      data: backup.categoryMonthClosings.map((r) => ({ ...r, updatedAt: new Date(r.updatedAt) })),
    }),
  ])
  console.log("Restore complete.")
}

main()
  .catch((error) => {
    console.error(error)
    process.exit(1)
  })
  .finally(async () => {
    await prisma.$disconnect()
  })
