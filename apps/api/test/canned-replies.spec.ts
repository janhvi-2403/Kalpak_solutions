import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { PermissionCode } from '@kalpak/types';
import { CannedRepliesService } from '../src/modules/tickets/canned-replies.service';

const engineer: any = { tenantId: 't1', userId: 'u1', roles: [], permissions: [PermissionCode.TICKET_READ, PermissionCode.TICKET_UPDATE], isSuperAdmin: false };
const admin: any = { ...engineer, userId: 'admin', permissions: [...engineer.permissions, PermissionCode.TENANT_SETTINGS] };

function build(existing: any = null) {
  const prisma: any = {
    cannedReply: {
      findMany: jest.fn().mockResolvedValue([
        { id: 'a', title: 'Team', body: 'x', visibility: 'SHARED', ownerUserId: 'admin', usageCount: 3 },
        { id: 'b', title: 'Mine', body: 'y', visibility: 'PERSONAL', ownerUserId: 'u1', usageCount: 0 },
      ]),
      count: jest.fn().mockResolvedValue(0),
      create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'new', ...data })),
      update: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'x', ...data })),
      delete: jest.fn(),
      findFirst: jest.fn().mockResolvedValue(existing),
      updateMany: jest.fn(),
    },
  };
  return { svc: new CannedRepliesService(prisma), prisma };
}

describe('Saved replies', () => {
  it('lists team replies plus only my own personal ones, in my company', async () => {
    const { svc, prisma } = build();
    const res = await svc.list(engineer, 'printer');
    const where = prisma.cannedReply.findMany.mock.calls[0][0].where;
    expect(where.tenantId).toBe('t1');
    expect(where.OR).toEqual([{ visibility: 'SHARED' }, { visibility: 'PERSONAL', ownerUserId: 'u1' }]);
    expect(res.canManageShared).toBe(false);
    expect(res.replies.map((r) => [r.id, r.canEdit])).toEqual([['a', false], ['b', true]]);
  });

  it('engineers save personal replies; only admins can make team replies', async () => {
    const { svc, prisma } = build();
    await svc.create(engineer, { title: ' Ask photo ', body: ' Please send a photo ' });
    expect(prisma.cannedReply.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: { title: 'Ask photo', body: 'Please send a photo', visibility: 'PERSONAL', tenantId: 't1', ownerUserId: 'u1' } }),
    );
    await expect(svc.create(engineer, { title: 'x', body: 'y', visibility: 'SHARED' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.create(admin, { title: 'x', body: 'y', visibility: 'SHARED' })).resolves.toBeDefined();
  });

  it('rejects empty names and texts', async () => {
    const { svc } = build();
    await expect(svc.create(engineer, { title: '  ', body: 'y' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(svc.create(engineer, { title: 'x', body: ' ' })).rejects.toBeInstanceOf(BadRequestException);
  });

  it("someone else's personal reply looks like it does not exist", async () => {
    const { svc } = build({ id: 'p', tenantId: 't1', visibility: 'PERSONAL', ownerUserId: 'someone-else' });
    await expect(svc.update(engineer, 'p', { title: 'x', body: 'y' })).rejects.toBeInstanceOf(NotFoundException);
    await expect(svc.remove(engineer, 'p')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('engineers cannot change or delete team replies', async () => {
    const { svc } = build({ id: 's', tenantId: 't1', visibility: 'SHARED', ownerUserId: 'admin' });
    await expect(svc.update(engineer, 's', { title: 'x', body: 'y' })).rejects.toBeInstanceOf(ForbiddenException);
    await expect(svc.remove(engineer, 's')).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('an engineer cannot share their reply by editing it', async () => {
    const { svc } = build({ id: 'm', tenantId: 't1', visibility: 'PERSONAL', ownerUserId: 'u1' });
    await expect(svc.update(engineer, 'm', { title: 'x', body: 'y', visibility: 'SHARED' })).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('counting a use only touches replies I can see', async () => {
    const { svc, prisma } = build();
    await svc.markUsed(engineer, 'a');
    expect(prisma.cannedReply.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'a', tenantId: 't1', OR: [{ visibility: 'SHARED' }, { ownerUserId: 'u1' }] } }),
    );
  });
});
