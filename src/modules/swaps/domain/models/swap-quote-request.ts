export type SwapAuthMethod = 'evm' | 'near' | 'ton' | 'solana' | 'bitcoin';

export type SwapType = 'EXACT_INPUT' | 'EXACT_OUTPUT';

export type SwapAccountType = 'ORIGIN_CHAIN' | 'INTENTS' | 'CONFIDENTIAL_INTENTS';

export const INTENTS_FUNDING_VERSION = '1.0.0';
export const NEAR_INTENTS_SIGNING_KEY_PATTERN = /^ed25519:[1-9A-HJ-NP-Za-km-z]{32,44}$/;

export type SwapQuoteCommand = {
    providerId?: 'one-click' | 'solver-relay';
    sourceAssetId?: string;
    network?: string;
    originAsset: string;
    destinationAsset: string;
    amount: string;
    swapType: SwapType;
    slippageTolerance: number;
    deadline: string;
    signerId: string;
    recipient: string;
    destinationMemo?: string;
    recipientType: 'DESTINATION_CHAIN' | 'INTENTS' | 'CONFIDENTIAL_INTENTS';
    depositType?: SwapAccountType;
    refundType?: SwapAccountType;
    intentsFundingVersion?: typeof INTENTS_FUNDING_VERSION;
    nearSignerPublicKey?: string;
    authMethod: SwapAuthMethod;
    minDeadlineMs?: number;
};
