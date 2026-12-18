// Calculate amount limit.
// If byAmountIn is true, the expectAmount means amountOut, otherwise means amountIn.
// `byAmountIn` means fixed amount in or out.

import BN from "bn.js"
import { Decimal } from "decimal.js"

const HighPrecisionDecimal = Decimal.clone({ precision: 40 })

// `slippage` is a ratio in [0, 1) for exact-in (e.g., 0.01 means 1%), or >= 0 for exact-out.
export function CalculateAmountLimitBN(
  expectAmount: BN,
  byAmountIn: boolean,
  slippage: number,
): BN {
  if (!Number.isFinite(slippage) || slippage < 0) {
    throw new RangeError(`Invalid slippage: ${slippage}`)
  }
  if (byAmountIn && slippage >= 1) {
    throw new RangeError(`Invalid exact-in slippage (must be < 1): ${slippage}`)
  }

  const amountDec = new HighPrecisionDecimal(expectAmount.toString())
  const slippageDec = new HighPrecisionDecimal(slippage)
  const factor = byAmountIn
    ? new HighPrecisionDecimal(1).minus(slippageDec)
    : new HighPrecisionDecimal(1).plus(slippageDec)

  const limitDec = byAmountIn
    ? amountDec.mul(factor).floor()
    : amountDec.mul(factor).ceil()

  return new BN(limitDec.isNegative() ? "0" : limitDec.toFixed(0))
}

export function CalculateAmountLimit(
  expectAmount: BN,
  byAmountIn: boolean,
  slippage: number,
): number {
  return Number(CalculateAmountLimitBN(expectAmount, byAmountIn, slippage).toString())
}

const MAX_SQER_PRICE_X64 = "79226673515401279992447579055"
const MIN_SQER_PRICE_X64 = "4295048016"

export function GetDefaultSqrtPriceLimit(a2b: boolean): BN {
  if (a2b) {
    return new BN(MIN_SQER_PRICE_X64)
  } else {
    return new BN(MAX_SQER_PRICE_X64)
  }
}

export function sqrtPriceX64ToPrice(
  sqrtPriceStr: string,
  decimalsA: number,
  decimalsB: number,
): Decimal {
  const sqrtPriceX64 = new Decimal(sqrtPriceStr).mul(Decimal.pow(2, -64))
  return sqrtPriceX64.pow(2).mul(Decimal.pow(10, decimalsA - decimalsB))
}
