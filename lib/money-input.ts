import { dollarsToMinor, minorToDollars, minorUnitExponent } from "@/lib/money"
import { multiplySharesByUnitPrice, parseSharesInput, parseUnitPrice } from "@/lib/shares"

/** Parse a user-entered dollar string/number and return a rounded dollar amount for API JSON. */
export function parseMoneyInput(
  value: string | number,
  currencyCode: string
): number {
  return minorToDollars(dollarsToMinor(value, currencyCode), currencyCode)
}

/** Like parseMoneyInput but returns null when the input is empty or invalid. */
export function tryParseMoneyInput(
  value: string,
  currencyCode: string
): number | null {
  const trimmed = value.trim()
  if (!trimmed || trimmed === ".") return null
  try {
    const dollars = parseMoneyInput(trimmed, currencyCode)
    return Number.isFinite(dollars) ? dollars : null
  } catch {
    return null
  }
}

/** Fund allocation value: percent stays float; fixed uses minor-unit rounding. */
export function parsePercentOrMoneyInput(
  value: string,
  mode: "percentage" | "fixed",
  currencyCode: string
): number | null {
  if (value === "" || value === ".") return 0
  if (mode === "percentage") {
    const n = parseFloat(value)
    return Number.isNaN(n) ? null : n
  }
  return tryParseMoneyInput(value, currencyCode)
}

/**
 * Per-unit share price from user input. Unlike money amounts this is NOT
 * rounded to cents (e.g. $1.2345 or $0.004 stay exact); returns null when
 * empty or invalid.
 */
export function tryParseUnitPriceInput(value: string): number | null {
  try {
    const { scaled, scale } = parseUnitPrice(value)
    const divisor = 10n ** BigInt(scale)
    const whole = scaled / divisor
    const n =
      scale === 0
        ? Number(whole)
        : Number(`${whole}.${(scaled % divisor).toString().padStart(scale, "0")}`)
    return Number.isFinite(n) ? n : null
  } catch {
    return null
  }
}

/** Formatted total for shares × price + fee, computed exactly in minor units. */
export function computePurchaseTotalInput(
  priceInput: string,
  sharesInput: string,
  feeInput: string,
  currencyCode: string,
): string {
  try {
    const shares = parseSharesInput(sharesInput)
    const price = parseUnitPrice(priceInput)
    if (price.scaled <= 0n) return ""
    const fee = feeInput ? tryParseMoneyInput(feeInput, currencyCode) : 0
    const feeMinor = fee != null && fee > 0 ? dollarsToMinor(fee, currencyCode) : 0n
    const total = multiplySharesByUnitPrice(shares, priceInput, currencyCode) + feeMinor
    return minorToDollars(total, currencyCode).toFixed(minorUnitExponent(currencyCode))
  } catch {
    return ""
  }
}

/**
 * Price to prefill when editing a purchase. The stored price column only keeps
 * whole cents, so derive the exact price from the recorded amount
 * ((amount − fee) / shares) when that reproduces the amount exactly;
 * otherwise fall back to the stored price.
 */
export function purchasePriceForEdit(
  purchase: {
    amount: number
    brokerageFee?: number | null
    numberOfShares?: string | null
    pricePerUnit?: number | null
  },
  currencyCode: string,
): string {
  const fallback = purchase.pricePerUnit != null ? String(purchase.pricePerUnit) : ""
  try {
    if (!purchase.numberOfShares) return fallback
    const shares = parseSharesInput(purchase.numberOfShares)
    const netMinor =
      dollarsToMinor(purchase.amount, currencyCode) -
      (purchase.brokerageFee ? dollarsToMinor(purchase.brokerageFee, currencyCode) : 0n)
    if (netMinor <= 0n) return fallback
    const [intPart, frac = ""] = shares.split(".")
    const sharesScaled = BigInt(intPart + frac)
    const factor = 10n ** BigInt(minorUnitExponent(currencyCode))
    const priceScale = 10n ** 8n
    // price (8 dp) = net / factor / (sharesScaled / 10^frac.length)
    const num = netMinor * priceScale * 10n ** BigInt(frac.length)
    const den = factor * sharesScaled
    const priceScaled = (num + den / 2n) / den
    const whole = priceScaled / priceScale
    const decimals = (priceScaled % priceScale).toString().padStart(8, "0").replace(/0+$/, "")
    const derived = decimals ? `${whole}.${decimals}` : whole.toString()
    const reproduced =
      multiplySharesByUnitPrice(shares, derived, currencyCode) +
      (purchase.brokerageFee ? dollarsToMinor(purchase.brokerageFee, currencyCode) : 0n)
    return reproduced === dollarsToMinor(purchase.amount, currencyCode) ? derived : fallback
  } catch {
    return fallback
  }
}
