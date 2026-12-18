import { Transaction } from "@mysten/sui/transactions"
import BN from "bn.js"
import { SwapInPoolsParams } from "../client"
import { compareCoins, completionCoin } from "../utils/coin"
import { Env, SwapInPoolsResult, U64_MAX_BN, ZERO } from ".."
import {
  AggregatorError,
  ConfigErrorCode,
  TransactionErrorCode,
} from "../errors"
import { checkInvalidSuiAddress } from "../utils/transaction"
import { sqrtPriceX64ToPrice } from "../math"
import {
  AggregatorSuiClient,
  getCoinDecimals,
  simulateTransactionCompat,
} from "../utils/suiClient"

export async function swapInPools(
  client: AggregatorSuiClient,
  params: SwapInPoolsParams,
  sender: string,
  env: Env,
): Promise<SwapInPoolsResult> {
  const { from, target, amount, byAmountIn, pools } = params
  const fromCoin = completionCoin(from)
  const targetCoin = completionCoin(target)

  const tx = new Transaction()
  const direction = compareCoins(fromCoin, targetCoin)
  const integratePublishedAt =
    env === Env.Mainnet
      ? "0x3a5aa90ffa33d09100d7b6941ea1c0ffe6ab66e77062ddd26320c1b073aabb10"
      : "0x19dd42e05fa6c9988a60d30686ee3feb776672b5547e328d6dab16563da65293"
  const coinA = direction ? fromCoin : targetCoin
  const coinB = direction ? targetCoin : fromCoin

  const typeArguments = [coinA, coinB]

  for (let i = 0; i < pools.length; i++) {
    const args = [
      tx.object(pools[i]),
      tx.pure.bool(direction),
      tx.pure.bool(byAmountIn),
      tx.pure.u64(amount.toString()),
    ]
    tx.moveCall({
      target: `${integratePublishedAt}::fetcher_script::calculate_swap_result`,
      arguments: args,
      typeArguments,
    })
  }

  if (!checkInvalidSuiAddress(sender)) {
    throw new AggregatorError(
      `Invalid wallet address: ${sender}`,
      ConfigErrorCode.InvalidWallet,
    )
  }

  const simulateRes = await simulateTransactionCompat(client, tx, sender)
  const failedTx = simulateRes?.FailedTransaction
  const simError =
    simulateRes?.error ??
    (failedTx ? failedTx.status?.error ?? "Transaction simulation failed" : null)
  if (simError != null) {
    throw new AggregatorError(
      `Simulation failed: ${typeof simError === "string" ? simError : JSON.stringify(simError)}`,
      ConfigErrorCode.SimulateError,
    )
  }

  const rawEvents: any[] =
    simulateRes?.events ?? simulateRes?.Transaction?.events ?? []
  const valueData: any[] = rawEvents.filter((item: any) => {
    const eventType = item?.type ?? item?.eventType ?? ""
    return typeof eventType === "string" && eventType.includes("CalculatedSwapResultEvent")
  })

  if (valueData.length === 0 || valueData.length !== pools.length) {
    throw new AggregatorError(
      "Simulate event result error",
      TransactionErrorCode.SimulateEventError,
    )
  }

  let tempBestAmount = byAmountIn ? ZERO : U64_MAX_BN
  let tempIndex = -1
  for (let i = 0; i < valueData.length; i += 1) {
    const parsed = valueData[i]?.parsedJson?.data ?? valueData[i]?.json?.data
    if (!parsed) {
      throw new AggregatorError(
        "Simulate event missing parsed JSON payload (ensure @mysten/sui >= 2.6.0)",
        TransactionErrorCode.SimulateEventError,
      )
    }
    if (parsed.is_exceed) {
      continue
    }

    if (params.byAmountIn) {
      const amountOut = new BN(parsed.amount_out)
      if (tempIndex === -1 || amountOut.gt(tempBestAmount)) {
        tempIndex = i
        tempBestAmount = amountOut
      }
    } else {
      const amountIn = new BN(parsed.amount_in)
      if (tempIndex === -1 || amountIn.lt(tempBestAmount)) {
        tempIndex = i
        tempBestAmount = amountIn
      }
    }
  }

  if (tempIndex === -1) {
    return {
      isExceed: true,
    }
  }

  const event = valueData[tempIndex]?.parsedJson?.data ?? valueData[tempIndex]?.json?.data
  const currentSqrtPrice = event?.step_results?.[0]?.current_sqrt_price
  if (!currentSqrtPrice) {
    return {
      isExceed: Boolean(event?.is_exceed ?? true),
    }
  }

  const [decimalA, decimalB] = await Promise.all([
    getCoinDecimals(client, coinA),
    getCoinDecimals(client, coinB),
  ])

  if (decimalA == null || decimalB == null) {
    throw new AggregatorError(
      `Cannot get coin decimals for ${coinA} / ${coinB}`,
      TransactionErrorCode.CannotGetDecimals,
    )
  }
  const initialPrice = sqrtPriceX64ToPrice(
    currentSqrtPrice,
    decimalA,
    decimalB,
  )

  const routeData = {
    amountIn: new BN(event.amount_in ?? 0),
    amountOut: new BN(event.amount_out ?? 0),
    routes: [
      {
        path: [
          {
            id: pools[tempIndex],
            direction,
            provider: "CETUS",
            from: fromCoin,
            target: targetCoin,
            feeRate: Number(event.fee_rate),
            amountIn: event.amount_in,
            amountOut: event.amount_out,
            extendedDetails: {
              afterSqrtPrice: event.after_sqrt_price,
            },
          },
        ],
        amountIn: new BN(event.amount_in ?? 0),
        amountOut: new BN(event.amount_out ?? 0),
        initialPrice,
      },
    ],
    insufficientLiquidity: false,
  }

  return {
    isExceed: event.is_exceed,
    routeData,
  }
}
