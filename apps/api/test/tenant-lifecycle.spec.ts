import { expiredReasonFor, nextTenantStatus, syncTenantStatus } from '../src/core/billing/tenant-lifecycle';
import { BillingRemindersService, inSendingHours } from '../src/modules/payments/billing-reminders.service';

const ent = (over: Record<string, unknown> = {}) =>
  ({ access: 'FULL', source: 'SUBSCRIPTION', trialEndsAt: null, trialDenied: null, graceEndsAt: null, ...over }) as any;

describe('company status follows payment', () => {
  it('trial over and unpaid -> EXPIRED', () => {
    expect(nextTenantStatus('TRIAL', ent({ access: 'BLOCKED', source: 'EXPIRED' }))).toBe('EXPIRED');
  });
  it('paid plan and grace days over -> EXPIRED', () => {
    expect(nextTenantStatus('ACTIVE', ent({ access: 'BLOCKED', source: 'EXPIRED' }))).toBe('EXPIRED');
  });
  it('grace days still count as ACTIVE', () => {
    expect(nextTenantStatus('ACTIVE', ent({ access: 'GRACE', source: 'GRACE' }))).toBeNull();
  });
  it('EXPIRED company that paid -> ACTIVE', () => {
    expect(nextTenantStatus('EXPIRED', ent())).toBe('ACTIVE');
  });
  it('running trial stays TRIAL', () => {
    expect(nextTenantStatus('TRIAL', ent({ source: 'TRIAL' }))).toBeNull();
  });
  it('never touches SUSPENDED or CANCELLED (super admin decisions)', () => {
    expect(nextTenantStatus('SUSPENDED', ent({ access: 'BLOCKED' }))).toBeNull();
    expect(nextTenantStatus('SUSPENDED', ent())).toBeNull();
    expect(nextTenantStatus('CANCELLED', ent({ access: 'BLOCKED' }))).toBeNull();
  });
  it('says why a company is paused', () => {
    expect(expiredReasonFor(ent({ trialEndsAt: '2026-12-01' }), false)).toBe('TRIAL_ENDED');
    expect(expiredReasonFor(ent({ trialDenied: 'USED_BEFORE', trialEndsAt: '2026-12-01' }), false)).toBe('TRIAL_USED_BEFORE');
    expect(expiredReasonFor(ent({ trialEndsAt: '2026-12-01' }), true)).toBe('PLAN_ENDED');
    expect(expiredReasonFor(ent(), false)).toBe('NO_PLAN');
  });
});

function fakePrisma(tenant: Record<string, any>) {
  const updates: any[] = [];
  const prisma: any = {
    tenant: {
      findUnique: jest.fn(async () => ({ ...tenant })),
      findMany: jest.fn(async (q: any) => (q?.where?.status === 'EXPIRED' ? (tenant.status === 'EXPIRED' ? [tenant] : []) : [{ id: tenant.id }])),
      updateMany: jest.fn(async ({ where, data }: any) => {
        if (where.status !== undefined && where.status !== tenant.status) return { count: 0 };
        updates.push(data);
        Object.assign(tenant, data);
        return { count: 1 };
      }),
      update: jest.fn(async ({ data }: any) => {
        Object.assign(tenant, data);
        return tenant;
      }),
    },
    subscription: { count: jest.fn(async () => 0), findFirst: jest.fn(async () => null) },
    tenantMembership: {
      findMany: jest.fn(async () => [{ userId: 'u1', user: { email: 'Admin@Acme.in', isActive: true } }]),
    },
    platformSetting: { findUnique: jest.fn(async () => null), upsert: jest.fn(async () => ({})) },
    user: { findMany: jest.fn(async () => [{ email: 'owner@kalpak.in' }]) },
  };
  return { prisma, updates };
}

describe('syncTenantStatus', () => {
  it('pauses a company whose trial ended and records why and when', async () => {
    const tenant = { id: 't1', name: 'Acme', status: 'TRIAL', settings: { trialEndsAt: '2026-12-01T00:00:00Z' }, deletedAt: null };
    const { prisma } = fakePrisma(tenant);
    const entitlements = { get: jest.fn(async () => ent({ access: 'BLOCKED', source: 'EXPIRED', trialEndsAt: '2026-12-01T00:00:00Z' })), invalidate: jest.fn() };
    const now = new Date('2026-12-02T06:00:00Z');
    const change = await syncTenantStatus(prisma, entitlements, 't1', now);
    expect(change).toEqual({ tenantId: 't1', from: 'TRIAL', to: 'EXPIRED', reason: 'TRIAL_ENDED' });
    expect(tenant.status).toBe('EXPIRED');
    expect((tenant.settings as any).expiredAt).toBe(now.toISOString());
    expect(entitlements.invalidate).toHaveBeenCalledWith('t1');
  });

  it('brings a paid company back to ACTIVE and clears the pause details', async () => {
    const tenant = { id: 't1', status: 'EXPIRED', settings: { expiredAt: 'x', expiredReason: 'TRIAL_ENDED', keep: 1 }, deletedAt: null };
    const { prisma } = fakePrisma(tenant);
    const entitlements = { get: jest.fn(async () => ent()), invalidate: jest.fn() };
    const change = await syncTenantStatus(prisma, entitlements, 't1');
    expect(change?.to).toBe('ACTIVE');
    expect(tenant.settings).toEqual({ keep: 1 });
  });

  it('does not overwrite a status the super admin changed meanwhile', async () => {
    const tenant = { id: 't1', status: 'TRIAL', settings: {}, deletedAt: null };
    const { prisma } = fakePrisma(tenant);
    prisma.tenant.findUnique = jest.fn(async () => ({ ...tenant }));
    const entitlements = {
      get: jest.fn(async () => {
        tenant.status = 'SUSPENDED'; // suspended while we were checking
        return ent({ access: 'BLOCKED', source: 'EXPIRED' });
      }),
      invalidate: jest.fn(),
    };
    expect(await syncTenantStatus(prisma, entitlements, 't1')).toBeNull();
    expect(tenant.status).toBe('SUSPENDED');
  });
});

describe('billing pass', () => {
  const DAY_IST = new Date('2026-12-02T06:00:00Z'); // 11:30 am in India
  const NIGHT_IST = new Date('2026-12-01T20:00:00Z'); // 1:30 am in India

  it('sends billing e-mails in the day only (9 am - 8 pm India time)', () => {
    expect(inSendingHours(DAY_IST)).toBe(true);
    expect(inSendingHours(NIGHT_IST)).toBe(false);
    expect(inSendingHours(new Date('2026-12-02T03:29:00Z'))).toBe(false); // 8:59 am
    expect(inSendingHours(new Date('2026-12-02T03:30:00Z'))).toBe(true); // 9:00 am
  });

  function setup(now: Date) {
    const tenant: any = {
      id: 't1',
      name: 'Acme',
      status: 'TRIAL',
      settings: { trialEndsAt: '2026-12-01T00:00:00Z', businessEmail: 'office@acme.in' },
      deletedAt: null,
    };
    const { prisma } = fakePrisma(tenant);
    const blocked = ent({ access: 'BLOCKED', source: 'EXPIRED', trialEndsAt: '2026-12-01T00:00:00Z' });
    const entitlements: any = { get: jest.fn(async () => blocked), invalidate: jest.fn() };
    const notifications: any = {
      createNotification: jest.fn(async () => ({})),
      getWebBaseUrl: () => 'https://app.example',
    };
    const mail: any = { sendEmail: jest.fn(async () => ({ success: true })) };
    const svc = new BillingRemindersService(prisma, notifications, entitlements, mail);
    return { svc, tenant, notifications, mail, prisma, now };
  }

  it('pauses the company, tells its admins by bell and e-mail from Kalpak, once', async () => {
    const { svc, tenant, notifications, mail } = setup(DAY_IST);
    const r = await svc.runOnce(DAY_IST);
    expect(r.changes).toEqual([{ tenantId: 't1', from: 'TRIAL', to: 'EXPIRED', reason: 'TRIAL_ENDED' }]);
    expect(r.sent).toBe(1);
    expect(notifications.createNotification).toHaveBeenCalledWith(expect.objectContaining({ title: 'Your free trial has ended', link: '/dashboard/subscription' }));
    const companyMail = mail.sendEmail.mock.calls.find((c: any[]) => c[0].subject === 'Your free trial has ended')[0];
    expect(companyMail.to.sort()).toEqual(['admin@acme.in', 'office@acme.in']);
    expect(companyMail.html).toContain('https://app.example/dashboard/subscription');

    // next hour: nothing new
    mail.sendEmail.mockClear();
    notifications.createNotification.mockClear();
    const again = await svc.runOnce(new Date(DAY_IST.getTime() + 3_600_000));
    expect(again.sent).toBe(0);
    expect(notifications.createNotification).not.toHaveBeenCalled();
    expect(tenant.status).toBe('EXPIRED');
  });

  it('at night it still pauses the company but waits with the reminder', async () => {
    const { svc, tenant, mail, notifications } = setup(NIGHT_IST);
    const r = await svc.runOnce(NIGHT_IST);
    expect(tenant.status).toBe('EXPIRED');
    expect(r.sent).toBe(0);
    expect(mail.sendEmail).not.toHaveBeenCalled();
    expect(notifications.createNotification).not.toHaveBeenCalled();
  });

  it('sends the super admins one daily summary listing paused companies', async () => {
    const { svc, mail, prisma } = setup(DAY_IST);
    await svc.runOnce(DAY_IST);
    const summary = mail.sendEmail.mock.calls.find((c: any[]) => String(c[0].subject).startsWith('Kalpak billing summary'));
    expect(summary).toBeTruthy();
    expect(summary[0].to).toEqual(['owner@kalpak.in']);
    expect(summary[0].html).toContain('Acme (Trial ended)');
    expect(prisma.platformSetting.upsert).toHaveBeenCalled();
  });
});
