import { ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PrepareSwapUseCase } from './prepare-swap.use-case';
import { AssetRegistryPort } from '../ports/asset-registry.port';
import { QuoteProviderPort } from '../ports/quote-provider.port';
import { INTENTS_FUNDING_VERSION, SwapQuoteCommand } from '../../domain/models/swap-quote-request';
import { SwapValidationError } from '../../domain/errors/swap-validation.error';
import { ProductEventsService } from '../../../../api/product-events/product-events.service';
import { SwapExecutionStorePort } from '../ports/swap-execution-store.port';
import { SwapWalletAuthorizationPort } from '../ports/swap-wallet-authorization.port';

describe('PrepareSwapUseCase', () => {
    const command: SwapQuoteCommand = {
        originAsset: 'nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near',
        destinationAsset: 'nep141:wrap.near',
        amount: '1000000',
        swapType: 'EXACT_INPUT',
        slippageTolerance: 100,
        deadline: new Date(Date.now() + 60_000).toISOString(),
        signerId: '0x380b8fa1ebfe8a652dbb55c5a7dec2c683bbd8b9',
        recipient: '0x380b8fa1ebfe8a652dbb55c5a7dec2c683bbd8b9',
        recipientType: 'INTENTS',
        depositType: 'INTENTS',
        refundType: 'INTENTS',
        authMethod: 'evm',
    };

    const assetRegistry: AssetRegistryPort = {
        findById: jest.fn(async (assetId: string) => ({
            assetId,
            defuseAssetId: assetId,
            symbol: assetId.includes('wrap') ? 'wNEAR' : 'USDC',
            decimals: assetId.includes('wrap') ? 24 : 6,
            blockchain: assetId.includes('wrap') ? 'near' : assetId.includes('sol-') ? 'sol' : 'eth',
            price: assetId.includes('wrap') ? '2.5' : '1',
        })),
    };

    const configService = {
        get: jest.fn((key: string) => (key === 'SWAP_MAX_SLIPPAGE_BPS' ? 1000 : undefined)),
    } as unknown as ConfigService;

    const productEvents = {
        recordBestEffort: jest.fn().mockResolvedValue(undefined),
    } as unknown as ProductEventsService;

    const executionStore = {
        createPreparation: jest.fn(async (input) => ({ id: 'preparation-1', ...input })),
        findPreparation: jest.fn(),
    } as unknown as SwapExecutionStorePort;

    const actor = { id: 'user-1', privyUserId: 'privy-user', sessionId: 'session-1', passkeyEnabled: false };
    const walletAuthorization = {
        isOwnedByUser: jest.fn().mockResolvedValue(true),
    } as jest.Mocked<SwapWalletAuthorizationPort>;

    const funding = {
        prepare: jest.fn(),
        nativeMaximum: jest.fn(),
        hasIntentsSigningKey: jest.fn(),
        prepareIntentsFunding: jest.fn(),
        checkIntentsTopUp: jest.fn(),
    };
    const createUseCase = (providers: QuoteProviderPort[]) =>
        new PrepareSwapUseCase(
            assetRegistry,
            providers,
            configService,
            productEvents,
            executionStore,
            walletAuthorization,
            funding,
        );

    beforeEach(() => {
        jest.clearAllMocks();
    });

    it('checks eligibility only after authorizing the active NEAR wallet', async () => {
        const service = createUseCase([]);
        const key = `ed25519:${'A'.repeat(43)}`;
        walletAuthorization.isOwnedByUser.mockResolvedValueOnce(false);
        await expect(service.checkIntentsFundingEligibility(actor.id, 'alice.near', key)).rejects.toThrow(
            'requires an active wallet',
        );
        expect(walletAuthorization.isOwnedByUser).toHaveBeenCalledWith(actor.id, 'alice.near', 'near');
        expect(funding.hasIntentsSigningKey).not.toHaveBeenCalled();

        funding.hasIntentsSigningKey.mockResolvedValueOnce(false);
        await expect(service.checkIntentsFundingEligibility(actor.id, 'alice.near', key)).resolves.toBe(false);
        expect(funding.hasIntentsSigningKey).toHaveBeenCalledWith('alice.near', key);
    });

    it('reconciles an expired top-up only for its original authenticated user', async () => {
        jest.mocked(executionStore.findPreparation).mockResolvedValue({
            id: 'original-preparation',
            providerId: 'one-click',
            executionMode: 'intent_sign',
            userId: actor.id,
            userAddress: 'alice.near',
            userChainType: 'near',
            createdAt: new Date(0),
            expiresAt: new Date(0),
            executionPayload: {
                intentsFunding: {
                    version: INTENTS_FUNDING_VERSION,
                    tokenContract: 'wrap.near',
                    required: '100',
                    deposit: { amount: '80' },
                },
            },
        });
        funding.checkIntentsTopUp.mockResolvedValue('CREDITED');
        const service = createUseCase([]);
        await expect(service.checkIntentsTopUp('original-preparation', 'other-user', 'tx-hash')).rejects.toThrow(
            'not found',
        );
        expect(funding.checkIntentsTopUp).not.toHaveBeenCalled();
        await expect(service.checkIntentsTopUp('original-preparation', actor.id, 'tx-hash')).resolves.toBe('CREDITED');
        expect(funding.checkIntentsTopUp).toHaveBeenCalledWith({
            account: 'alice.near',
            tokenContract: 'wrap.near',
            required: '100',
            amount: '80',
            createdAt: new Date(0),
            transactionHash: 'tx-hash',
        });
    });

    it('rejects an unlinked signer before requesting a quote or storing a preparation', async () => {
        const provider: QuoteProviderPort = { providerId: 'one-click', requestQuotes: jest.fn() };
        walletAuthorization.isOwnedByUser.mockResolvedValueOnce(false);

        await expect(createUseCase([provider]).execute(command, actor)).rejects.toMatchObject({
            response: { code: 'SWAP_WALLET_NOT_AUTHORIZED' },
        });
        expect(walletAuthorization.isOwnedByUser).toHaveBeenCalledWith(actor.id, command.signerId, command.authMethod);
        expect(productEvents.recordBestEffort).toHaveBeenCalledWith(
            expect.objectContaining({
                eventName: 'swap.quote',
                status: 'failed',
                reasonCode: 'wallet_not_authorized',
                userId: actor.id,
                sessionId: actor.sessionId,
            }),
        );
        expect(provider.requestQuotes).not.toHaveBeenCalled();
        expect(executionStore.createPreparation).not.toHaveBeenCalled();
    });

    it('aggregates quotes from multiple providers and returns the best approved package', async () => {
        const providers: QuoteProviderPort[] = [
            {
                providerId: 'one-click',
                requestQuotes: jest.fn().mockResolvedValue([
                    {
                        providerId: 'one-click',
                        executionMode: 'deposit_address',
                        quoteHashes: [],
                        originAsset: command.originAsset,
                        destinationAsset: command.destinationAsset,
                        amountIn: '1000000',
                        amountOut: '2000000000000000000000000',
                        expirationTime: command.deadline,
                    },
                ]),
            },
            {
                providerId: 'solver-relay',
                requestQuotes: jest.fn().mockResolvedValue([
                    {
                        providerId: 'solver-relay',
                        executionMode: 'intent_sign',
                        quoteHashes: ['0xquote-hash'],
                        originAsset: command.originAsset,
                        destinationAsset: command.destinationAsset,
                        amountIn: '1000000',
                        amountOut: '2500000000000000000000000',
                        expirationTime: command.deadline,
                    },
                ]),
            },
        ];

        const result = await createUseCase(providers).execute(command, actor);

        expect(result.providerId).toBe('solver-relay');
        expect(result.quoteHashes).toEqual(['0xquote-hash']);
        expect(result.executionPackage).toMatchObject({
            providerId: 'solver-relay',
            mode: 'intent_sign',
            protocol: 'near-intents',
            requiredAction: 'sign',
            payload: {
                quoteHashes: ['0xquote-hash'],
                signerId: command.signerId,
                signatureStandard: 'erc191',
            },
        });
        expect(result.tokenDeltas).toEqual({
            [command.originAsset]: '-1000000',
            [command.destinationAsset]: '2500000000000000000000000',
        });
        expect(result.signatureStandard).toBe('erc191');
        expect(result.executionPackage.payload.preparationId).toBe('preparation-1');
    });

    const fundingModes = [
        ['INTENTS', INTENTS_FUNDING_VERSION, true],
        ['INTENTS', undefined, false],
        ['CONFIDENTIAL_INTENTS', INTENTS_FUNDING_VERSION, false],
    ] as const;

    it.each(fundingModes)('scopes %s top-up with version %s', async (mode, version, fundsWallet) => {
        const nearCommand: SwapQuoteCommand = {
            ...command,
            originAsset: 'nep141:wrap.near',
            sourceAssetId: 'near:native',
            destinationAsset: 'nep141:eth-0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48.omft.near',
            amount: '1000000000000000000000000',
            signerId: 'alice.near',
            recipient: 'alice.near',
            network: 'near:mainnet',
            authMethod: 'near',
            depositType: mode,
            refundType: mode,
            intentsFundingVersion: version,
        };
        const intentsFunding = { version: '1.0.0', required: '1000000000000000000000000', intentsBalance: '0' };
        funding.prepareIntentsFunding.mockResolvedValue(intentsFunding);
        const provider: QuoteProviderPort = {
            providerId: 'one-click',
            supportsExternalRecipient: true,
            requestQuotes: jest.fn().mockResolvedValue([
                {
                    providerId: 'one-click',
                    executionMode: 'intent_sign',
                    quoteHashes: [],
                    originAsset: nearCommand.originAsset,
                    destinationAsset: nearCommand.destinationAsset,
                    amountIn: '1000000000000000000000000',
                    amountOut: '2500000',
                    expirationTime: nearCommand.deadline,
                    executionPackage: {
                        providerId: 'one-click',
                        mode: 'intent_sign',
                        protocol: 'near-intents',
                        requiredAction: 'sign',
                        payload: { intent: { intent: 'swap_transfer' }, depositAddress: 'deposit.near' },
                    },
                },
            ]),
        };

        const result = await createUseCase([provider]).execute(nearCommand, actor);

        if (fundsWallet) {
            expect(funding.prepareIntentsFunding).toHaveBeenCalledWith(
                expect.objectContaining({ amount: '1000000000000000000000000', signerId: 'alice.near' }),
                expect.objectContaining({ assetId: 'nep141:wrap.near', blockchain: 'near' }),
            );
            expect(result.executionPackage.payload.intentsFunding).toEqual(intentsFunding);
        } else {
            expect(funding.prepareIntentsFunding).not.toHaveBeenCalled();
            expect(result.executionPackage.payload).not.toHaveProperty('intentsFunding');
        }
        expect(funding.prepare).not.toHaveBeenCalled();
    });

    it('does not read Intents funding for EVM-signed intent swaps', async () => {
        const provider: QuoteProviderPort = {
            providerId: 'solver-relay',
            requestQuotes: jest.fn().mockResolvedValue([
                {
                    providerId: 'solver-relay',
                    executionMode: 'intent_sign',
                    quoteHashes: ['0xquote-hash'],
                    originAsset: command.originAsset,
                    destinationAsset: command.destinationAsset,
                    amountIn: '1000000',
                    amountOut: '2500000000000000000000000',
                    expirationTime: command.deadline,
                },
            ]),
        };
        await createUseCase([provider]).execute({ ...command, sourceAssetId: command.originAsset }, actor);
        expect(funding.prepareIntentsFunding).not.toHaveBeenCalled();
    });

    it('funds exact-output swaps with quoted source atomics, never destination atomics', async () => {
        const provider: QuoteProviderPort = {
            providerId: 'one-click',
            requestQuotes: jest.fn().mockResolvedValue([
                {
                    providerId: 'one-click',
                    executionMode: 'deposit_address',
                    quoteHashes: [],
                    originAsset: command.originAsset,
                    destinationAsset: command.destinationAsset,
                    amountIn: '146146',
                    amountOut: '60000000000000000000000',
                    expirationTime: command.deadline,
                    executionPackage: {
                        providerId: 'one-click',
                        mode: 'deposit_address',
                        protocol: '1click',
                        requiredAction: 'deposit',
                        payload: { depositAddress: command.signerId },
                    },
                },
            ]),
        };
        const fundingExpiresAt = new Date(Date.now() + 20000).toISOString();
        funding.prepare.mockResolvedValueOnce({
            version: '1.0.0',
            kind: 'evm-native',
            network: 'eip155:1',
            assetId: command.originAsset,
            executionAssetId: command.originAsset,
            sender: command.signerId,
            destination: command.signerId,
            amount: '146146',
            expiresAt: fundingExpiresAt,
        });
        const prepared = await createUseCase([provider]).execute(
            {
                ...command,
                swapType: 'EXACT_OUTPUT',
                amount: '60000000000000000000000',
                depositType: 'ORIGIN_CHAIN',
                refundType: 'ORIGIN_CHAIN',
                sourceAssetId: command.originAsset,
                network: 'eip155:1',
            },
            actor,
        );
        expect(prepared.quoteExpiration).toBe(fundingExpiresAt);
        expect(executionStore.createPreparation).toHaveBeenCalledWith(
            expect.objectContaining({ expiresAt: new Date(fundingExpiresAt) }),
        );
        expect(funding.prepare).toHaveBeenCalledWith(
            expect.objectContaining({ amount: '146146' }),
            expect.anything(),
            expect.anything(),
        );
    });

    it('uses only recipient-capable providers for a foreign destination address', async () => {
        const destinationAsset = 'nep141:sol-usdc.omft.near';
        const internalProvider: QuoteProviderPort = {
            providerId: 'solver-relay',
            requestQuotes: jest.fn().mockResolvedValue([]),
        };
        const recipientProvider: QuoteProviderPort = {
            providerId: 'one-click',
            supportsExternalRecipient: true,
            requestQuotes: jest.fn().mockResolvedValue([
                {
                    providerId: 'one-click',
                    executionMode: 'deposit_address',
                    quoteHashes: [],
                    originAsset: command.originAsset,
                    destinationAsset,
                    amountIn: '1000000',
                    amountOut: '400000000000000000000000',
                    expirationTime: command.deadline,
                    executionPackage: {
                        providerId: 'one-click',
                        mode: 'deposit_address',
                        protocol: '1click',
                        requiredAction: 'deposit',
                        payload: { depositAddress: 'deposit-address' },
                    },
                },
            ]),
        };
        const useCase = createUseCase([internalProvider, recipientProvider]);

        const result = await useCase.execute(
            {
                ...command,
                depositType: 'ORIGIN_CHAIN',
                refundType: 'ORIGIN_CHAIN',
                destinationAsset,
                recipient: 'BYPsjxa3YuZESQz1dKuBw1QSFCSpecsm8nCQhY5xbU1Z',
                recipientType: 'DESTINATION_CHAIN',
            },
            actor,
        );

        expect(internalProvider.requestQuotes).not.toHaveBeenCalled();
        expect(recipientProvider.requestQuotes).toHaveBeenCalled();
        expect(result.providerId).toBe('one-click');
        expect(result.executionPackage.payload.preparationId).toBe('preparation-1');
        expect(executionStore.createPreparation).toHaveBeenCalledWith(
            expect.objectContaining({ executionMode: 'deposit_address' }),
        );
    });

    it('honors the MFE selected 1Click provider for an internal recipient', async () => {
        const oneClick: QuoteProviderPort = {
            providerId: 'one-click',
            requestQuotes: jest.fn().mockResolvedValue([
                {
                    providerId: 'one-click',
                    executionMode: 'intent_sign',
                    quoteHashes: [],
                    originAsset: command.originAsset,
                    destinationAsset: command.destinationAsset,
                    amountIn: '1000000',
                    amountOut: '2000000000000000000000000',
                    expirationTime: command.deadline,
                    executionPackage: {
                        providerId: 'one-click',
                        mode: 'intent_sign',
                        protocol: 'near-intents',
                        requiredAction: 'sign',
                        payload: { intent: { standard: 'erc191', payload: '{}' } },
                    },
                },
            ]),
        };
        const solver: QuoteProviderPort = { providerId: 'solver-relay', requestQuotes: jest.fn() };
        const result = await createUseCase([oneClick, solver]).execute({ ...command, providerId: 'one-click' }, actor);
        expect(result.providerId).toBe('one-click');
        expect(solver.requestQuotes).not.toHaveBeenCalled();
    });

    it('rejects a foreign recipient that is invalid for the destination network', async () => {
        const provider: QuoteProviderPort = {
            providerId: 'one-click',
            supportsExternalRecipient: true,
            requestQuotes: jest.fn(),
        };

        await expect(
            createUseCase([provider]).execute(
                {
                    ...command,
                    destinationAsset: 'nep141:sol-usdc.omft.near',
                    recipient: '0x380b8fa1ebfe8a652dbb55c5a7dec2c683bbd8b8',
                    recipientType: 'DESTINATION_CHAIN',
                },
                actor,
            ),
        ).rejects.toMatchObject({ code: 'INVALID_RECIPIENT' } satisfies Partial<SwapValidationError>);

        expect(provider.requestQuotes).not.toHaveBeenCalled();
    });

    it('does not classify equivalent EVM address casing as an external recipient', async () => {
        const internalProvider: QuoteProviderPort = {
            providerId: 'solver-relay',
            requestQuotes: jest.fn().mockResolvedValue([
                {
                    providerId: 'solver-relay',
                    executionMode: 'intent_sign',
                    quoteHashes: ['0xquote-hash'],
                    originAsset: command.originAsset,
                    destinationAsset: command.destinationAsset,
                    amountIn: '1000000',
                    amountOut: '2500000000000000000000000',
                    expirationTime: command.deadline,
                },
            ]),
        };

        await createUseCase([internalProvider]).execute(
            {
                ...command,
                signerId: command.signerId.toUpperCase().replace('0X', '0x'),
            },
            actor,
        );

        expect(internalProvider.requestQuotes).toHaveBeenCalled();
    });

    it('continues when one provider fails and another succeeds', async () => {
        const providers: QuoteProviderPort[] = [
            {
                providerId: 'one-click',
                requestQuotes: jest.fn().mockRejectedValue(new Error('upstream down')),
            },
            {
                providerId: 'solver-relay',
                requestQuotes: jest.fn().mockResolvedValue([
                    {
                        providerId: 'solver-relay',
                        executionMode: 'intent_sign',
                        quoteHashes: ['0xquote-hash'],
                        originAsset: command.originAsset,
                        destinationAsset: command.destinationAsset,
                        amountIn: '1000000',
                        amountOut: '2500000000000000000000000',
                        expirationTime: command.deadline,
                    },
                ]),
            },
        ];

        const result = await createUseCase(providers).execute(command, actor);

        expect(result.providerId).toBe('solver-relay');
    });

    it('throws when all providers fail', async () => {
        const providers: QuoteProviderPort[] = [
            {
                providerId: 'one-click',
                requestQuotes: jest.fn().mockRejectedValue(new Error('upstream down')),
            },
            {
                providerId: 'solver-relay',
                requestQuotes: jest.fn().mockRejectedValue(new Error('upstream down')),
            },
        ];

        await expect(createUseCase(providers).execute(command, actor)).rejects.toBeInstanceOf(
            ServiceUnavailableException,
        );
    });

    it('rejects unsupported wallet auth methods before requesting provider quotes', async () => {
        const provider = {
            providerId: 'one-click',
            requestQuotes: jest.fn(),
        };

        await expect(
            createUseCase([provider]).execute(
                {
                    ...command,
                    signerId: 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
                    authMethod: 'stellar' as 'near',
                },
                actor,
            ),
        ).rejects.toMatchObject({
            code: 'UNSUPPORTED_AUTH_METHOD',
        } satisfies Partial<SwapValidationError>);

        expect(provider.requestQuotes).not.toHaveBeenCalled();
    });

    it('rejects signer addresses that do not match the selected auth method before provider quotes', async () => {
        const provider = {
            providerId: 'one-click',
            requestQuotes: jest.fn(),
        };

        await expect(
            createUseCase([provider]).execute(
                {
                    ...command,
                    signerId: 'UQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
                    authMethod: 'near',
                },
                actor,
            ),
        ).rejects.toMatchObject({
            code: 'INVALID_SIGNER',
        } satisfies Partial<SwapValidationError>);

        expect(provider.requestQuotes).not.toHaveBeenCalled();
    });
});
