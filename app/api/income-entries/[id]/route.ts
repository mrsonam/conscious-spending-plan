import { NextResponse } from "next/server"
import { safeRefreshClosingsAfterBackdatedWrite } from "@/lib/category-tracking-refresh"
import { upsertEnvelopeBalancesForMonth } from "@/lib/envelope-balance-recompute"
import { schedulePersistPreviousMonthClosing } from "@/lib/monthly-tracking"
import { authFromRequest } from "@/lib/api-auth"
import { prisma } from "@/lib/prisma"
import { moneyJsonResponse } from "@/lib/api-money-response"
import { parseMoneyFromApi } from "@/lib/money-api"
import { coerceMinor, subtractMinor } from "@/lib/money"
import { reverseSavingGoalCreditsForIncome } from "@/lib/saving-goal-credits-server"
import { updateIncomeEntryForUser } from "@/lib/update-income-entry-server"
import { getUserDisplayCurrency } from "@/lib/user-currency"

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authed = await authFromRequest(request)

    if (!authed) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 })
    }

    const currency = await getUserDisplayCurrency(authed.userId)
    const { id } = await params
    const body = await request.json()
    const {
      income,
      description,
      date,
      periodStart,
      periodEnd,
      accountId,
      allocateToBudget,
    } = body

    let incomeMinor: bigint
    try {
      incomeMinor = parseMoneyFromApi(income, currency)
    } catch {
      return NextResponse.json(
        { error: "Valid income amount is required" },
        { status: 400 },
      )
    }
    if (incomeMinor <= 0n) {
      return NextResponse.json(
        { error: "Valid income amount is required" },
        { status: 400 },
      )
    }

    if (!date || !periodStart || !periodEnd) {
      return NextResponse.json(
        { error: "Date and period are required" },
        { status: 400 },
      )
    }

    const incomeDate = new Date(date + "T12:00:00")
    const periodStartDate = new Date(periodStart)
    const periodEndDate = new Date(periodEnd)
    if (
      Number.isNaN(incomeDate.getTime()) ||
      Number.isNaN(periodStartDate.getTime()) ||
      Number.isNaN(periodEndDate.getTime())
    ) {
      return NextResponse.json({ error: "Invalid date" }, { status: 400 })
    }

    const result = await updateIncomeEntryForUser(
      authed.userId,
      id,
      {
        incomeMinor,
        description: description ?? null,
        date: incomeDate,
        periodStart: periodStartDate,
        periodEnd: periodEndDate,
        accountId: accountId ?? null,
        allocateToBudget: typeof allocateToBudget === "boolean" ? allocateToBudget : undefined,
      },
      currency,
    )

    if ("error" in result) {
      return NextResponse.json({ error: result.error }, { status: result.status })
    }

    return moneyJsonResponse(
      { entry: result.entry, breakdown: result.breakdown },
      currency,
    )
  } catch (error) {
    console.error("Error updating income entry:", error)
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 },
    )
  }
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authed = await authFromRequest(request)

    if (!authed) {
      return NextResponse.json(
        { error: "Unauthorized" },
        { status: 401 }
      )
    }

    const { id } = await params

    const entry = await prisma.incomeEntry.findFirst({
      where: { id, userId: authed.userId },
    })

    if (!entry) {
      return NextResponse.json(
        { error: "Income entry not found" },
        { status: 404 }
      )
    }

    const hadAllocation =
      !entry.excludeFromAllocation &&
      (entry.allocationFixedCosts != null ||
        entry.allocationSavings != null ||
        entry.allocationInvestment != null ||
        entry.allocationGuiltFreeSpending != null)

    const incomeDate = entry.date
    const targetMonth = incomeDate.getMonth() + 1
    const targetYear = incomeDate.getFullYear()
    const entryAmount = coerceMinor(entry.amount)

    await prisma.$transaction(
      async (tx) => {
        if (hadAllocation) {
          const categories = [
            { key: "fixedCosts" as const, amount: entry.allocationFixedCosts ?? 0n },
            { key: "savings" as const, amount: entry.allocationSavings ?? 0n },
            { key: "investment" as const, amount: entry.allocationInvestment ?? 0n },
            { key: "guiltFreeSpending" as const, amount: entry.allocationGuiltFreeSpending ?? 0n },
          ]
          for (const { key, amount } of categories) {
            const allocMinor = coerceMinor(amount)
            if (allocMinor <= 0n) continue
            const row = await tx.categoryBalance.findFirst({
              where: {
                userId: authed.userId,
                category: key,
                month: targetMonth,
                year: targetYear,
              },
            })
            if (row) {
              const current = coerceMinor(row.balance ?? 0n)
              const newBalance = subtractMinor(current, allocMinor)
              await tx.categoryBalance.update({
                where: { id: row.id },
                data: { balance: newBalance < 0n ? 0n : newBalance },
              })
            }
          }
        }

        if (entry.accountId && entryAmount > 0n) {
          const account = await tx.account.findFirst({
            where: { id: entry.accountId, userId: authed.userId },
          })
          if (account) {
            await tx.account.update({
              where: { id: account.id },
              data: { balance: { decrement: entryAmount } },
            })
          }
        }

        if (hadAllocation && (entry.allocationSavings ?? 0n) > 0n) {
          await reverseSavingGoalCreditsForIncome(tx, {
            userId: authed.userId,
            incomeEntryId: id,
          })
        }

        await tx.incomeEntry.delete({
          where: { id },
        })
      },
      { timeout: 15000 }
    )

    // The in-transaction subtraction above is a fast path; recompute the
    // envelope from its sources so nothing is clamped, then re-carry any
    // later months that started from this one.
    try {
      const currency = await getUserDisplayCurrency(authed.userId)
      await upsertEnvelopeBalancesForMonth(authed.userId, targetMonth, targetYear, currency)
      await safeRefreshClosingsAfterBackdatedWrite(authed.userId, currency, [incomeDate])
      schedulePersistPreviousMonthClosing(authed.userId)
    } catch (refreshErr) {
      console.error("Failed to refresh tracking after income delete:", refreshErr)
    }

    return NextResponse.json({ message: "Income entry deleted" })
  } catch (error) {
    console.error("Error deleting income entry:", error)
    return NextResponse.json(
      { error: "Internal server error" },
      { status: 500 }
    )
  }
}
