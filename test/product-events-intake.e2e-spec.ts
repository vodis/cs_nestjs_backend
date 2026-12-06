import { INestApplication, UnauthorizedException, ValidationPipe, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { PrivyAuthService } from '../src/api/auth/privy-auth.service';
import { ProductEventsController } from '../src/api/product-events/product-events.controller';
import { ProductEventsService } from '../src/api/product-events/product-events.service';

const PATH = '/api/v1/product-events/batch';
const EVENT_ID = '1ef3b139-b456-4faa-8709-6d39f550d4ab';
const BROWSER_ID = 'cb7e15b7-56b1-4f3e-b81b-79c94aa28ac6';
const USER_ID = 'c2cee428-d8a4-45ac-9de1-4a36a8a4e3f7';
const event = {
    eventId: EVENT_ID,
    anonymousId: BROWSER_ID,
    eventName: 'auth.login',
    source: 'app-client',
    status: 'succeeded',
};

describe('Browser product telemetry intake', () => {
    let app: INestApplication;
    const recordMany = jest.fn().mockResolvedValue(1);
    const recordSignIn = jest.fn().mockResolvedValue(1);
    const authenticateToken = jest.fn(async (token: string) => {
        if (token !== 'test-bearer') throw new UnauthorizedException();
        return { id: USER_ID };
    });

    beforeAll(async () => {
        const module = await Test.createTestingModule({
            controllers: [ProductEventsController],
            providers: [
                ConfigService,
                { provide: PrivyAuthService, useValue: { authenticateToken } },
                { provide: ProductEventsService, useValue: { recordMany, recordSignIn } },
            ],
        }).compile();
        app = module.createNestApplication();
        app.setGlobalPrefix('api');
        app.enableVersioning({ type: VersioningType.URI });
        app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
        await app.init();
    });

    beforeEach(() => jest.clearAllMocks());
    afterAll(async () => app.close());

    it('accepts the Angular anonymous batch and preserves the retry UUID', async () => {
        const view = { ...event, eventName: 'page.view', metadata: { route: '/en/profile' } };
        await request(app.getHttpServer())
            .post(PATH)
            .send({ events: [view] })
            .expect(202, { accepted: true, count: 1 });
        expect(recordMany).toHaveBeenCalledWith([expect.objectContaining(view)]);
        expect(authenticateToken).not.toHaveBeenCalled();
    });

    it('requires a valid bearer session for sign-in and supplies the verified account', async () => {
        const endpoint = PATH + '/sign-in';
        await request(app.getHttpServer())
            .post(endpoint)
            .send({ events: [event] })
            .expect(401);
        await request(app.getHttpServer())
            .post(endpoint)
            .set('Authorization', 'Bearer invalid')
            .send({ events: [event] })
            .expect(401);
        expect(recordSignIn).not.toHaveBeenCalled();

        await request(app.getHttpServer())
            .post(endpoint)
            .set('Authorization', 'Bearer test-bearer')
            .send({ events: [event] })
            .expect(202, { accepted: true, count: 1 });
        expect(recordSignIn).toHaveBeenCalledWith([expect.objectContaining(event)], USER_ID);
    });
});
