import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Transaction, UniqueConstraintError } from 'sequelize';
import { Sequelize } from 'sequelize-typescript';
import { SEQUELIZE } from '../../../../database/database.tokens';
import { ProductEvent } from '../../../../database/models/product-event.model';
import { SwapExecution } from '../../../../database/models/swap-execution.model';
import { SwapPreparation } from '../../../../database/models/swap-preparation.model';
import type { OneClickTerminalStatus } from '../../domain/models/swap-settlement-status';
import {
    StoredSwapPreparation,
    SwapExecutionClaim,
    SwapExecutionStorePort,
} from '../../application/ports/swap-execution-store.port';

@Injectable()
export class SequelizeSwapExecutionStore implements SwapExecutionStorePort {
    private readonly logger = new Logger(SequelizeSwapExecutionStore.name);

    constructor(@Inject(SEQUELIZE) private readonly sequelize: Sequelize) {}

    async createPreparation(input: Omit<StoredSwapPreparation, 'id'>): Promise<StoredSwapPreparation> {
        const row = await SwapPreparation.create(input).catch(() => {
            this.logger.error({ event: 'swap.persistence_failed', operation: 'create_preparation' });
            throw new ServiceUnavailableException({
                code: 'SWAP_PERSISTENCE_UNAVAILABLE',
                message: 'Swap storage is temporarily unavailable. Retry the request.',
                retryable: true,
            });
        });
        return this.toPreparation(row);
    }

    async findPreparation(id: string): Promise<StoredSwapPreparation | undefined> {
        const row = await SwapPreparation.findByPk(id);
        return row ? this.toPreparation(row) : undefined;
    }

    async recordTerminalSettlement(
        preparationId: string,
        status: OneClickTerminalStatus,
        receipt?: import('../../domain/models/swap-history').SwapReceipt,
    ): Promise<OneClickTerminalStatus> {
        return this.sequelize
            .transaction(async (transaction) => {
                const row = await SwapPreparation.findByPk(preparationId, {
                    transaction,
                    lock: transaction.LOCK.UPDATE,
                });
                if (!row) {
                    throw new Error(`Swap preparation ${preparationId} was not found`);
                }
                if (row.settlementStatus) {
                    return row.settlementStatus;
                }
                const execution = await SwapExecution.findOne({
                    where: { preparationId, status: 'succeeded' },
                    transaction,
                });
                await row.update(
                    {
                        settlementStatus: status,
                        ...(receipt && row.historyData ? { historyData: { ...row.historyData, receipt } } : {}),
                    },
                    { transaction },
                );
                await ProductEvent.create(
                    {
                        eventName: 'swap.settlement',
                        source: 'backend',
                        status: status === 'SUCCESS' ? 'succeeded' : 'failed',
                        userId: row.userId ?? execution?.userId ?? null,
                        requestId: execution?.traceId ?? null,
                        reasonCode: status === 'SUCCESS' ? null : status,
                        metadata: {
                            preparationId,
                            providerId: row.providerId,
                            settlementStatus: status,
                            ...(execution ? { executionId: execution.id, intentHash: execution.intentHash } : {}),
                        },
                    },
                    { transaction },
                );
                return status;
            })
            .catch(() => {
                this.logger.error({
                    event: 'swap.persistence_failed',
                    operation: 'record_terminal_settlement',
                    preparationId,
                });
                throw new ServiceUnavailableException({
                    code: 'SWAP_PERSISTENCE_UNAVAILABLE',
                    message: 'Swap storage is temporarily unavailable. Retry the request.',
                    retryable: true,
                });
            });
    }

    async claimExecution(input: {
        preparationId: string;
        userId: string;
        idempotencyKey: string;
        requestFingerprint: string;
        providerId: string;
        traceId: string;
    }): Promise<SwapExecutionClaim> {
        try {
            return await this.sequelize.transaction(async (transaction) => {
                const row = await SwapExecution.create({ ...input, status: 'pending' }, { transaction });
                await this.recordEvent(row, 'attempted', undefined, transaction);
                return { state: 'claimed', executionId: row.id };
            });
        } catch (error) {
            if (!(error instanceof UniqueConstraintError)) {
                throw error;
            }
        }

        const byIdempotencyKey = await SwapExecution.findOne({
            where: { userId: input.userId, idempotencyKey: input.idempotencyKey },
        });
        if (byIdempotencyKey && byIdempotencyKey.requestFingerprint !== input.requestFingerprint) {
            return { state: 'conflict', executionId: byIdempotencyKey.id };
        }
        const existing =
            byIdempotencyKey ??
            (await SwapExecution.findOne({
                where: { userId: input.userId, requestFingerprint: input.requestFingerprint },
            }));
        if (!existing) {
            throw new Error('Swap execution uniqueness conflict could not be resolved');
        }
        if (existing.status === 'succeeded' && existing.intentHash) {
            return { state: 'succeeded', executionId: existing.id, intentHash: existing.intentHash };
        }
        if (existing.status === 'succeeded') {
            throw new Error(`Succeeded swap execution ${existing.id} has no intent hash`);
        }
        return { state: existing.status, executionId: existing.id };
    }

    async markSucceeded(executionId: string, intentHash: string): Promise<void> {
        await this.sequelize.transaction(async (transaction) => {
            const row = await this.pendingExecution(executionId, transaction);
            await row.update({ status: 'succeeded', intentHash, failureCode: null }, { transaction });
            await this.recordEvent(row, 'succeeded', undefined, transaction);
        });
    }

    async markFailed(executionId: string, failureCode: string): Promise<void> {
        await this.sequelize.transaction(async (transaction) => {
            const row = await this.pendingExecution(executionId, transaction);
            await row.update({ status: 'failed', failureCode }, { transaction });
            await this.recordEvent(row, 'failed', failureCode, transaction);
        });
    }

    private async pendingExecution(id: string, transaction: Transaction): Promise<SwapExecution> {
        const row = await SwapExecution.findOne({ where: { id, status: 'pending' }, transaction });
        if (!row) {
            throw new Error(`Pending swap execution ${id} was not found`);
        }
        return row;
    }

    private recordEvent(
        execution: SwapExecution,
        status: 'attempted' | 'succeeded' | 'failed',
        reasonCode: string | undefined,
        transaction: Transaction,
    ): Promise<ProductEvent> {
        return ProductEvent.create(
            {
                eventName: 'swap.execution',
                source: 'backend',
                status,
                userId: execution.userId,
                requestId: execution.traceId,
                reasonCode: reasonCode ?? null,
                metadata: {
                    executionId: execution.id,
                    preparationId: execution.preparationId,
                    providerId: execution.providerId,
                    ...(execution.intentHash ? { intentHash: execution.intentHash } : {}),
                },
            },
            { transaction },
        );
    }

    private toPreparation(row: SwapPreparation): StoredSwapPreparation {
        return {
            userId: row.userId,
            historyData: row.historyData,
            id: row.id,
            providerId: row.providerId,
            executionMode: row.executionMode,
            userAddress: row.userAddress,
            userChainType: row.userChainType,
            executionPayload: row.executionPayload,
            createdAt: row.createdAt,
            expiresAt: row.expiresAt,
            settlementStatus: row.settlementStatus,
        };
    }
}
