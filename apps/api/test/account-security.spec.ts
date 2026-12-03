import { hashPassword } from '@kalpak/auth';
import { AuthService, passwordProblem } from '../src/modules/auth/auth.service';

describe('password strength', () => {
  it('rejects short, common and email-based passwords', () => {
    expect(passwordProblem('Short1!')).toMatch(/10 characters/);
    expect(passwordProblem('Kalpak@123')).toMatch(/too common/);
    expect(passwordProblem('kalpaksolutions123')).toMatch(/too common/);
    expect(passwordProblem('Janhvi#2026x', 'janhvi@x.com')).toMatch(/email name/);
    expect(passwordProblem('alllowercaseletters')).toBeNull(); // 16+ passphrase
    expect(passwordProblem('lowercase12')).toMatch(/Mix/);
    expect(passwordProblem('Blue-Kettle-42')).toBeNull();
  });
});

describe('change password', () => {
  async function build(password = 'Old-Pass-2026!') {
    const user = { id: 'u1', email: 'boss@kalpak.com', isActive: true, passwordHash: await hashPassword(password) };
    const prisma: any = {
      user: { findUnique: jest.fn().mockResolvedValue(user), update: jest.fn().mockReturnValue('u') },
      session: { updateMany: jest.fn().mockReturnValue('s') },
      $transaction: jest.fn().mockResolvedValue([]),
    };
    const audit = { record: jest.fn() };
    return { svc: new AuthService(prisma, audit as any, {} as any, {} as any), prisma, audit };
  }

  it('needs the current password', async () => {
    const { svc } = await build();
    await expect(svc.changePassword('u1', 'wrong', 'New-Pass-2026!', 'sess1')).rejects.toThrow(/current password is not correct/);
  });

  it('refuses weak or unchanged passwords', async () => {
    const { svc } = await build();
    await expect(svc.changePassword('u1', 'Old-Pass-2026!', 'password123')).rejects.toThrow();
    await expect(svc.changePassword('u1', 'Old-Pass-2026!', 'Old-Pass-2026!')).rejects.toThrow(/different/);
  });

  it('saves the new password and signs out other devices only', async () => {
    const { svc, prisma, audit } = await build();
    const r = await svc.changePassword('u1', 'Old-Pass-2026!', 'New-Pass-2026!', 'sess1');
    expect(r.success).toBe(true);
    expect(prisma.session.updateMany).toHaveBeenCalledWith({
      where: { userId: 'u1', revokedAt: null, id: { not: 'sess1' } },
      data: { revokedAt: expect.any(Date) },
    });
    expect(prisma.user.update.mock.calls[0][0].data.passwordHash).not.toBe('New-Pass-2026!');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'PASSWORD_CHANGED' }));
  });
});

describe('turning off 2FA', () => {
  it('always needs the password', async () => {
    const user = { id: 'u1', passwordHash: await hashPassword('Old-Pass-2026!') };
    const prisma: any = { user: { findUnique: jest.fn().mockResolvedValue(user), update: jest.fn() } };
    const svc = new AuthService(prisma, { record: jest.fn() } as any, {} as any, {} as any);
    await expect(svc.disableUserMfa('u1', undefined)).rejects.toThrow(/password/);
    await expect(svc.disableUserMfa('u1', 'wrong')).rejects.toThrow(/password/);
    expect(prisma.user.update).not.toHaveBeenCalled();
    await svc.disableUserMfa('u1', 'Old-Pass-2026!');
    expect(prisma.user.update).toHaveBeenCalled();
  });
});
