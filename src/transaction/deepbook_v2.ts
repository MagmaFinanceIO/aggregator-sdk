import {
  Transaction,
  TransactionObjectArgument,
} from "@mysten/sui/transactions"
import { AggregatorClient, CLOCK_ADDRESS, Dex, Env, Path } from ".."
import {
  AggregatorSuiClient,
  findFirstOwnedObjectByType,
} from "../utils/suiClient"

const DEEPBOOK_PACKAGE_ID =
  "0x000000000000000000000000000000000000000000000000000000000000dee9"
const DEEPBOOK_ACCOUNT_CAP_TYPE = `${DEEPBOOK_PACKAGE_ID}::custodian_v2::AccountCap`

type GetOrCreateAccountCapResult = {
  accountCap: TransactionObjectArgument
  isCreate: boolean
}

export class DeepbookV2 implements Dex {
  constructor(env: Env) {
    if (env !== Env.Mainnet) {
      throw new Error("DeepbookV2 only supported on mainnet")
    }
  }

  async getAccountCap(
    client: AggregatorSuiClient,
    owner: string,
  ): Promise<string | null> {
    return findFirstOwnedObjectByType(client, owner, DEEPBOOK_ACCOUNT_CAP_TYPE)
  }

  async getOrCreateAccountCap(
    txb: Transaction,
    client: AggregatorSuiClient,
    owner: string,
  ): Promise<GetOrCreateAccountCapResult> {
    const accountCapStr = await this.getAccountCap(client, owner)
    if (accountCapStr !== null) {
      return {
        accountCap: txb.object(accountCapStr),
        isCreate: false,
      }
    }

    const accountCap = txb.moveCall({
      target: `${DEEPBOOK_PACKAGE_ID}::clob_v2::create_account`,
      typeArguments: [],
      arguments: [],
    })

    return {
      accountCap,
      isCreate: true,
    }
  }

  async swap(
    client: AggregatorClient,
    txb: Transaction,
    path: Path,
    inputCoin: TransactionObjectArgument,
  ): Promise<TransactionObjectArgument> {
    if (!client.signer) {
      throw new Error("Signer is required for DeepbookV2 swaps")
    }

    const { direction, from, target } = path

    const [func, coinAType, coinBType] = direction
      ? ["swap_a2b", from, target]
      : ["swap_b2a", target, from]

    const accountCapRes = await this.getOrCreateAccountCap(
      txb,
      client.client,
      client.signer,
    )

    const args = [
      txb.object(path.id),
      inputCoin,
      accountCapRes.accountCap,
      txb.object(CLOCK_ADDRESS),
    ]

    const res = txb.moveCall({
      target: `${client.publishedAt()}::deepbook::${func}`,
      typeArguments: [coinAType, coinBType],
      arguments: args,
    }) as TransactionObjectArgument

    if (accountCapRes.isCreate) {
      txb.transferObjects([accountCapRes.accountCap], client.signer)
    }

    return res
  }
}
