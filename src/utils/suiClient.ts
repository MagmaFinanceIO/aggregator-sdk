import { SuiGrpcClient } from "@mysten/sui/grpc"
import type { Signer } from "@mysten/sui/cryptography"
import type { Transaction } from "@mysten/sui/transactions"
import { Env } from ".."
import { CoinAsset } from "../types/sui"
import { extractStructTagFromType } from "./contracts"

export const MAINNET_GRPC_URL = "https://fullnode.mainnet.sui.io:443"
export const TESTNET_GRPC_URL = "https://fullnode.testnet.sui.io:443"

/**
 * Accepts either @mysten/sui v2 `SuiGrpcClient` (recommended) or a legacy
 * JSON-RPC `SuiClient` / compatible adapter.
 */
export type AggregatorSuiClient =
  | SuiGrpcClient
  | {
      listCoins?: (input: {
        owner: string
        coinType?: string
        cursor?: string | null
        limit?: number
      }) => Promise<{
        objects: Array<{ objectId: string; balance: string; type?: string }>
        cursor: string | null
        hasNextPage: boolean
      }>
      getCoins?: (input: {
        owner: string
        coinType?: string | null
        cursor?: string | null
        limit?: number | null
      }) => Promise<{
        data: Array<{ coinType: string; coinObjectId: string; balance: string }>
        nextCursor?: string | null
        hasNextPage?: boolean
      }>
      listOwnedObjects?: (input: {
        owner: string
        type?: string
        cursor?: string | null
        limit?: number
      }) => Promise<{
        objects: Array<{ objectId: string }>
        cursor: string | null
        hasNextPage: boolean
      }>
      getOwnedObjects?: (input: any) => Promise<any>
      getCoinMetadata?: (input: { coinType: string }) => Promise<any>
      simulateTransaction?: (input: any) => Promise<any>
      devInspectTransactionBlock?: (input: any) => Promise<any>
      signAndExecuteTransaction?: (input: any) => Promise<any>
    }

export function createDefaultSuiClient(env: Env): SuiGrpcClient {
  const isTestnet = env === Env.Testnet
  return new SuiGrpcClient({
    network: isTestnet ? "testnet" : "mainnet",
    baseUrl: isTestnet ? TESTNET_GRPC_URL : MAINNET_GRPC_URL,
  })
}

function isGrpcLikeClient(client: AggregatorSuiClient): client is SuiGrpcClient {
  return typeof (client as any).listCoins === "function"
}

export async function fetchAllCoins(
  client: AggregatorSuiClient,
  owner: string,
  coinType: string,
  maxPages: number = 100,
): Promise<CoinAsset[]> {
  const allCoins: CoinAsset[] = []
  let cursor: string | null | undefined = null
  const limit = 50
  const normalizedFallbackType = extractStructTagFromType(coinType).source_address

  for (let page = 0; page < maxPages; page++) {
    if (isGrpcLikeClient(client)) {
      const res = await client.listCoins({
        owner,
        coinType,
        cursor: cursor ?? undefined,
        limit,
      })
      for (const coin of res.objects ?? []) {
        allCoins.push({
          coinAddress: normalizedFallbackType,
          coinObjectId: coin.objectId,
          balance: BigInt(coin.balance),
        })
      }
      if (!res.hasNextPage || !res.cursor) {
        break
      }
      cursor = res.cursor
    } else if (typeof (client as any).getCoins === "function") {
      const res: any = await (client as any).getCoins({
        owner,
        coinType,
        cursor,
        limit,
      })
      for (const coin of res.data ?? []) {
        allCoins.push({
          coinAddress: extractStructTagFromType(coin.coinType).source_address,
          coinObjectId: coin.coinObjectId,
          balance: BigInt(coin.balance),
        })
      }
      if (res.hasNextPage === false || !res.nextCursor || res.nextCursor === cursor) {
        break
      }
      cursor = res.nextCursor
    } else {
      throw new Error(
        "Provided Sui client supports neither listCoins (SuiGrpcClient) nor getCoins.",
      )
    }
  }

  return allCoins
}

export async function findFirstOwnedObjectByType(
  client: AggregatorSuiClient,
  owner: string,
  structType: string,
  maxPages: number = 50,
): Promise<string | null> {
  let cursor: string | null | undefined = null
  const limit = 50

  for (let page = 0; page < maxPages; page++) {
    if (typeof (client as any).listOwnedObjects === "function") {
      const res: any = await (client as any).listOwnedObjects({
        owner,
        type: structType,
        cursor: cursor ?? undefined,
        limit,
      })
      if (Array.isArray(res.objects) && res.objects.length > 0) {
        return res.objects[0].objectId
      }
      if (!res.hasNextPage || !res.cursor) {
        break
      }
      cursor = res.cursor
    } else if (typeof (client as any).getOwnedObjects === "function") {
      const res = await (client as any).getOwnedObjects({
        owner,
        cursor,
        limit,
        filter: { StructType: structType },
      })
      if (Array.isArray(res?.data)) {
        for (const entry of res.data) {
          const objectId = entry?.data?.objectId
          if (objectId) return objectId
        }
      }
      if (res?.hasNextPage === false || !res?.nextCursor || res.nextCursor === cursor) {
        break
      }
      cursor = res.nextCursor
    } else {
      throw new Error(
        "Provided Sui client supports neither listOwnedObjects nor getOwnedObjects.",
      )
    }
  }

  return null
}

export async function getCoinDecimals(
  client: AggregatorSuiClient,
  coinType: string,
): Promise<number | null> {
  if (typeof (client as any).getCoinMetadata !== "function") {
    return null
  }
  const res = await (client as any).getCoinMetadata({ coinType })
  if (res == null) return null
  // Sui v2 gRPC returns { coinMetadata: { decimals, ... } }, legacy v1 returns { decimals, ... }
  const decimals = res.coinMetadata?.decimals ?? res.decimals
  return typeof decimals === "number" ? decimals : null
}

export async function simulateTransactionCompat(
  client: AggregatorSuiClient,
  txb: Transaction,
  sender: string,
): Promise<any> {
  if (typeof (client as any).simulateTransaction === "function") {
    if (sender) {
      txb.setSenderIfNotSet(sender)
    }
    return (client as any).simulateTransaction({
      transaction: txb,
      checksEnabled: false,
      include: {
        effects: true,
        events: true,
        commandResults: true,
      },
    })
  }
  if (typeof (client as any).devInspectTransactionBlock === "function") {
    return (client as any).devInspectTransactionBlock({
      transactionBlock: txb,
      sender,
    })
  }
  throw new Error(
    "Provided Sui client supports neither simulateTransaction nor devInspectTransactionBlock.",
  )
}

export async function signAndExecuteTransactionCompat(
  client: AggregatorSuiClient,
  txb: Transaction,
  signer: Signer,
  includeDetails: boolean,
): Promise<any> {
  if (typeof (client as any).signAndExecuteTransaction !== "function") {
    throw new Error("Provided Sui client does not support signAndExecuteTransaction.")
  }
  if (isGrpcLikeClient(client)) {
    return (client as any).signAndExecuteTransaction({
      transaction: txb,
      signer,
      ...(includeDetails
        ? {
            include: {
              effects: true,
              events: true,
              transaction: true,
              balanceChanges: true,
            },
          }
        : {}),
    })
  }
  return (client as any).signAndExecuteTransaction({
    transaction: txb,
    signer,
    ...(includeDetails
      ? {
          options: {
            showEffects: true,
            showEvents: true,
            showInput: true,
            showBalanceChanges: true,
          },
        }
      : {}),
  })
}
