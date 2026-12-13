import { SwapHistoryPort } from '../src/modules/swaps/application/ports/swap-history.port';
import { WALLET_FUNDING, WalletFundingPort } from '../src/modules/swaps/application/ports/wallet-funding.port';
import { Test, TestingModule } from '@nestjs/testing';
import {
    ExecutionContext,
    INestApplication,
    UnauthorizedException,
    VersioningType,
    ValidationPipe,
} from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import * as request from 'supertest';
import { SwapsModule } from '../src/modules/swaps';
import { SolverRelayApiHttpClient } from '../src/http-clients/solver-relay-api/solver-relay-api.http-client';
import { OneClickApiHttpClient } from '../src/http-clients/one-click-api/one-click-api.http-client';
import { ASSET_REGISTRY_PORT } from '../src/modules/swaps/application/ports/asset-registry.port';
import { QUOTE_PROVIDERS, QuoteProviderPort } from '../src/modules/swaps/application/ports/quote-provider.port';
import { SwapQuote } from '../src/modules/swaps/domain/models/swap-quote';
import { PrivyAuthGuard } from '../src/api/auth/privy-auth.guard';
import { WalletLinkService } from '../src/api/auth/wallet-link.service';
import { ProductEventsService } from '../src/api/product-events/product-events.service';
import { PrivyAuthService } from '../src/api/auth/privy-auth.service';
import {
    SWAP_EXECUTION_STORE,
    StoredSwapPreparation,
    SwapExecutionClaim,
    SwapExecutionStorePort,
} from '../src/modules/swaps/application/ports/swap-execution-store.port';
import {
    SWAP_WALLET_AUTHORIZATION,
    SwapWalletAuthorizationPort,
} from '../src/modules/swaps/application/ports/swap-wallet-authorization.port';

const ORIGIN_ASSET = 'nep141:wrap.near';
const DESTINATION_ASSET = 'nep141:usdt.tether-token.near';
const SOL_DESTINATION_ASSET = 'nep141:sol-usdc.omft.near';
const EVM_SIGNER = '0x380b8fa1ebfe8a652dbb55c5a7dec2c683bbd8b9';
const NEAR_SIGNER = 'alice.near';

type CreateSwapsAppOptions = {
    assets?: Record<string, { price?: string; blockchain?: string } | null>;
    providers?: QuoteProviderPort[];
    maxSlippageBps?: number;
    solverRelay?: Pick<SolverRelayApiHttpClient, 'publishIntent'>;
    oneClick?: Partial<Pick<OneClickApiHttpClient, 'submitIntent' | 'getSwapStatus'>>;
    authenticated?: boolean;
    useRealAuthGuard?: boolean;
    walletOwned?: boolean;
    hasIntentsSigningKey?: WalletFundingPort['hasIntentsSigningKey'];
    preparations?: StoredSwapPreparation[];
    history?: SwapHistoryPort;
};

function futureDeadline(msFromNow = 60_000): string {
    return new Date(Date.now() + msFromNow).toISOString();
}

function executableQuote(overrides: Partial<SwapQuote> = {}): SwapQuote {
    return {
        providerId: 'solver-relay',
        executionMode: 'intent_sign',
        quoteHashes: ['0xquote-hash'],
        originAsset: ORIGIN_ASSET,
        destinationAsset: DESTINATION_ASSET,
        amountIn: '1000000',
        amountOut: '999000',
        expirationTime: futureDeadline(),
        ...overrides,
    };
}

function validPreparePayload(overrides: Record<string, unknown> = {}) {
    return {
        originAsset: ORIGIN_ASSET,
        destinationAsset: DESTINATION_ASSET,
        amount: '1000000',
        swapType: 'EXACT_INPUT',
        slippageTolerance: 100,
        deadline: futureDeadline(),
        signerId: EVM_SIGNER,
        recipient: EVM_SIGNER,
        recipientType: 'INTENTS',
        authMethod: 'evm',
        ...overrides,
    };
}

function defaultAssetRegistry(assets?: CreateSwapsAppOptions['assets']) {
    const registry =
        assets ??
        ({
            [ORIGIN_ASSET]: { price: '1' },
            [DESTINATION_ASSET]: { price: '1' },
        } as NonNullable<CreateSwapsAppOptions['assets']>);

    return {
        findById: jest.fn(async (assetId: string) => {
            const entry = registry[assetId];

            if (!entry) {
                return undefined;
            }

            return {
                assetId,
                defuseAssetId: assetId,
                symbol: assetId.includes('wrap') ? 'wNEAR' : 'USDC',
                decimals: assetId.includes('wrap') ? 24 : 6,
                blockchain: entry.blockchain ?? 'near',
                price: entry.price ?? '1',
            };
        }),
    };
}

function defaultProviders(quotes: SwapQuote[] = [executableQuote()]): QuoteProviderPort[] {
    return [
        {
            providerId: 'solver-relay',
            requestQuotes: jest.fn().mockResolvedValue(quotes),
        },
    ];
}

async function createSwapsApp(options: CreateSwapsAppOptions = {}): Promise<INestApplication> {
    const preparations = new Map((options.preparations ?? []).map((preparation) => [preparation.id, preparation]));
    const executions = new Map<string, { fingerprint: string; intentHash?: string; failed?: boolean }>();
    let preparationSequence = 0;
    const executionStore: SwapExecutionStorePort = {
        createPreparation: jest.fn(async (input) => {
            const preparation = {
                id: `00000000-0000-4000-8000-${String(++preparationSequence).padStart(12, '0')}`,
                ...input,
            };
            preparations.set(preparation.id, preparation);
            return preparation;
        }),
        findPreparation: jest.fn(async (id) => preparations.get(id)),
        recordTerminalSettlement: jest.fn(async (id, status) => {
            const preparation = preparations.get(id)!;
            preparation.settlementStatus ??= status;
            return preparation.settlementStatus;
        }),
        claimExecution: jest.fn(async (input): Promise<SwapExecutionClaim> => {
            const existing = executions.get(input.idempotencyKey);
            if (existing) {
                if (existing.fingerprint !== input.requestFingerprint) {
                    return { state: 'conflict', executionId: input.idempotencyKey };
                }
                if (existing.intentHash) {
                    return { state: 'succeeded', executionId: input.idempotencyKey, intentHash: existing.intentHash };
                }
                return { state: existing.failed ? 'failed' : 'pending', executionId: input.idempotencyKey };
            }
            executions.set(input.idempotencyKey, { fingerprint: input.requestFingerprint });
            return { state: 'claimed', executionId: input.idempotencyKey };
        }),
        markSucceeded: jest.fn(async (id, intentHash) => {
            const execution = executions.get(id)!;
            execution.intentHash = intentHash;
        }),
        markFailed: jest.fn(async (id) => {
            const execution = executions.get(id)!;
            execution.failed = true;
        }),
    };
    const walletAuthorization: SwapWalletAuthorizationPort = {
        isOwnedByUser: jest.fn(async () => options.walletOwned ?? true),
    };
    const authGuard = {
        canActivate: (context: ExecutionContext) => {
            if (options.authenticated === false) {
                throw new UnauthorizedException('Missing Privy access token');
            }
            context.switchToHttp().getRequest().user = {
                id: '11111111-1111-4111-8111-111111111111',
                privyUserId: 'privy-user',
                sessionId: 'session-1',
                passkeyEnabled: false,
            };
            return true;
        },
    };
    let moduleBuilder = Test.createTestingModule({
        imports: [
            ConfigModule.forRoot({
                isGlobal: true,
                load: [
                    () => ({
                        SWAP_MAX_SLIPPAGE_BPS: options.maxSlippageBps ?? 1000,
                        SWAP_MIN_DEADLINE_MS: 60000,
                    }),
                ],
            }),
            SwapsModule,
        ],
    })
        // These HTTP contract tests replace persistence ports and must not start DB maintenance jobs.
        .overrideProvider(WalletLinkService)
        .useValue({})
        .overrideProvider(ProductEventsService)
        .useValue({ recordBestEffort: jest.fn() })
        .overrideProvider(ASSET_REGISTRY_PORT)
        .useValue(defaultAssetRegistry(options.assets))
        .overrideProvider(QUOTE_PROVIDERS)
        .useValue(options.providers ?? defaultProviders())
        .overrideProvider(SolverRelayApiHttpClient)
        .useValue(options.solverRelay ?? { publishIntent: jest.fn() })
        .overrideProvider(OneClickApiHttpClient)
        .useValue(options.oneClick ?? { submitIntent: jest.fn() })
        .overrideProvider(PrivyAuthService)
        .useValue({
            authenticateToken: jest.fn().mockResolvedValue({
                id: '11111111-1111-4111-8111-111111111111',
                privyUserId: 'privy-user',
                sessionId: 'session-1',
                passkeyEnabled: false,
            }),
        })
        .overrideProvider(SwapHistoryPort)
        .useValue(
            options.history ?? {
                list: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
                startAttempt: jest.fn(),
            },
        )
        .overrideProvider(SWAP_EXECUTION_STORE)
        .useValue(executionStore)
        .overrideProvider(SWAP_WALLET_AUTHORIZATION)
        .useValue(walletAuthorization);
    if (options.hasIntentsSigningKey) {
        moduleBuilder = moduleBuilder
            .overrideProvider(WALLET_FUNDING)
            .useValue({ hasIntentsSigningKey: options.hasIntentsSigningKey });
    }
    if (!options.useRealAuthGuard) {
        moduleBuilder = moduleBuilder.overrideGuard(PrivyAuthGuard).useValue(authGuard);
    }
    const moduleFixture: TestingModule = await moduleBuilder.compile();

    const app = moduleFixture.createNestApplication();
    app.enableVersioning({ type: VersioningType.URI });
    app.setGlobalPrefix('/api');
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.init();

    return app;
}

describe('Swaps (e2e)', () => {
    it('validates bearer and input before reading Intents funding eligibility', async () => {
        const hasIntentsSigningKey = jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        const app = await createSwapsApp({ useRealAuthGuard: true, hasIntentsSigningKey });
        const route = '/api/v1/swaps/intents-funding-eligibility';
        const payload = { account: NEAR_SIGNER, nearSignerPublicKey: `ed25519:${'A'.repeat(43)}` };
        try {
            await request(app.getHttpServer()).post(route).send(payload).expect(401);
            await request(app.getHttpServer())
                .post(route)
                .set('Authorization', 'Bearer valid-token')
                .send({ ...payload, nearSignerPublicKey: 'invalid' })
                .expect(400);
            expect(hasIntentsSigningKey).not.toHaveBeenCalled();
            for (const eligible of [false, true]) {
                await request(app.getHttpServer())
                    .post(route)
                    .set('Authorization', 'Bearer valid-token')
                    .send(payload)
                    .expect(200, { data: { eligible } });
            }
            expect(hasIntentsSigningKey).toHaveBeenCalledWith(payload.account, payload.nearSignerPublicKey);
        } finally {
            await app.close();
        }
    });

    describe('History and native Max HTTP boundaries', () => {
        let app: INestApplication;
        afterEach(async () => app?.close());

        it('requires authentication for history, attempts and native Max', async () => {
            app = await createSwapsApp({ authenticated: false });
            await request(app.getHttpServer()).get('/api/v1/swaps/history').expect(401);
            await request(app.getHttpServer())
                .post('/api/v1/swaps/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/attempt')
                .send({})
                .expect(401);
            await request(app.getHttpServer()).post('/api/v1/swaps/spendable').send({}).expect(401);
        });

        it('rejects malformed cursors and untrusted attempt states before storage', async () => {
            const history = { list: jest.fn(), startAttempt: jest.fn() };
            app = await createSwapsApp({ history });
            for (const query of [
                'before=x',
                'before=x&before=y',
                'before=2026-10-10T00%3A00%3A00.000Z%7C------------------------------------',
            ]) {
                await request(app.getHttpServer()).get(`/api/v1/swaps/history?${query}`).expect(400);
            }
            await request(app.getHttpServer())
                .post('/api/v1/swaps/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/attempt')
                .send({ state: 'SUCCESS' })
                .expect(400);
            expect(history.list).not.toHaveBeenCalled();
            expect(history.startAttempt).not.toHaveBeenCalled();
        });

        it('uses only the authenticated account for listing and progress records', async () => {
            const history = {
                list: jest.fn().mockResolvedValue({ items: [], nextCursor: null }),
                startAttempt: jest.fn(),
            };
            app = await createSwapsApp({ history });
            await request(app.getHttpServer()).get('/api/v1/swaps/history?userId=other').expect(200);
            const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
            await request(app.getHttpServer())
                .post(`/api/v1/swaps/${id}/attempt`)
                .send({ userId: 'other', state: 'SUBMITTED' })
                .expect(201);
            expect(history.list).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', undefined);
            expect(history.startAttempt).toHaveBeenCalledWith('11111111-1111-4111-8111-111111111111', id, 'SUBMITTED');
        });
    });

    describe('GET /api/v1/swaps/status/:preparationId', () => {
        let app: INestApplication;

        afterEach(async () => {
            if (app) {
                await app.close();
            }
        });

        it('returns a durable terminal status on repeated requests', async () => {
            const preparationId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
            const getSwapStatus = jest.fn().mockResolvedValue({ status: 'SUCCESS' });
            app = await createSwapsApp({
                preparations: [
                    {
                        id: preparationId,
                        providerId: 'one-click',
                        executionMode: 'intent_sign',
                        userAddress: EVM_SIGNER,
                        userChainType: 'evm',
                        executionPayload: { depositAddress: 'deposit.near' },
                        expiresAt: new Date(Date.now() + 60_000),
                    },
                ],
                oneClick: { getSwapStatus },
            });

            for (let index = 0; index < 2; index++) {
                await request(app.getHttpServer())
                    .get(`/api/v1/swaps/status/${preparationId}`)
                    .expect(200)
                    .expect(({ body }) => expect(body).toEqual({ data: { status: 'SUCCESS' } }));
            }
            expect(getSwapStatus).toHaveBeenCalledTimes(1);
        });
    });

    describe('POST /api/v1/swaps/prepare — success', () => {
        let app: INestApplication;

        afterEach(async () => {
            if (app) {
                await app.close();
            }
        });

        it('requires a bearer session before preparation', async () => {
            app = await createSwapsApp({ useRealAuthGuard: true });
            await request(app.getHttpServer()).post('/api/v1/swaps/prepare').send(validPreparePayload()).expect(401);
            await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .set('Cookie', 'privy-token=cookie-token')
                .send(validPreparePayload())
                .expect(401);
            await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .set('Authorization', 'Bearer valid-token')
                .send(validPreparePayload())
                .expect(201);
        });

        it('rejects an unlinked signer before preparation (staging-2026-09-27)', async () => {
            app = await createSwapsApp({ walletOwned: false });
            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(validPreparePayload())
                .expect(403);
            expect(response.body.code).toBe('SWAP_WALLET_NOT_AUTHORIZED');
        });

        it('returns an approved prepare package for EVM intent signing', async () => {
            app = await createSwapsApp();

            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(validPreparePayload())
                .expect(201);

            expect(response.body.data).toMatchObject({
                protocol: 'near-intents',
                kind: 'swap',
                providerId: 'solver-relay',
                quoteHashes: ['0xquote-hash'],
                executionPackage: {
                    providerId: 'solver-relay',
                    mode: 'intent_sign',
                    protocol: 'near-intents',
                    requiredAction: 'sign',
                    payload: {
                        quoteHashes: ['0xquote-hash'],
                        signerId: EVM_SIGNER,
                        signatureStandard: 'erc191',
                    },
                },
                signatureStandard: 'erc191',
                authMethod: 'evm',
                signerId: EVM_SIGNER,
                amountIn: '1000000',
                amountOut: '999000',
                slippageTolerance: 100,
                tokenDeltas: [
                    { assetId: ORIGIN_ASSET, amount: '-1000000' },
                    { assetId: DESTINATION_ASSET, amount: '999000' },
                ],
                intents: [
                    {
                        intent: 'token_diff',
                        diff: {
                            [ORIGIN_ASSET]: '-1000000',
                            [DESTINATION_ASSET]: '999000',
                        },
                    },
                ],
            });
            expect(response.body.data.deadline).toEqual(expect.any(String));
            expect(response.body.data.deadlineTimestamp).toEqual(expect.any(Number));
            expect(response.body.data.quoteExpiration).toEqual(expect.any(String));
        });

        it('returns nep413 signature standard for NEAR auth', async () => {
            app = await createSwapsApp();

            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(
                    validPreparePayload({
                        signerId: NEAR_SIGNER,
                        recipient: NEAR_SIGNER,
                        recipientType: 'INTENTS',
                        authMethod: 'near',
                    }),
                )
                .expect(201);

            expect(response.body.data).toMatchObject({
                authMethod: 'near',
                signerId: NEAR_SIGNER,
                signatureStandard: 'nep413',
            });
        });

        it('selects the best executable quote across multiple providers', async () => {
            app = await createSwapsApp({
                providers: [
                    {
                        providerId: 'one-click',
                        requestQuotes: jest.fn().mockResolvedValue([
                            executableQuote({
                                providerId: 'one-click',
                                quoteHashes: ['0xone-click'],
                                amountOut: '900000',
                            }),
                        ]),
                    },
                    {
                        providerId: 'solver-relay',
                        requestQuotes: jest.fn().mockResolvedValue([
                            executableQuote({
                                providerId: 'solver-relay',
                                quoteHashes: ['0xsolver-better'],
                                amountOut: '999000',
                            }),
                        ]),
                    },
                ],
            });

            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(validPreparePayload())
                .expect(201);

            expect(response.body.data).toMatchObject({
                providerId: 'solver-relay',
                quoteHashes: ['0xsolver-better'],
                amountOut: '999000',
            });
        });

        it('returns a deposit-address execution package when origin-chain custody is requested', async () => {
            const getSwapStatus = jest.fn().mockResolvedValue({ status: 'SUCCESS' });
            app = await createSwapsApp({
                oneClick: { getSwapStatus },
                providers: [
                    {
                        providerId: 'one-click',
                        requestQuotes: jest.fn().mockResolvedValue([
                            {
                                providerId: 'one-click',
                                executionMode: 'deposit_address',
                                quoteHashes: [],
                                originAsset: ORIGIN_ASSET,
                                destinationAsset: DESTINATION_ASSET,
                                amountIn: '1000000',
                                amountOut: '900000',
                                expirationTime: futureDeadline(),
                                providerMeta: {
                                    depositAddress: 'one-click-deposit.near',
                                },
                            },
                        ]),
                    },
                    {
                        providerId: 'solver-relay',
                        requestQuotes: jest.fn().mockResolvedValue([executableQuote({ amountOut: '999000' })]),
                    },
                ],
            });

            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(
                    validPreparePayload({
                        signerId: NEAR_SIGNER,
                        recipient: NEAR_SIGNER,
                        recipientType: 'DESTINATION_CHAIN',
                        authMethod: 'near',
                        depositType: 'ORIGIN_CHAIN',
                        refundType: 'ORIGIN_CHAIN',
                    }),
                )
                .expect(201);

            expect(response.body.data.providerId).toBe('one-click');
            expect(response.body.data.amountOut).toBe('900000');
            expect(response.body.data.executionPackage).toMatchObject({
                providerId: 'one-click',
                mode: 'deposit_address',
                requiredAction: 'deposit',
                payload: {
                    depositAddress: 'one-click-deposit.near',
                    preparationId: '00000000-0000-4000-8000-000000000001',
                },
            });
            await request(app.getHttpServer())
                .get('/api/v1/swaps/status/00000000-0000-4000-8000-000000000001')
                .expect(200)
                .expect({ data: { status: 'SUCCESS' } });
            expect(getSwapStatus).toHaveBeenCalledWith('one-click-deposit.near', undefined);
        });

        it('succeeds when one provider fails but another returns executable quotes', async () => {
            app = await createSwapsApp({
                providers: [
                    {
                        providerId: 'one-click',
                        requestQuotes: jest.fn().mockRejectedValue(new Error('upstream down')),
                    },
                    {
                        providerId: 'solver-relay',
                        requestQuotes: jest.fn().mockResolvedValue([executableQuote()]),
                    },
                ],
            });

            await request(app.getHttpServer()).post('/api/v1/swaps/prepare').send(validPreparePayload()).expect(201);
        });

        it('accepts EXACT_OUTPUT swap type', async () => {
            app = await createSwapsApp({
                providers: defaultProviders([
                    executableQuote({
                        amountIn: '500000',
                        amountOut: '500000',
                    }),
                ]),
            });

            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(
                    validPreparePayload({
                        swapType: 'EXACT_OUTPUT',
                        amount: '500000',
                    }),
                )
                .expect(201);

            expect(response.body.data.amountOut).toBe('500000');
        });
    });

    describe('POST /api/v1/swaps/execute', () => {
        let app: INestApplication;

        afterEach(async () => {
            if (app) {
                await app.close();
            }
        });

        it('publishes signed intent data to solver relay', async () => {
            const solverRelay = {
                publishIntent: jest.fn().mockResolvedValue({
                    status: 'OK',
                    intent_hash: 'intent-hash-1',
                }),
            };
            const preparationId = '22222222-2222-4222-8222-222222222222';
            app = await createSwapsApp({
                solverRelay,
                preparations: [
                    {
                        id: preparationId,
                        providerId: 'solver-relay',
                        executionMode: 'intent_sign',
                        userAddress: NEAR_SIGNER,
                        userChainType: 'near',
                        executionPayload: { quoteHashes: ['quote-hash-1'] },
                        expiresAt: new Date(Date.now() + 60_000),
                    },
                ],
            });

            await request(app.getHttpServer())
                .post('/api/v1/swaps/execute')
                .set('Authorization', 'Bearer test-token')
                .set('Idempotency-Key', 'solver-execution-1')
                .send({
                    providerId: 'solver-relay',
                    executionMode: 'intent_sign',
                    executionPayload: {
                        preparationId,
                        quoteHashes: ['quote-hash-1'],
                        signature: {
                            standard: 'nep413',
                            payload: {
                                message:
                                    '{"signer_id":"alice.near","deadline":"2026-06-11T12:00:00.000Z","intents":[]}',
                                nonce: 'nonce',
                                recipient: 'intents.near',
                            },
                            signature: 'ed25519:sig',
                            public_key: 'ed25519:key',
                        },
                    },
                    signature: {
                        standard: 'nep413',
                        payload: {
                            message: '{"signer_id":"alice.near","deadline":"2026-06-11T12:00:00.000Z","intents":[]}',
                            nonce: 'nonce',
                            recipient: 'intents.near',
                        },
                        signature: 'ed25519:sig',
                        public_key: 'ed25519:key',
                    },
                    quoteHashes: ['quote-hash-1'],
                    userAddress: NEAR_SIGNER,
                    userChainType: 'near',
                    traceId: 'trace-1',
                })
                .expect(201)
                .expect(({ body }) => {
                    expect(body.data.intentHash).toBe('intent-hash-1');
                });

            expect(solverRelay.publishIntent).toHaveBeenCalledWith({
                quoteHashes: ['quote-hash-1'],
                signedData: {
                    standard: 'nep413',
                    payload: {
                        message: '{"signer_id":"alice.near","deadline":"2026-06-11T12:00:00.000Z","intents":[]}',
                        nonce: 'nonce',
                        recipient: 'intents.near',
                    },
                    signature: 'ed25519:sig',
                    public_key: 'ed25519:key',
                },
            });
        });

        it('submits signed 1Click intent data through 1Click', async () => {
            const oneClick = {
                submitIntent: jest.fn().mockResolvedValue({
                    intentHash: 'one-click-intent-hash',
                    correlationId: 'correlation-1',
                }),
            };
            const preparationId = '33333333-3333-4333-8333-333333333333';
            const message = '{"signer_id":"alice.near","deadline":"2026-06-11T12:00:00.000Z","intents":[]}';
            const intent = {
                standard: 'nep413',
                payload: { message, nonce: 'nonce', recipient: 'intents.near' },
            };
            app = await createSwapsApp({
                oneClick,
                preparations: [
                    {
                        id: preparationId,
                        providerId: 'one-click',
                        executionMode: 'intent_sign',
                        userAddress: NEAR_SIGNER,
                        userChainType: 'near',
                        executionPayload: {
                            intent,
                            correlationId: 'correlation-1',
                            depositAddress: 'one-click-deposit.near',
                        },
                        expiresAt: new Date(Date.now() + 60_000),
                    },
                ],
            });
            const signedData = {
                standard: 'nep413',
                payload: {
                    message,
                    nonce: 'nonce',
                    recipient: 'intents.near',
                },
                signature: 'ed25519:sig',
                public_key: 'ed25519:key',
            };

            await request(app.getHttpServer())
                .post('/api/v1/swaps/execute')
                .set('Authorization', 'Bearer test-token')
                .set('Idempotency-Key', 'one-click-execution-1')
                .send({
                    providerId: 'one-click',
                    executionMode: 'intent_sign',
                    executionPayload: {
                        preparationId,
                        intent,
                        correlationId: 'correlation-1',
                        depositAddress: 'one-click-deposit.near',
                    },
                    signature: signedData,
                    quoteHashes: [],
                    userAddress: NEAR_SIGNER,
                    userChainType: 'near',
                    traceId: 'trace-one-click',
                })
                .expect(201)
                .expect(({ body }) => {
                    expect(body.data.intentHash).toBe('one-click-intent-hash');
                });

            expect(oneClick.submitIntent).toHaveBeenCalledWith({ type: 'swap_transfer', signedData });

            await request(app.getHttpServer())
                .post('/api/v1/swaps/execute')
                .set('Authorization', 'Bearer test-token')
                .set('Idempotency-Key', 'one-click-execution-1')
                .send({
                    providerId: 'one-click',
                    executionMode: 'intent_sign',
                    executionPayload: {
                        preparationId,
                        intent,
                        correlationId: 'correlation-1',
                        depositAddress: 'one-click-deposit.near',
                    },
                    signature: signedData,
                    quoteHashes: [],
                    userAddress: NEAR_SIGNER,
                    userChainType: 'near',
                    traceId: 'trace-one-click',
                })
                .expect(201);
            expect(oneClick.submitIntent).toHaveBeenCalledTimes(1);
        });

        it('rejects unauthenticated execution', async () => {
            app = await createSwapsApp({ authenticated: false });

            await request(app.getHttpServer())
                .post('/api/v1/swaps/execute')
                .set('Idempotency-Key', 'unauthorized-execution-1')
                .send({
                    providerId: 'one-click',
                    executionMode: 'intent_sign',
                    executionPayload: { preparationId: 'missing' },
                    signature: { signature: 'sig' },
                    quoteHashes: [],
                    userAddress: NEAR_SIGNER,
                    userChainType: 'near',
                    traceId: 'trace-unauthorized',
                })
                .expect(401);
        });
    });

    describe('POST /api/v1/swaps/prepare — request validation (DTO)', () => {
        let app: INestApplication;

        beforeEach(async () => {
            app = await createSwapsApp();
        });

        afterEach(async () => {
            await app.close();
        });

        it('rejects missing required fields', async () => {
            const response = await request(app.getHttpServer()).post('/api/v1/swaps/prepare').send({}).expect(400);

            expect(response.body.message).toEqual(expect.any(Array));
        });

        it('rejects non-positive amount strings', async () => {
            await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(validPreparePayload({ amount: '0' }))
                .expect(400);

            await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(validPreparePayload({ amount: '-100' }))
                .expect(400);

            await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(validPreparePayload({ amount: '1.5' }))
                .expect(400);
        });

        it('rejects invalid swapType and authMethod', async () => {
            await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(validPreparePayload({ swapType: 'MARKET' }))
                .expect(400);

            await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(validPreparePayload({ authMethod: 'solana' }))
                .expect(400);
        });

        it('rejects invalid ISO deadline format', async () => {
            await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(validPreparePayload({ deadline: 'not-a-date' }))
                .expect(400);
        });

        it('strips unknown fields from the request body', async () => {
            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send({
                    ...validPreparePayload(),
                    unexpectedField: 'should-be-removed',
                })
                .expect(201);

            expect(response.body.data.quoteHashes).toEqual(['0xquote-hash']);
        });
    });

    describe('POST /api/v1/swaps/prepare — domain validation', () => {
        let app: INestApplication;

        afterEach(async () => {
            if (app) {
                await app.close();
            }
        });

        it('rejects unsupported assets not in the allowlist', async () => {
            app = await createSwapsApp({
                assets: {
                    [ORIGIN_ASSET]: { price: '2' },
                },
            });

            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(validPreparePayload())
                .expect(400);

            expect(response.body).toMatchObject({
                code: 'UNSUPPORTED_ASSET',
                message: expect.stringContaining('allowlist'),
                details: { assetId: DESTINATION_ASSET },
            });
        });

        it('rejects identical origin and destination assets', async () => {
            app = await createSwapsApp();

            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(
                    validPreparePayload({
                        destinationAsset: ORIGIN_ASSET,
                    }),
                )
                .expect(400);

            expect(response.body).toMatchObject({
                code: 'UNSUPPORTED_PAIR',
            });
        });

        it('rejects invalid EVM signerId', async () => {
            app = await createSwapsApp();

            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(validPreparePayload({ signerId: 'not-an-evm-address' }))
                .expect(400);

            expect(response.body).toMatchObject({
                code: 'INVALID_SIGNER',
            });
        });

        it('rejects a foreign recipient that does not match the destination network', async () => {
            app = await createSwapsApp({
                assets: {
                    [ORIGIN_ASSET]: { price: '1', blockchain: 'near' },
                    [SOL_DESTINATION_ASSET]: { price: '1', blockchain: 'sol' },
                },
            });

            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(
                    validPreparePayload({
                        destinationAsset: SOL_DESTINATION_ASSET,
                        recipient: '0x380b8fa1ebfe8a652dbb55c5a7dec2c683bbd8b8',
                        recipientType: 'DESTINATION_CHAIN',
                    }),
                )
                .expect(400);

            expect(response.body).toMatchObject({
                code: 'INVALID_RECIPIENT',
                details: {
                    destinationBlockchain: 'sol',
                },
            });
        });

        it('rejects invalid NEAR signerId', async () => {
            app = await createSwapsApp();

            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(
                    validPreparePayload({
                        signerId: 'bad-account',
                        authMethod: 'near',
                    }),
                )
                .expect(400);

            expect(response.body).toMatchObject({
                code: 'INVALID_SIGNER',
            });
        });

        it('rejects past deadlines', async () => {
            app = await createSwapsApp();

            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(
                    validPreparePayload({
                        deadline: new Date(Date.now() - 60_000).toISOString(),
                    }),
                )
                .expect(400);

            expect(response.body).toMatchObject({
                code: 'INVALID_DEADLINE',
            });
        });

        it('rejects slippage above configured maximum', async () => {
            app = await createSwapsApp({ maxSlippageBps: 500 });

            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(validPreparePayload({ slippageTolerance: 501 }))
                .expect(400);

            expect(response.body).toMatchObject({
                code: 'SLIPPAGE_OUT_OF_RANGE',
                details: expect.objectContaining({
                    maxSlippageBps: 500,
                }),
            });
        });

        it('rejects quotes that exceed slippage tolerance against registry prices', async () => {
            app = await createSwapsApp({
                assets: {
                    [ORIGIN_ASSET]: { price: '2' },
                    [DESTINATION_ASSET]: { price: '1' },
                },
                providers: defaultProviders([
                    executableQuote({
                        amountIn: '1000000000000000000000000',
                        amountOut: '1000000',
                    }),
                ]),
            });

            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(
                    validPreparePayload({
                        amount: '1000000000000000000000000',
                        slippageTolerance: 100,
                    }),
                )
                .expect(400);

            expect(response.body).toMatchObject({
                code: 'SLIPPAGE_EXCEEDED',
                details: expect.objectContaining({
                    providerId: 'solver-relay',
                    slippageTolerance: 100,
                }),
            });
        });
    });

    describe('POST /api/v1/swaps/prepare — provider orchestration', () => {
        let app: INestApplication;

        afterEach(async () => {
            if (app) {
                await app.close();
            }
        });

        it('returns 400 when no provider returns an executable package', async () => {
            app = await createSwapsApp({
                providers: [
                    {
                        providerId: 'one-click',
                        requestQuotes: jest.fn().mockResolvedValue([
                            {
                                providerId: 'one-click',
                                executionMode: 'deposit_address',
                                quoteHashes: [],
                                originAsset: ORIGIN_ASSET,
                                destinationAsset: DESTINATION_ASSET,
                                amountIn: '1000000',
                                amountOut: '999000',
                                expirationTime: futureDeadline(),
                            },
                        ]),
                    },
                ],
            });

            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(validPreparePayload())
                .expect(400);

            expect(response.body).toMatchObject({
                code: 'INSUFFICIENT_LIQUIDITY',
            });
        });

        it('returns 503 when all quote providers fail', async () => {
            app = await createSwapsApp({
                providers: [
                    {
                        providerId: 'one-click',
                        requestQuotes: jest.fn().mockRejectedValue(new Error('upstream down')),
                    },
                    {
                        providerId: 'solver-relay',
                        requestQuotes: jest.fn().mockRejectedValue(new Error('upstream down')),
                    },
                ],
            });

            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(validPreparePayload())
                .expect(503);

            expect(response.body.message).toMatch(/temporarily unavailable/i);
        });

        it('returns a recoverable liquidity error when providers respond with empty quote lists', async () => {
            app = await createSwapsApp({
                providers: [
                    {
                        providerId: 'solver-relay',
                        requestQuotes: jest.fn().mockResolvedValue([]),
                    },
                ],
            });

            const response = await request(app.getHttpServer())
                .post('/api/v1/swaps/prepare')
                .send(validPreparePayload())
                .expect(400);

            expect(response.body.code).toBe('INSUFFICIENT_LIQUIDITY');
        });
    });
});
