
export type PresetRecurringFrequency =
  | "weekly"
  | "fortnightly"
  | "monthly"
  | "yearly"

export type RecurringFrequency = PresetRecurringFrequency | "custom"

export const PRESET_RECURRING_FREQUENCIES = [
  "weekly",
  "fortnightly",
  "monthly",
  "yearly",
] as const satisfies readonly PresetRecurringFrequency[]

export const ALL_RECURRING_FREQUENCIES = [
  ...PRESET_RECURRING_FREQUENCIES,
  "custom",
] as const satisfies readonly RecurringFrequency[]

const MS_DAY = 86_400_000
const DAYS_PER_YEAR = 365.25
const MAX_INTERVAL_DAYS = 366

export function startOfDay(d: Date): Date {
  const x = new Date(d)
  x.setHours(0, 0, 0, 0)
  return x
}

/**
 * Calendar-day arithmetic. Adding `days * 24h` breaks across daylight-saving
 * changes (local midnight + 24h can land at 23:00 the previous day), so step
 * the day-of-month instead and let `Date` normalise.
 */
export function addDays(date: Date, days: number): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate() + days)
}

/** Whole calendar days from `b` to `a` (DST-safe). */
function calendarDaysBetween(a: Date, b: Date): number {
  const ua = Date.UTC(a.getFullYear(), a.getMonth(), a.getDate())
  const ub = Date.UTC(b.getFullYear(), b.getMonth(), b.getDate())
  return Math.round((ua - ub) / MS_DAY)
}

function daysInMonth(year: number, month: number): number {
  return new Date(year, month + 1, 0).getDate()
}

/**
 * The charge day in a given month: the start day, or the month's last day
 * when it is shorter (a 31st charge lands on 30 Apr / 28 Feb, not skipped).
 */
function monthlyOccurrence(year: number, month: number, targetDay: number): Date {
  return new Date(year, month, Math.min(targetDay, daysInMonth(year, month)))
}

/** Yearly charge date; 29 Feb falls on 28 Feb in non-leap years. */
function yearlyOccurrence(year: number, targetMonth: number, targetDay: number): Date {
  return monthlyOccurrence(year, targetMonth, targetDay)
}

export function paymentsPerMonth(
  frequency: string,
  intervalDays?: number | null,
): number {
  switch (frequency) {
    case "weekly":
      return 52 / 12
    case "fortnightly":
      return 26 / 12
    case "monthly":
      return 1
    case "yearly":
      return 1 / 12
    case "custom": {
      const days = intervalDays ?? 0
      if (days <= 0) return 1
      return DAYS_PER_YEAR / days / 12
    }
    default:
      return 1
  }
}

export function validateRecurringSchedule(
  frequency: string,
  intervalDays?: number | null,
): { ok: true } | { ok: false; error: string } {
  if (!ALL_RECURRING_FREQUENCIES.includes(frequency as RecurringFrequency)) {
    return {
      ok: false,
      error:
        "Frequency must be weekly, fortnightly, monthly, yearly, or custom",
    }
  }
  if (frequency === "custom") {
    const days = intervalDays ?? 0
    if (!Number.isInteger(days) || days < 1 || days > MAX_INTERVAL_DAYS) {
      return {
        ok: false,
        error: `Custom frequency requires interval days between 1 and ${MAX_INTERVAL_DAYS}`,
      }
    }
  }
  return { ok: true }
}

export function formatRecurringFrequencyLabel(
  frequency: string,
  intervalDays?: number | null,
): string {
  switch (frequency) {
    case "weekly":
      return "Weekly"
    case "fortnightly":
      return "Fortnightly"
    case "monthly":
      return "Monthly"
    case "yearly":
      return "Yearly"
    case "custom":
      return intervalDays ? `Every ${intervalDays} days` : "Custom"
    default:
      return frequency
  }
}

/** Normalize a charge to approximate monthly amount. */
export function monthlyEquivalent(
  amount: number,
  frequency: string,
  intervalDays?: number | null,
): number {
  switch (frequency) {
    case "weekly":
      return (amount * 52) / 12
    case "fortnightly":
      return (amount * 26) / 12
    case "monthly":
      return amount
    case "yearly":
      return amount / 12
    case "custom": {
      const days = intervalDays ?? 0
      if (days <= 0) return amount
      return (amount * DAYS_PER_YEAR) / days / 12
    }
    default:
      return amount
  }
}

function fixedIntervalDays(
  frequency: string,
  intervalDays?: number | null,
): number | null {
  switch (frequency) {
    case "weekly":
      return 7
    case "fortnightly":
      return 14
    case "custom":
      return intervalDays && intervalDays > 0 ? intervalDays : null
    default:
      return null
  }
}

/** Next charge date strictly after `from` (local midnight comparison). */
export function nextChargeDate(
  startDate: Date,
  frequency: string,
  from: Date = new Date(),
  intervalDays?: number | null,
): Date {
  const fromT = startOfDay(from).getTime()
  const start = startOfDay(startDate)

  const stepDays = fixedIntervalDays(frequency, intervalDays)
  if (stepDays) {
    let cur = new Date(start)
    while (cur.getTime() <= fromT) {
      cur = addDays(cur, stepDays)
    }
    return cur
  }

  if (frequency === "monthly") {
    const day = start.getDate()
    let year = start.getFullYear()
    let month = start.getMonth()
    let cur = start
    while (cur.getTime() <= fromT) {
      month++
      if (month > 11) {
        month = 0
        year++
      }
      cur = monthlyOccurrence(year, month, day)
    }
    return cur
  }

  let year = start.getFullYear()
  let cur = start
  while (cur.getTime() <= fromT) {
    year++
    cur = yearlyOccurrence(year, start.getMonth(), start.getDate())
  }
  return cur
}

export type RecurringSchedule = {
  frequency: string
  startDate: Date
  endDate?: Date | null
  intervalDays?: number | null
}

export function isWithinRange(date: Date, start: Date, end?: Date | null): boolean {
  const d = startOfDay(date)
  const s = startOfDay(start)
  if (end) {
    const e = startOfDay(end)
    return d >= s && d <= e
  }
  return d >= s
}

export function isDueOnDay(schedule: RecurringSchedule, day: Date): boolean {
  const start = startOfDay(schedule.startDate)
  const d = startOfDay(day)
  if (d < start) return false
  if (schedule.endDate && d > startOfDay(schedule.endDate)) return false

  const stepDays = fixedIntervalDays(schedule.frequency, schedule.intervalDays)
  if (stepDays) {
    const diff = calendarDaysBetween(d, start)
    return diff >= 0 && diff % stepDays === 0
  }

  if (schedule.frequency === "monthly") {
    return (
      d.getTime() ===
      monthlyOccurrence(d.getFullYear(), d.getMonth(), start.getDate()).getTime()
    )
  }
  if (schedule.frequency === "yearly") {
    return (
      d.getTime() ===
      yearlyOccurrence(d.getFullYear(), start.getMonth(), start.getDate()).getTime()
    )
  }
  return false
}

export function getDueDatesBetween(
  schedule: RecurringSchedule,
  afterDate: Date,
  upToDate: Date,
): Date[] {
  const start = startOfDay(schedule.startDate)
  const after = startOfDay(afterDate)
  const upTo = startOfDay(upToDate)
  const dates: Date[] = []

  if (upTo < start) return dates

  const stepDays = fixedIntervalDays(schedule.frequency, schedule.intervalDays)
  if (stepDays) {
    const diffDays = calendarDaysBetween(after, start)
    const cyclesElapsed = Math.max(0, Math.ceil(diffDays / stepDays))
    let candidate = addDays(start, cyclesElapsed * stepDays)
    if (candidate.getTime() <= after.getTime()) {
      candidate = addDays(candidate, stepDays)
    }
    while (candidate.getTime() <= upTo.getTime()) {
      if (isWithinRange(candidate, start, schedule.endDate)) {
        dates.push(candidate)
      }
      candidate = addDays(candidate, stepDays)
    }
    return dates
  }

  if (schedule.frequency === "monthly") {
    const targetDay = start.getDate()
    let year = after.getFullYear()
    let month = after.getMonth()
    for (let i = 0; i < 1200; i++) {
      const candidate = monthlyOccurrence(year, month, targetDay)
      if (candidate.getTime() > upTo.getTime()) break
      if (
        candidate.getTime() > after.getTime() &&
        isWithinRange(candidate, start, schedule.endDate)
      ) {
        dates.push(candidate)
      }
      month++
      if (month > 11) {
        month = 0
        year++
      }
    }
    return dates
  }

  if (schedule.frequency === "yearly") {
    const targetMonth = start.getMonth()
    const targetDay = start.getDate()
    let year = after.getFullYear()
    let candidate = yearlyOccurrence(year, targetMonth, targetDay)
    if (candidate.getTime() <= after.getTime()) {
      year++
    }
    for (let i = 0; i < 100; i++) {
      candidate = yearlyOccurrence(year, targetMonth, targetDay)
      if (candidate.getTime() > upTo.getTime()) break
      if (isWithinRange(candidate, start, schedule.endDate)) {
        dates.push(new Date(candidate))
      }
      year++
    }
  }

  return dates
}
