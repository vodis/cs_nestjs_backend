import { Test } from '@nestjs/testing';
import { ConfigService } from '@nestjs/config';
import { AssetsService } from '../../../../api/assets/assets.service';
import { OneClickApiHttpClient } from '../../../../http-clients/one-click-api/one-click-api.http-client';
import { AssetRegistryAdapter } from './asset-registry.adapter';
import { WalletFundingAdapter } from './wallet-funding.adapter';
import { ChainRpcService } from '../../../../api/balances/rpc/chain-rpc.service';
import { NearTransactionUnknownError } from '../../../../api/balances/rpc/chain-rpc.types';
import { TonCenterService } from '../../../../api/balances/ton/ton-center.service';
import type { SwapQuoteCommand } from '../../domain/models/swap-quote-request';
import type { SwapExecutionPackage } from '../../domain/models/swap-quote';

const command: SwapQuoteCommand = {
    originAsset: 'nep141:usdc.near',
    sourceAssetId: 'nep141:usdc.near',
    destinationAsset: 'nep141:wrap.near',
    amount: '146146',
    network: 'near:mainnet',
    authMethod: 'near',
    signerId: 'alice.near',
    recipient: 'alice.near',
    recipientType: 'DESTINATION_CHAIN',
    depositType: 'ORIGIN_CHAIN',
    refundType: 'ORIGIN_CHAIN',
    swapType: 'EXACT_INPUT',
    slippageTolerance: 100,
    deadline: new Date(Date.now() + 600000).toISOString(),
};
const asset = {
    assetId: command.originAsset,
    defuseAssetId: command.originAsset,
    symbol: 'USDC',
    decimals: 6,
    blockchain: 'near',
    contractAddress: 'usdc.near',
};
const execution: SwapExecutionPackage = {
    providerId: 'one-click',
    mode: 'deposit_address',
    protocol: '1click',
    requiredAction: 'deposit',
    payload: { depositAddress: 'deposit.near' },
};

describe('wallet funding preparation', () => {
    let adapter: WalletFundingAdapter;
    let tokenBalance: string;
    let nativeBalance: string;
    const rpc = { request: jest.fn() };
    const ton = { getNativeBalance: jest.fn() };
    beforeEach(async () => {
        tokenBalance = '146146';
        nativeBalance = '10000000000000000000000000';
        rpc.request.mockImplementation(
            async (_network: string, method: string, args: { method_name?: string; request_type?: string }) => {
                let result: unknown;
                if (method === 'gas_price') result = { gas_price: '100000000' };
                else if (method === 'EXPERIMENTAL_protocol_config')
                    result = { runtime_config: { storage_amount_per_byte: '10000000000000000000' } };
                else if (args.request_type === 'view_account')
                    result = { amount: nativeBalance, locked: '0', storage_usage: 100 };
                else
                    result = {
                        result: [
                            ...Buffer.from(
                                JSON.stringify(
                                    args.method_name === 'ft_balance_of'
                                        ? tokenBalance
                                        : args.method_name === 'storage_balance_bounds'
                                          ? { min: '1250000000000000000000' }
                                          : null,
                                ),
                            ),
                        ],
                    };
                return { result, providerAlias: 'test' };
            },
        );
        const module = await Test.createTestingModule({
            providers: [
                WalletFundingAdapter,
                { provide: ChainRpcService, useValue: rpc },
                { provide: TonCenterService, useValue: ton },
            ],
        }).compile();
        adapter = module.get(WalletFundingAdapter);
    });
    it('subtracts storage and a gas buffer from native Max and clamps exhausted balances to zero', async () => {
        expect(await adapter.nativeMaximum('near:mainnet', 'alice.near')).toBe(
            (BigInt(nativeBalance) - 100n * 10000000000000000000n - 1000000000n * 150000000000000n).toString(),
        );
        nativeBalance = '1';
        expect(await adapter.nativeMaximum('near:mainnet', 'alice.near')).toBe('0');
        await expect(adapter.nativeMaximum('unsupported:1', 'alice.near')).rejects.toThrow('not supported');
    });

    it('reserves twice the sampled EVM gas cost using atomic integers', async () => {
        rpc.request.mockImplementation(async (_network: string, method: string) => ({
            result: method === 'eth_getBalance' ? '0x10000000000000001' : method === 'eth_gasPrice' ? '0xa' : '0x5208',
        }));
        expect(await adapter.nativeMaximum('eip155:1', '0x123')).toBe(
            (0x10000000000000001n - 10n * 21000n * 2n).toString(),
        );
    });

    it('reserves TON fees and clamps a smaller native balance to zero', async () => {
        ton.getNativeBalance.mockResolvedValueOnce('100000000').mockResolvedValueOnce('10000000');
        expect(await adapter.nativeMaximum('ton:mainnet', 'wallet')).toBe('80000000');
        expect(await adapter.nativeMaximum('ton:mainnet', 'wallet')).toBe('0');
    });

    it('binds USDC atomics, token contract, network and required storage to the prepared deposit', async () => {
        await expect(adapter.prepare(command, asset, execution)).resolves.toMatchObject({
            kind: 'near-token',
            amount: '146146',
            tokenContract: 'usdc.near',
            destination: 'deposit.near',
            storageDeposit: '1250000000000000000000',
            sender: 'alice.near',
        });
    });
    it.each([true, false])(
        'prepares staging NEAR/USDC routes without confusing native and token funding (native=%s, PR 266)',
        async (native) => {
            const contract = '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1';
            const usdcId = `nep141:${contract}`;
            const nearId = 'nep141:wrap.near';
            const module = await Test.createTestingModule({
                providers: [
                    AssetsService,
                    AssetRegistryAdapter,
                    { provide: ConfigService, useValue: new ConfigService() },
                    {
                        provide: OneClickApiHttpClient,
                        useValue: {
                            getTokens: jest.fn().mockResolvedValue([
                                {
                                    assetId: usdcId,
                                    symbol: 'USDC',
                                    decimals: 6,
                                    blockchain: 'near',
                                    contractAddress: contract,
                                },
                                {
                                    assetId: nearId,
                                    symbol: 'wNEAR',
                                    decimals: 24,
                                    blockchain: 'near',
                                    contractAddress: 'wrap.near',
                                },
                            ]),
                        },
                    },
                ],
            }).compile();
            const registry = module.get(AssetRegistryAdapter);
            const originAsset = native ? nearId : usdcId;
            const destinationAsset = native ? usdcId : nearId;
            const sourceAssetId = native ? 'near:native' : usdcId;
            const registered = await registry.findById(originAsset);
            if (!registered) throw new Error('Expected staging origin route in registry');
            expect(await registry.findById(destinationAsset)).toMatchObject({ assetId: destinationAsset });
            expect(await registry.findById('near:native')).toBeUndefined();
            const result = await adapter.prepare(
                { ...command, originAsset, destinationAsset, sourceAssetId },
                registered,
                execution,
            );
            expect(result).toMatchObject({
                kind: native ? 'near-native' : 'near-token',
                assetId: sourceAssetId,
                executionAssetId: originAsset,
                network: 'near:mainnet',
                amount: command.amount,
            });
            if (native) expect(result.tokenContract).toBeUndefined();
            else expect(result.tokenContract).toBe(contract);
            expect(rpc.request).toHaveBeenCalledWith(
                'near:mainnet',
                'query',
                expect.objectContaining({
                    request_type: 'view_account',
                    account_id: command.signerId,
                }),
            );
            await module.close();
        },
    );

    it('rejects insufficient tokens or native fees before returning executable funding', async () => {
        tokenBalance = '146145';
        await expect(adapter.prepare(command, asset, execution)).rejects.toThrow('Insufficient token');
        tokenBalance = '146146';
        nativeBalance = '1';
        await expect(adapter.prepare(command, asset, execution)).rejects.toThrow('Insufficient NEAR');
    });
    it('rejects wallet/network and asset mismatches before private RPC', async () => {
        rpc.request.mockClear();
        await expect(adapter.prepare({ ...command, network: 'eip155:1' }, asset, execution)).rejects.toThrow('network');
        await expect(adapter.prepare({ ...command, sourceAssetId: 'near:native' }, asset, execution)).rejects.toThrow(
            'Native NEAR',
        );
        expect(rpc.request).not.toHaveBeenCalled();
    });
});

describe('EVM and TON funding boundaries', () => {
    const rpc = { request: jest.fn() };
    const ton = {
        getNativeBalance: jest.fn(),
        getJettonBalance: jest.fn(),
        getJettonWalletAddress: jest.fn(),
    };
    let adapter: WalletFundingAdapter;
    const sender = `0x${'11'.repeat(20)}`;
    const destination = `0x${'22'.repeat(20)}`;
    const contract = `0x${'33'.repeat(20)}`;
    const tonSender = `0:${'11'.repeat(32)}`;
    const tonDestination = `0:${'22'.repeat(32)}`;
    const tonContract = `0:${'33'.repeat(32)}`;
    const tonWallet = `0:${'44'.repeat(32)}`;
    function prepare(blockchain: 'eth' | 'ton', contractAddress?: string, route?: string) {
        const id = route ?? `token:${blockchain}`;
        return adapter.prepare(
            {
                ...command,
                signerId: blockchain === 'eth' ? sender : tonSender,
                authMethod: blockchain === 'eth' ? 'evm' : 'ton',
                network: blockchain === 'eth' ? 'eip155:1' : 'ton:mainnet',
                originAsset: id,
                sourceAssetId: id,
            },
            { ...asset, assetId: id, defuseAssetId: id, blockchain, contractAddress },
            { ...execution, payload: { depositAddress: blockchain === 'eth' ? destination : tonDestination } },
        );
    }
    beforeEach(async () => {
        jest.resetAllMocks();
        rpc.request.mockImplementation(async (_network: string, method: string) => ({
            result: method === 'eth_estimateGas' ? '0x5208' : method === 'eth_gasPrice' ? '0x1' : '0xffffffffff',
        }));
        ton.getNativeBalance.mockResolvedValue('1000000000');
        ton.getJettonBalance.mockResolvedValue('146146');
        ton.getJettonWalletAddress.mockResolvedValue(tonWallet);
        const module = await Test.createTestingModule({
            providers: [
                WalletFundingAdapter,
                { provide: ChainRpcService, useValue: rpc },
                { provide: TonCenterService, useValue: ton },
            ],
        }).compile();
        adapter = module.get(WalletFundingAdapter);
    });
    it('funds registered native ETH with exact value and estimates the same transaction', async () => {
        await expect(prepare('eth', undefined, 'nep141:eth.omft.near')).resolves.toMatchObject({
            kind: 'evm-native',
            amount: '146146',
        });
        expect(rpc.request).toHaveBeenCalledWith('eip155:1', 'eth_estimateGas', [
            { from: sender, to: destination, value: '0x23ae2' },
        ]);
    });
    it('funds ERC20 with the registered contract and no native principal', async () => {
        await expect(prepare('eth', contract)).resolves.toMatchObject({ kind: 'evm-token', tokenContract: contract });
        expect(rpc.request).toHaveBeenCalledWith('eip155:1', 'eth_estimateGas', [
            expect.objectContaining({ to: contract, value: '0x0', data: expect.stringMatching(/^0xa9059cbb/) }),
        ]);
    });
    it('rejects insufficient ERC20, insufficient native gas, and unavailable RPC', async () => {
        rpc.request.mockResolvedValueOnce({ result: '0x1' });
        await expect(prepare('eth', contract)).rejects.toThrow('Insufficient token');
        rpc.request.mockImplementation(async () => ({ result: '0x1' }));
        await expect(prepare('eth', undefined, 'nep141:eth.omft.near')).rejects.toThrow('Insufficient native');
        rpc.request.mockRejectedValue(new Error('RPC unavailable'));
        await expect(prepare('eth', contract)).rejects.toThrow('RPC unavailable');
    });
    it('never infers a native token from missing or malformed transfer metadata', async () => {
        await expect(prepare('eth')).rejects.toThrow('registered EVM');
        await expect(prepare('eth', 'broken')).rejects.toThrow('Invalid ERC');
        await expect(prepare('ton')).rejects.toThrow('registered jetton');
        expect(rpc.request).not.toHaveBeenCalled();
    });
    it('recognizes native TON by registry ID even when its display symbol differs', async () => {
        await expect(prepare('ton', undefined, 'nep245:v2_1.omni.hot.tg:1117_')).resolves.toMatchObject({
            kind: 'ton-native',
            destination: tonDestination,
        });
        expect(ton.getJettonWalletAddress).not.toHaveBeenCalled();
    });
    it('resolves the sender jetton wallet server-side and checks token and native fees', async () => {
        await expect(prepare('ton', tonContract)).resolves.toMatchObject({
            kind: 'ton-token',
            jettonWallet: tonWallet,
            tokenContract: tonContract,
        });
        expect(ton.getJettonWalletAddress).toHaveBeenCalledWith('ton:mainnet', tonSender, tonContract);
        ton.getJettonBalance.mockResolvedValueOnce('146145');
        await expect(prepare('ton', tonContract)).rejects.toThrow('Insufficient jetton');
        ton.getNativeBalance.mockResolvedValue('59999999');
        await expect(prepare('ton', tonContract)).rejects.toThrow('Insufficient TON');
        ton.getNativeBalance.mockResolvedValue('1');
        await expect(prepare('ton', undefined, 'nep245:v2_1.omni.hot.tg:1117_')).rejects.toThrow('Insufficient TON');
    });
});

describe('NEAR Intents funding leg', () => {
    const rpc = { request: jest.fn() };
    let adapter: WalletFundingAdapter;
    let views: Record<string, unknown>;
    let nativeBalance: string;
    let viewBlockHeight: number;
    const intentsCommand: SwapQuoteCommand = {
        ...command,
        originAsset: 'nep141:wrap.near',
        sourceAssetId: 'near:native',
        destinationAsset: 'nep141:bnb.omdep.near',
        amount: '5000000000000000000000000',
        signerId: 'alice.near',
        nearSignerPublicKey: `ed25519:${'A'.repeat(43)}`,
        recipient: '0x238157d1f30beb137a82f8ec97d3600297c2f53b',
        depositType: 'INTENTS',
        refundType: 'INTENTS',
    };
    const wrapAsset = {
        assetId: 'nep141:wrap.near',
        defuseAssetId: 'nep141:wrap.near',
        symbol: 'wNEAR',
        decimals: 24,
        blockchain: 'near',
        contractAddress: 'wrap.near',
        nearTokenContract: 'wrap.near',
        nativeFundingSourceAssetId: 'near:native',
    };

    beforeEach(async () => {
        nativeBalance = '100000000000000000000000000';
        viewBlockHeight = 200;
        views = {
            'intents.near.has_public_key': true,
            'intents.near.mt_balance_of': '0',
            'wrap.near.storage_balance_of:intents.near': { total: '1', available: '0' },
            'wrap.near.storage_balance_of:alice.near': null,
            'wrap.near.storage_balance_bounds': { min: '1250000000000000000000' },
            'usdt.tether-token.near.storage_balance_of:intents.near': { total: '1', available: '0' },
            'usdt.tether-token.near.ft_balance_of': '9000000',
        };
        rpc.request.mockReset();
        rpc.request.mockImplementation(
            async (
                _network: string,
                method: string,
                args: { account_id?: string; method_name?: string; request_type?: string; args_base64?: string },
            ) => {
                if (method === 'gas_price') return { result: { gas_price: '100000000' } };
                if (method === 'block') return { result: { header: { height: 195 } } };
                if (method === 'EXPERIMENTAL_protocol_config')
                    return { result: { runtime_config: { storage_amount_per_byte: '10000000000000000000' } } };
                if (args.request_type === 'view_account')
                    return { result: { amount: nativeBalance, locked: '0', storage_usage: 100 } };
                const callArgs = JSON.parse(Buffer.from(args.args_base64 ?? '', 'base64').toString('utf8'));
                const key =
                    args.method_name === 'storage_balance_of'
                        ? `${args.account_id}.storage_balance_of:${callArgs.account_id}`
                        : `${args.account_id}.${args.method_name}`;
                return {
                    result: {
                        result: [...Buffer.from(JSON.stringify(views[key] ?? null))],
                        block_height: viewBlockHeight,
                    },
                };
            },
        );
        const module = await Test.createTestingModule({
            providers: [
                WalletFundingAdapter,
                { provide: ChainRpcService, useValue: rpc },
                { provide: TonCenterService, useValue: { getNativeBalance: jest.fn() } },
            ],
        }).compile();
        adapter = module.get(WalletFundingAdapter);
    });

    it.each(['nep141:wrap.near', '1cs_v1:near:nep141:wrap.near'])('reads balance for %s', async (id) => {
        views['intents.near.mt_balance_of'] = '6000000000000000000000000';
        const funding = await adapter.prepareIntentsFunding(intentsCommand, { ...wrapAsset, defuseAssetId: id });
        expect(funding).toEqual({
            version: '1.0.0',
            network: 'near:mainnet',
            assetId: 'near:native',
            executionAssetId: id,
            account: 'alice.near',
            intentsContract: 'intents.near',
            tokenContract: 'wrap.near',
            signerPublicKey: intentsCommand.nearSignerPublicKey,
            required: intentsCommand.amount,
            intentsBalance: '6000000000000000000000000',
        });
        expect(rpc.request).toHaveBeenCalledWith(
            'near:mainnet',
            'query',
            expect.objectContaining({
                account_id: 'intents.near',
                method_name: 'mt_balance_of',
                args_base64: Buffer.from(
                    JSON.stringify({ account_id: 'alice.near', token_id: 'nep141:wrap.near' }),
                ).toString('base64'),
            }),
        );
    });

    it('registers, wraps and deposits only the native NEAR shortfall into Intents', async () => {
        views['intents.near.mt_balance_of'] = '1000000000000000000000000';
        const funding = await adapter.prepareIntentsFunding(intentsCommand, wrapAsset);
        expect(funding.deposit).toEqual({
            kind: 'near-native-wrap',
            tokenContract: 'wrap.near',
            amount: '4000000000000000000000000',
            actions: [
                {
                    methodName: 'storage_deposit',
                    args: { account_id: 'alice.near', registration_only: true },
                    gas: '30000000000000',
                    deposit: '1250000000000000000000',
                },
                { methodName: 'near_deposit', args: {}, gas: '10000000000000', deposit: '4000000000000000000000000' },
                {
                    methodName: 'ft_transfer_call',
                    args: { receiver_id: 'intents.near', amount: '4000000000000000000000000', msg: 'alice.near' },
                    gas: '100000000000000',
                    deposit: '1',
                },
            ],
        });
    });

    it('omits wrap.near registration for a registered signer', async () => {
        views['wrap.near.storage_balance_of:alice.near'] = { total: '1', available: '0' };
        const funding = await adapter.prepareIntentsFunding(intentsCommand, wrapAsset);
        expect(funding.deposit?.actions.map((action) => action.methodName)).toEqual([
            'near_deposit',
            'ft_transfer_call',
        ]);
    });

    it('deposits a NEP-141 token with ft_transfer_call only', async () => {
        const usdt = {
            ...wrapAsset,
            assetId: 'nep141:usdt.tether-token.near',
            defuseAssetId: 'nep141:usdt.tether-token.near',
            symbol: 'USDT',
            decimals: 6,
            contractAddress: 'usdt.tether-token.near',
            nearTokenContract: 'usdt.tether-token.near',
            nativeFundingSourceAssetId: undefined,
        };
        const funding = await adapter.prepareIntentsFunding(
            {
                ...intentsCommand,
                originAsset: usdt.assetId,
                sourceAssetId: usdt.assetId,
                amount: '2500000',
            },
            usdt,
        );
        expect(funding.deposit).toEqual({
            kind: 'near-token',
            tokenContract: 'usdt.tether-token.near',
            amount: '2500000',
            actions: [
                {
                    methodName: 'ft_transfer_call',
                    args: { receiver_id: 'intents.near', amount: '2500000', msg: 'alice.near' },
                    gas: '100000000000000',
                    deposit: '1',
                },
            ],
        });
    });

    it('rejects a shortfall the wallet cannot cover and non-NEAR wallets', async () => {
        nativeBalance = '1000000000000000000000000';
        await expect(adapter.prepareIntentsFunding(intentsCommand, wrapAsset)).rejects.toThrow('Insufficient NEAR');
        await expect(
            adapter.prepareIntentsFunding({ ...intentsCommand, authMethod: 'evm' }, wrapAsset),
        ).rejects.toThrow('requires a NEAR wallet');
    });

    it('requires the active key on the Intents account before reading balance or preparing a top-up', async () => {
        views['intents.near.has_public_key'] = false;
        await expect(adapter.prepareIntentsFunding(intentsCommand, wrapAsset)).rejects.toThrow('Register this wallet');
        expect(rpc.request).toHaveBeenCalledTimes(1);
        expect(rpc.request).toHaveBeenCalledWith(
            'near:mainnet',
            'query',
            expect.objectContaining({
                method_name: 'has_public_key',
                args_base64: Buffer.from(
                    JSON.stringify({ account_id: 'alice.near', public_key: intentsCommand.nearSignerPublicKey }),
                ).toString('base64'),
            }),
        );
    });

    it('includes every native attachment and the generated gas reserve at the spendable boundary', async () => {
        const cost =
            BigInt(intentsCommand.amount) +
            1_250_000_000_000_000_000_000n +
            1n +
            150_000_000_000_000n * 1_000_000_000n +
            1_000_000_000_000_000_000_000n;
        nativeBalance = (cost - 1n).toString();
        await expect(adapter.prepareIntentsFunding(intentsCommand, wrapAsset)).rejects.toThrow('Insufficient NEAR');
        nativeBalance = cost.toString();
        await expect(adapter.prepareIntentsFunding(intentsCommand, wrapAsset)).resolves.toHaveProperty('deposit');
    });

    it('keeps an unobserved top-up pending and propagates other RPC failures', async () => {
        const input = {
            account: 'alice.near',
            tokenContract: 'wrap.near',
            required: '100',
            amount: '80',
            createdAt: new Date(1_000),
            transactionHash: 'A'.repeat(44),
        };
        rpc.request.mockRejectedValueOnce(new NearTransactionUnknownError());
        await expect(adapter.checkIntentsTopUp(input)).resolves.toBe('PENDING');
        expect(rpc.request).toHaveBeenCalledTimes(1);

        rpc.request.mockRejectedValueOnce(new Error('RPC provider rejected the request'));
        await expect(adapter.checkIntentsTopUp(input)).rejects.toThrow('RPC provider rejected the request');
        expect(rpc.request).toHaveBeenCalledTimes(2);
    });

    it('checks final credit or a settled top-up without requesting another quote', async () => {
        const input = {
            account: 'alice.near',
            tokenContract: 'wrap.near',
            required: '100',
            amount: '80',
            createdAt: new Date(1_000),
            transactionHash: 'A'.repeat(44),
        };
        const transaction = {
            signer_id: 'alice.near',
            receiver_id: 'wrap.near',
            actions: [
                {
                    FunctionCall: {
                        method_name: 'ft_transfer_call',
                        args: Buffer.from(
                            JSON.stringify({
                                receiver_id: 'intents.near',
                                msg: 'alice.near',
                                amount: '80',
                            }),
                        ).toString('base64'),
                    },
                },
            ],
        };
        rpc.request.mockResolvedValueOnce({ result: { final_execution_status: 'EXECUTED', transaction } });
        await expect(adapter.checkIntentsTopUp(input)).resolves.toBe('PENDING');
        const replyFinal = (timestamp_nanosec: string) =>
            rpc.request
                .mockResolvedValueOnce({
                    result: {
                        final_execution_status: 'FINAL',
                        transaction,
                        transaction_outcome: { block_hash: 'transaction-block' },
                        receipts_outcome: [{ block_hash: 'receipt-block' }],
                    },
                })
                .mockResolvedValueOnce({ result: { header: { timestamp_nanosec, height: 190 } } });
        replyFinal('999999999');
        await expect(adapter.checkIntentsTopUp(input)).rejects.toThrow('predates');
        viewBlockHeight = 194;
        replyFinal('1000000000');
        await expect(adapter.checkIntentsTopUp(input)).resolves.toBe('PENDING');
        viewBlockHeight = 200;
        replyFinal('1000000000');
        await expect(adapter.checkIntentsTopUp(input)).resolves.toBe('FINAL_WITHOUT_CREDIT');
        views['intents.near.mt_balance_of'] = '100';
        replyFinal('1000000000');
        await expect(adapter.checkIntentsTopUp(input)).resolves.toBe('CREDITED');
        rpc.request.mockResolvedValueOnce({
            result: {
                final_execution_status: 'FINAL',
                transaction: {
                    ...transaction,
                    signer_id: 'other.near',
                },
            },
        });
        await expect(adapter.checkIntentsTopUp(input)).rejects.toThrow('does not match');
    });

    it('fails closed when the Intents balance cannot be read', async () => {
        views['intents.near.mt_balance_of'] = { unexpected: true };
        await expect(adapter.prepareIntentsFunding(intentsCommand, wrapAsset)).rejects.toThrow(
            'NEAR Intents balance is unavailable',
        );
    });
});
