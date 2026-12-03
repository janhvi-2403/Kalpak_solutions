import { ForbiddenException } from '@nestjs/common';
import { EntitlementsService } from '../src/core/entitlements/entitlements.service';
import { TicketAssignmentService } from '../src/modules/tickets/ticket-assignment.service';

function build(opts: { status?: string; sub?: any; planFeatures?: any; overrides?: any } = {}) {
  const prisma: any = {
    tenant: { findUnique: jest.fn().mockResolvedValue({ status: opts.status ?? 'ACTIVE' }) },
    subscription: { findFirst: jest.fn().mockResolvedValue(opts.sub ?? null) },
    tenantPolicy: {
      findUnique: jest.fn().mockImplementation(() => Promise.resolve({ featureOverrides: opts.overrides ?? {} })),
      update: jest.fn().mockImplementation(({ data }: any) => {
        opts.overrides = data.featureOverrides;
        return Promise.resolve({});
      }),
    },
    subscriptionPlan: { findUnique: jest.fn().mockResolvedValue(opts.planFeatures ? { features: opts.planFeatures } : null) },
  };
  return { svc: new EntitlementsService(prisma), prisma };
}
const future = new Date(Date.now() + 30 * 86400_000);
const past = new Date(Date.now() - 86400_000);

describe('Plan features', () => {
  it('a paid Starter company gets Starter features', async () => {
    const { svc } = build({ sub: { plan: 'STARTER', endsAt: future } });
    const e = await svc.get('t1');
    expect(e).toMatchObject({ plan: 'STARTER', source: 'SUBSCRIPTION' });
    expect(e.features.autoAssignment).toBe(false);
    expect(e.features.whatsappNotifications).toBe(false);
  });

  it('Professional includes automatic assignment but not WhatsApp', async () => {
    const { svc } = build({ sub: { plan: 'PROFESSIONAL', endsAt: future } });
    const e = await svc.get('t1');
    expect(e.features.autoAssignment).toBe(true);
    expect(e.features.whatsappNotifications).toBe(false);
  });

  it('the plan record in the database wins over built-in defaults', async () => {
    const { svc } = build({ sub: { plan: 'STARTER', endsAt: future }, planFeatures: { autoAssignment: true } });
    expect((await svc.get('t1')).features.autoAssignment).toBe(true);
  });

  it('trial companies can try everything', async () => {
    const { svc } = build({ status: 'TRIAL' });
    const e = await svc.get('t1');
    expect(e.source).toBe('TRIAL');
    expect(Object.values(e.features).every(Boolean)).toBe(true);
  });

  it('an expired subscription falls back to Starter', async () => {
    const { svc } = build({ sub: { plan: 'ENTERPRISE', endsAt: past } });
    const e = await svc.get('t1');
    expect(e).toMatchObject({ plan: 'STARTER', source: 'EXPIRED' });
    expect(e.features.whatsappNotifications).toBe(false);
  });

  it('super admin overrides win, and apply immediately', async () => {
    const opts: any = { sub: { plan: 'STARTER', endsAt: future } };
    const { svc } = build(opts);
    expect(await svc.has('t1', 'whatsappNotifications')).toBe(false);
    await svc.setOverrides('t1', { whatsappNotifications: true, notAFeature: true } as any);
    expect(opts.overrides).toEqual({ whatsappNotifications: true });
    expect(await svc.has('t1', 'whatsappNotifications')).toBe(true);
    await svc.setOverrides('t1', { whatsappNotifications: null });
    expect(await svc.has('t1', 'whatsappNotifications')).toBe(false);
  });

  it('require() explains which plan is needed', async () => {
    const { svc } = build({ sub: { plan: 'STARTER', endsAt: future } });
    await expect(svc.require('t1', 'whatsappNotifications')).rejects.toThrow(/Enterprise plan/);
    await expect(svc.require('t1', 'autoAssignment')).rejects.toBeInstanceOf(ForbiddenException);
  });
});

describe('Automatic assignment follows the plan', () => {
  it('a company without the feature works in manual (queue) mode', async () => {
    const { svc } = build({ sub: { plan: 'STARTER', endsAt: future } });
    const assignment = new TicketAssignmentService({} as any, {} as any, svc);
    expect(await assignment.effectiveStrategy('t1', 'AUTO_SKILLS')).toBe('MANUAL_DEPT_HEAD');
  });

  it('a company with the feature keeps its automatic mode', async () => {
    const { svc } = build({ sub: { plan: 'PROFESSIONAL', endsAt: future } });
    const assignment = new TicketAssignmentService({} as any, {} as any, svc);
    expect(await assignment.effectiveStrategy('t1', 'AUTO_ROUND_ROBIN')).toBe('AUTO_ROUND_ROBIN');
  });
});

describe('Notification channels follow the plan and what is connected', () => {
  const { NotificationsService } = require('../src/modules/notifications/notifications.service');
  const make = (whatsappConnected: boolean, planHasWhatsapp: boolean) =>
    new NotificationsService(
      {} as any,
      {} as any,
      { isConfigured: () => whatsappConnected } as any,
      { has: jest.fn().mockResolvedValue(planHasWhatsapp) } as any,
    );

  it('"WhatsApp only" still emails while WhatsApp is not connected (customers never go silent)', async () => {
    expect(await make(false, true).channelsFor('t1', 'WHATSAPP')).toEqual({ email: true, whatsapp: false });
  });

  it('WhatsApp needs both the plan and a connection', async () => {
    expect(await make(true, false).channelsFor('t1', 'BOTH')).toEqual({ email: true, whatsapp: false });
    expect(await make(true, true).channelsFor('t1', 'BOTH')).toEqual({ email: true, whatsapp: true });
    expect(await make(true, true).channelsFor('t1', 'WHATSAPP')).toEqual({ email: false, whatsapp: true });
  });

  it('"None" means in-app only', async () => {
    expect(await make(true, true).channelsFor('t1', 'NONE')).toEqual({ email: false, whatsapp: false });
  });
});
