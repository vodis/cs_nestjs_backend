import {
    BadRequestException,
    Injectable,
    Logger,
    ServiceUnavailableException,
    UnauthorizedException,
} from '@nestjs/common';
import { SOURCE_NETWORKS } from '@vodis/cs-assets/one-click';
import { isUUID } from 'class-validator';
import { createHmac } from 'node:crypto';
import { Op } from 'sequelize';
import { ProductEvent } from '../../database/models/product-event.model';
import { PRODUCT_EVENTS_BATCH_LIMIT, RecordBatchProductEventDto } from './dto/record-product-event.dto';

export type ProductEventInput = Omit<RecordBatchProductEventDto, 'occurredAt'> & {
    occurredAt?: Date | string;
};

const CLIENT_EVENT_NAMES = new Set([
    'page.view',
    'wallet.connect',
    'auth.login',
    'account.login.passkey',
    'account.passkey.link',
    'swap.quote',
    'deposit.started',
    'withdrawal.started',
]);
const SIGN_IN_EVENTS = new Set(['auth.login', 'account.login.passkey']);
const CLIENT_NETWORKS = new Set<string>(Object.values(SOURCE_NETWORKS));
const CLIENT_EVENT_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CLIENT_EVENT_MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const HOST_ROUTE_SEGMENTS = new Set([
    'en',
    'ua',
    'pt',
    'farm',
    'generate-wallet',
    'history',
    'home',
    'login',
    'portfolio',
    'profile',
    'proposals',
    'register',
    'swap',
    'terms',
    'transactions',
]);

export type MetricRatio = {
    numerator: number;
    denominator: number;
    percent: number | null;
};

export type DailyProductMetricsSummary = {
    window: {
        from: string;
        to: string;
    };
    headline: {
        accountsCreated: number;
        swapQuoteToConfirmed: MetricRatio;
        depositSuccess: MetricRatio;
        withdrawalSuccess: MetricRatio;
        walletConnectFailure: MetricRatio;
        passkeyLoginRealFailure: MetricRatio;
        passkeyLoginRawFailure: MetricRatio;
    };
};

@Injectable()
export class ProductEventsService {
    private readonly logger = new Logger(ProductEventsService.name);

    async record(input: ProductEventInput): Promise<void> {
        const modelInput = this.toModelInput(input);
        await ProductEvent.create(modelInput);
        this.logOperationalAuthSignal(modelInput);
    }

    async recordMany(inputs: ProductEventInput[]): Promise<number> {
        if (inputs.length === 0) {
            return 0;
        }
        if (inputs.length > PRODUCT_EVENTS_BATCH_LIMIT) {
            throw new BadRequestException(
                `Product event batches may include at most ${PRODUCT_EVENTS_BATCH_LIMIT} events`,
            );
        }
        const modelInputs = inputs.map((input) => {
            if (!input.eventId) return this.toModelInput(input);
            if (input.status === 'succeeded' && SIGN_IN_EVENTS.has(input.eventName)) {
                throw new UnauthorizedException('Client sign-in events require the authenticated intake');
            }
            return this.toClientModelInput(input);
        });
        await this.writeBatch(modelInputs);
        return inputs.length;
    }

    async recordSignIn(inputs: ProductEventInput[], userId: string): Promise<number> {
        const [input] = inputs;
        if (
            inputs.length !== 1 ||
            !input.eventId ||
            input.status !== 'succeeded' ||
            !SIGN_IN_EVENTS.has(input.eventName)
        ) {
            throw new BadRequestException('Expected one successful client sign-in event with an event ID');
        }
        const secret = process.env.ANALYTICS_ACCOUNT_KEY_SECRET?.trim();
        if (!secret || Buffer.byteLength(secret, 'utf8') < 32) {
            throw new ServiceUnavailableException('Authenticated telemetry is unavailable');
        }
        const accountKey = createHmac('sha256', secret).update(userId).digest('hex').slice(0, 32);
        await this.writeBatch([this.toClientModelInput(input, accountKey)]);
        return 1;
    }

    async recordBestEffort(input: ProductEventInput): Promise<void> {
        try {
            await this.record(input);
        } catch (error) {
            this.logger.warn(
                `product telemetry write failed: ${error instanceof Error ? error.message : String(error)}`,
            );
        }
    }

    async dailySummary(now = new Date()): Promise<DailyProductMetricsSummary> {
        const to = now;
        const from = new Date(to.getTime() - 24 * 60 * 60 * 1000);

        const counts = await this.countByEventAndStatus(from, to);
        const accountsCreated = await this.count('account.created', 'succeeded', from, to);
        const passkeySuccess = this.value(counts, 'account.login.passkey', 'succeeded', 'backend');
        const passkeyFailure = this.value(counts, 'account.login.passkey', 'failed', 'mfe-wallets');
        const passkeySignupPolicyFailure = this.value(
            counts,
            'account.login.passkey',
            'failed',
            'mfe-wallets',
            'signup_with_passkey_not_allowed',
        );
        const passkeyRealFailure = Math.max(0, passkeyFailure - passkeySignupPolicyFailure);
        const passkeyRawFailure =
            passkeyFailure + this.value(counts, 'account.login.passkey', 'cancelled', 'mfe-wallets');
        const passkeyTotal = passkeySuccess + passkeyRawFailure;
        const walletConnectSuccess = this.value(counts, 'wallet.connect', 'succeeded', 'mfe-wallets');
        const walletConnectFailure = this.value(counts, 'wallet.connect', 'failed', 'mfe-wallets');
        const walletConnectTotal = walletConnectSuccess + walletConnectFailure;
        const swapQuoteSuccess = this.value(counts, 'swap.quote', 'succeeded', 'backend');
        const swapConfirmed = this.value(counts, 'swap.confirmed', 'succeeded', 'app-client');
        const depositStarted = this.value(counts, 'deposit.started', 'succeeded', 'backend');
        const depositSuccess = this.value(counts, 'deposit.completed', 'succeeded', 'backend');
        const withdrawalStarted = this.value(counts, 'withdrawal.started', 'succeeded', 'backend');
        const withdrawalSuccess = this.value(counts, 'withdrawal.completed', 'succeeded', 'backend');

        return {
            window: {
                from: from.toISOString(),
                to: to.toISOString(),
            },
            headline: {
                accountsCreated,
                swapQuoteToConfirmed: ratio(swapConfirmed, swapQuoteSuccess),
                depositSuccess: ratio(depositSuccess, depositStarted),
                withdrawalSuccess: ratio(withdrawalSuccess, withdrawalStarted),
                walletConnectFailure: ratio(walletConnectFailure, walletConnectTotal),
                passkeyLoginRealFailure: ratio(passkeyRealFailure, passkeyTotal),
                passkeyLoginRawFailure: ratio(passkeyRawFailure, passkeyTotal),
            },
        };
    }

    private async count(eventName: string, status: string, from: Date, to: Date): Promise<number> {
        return ProductEvent.count({
            where: {
                eventName,
                status,
                createdAt: { [Op.gte]: from, [Op.lt]: to },
            },
        });
    }

    private async countByEventAndStatus(from: Date, to: Date): Promise<Map<string, number>> {
        const rows = (await ProductEvent.findAll({
            attributes: [
                'eventName',
                'source',
                'status',
                'reasonCode',
                [ProductEvent.sequelize!.fn('COUNT', ProductEvent.sequelize!.col('id')), 'count'],
            ],
            where: { createdAt: { [Op.gte]: from, [Op.lt]: to } },
            group: ['eventName', 'source', 'status', 'reasonCode'],
            raw: true,
        })) as unknown as Array<{
            eventName: string;
            source: string;
            status: string;
            reasonCode: string | null;
            count: string | number;
        }>;

        const out = new Map<string, number>();
        rows.forEach((row) => {
            const aggregateKey = this.key(row.eventName, row.source, row.status);
            out.set(aggregateKey, (out.get(aggregateKey) ?? 0) + Number(row.count));
            if (row.reasonCode) {
                out.set(this.key(row.eventName, row.source, row.status, row.reasonCode), Number(row.count));
            }
        });
        return out;
    }

    private value(
        counts: Map<string, number>,
        eventName: string,
        status: string,
        source: string,
        reasonCode?: string,
    ): number {
        return counts.get(this.key(eventName, source, status, reasonCode)) ?? 0;
    }

    private key(eventName: string, source: string, status: string, reasonCode?: string): string {
        return reasonCode ? `${eventName}:${source}:${status}:${reasonCode}` : `${eventName}:${source}:${status}`;
    }

    private async writeBatch(inputs: ReturnType<ProductEventsService['toModelInput']>[]): Promise<void> {
        if (!inputs.some((input) => input.eventId)) {
            await ProductEvent.bulkCreate(inputs);
            inputs.forEach((input) => this.logOperationalAuthSignal(input));
            return;
        }
        const insertedIds = await this.insertIdempotentBatch(inputs);
        for (const input of inputs) {
            if (!input.eventId || insertedIds.delete(input.eventId)) this.logOperationalAuthSignal(input);
        }
    }

    private async insertIdempotentBatch(
        inputs: ReturnType<ProductEventsService['toModelInput']>[],
    ): Promise<Set<string>> {
        const sequelize = ProductEvent.sequelize;
        if (!sequelize) throw new Error('Product events database is unavailable');
        const rows = inputs.map((input) => ({
            event_id: input.eventId,
            account_key: input.accountKey,
            event_name: input.eventName,
            source: input.source,
            status: input.status,
            user_id: input.userId,
            anonymous_id: input.anonymousId,
            session_id: input.sessionId,
            request_id: input.requestId,
            reason_code: input.reasonCode,
            metadata: input.metadata,
            created_at: input.createdAt,
        }));
        // Model.bulkCreate returns attempted instances, including rows skipped by PostgreSQL.
        const options = { ignoreDuplicates: true, returning: ['event_id'], raw: true };
        const query = sequelize.getQueryInterface();
        const result = await query.bulkInsert(ProductEvent.getTableName(), rows, options, {
            metadata: ProductEvent.getAttributes().metadata,
        });
        const eventIds = new Set<string>();
        if (!Array.isArray(result)) throw new Error('Product event insert did not return rows');
        const inserted: unknown[] = result;
        for (const row of inserted) {
            if (row && typeof row === 'object' && 'event_id' in row && typeof row.event_id === 'string') {
                eventIds.add(row.event_id);
            }
        }
        return eventIds;
    }

    private toClientModelInput(input: ProductEventInput, accountKey: string | null = null) {
        if (
            input.source !== 'app-client' ||
            !CLIENT_EVENT_NAMES.has(input.eventName) ||
            typeof input.anonymousId !== 'string' ||
            !isUUID(input.anonymousId, '4')
        ) {
            throw new BadRequestException('Invalid client product event');
        }
        const { eventId, eventName, source, status, anonymousId, occurredAt } = input;
        const receivedAt = Date.now();
        const eventTime = occurredAt ? new Date(occurredAt).getTime() : receivedAt;
        const boundedTime = Math.min(
            receivedAt + CLIENT_EVENT_MAX_CLOCK_SKEW_MS,
            Math.max(receivedAt - CLIENT_EVENT_MAX_AGE_MS, Number.isFinite(eventTime) ? eventTime : receivedAt),
        );
        return this.toModelInput(
            {
                eventId,
                eventName,
                source,
                status,
                anonymousId: anonymousId.toLowerCase(),
                occurredAt: new Date(boundedTime),
                metadata: accountKey ? {} : sanitizeClientMetadata(eventName, input.metadata ?? {}),
            },
            accountKey,
        );
    }

    private toModelInput(input: ProductEventInput, accountKey: string | null = null) {
        return {
            eventId: input.eventId?.toLowerCase() ?? null,
            accountKey,
            eventName: input.eventName,
            source: input.source,
            status: input.status,
            userId: input.userId ?? null,
            anonymousId: input.anonymousId ?? null,
            sessionId: input.sessionId ?? null,
            requestId: input.requestId ?? null,
            reasonCode: input.reasonCode ?? null,
            metadata: sanitizeMetadata(input.metadata ?? {}),
            createdAt: input.occurredAt ? new Date(input.occurredAt) : new Date(),
        };
    }

    private logOperationalAuthSignal(input: ReturnType<ProductEventsService['toModelInput']>): void {
        if (!isOperationalAuthSignal(input.eventName, input.status)) {
            return;
        }

        const message = typeof input.metadata.message === 'string' ? input.metadata.message.slice(0, 160) : undefined;
        this.logger.warn(
            [
                'product telemetry auth signal',
                `event=${input.eventName}`,
                `source=${input.source}`,
                `status=${input.status}`,
                `reason=${input.reasonCode ?? 'none'}`,
                message ? `message=${message}` : undefined,
            ]
                .filter(Boolean)
                .join(' '),
        );
    }
}

function isOperationalAuthSignal(eventName: string, status: string): boolean {
    return (
        (status === 'failed' || status === 'cancelled') &&
        (eventName === 'auth.login' || eventName === 'account.login.passkey' || eventName === 'account.passkey.link')
    );
}

function ratio(numerator: number, denominator: number): MetricRatio {
    return {
        numerator,
        denominator,
        percent: denominator > 0 ? Math.round((numerator / denominator) * 10000) / 100 : null,
    };
}

function sanitizeMetadata(metadata: Record<string, unknown>): Record<string, unknown> {
    const denied = ['token', 'accessToken', 'refreshToken', 'authorization', 'password', 'secret'];
    return Object.fromEntries(
        Object.entries(metadata)
            .filter(([key]) => !denied.some((item) => key.toLowerCase().includes(item.toLowerCase())))
            .slice(0, 40),
    );
}

function sanitizeClientMetadata(eventName: string, metadata: Record<string, unknown>): Record<string, string> {
    const out: Record<string, string> = {};
    const { route, network, wallet_type: walletType, error_category: errorCategory } = metadata;
    if (eventName === 'page.view' && typeof route === 'string' && route.length <= 40 && route.startsWith('/')) {
        const path = route.split(/[?#]/, 1)[0];
        const segments = path.split('/').filter(Boolean);
        out.route = '/' + segments.map((segment) => (HOST_ROUTE_SEGMENTS.has(segment) ? segment : '[id]')).join('/');
    }
    if (typeof network === 'string' && CLIENT_NETWORKS.has(network)) {
        out.network = network;
    }
    if (walletType === 'embedded' || walletType === 'external') out.wallet_type = walletType;
    if (
        errorCategory === 'cancelled' ||
        errorCategory === 'network' ||
        errorCategory === 'unavailable' ||
        errorCategory === 'unknown'
    ) {
        out.error_category = errorCategory;
    }
    return out;
}
