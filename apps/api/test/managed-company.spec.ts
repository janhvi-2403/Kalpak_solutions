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
  plan: 'PROFESSIONAL',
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
  it('creates the company, gives the plan for free until the date, and invites the Client Admin', async () => {
    const { svc, prisma, sub, invite, purge } = build();
    const until = inAYear();
    const r = await svc.createManagedCompany('sa1', { ...base, accessUntil: until, ticketPrefix: 'inf' });

    const created = prisma.tenant.create.mock.calls[0][0].data;
    expect(created).toMatchObject({ name: 'Infosys', slug: 'infosys', status: 'ACTIVE' });
    expect(created.settings).toMatchObject({ accessType: 'MANUAL', onboarding: { completed: true } });

    expect(sub).toHaveBeenCalledWith('t-new', 'sa1', expect.objectContaining({ plan: 'PROFESSIONAL', status: 'ACTIVE', manual: true }));
    expect(new Date(sub.mock.calls[0]![2].endsAt!).toISOString()).toBe(endOfAccessDay(until).toISOString());
    expect(prisma.tenantPolicy.update).toHaveBeenCalledWith({ where: { tenantId: 't-new' }, data: { ticketPrefix: 'INF' } });
    expect(invite).toHaveBeenCalledWith('t-new', 'sa1', expect.objectContaining({ email: 'admin@infosys.com', role: 'CLIENT_ADMIN', fullName: 'Janhvi Pagare' }));
    expect(r.invitation.inviteUrl).toContain('accept-invitation');
    expect(r.invitation.emailDelivered).toBe(true);
    expect(purge).not.toHaveBeenCalled();
  });

  it('refuses a web address another company uses', async () => {
    const { svc, prisma } = build(true);
    await expect(svc.createManagedCompany('sa1', { ...base, accessUntil: inAYear() })).rejects.toThrow(/already used/);
    expect(prisma.tenant.create).not.toHaveBeenCalled();
  });

  it('refuses a date in the past, a plan that does not exist and reserved names', async () => {
    const { svc, prisma } = build();
    await expect(svc.createManagedCompany('sa1', { ...base, accessUntil: '2020-01-01' })).rejects.toThrow(/future/);
    await expect(svc.createManagedCompany('sa1', { ...base, plan: 'GOLD', accessUntil: inAYear() })).rejects.toThrow(/does not exist/);
    await expect(svc.createManagedCompany('sa1', { ...base, slug: 'admin', accessUntil: inAYear() })).rejects.toThrow(/reserved/);
    expect(prisma.tenant.create).not.toHaveBeenCalled();
  });

  it('removes the half-made company when the invite fails', async () => {
    const { svc, invite, purge } = build();
    invite.mockRejectedValueOnce(new Error('mail down'));
    await expect(svc.createManagedCompany('sa1', { ...base, accessUntil: inAYear() })).rejects.toThrow('mail down');
    expect(purge).toHaveBeenCalledWith('t-new', 'sa1');
  });
});

describe('Super Admin chooses features for a company', () => {
  it('saves features switched on or off for this company only, ignoring unknown names', async () => {
    const { svc, prisma } = build();
    await svc.createManagedCompany('sa1', {
      ...base,
      accessUntil: inAYear(),
      featureOverrides: { whatsappNotifications: true, chatbot: false, madeUp: true } as any,
      limitAdjustments: { maxUsers: 10, maxDepartments: 'UNLIMITED', storage: 5 } as any,
    });
    expect(prisma.tenantPolicy.update).toHaveBeenCalledWith({
      where: { tenantId: 't-new' },
      data: {
        featureOverrides: { whatsappNotifications: true, chatbot: false },
        limitAdjustments: { maxUsers: 10, maxDepartments: 'UNLIMITED' },
      },
    });
  });

  it('shows what a plan includes before it is given', async () => {
    const { svc } = build();
    const p = await svc.planFeaturesPreview('professional');
    const byKey = Object.fromEntries(p.features.map((f) => [f.key, f.included]));
    expect(p.code).toBe('PROFESSIONAL');
    expect(byKey.autoAssignment).toBe(true); // Professional and above
    expect(byKey.whatsappNotifications).toBe(false); // Enterprise only
    await expect(svc.planFeaturesPreview('GOLD')).rejects.toThrow(/does not exist/);
  });
});
