import { HttpService } from '@nestjs/axios';
import { INestApplication, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AssetsService } from '../src/api/assets/assets.service';
import { QuotesController } from '../src/api/quotes/quotes.controller';
import { QuotesService } from '../src/api/quotes/quotes.service';
import { OneClickApiHttpClient } from '../src/http-clients/one-click-api/one-click-api.http-client';

describe('Public quote error contract', () => {
    const post = jest.fn();
    const message = 'Quoting for this pair is not available';
    let app: INestApplication;

    beforeAll(async () => {
        const fixture = await Test.createTestingModule({
            controllers: [QuotesController],
            providers: [
                QuotesService,
                OneClickApiHttpClient,
                { provide: ConfigService, useValue: { get: jest.fn() } },
                { provide: HttpService, useValue: { axiosRef: { post } } },
                {
                    provide: AssetsService,
                    useValue: { findAssetById: (defuseAssetId: string) => ({ defuseAssetId }) },
                },
            ],
        }).compile();
        app = fixture.createNestApplication();
        app.enableVersioning({ type: VersioningType.URI });
        app.setGlobalPrefix('api');
        await app.listen(0, '127.0.0.1');
    });

    afterAll(async () => app.close());

    it.each([
        { status: 400, upstream: { message }, expected: { message, code: 'ROUTE_UNAVAILABLE' } },
        { status: 400, upstream: { message, code: null }, expected: { message, code: 'ROUTE_UNAVAILABLE' } },
        { status: 400, upstream: { message, code: '' }, expected: { message, code: 'ROUTE_UNAVAILABLE' } },
        { status: 400, upstream: { message, code: 'PROVIDER_ERROR' }, expected: { message, code: 'PROVIDER_ERROR' } },
        { status: 429, upstream: { message }, expected: { message } },
    ])(
        'normalizes only the supported provider response ($status, $upstream.code)',
        async ({ status, upstream, expected }) => {
            post.mockRejectedValueOnce({ isAxiosError: true, response: { status, data: upstream } });
            await request(app.getHttpServer())
                .post('/api/v1/quotes/preview')
                .send({
                    originAsset: 'nep141:wrap.near',
                    destinationAsset: 'nep141:bnb.omdep.near',
                    amount: '1000000',
                    swapType: 'EXACT_INPUT',
                    slippageTolerance: 100,
                })
                .expect(400, expected);
        },
    );
});
