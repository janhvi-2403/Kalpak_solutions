import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PlatformSupportService } from '../src/modules/platform-support/platform-support.service';

const viewer = { userId: 'u1', fullName: 'Janhvi' };
const kalpak = { userId: 'sa', fullName: 'Kalpak Admin' };

function build(request: any = null) {
  const req = request && {
    id: 'r1',
    tenantId: 't1',
    raisedByUserId: 'u1',
    reference: 'KSR-001001',
    subject: 'Cannot add employee',
    category: 'Account Access',
    priority: 'P2',
    status: 'OPEN',
    lastMessageAt: new Date(),
    lastMessageBy: 'COMPANY',
    companyLastSeenAt: null,
    kalpakLastSeenAt: null,
    firstResponseAt: null,
    assignedToUserId: null,
    createdAt: new Date(),
    resolvedAt: null,
    closedAt: null,
    tenant: { name: 'Infosys', slug: 'infosys' },
    ...request,
  };
  const prisma: any = {
    platformSupportRequest: {
      findMany: jest.fn().mockResolvedValue(req ? [req] : []),
      findFirst: jest.fn().mockImplementation(({ where }: any) => Promise.resolve(req && where.tenantId === req.tenantId ? req : null)),
      findUnique: jest.fn().mockResolvedValue(req),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockResolvedValue({ id: 'r1', reference: 'KSR-001001', subject: 'Cannot add employee', priority: 'P2' }),
      update: jest.fn().mockResolvedValue({}),
      groupBy: jest.fn().mockResolvedValue([{ status: 'OPEN', _count: { _all: 1 } }]),
    },
    platformSupportMessage: { create: jest.fn().mockResolvedValue({}), findMany: jest.fn().mockResolvedValue([]) },
    user: {
      findMany: jest.fn().mockResolvedValue([{ email: 'kalpak123@gmail.com' }]),
      findUnique: jest.fn().mockResolvedValue({ email: 'janhvi@infosys.com', isActive: true }),
    },
    tenant: { findUnique: jest.fn().mockResolvedValue({ name: 'Infosys' }) },
    $transaction: jest.fn().mockImplementation((ops: any[]) => Promise.all(ops)),
    $executeRawUnsafe: jest.fn().mockResolvedValue(0),
    $queryRawUnsafe: jest.fn().mockResolvedValue([{ n: BigInt(1001) }]),
  };
  const mail: any = { sendEmail: jest.fn().mockResolvedValue({ success: true }), getWebBaseUrl: () => 'https://app' };
  const notifications: any = { createNotification: jest.fn().mockResolvedValue({}) };
  return { svc: new PlatformSupportService(prisma, mail, notifications), prisma, mail, notifications };
}

describe('Company → Kalpak support', () => {
  it('raising a request stores the first message and emails Kalpak admins', async () => {
    const { svc, prisma, mail } = build({});
    await svc.companyCreate('t1', viewer, { subject: ' Cannot add employee ', category: 'Account Access', priority: 'P2', message: 'Error 403' });
    expect(prisma.platformSupportRequest.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          reference: 'KSR-001001',
          tenantId: 't1',
          subject: 'Cannot add employee',
          priority: 'P2',
          messages: { create: expect.objectContaining({ authorType: 'COMPANY', body: 'Error 403' }) },
        }),
      }),
    );
    expect(mail.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: ['kalpak123@gmail.com'], subject: expect.stringContaining('[New] P2 KSR-001001') }));
  });

  it('unknown category / priority fall back safely', async () => {
    const { svc, prisma } = build({});
    await svc.companyCreate('t1', viewer, { subject: 'x', category: 'Hack', priority: 'P0', message: 'y' });
    expect(prisma.platformSupportRequest.create.mock.calls[0][0].data).toMatchObject({ category: 'Other', priority: 'P3' });
  });

  it("a company cannot open another company's request", async () => {
    const { svc } = build({ tenantId: 'other' });
    await expect(svc.companyView('t1', 'r1')).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.companyReply('t1', 'r1', viewer, 'hi')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('the company never sees Kalpak internal notes', async () => {
    const { svc, prisma } = build({});
    await svc.companyView('t1', 'r1');
    expect(prisma.platformSupportMessage.findMany.mock.calls[0][0].where).toMatchObject({ requestId: 'r1', isInternal: false });
    prisma.platformSupportMessage.findMany.mockClear();
    await svc.adminView('r1');
    expect(prisma.platformSupportMessage.findMany.mock.calls[0][0].where.isInternal).toBeUndefined();
  });

  it('a company reply reopens a resolved request; closed ones need a new request', async () => {
    const resolved = build({ status: 'RESOLVED' });
    await resolved.svc.companyReply('t1', 'r1', viewer, 'Still broken');
    expect(resolved.prisma.platformSupportRequest.update.mock.calls[0][0].data).toMatchObject({ status: 'OPEN', resolvedAt: null });

    const closed = build({ status: 'CLOSED' });
    await expect(closed.svc.companyReply('t1', 'r1', viewer, 'again')).rejects.toBeInstanceOf(BadRequestException);
  });

  it("Kalpak's first reply moves it to in progress, records first response, and tells the company", async () => {
    const { svc, prisma, notifications, mail } = build({});
    await svc.adminReply('r1', kalpak, { message: 'Looking into it' });
    const data = prisma.platformSupportRequest.update.mock.calls[0][0].data;
    expect(data).toMatchObject({ status: 'IN_PROGRESS', lastMessageBy: 'KALPAK', assignedToUserId: 'sa' });
    expect(data.firstResponseAt).toBeInstanceOf(Date);
    expect(notifications.createNotification).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 't1', userId: 'u1' }));
    expect(mail.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: 'janhvi@infosys.com' }));
  });

  it('an internal note changes nothing the company sees and sends nothing', async () => {
    const { svc, prisma, notifications, mail } = build({});
    await svc.adminReply('r1', kalpak, { message: 'Check their SMTP', internal: true });
    const data = prisma.platformSupportRequest.update.mock.calls[0][0].data;
    expect(data.status).toBeUndefined();
    expect(data.lastMessageBy).toBeUndefined();
    expect(notifications.createNotification).not.toHaveBeenCalled();
    expect(mail.sendEmail).not.toHaveBeenCalled();
  });

  it('only super admins may use the inbox', () => {
    const { svc } = build({});
    expect(() => svc.assertSuperAdmin(false)).toThrow(ForbiddenException);
    expect(() => svc.assertSuperAdmin(true)).not.toThrow();
  });

  it('marks unread for the side that has not seen the latest message', async () => {
    const { svc } = build({ lastMessageBy: 'KALPAK', companyLastSeenAt: new Date(Date.now() - 60_000) });
    const [summary] = await svc.companyList('t1');
    expect(summary!.unread).toBe(true);
  });
});
