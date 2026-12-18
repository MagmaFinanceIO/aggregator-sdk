import { Decimal } from "decimal.js"
import {
  Transaction,
  TransactionArgument,
  TransactionObjectArgument,
} from "@mysten/sui/transactions"
import type { Signer } from "@mysten/sui/cryptography"
import BN from "bn.js"
import { SUI_FRAMEWORK_ADDRESS } from "@mysten/sui/utils"
import {
  Dex,
  Env,
  FindRouterParams,
  getRouterResult,
  Router,
  RouterData,
  getDeepbookV3Config,
  processEndpoint,
  DeepbookV3Config,
} from "."
import { Aftermath } from "./transaction/aftermath"
import { DeepbookV2 } from "./transaction/deepbook_v2"
import { KriyaV2 } from "./transaction/kriya_v2"
import { KriyaV3 } from "./transaction/kriya_v3"
import { FlowxV2 } from "./transaction/flowx_v2"
import { FlowxV3 } from "./transaction/flowx_v3"
import { Turbos } from "./transaction/turbos"
import { Cetus } from "./transaction/cetus"
import { swapInPools } from "./transaction/swap"
import { CalculateAmountLimitBN } from "./math"
import { Haedal } from "./transaction/haedal"
import { Afsui } from "./transaction/afsui"
import { Volo } from "./transaction/volo"
import { Bluemove } from "./transaction/bluemove"
import { CoinAsset } from "./types/sui"
import { buildInputCoin, completionCoin } from "./utils/coin"
import { DeepbookV3 } from "./transaction/deepbook_v3"
import { Scallop } from "./transaction/scallop"
import { Suilend } from "./transaction/suilend"
import { Magma } from "./transaction/magma"
import { MagmaALMM } from "./transaction/magma_almm"
import { MagmaDarkPool } from "./transaction/magma_dark_pool"
import {
  AggregatorSuiClient,
  createDefaultSuiClient,
  fetchAllCoins,
  signAndExecuteTransactionCompat,
  simulateTransactionCompat,
} from "./utils/suiClient"

export const MAGMA = "MAGMA"
export const MAGMAALMM = "MAGMAALMM"
export const MAGMADARKPOOL = "MAGMADARKPOOL"
export const CETUS = "CETUS"
export const DEEPBOOKV2 = "DEEPBOOK"
export const KRIYA = "KRIYA"
export const FLOWXV2 = "FLOWX"
export const FLOWXV3 = "FLOWXV3"
export const KRIYAV3 = "KRIYAV3"
export const TURBOS = "TURBOS"
export const AFTERMATH = "AFTERMATH"
export const HAEDAL = "HAEDAL"
export const VOLO = "VOLO"
export const AFSUI = "AFSUI"
export const BLUEMOVE = "BLUEMOVE"
export const DEEPBOOKV3 = "DEEPBOOKV3"
export const SCALLOP = "SCALLOP"
export const SUILEND = "SUILEND"
export const DEFAULT_ENDPOINT = "https://app.magmafinance.io/api/router"

export type BuildRouterSwapParams = {
  routers: Router[]
  byAmountIn: boolean
  inputCoin: TransactionObjectArgument
  slippage: number
  txb: Transaction
  partner?: string
  // This parameter is used to pass the Deep token object. When using the DeepBook V3 provider,
  // users must pay fees with Deep tokens in non-whitelisted pools.
  deepbookv3DeepFee?: TransactionObjectArgument
}

export type BuildFastRouterSwapParams = {
  routers: Router[]
  byAmountIn: boolean
  slippage: number
  txb: Transaction
  partner?: string
  isMergeTragetCoin?: boolean
  refreshAllCoins?: boolean
  payDeepFeeAmount?: number
}

export interface SwapInPoolsParams {
  from: string
  target: string
  amount: BN
  byAmountIn: boolean
  pools: string[]
}

export interface SwapInPoolsResult {
  isExceed: boolean
  routeData?: RouterData
}

export interface OtherConfig {
  magmaGlobalConfig?: string
  magmaPartner?: string
  magmaAlmmGlobalConfig?: string
  magmaAlmmPartner?: string
  magmaAggregator?: string
  almmfactory?: string
  magmaDarkPool?: string
  /** @deprecated Use `magmaDarkPool` instead. */
  margmaDarkPool?: string
}

interface FlashSwapDex {
  flash_swap(
    client: AggregatorClient,
    txb: Transaction,
    path: any,
    by_amount_in: boolean,
    amountArg?: TransactionArgument,
  ): {
    targetCoin: TransactionObjectArgument
    flashReceipt: TransactionObjectArgument
    payAmount: TransactionArgument
  }
  repay_flash_swap(
    client: AggregatorClient,
    txb: Transaction,
    path: any,
    inputCoin: TransactionObjectArgument,
    receipt: TransactionObjectArgument,
  ): TransactionObjectArgument
}

export class AggregatorClient {
  public endpoint: string
  public signer: string
  public client: AggregatorSuiClient
  public env: Env
  private allCoins: Map<string, CoinAsset[]>
  private otherConfig?: OtherConfig

  constructor(
    endpoint?: string,
    signer?: string,
    client?: AggregatorSuiClient,
    env?: Env,
    otherConfig?: OtherConfig,
  ) {
    this.env = env ?? Env.Mainnet
    this.endpoint = endpoint ? processEndpoint(endpoint) : DEFAULT_ENDPOINT
    this.client = client ?? createDefaultSuiClient(this.env)
    this.signer = signer || ""
    this.otherConfig = otherConfig || {}
    this.allCoins = new Map<string, CoinAsset[]>()
  }

  async getCoins(
    coinType: string,
    refresh: boolean = true,
  ): Promise<CoinAsset[]> {
    if (this.signer === "") {
      throw new Error("Signer is required, but not provided.")
    }

    const cacheKey = completionCoin(coinType)
    if (!refresh) {
      const gotFromCoins = this.allCoins.get(cacheKey)
      if (gotFromCoins) {
        return gotFromCoins
      }
    }

    const allCoins = await fetchAllCoins(this.client, this.signer, coinType)
    this.allCoins.set(cacheKey, allCoins)
    return allCoins
  }

  async findRouters(params: FindRouterParams): Promise<RouterData | null> {
    return getRouterResult(this.endpoint, params)
  }

  async expectInputSwap(
    txb: Transaction,
    inputCoin: TransactionObjectArgument,
    routers: Router[],
    amountOutLimit: BN,
    partner?: string,
    deepbookv3DeepFee?: TransactionObjectArgument,
  ) {
    if (routers.length === 0) {
      throw new Error("No router found")
    }
    if (routers[0].path.length === 0) {
      throw new Error("Empty path")
    }
    const splitAmounts = routers.map((router) => router.amountIn.toString())
    const inputCoinType = routers[0].path[0].from
    const outputCoinType = routers[0].path[routers[0].path.length - 1].target
    const inputCoins = txb.splitCoins(inputCoin, splitAmounts)
    const outputCoins: TransactionObjectArgument[] = []

    let remainingDeepbookV3Hops = routers.reduce(
      (count, router) =>
        count + router.path.filter((p) => p.provider === DEEPBOOKV3).length,
      0,
    )
    let deepFeeConsumedDirectly = false

    for (let i = 0; i < routers.length; i++) {
      if (routers[i].path.length === 0) {
        throw new Error("Empty path")
      }
      let nextCoin = inputCoins[i] as TransactionObjectArgument
      for (const path of routers[i].path) {
        const dex = this.newDex(path.provider, partner)
        let hopDeepFee: TransactionObjectArgument | undefined
        if (path.provider === DEEPBOOKV3 && deepbookv3DeepFee) {
          remainingDeepbookV3Hops--
          if (remainingDeepbookV3Hops > 0) {
            const rawHopFee = path.extendedDetails?.deepbookv3DeepFee
            const hopFeeNum = Number(rawHopFee)
            const hopFeeAmt =
              rawHopFee != null && Number.isFinite(hopFeeNum) && hopFeeNum > 0
                ? BigInt(Math.ceil(hopFeeNum)).toString()
                : "0"
            const [splitFee] = txb.splitCoins(deepbookv3DeepFee, [hopFeeAmt])
            hopDeepFee = splitFee
          } else {
            hopDeepFee = deepbookv3DeepFee
            deepFeeConsumedDirectly = true
          }
        }
        nextCoin = await dex.swap(this, txb, path, nextCoin, hopDeepFee)
      }

      outputCoins.push(nextCoin)
    }

    if (deepbookv3DeepFee && !deepFeeConsumedDirectly) {
      this.transferOrDestoryCoin(
        txb,
        deepbookv3DeepFee,
        this.deepbookv3DeepFeeType(),
      )
    }

    this.transferOrDestoryCoin(txb, inputCoin, inputCoinType)
    return this.checkCoinThresholdAndMergeCoin(
      txb,
      outputCoins,
      outputCoinType,
      amountOutLimit,
    )
  }

  private newFlashSwapDex(provider: string, partner?: string): FlashSwapDex {
    switch (provider) {
      case MAGMA:
        return new Magma(
          this.env,
          this.otherConfig?.magmaPartner,
          this.otherConfig?.magmaGlobalConfig,
        )
      case CETUS:
        return new Cetus(this.env, partner)
      default:
        throw new Error(
          `Exact-output flash swap is not supported for provider: ${provider}`,
        )
    }
  }

  async expectOutputSwap(
    txb: Transaction,
    inputCoin: TransactionObjectArgument,
    routers: Router[],
    partner?: string,
  ): Promise<TransactionObjectArgument> {
    if (routers.length === 0) {
      throw new Error("No router found")
    }
    if (routers[0].path.length === 0) {
      throw new Error("Empty path")
    }
    const targetCoins: TransactionObjectArgument[] = []

    for (let i = 0; i < routers.length; i++) {
      const router = routers[i]
      if (router.path.length === 0) {
        throw new Error("Empty path")
      }
      const returnCoins: TransactionObjectArgument[] = []
      const receipts: TransactionObjectArgument[] = []
      const hopDexes: FlashSwapDex[] = new Array(router.path.length)

      let nextAmountArg: TransactionArgument | undefined
      for (let j = router.path.length - 1; j >= 0; j--) {
        const path = router.path[j]
        const dex = this.newFlashSwapDex(path.provider, partner)
        hopDexes[j] = dex
        const flashSwapResult = dex.flash_swap(
          this,
          txb,
          path,
          false,
          nextAmountArg,
        )
        nextAmountArg = flashSwapResult.payAmount
        returnCoins.unshift(flashSwapResult.targetCoin)
        receipts.unshift(flashSwapResult.flashReceipt)
      }

      let nextRepayCoin = inputCoin
      for (let j = 0; j < router.path.length; j++) {
        const path = router.path[j]
        const repayResult = hopDexes[j].repay_flash_swap(
          this,
          txb,
          path,
          nextRepayCoin,
          receipts[j],
        )
        nextRepayCoin = returnCoins[j]
        if (j === 0) {
          inputCoin = repayResult
        } else {
          this.transferOrDestoryCoin(txb, repayResult, path.from)
        }
        if (j === router.path.length - 1) {
          targetCoins.push(nextRepayCoin)
        }
      }
    }

    const inputCoinType = routers[0].path[0].from
    this.transferOrDestoryCoin(txb, inputCoin, inputCoinType)
    if (targetCoins.length > 1) {
      const vec = txb.makeMoveVec({ elements: targetCoins.slice(1) })
      txb.moveCall({
        target: `${SUI_FRAMEWORK_ADDRESS}::pay::join_vec`,
        typeArguments: [routers[0].path[routers[0].path.length - 1].target],
        arguments: [targetCoins[0], vec],
      })
    }

    return targetCoins[0]
  }

  async swapInPools(
    params: SwapInPoolsParams,
  ): Promise<SwapInPoolsResult | null> {
    try {
      return await swapInPools(this.client, params, this.signer, this.env)
    } catch (e) {
      console.error("swapInPools error:", e)
      return null
    }
  }

  async routerSwap(
    params: BuildRouterSwapParams,
  ): Promise<TransactionObjectArgument> {
    const {
      routers,
      inputCoin,
      slippage,
      byAmountIn,
      txb,
      partner,
      deepbookv3DeepFee,
    } = params
    if (routers.length === 0 || routers[0].path.length === 0) {
      throw new Error("No router found")
    }
    const amountIn = routers.reduce(
      (acc, router) => acc.add(router.amountIn),
      new BN(0),
    )
    const amountOut = routers.reduce(
      (acc, router) => acc.add(router.amountOut),
      new BN(0),
    )
    const amountLimit = CalculateAmountLimitBN(
      byAmountIn ? amountOut : amountIn,
      byAmountIn,
      slippage,
    )

    if (byAmountIn) {
      return this.expectInputSwap(
        txb,
        inputCoin,
        routers,
        amountLimit,
        partner,
        deepbookv3DeepFee,
      )
    }

    // When exact output, we will set slippage limit in split coin.
    if (deepbookv3DeepFee) {
      this.transferOrDestoryCoin(
        txb,
        deepbookv3DeepFee,
        this.deepbookv3DeepFeeType(),
      )
    }
    const splitedInputCoins = txb.splitCoins(inputCoin, [
      amountLimit.toString(),
    ])
    this.transferOrDestoryCoin(txb, inputCoin, routers[0].path[0].from)
    return this.expectOutputSwap(
      txb,
      splitedInputCoins[0],
      routers,
      partner,
    )
  }

  // auto build input coin
  // auto merge, transfer or destory target coin.
  async fastRouterSwap(params: BuildFastRouterSwapParams) {
    const {
      routers,
      byAmountIn,
      slippage,
      txb,
      partner,
      isMergeTragetCoin,
      refreshAllCoins,
      payDeepFeeAmount,
    } = params

    if (routers.length === 0 || routers[0].path.length === 0) {
      throw new Error("No router found")
    }

    const fromCoinType = routers[0].path[0].from
    const fromCoins = await this.getCoins(fromCoinType, refreshAllCoins)

    const targetCoinType = routers[0].path[routers[0].path.length - 1].target
    const amountIn = routers.reduce(
      (acc, router) => acc.add(router.amountIn),
      new BN(0),
    )
    const amountOut = routers.reduce(
      (acc, router) => acc.add(router.amountOut),
      new BN(0),
    )
    const amountLimit = CalculateAmountLimitBN(
      byAmountIn ? amountOut : amountIn,
      byAmountIn,
      slippage,
    )
    const amount = byAmountIn ? amountIn : amountLimit
    const amountBigInt = BigInt(amount.toString())
    const deepFeeType = this.deepbookv3DeepFeeType()
    const hasDeepFee =
      byAmountIn &&
      typeof payDeepFeeAmount === "number" &&
      Number.isFinite(payDeepFeeAmount) &&
      payDeepFeeAmount > 0
    const deepFeeAmount = hasDeepFee ? BigInt(Math.ceil(payDeepFeeAmount!)) : BigInt(0)
    const isFromDeep =
      completionCoin(fromCoinType) === completionCoin(deepFeeType)

    let inputCoinArg: TransactionObjectArgument
    let deepCoin: TransactionObjectArgument | undefined

    if (hasDeepFee && isFromDeep) {
      const combinedRes = buildInputCoin(
        txb,
        fromCoins,
        amountBigInt + deepFeeAmount,
        fromCoinType,
      )
      const [splitDeepFee] = txb.splitCoins(combinedRes.targetCoin, [
        deepFeeAmount.toString(),
      ])
      inputCoinArg = combinedRes.targetCoin
      deepCoin = splitDeepFee
    } else {
      const buildFromCoinRes = buildInputCoin(
        txb,
        fromCoins,
        amountBigInt,
        fromCoinType,
      )
      inputCoinArg = buildFromCoinRes.targetCoin
      if (hasDeepFee) {
        const deepCoins = await this.getCoins(deepFeeType, refreshAllCoins)
        deepCoin = buildInputCoin(
          txb,
          deepCoins,
          deepFeeAmount,
          deepFeeType,
        ).targetCoin
      }
    }

    const targetCoin = await this.routerSwap({
      routers,
      inputCoin: inputCoinArg,
      slippage,
      byAmountIn,
      txb,
      partner,
      deepbookv3DeepFee: deepCoin,
    })

    const normTarget = completionCoin(targetCoinType)
    const targetCoinAlreadyMutated =
      normTarget === completionCoin(fromCoinType) ||
      (hasDeepFee && normTarget === completionCoin(deepFeeType))

    if (isMergeTragetCoin && !targetCoinAlreadyMutated) {
      const targetCoins = await this.getCoins(targetCoinType, refreshAllCoins)
      const targetCoinRes = buildInputCoin(
        txb,
        targetCoins,
        BigInt(0),
        targetCoinType,
      )
      txb.mergeCoins(targetCoinRes.targetCoin, [targetCoin])
      if (targetCoinRes.isMintZeroCoin) {
        this.transferOrDestoryCoin(
          txb,
          targetCoinRes.targetCoin,
          targetCoinType,
        )
      }
    } else {
      this.transferOrDestoryCoin(txb, targetCoin, targetCoinType)
    }
  }

  // Include cetus、deepbookv2、flowxv2 & v3、kriyav2 & v3、turbos、aftermath、haedal、afsui、volo、bluemove
  publishedAt(): string {
    if (this.env === Env.Mainnet) {
      return "0x11451575c775a3e633437b827ecbc1eb51a5964b0302210b28f5b89880be21a2" // version 5
    } else {
      return "0x52eae33adeb44de55cfb3f281d4cc9e02d976181c0952f5323648b5717b33934"
    }
  }

  // Include deepbookv3, scallop
  publishedAtV2(): string {
    if (this.env === Env.Mainnet) {
      return "0x16d9418726c26d8cb4ce8c9dd75917fa9b1c7bf47d38d7a1a22603135f0f2a56" // version 4 add suilend
    } else {
      return "0xfd8a73ef0a4b928da9c27fc287dc37c1ca64df71da8e8eac7ca9ece55eb5f448"
    }
  }

  // include magma
  publishedAtV3(): string {
    if (this.otherConfig?.magmaAggregator) {
      return this.otherConfig.magmaAggregator
    }
    if (this.env === Env.Mainnet) {
      return "0x7c90687fc8145b91bb246d602b83c44d5283efe20831f348da61618568bf5aa0"
    } else {
      return "0x64dba820b5308ffea51511904c5d9973ba30f0d681658c482eba1a699e5bff18"
    }
  }

  // include magma almm
  publishedAtV4(): string {
    if (this.otherConfig?.magmaAggregator) {
      return this.otherConfig.magmaAggregator
    }
    if (this.env === Env.Mainnet) {
      return "0xee6829339f3adf151fd4f912f33b244d966f4a64111c37280ea8016015781615"
    } else {
      return "0x037de9a705969d5a3c430e8ffa27eb1e1876e21af1d2b3b484db95966d77bd14"
    }
  }

  publishedAtV5(): string {
    if (this.otherConfig?.magmaAggregator) {
      return this.otherConfig.magmaAggregator
    }
    if (this.env === Env.Mainnet) {
      return "0xa0b37c90f012784ea4888f4c75b166e0f592845f2e5f2585b6172ae6daddac08"
    } else {
      return "0x037de9a705969d5a3c430e8ffa27eb1e1876e21af1d2b3b484db95966d77bd14"
    }
  }

  deepbookv3DeepFeeType(): string {
    if (this.env === Env.Mainnet) {
      return "0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP"
    } else {
      return "0x36dbef866a1d62bf7328989a10fb2f07d769f4ee587c0de4a0a256e57e0a58a8::deep::DEEP"
    }
  }

  transferOrDestoryCoin(
    txb: Transaction,
    coin: TransactionObjectArgument,
    coinType: string,
  ) {
    txb.moveCall({
      target: `${this.publishedAtV5()}::utils::transfer_or_destroy_coin`,
      typeArguments: [coinType],
      arguments: [coin],
    })
  }

  checkCoinThresholdAndMergeCoin(
    txb: Transaction,
    coins: TransactionObjectArgument[],
    coinType: string,
    amountLimit: BN,
  ) {
    let targetCoin = coins[0]
    if (coins.length > 1) {
      const vec = txb.makeMoveVec({ elements: coins.slice(1) })
      txb.moveCall({
        target: `${SUI_FRAMEWORK_ADDRESS}::pay::join_vec`,
        typeArguments: [coinType],
        arguments: [coins[0], vec],
      })
      targetCoin = coins[0]
    }

    txb.moveCall({
      target: `${this.publishedAtV5()}::utils::check_coin_threshold`,
      typeArguments: [coinType],
      arguments: [targetCoin, txb.pure.u64(amountLimit.toString())],
    })
    return targetCoin
  }

  newDex(provider: string, partner?: string): Dex {
    switch (provider) {
      case CETUS:
        return new Cetus(this.env, partner)
      case DEEPBOOKV2:
        return new DeepbookV2(this.env)
      case DEEPBOOKV3:
        return new DeepbookV3(this.env)
      case KRIYA:
        return new KriyaV2(this.env)
      case KRIYAV3:
        return new KriyaV3(this.env)
      case FLOWXV2:
        return new FlowxV2(this.env)
      case FLOWXV3:
        return new FlowxV3(this.env)
      case TURBOS:
        return new Turbos(this.env)
      case AFTERMATH:
        return new Aftermath(this.env)
      case HAEDAL:
        return new Haedal(this.env)
      case AFSUI:
        return new Afsui(this.env)
      case VOLO:
        return new Volo(this.env)
      case BLUEMOVE:
        return new Bluemove(this.env)
      case SCALLOP:
        return new Scallop(this.env)
      case SUILEND:
        return new Suilend(this.env)
      case MAGMA:
        return new Magma(
          this.env,
          this.otherConfig?.magmaPartner,
          this.otherConfig?.magmaGlobalConfig,
        )
      case MAGMAALMM:
        return new MagmaALMM(
          this.env,
          this.otherConfig?.magmaAlmmPartner ?? this.otherConfig?.magmaPartner,
          this.otherConfig?.magmaAlmmGlobalConfig ?? this.otherConfig?.magmaGlobalConfig,
          this.otherConfig?.almmfactory,
        )
      case MAGMADARKPOOL:
        return new MagmaDarkPool(
          this.env,
          this.otherConfig?.magmaDarkPool ?? this.otherConfig?.margmaDarkPool,
        )
      default:
        throw new Error(`Unsupported dex ${provider}`)
    }
  }

  async signAndExecuteTransaction(txb: Transaction, signer: Signer) {
    return signAndExecuteTransactionCompat(this.client, txb, signer, true)
  }

  async devInspectTransactionBlock(txb: Transaction) {
    return simulateTransactionCompat(this.client, txb, this.signer)
  }

  async sendTransaction(txb: Transaction, signer: Signer) {
    return signAndExecuteTransactionCompat(this.client, txb, signer, false)
  }

  async getDeepbookV3Config(): Promise<DeepbookV3Config | null> {
    const res = await getDeepbookV3Config(this.endpoint)
    if (res) {
      return res.data
    }
    return null
  }
}

export function parseRouterResponse(data: any): RouterData {
  let totalDeepFee = BigInt(0)
  for (const route of data.routes ?? []) {
    for (const path of route.path ?? []) {
      const fee =
        path.extended_details?.deepbookv3_deep_fee ??
        path.extended_details?.deepbookv3DeepFee
      if (fee !== undefined && fee !== null && fee !== "") {
        const feeNum = Number(fee)
        if (Number.isFinite(feeNum) && feeNum > 0) {
          totalDeepFee += BigInt(Math.ceil(feeNum))
        }
      }
    }
  }

  const routerData: RouterData = {
    amountIn: new BN(data.amount_in.toString()),
    amountOut: new BN(data.amount_out.toString()),
    insufficientLiquidity: false,
    routes: (data.routes ?? []).map((route: any) => {
      return {
        path: (route.path ?? []).map((path: any) => {
          let version
          if (path.provider === AFTERMATH && path.extended_details) {
            const flatness =
              path.extended_details.aftermath_pool_flatness ??
              path.extended_details.aftermathPoolFlatness
            if (flatness !== undefined) {
              version = flatness === 0 ? "v2" : "v3"
            }
          }

          let extendedDetails
          if (
            path.provider === TURBOS ||
            path.provider === AFTERMATH ||
            path.provider === CETUS ||
            path.provider === DEEPBOOKV3 ||
            path.provider === SCALLOP ||
            path.provider === MAGMADARKPOOL
          ) {
            extendedDetails = {
              aftermathPoolFlatness:
                path.extended_details?.aftermath_pool_flatness ??
                path.extended_details?.aftermathPoolFlatness,
              aftermathLpSupplyType:
                path.extended_details?.aftermath_lp_supply_type ??
                path.extended_details?.aftermathLpSupplyType,
              turbosFeeType:
                path.extended_details?.turbos_fee_type ??
                path.extended_details?.turbosFeeType,
              afterSqrtPrice:
                path.extended_details?.after_sqrt_price ??
                path.extended_details?.afterSqrtPrice,
              deepbookv3DeepFee:
                path.extended_details?.deepbookv3_deep_fee ??
                path.extended_details?.deepbookv3DeepFee,
              scallopScoinTreasury:
                path.extended_details?.scallop_scoin_treasury ??
                path.extended_details?.scallopScoinTreasury,
              darkPoolProof:
                path.extended_details?.dark_pool_proof ??
                path.extended_details?.darkPoolProof,
            }
          }

          const rawFeeRate = path.fee_rate ?? path.feeRate
          const feeRateNum = Number(rawFeeRate)

          return {
            id: path.id,
            direction: path.direction,
            provider: path.provider,
            from: path.from,
            target: path.target,
            feeRate:
              rawFeeRate != null && Number.isFinite(feeRateNum)
                ? feeRateNum
                : 0,
            amountIn: path.amount_in,
            amountOut: path.amount_out,
            extendedDetails,
            version,
          }
        }),
        amountIn: new BN(route.amount_in.toString()),
        amountOut: new BN(route.amount_out.toString()),
        initialPrice: new Decimal(route.initial_price.toString()),
      }
    }),
    totalDeepFee: Number(totalDeepFee),
  }

  return routerData
}
