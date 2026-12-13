import type { INTENTS_FUNDING_VERSION, SwapQuoteCommand } from '../../domain/models/swap-quote-request';
import type { AssetRegistryEntry } from '../../domain/models/asset-registry-entry';
import type { SwapExecutionPackage } from '../../domain/models/swap-quote';

export type WalletFunding = {
    version: '1.0.0';
    kind:
        | 'near-native'
        | 'near-token'
        | 'evm-native'
        | 'evm-token'
        | 'ton-native'
        | 'ton-token'
        | 'solana-native'
        | 'solana-token'
        | 'bitcoin-native';
    network: string;
    assetId: string;
    executionAssetId: string;
    sender: string;
    destination: string;
    amount: string;
    expiresAt?: string;
    blockhash?: string;
    lastValidBlockHeight?: number;
    tokenDecimals?: number;
    feeRate?: number;
    tokenContract?: string;
    depositMemo?: string;
    storageDeposit?: string;
    jettonWallet?: string;
};
export const NEAR_INTENTS_CONTRACT = 'intents.near';

export type IntentsDepositAction = {
    methodName: 'storage_deposit' | 'near_deposit' | 'ft_transfer_call';
    args: Record<string, string | boolean>;
    gas: string;
    deposit: string;
};

/**
 * NEAR-chain origins are quoted from the user's NEAR Intents balance. When that balance
 * is short, `deposit` is the one wallet transaction that tops it up before the swap intent.
 */
export type IntentsFunding = {
    version: typeof INTENTS_FUNDING_VERSION;
    network: 'near:mainnet';
    assetId: string;
    executionAssetId: string;
    account: string;
    intentsContract: typeof NEAR_INTENTS_CONTRACT;
    tokenContract: string;
    signerPublicKey: string;
    required: string;
    intentsBalance: string;
    deposit?: {
        kind: 'near-native-wrap' | 'near-token';
        tokenContract: string;
        amount: string;
        actions: IntentsDepositAction[];
    };
};

export type IntentsTopUpStatus = 'PENDING' | 'CREDITED' | 'FINAL_WITHOUT_CREDIT';

export interface WalletFundingPort {
    nativeMaximum(network: string, account: string): Promise<string>;
    prepare(
        command: SwapQuoteCommand,
        asset: AssetRegistryEntry,
        execution: SwapExecutionPackage,
    ): Promise<WalletFunding>;
    hasIntentsSigningKey(account: string, publicKey: string): Promise<boolean>;
    prepareIntentsFunding(command: SwapQuoteCommand, asset: AssetRegistryEntry): Promise<IntentsFunding>;
    checkIntentsTopUp(input: {
        account: string;
        tokenContract: string;
        required: string;
        amount: string;
        createdAt: Date;
        transactionHash: string;
    }): Promise<IntentsTopUpStatus>;
}
export const WALLET_FUNDING = Symbol('WALLET_FUNDING');
