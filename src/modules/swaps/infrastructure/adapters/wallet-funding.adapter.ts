import { SOLANA_MAINNET, BITCOIN_MAINNET } from '@vodis/cs-assets';
import { SolanaFundingService } from '../../../../api/balances/solana-funding.service';
import { BitcoinBalanceService } from '../../../../api/balances/bitcoin-balance.service';
import { EVM_NETWORKS, isNativeProviderRoute, nativeFundingSourceAssetId } from '@vodis/cs-assets/one-click';
import { Interface } from 'ethers';
import { BadRequestException, Injectable, Optional, ServiceUnavailableException } from '@nestjs/common';
import { Address } from '@ton/core';
import { ChainRpcService } from '../../../../api/balances/rpc/chain-rpc.service';
import { NearTransactionUnknownError } from '../../../../api/balances/rpc/chain-rpc.types';
import { TonCenterService } from '../../../../api/balances/ton/ton-center.service';
import {
    NEAR_INTENTS_CONTRACT,
    type IntentsDepositAction,
    type IntentsFunding,
    type IntentsTopUpStatus,
    type WalletFunding,
    type WalletFundingPort,
} from '../../application/ports/wallet-funding.port';
import type { AssetRegistryEntry } from '../../domain/models/asset-registry-entry';
import {
    INTENTS_FUNDING_VERSION,
    NEAR_INTENTS_SIGNING_KEY_PATTERN,
    type SwapQuoteCommand,
} from '../../domain/models/swap-quote-request';
import type { SwapExecutionPackage } from '../../domain/models/swap-quote';
import { SwapAddressValidationService } from '../../domain/services/swap-address-validation.service';

function nearReceiptGasPrice(value: string): bigint {
    const gasPrice = BigInt(value);
    return gasPrice < 1_000_000_000n ? 1_000_000_000n : gasPrice;
}

@Injectable()
export class WalletFundingAdapter implements WalletFundingPort {
    constructor(
        private readonly rpc: ChainRpcService,
        private readonly ton: TonCenterService,
        @Optional() private readonly solana?: SolanaFundingService,
        @Optional() private readonly bitcoin?: BitcoinBalanceService,
    ) {}

    /** Conservative native Max estimate; final preparation validates the actual transfer again. */
    async nativeMaximum(network: string, account: string): Promise<string> {
        let balance: bigint;
        let reserve: bigint;
        if (network === SOLANA_MAINNET) {
            if (!this.solana) throw new ServiceUnavailableException('Solana funding is unavailable');
            balance = await this.solana.nativeBalance(account);
            reserve = 10000n;
        } else if (network === BITCOIN_MAINNET) {
            if (!this.bitcoin) throw new ServiceUnavailableException('Bitcoin funding is unavailable');
            ({ balance, reserve } = await this.bitcoin.funds(account));
        } else if (network === 'near:mainnet') {
            const [state, protocol, gas] = await Promise.all([
                this.rpc.request<{ amount: string; locked: string; storage_usage: number }>(network, 'query', {
                    request_type: 'view_account',
                    finality: 'final',
                    account_id: account,
                }),
                this.rpc.request<{ runtime_config: { storage_amount_per_byte: string } }>(
                    network,
                    'EXPERIMENTAL_protocol_config',
                    { finality: 'final' },
                ),
                this.rpc.request<{ gas_price: string }>(network, 'gas_price', [null]),
            ]);
            balance = BigInt(state.result.amount);
            const storage =
                BigInt(state.result.storage_usage) * BigInt(protocol.result.runtime_config.storage_amount_per_byte) -
                BigInt(state.result.locked);
            reserve = (storage > 0n ? storage : 0n) + nearReceiptGasPrice(gas.result.gas_price) * 150_000_000_000_000n;
        } else if (network === 'ton:mainnet') {
            balance = BigInt(await this.ton.getNativeBalance(network, account));
            reserve = 20_000_000n;
        } else if (Object.values(EVM_NETWORKS).includes(network)) {
            const [state, price, gas] = await Promise.all([
                this.rpc.request<string>(network, 'eth_getBalance', [account, 'latest']),
                this.rpc.request<string>(network, 'eth_gasPrice', []),
                this.rpc.request<string>(network, 'eth_estimateGas', [{ from: account, to: account, value: '0x0' }]),
            ]);
            balance = BigInt(state.result);
            reserve = BigInt(price.result) * BigInt(gas.result) * 2n;
        } else throw new BadRequestException('Native Max is not supported on this network');
        return (balance > reserve ? balance - reserve : 0n).toString();
    }

    async prepare(
        command: SwapQuoteCommand,
        asset: AssetRegistryEntry,
        execution: SwapExecutionPackage,
    ): Promise<WalletFunding> {
        if (asset.blockchain === 'sol' || asset.blockchain === 'btc')
            return this.prepareAdditionalFamily(command, asset, execution);
        const network =
            asset.blockchain === 'near'
                ? 'near:mainnet'
                : asset.blockchain === 'ton'
                  ? 'ton:mainnet'
                  : EVM_NETWORKS[asset.blockchain];
        if (!network || (command.network && command.network !== network))
            throw new BadRequestException('Unsupported funding network');
        const auth = network.startsWith('near:') ? 'near' : network.startsWith('ton:') ? 'ton' : 'evm';
        if (command.authMethod !== auth) throw new BadRequestException('Funding network does not match the wallet');
        const nativeNear = command.sourceAssetId === 'near:native';
        if (nativeNear && nativeFundingSourceAssetId(asset.blockchain, asset.defuseAssetId) !== 'near:native')
            throw new BadRequestException('Native NEAR must use the registered wrapped NEAR route');
        if (command.sourceAssetId && !nativeNear && command.sourceAssetId !== asset.assetId)
            throw new BadRequestException('Funding asset does not match the registered route');
        const destination = execution.payload.depositAddress;
        const depositMemo = execution.payload.depositMemo;
        if (typeof destination !== 'string' || !destination) throw new BadRequestException('Missing deposit address');
        new SwapAddressValidationService().assertExternalRecipient(destination, 'DESTINATION_CHAIN', asset.blockchain);
        if (depositMemo !== undefined && (typeof depositMemo !== 'string' || depositMemo.length > 256))
            throw new BadRequestException('Invalid deposit memo');
        if ((auth === 'evm' || nativeNear) && depositMemo)
            throw new BadRequestException('EVM memo funding is not supported');
        const tokenContract = asset.contractAddress;
        const nativeRoute = isNativeProviderRoute(asset.blockchain, asset.defuseAssetId);
        if (auth === 'evm' && !tokenContract && !nativeRoute)
            throw new BadRequestException('Asset has no registered EVM transfer contract');
        if (auth === 'ton' && !tokenContract && !nativeRoute)
            throw new BadRequestException('Asset has no registered jetton contract');
        let kind: WalletFunding['kind'];
        if (auth === 'near') kind = nativeNear ? 'near-native' : 'near-token';
        else if (auth === 'ton') kind = tokenContract ? 'ton-token' : 'ton-native';
        else kind = tokenContract && !/^0x(?:0{40}|e{40})$/i.test(tokenContract) ? 'evm-token' : 'evm-native';
        const funding: WalletFunding = {
            version: '1.0.0',
            kind,
            network,
            assetId: command.sourceAssetId ?? asset.assetId,
            executionAssetId: asset.defuseAssetId,
            sender: command.signerId,
            destination,
            amount: command.amount,
            ...(typeof depositMemo === 'string' ? { depositMemo } : {}),
        };
        if (kind === 'near-token') {
            const contract = tokenContract || asset.defuseAssetId.replace(/^(?:1cs_v1:near:)?nep141:/, '');
            if (!/^[a-z0-9._-]{2,64}$/.test(contract)) throw new BadRequestException('Invalid NEP-141 contract');
            funding.tokenContract = contract;
            const storage: unknown = await this.nearView(contract, 'storage_balance_of', { account_id: destination });
            if (storage === null) {
                const bounds: unknown = await this.nearView(contract, 'storage_balance_bounds', {});
                if (
                    !bounds ||
                    typeof bounds !== 'object' ||
                    !('min' in bounds) ||
                    typeof bounds.min !== 'string' ||
                    !/^\d+$/.test(bounds.min)
                )
                    throw new BadRequestException('Invalid token storage requirements');
                funding.storageDeposit = bounds.min;
            }
        } else if (kind === 'evm-token') {
            if (!tokenContract || !/^0x[0-9a-f]{40}$/i.test(tokenContract))
                throw new BadRequestException('Invalid ERC-20 contract');
            funding.tokenContract = tokenContract;
        } else if (kind === 'ton-token') {
            if (!tokenContract) throw new BadRequestException('Missing jetton contract');
            funding.tokenContract = Address.parse(tokenContract).toRawString();
            funding.jettonWallet = await this.ton.getJettonWalletAddress(network, command.signerId, tokenContract);
        }
        await this.assertFunds(funding);
        return funding;
    }

    async hasIntentsSigningKey(account: string, publicKey: string): Promise<boolean> {
        const registered = await this.nearView(NEAR_INTENTS_CONTRACT, 'has_public_key', {
            account_id: account,
            public_key: publicKey,
        });
        return registered === true;
    }

    /** Reads the signer's NEAR Intents balance and, when short, builds the deposit leg for the gap. */
    async prepareIntentsFunding(command: SwapQuoteCommand, asset: AssetRegistryEntry): Promise<IntentsFunding> {
        if (command.authMethod !== 'near' || asset.blockchain !== 'near' || command.network !== 'near:mainnet')
            throw new BadRequestException('NEAR Intents funding requires a NEAR wallet and a NEAR asset');
        const executionAssetId = asset.defuseAssetId;
        const contract = asset.nearTokenContract;
        if (!contract) throw new BadRequestException('Only NEP-141 assets can fund a NEAR Intents swap');
        const nativeNear = command.sourceAssetId === 'near:native';
        if (nativeNear && command.sourceAssetId !== asset.nativeFundingSourceAssetId)
            throw new BadRequestException('Native NEAR must use the registered wrapped NEAR route');
        if (!nativeNear && command.sourceAssetId && command.sourceAssetId !== asset.assetId)
            throw new BadRequestException('Funding asset does not match the registered route');
        if (!/^[1-9]\d*$/.test(command.amount)) throw new BadRequestException('Invalid funding amount');

        const signerPublicKey = command.nearSignerPublicKey;
        if (!signerPublicKey || !NEAR_INTENTS_SIGNING_KEY_PATTERN.test(signerPublicKey))
            throw new BadRequestException({
                code: 'INTENTS_SIGNING_KEY_REQUIRED',
                message: 'Reconnect a NEAR wallet that exposes its signing key before funding a swap.',
            });
        if (!(await this.hasIntentsSigningKey(command.signerId, signerPublicKey))) {
            throw new BadRequestException({
                code: 'INTENTS_SIGNING_KEY_UNREGISTERED',
                message: 'Register this wallet signing key with NEAR Intents before funding a swap.',
            });
        }

        const required = BigInt(command.amount);
        const { balance } = await this.intentsBalance(command.signerId, contract);
        const funding: IntentsFunding = {
            version: INTENTS_FUNDING_VERSION,
            network: 'near:mainnet',
            assetId: command.sourceAssetId ?? asset.assetId,
            executionAssetId,
            account: command.signerId,
            intentsContract: NEAR_INTENTS_CONTRACT,
            tokenContract: contract,
            signerPublicKey,
            required: required.toString(),
            intentsBalance: balance.toString(),
        };
        if (balance >= required) return funding;

        const shortfall = (required - balance).toString();
        if ((await this.nearView(contract, 'storage_balance_of', { account_id: NEAR_INTENTS_CONTRACT })) === null)
            throw new BadRequestException('NEAR Intents cannot receive this token yet');
        const actions: IntentsDepositAction[] = [];
        if (nativeNear) {
            // Wrapping credits wNEAR to the signer, who must be registered on wrap.near first.
            if ((await this.nearView(contract, 'storage_balance_of', { account_id: command.signerId })) === null) {
                actions.push({
                    methodName: 'storage_deposit',
                    args: { account_id: command.signerId, registration_only: true },
                    gas: '30000000000000',
                    deposit: await this.storageMinimum(contract),
                });
            }
            actions.push({ methodName: 'near_deposit', args: {}, gas: '10000000000000', deposit: shortfall });
        }
        actions.push({
            methodName: 'ft_transfer_call',
            args: { receiver_id: NEAR_INTENTS_CONTRACT, amount: shortfall, msg: command.signerId },
            gas: '100000000000000',
            deposit: '1',
        });
        await this.assertFunds(
            {
                version: '1.0.0',
                kind: nativeNear ? 'near-native' : 'near-token',
                network: 'near:mainnet',
                assetId: funding.assetId,
                executionAssetId,
                sender: command.signerId,
                destination: NEAR_INTENTS_CONTRACT,
                amount: shortfall,
                ...(nativeNear ? {} : { tokenContract: contract }),
            },
            actions,
        );
        funding.deposit = {
            kind: nativeNear ? 'near-native-wrap' : 'near-token',
            tokenContract: contract,
            amount: shortfall,
            actions,
        };
        return funding;
    }

    async checkIntentsTopUp(input: {
        account: string;
        tokenContract: string;
        required: string;
        amount: string;
        createdAt: Date;
        transactionHash: string;
    }): Promise<IntentsTopUpStatus> {
        const reply = await this.rpc
            .request<{
                final_execution_status?: string;
                transaction_outcome?: { block_hash: string };
                receipts_outcome?: { block_hash: string }[];
                transaction?: {
                    signer_id: string;
                    receiver_id: string;
                    actions: { FunctionCall?: { method_name: string; args: string } }[];
                };
            }>('near:mainnet', 'tx', {
                tx_hash: input.transactionHash,
                sender_account_id: input.account,
                wait_until: 'NONE',
            })
            .catch((error: unknown) => {
                if (error instanceof NearTransactionUnknownError) return undefined;
                throw error;
            });
        if (!reply) return 'PENDING';
        const { result } = reply;
        if (result.final_execution_status !== 'FINAL') return 'PENDING';
        const tx = result.transaction;
        const call = tx?.actions?.at(-1)?.FunctionCall;
        const args = Buffer.from(call?.args ?? '', 'base64').toString('utf8');
        let transfer: unknown;
        try {
            transfer = JSON.parse(args);
        } catch {
            throw new BadRequestException('The transaction does not match this NEAR Intents top-up.');
        }
        if (
            tx?.signer_id !== input.account ||
            tx.receiver_id !== input.tokenContract ||
            call?.method_name !== 'ft_transfer_call' ||
            !transfer ||
            typeof transfer !== 'object' ||
            !('receiver_id' in transfer) ||
            transfer.receiver_id !== NEAR_INTENTS_CONTRACT ||
            !('msg' in transfer) ||
            transfer.msg !== input.account ||
            !('amount' in transfer) ||
            transfer.amount !== input.amount
        )
            throw new BadRequestException('The transaction does not match this NEAR Intents top-up.');
        const blockHash = result.transaction_outcome?.block_hash;
        if (!blockHash) throw new ServiceUnavailableException('NEAR transaction block is unavailable.');
        const { result: block } = await this.rpc.request<{ header: { timestamp_nanosec: string; height: number } }>(
            'near:mainnet',
            'block',
            { block_id: blockHash },
        );
        const timestamp = block.header.timestamp_nanosec;
        if (!/^\d+$/.test(timestamp) || BigInt(timestamp) < BigInt(input.createdAt.getTime()) * 1_000_000n)
            throw new BadRequestException('The NEAR transaction predates this top-up.');

        if (!result.receipts_outcome) return 'PENDING';
        const receiptBlocks = [...new Set(result.receipts_outcome.map((receipt) => receipt.block_hash))];
        const [view, ...receiptHeights] = await Promise.all([
            this.intentsBalance(input.account, input.tokenContract),
            ...receiptBlocks.map(async (hash) => {
                const { result } = await this.rpc.request<{ header: { height: number } }>('near:mainnet', 'block', {
                    block_id: hash,
                });
                return result.header.height;
            }),
        ]);
        if (
            !Number.isSafeInteger(view.blockHeight) ||
            !Number.isSafeInteger(block.header.height) ||
            block.header.height >= view.blockHeight ||
            receiptHeights.some((height) => !Number.isSafeInteger(height) || height >= view.blockHeight)
        )
            return 'PENDING';
        if (view.balance >= BigInt(input.required)) return 'CREDITED';
        return 'FINAL_WITHOUT_CREDIT';
    }

    private async intentsBalance(
        account: string,
        tokenContract: string,
    ): Promise<{ balance: bigint; blockHeight: number }> {
        const { value, blockHeight } = await this.nearCall(NEAR_INTENTS_CONTRACT, 'mt_balance_of', {
            account_id: account,
            token_id: `nep141:${tokenContract}`,
        });
        return { balance: this.atomic(value), blockHeight };
    }

    private async storageMinimum(contract: string): Promise<string> {
        const bounds: unknown = await this.nearView(contract, 'storage_balance_bounds', {});
        if (
            !bounds ||
            typeof bounds !== 'object' ||
            !('min' in bounds) ||
            typeof bounds.min !== 'string' ||
            !/^\d+$/.test(bounds.min)
        )
            throw new BadRequestException('Invalid token storage requirements');
        return bounds.min;
    }

    private atomic(value: unknown): bigint {
        if (typeof value !== 'string' || !/^\d+$/.test(value))
            throw new ServiceUnavailableException('NEAR Intents balance is unavailable');
        return BigInt(value);
    }

    private async prepareAdditionalFamily(
        command: SwapQuoteCommand,
        asset: AssetRegistryEntry,
        execution: SwapExecutionPackage,
    ): Promise<WalletFunding> {
        const solana = asset.blockchain === 'sol';
        const network = solana ? SOLANA_MAINNET : BITCOIN_MAINNET;
        const auth = solana ? 'solana' : 'bitcoin';
        if (command.authMethod !== auth || command.network !== network || command.sourceAssetId !== asset.assetId)
            throw new BadRequestException('Funding asset, wallet or network mismatch');
        const destination = execution.payload.depositAddress;
        if (typeof destination !== 'string' || execution.payload.depositMemo !== undefined)
            throw new BadRequestException('Unsupported deposit destination or memo');
        new SwapAddressValidationService().assertExternalRecipient(destination, 'DESTINATION_CHAIN', asset.blockchain);
        const native = isNativeProviderRoute(asset.blockchain, asset.defuseAssetId);
        if (!native && (!solana || !asset.contractAddress)) throw new BadRequestException('Unsupported funding asset');
        const funding: WalletFunding = {
            version: '1.0.0',
            kind: solana ? (native ? 'solana-native' : 'solana-token') : 'bitcoin-native',
            network,
            assetId: asset.assetId,
            executionAssetId: asset.defuseAssetId,
            sender: command.signerId,
            destination,
            amount: command.amount,
        };
        if (solana) {
            if (!this.solana) throw new ServiceUnavailableException('Solana funding is unavailable');
            const mint = native ? undefined : asset.contractAddress;
            Object.assign(
                funding,
                await this.solana.prepare(command.signerId, destination, command.amount, asset.decimals, mint),
            );
            if (mint) funding.tokenContract = mint;
        } else {
            if (!this.bitcoin) throw new ServiceUnavailableException('Bitcoin funding is unavailable');
            const { balance, feeRate, reserve } = await this.bitcoin.funds(command.signerId);
            const amount = BigInt(command.amount);
            if (amount < 546n || amount > 2100000000000000n || balance < amount + reserve)
                throw new BadRequestException(
                    'Invalid Bitcoin amount or insufficient confirmed funds for transfer and fees',
                );
            funding.feeRate = feeRate;
        }
        return funding;
    }

    private async assertFunds(funding: WalletFunding, nearActions?: readonly IntentsDepositAction[]): Promise<void> {
        const amount = BigInt(funding.amount);
        if (funding.kind.startsWith('evm-')) {
            const erc20 = new Interface([
                'function transfer(address,uint256)',
                'function balanceOf(address) view returns (uint256)',
            ]);
            const token = funding.kind === 'evm-token';
            if (token) {
                const balance = await this.rpc.request<string>(funding.network, 'eth_call', [
                    { to: funding.tokenContract, data: erc20.encodeFunctionData('balanceOf', [funding.sender]) },
                    'latest',
                ]);
                if (BigInt(balance.result) < amount) throw new BadRequestException('Insufficient token balance');
            }
            const tx = {
                from: funding.sender,
                to: token ? funding.tokenContract : funding.destination,
                value: token ? '0x0' : `0x${amount.toString(16)}`,
                ...(token ? { data: erc20.encodeFunctionData('transfer', [funding.destination, amount]) } : {}),
            };
            const [balance, gas, price] = await Promise.all([
                this.rpc.request<string>(funding.network, 'eth_getBalance', [funding.sender, 'latest']),
                this.rpc.request<string>(funding.network, 'eth_estimateGas', [tx]),
                this.rpc.request<string>(funding.network, 'eth_gasPrice', []),
            ]);
            if (BigInt(balance.result) < (token ? 0n : amount) + BigInt(gas.result) * BigInt(price.result))
                throw new BadRequestException('Insufficient native balance for transfer and network fees');
        } else if (funding.kind.startsWith('near-')) {
            if (funding.tokenContract) {
                const balance = await this.nearView(funding.tokenContract, 'ft_balance_of', {
                    account_id: funding.sender,
                });
                if (typeof balance !== 'string' || !/^\d+$/.test(balance) || BigInt(balance) < amount)
                    throw new BadRequestException('Insufficient token balance');
            }
            const [account, protocol, gas] = await Promise.all([
                this.rpc.request<{ amount: string; locked: string; storage_usage: number }>(funding.network, 'query', {
                    request_type: 'view_account',
                    finality: 'final',
                    account_id: funding.sender,
                }),
                this.rpc.request<{ runtime_config: { storage_amount_per_byte: string } }>(
                    funding.network,
                    'EXPERIMENTAL_protocol_config',
                    { finality: 'final' },
                ),
                this.rpc.request<{ gas_price: string }>(funding.network, 'gas_price', [null]),
            ]);
            const storage =
                BigInt(account.result.storage_usage) * BigInt(protocol.result.runtime_config.storage_amount_per_byte);
            const locked = BigInt(account.result.locked);
            const reserve = storage > locked ? storage - locked : 0n;
            const send = nearActions
                ? nearActions.reduce((total, action) => total + BigInt(action.deposit), 0n)
                : funding.kind === 'near-native'
                  ? amount
                  : 1n + BigInt(funding.storageDeposit ?? '0');
            const receiptGas = nearActions
                ? nearActions.reduce((total, action) => total + BigInt(action.gas), 10_000_000_000_000n)
                : 100_000_000_000_000n;
            // The NEAR receipt purchase price has a 1 NEAR per Pgas floor.
            const receiptGasPrice = nearActions
                ? nearReceiptGasPrice(gas.result.gas_price)
                : BigInt(gas.result.gas_price);
            const fee = receiptGasPrice * receiptGas;
            if (BigInt(account.result.amount) < reserve + send + fee)
                throw new BadRequestException('Insufficient NEAR for transfer, storage and network fees');
        } else {
            const balance = BigInt(await this.ton.getNativeBalance(funding.network, funding.sender));
            const token = funding.kind === 'ton-token';
            if (
                token &&
                funding.tokenContract &&
                BigInt(await this.ton.getJettonBalance(funding.network, funding.sender, funding.tokenContract)) < amount
            )
                throw new BadRequestException('Insufficient jetton balance');
            if (balance < (token ? 50_000_000n : amount) + 10_000_000n)
                throw new BadRequestException('Insufficient TON for transfer and network fees');
        }
    }

    private async nearView(contract: string, method: string, args: object): Promise<unknown> {
        return (await this.nearCall(contract, method, args)).value;
    }

    private async nearCall(
        contract: string,
        method: string,
        args: object,
    ): Promise<{ value: unknown; blockHeight: number }> {
        const { result } = await this.rpc.request<{ result: number[]; block_height: number }>('near:mainnet', 'query', {
            request_type: 'call_function',
            finality: 'final',
            account_id: contract,
            method_name: method,
            args_base64: Buffer.from(JSON.stringify(args)).toString('base64'),
        });
        return { value: JSON.parse(Buffer.from(result.result).toString('utf8')), blockHeight: result.block_height };
    }
}
