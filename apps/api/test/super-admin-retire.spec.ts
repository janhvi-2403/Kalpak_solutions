import { PrismaService } from '../src/core/database/prisma.service';

/** Old super admin accounts (passwords once in the code) are switched off only after the new one exists. */
describe('ensureSuperAdmin: retiring old accounts', () => {
  function build(primary: any) {
    const svc = Object.create(PrismaService.prototype) as any;
    svc.user = {
      findUnique: jest.fn().mockResolvedValue(primary),
      create: jest.fn(),
      findMany: jest.fn().mockResolvedValue([
        { id: 'u1', email: 'kalpak123@gmail.com' },
        { id: 'u2', email: 'admin@kalpak.com' },
      ]),
      updateMany: jest.fn().mockResolvedValue({ count: 2 }),
    };
    svc.session = { updateMany: jest.fn().mockResolvedValue({ count: 3 }) };
    return svc;
  }

  it('deactivates the old accounts and ends their sessions once the new super admin is active', async () => {
    const svc = build({ id: 'p', isActive: true, isSuperAdmin: true });
    await svc.ensureSuperAdmin();
    expect(svc.user.updateMany).toHaveBeenCalledWith({ where: { id: { in: ['u1', 'u2'] } }, data: { isActive: false, isSuperAdmin: false } });
    expect(svc.session.updateMany).toHaveBeenCalledWith(expect.objectContaining({ where: { userId: { in: ['u1', 'u2'] }, revokedAt: null } }));
    expect(svc.user.create).not.toHaveBeenCalled();
  });

  it('keeps the old accounts while the new one does not exist yet (no lock-out)', async () => {
    const svc = build(null);
    const prev = process.env.SUPER_ADMIN_INITIAL_PASSWORD;
    process.env.SUPER_ADMIN_INITIAL_PASSWORD = '';
    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    await svc.ensureSuperAdmin();
    process.env.NODE_ENV = env;
    process.env.SUPER_ADMIN_INITIAL_PASSWORD = prev;
    expect(svc.user.create).not.toHaveBeenCalled();
    expect(svc.user.updateMany).not.toHaveBeenCalled();
  });
});
