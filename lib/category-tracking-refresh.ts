import { prisma } from "@/lib/prisma"
import { ensureMonthClosing, getCurrentMonthYear } from "@/lib/monthly-tracking"
import { upsertEnvelopeBalancesForMonth } from "@/lib/envelope-balance-recompute"
import { reallocateMonthIncomeForUser } from "@/lib/reallocate-month-income"
import {
  ensurePreTrackingSavingsBalances,
  invalidatePreTrackingEnsureCache,
} from "@/lib/pre-tracking-savings"

export type CalendarMonth = { month: number; year: number }

function monthKey({ month, year }: CalendarMonth) {
  return `${year}-${String(month).padStart(2, "0")}`
}

function parseMonthKey(key: string): CalendarMonth {
  const [yearStr, monthStr] = key.split("-")
  return { year: Number(yearStr), month: Number(monthStr) }
}

function nextMonth({ month, year }: CalendarMonth): CalendarMonth {
  return month === 12 ? { month: 1, year: year + 1 } : { month: month + 1, year }
}

/** Collect months that have income, expenses, transfers, or category balances. */
export async function listActiveTrackingMonths(userId: string): Promise<CalendarMonth[]> {
  const keys = new Set<string>()

  const [incomeDates, expenseDates, transferDates, balanceRows] = await Promise.all([
    prisma.incomeEntry.findMany({
      where: { userId },
      select: { date: true },
      distinct: ["date"],
    }),
    prisma.expense.findMany({
      where: { userId },
      select: { date: true },
      distinct: ["date"],
    }),
    prisma.transfer.findMany({
      where: { userId },
      select: { date: true },
      distinct: ["date"],
    }),
    prisma.categoryBalance.findMany({
      where: { userId },
      select: { month: true, year: true },
    }),
  ])

  for (const row of incomeDates) {
    const d = new Date(row.date)
    keys.add(monthKey({ month: d.getMonth() + 1, year: d.getFullYear() }))
  }
  for (const row of expenseDates) {
    const d = new Date(row.date)
    keys.add(monthKey({ month: d.getMonth() + 1, year: d.getFullYear() }))
  }
  for (const row of transferDates) {
    const d = new Date(row.date)
    keys.add(monthKey({ month: d.getMonth() + 1, year: d.getFullYear() }))
  }
  for (const row of balanceRows) {
    keys.add(monthKey({ month: row.month, year: row.year }))
  }

  return [...keys].sort().map(parseMonthKey)
}

/**
 * Rebuild envelopes and month closings from `start` through `end` (inclusive).
 * Must run in chronological order so carry reflects transfers/expenses.
 */
export async function refreshTrackingChain(
  userId: string,
  currency: string,
  start: CalendarMonth,
  end: CalendarMonth,
) {
  invalidatePreTrackingEnsureCache(userId)
  await ensurePreTrackingSavingsBalances(userId, { force: true })

  let cursor = start
  while (true) {
    await reallocateMonthIncomeForUser(userId, currency, cursor.month, cursor.year)
    await ensureMonthClosing(userId, cursor.month, cursor.year, currency)

    if (cursor.month === end.month && cursor.year === end.year) break
    cursor = nextMonth(cursor)
  }
}

function toCalendarMonth(value: Date | string | null | undefined): CalendarMonth | null {
  if (value == null || value === "") return null
  const d =
    typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)
      ? new Date(value + "T12:00:00")
      : new Date(value)
  if (Number.isNaN(d.getTime())) return null
  return { month: d.getMonth() + 1, year: d.getFullYear() }
}

/**
 * After an expense or income write dated in an earlier month, re-carry every
 * closed month from there up to now: that month's closing, then the next
 * month's envelope (which starts from that closing), and so on. Without this
 * a back-dated receipt leaves stored closings stale and later months carry
 * the wrong amount. Income splits are not touched.
 */
export async function refreshClosingsAfterBackdatedWrite(
  userId: string,
  currency: string,
  dates: Array<Date | string | null | undefined>,
) {
  const current = getCurrentMonthYear()
  const currentKey = monthKey(current)
  const past = dates
    .map(toCalendarMonth)
    .filter((m): m is CalendarMonth => m != null && monthKey(m) < currentKey)
    .sort((a, b) => monthKey(a).localeCompare(monthKey(b)))
  if (past.length === 0) return

  let cursor = past[0]
  while (monthKey(cursor) < currentKey) {
    await ensureMonthClosing(userId, cursor.month, cursor.year, currency)
    cursor = nextMonth(cursor)
    await upsertEnvelopeBalancesForMonth(userId, cursor.month, cursor.year, currency)
  }
}

/** Same as above, but never fails the request that triggered it. */
export async function safeRefreshClosingsAfterBackdatedWrite(
  userId: string,
  currency: string,
  dates: Array<Date | string | null | undefined>,
) {
  try {
    await refreshClosingsAfterBackdatedWrite(userId, currency, dates)
  } catch (error) {
    console.error("Failed to refresh month closings after back-dated write:", error)
  }
}

/** Refresh from the transfer/expense month through the latest active month. */
export async function refreshTrackingChainFromMonth(
  userId: string,
  currency: string,
  month: number,
  year: number,
) {
  const active = await listActiveTrackingMonths(userId)
  if (active.length === 0) return

  const startKey = monthKey({ month, year })
  const sorted = active.filter((m) => monthKey(m) >= startKey)
  if (sorted.length === 0) return

  const start = sorted[0]
  const end = active[active.length - 1]
  await refreshTrackingChain(userId, currency, start, end)
}
