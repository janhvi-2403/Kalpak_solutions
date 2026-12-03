import { Test } from '@nestjs/testing';
import { INestApplication } from '@nestjs/common';
import { APP_INTERCEPTOR } from '@nestjs/core';
import request from 'supertest';
import { WhatsAppWebhookController } from '../src/modules/whatsapp/whatsapp.controller';
import { WhatsAppService } from '../src/core/whatsapp/whatsapp.service';
import { WhatsAppInboundService } from '../src/modules/whatsapp/whatsapp-inbound.service';
import { TransformResponseInterceptor } from '../src/core/interceptors/transform-response.interceptor';
import { RateLimiterGuard } from '../src/core/auth/rate-limiter.guard';

describe("WhatsApp webhook verification (Meta's GET call)", () => {
  let app: INestApplication;
  const ID = '5a870ade-fa5c-4a7d-924f-6871e1a8b057';

  beforeAll(async () => {
    const whatsapp = {
      verifyChallenge: jest.fn(async (_id: string, mode: string, token: string, challenge: string) =>
        mode === 'subscribe' && token === 'right-token' ? challenge : null,
      ),
    };
    const moduleRef = await Test.createTestingModule({
      controllers: [WhatsAppWebhookController],
      providers: [
        { provide: WhatsAppService, useValue: whatsapp },
        { provide: WhatsAppInboundService, useValue: {} },
        // the same response wrapper the real app uses
        { provide: APP_INTERCEPTOR, useClass: TransformResponseInterceptor },
      ],
    })
      .overrideGuard(RateLimiterGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(() => app.close());

  it('answers with only the challenge, as plain text (not wrapped in {success, data})', async () => {
    const res = await request(app.getHttpServer())
      .get(`/public/whatsapp/webhook/${ID}`)
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'right-token', 'hub.challenge': '1158201444' });
    expect(res.status).toBe(200);
    expect(res.text).toBe('1158201444');
    expect(res.headers['content-type']).toMatch(/text\/plain/);
  });

  it('refuses a wrong verify token', async () => {
    const res = await request(app.getHttpServer())
      .get(`/public/whatsapp/webhook/${ID}`)
      .query({ 'hub.mode': 'subscribe', 'hub.verify_token': 'wrong', 'hub.challenge': '1' });
    expect(res.status).toBe(403);
  });
});
