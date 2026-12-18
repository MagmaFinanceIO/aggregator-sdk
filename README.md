# Install

The SDK is published to npm registry. To use the SDK in your project:

```sh
npm install @magmaprotocol/aggregator-sdk @mysten/sui
```

Requires `@mysten/sui` `^2.16.3` (defaults to `SuiGrpcClient`).

# Usage

## 1. Init client with default Sui v2 gRPC client

```typescript
import BN from "bn.js"
import { Transaction } from "@mysten/sui/transactions"
import { AggregatorClient, Env } from "@magmaprotocol/aggregator-sdk"

const client = new AggregatorClient(
  undefined,
  signerAddress,
  undefined,
  Env.Mainnet,
)
```

## 2. Get best router swap result from aggregator service

```typescript
const amount = new BN(1_000_000)
const from = "0x2::sui::SUI"
const target =
  "0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC"

const routerRes = await client.findRouters({
  from,
  target,
  amount,
  byAmountIn: true, // true means fix input amount, false means fix output amount
})
```

## 3. Simulate and execute fast swap

```typescript
const routerTx = new Transaction()

if (routerRes != null && routerRes.routes.length > 0) {
  await client.fastRouterSwap({
    routers: routerRes.routes,
    byAmountIn: true,
    txb: routerTx,
    slippage: 0.01,
    isMergeTragetCoin: true,
    refreshAllCoins: true,
  })

  const simResult = await client.devInspectTransactionBlock(routerTx)
  const ok =
    simResult?.$kind === "Transaction" &&
    simResult.Transaction?.effects?.status?.success === true

  if (ok) {
    const execResult = await client.signAndExecuteTransaction(routerTx, keypair)
    console.log("execResult", execResult)
  }
}
```

## 4. Build PTB and return target coin

```typescript
const routerTx = new Transaction()

if (routerRes != null && routerRes.routes.length > 0) {
  const targetCoin = await client.routerSwap({
    routers: routerRes.routes,
    byAmountIn: true,
    txb: routerTx,
    inputCoin,
    slippage: 0.01,
  })

  // You can compose targetCoin in further PTB commands, or transfer/destroy it:
  client.transferOrDestoryCoin(routerTx, targetCoin, target)

  const simResult = await client.devInspectTransactionBlock(routerTx)
  if (simResult?.$kind === "Transaction") {
    const execResult = await client.signAndExecuteTransaction(routerTx, keypair)
    console.log("execResult", execResult)
  }
}
```
