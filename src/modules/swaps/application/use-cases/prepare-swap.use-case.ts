import { SwapValidationError } from '../../domain/errors/swap-validation.error';
import { IntentsTopUpStatus, WALLET_FUNDING, WalletFundingPort } from '../ports/wallet-funding.port';
import {
    BadGatewayException,
    BadRequestException,
    ForbiddenException,
    Inject,
    Injectable,
    NotFoundException,
    ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ProductEventsService } from '../../../../api/product-events/product-events.service';
import { ApprovedPreparePackage } from '../../domain/models/approved-prepare-package';
import { INTENTS_FUNDING_VERSION, SwapQuoteCommand } from '../../domain/models/swap-quote-request';
import { SwapRequestValidationService } from '../../domain/services/swap-request-validation.service';
import { ASSET_REGISTRY_PORT, AssetRegistryPort } from '../ports/asset-registry.port';
import { QUOTE_PROVIDERS, QuoteProviderPort } from '../ports/quote-provider.port';
import { PreparePackageBuilder } from '../services/prepare-package.builder';
import { SwapQuoteSelectionPolicy } from '../policies/swap-quote-selection.policy';
import { SwapSlippagePolicy } from '../policies/swap-slippage.policy';
import { SWAP_EXECUTION_STORE, SwapExecutionStorePort } from '../ports/swap-execution-store.port';
import { SWAP_WALLET_AUTHORIZATION, SwapWalletAuthorizationPort } from '../ports/swap-wallet-authorization.port';
import type { AuthenticatedUser } from '../../../../api/auth/types';

@Injectable()
export class PrepareSwapUseCase {
    private readonly validationService = new SwapRequestValidationService();
    private readonly quoteSelectionPolicy = new SwapQuoteSelectionPolicy();
    private readonly slippagePolicy = new SwapSlippagePolicy();
    private readonly preparePackageBuilder = new PreparePackageBuilder();

    constructor(
        @Inject(ASSET_REGISTRY_PORT)
        private readonly assetRegistry: AssetRegistryPort,
        @Inject(QUOTE_PROVIDERS)
        private readonly quoteProviders: QuoteProviderPort[],
        private readonly configService: ConfigService,
        private readonly productEvents: ProductEventsService,
        @Inject(SWAP_EXECUTION_STORE)
        private readonly executionStore: SwapExecutionStorePort,
        @Inject(SWAP_WALLET_AUTHORIZATION)
        private readonly walletAuthorization: SwapWalletAuthorizationPort,
        @Inject(WALLET_FUNDING) private readonly funding: WalletFundingPort,
    ) {}

    async execute(command: SwapQuoteCommand, actor: AuthenticatedUser): Promise<ApprovedPreparePackage> {
        this.validationService.validate(command, { maxSlippageBps: this.getMaxSlippageBps() });
        if (!(await this.walletAuthorization.isOwnedByUser(actor.id, command.signerId, command.authMethod))) {
            await this.productEvents.recordBestEffort({
                eventName: 'swap.quote',
                source: 'backend',
                status: 'failed',
                reasonCode: 'wallet_not_authorized',
                userId: actor.id,
                sessionId: actor.sessionId,
                metadata: this.swapMetadata(command),
            });
            throw new ForbiddenException({
                code: 'SWAP_WALLET_NOT_AUTHORIZED',
                message: 'Swap preparation requires an active wallet owned by the authenticated user',
            });
        }

        const [originAsset, destinationAsset] = await Promise.all([
            this.assetRegistry.findById(command.originAsset),
            this.assetRegistry.findById(command.destinationAsset),
        ]);

        this.validationService.assertAssetSupported(command.originAsset, originAsset);
        this.validationService.assertAssetSupported(command.destinationAsset, destinationAsset);
        this.validationService.assertExternalRecipientSupported(command, destinationAsset!);

        await this.productEvents.recordBestEffort({
            eventName: 'swap.quote',
            source: 'backend',
            status: 'attempted',
            metadata: this.swapMetadata(command),
        });

        const quotes = await this.collectQuotes(command);

        if (!quotes.length) {
            await this.productEvents.recordBestEffort({
                eventName: 'swap.quote',
                source: 'backend',
                status: 'failed',
                reasonCode: 'providers_unavailable',
                metadata: this.swapMetadata(command),
            });
            throw new ServiceUnavailableException('All quote providers are temporarily unavailable');
        }

        const allowedModes =
            command.depositType === 'ORIGIN_CHAIN'
                ? (['deposit_address'] as const)
                : command.depositType === 'INTENTS' || command.depositType === 'CONFIDENTIAL_INTENTS'
                  ? (['intent_sign'] as const)
                  : undefined;
        const bestQuote = this.quoteSelectionPolicy.selectBestExecutableQuote(quotes, command.swapType, allowedModes);
        this.slippagePolicy.assertWithinTolerance(
            bestQuote,
            originAsset!,
            destinationAsset!,
            command.slippageTolerance,
        );

        const packageResult = this.preparePackageBuilder.build(command, bestQuote);
        if (packageResult.executionPackage.mode === 'deposit_address' && command.sourceAssetId) {
            const funding = await this.funding.prepare(
                { ...command, amount: bestQuote.amountIn },
                originAsset!,
                packageResult.executionPackage,
            );
            packageResult.executionPackage.payload.funding = funding;
            if (funding.expiresAt && Date.parse(funding.expiresAt) < Date.parse(packageResult.quoteExpiration))
                packageResult.quoteExpiration = funding.expiresAt;
        }
        if (
            packageResult.executionPackage.mode === 'intent_sign' &&
            command.depositType === 'INTENTS' &&
            command.intentsFundingVersion === INTENTS_FUNDING_VERSION &&
            command.authMethod === 'near' &&
            command.sourceAssetId &&
            originAsset!.blockchain === 'near'
        ) {
            // NEAR-chain origins are quoted from the Intents balance; tell the wallet how much it must deposit first.
            packageResult.executionPackage.payload.intentsFunding = await this.funding.prepareIntentsFunding(
                { ...command, amount: bestQuote.amountIn },
                originAsset!,
            );
        }
        const expiresAt = new Date(packageResult.quoteExpiration);
        if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
            throw new BadGatewayException({
                code: 'INVALID_SWAP_QUOTE_EXPIRATION',
                message: 'Selected swap quote has an invalid or expired execution deadline',
            });
        }
        if (['intent_sign', 'deposit_address'].includes(packageResult.executionPackage.mode)) {
            const preparation = await this.executionStore.createPreparation({
                providerId: packageResult.providerId,
                executionMode: packageResult.executionPackage.mode,
                userAddress: this.normalizeAddress(packageResult.signerId),
                userChainType: packageResult.authMethod,
                executionPayload: packageResult.executionPackage.payload,
                expiresAt,
                userId: actor.id,
                historyData: {
                    sourceAssetId: command.sourceAssetId ?? command.originAsset,
                    destinationAssetId: command.destinationAsset,
                    sourceSymbol: originAsset!.symbol,
                    destinationSymbol: destinationAsset!.symbol,
                    sourceDecimals: originAsset!.decimals,
                    destinationDecimals: destinationAsset!.decimals,
                    amountIn: bestQuote.amountIn,
                    amountOut: bestQuote.amountOut,
                    network: command.network ?? originAsset!.blockchain,
                    destinationNetwork: destinationAsset!.blockchain,
                    recipient: command.recipient ?? command.signerId,
                },
            });
            packageResult.executionPackage = {
                ...packageResult.executionPackage,
                payload: {
                    ...packageResult.executionPackage.payload,
                    preparationId: preparation.id,
                },
            };
        }
        await this.productEvents.recordBestEffort({
            eventName: 'swap.quote',
            source: 'backend',
            status: 'succeeded',
            metadata: {
                ...this.swapMetadata(command),
                providerId: bestQuote.providerId,
                executionMode: bestQuote.executionMode,
            },
        });

        return packageResult;
    }

    private async collectQuotes(command: SwapQuoteCommand) {
        const providers = this.quoteProviders.filter(
            (provider) =>
                (!command.providerId || provider.providerId === command.providerId) &&
                (!this.validationService.isExternalRecipient(command) || provider.supportsExternalRecipient),
        );
        const settled = await Promise.allSettled(providers.map((provider) => provider.requestQuotes(command)));

        if (!settled.some((result) => result.status === 'fulfilled')) {
            const rejected = settled.find(
                (result) => result.status === 'rejected' && result.reason instanceof BadRequestException,
            );
            if (rejected?.status === 'rejected') throw rejected.reason;
            return [];
        }
        const quotes = settled
            .filter(
                (result): result is PromiseFulfilledResult<Awaited<ReturnType<QuoteProviderPort['requestQuotes']>>> => {
                    return result.status === 'fulfilled';
                },
            )
            .flatMap((result) => result.value);
        if (!quotes.length)
            throw new SwapValidationError(
                'INSUFFICIENT_LIQUIDITY',
                'No route is available for this amount. Try a smaller amount or another token.',
            );
        return quotes;
    }

    getMaxSlippageBps(): number {
        const configured = Number(this.configService.get('SWAP_MAX_SLIPPAGE_BPS') || 1000);
        return Number.isFinite(configured) && configured > 0 ? configured : 1000;
    }

    async checkIntentsFundingEligibility(
        userId: string,
        account: string,
        nearSignerPublicKey: string,
    ): Promise<boolean> {
        if (!(await this.walletAuthorization.isOwnedByUser(userId, account, 'near'))) {
            throw new ForbiddenException({
                code: 'SWAP_WALLET_NOT_AUTHORIZED',
                message: 'Intents funding eligibility requires an active wallet owned by the authenticated user',
            });
        }

        return this.funding.hasIntentsSigningKey(account, nearSignerPublicKey);
    }

    async checkIntentsTopUp(id: string, userId: string, transactionHash: string): Promise<IntentsTopUpStatus> {
        const preparation = await this.executionStore.findPreparation(id);
        if (preparation?.userId !== userId || preparation.userChainType !== 'near' || !preparation.createdAt)
            throw new NotFoundException('NEAR Intents top-up not found.');
        const funding = preparation.executionPayload.intentsFunding;
        if (
            !funding ||
            typeof funding !== 'object' ||
            !('version' in funding) ||
            funding.version !== INTENTS_FUNDING_VERSION ||
            !('tokenContract' in funding) ||
            typeof funding.tokenContract !== 'string' ||
            !('required' in funding) ||
            typeof funding.required !== 'string' ||
            !/^[1-9]\d*$/.test(funding.required) ||
            !('deposit' in funding) ||
            !funding.deposit ||
            typeof funding.deposit !== 'object' ||
            !('amount' in funding.deposit) ||
            typeof funding.deposit.amount !== 'string'
        )
            throw new NotFoundException('NEAR Intents top-up not found.');
        return this.funding.checkIntentsTopUp({
            account: preparation.userAddress,
            tokenContract: funding.tokenContract,
            required: funding.required,
            amount: funding.deposit.amount,
            createdAt: preparation.createdAt,
            transactionHash,
        });
    }

    private swapMetadata(command: SwapQuoteCommand): Record<string, unknown> {
        return {
            requestedProviderId: command.providerId,
            originAsset: command.originAsset,
            destinationAsset: command.destinationAsset,
            swapType: command.swapType,
            authMethod: command.authMethod,
            slippageTolerance: command.slippageTolerance,
        };
    }

    private normalizeAddress(address: string): string {
        return address.startsWith('0x') ? address.trim().toLowerCase() : address.trim();
    }
}
