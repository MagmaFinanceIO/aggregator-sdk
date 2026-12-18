import test from "node:test"
import assert from "node:assert/strict"
import BN from "bn.js"
import Decimal from "decimal.js"
import { Transaction } from "@mysten/sui/transactions"
import {
  AFTERMATH,
  AggregatorClient,
  AggregatorError,
  AggregatorServerErrorCode,
  CalculateAmountLimitBN,
  compareCoins,
  DEEPBOOKV2,
  DEEPBOOKV3,
  Env,
  FLOWXV3,
  MAGMA,
  MAGMAALMM,
  MAGMADARKPOOL,
  getRouterResult,
  parseRouterResponse,
  processEndpoint,
  TransactionErrorCode,
  TypesErrorCode,
} from "../dist/index.mjs"

const SUI = "0x0000000000000000000000000000000000000000000000000000000000000002::sui::SUI"
const USDC = "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC"
const SIGNER = "0x00000000000000000000000000000000000000000000000000000000000000aa"
const POOL_A = "0x0000000000000000000000000000000000000000000000000000000000000101"
const POOL_B = "0x00000000000000000000000000000000000000000000000000000102"

test("getCoins works with SuiGrpcClient listCoins and stops cleanly on exact multiple of 50 coins", async () => {
  let calls = 0
  const grpcClient = {
    async listCoins({ cursor }: { owner: string; coinType?: string; cursor?: string | null; limit?: number }) {
      calls++
      assert.equal(cursor, undefined)
      return {
        objects: Array.from({ length: 50 }, (_, i) => ({
          objectId: `0x${(i + 1).toString(16).padStart(64, "0")}`,
          balance: "1000",
        })),
        cursor: null,
        hasNextPage: false,
      }
    },
  }
  const client = new AggregatorClient(undefined, SIGNER, grpcClient, Env.Mainnet)
  const coins = await client.getCoins(USDC)
  assert.equal(calls, 1)
  assert.equal(coins.length, 50)
  assert.equal(coins[0].balance, 1000n)
})

test("getCoins supports legacy getCoins pagination without infinite loop on 50 coins", async () => {
  let calls = 0
  const legacyClient = {
    async getCoins() {
      calls++
      return {
        data: Array.from({ length: 50 }, (_, i) => ({
          coinType: USDC,
          coinObjectId: `0x${(i + 1).toString(16).padStart(64, "0")}`,
          balance: "500",
        })),
        nextCursor: null,
        hasNextPage: false,
      }
    },
  }
  const client = new AggregatorClient(undefined, SIGNER, legacyClient, Env.Mainnet)
  const coins = await client.getCoins(USDC)
  assert.equal(calls, 1)
  assert.equal(coins.length, 50)
})

test("CalculateAmountLimitBN handles 20-digit u64 without 1-ULP rounding error and rejects invalid slippage", () => {
  const big = new BN("10000000000000000000") // 1e19 > 2^53
  const exactIn = CalculateAmountLimitBN(big, true, 0.005)
  assert.equal(exactIn.toString(), "9950000000000000000")
  const exactOut = CalculateAmountLimitBN(big, false, 0.005)
  assert.equal(exactOut.toString(), "10050000000000000000")

  // 20-digit u64 max: 18446744073709551615 * 0.995 = 18354510353341003856.925 -> floor = ...856
  const u64Max = new BN("18446744073709551615")
  assert.equal(CalculateAmountLimitBN(u64Max, true, 0.005).toString(), "18354510353341003856")
  // 18446744073709551615 * 1.005 = 18538977794078099373.075 -> ceil = ...374
  assert.equal(CalculateAmountLimitBN(u64Max, false, 0.005).toString(), "18538977794078099374")

  assert.throws(() => CalculateAmountLimitBN(big, true, 1), RangeError)
  assert.throws(() => CalculateAmountLimitBN(big, true, -0.01), RangeError)
})

test("per-call Cetus partner does not override Magma partner in mixed routes and exact-out cleans up unused DEEP fee", async () => {
  const cetusPartner = "0x000000000000000000000000000000000000000000000000000000000000c370"
  const magmaPartner = "0x0000000000000000000000000000000000000000000000000000000000000aa1"
  const client = new AggregatorClient(undefined, SIGNER, {} as any, Env.Mainnet, { magmaPartner })
  const txb = new Transaction()
  const [coinIn] = txb.splitCoins(txb.gas, [1_000_000])
  const deepFee = txb.object("0x0000000000000000000000000000000000000000000000000000000000000999")

  await client.routerSwap({
    txb,
    inputCoin: coinIn,
    byAmountIn: false,
    slippage: 0.01,
    partner: cetusPartner,
    deepbookv3DeepFee: deepFee,
    routers: [
      {
        amountIn: new BN("1000000"),
        amountOut: new BN("500000"),
        initialPrice: new Decimal(1),
        path: [
          {
            id: POOL_A,
            direction: true,
            provider: MAGMA,
            from: SUI,
            target: USDC,
            feeRate: 0.0025,
            amountIn: 1_000_000,
            amountOut: 500_000,
          },
        ],
      },
    ],
  })

  const objInputs = (txb.getData() as any).inputs.map((i: any) => i.UnresolvedObject?.objectId).filter(Boolean)
  assert.ok(objInputs.includes(magmaPartner))
  assert.ok(!objInputs.includes(cetusPartner))
  const cleanupCalls = txb
    .getData()
    .commands.filter((c: any) => c.$kind === "MoveCall" && c.MoveCall.function === "transfer_or_destroy_coin")
  // 1 unused deepFee + 1 outer inputCoin remainder + 1 flash_swap input remainder
  assert.ok(cleanupCalls.length >= 3)
})

test("expectOutputSwap dispatches to MAGMA flash_swap (not hardcoded Cetus) and rejects unsupported providers", async () => {
  const client = new AggregatorClient(undefined, SIGNER, {} as any, Env.Mainnet)
  const txb = new Transaction()
  const [coinIn] = txb.splitCoins(txb.gas, [1_000_000])

  await client.expectOutputSwap(txb, coinIn, [
    {
      amountIn: new BN("1000000"),
      amountOut: new BN("500000"),
      initialPrice: new Decimal(1),
      path: [
        {
          id: POOL_A,
          direction: true,
          provider: MAGMA,
          from: SUI,
          target: USDC,
          feeRate: 0.0025,
          amountIn: 1_000_000,
          amountOut: 500_000,
        },
      ],
    },
  ])

  const moveCalls = txb
    .getData()
    .commands.filter((c: any) => c.$kind === "MoveCall")
    .map((c: any) => `${c.MoveCall.module}::${c.MoveCall.function}`)
  assert.ok(moveCalls.includes("magma_clmm::flash_swap_a2b"))
  assert.ok(moveCalls.includes("magma_clmm::repay_flash_swap_a2b"))
  assert.ok(!moveCalls.some((m) => m.startsWith("cetus::")))

  const txb2 = new Transaction()
  const [coinIn2] = txb2.splitCoins(txb2.gas, [1_000_000])
  await assert.rejects(
    () =>
      client.expectOutputSwap(txb2, coinIn2, [
        {
          amountIn: new BN("1000000"),
          amountOut: new BN("500000"),
          initialPrice: new Decimal(1),
          path: [
            {
              id: POOL_A,
              direction: true,
              provider: MAGMAALMM,
              from: SUI,
              target: USDC,
              feeRate: 0.0025,
              amountIn: 1_000_000,
              amountOut: 500_000,
            },
          ],
        },
      ]),
    /not supported for provider: MAGMAALMM/,
  )
})

test("expectInputSwap splits deepbookv3DeepFee across multiple DeepBookV3 hops", async () => {
  const client = new AggregatorClient(undefined, SIGNER, {} as any, Env.Mainnet)
  const txb = new Transaction()
  const [coinIn] = txb.splitCoins(txb.gas, [2_000_000])
  const deepFee = txb.object("0x0000000000000000000000000000000000000000000000000000000000000999")

  await client.expectInputSwap(
    txb,
    coinIn,
    [
      {
        amountIn: new BN("1000000"),
        amountOut: new BN("500000"),
        initialPrice: new Decimal(1),
        path: [
          {
            id: POOL_A,
            direction: true,
            provider: DEEPBOOKV3,
            from: SUI,
            target: USDC,
            feeRate: 0.001,
            amountIn: 1_000_000,
            amountOut: 500_000,
            extendedDetails: { deepbookv3DeepFee: 100 },
          },
        ],
      },
      {
        amountIn: new BN("1000000"),
        amountOut: new BN("500000"),
        initialPrice: new Decimal(1),
        path: [
          {
            id: POOL_B,
            direction: true,
            provider: DEEPBOOKV3,
            from: SUI,
            target: USDC,
            feeRate: 0.001,
            amountIn: 1_000_000,
            amountOut: 500_000,
            extendedDetails: { deepbookv3DeepFee: 200 },
          },
        ],
      },
    ],
    new BN("900000"),
    undefined,
    deepFee,
  )

  const splitCommands = txb.getData().commands.filter((c: any) => c.$kind === "SplitCoins")
  // 1 initial gas split + 1 router input split + 1 DEEP fee split (final hop receives remainder directly)
  assert.equal(splitCommands.length, 3)
})

test("DeepbookV2.getAccountCap awaits listOwnedObjects and returns existing cap", async () => {
  const capId = "0x000000000000000000000000000000000000000000000000000000000000cafe"
  const grpcClient = {
    async listOwnedObjects() {
      return { objects: [{ objectId: capId }], cursor: null, hasNextPage: false }
    },
  }
  const client = new AggregatorClient(undefined, SIGNER, grpcClient, Env.Mainnet)
  const db2: any = client.newDex(DEEPBOOKV2)
  const found = await db2.getAccountCap(grpcClient, SIGNER)
  assert.equal(found, capId)
})

test("FlowxV3 rounds floating-point feeRate cleanly without BCS error", async () => {
  const client = new AggregatorClient(undefined, SIGNER, {} as any, Env.Mainnet)
  const txb = new Transaction()
  const [coinIn] = txb.splitCoins(txb.gas, [1_000_000])
  const dex = client.newDex(FLOWXV3)
  await dex.swap(client, txb, {
    id: POOL_A,
    direction: true,
    provider: FLOWXV3,
    from: SUI,
    target: USDC,
    feeRate: 0.0029, // 0.0029 * 1e6 === 2899.9999999999995 in IEEE-754!
    amountIn: 1_000_000,
    amountOut: 500_000,
  }, coinIn)
  assert.ok(txb.getData().commands.length >= 2)
})

test("parseRouterResponse handles missing extended_details and preserves darkPoolProof", () => {
  const parsed = parseRouterResponse({
    amount_in: "1000",
    amount_out: "2000",
    routes: [
      {
        amount_in: "1000",
        amount_out: "2000",
        initial_price: "2",
        path: [
          {
            id: POOL_A,
            direction: true,
            provider: "AFTERMATH",
            from: SUI,
            target: USDC,
            fee_rate: 0.001,
            amount_in: 1000,
            amount_out: 2000,
          },
          {
            id: POOL_B,
            direction: true,
            provider: MAGMADARKPOOL,
            from: SUI,
            target: USDC,
            fee_rate: 0,
            amount_in: 1000,
            amount_out: 2000,
            extended_details: { dark_pool_proof: "proof_hex" },
          },
        ],
      },
    ],
  })
  assert.equal(parsed.routes[0].path[0].version, undefined)
  assert.equal(parsed.routes[0].path[1].extendedDetails?.darkPoolProof, "proof_hex")
})

test("AggregatorError is thrown (not native AggregateError) on insufficient balance", async () => {
  const grpcClient = {
    async listCoins() {
      return { objects: [{ objectId: POOL_A, balance: "10" }], cursor: null, hasNextPage: false }
    },
  }
  const client = new AggregatorClient(undefined, SIGNER, grpcClient, Env.Mainnet)
  const txb = new Transaction()
  await assert.rejects(
    () =>
      client.fastRouterSwap({
        txb,
        byAmountIn: true,
        slippage: 0.01,
        routers: [
          {
            amountIn: new BN("1000"),
            amountOut: new BN("500"),
            initialPrice: new Decimal(1),
            path: [
              {
                id: POOL_A,
                direction: true,
                provider: MAGMA,
                from: USDC,
                target: SUI,
                feeRate: 0.0025,
                amountIn: 1000,
                amountOut: 500,
              },
            ],
          },
        ],
      }),
    (err: unknown) =>
      AggregatorError.isAggregatorErrorCode(
        err,
        TransactionErrorCode.InsufficientBalance,
      ),
  )
  assert.ok(TypesErrorCode.InvalidType === "InvalidType")
})

test("compareCoins orders proper prefixes and mixed-case hex addresses deterministically", () => {
  const shortMod = "0x2::mod::USD"
  const longMod = "0x2::mod::USDC"
  assert.equal(compareCoins(shortMod, longMod), false)
  assert.equal(compareCoins(longMod, shortMod), true)
  assert.equal(compareCoins("0xAB::mod::A", "0xab::mod::A"), true)
})

test("expectOutputSwap chains downstream payAmount into upstream hop flash_swap", async () => {
  const client = new AggregatorClient(undefined, SIGNER, {} as any, Env.Mainnet)
  const txb = new Transaction()
  const [coinIn] = txb.splitCoins(txb.gas, [2_000_000])
  const MID = "0x0000000000000000000000000000000000000000000000000000000000000003::mid::MID"

  await client.expectOutputSwap(txb, coinIn, [
    {
      amountIn: new BN("2000000"),
      amountOut: new BN("500000"),
      initialPrice: new Decimal(1),
      path: [
        {
          id: POOL_A,
          direction: true,
          provider: MAGMA,
          from: SUI,
          target: MID,
          feeRate: 0.0025,
          amountIn: 2_000_000,
          amountOut: 1_000_000,
        },
        {
          id: POOL_B,
          direction: true,
          provider: MAGMA,
          from: MID,
          target: USDC,
          feeRate: 0.0025,
          amountIn: 1_000_000,
          amountOut: 500_000,
        },
      ],
    },
  ])

  const flashCalls = txb
    .getData()
    .commands.filter((c: any) => c.$kind === "MoveCall" && c.MoveCall.function === "flash_swap_a2b")
  assert.equal(flashCalls.length, 2)
  // Second flash_swap (upstream hop 0) must receive NestedResult (payAmount from hop 1), not a pure literal
  const upstreamAmountArg = (flashCalls[1] as any).MoveCall.arguments[3]
  assert.equal(upstreamAmountArg.$kind, "NestedResult")
})

test("fastRouterSwap avoids double-consuming DEEP coins when fromCoinType is DEEP and payDeepFeeAmount > 0", async () => {
  const DEEP = "0xdeeb7a4662eec9f2f3def03fb937a663dddaa2e215b8078a284d026b7946c270::deep::DEEP"
  const grpcClient = {
    async listCoins() {
      return {
        objects: [
          { objectId: POOL_A, balance: "600" },
          { objectId: POOL_B, balance: "600" },
        ],
        cursor: null,
        hasNextPage: false,
      }
    },
  }
  const client = new AggregatorClient(undefined, SIGNER, grpcClient, Env.Mainnet)
  const txb = new Transaction()
  await client.fastRouterSwap({
    txb,
    byAmountIn: true,
    slippage: 0.01,
    payDeepFeeAmount: 100,
    routers: [
      {
        amountIn: new BN("1000"),
        amountOut: new BN("500"),
        initialPrice: new Decimal(1),
        path: [
          {
            id: "0x0000000000000000000000000000000000000000000000000000000000000777",
            direction: true,
            provider: DEEPBOOKV3,
            from: DEEP,
            target: USDC,
            feeRate: 0.001,
            amountIn: 1000,
            amountOut: 500,
            extendedDetails: { deepbookv3DeepFee: 100 },
          },
        ],
      },
    ],
  })
  // Should only merge the two DEEP coins ONCE (never re-merging already consumed coins)
  const mergeCommands = txb.getData().commands.filter((c: any) => c.$kind === "MergeCoins")
  assert.equal(mergeCommands.length, 1)
})

test("publishedAtV4 and publishedAtV5 return testnet package on Env.Testnet", () => {
  const testnetClient = new AggregatorClient(undefined, SIGNER, {} as any, Env.Testnet)
  const mainnetClient = new AggregatorClient(undefined, SIGNER, {} as any, Env.Mainnet)
  assert.equal(
    testnetClient.publishedAtV4(),
    "0x037de9a705969d5a3c430e8ffa27eb1e1876e21af1d2b3b484db95966d77bd14",
  )
  assert.equal(
    testnetClient.publishedAtV5(),
    "0x037de9a705969d5a3c430e8ffa27eb1e1876e21af1d2b3b484db95966d77bd14",
  )
  assert.notEqual(testnetClient.publishedAtV5(), mainnetClient.publishedAtV5())
})

test("getCoins normalizes coinType cache keys across short and padded forms", async () => {
  let calls = 0
  const grpcClient = {
    async listCoins() {
      calls++
      return {
        objects: [{ objectId: POOL_A, balance: "5000" }],
        cursor: null,
        hasNextPage: false,
      }
    },
  }
  const client = new AggregatorClient(undefined, SIGNER, grpcClient, Env.Mainnet)
  await client.getCoins("0x2::sui::SUI", true)
  const cached = await client.getCoins(SUI, false)
  assert.equal(calls, 1)
  assert.equal(cached.length, 1)
})

test("processEndpoint trims trailing slashes and trailing /find_routes", () => {
  assert.equal(
    processEndpoint("https://app.magmafinance.io/api/router/"),
    "https://app.magmafinance.io/api/router",
  )
  assert.equal(
    processEndpoint("https://app.magmafinance.io/api/router/find_routes/"),
    "https://app.magmafinance.io/api/router",
  )
  assert.equal(
    processEndpoint("https://app.magmafinance.io/find_routes/api/find_routes"),
    "https://app.magmafinance.io/find_routes/api",
  )
})

test("DeepbookV2 swap throws clear error when signer is empty", async () => {
  const client = new AggregatorClient(undefined, "", {} as any, Env.Mainnet)
  const txb = new Transaction()
  const [coinIn] = txb.splitCoins(txb.gas, [1000])
  await assert.rejects(
    () =>
      client.expectInputSwap(
        txb,
        coinIn,
        [
          {
            amountIn: new BN("1000"),
            amountOut: new BN("500"),
            initialPrice: new Decimal(1),
            path: [
              {
                id: POOL_A,
                direction: true,
                provider: DEEPBOOKV2,
                from: SUI,
                target: USDC,
                feeRate: 0.001,
                amountIn: 1000,
                amountOut: 500,
              },
            ],
          },
        ],
        new BN("400"),
      ),
    /Signer is required for DeepbookV2 swaps/,
  )
})

test("expectInputSwap passes remaining deepbookv3DeepFee directly to final DEEPBOOKV3 hop", async () => {
  const client = new AggregatorClient(undefined, SIGNER, {} as any, Env.Mainnet)
  const txb = new Transaction()
  const [coinIn] = txb.splitCoins(txb.gas, [2000])
  const [deepFee] = txb.splitCoins(txb.gas, [500])
  const MID = "0x0000000000000000000000000000000000000000000000000000000000000003::mid::MID"

  await client.expectInputSwap(
    txb,
    coinIn,
    [
      {
        amountIn: new BN("2000"),
        amountOut: new BN("900"),
        initialPrice: new Decimal(1),
        path: [
          {
            id: POOL_A,
            direction: true,
            provider: DEEPBOOKV3,
            from: SUI,
            target: MID,
            feeRate: 0.001,
            amountIn: 2000,
            amountOut: 1000,
            extendedDetails: { deepbookv3DeepFee: 100 },
          },
          {
            id: POOL_B,
            direction: true,
            provider: DEEPBOOKV3,
            from: MID,
            target: USDC,
            feeRate: 0.001,
            amountIn: 1000,
            amountOut: 900,
            extendedDetails: { deepbookv3DeepFee: 150 },
          },
        ],
      },
    ],
    new BN("800"),
    undefined,
    deepFee,
  )

  const commands = txb.getData().commands
  const deepCalls = commands.filter(
    (c: any) => c.$kind === "MoveCall" && c.MoveCall.module === "deepbookv3",
  )
  assert.equal(deepCalls.length, 2)
  // Second hop receives the remaining deepFee coin directly, so no extra transfer_or_destroy_coin for DEEP
  const cleanupCalls = commands.filter(
    (c: any) => c.$kind === "MoveCall" && c.MoveCall.function === "transfer_or_destroy_coin",
  )
  assert.equal(cleanupCalls.length, 1) // only inputCoin cleanup
})

test("getRouterResult handles non-JSON and JSON null HTTP 200 responses gracefully", async () => {
  const originalFetch = globalThis.fetch
  globalThis.fetch = (async () =>
    new Response("<html>gateway error</html>", {
      status: 200,
      headers: { "content-type": "text/html" },
    })) as any
  try {
    const res = await getRouterResult("https://example.com/api/router", {
      from: SUI,
      target: USDC,
      amount: new BN("1000"),
      byAmountIn: true,
    })
    assert.ok(res?.error)
    assert.match(res.error.msg, /Invalid JSON/)

    globalThis.fetch = (async () =>
      new Response("null", {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as any
    const nullRes = await getRouterResult("https://example.com/api/router", {
      from: SUI,
      target: USDC,
      amount: new BN("1000"),
      byAmountIn: true,
    })
    assert.ok(nullRes?.error)
    assert.equal(nullRes.routes.length, 0)
  } finally {
    globalThis.fetch = originalFetch
  }
})

test("parseRouterResponse accepts camelCase extended_details from magma_backend", () => {
  const parsed = parseRouterResponse({
    amount_in: "1000",
    amount_out: "500",
    routes: [
      {
        amount_in: "1000",
        amount_out: "500",
        initial_price: "0.5",
        path: [
          {
            id: POOL_A,
            direction: true,
            provider: DEEPBOOKV3,
            from: SUI,
            target: USDC,
            fee_rate: 0.001,
            amount_in: "1000",
            amount_out: "500",
            extended_details: {
              afterSqrtPrice: "12345",
              deepbookv3DeepFee: 42,
            },
          },
        ],
      },
    ],
  })
  assert.equal(parsed.totalDeepFee, 42)
  assert.equal(parsed.routes[0].path[0].extendedDetails?.afterSqrtPrice, "12345")
  assert.equal(parsed.routes[0].path[0].extendedDetails?.deepbookv3DeepFee, 42)
  assert.equal(typeof parsed.routes[0].path[0].feeRate, "number")

  const aftermathParsed = parseRouterResponse({
    amount_in: "1000",
    amount_out: "500",
    routes: [
      {
        amount_in: "1000",
        amount_out: "500",
        initial_price: "0.5",
        path: [
          {
            id: POOL_A,
            direction: true,
            provider: AFTERMATH,
            from: SUI,
            target: USDC,
            fee_rate: "0.0025",
            amount_in: "1000",
            amount_out: "500",
            extended_details: { aftermathPoolFlatness: 0 },
          },
        ],
      },
    ],
  })
  assert.equal(aftermathParsed.routes[0].path[0].version, "v2")
  assert.equal(aftermathParsed.routes[0].path[0].feeRate, 0.0025)

  const missingFeeParsed = parseRouterResponse({
    amount_in: "1000",
    amount_out: "500",
    routes: [
      {
        amount_in: "1000",
        amount_out: "500",
        initial_price: "0.5",
        path: [
          {
            id: POOL_A,
            direction: true,
            provider: MAGMA,
            from: SUI,
            target: USDC,
            amount_in: "1000",
            amount_out: "500",
          },
        ],
      },
    ],
  })
  assert.equal(missingFeeParsed.routes[0].path[0].feeRate, 0)
})

test("getRouterResult classifies magma_backend HTTP 400 liquidity error and HTTP 404 no route", async () => {
  const originalFetch = globalThis.fetch
  try {
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ code: 400, msg: "liquidity is not enough", data: "None" }), {
        status: 400,
        headers: { "content-type": "application/json" },
      })) as any
    const liqRes = await getRouterResult("https://example.com/api/router", {
      from: SUI,
      target: USDC,
      amount: new BN("1000"),
      byAmountIn: true,
    })
    assert.equal(liqRes?.insufficientLiquidity, true)
    assert.equal(liqRes?.error?.code, AggregatorServerErrorCode.InsufficientLiquidity)

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ code: 404, msg: "No route found", data: "None" }), {
        status: 404,
        headers: { "content-type": "application/json" },
      })) as any
    const noRouteRes = await getRouterResult("https://example.com/api/router", {
      from: SUI,
      target: USDC,
      amount: new BN("1000"),
      byAmountIn: true,
    })
    assert.equal(noRouteRes?.insufficientLiquidity, false)
    assert.equal(noRouteRes?.error?.code, AggregatorServerErrorCode.NoRouter)
  } finally {
    globalThis.fetch = originalFetch
  }
})
