import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { TenantsService } from '../src/modules/tenants/tenants.service';
import { CreateInvitationDto } from '../src/modules/tenants/dto/create-invitation.dto';

const TENANT = 't1';

function build(headedDeptIds: string[]) {
  const prisma: any = {
    department: {
      findFirst: jest.fn().mockImplementation(({ where }: any) =>
        Promise.resolve(where.id ? { id: where.id, name: `Dept ${where.id}` } : null),
      ),
      findMany: jest.fn().mockResolvedValue(headedDeptIds.map((id) => ({ id }))),
    },
    invitation: { findFirst: jest.fn(), findMany: jest.fn().mockResolvedValue([]) },
  };
  const service = new TenantsService(prisma, { record: jest.fn() } as any, {} as any);
  const create = jest.spyOn(service, 'createInvitation').mockResolvedValue({ success: true } as any);
  const revoke = jest.spyOn(service, 'revokeInvitation').mockResolvedValue({ success: true } as any);
  return { service, prisma, create, revoke };
}

describe('Department head team invitations', () => {
  const dto = { email: 'new@acme.com', fullName: 'New Tech', departmentId: 'd-hardware' };

  it('a head invites into their own department, always as SUPPORT_EMPLOYEE with the exact department', async () => {
    const { service, create } = build(['d-hardware']);
    await service.createTeamInvitation(TENANT, 'head-1', 'DEPARTMENT_ADMIN', dto);
    expect(create).toHaveBeenCalledWith(
      TENANT,
      'head-1',
      expect.objectContaining({ role: 'SUPPORT_EMPLOYEE', email: 'new@acme.com', department: 'Dept d-hardware' }),
      { departmentId: 'd-hardware' },
    );
  });

  it('a head cannot invite into a department they do not head', async () => {
    const { service, create } = build(['d-software']);
    await expect(service.createTeamInvitation(TENANT, 'head-1', 'DEPARTMENT_ADMIN', dto)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('a client admin can invite into any department', async () => {
    const { service, create } = build([]);
    await service.createTeamInvitation(TENANT, 'admin-1', 'CLIENT_ADMIN', dto);
    expect(create).toHaveBeenCalled();
  });

  it('a head cannot cancel an invitation from another department (looks like it does not exist)', async () => {
    const { service, prisma, revoke } = build(['d-software']);
    prisma.invitation.findFirst.mockResolvedValue({
      id: 'inv',
      departmentId: 'd-hardware',
      role: { name: 'SUPPORT_EMPLOYEE' },
    });
    await expect(service.revokeTeamInvitation(TENANT, 'inv', 'head-1', 'DEPARTMENT_ADMIN')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(revoke).not.toHaveBeenCalled();
  });

  it('a head cannot cancel a department-head or admin invitation, even in their department', async () => {
    const { service, prisma, revoke } = build(['d-hardware']);
    prisma.invitation.findFirst.mockResolvedValue({
      id: 'inv',
      departmentId: 'd-hardware',
      role: { name: 'DEPARTMENT_ADMIN' },
    });
    await expect(service.revokeTeamInvitation(TENANT, 'inv', 'head-1', 'DEPARTMENT_ADMIN')).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(revoke).not.toHaveBeenCalled();
  });

  it('a head with no departments sees no invitations', async () => {
    const { service, prisma } = build([]);
    expect(await service.listTeamInvitations(TENANT, 'head-1', 'DEPARTMENT_ADMIN')).toEqual([]);
    expect(prisma.invitation.findMany).not.toHaveBeenCalled();
  });
});

describe('Company invitations cannot grant platform or customer roles', () => {
  it.each(['SUPER_ADMIN', 'CUSTOMER'])('rejects role %s', async (role) => {
    const errors = await validate(plainToInstance(CreateInvitationDto, { email: 'x@acme.com', role }));
    expect(errors.some((e) => e.property === 'role')).toBe(true);
  });

  it.each(['CLIENT_ADMIN', 'DEPARTMENT_ADMIN', 'SUPPORT_EMPLOYEE'])('accepts role %s', async (role) => {
    const errors = await validate(plainToInstance(CreateInvitationDto, { email: 'x@acme.com', role }));
    expect(errors.some((e) => e.property === 'role')).toBe(false);
  });
});
