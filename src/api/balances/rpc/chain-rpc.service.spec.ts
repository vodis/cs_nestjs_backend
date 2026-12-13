import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import { ChainRpcService } from './chain-rpc.service';
import { NearTransactionUnknownError } from './chain-rpc.types';

const endpointConfig = JSON.stringify({
    'near:mainnet': [
        { alias: 'near-primary', url: 'https://primary.rpc.example' },
        { alias: 'near-secondary', url: 'https://secondary.rpc.example' },
    ],
});

function createService(values: Record<string, unknown> = {}) {
    const post = jest.fn();
    const http = { axiosRef: { post } } as unknown as HttpService;
    const config = new ConfigService({ CHAIN_RPC_ENDPOINTS_JSON: endpointConfig, ...values });
    return { service: new ChainRpcService(config, http), post };
}

describe('ChainRpcService', () => {
    it('reports the structured NEAR unknown transaction without penalizing the endpoint', async () => {
        const { service, post } = createService({ RPC_FAILURE_THRESHOLD: 1 });
        post.mockResolvedValueOnce({ data: { result: { chain_id: 'mainnet' } } });
        post.mockResolvedValueOnce({
            data: {
                error: {
                    code: -32000,
                    message: 'Server error',
                    name: 'HANDLER_ERROR',
                    cause: { name: 'UNKNOWN_TRANSACTION' },
                },
            },
        });
        post.mockResolvedValueOnce({ data: { result: { final_execution_status: 'FINAL' } } });

        const params = { wait_until: 'NONE' };
        await expect(service.request('near:mainnet', 'tx', params)).rejects.toBeInstanceOf(NearTransactionUnknownError);
        await expect(service.request('near:mainnet', 'tx', params)).resolves.toEqual({
            result: { final_execution_status: 'FINAL' },
            providerAlias: 'near-primary',
        });
        expect(post).toHaveBeenCalledTimes(3);
    });

    it('preserves other NEAR transaction lookup failures', async () => {
        const { service, post } = createService();
        post.mockResolvedValueOnce({ data: { result: { chain_id: 'mainnet' } } });
        post.mockResolvedValueOnce({
            data: {
                error: {
                    code: -32000,
                    message: 'UNKNOWN_TRANSACTION',
                    name: 'HANDLER_ERROR',
                    cause: { name: 'DOES_NOT_TRACK_SHARD' },
                },
            },
        });

        const result = service.request('near:mainnet', 'tx', { wait_until: 'NONE' });
        await expect(result).rejects.toThrow('RPC provider rejected the request');
        await expect(result).rejects.not.toBeInstanceOf(NearTransactionUnknownError);
    });

    it('only probes JSON-RPC networks in a mixed centralized map at startup', async () => {
        const { service, post } = createService({
            NODE_ENV: 'production',
            CHAIN_RPC_ENDPOINTS_JSON: JSON.stringify({
                'eip155:56': [{ alias: 'bsc', url: 'https://evm.example' }],
                'oneclick:stellar': [{ alias: 'horizon', url: 'https://stellar.example' }],
                'ton:mainnet': [{ alias: 'ton', url: 'https://ton.example' }],
            }),
        });
        post.mockResolvedValue({ data: { result: '0x38' } });
        await service.onModuleInit();
        expect(post).toHaveBeenCalledTimes(1);
        expect(post.mock.calls[0][0]).toBe('https://evm.example');
        await expect(service.request('oneclick:stellar', 'eth_chainId', [])).rejects.toThrow('not configured');
    });
    it('rejects a wrong Solana genesis before requesting balances', async () => {
        const network = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
        const { service, post } = createService({
            CHAIN_RPC_ENDPOINTS_JSON: JSON.stringify({
                [network]: [{ alias: 'solana', url: 'https://solana.example' }],
            }),
        });
        post.mockResolvedValue({ data: { result: 'devnet-genesis' } });
        await expect(service.request(network, 'getBalance', [])).rejects.toThrow('wrong Solana network');
        expect(post).toHaveBeenCalledTimes(1);
        expect(post.mock.calls[0][1].method).toBe('getGenesisHash');
    });

    it('retries an entire batch on the secondary after a retryable primary failure', async () => {
        const { service, post } = createService();
        post.mockResolvedValueOnce({ data: { result: { chain_id: 'mainnet' } } });
        post.mockRejectedValueOnce({ isAxiosError: true, code: 'ECONNABORTED' });
        post.mockResolvedValueOnce({ data: { result: { chain_id: 'mainnet' } } });
        post.mockResolvedValueOnce({ data: { result: { amount: '42' } } });

        const result = await service.requestBatch('near:mainnet', [
            { key: 'near:native', method: 'query', params: { request_type: 'view_account' } },
        ]);

        expect(result.providerAlias).toBe('near-secondary');
        expect(result.items).toEqual([{ key: 'near:native', result: { amount: '42' } }]);
        expect(post.mock.calls.map((call) => call[0])).toEqual([
            'https://primary.rpc.example',
            'https://primary.rpc.example',
            'https://secondary.rpc.example',
            'https://secondary.rpc.example',
        ]);
        expect(post.mock.calls.every((call) => !Array.isArray(call[1]))).toBe(true);
    });

    it('rejects a wrong-chain primary and uses a verified secondary', async () => {
        const { service, post } = createService();
        post.mockResolvedValueOnce({ data: { result: { chain_id: 'testnet' } } });
        post.mockResolvedValueOnce({ data: { result: { chain_id: 'mainnet' } } });
        post.mockResolvedValueOnce({ data: { result: { amount: '7' } } });

        const result = await service.request<{ amount: string }>('near:mainnet', 'query', {});

        expect(result).toEqual({ result: { amount: '7' }, providerAlias: 'near-secondary' });
    });

    it.each([
        ['eip155:56', '0x38'],
        ['eip155:8453', '0x2105'],
    ])('verifies independently configured EVM network %s', async (network, rpcChainId) => {
        const { service, post } = createService({
            CHAIN_RPC_ENDPOINTS_JSON: JSON.stringify({
                [network]: [{ alias: 'evm-primary', url: 'https://evm.rpc.example' }],
            }),
        });
        post.mockResolvedValueOnce({ data: { result: rpcChainId } });
        post.mockResolvedValueOnce({ data: { result: '0x2a' } });

        const result = await service.request<string>(network, 'eth_getBalance', []);

        expect(result).toEqual({ result: '0x2a', providerAlias: 'evm-primary' });
        expect(post.mock.calls[0][1]).toEqual(expect.objectContaining({ method: 'eth_chainId' }));
    });

    it('rejects an endpoint for a different EVM network and verifies the next provider', async () => {
        const { service, post } = createService({
            CHAIN_RPC_ENDPOINTS_JSON: JSON.stringify({
                'eip155:8453': [
                    { alias: 'wrong-network', url: 'https://wrong.rpc.example' },
                    { alias: 'base-primary', url: 'https://base.rpc.example' },
                ],
            }),
        });
        post.mockResolvedValueOnce({ data: { result: '0x1' } });
        post.mockResolvedValueOnce({ data: { result: '0x2105' } });
        post.mockResolvedValueOnce({ data: { result: '0x2a' } });

        const result = await service.request<string>('eip155:8453', 'eth_getBalance', []);

        expect(result).toEqual({ result: '0x2a', providerAlias: 'base-primary' });
        expect(post.mock.calls.map((call) => call[0])).toEqual([
            'https://wrong.rpc.example',
            'https://base.rpc.example',
            'https://base.rpc.example',
        ]);
    });

    it('rejects an unsupported CAIP-2 namespace during endpoint configuration', () => {
        expect(() =>
            createService({
                CHAIN_RPC_ENDPOINTS_JSON: JSON.stringify({
                    'solana:mainnet': [{ alias: 'solana-primary', url: 'https://solana.rpc.example' }],
                }),
            }),
        ).toThrow('Invalid RPC endpoint list for solana:mainnet');
    });

    it('keeps deterministic batch item errors as partial results', async () => {
        const { service, post } = createService();
        post.mockResolvedValueOnce({ data: { result: { chain_id: 'mainnet' } } });
        post.mockResolvedValueOnce({ data: { result: { amount: '7' } } });
        post.mockResolvedValueOnce({ data: { error: { code: -32602, message: 'Unknown contract' } } });

        const result = await service.requestBatch('near:mainnet', [
            { key: 'near:native', method: 'query', params: {} },
            { key: 'nep141:missing.near', method: 'query', params: {} },
        ]);

        expect(result.items).toEqual([
            { key: 'near:native', result: { amount: '7' } },
            {
                key: 'nep141:missing.near',
                error: 'RPC provider rejected the request',
                providerError: { code: -32602, message: 'Unknown contract' },
            },
        ]);
        expect(post).toHaveBeenCalledTimes(3);
        expect(post.mock.calls.every((call) => !Array.isArray(call[1]))).toBe(true);
    });

    it('opens the primary circuit and skips it until cooldown', async () => {
        const { service, post } = createService({ RPC_FAILURE_THRESHOLD: 1, RPC_COOLDOWN_MS: 60000 });
        post.mockResolvedValueOnce({ data: { result: { chain_id: 'mainnet' } } });
        post.mockRejectedValueOnce({ isAxiosError: true, response: { status: 503 } });
        post.mockResolvedValueOnce({ data: { result: { chain_id: 'mainnet' } } });
        post.mockResolvedValueOnce({ data: { result: { amount: '1' } } });
        post.mockResolvedValueOnce({ data: { result: { amount: '2' } } });

        await service.request('near:mainnet', 'query', {});
        const second = await service.request<{ amount: string }>('near:mainnet', 'query', {});

        expect(second.providerAlias).toBe('near-secondary');
        expect(second.result.amount).toBe('2');
        expect(post.mock.calls.filter((call) => call[0] === 'https://primary.rpc.example')).toHaveLength(2);
    });

    it('accepts startup failover while verifying every configured production network', async () => {
        const { service, post } = createService({
            NODE_ENV: 'production',
            CHAIN_RPC_ENDPOINTS_JSON: JSON.stringify({
                'near:mainnet': [
                    { alias: 'near-primary', url: 'https://near-primary.rpc.example' },
                    { alias: 'near-secondary', url: 'https://near-secondary.rpc.example' },
                ],
                'eip155:8453': [{ alias: 'base-primary', url: 'https://base.rpc.example' }],
            }),
        });
        post.mockRejectedValueOnce({ isAxiosError: true, code: 'ECONNABORTED' });
        post.mockResolvedValueOnce({ data: { result: { chain_id: 'mainnet' } } });
        post.mockResolvedValueOnce({ data: { result: '0x2105' } });

        await service.onModuleInit();

        expect(post.mock.calls.map((call) => call[1].method)).toEqual(['status', 'status', 'eth_chainId']);
    });

    it('fails startup when no provider serves a configured production network', async () => {
        const { service, post } = createService({ NODE_ENV: 'production' });
        post.mockRejectedValue({ isAxiosError: true, code: 'ECONNABORTED' });

        await expect(service.onModuleInit()).rejects.toThrow(
            'RPC startup verification failed for near:mainnet: RPC provider request timed out',
        );
    });

    it('fails closed when production does not provide the secret endpoint map', async () => {
        const post = jest.fn();
        const service = new ChainRpcService(
            new ConfigService({ NODE_ENV: 'production', NEAR_RPC_URL: 'https://rpc.mainnet.near.org' }),
            { axiosRef: { post } } as unknown as HttpService,
        );
        await expect(service.onModuleInit()).rejects.toThrow('CHAIN_RPC_ENDPOINTS_JSON is required in production');
    });
});
