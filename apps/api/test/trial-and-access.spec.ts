import { ForbiddenException } from '@nestjs/common';
import { SystemRole } from '@kalpak/types';
import {
  businessDomain,
  normaliseEmail,
  normalisePhone,
  recordTrialClaim,
  trialIdsFor,
  trialUsedBefore,
} from '../src/core/billing/trial-guard';
import { allowedWhileBlocked, BLOCKED_INTAKE_MESSAGE, blockedMessage } from '../src/core/billing/access-policy';
import { TenantGuard } from '../src/core/tenant/tenant.guard';
import { billingReminderFor } from '../src/modules/payments/billing-reminders.service';
import { TicketsService } from '../src/modules/tickets/tickets.service';
import { AuthService } from '../src/modules/auth/auth.service';
import { TenantsService } from '../src/modules/tenants/tenants.service';

const DAY = 86_400_000;

describe('One free trial per business', () => {
  it('treats the same mailbox written differently as one e-mail', () => {
    expect(normaliseEmail('A.Bc+promo@GMail.com')).toBe('abc@gmail.com');
    expect(normaliseEmail('abc@googlemail.com')).toBe('abc@gmail.com');
    expect(normaliseEmail('ravi+test@abc-engg.in')).toBe('ravi@abc-engg.in');
    expect(normaliseEmail('not-an-email')).toBeNull();
  });

  it('uses the company domain, but not public providers like gmail', () => {
    expect(businessDomain('ravi@abc-engg.in')).toBe('abc-engg.in');
    expect(businessDomain('ravi@gmail.com')).toBeNull();
    expect(businessDomain('ravi@outlook.com')).toBeNull();
  });

  it('treats +91 98765 43210 and 098765-43210 as the same phone', () => {
    expect(normalisePhone('+91 98765 43210')).toBe('9876543210');
    expect(normalisePhone('098765-43210')).toBe('9876543210');
    expect(normalisePhone('123')).toBeNull();
  });

  it('builds hashed identifiers (never the raw values)', () => {
    const ids = trialIdsFor({ adminEmail: 'ravi@abc-engg.in', businessEmail: 'info@abc-engg.in', phone: '+919876543210' });
    expect(ids.map((i) => i.kind).sort()).toEqual(['DOMAIN', 'EMAIL', 'EMAIL', 'PHONE']); // one domain for both e-mails
    expect(ids.every((i) => /^[a-f0-9]{64}$/.test(i.hash))).toBe(true);
    expect(JSON.stringify(ids)).not.toContain('abc-engg');
  });

  it('finds an earlier trial by any identifier, ignoring the company itself', async () => {
    const prisma: any = { trialClaim: { findFirst: jest.fn().mockResolvedValue({ id: 'c1' }) } };
    const ids = trialIdsFor({ adminEmail: 'ravi@abc-engg.in', phone: '9876543210' });
    expect(await trialUsedBefore(prisma, ids, 't2')).toBe(true);
    const where = prisma.trialClaim.findFirst.mock.calls[0][0].where;
    expect(where.OR).toHaveLength(ids.length);
    expect(where.NOT).toEqual({ tenantId: 't2' });
    prisma.trialClaim.findFirst.mockResolvedValue(null);
    expect(await trialUsedBefore(prisma, ids)).toBe(false);
  });

  it('never blocks sign-up when the record cannot be read', async () => {
    const prisma: any = { trialClaim: { findFirst: jest.fn().mockRejectedValue(new Error('no table')) } };
    expect(await trialUsedBefore(prisma, trialIdsFor({ adminEmail: 'a@b.in' }))).toBe(false);
  });

  it('records the claim without failing on existing rows', async () => {
    const prisma: any = { trialClaim: { createMany: jest.fn() } };
    await recordTrialClaim(prisma, 't1', trialIdsFor({ adminEmail: 'a@b.in' }));
    expect(prisma.trialClaim.createMany).toHaveBeenCalledWith(expect.objectContaining({ skipDuplicates: true }));
  });
});

describe('Claiming the free trial at e-mail verification', () => {
  function build(used: boolean) {
    const prisma: any = {
      trialClaim: { findFirst: jest.fn().mockResolvedValue(used ? { id: 'old' } : null), createMany: jest.fn() },
      tenant: { update: jest.fn() },
    };
    const svc: any = Object.create(AuthService.prototype);
    Object.assign(svc, { prisma, entitlements: { invalidate: jest.fn() }, logger: { warn: jest.fn() } });
    return { svc, prisma };
  }
  const tenant = (settings: any) => ({ id: 't1', status: 'TRIAL', settings });
  const future = new Date(Date.now() + 14 * DAY).toISOString();

  it('a new business claims its trial', async () => {
    const { svc, prisma } = build(false);
    await svc.claimFreeTrial(tenant({ trialEndsAt: future, phoneNumber: '+919876543210' }), 'ravi@abc-engg.in');
    expect(prisma.trialClaim.createMany).toHaveBeenCalled();
    expect(prisma.tenant.update.mock.calls[0][0].data.settings).toMatchObject({ trialClaimed: true, trialEndsAt: future });
  });

  it('a business that had a trial before gets none (ends now)', async () => {
    const { svc, prisma } = build(true);
    await svc.claimFreeTrial(tenant({ trialEndsAt: future }), 'ravi@abc-engg.in');
    expect(prisma.trialClaim.createMany).not.toHaveBeenCalled();
    const settings = prisma.tenant.update.mock.calls[0][0].data.settings;
    expect(settings.trialDenied).toBe('USED_BEFORE');
    expect(new Date(settings.trialEndsAt).getTime()).toBeLessThanOrEqual(Date.now());
  });

  it('does nothing when the trial was already claimed or refused', async () => {
    const { svc, prisma } = build(false);
    await svc.claimFreeTrial(tenant({ trialEndsAt: future, trialClaimed: true }), 'a@b.in');
    await svc.claimFreeTrial(tenant({ trialEndsAt: future, trialDenied: 'USED_BEFORE' }), 'a@b.in');
    await svc.claimFreeTrial({ id: 't1', status: 'ACTIVE', settings: { trialEndsAt: future } }, 'a@b.in');
    expect(prisma.tenant.update).not.toHaveBeenCalled();
  });
});

describe('Blocked companies (trial or plan ended without payment)', () => {
  it('the company admin may read everything and reach billing; others only the basics', () => {
    expect(allowedWhileBlocked('GET', '/api/v1/tickets', SystemRole.CLIENT_ADMIN)).toBe(true);
    expect(allowedWhileBlocked('POST', '/api/v1/tickets', SystemRole.CLIENT_ADMIN)).toBe(false);
    expect(allowedWhileBlocked('GET', '/api/v1/tickets', SystemRole.SUPPORT_EMPLOYEE)).toBe(false);
    expect(allowedWhileBlocked('GET', '/api/v1/tenants/entitlements', SystemRole.SUPPORT_EMPLOYEE)).toBe(true);
    expect(allowedWhileBlocked('GET', '/api/v1/notifications?page=1', SystemRole.CUSTOMER)).toBe(true);
    expect(allowedWhileBlocked('POST', '/api/v1/platform-support/requests', SystemRole.CLIENT_ADMIN)).toBe(true);
  });

  it('explains the pause in words that fit the reader', () => {
    expect(blockedMessage(SystemRole.CLIENT_ADMIN)).toContain('Choose a plan');
    expect(blockedMessage(SystemRole.CUSTOMER)).not.toMatch(/plan|trial|subscription/i);
    expect(blockedMessage(SystemRole.SUPPORT_EMPLOYEE)).toContain('administrator');
  });

  function guard(access: string, role: string) {
    const prisma: any = {
      tenant: { findUnique: jest.fn().mockResolvedValue({ id: 't1', name: 'Acme', slug: 'acme', status: 'ACTIVE', deletedAt: null }) },
      tenantMembership: { findUnique: jest.fn().mockResolvedValue({ id: 'm1', role: { name: role, permissions: [] } }) },
    };
    const reflector: any = { getAllAndOverride: () => false };
    const resolver: any = { resolveFromRequest: async () => ({ subdomain: null, tenant: null }) };
    const entitlements: any = { get: jest.fn().mockResolvedValue({ access }) };
    return new TenantGuard(reflector, prisma, resolver, entitlements);
  }
  const ctx = (method: string, url: string) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({ method, originalUrl: url, user: { id: 'u1', isSuperAdmin: false }, session: { activeTenantId: 't1' } }),
      }),
      getHandler: () => undefined,
      getClass: () => undefined,
    }) as any;

  it('tenant guard refuses work for a blocked company with a clear code', async () => {
    const err = await guard('BLOCKED', SystemRole.SUPPORT_EMPLOYEE).canActivate(ctx('GET', '/api/v1/tickets')).catch((e) => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getResponse()).toMatchObject({ code: 'ACCOUNT_BLOCKED' });
  });

  it('tenant guard lets the blocked admin read, and everyone in a paid or grace company work', async () => {
    expect(await guard('BLOCKED', SystemRole.CLIENT_ADMIN).canActivate(ctx('GET', '/api/v1/tickets'))).toBe(true);
    expect(await guard('FULL', SystemRole.SUPPORT_EMPLOYEE).canActivate(ctx('POST', '/api/v1/tickets'))).toBe(true);
    expect(await guard('GRACE', SystemRole.SUPPORT_EMPLOYEE).canActivate(ctx('POST', '/api/v1/tickets'))).toBe(true);
  });

  it('no new tickets on any channel (portal, e-mail, WhatsApp, chatbot) for a blocked company', async () => {
    const svc: any = Object.create(TicketsService.prototype);
    svc.entitlements = { get: jest.fn().mockResolvedValue({ access: 'BLOCKED' }) };
    for (const source of ['PORTAL', 'EMAIL', 'WHATSAPP', 'CHATBOT']) {
      await expect(svc.createTicket('t1', null, { title: 'x', source } as any)).rejects.toThrow(BLOCKED_INTAKE_MESSAGE);
    }
  });
});

describe('Billing reminders', () => {
  const now = new Date('2026-12-10T06:00:00Z');
  const none = { endsAt: null, renewed: false, everPaid: false };
  const trial = (daysLeft: number) => ({ access: 'FULL' as const, source: 'TRIAL' as const, trialEndsAt: new Date(now.getTime() + daysLeft * DAY).toISOString(), graceEndsAt: null, trialDenied: null });

  it('trial: 3 days and 1 day before the end, nothing earlier', () => {
    expect(billingReminderFor(trial(10), none, now)).toBeNull();
    expect(billingReminderFor(trial(3), none, now)?.key).toMatch(/^trial-3:/);
    expect(billingReminderFor(trial(1), none, now)?.key).toMatch(/^trial-1:/);
  });

  it('trial ended without payment', () => {
    const ent = { access: 'BLOCKED' as const, source: 'EXPIRED' as const, trialEndsAt: '2026-12-09T00:00:00.000Z', graceEndsAt: null, trialDenied: null };
    expect(billingReminderFor(ent, none, now)).toMatchObject({ key: 'trial-ended:2026-12-09', title: 'Your free trial has ended' });
  });

  it('no reminders for a business whose trial was refused at sign-up', () => {
    const ent = { access: 'BLOCKED' as const, source: 'EXPIRED' as const, trialEndsAt: now.toISOString(), graceEndsAt: null, trialDenied: 'USED_BEFORE' };
    expect(billingReminderFor(ent, none, now)).toBeNull();
  });

  it('paid plan: 7 days and 1 day before, unless already renewed', () => {
    const ent = { access: 'FULL' as const, source: 'SUBSCRIPTION' as const, trialEndsAt: null, graceEndsAt: null, trialDenied: null };
    const at = (d: number) => new Date(now.getTime() + d * DAY);
    expect(billingReminderFor(ent, { endsAt: at(30), renewed: false, everPaid: true }, now)).toBeNull();
    expect(billingReminderFor(ent, { endsAt: at(6), renewed: false, everPaid: true }, now)?.key).toMatch(/^renew-7:/);
    expect(billingReminderFor(ent, { endsAt: at(1), renewed: false, everPaid: true }, now)?.key).toMatch(/^renew-1:/);
    expect(billingReminderFor(ent, { endsAt: at(1), renewed: true, everPaid: true }, now)).toBeNull();
  });

  it('grace days and paused account after a paid plan', () => {
    const ended = new Date(now.getTime() - DAY);
    const grace = { access: 'GRACE' as const, source: 'GRACE' as const, trialEndsAt: null, graceEndsAt: new Date(ended.getTime() + 3 * DAY).toISOString(), trialDenied: null };
    expect(billingReminderFor(grace, { endsAt: ended, renewed: false, everPaid: true }, now)?.key).toMatch(/^grace:/);
    const blocked = { access: 'BLOCKED' as const, source: 'EXPIRED' as const, trialEndsAt: null, graceEndsAt: null, trialDenied: null };
    expect(billingReminderFor(blocked, { endsAt: ended, renewed: false, everPaid: true }, now)).toMatchObject({ title: 'Your account is paused' });
  });
});

describe('Super admin grants a free trial', () => {
  function build(opts: { status?: string; paid?: boolean } = {}) {
    const prisma: any = {
      tenant: {
        findUnique: jest.fn().mockResolvedValue({ id: 't1', name: 'Acme', status: opts.status ?? 'TRIAL', settings: { trialDenied: 'USED_BEFORE', phoneNumber: 'x' }, deletedAt: null }),
        update: jest.fn(),
      },
      subscription: { findFirst: jest.fn().mockResolvedValue(opts.paid ? { id: 's1' } : null) },
    };
    const svc: any = Object.create(TenantsService.prototype);
    Object.assign(svc, { prisma, entitlements: { invalidate: jest.fn() }, auditService: { record: jest.fn() } });
    return { svc, prisma };
  }

  it('gives the trial days, clears a refused trial, and records who did it', async () => {
    const { svc, prisma } = build({ status: 'ACTIVE' });
    const r = await svc.grantTrial('t1', 'admin1', 14);
    const data = prisma.tenant.update.mock.calls[0][0].data;
    expect(data.status).toBe('TRIAL');
    expect(data.settings.trialDenied).toBeUndefined();
    expect(data.settings).toMatchObject({ trialGrantedBy: 'admin1', phoneNumber: 'x' });
    expect(new Date(r.trialEndsAt).getTime()).toBeGreaterThan(Date.now() + 13 * DAY);
    expect(svc.auditService.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'SUPER_ADMIN_TRIAL_GRANTED' }));
    expect(svc.entitlements.invalidate).toHaveBeenCalledWith('t1');
  });

  it('refuses silly lengths, suspended companies and companies already paying', async () => {
    await expect(build().svc.grantTrial('t1', 'a', 0)).rejects.toThrow('between 1 and 90');
    await expect(build().svc.grantTrial('t1', 'a', 91)).rejects.toThrow('between 1 and 90');
    await expect(build({ status: 'SUSPENDED' }).svc.grantTrial('t1', 'a', 7)).rejects.toThrow('suspended');
    await expect(build({ paid: true }).svc.grantTrial('t1', 'a', 7)).rejects.toThrow('paid plan');
  });
});
