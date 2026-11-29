import { addMinor, dollarsToMinor, type MinorAmount } from "@/lib/money"
import {
  multiplySharesByUnitPrice,
  parseSharesInput,
  parseUnitPrice,
  parseSharesOptional,
  type ShareCount,
} from "@/lib/shares"

export function computeHoldingAmountMinor(
  input: {
    amount?: unknown
    numberOfShares?: unknown
    pricePerUnit?: unknown
    brokerageFee?: unknown
  },
  currencyCode: string
): {
  amountMinor: MinorAmount
  pricePerUnitMinor: MinorAmount | null
  brokerageFeeMinor: MinorAmount | null
  numberOfShares: ShareCount | null
} {
  const feeMinor =
    input.brokerageFee != null &&
    input.brokerageFee !== "" &&
    !Number.isNaN(Number(input.brokerageFee))
      ? dollarsToMinor(Number(input.brokerageFee), currencyCode)
      : 0n

  if (input.numberOfShares != null && input.pricePerUnit != null) {
    const shares = parseSharesInput(input.numberOfShares)
    let price: { scaled: bigint }
    try {
      price = parseUnitPrice(input.pricePerUnit)
    } catch {
      throw new Error("Price per unit must be greater than 0")
    }
    if (price.scaled <= 0n) {
      throw new Error("Price per unit must be greater than 0")
    }
    // Stored price column is whole minor units (display only); the line
    // amount uses the exact price so sub-cent prices are not lost.
    const priceMinor = multiplySharesByUnitPrice("1", input.pricePerUnit, currencyCode)
    const lineMinor = multiplySharesByUnitPrice(shares, input.pricePerUnit, currencyCode)
    const amountMinor = addMinor(lineMinor, feeMinor > 0n ? feeMinor : 0n)
    return {
      amountMinor,
      pricePerUnitMinor: priceMinor,
      brokerageFeeMinor: feeMinor > 0n ? feeMinor : null,
      numberOfShares: shares,
    }
  }

  if (input.amount != null && input.amount !== "") {
    const amountMinor = dollarsToMinor(Number(input.amount), currencyCode)
    if (amountMinor <= 0n) throw new Error("Amount must be greater than 0")
    const priceMinor =
      input.pricePerUnit != null && input.pricePerUnit !== ""
        ? dollarsToMinor(Number(input.pricePerUnit), currencyCode)
        : null
    const sharesRaw = parseSharesOptional(input.numberOfShares)
    return {
      amountMinor,
      pricePerUnitMinor: priceMinor,
      brokerageFeeMinor: feeMinor > 0n ? feeMinor : null,
      numberOfShares: sharesRaw,
    }
  }

  throw new Error(
    "Either provide amount, or both number of shares and price per unit"
  )
}
