import { ForbiddenException } from '@nestjs/common';
import { EntitlementsService } from '../src/core/entitlements/entitlements.service';
import { TicketAssignmentService } from '../src/modules/tickets/ticket-assignment.service';

function build(opts: { status?: string; sub?: any; planFeatures?: any; overrides?: any; plans?: any[]; settings?: any; createdAt?: Date } = {}) {
  const prisma: any = {
    tenant: {
      findUnique: jest.fn().mockResolvedValue({ status: opts.status ?? 'ACTIVE', settings: opts.settings ?? {}, createdAt: opts.createdAt ?? new Date() }),
    },
    subscription: { findFirst: jest.fn().mockResolvedValue(opts.sub ?? null) },
    tenantPolicy: {
      findUnique: jest.fn().mockImplementation(() => Promise.resolve({ featureOverrides: opts.overrides ?? {} })),
      update: jest.fn().mockImplementation(({ data }: any) => {
        opts.overrides = data.featureOverrides;
        return Promise.resolve({});
      }),
    },
    subscriptionPlan: {
      findUnique: jest.fn().mockImplementation(({ where }: any) => {
        if (opts.plans) return Promise.resolve(opts.plans.find((p) => p.code === where.code) ?? null);
        return Promise.resolve(opts.planFeatures ? { features: opts.planFeatures } : null);
      }),
      findMany: jest.fn().mockImplementation(() => Promise.resolve(opts.plans ?? [])),
    },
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

  it('a plan that ended yesterday keeps working for the grace days', async () => {
    const { svc } = build({ sub: { plan: 'ENTERPRISE', endsAt: past } });
    const e = await svc.get('t1');
    expect(e).toMatchObject({ plan: 'ENTERPRISE', source: 'GRACE', access: 'GRACE' });
    expect(new Date(e.graceEndsAt!).getTime()).toBe(past.getTime() + 3 * 86400_000);
    expect(e.features.whatsappNotifications).toBe(true);
  });

  it('after the grace days the company is blocked (Starter features shown)', async () => {
    const longAgo = new Date(Date.now() - 4 * 86400_000);
    const { svc } = build({ sub: { plan: 'ENTERPRISE', endsAt: longAgo } });
    const e = await svc.get('t1');
    expect(e).toMatchObject({ plan: 'STARTER', source: 'EXPIRED', access: 'BLOCKED' });
    expect(e.features.whatsappNotifications).toBe(false);
  });

  it('a paid plan or a running trial has full access', async () => {
    expect((await build({ sub: { plan: 'STARTER', endsAt: future } }).svc.get('t1')).access).toBe('FULL');
    expect((await build({ status: 'TRIAL' }).svc.get('t1')).access).toBe('FULL');
  });

  it('a trial that ended without payment is blocked', async () => {
    const { svc } = build({ status: 'TRIAL', settings: { trialEndsAt: past.toISOString() } });
    expect(await svc.get('t1')).toMatchObject({ source: 'EXPIRED', access: 'BLOCKED' });
  });

  it('a company that never paid and is not on trial is blocked', async () => {
    expect((await build({ status: 'ACTIVE' }).svc.get('t1')).access).toBe('BLOCKED');
  });

  it('reports when the business already used its free trial', async () => {
    const { svc } = build({ status: 'TRIAL', settings: { trialEndsAt: past.toISOString(), trialDenied: 'USED_BEFORE' } });
    expect(await svc.get('t1')).toMatchObject({ access: 'BLOCKED', trialDenied: 'USED_BEFORE' });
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

describe('Custom plans, limits and trial length', () => {
  const growth = {
    code: 'GROWTH',
    name: 'Growth',
    status: 'ACTIVE',
    monthlyPrice: 9999,
    annualTotalPrice: 95988,
    limits: { maxUsers: 15, maxDepartments: 3, maxTicketsMonthly: 100 },
    features: { whatsappNotifications: true },
  };

  it('a company on a custom plan gets the name, features and limits of that plan', async () => {
    const { svc } = build({ sub: { plan: 'PROFESSIONAL', planCode: 'GROWTH', endsAt: future }, plans: [growth] });
    const e = await svc.get('t1');
    expect(e).toMatchObject({ planCode: 'GROWTH', planName: 'Growth', plan: 'PROFESSIONAL', source: 'SUBSCRIPTION' });
    // No AI allowance on the record: the Professional default applies
    expect(e.limits).toEqual({ maxUsers: 15, maxDepartments: 3, maxTicketsMonthly: 100, aiCallsMonthly: 1000 });
    expect(e.features.whatsappNotifications).toBe(true); // from the record
    expect(e.features.autoAssignment).toBe(true); // Professional default
  });

  it('limits block the next one with an upgrade message; Unlimited never blocks', async () => {
    const { svc } = build({ sub: { plan: 'PROFESSIONAL', planCode: 'GROWTH', endsAt: future }, plans: [growth] });
    await expect(svc.requireWithinLimit('t1', 'maxDepartments', 2)).resolves.toBeUndefined();
    await expect(svc.requireWithinLimit('t1', 'maxDepartments', 3)).rejects.toThrow('Your plan allows 3 departments. Upgrade under Subscription to add more.');
    await expect(svc.requireWithinLimit('t1', 'maxTicketsMonthly', async () => 100)).rejects.toBeInstanceOf(ForbiddenException);
    const open = build({ sub: { plan: 'ENTERPRISE', endsAt: future }, plans: [{ ...growth, code: 'ENTERPRISE', limits: { maxUsers: 'Unlimited', maxDepartments: 'Unlimited' } }] });
    await expect(open.svc.requireWithinLimit('t1', 'maxDepartments', 5000)).resolves.toBeUndefined();
  });

  it('the trial lasts the trial days set on the plan, then falls back to Starter', async () => {
    const pro = { ...growth, code: 'PROFESSIONAL', name: 'Professional', trialDays: 7, isFreeTrialAllowed: true };
    const starter = { ...growth, code: 'STARTER', name: 'Starter', monthlyPrice: 2999, trialDays: 0, features: {} };
    const day = 86400_000;
    const running = build({ status: 'TRIAL', plans: [pro, starter], createdAt: new Date(Date.now() - 6 * day) });
    const e = await running.svc.get('t1');
    expect(e.source).toBe('TRIAL');
    expect(e.limits.maxUsers).toBe(15); // limits of the plan being tried
    const over = build({ status: 'TRIAL', plans: [pro, starter], createdAt: new Date(Date.now() - 8 * day) });
    const o = await over.svc.get('t1');
    expect(o).toMatchObject({ source: 'EXPIRED', planCode: 'STARTER' });
    expect(o.features.autoAssignment).toBe(false);
    // An end date saved at sign-up wins
    const saved = build({ status: 'TRIAL', plans: [pro, starter], settings: { trialEndsAt: new Date(Date.now() + day).toISOString() }, createdAt: new Date(Date.now() - 30 * day) });
    expect((await saved.svc.get('t1')).source).toBe('TRIAL');
  });

  it('no free trial on sale means no trial', async () => {
    const { svc } = build({ status: 'TRIAL', plans: [{ ...growth, code: 'STARTER', trialDays: 0 }] });
    expect((await svc.get('t1')).source).toBe('EXPIRED');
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
