import { TenantsService, endOfAccessDay, isManualAccess, slugForCompany } from '../src/modules/tenants/tenants.service';

jest.mock('../src/core/billing/plan-catalog', () => {
  const actual = jest.requireActual('../src/core/billing/plan-catalog');
  return {
    ...actual,
    findPlan: jest.fn(async (_p: any, code: string) =>
      ['STARTER', 'PROFESSIONAL', 'ENTERPRISE'].includes(String(code).toUpperCase())
        ? { code: String(code).toUpperCase(), name: 'Professional', tier: 'PROFESSIONAL', annualTotalPrice: 67188, monthlyPrice: 5599, maxUsers: 25 }
        : null,
    ),
  };
});

const inAYear = () => new Date(Date.now() + 365 * 86_400_000).toISOString().slice(0, 10);

function build(existingSlug = false) {
  const prisma: any = {
    tenant: {
      findUnique: jest.fn().mockResolvedValue(existingSlug ? { id: 'other' } : null),
      create: jest.fn(async ({ data }: any) => ({ id: 't-new', ...data })),
    },
    tenantPolicy: { update: jest.fn() },
    subscriptionPlan: { upsert: jest.fn() },
    subscription: { findFirst: jest.fn().mockResolvedValue({ plan: 'ENTERPRISE', planCode: 'CUSTOM-TNEW' }) },
  };
  const audit = { record: jest.fn() };
  const svc = new TenantsService(prisma, audit as any, {} as any);
  const sub = jest.spyOn(svc, 'updateTenantSubscription').mockResolvedValue({} as any);
  const invite = jest.spyOn(svc, 'createInvitation').mockResolvedValue({
    invitation: { inviteUrl: 'https://kalpak/accept-invitation?token=x', emailDelivered: true, sandboxRerouted: false, expiresAt: new Date() },
  } as any);
  const purge = jest.spyOn(svc, 'purgeTenant').mockResolvedValue({} as any);
  return { svc, prisma, audit, sub, invite, purge };
}

const base = {
  companyName: 'Infosys',
  adminName: 'Janhvi Pagare',
  adminEmail: 'Admin@Infosys.com',
  features: { autoAssignment: true, whatsappNotifications: false },
  limits: { maxUsers: 20, maxDepartments: null, maxTicketsMonthly: 2000, aiCallsMonthly: 0 },
};

describe('helpers', () => {
  it('makes a web address from the company name', () => {
    expect(slugForCompany('Infosys Ltd.')).toBe('infosys-ltd');
    expect(slugForCompany('  Tata & Sons  ')).toBe('tata-sons');
  });

  it('access lasts to the end of the chosen day in India', () => {
    expect(endOfAccessDay('2027-03-31').toISOString()).toBe('2027-03-31T18:29:59.000Z');
  });

  it('tells manual access apart from a bought plan', () => {
    expect(isManualAccess({ metadata: { source: 'MANUAL' } })).toBe(true);
    expect(isManualAccess({ metadata: { setBySuperAdminId: 'x' } })).toBe(false);
    expect(isManualAccess(null)).toBe(false);
  });
});

describe('Super Admin adds a company by hand', () => {
  it('creates a custom company with its own features and limits, access until the date, and invites the Client Admin', async () => {
    const { svc, prisma, sub, invite, purge } = build();
    const until = inAYear();
    const r = await svc.createManagedCompany('sa1', { ...base, accessUntil: until, ticketPrefix: 'inf' } as any);

    const created = prisma.tenant.create.mock.calls[0][0].data;
    expect(created).toMatchObject({ name: 'Infosys', slug: 'infosys', status: 'ACTIVE' });
    expect(created.settings).toMatchObject({ accessType: 'CUSTOM', onboarding: { completed: true } });

    // Its setup: every feature written (unticked = off), limits as typed, never on sale
    const plan = prisma.subscriptionPlan.upsert.mock.calls[0][0];
    expect(plan.where.code).toBe('CUSTOM-TNEW');
    expect(plan.create).toMatchObject({ status: 'PRIVATE', monthlyPrice: 0 });
    expect(plan.create.features).toMatchObject({ autoAssignment: true, whatsappNotifications: false, chatbot: false, aiRouting: false });
    expect(plan.create.limits).toEqual({ maxUsers: 20, maxDepartments: 'Unlimited', maxTicketsMonthly: 2000, aiCallsMonthly: 0 });

    expect(sub).toHaveBeenCalledWith('t-new', 'sa1', expect.objectContaining({ plan: 'CUSTOM-TNEW', status: 'ACTIVE', manual: true }));
    expect(new Date(sub.mock.calls[0]![2].endsAt!).toISOString()).toBe(endOfAccessDay(until).toISOString());
    expect(prisma.tenantPolicy.update).toHaveBeenCalledWith({ where: { tenantId: 't-new' }, data: { ticketPrefix: 'INF' } });
    expect(invite).toHaveBeenCalledWith('t-new', 'sa1', expect.objectContaining({ email: 'admin@infosys.com', role: 'CLIENT_ADMIN', fullName: 'Janhvi Pagare' }));
    expect(r.invitation.inviteUrl).toContain('accept-invitation');
    expect(r.invitation.emailDelivered).toBe(true);
    expect(purge).not.toHaveBeenCalled();
  });

  it('without automatic assignment, the department head assigns', async () => {
    const { svc, prisma } = build();
    await svc.createManagedCompany('sa1', { ...base, features: {}, accessUntil: inAYear() } as any);
    expect(prisma.tenantPolicy.update).toHaveBeenCalledWith({ where: { tenantId: 't-new' }, data: { assignmentStrategy: 'MANUAL_DEPT_HEAD' } });
  });

  it('refuses a web address another company uses', async () => {
    const { svc, prisma } = build(true);
    await expect(svc.createManagedCompany('sa1', { ...base, accessUntil: inAYear() } as any)).rejects.toThrow(/already used/);
    expect(prisma.tenant.create).not.toHaveBeenCalled();
  });

  it('refuses a date in the past and reserved names', async () => {
    const { svc, prisma } = build();
    await expect(svc.createManagedCompany('sa1', { ...base, accessUntil: '2020-01-01' } as any)).rejects.toThrow(/future/);
    await expect(svc.createManagedCompany('sa1', { ...base, slug: 'admin', accessUntil: inAYear() } as any)).rejects.toThrow(/reserved/);
    expect(prisma.tenant.create).not.toHaveBeenCalled();
  });

  it('removes the half-made company when the invite fails', async () => {
    const { svc, invite, purge } = build();
    invite.mockRejectedValueOnce(new Error('mail down'));
    await expect(svc.createManagedCompany('sa1', { ...base, accessUntil: inAYear() } as any)).rejects.toThrow('mail down');
    expect(purge).toHaveBeenCalledWith('t-new', 'sa1');
  });
});

describe('Super Admin changes a custom company later', () => {
  it('saves the new ticks and limits and clears plan switches', async () => {
    const { svc, prisma } = build();
    prisma.tenant.findUnique.mockResolvedValue({ name: 'Infosys', settings: { accessType: 'CUSTOM' } });
    const r = await svc.updateCustomSetup('t-new', 'sa1', {
      features: { whatsappNotifications: true, autoAssignment: true },
      limits: { maxUsers: null, maxDepartments: 4, maxTicketsMonthly: null, aiCallsMonthly: 500 },
    } as any);
    expect(prisma.subscriptionPlan.upsert.mock.calls[0][0].update.features).toMatchObject({ whatsappNotifications: true, chatbot: false });
    expect(prisma.tenantPolicy.update).toHaveBeenCalledWith({
      where: { tenantId: 't-new' },
      data: { maxUsersQuota: 9999, featureOverrides: {}, limitAdjustments: {} },
    });
    expect(r.success).toBe(true);
  });

  it('refuses a company that is on a plan', async () => {
    const { svc, prisma } = build();
    prisma.tenant.findUnique.mockResolvedValue({ name: 'Acme', settings: {} });
    prisma.subscription.findFirst.mockResolvedValue({ plan: 'PROFESSIONAL', planCode: 'PROFESSIONAL' });
    await expect(
      svc.updateCustomSetup('t1', 'sa1', { features: {}, limits: { maxUsers: 5, maxDepartments: 1, maxTicketsMonthly: null, aiCallsMonthly: 0 } } as any),
    ).rejects.toThrow(/on a plan/);
  });

  it('shows what a plan includes before it is given', async () => {
    const { svc } = build();
    const p = await svc.planFeaturesPreview('professional');
    const byKey = Object.fromEntries(p.features.map((f) => [f.key, f.included]));
    expect(p.code).toBe('PROFESSIONAL');
    expect(byKey.autoAssignment).toBe(true);
    expect(byKey.whatsappNotifications).toBe(false);
    await expect(svc.planFeaturesPreview('GOLD')).rejects.toThrow(/does not exist/);
  });
});
