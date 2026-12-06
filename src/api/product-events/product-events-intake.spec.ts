import { BadRequestException, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import { createHmac } from 'node:crypto';
import { Sequelize } from 'sequelize-typescript';
import { ProductEvent } from '../../database/models/product-event.model';
import { ProductEventInput, ProductEventsService } from './product-events.service';

const EVENT_ID = '27e82491-c912-4993-84f7-ae8b651a439c';
const ANONYMOUS_ID = 'f864e38c-9600-4ed8-a736-e5f90f55317a';
const SESSION_USER_ID = '53ff8104-d817-4401-b90f-8001e9c8b00f';
const CLAIMED_USER_ID = '250ef716-2186-4728-869f-3b70914dd37c';
const TEST_SECRET = 'test-only-analytics-account-key-for-unit-tests';

const signIn: ProductEventInput = {
    eventId: EVENT_ID,
    anonymousId: ANONYMOUS_ID,
    eventName: 'auth.login',
    source: 'app-client',
    status: 'succeeded',
    userId: CLAIMED_USER_ID,
    sessionId: 'client-supplied-session',
};

describe('Client product events', () => {
    const service = new ProductEventsService();
    let sequelize: Sequelize;

    beforeEach(() => {
        sequelize = new Sequelize({ dialect: 'postgres', models: [ProductEvent], logging: false });
        jest.replaceProperty(process, 'env', { ...process.env, ANALYTICS_ACCOUNT_KEY_SECRET: TEST_SECRET });
    });

    afterEach(async () => {
        jest.restoreAllMocks();
        await sequelize.close();
    });

    it('derives the account key only from the verified user and drops caller identity fields', async () => {
        const insert = jest
            .spyOn(sequelize.getQueryInterface(), 'bulkInsert')
            .mockResolvedValue([{ event_id: EVENT_ID }]);
        await expect(service.recordSignIn([signIn], SESSION_USER_ID)).resolves.toBe(1);
        expect(insert).toHaveBeenCalledWith(
            'product_events',
            [
                expect.objectContaining({
                    event_id: EVENT_ID,
                    account_key: createHmac('sha256', TEST_SECRET).update(SESSION_USER_ID).digest('hex').slice(0, 32),
                    anonymous_id: ANONYMOUS_ID,
                    user_id: null,
                    session_id: null,
                }),
            ],
            expect.objectContaining({ ignoreDuplicates: true, returning: ['event_id'] }),
            expect.any(Object),
        );
    });

    it('requires the authenticated intake for a modern successful sign-in', async () => {
        const insert = jest.spyOn(sequelize.getQueryInterface(), 'bulkInsert');
        await expect(service.recordMany([signIn])).rejects.toBeInstanceOf(UnauthorizedException);
        expect(insert).not.toHaveBeenCalled();
    });

    it('rejects sign-in batches with more than one event', async () => {
        const insert = jest.spyOn(sequelize.getQueryInterface(), 'bulkInsert');
        await expect(service.recordSignIn([signIn, signIn], SESSION_USER_ID)).rejects.toBeInstanceOf(
            BadRequestException,
        );
        expect(insert).not.toHaveBeenCalled();
    });

    it('fails closed for account linking without the backend secret', async () => {
        process.env.ANALYTICS_ACCOUNT_KEY_SECRET = '';
        const insert = jest.spyOn(sequelize.getQueryInterface(), 'bulkInsert');
        await expect(service.recordSignIn([signIn], SESSION_USER_ID)).rejects.toBeInstanceOf(
            ServiceUnavailableException,
        );
        expect(insert).not.toHaveBeenCalled();
    });

    it('bounds client timestamps relative to receipt', async () => {
        const insert = jest.spyOn(sequelize.getQueryInterface(), 'bulkInsert').mockResolvedValue([]);
        jest.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-06T13:00:00Z'));
        const view = { ...signIn, eventName: 'page.view' };

        await service.recordMany([{ ...view, occurredAt: '2026-11-01T13:00:00Z' }]);
        await service.recordMany([{ ...view, occurredAt: '2027-01-01T13:00:00Z' }]);
        expect(insert.mock.calls[0][1]).toEqual([
            expect.objectContaining({ created_at: new Date('2026-12-05T13:00:00Z') }),
        ]);
        expect(insert.mock.calls[1][1]).toEqual([
            expect.objectContaining({ created_at: new Date('2026-12-06T13:05:00Z') }),
        ]);
    });

    it('scrubs browser metadata and emits an operational warning once per inserted event', async () => {
        const insert = jest
            .spyOn(sequelize.getQueryInterface(), 'bulkInsert')
            .mockResolvedValueOnce([{ event_id: EVENT_ID }])
            .mockResolvedValueOnce([]);
        const warn = jest.spyOn(service['logger'], 'warn').mockImplementation();
        const failure: ProductEventInput = {
            ...signIn,
            status: 'failed',
            metadata: {
                network: 'eip155:8453',
                error_category: 'network',
                message: 'visitor@example.test',
                tokens: ['example'],
            },
        };

        await expect(service.recordMany([failure])).resolves.toBe(1);
        await expect(service.recordMany([failure])).resolves.toBe(1);
        expect(insert.mock.calls[0][1]).toEqual([
            expect.objectContaining({
                account_key: null,
                user_id: null,
                metadata: { network: 'eip155:8453', error_category: 'network' },
            }),
        ]);
        expect(warn).toHaveBeenCalledTimes(1);
    });
});
