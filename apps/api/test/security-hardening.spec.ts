import { AuthService } from '../src/modules/auth/auth.service';
import { HealthController } from '../src/modules/health/health.controller';
import { TenantsController } from '../src/modules/tenants/tenants.controller';

process.env.SESSION_SECRET = 'test_session_secret_32_characters_long_min_!';

describe('Verification status poll', () => {
  const verifiedNoMfa = {
    id: 'u1',
    email: 'kalpak123@gmail.com',
    fullName: 'Admin',
    emailVerified: true,
    mfaEnabled: false,
    createdAt: new Date(),
    memberships: [],
  };

  function build(user: any) {
    const prisma: any = {
      user: { findUnique: jest.fn().mockResolvedValue(user) },
      session: { create: jest.fn() },
    };
    const svc = new AuthService(prisma, { record: jest.fn() } as any, {} as any, {} as any);
    return { svc, prisma };
  }

  it('knowing an email address is not enough to get logged in', async () => {
    const { svc, prisma } = build(verifiedNoMfa);
    const res: any = await svc.getVerificationStatus('kalpak123@gmail.com');
    expect(res.token).toBeUndefined();
    expect(res.mfaSetup).toBeUndefined();
    expect(res.signInRequired).toBe(true);
    expect(prisma.session.create).not.toHaveBeenCalled();
    expect((await svc.getVerificationStatus('kalpak123@gmail.com', undefined, undefined, 'guessed-key')) as any).toMatchObject({ signInRequired: true });
  });

  it('even the browser that signed up must sign in (password, then the e-mailed code)', async () => {
    const { svc, prisma } = build(verifiedNoMfa);
    const key = (svc as any).verificationWaitKey(verifiedNoMfa.id, verifiedNoMfa.createdAt);
    const res: any = await svc.getVerificationStatus('kalpak123@gmail.com', undefined, undefined, key);
    expect(res.token).toBeUndefined();
    expect(res.signInRequired).toBe(true);
    expect(prisma.session.create).not.toHaveBeenCalled();
  });
});

describe('No destructive public endpoints', () => {
  it('health only exposes liveness and readiness', () => {
    const methods = Object.getOwnPropertyNames(HealthController.prototype).filter((m) => m !== 'constructor');
    expect(methods.sort()).toEqual(['liveness', 'readiness']);
  });

  it('tenants has no public cleanup route', () => {
    const methods = Object.getOwnPropertyNames(TenantsController.prototype);
    expect(methods.some((m) => /cleanup/i.test(m))).toBe(false);
  });
});
