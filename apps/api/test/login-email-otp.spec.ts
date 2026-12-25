import { hashPassword } from '@kalpak/auth';
import { AuthService } from '../src/modules/auth/auth.service';
import { generateLoginOtp, hashLoginOtp, loginOtpMatches, maskEmail, needsLoginOtp } from '../src/modules/auth/login-otp';

process.env.SESSION_SECRET = 'test_session_secret_32_characters_long_min_!';

describe('login code helpers', () => {
  it('codes are always 6 digits', () => {
    for (let i = 0; i < 200; i++) expect(generateLoginOtp()).toMatch(/^\d{6}$/);
  });

  it('a code only works for the session it was made for', () => {
    const h = hashLoginOtp('s1', '123456');
    expect(loginOtpMatches('s1', '123456', h)).toBe(true);
    expect(loginOtpMatches('s2', '123456', h)).toBe(false);
    expect(loginOtpMatches('s1', '123457', h)).toBe(false);
    expect(loginOtpMatches('s1', '12345', h)).toBe(false);
    expect(loginOtpMatches('s1', '123456', null)).toBe(false);
  });

  it('staff and the Super Admin get a code, customers do not', () => {
    expect(needsLoginOtp({ isSuperAdmin: true }, [])).toBe(true);
    expect(needsLoginOtp({ isSuperAdmin: false }, ['CLIENT_ADMIN'])).toBe(true);
    expect(needsLoginOtp({ isSuperAdmin: false }, ['DEPARTMENT_ADMIN'])).toBe(true);
    expect(needsLoginOtp({ isSuperAdmin: false }, ['SUPPORT_EMPLOYEE'])).toBe(true);
    expect(needsLoginOtp({ isSuperAdmin: false }, ['CUSTOMER'])).toBe(false);
    expect(needsLoginOtp({ isSuperAdmin: false }, ['CUSTOMER', 'SUPPORT_EMPLOYEE'])).toBe(true);
  });

  it('masks the e-mail shown on the code screen', () => {
    expect(maskEmail('janhvi@gmail.com')).toBe('j*****@gmail.com');
    expect(maskEmail('ab@x.com')).toBe('a**@x.com');
  });
});

describe('signing in with an e-mailed code', () => {
  const password = 'Good-Pass-2026!';

  async function build(role: string, opts: { isSuperAdmin?: boolean; mailOk?: boolean } = {}) {
    const user = {
      id: 'u1',
      email: 'staff@infosys.com',
      fullName: 'Staff',
      isActive: true,
      isSuperAdmin: opts.isSuperAdmin ?? false,
      emailVerified: true,
      mfaEnabled: false,
      deletedAt: null,
      passwordHash: await hashPassword(password),
      memberships: [
        {
          tenantId: 't1',
          isDefault: true,
          tenant: { id: 't1', name: 'Infosys', slug: 'infosys', deletedAt: null, status: 'ACTIVE' },
          role: { name: role, permissions: [] },
        },
      ],
    };
    const sessions: Record<string, any> = {};
    const prisma: any = {
      user: { findUnique: jest.fn().mockResolvedValue(user), update: jest.fn() },
      session: {
        create: jest.fn(async ({ data }: any) => {
          sessions.s1 = { id: 's1', revokedAt: null, otpAttempts: 0, ...data, user };
          return sessions.s1;
        }),
        update: jest.fn(async ({ data }: any) => Object.assign(sessions.s1, data)),
        findUnique: jest.fn(async () => sessions.s1),
      },
    };
    const sent: string[] = [];
    const mail: any = {
      sendLoginOtpEmail: jest.fn(async (_to: string, code: string) => {
        sent.push(code);
        return opts.mailOk === false ? { success: false, error: 'down' } : { success: true };
      }),
    };
    const svc = new AuthService(prisma, { record: jest.fn() } as any, mail, {} as any);
    return { svc, prisma, sessions, sent, mail };
  }

  it('a Client Admin is asked for a code and the code is e-mailed', async () => {
    const { svc, sessions, sent } = await build('CLIENT_ADMIN');
    const r = await svc.login({ email: 'staff@infosys.com', password } as any);
    expect(r.mfaRequired).toBe(true);
    expect(r.otpSentTo).toBe('s****@infosys.com');
    expect(sent).toHaveLength(1);
    expect(sessions.s1.mfaVerified).toBe(false);
    expect(sessions.s1.otpHash).toBe(hashLoginOtp('s1', sent[0]!));
  });

  it('a customer signs in with the password only', async () => {
    const { svc, sent, sessions } = await build('CUSTOMER');
    const r = await svc.login({ email: 'staff@infosys.com', password } as any);
    expect(r.mfaRequired).toBe(false);
    expect(sent).toHaveLength(0);
    expect(sessions.s1.mfaVerified).toBe(true);
  });

  it('the right code finishes the sign-in and cannot be used again', async () => {
    const { svc, sessions, sent } = await build('SUPPORT_EMPLOYEE');
    await svc.login({ email: 'staff@infosys.com', password } as any);
    await expect(svc.verifyMfa('s1', sent[0]!)).resolves.toMatchObject({ mfaVerified: true });
    expect(sessions.s1.mfaVerified).toBe(true);
    expect(sessions.s1.otpHash).toBeNull();
  });

  it('5 wrong codes end the sign-in', async () => {
    const { svc, sessions, sent } = await build('DEPARTMENT_ADMIN');
    await svc.login({ email: 'staff@infosys.com', password } as any);
    const wrong = sent[0] === '000000' ? '111111' : '000000';
    for (let i = 1; i <= 4; i++) {
      await expect(svc.verifyMfa('s1', wrong)).rejects.toThrow(`${5 - i} ${5 - i === 1 ? 'try' : 'tries'} left`);
    }
    await expect(svc.verifyMfa('s1', wrong)).rejects.toThrow(/Too many wrong codes/);
    expect(sessions.s1.revokedAt).toBeInstanceOf(Date);
    expect(sessions.s1.mfaVerified).toBe(false);
  });

  it('an expired code does not work', async () => {
    const { svc, sessions, sent } = await build('CLIENT_ADMIN');
    await svc.login({ email: 'staff@infosys.com', password } as any);
    sessions.s1.otpExpiresAt = new Date(Date.now() - 1000);
    await expect(svc.verifyMfa('s1', sent[0]!)).rejects.toThrow(/expired/);
    expect(sessions.s1.mfaVerified).toBe(false);
  });

  it('a new code can be asked for after a minute, and the old one stops working', async () => {
    const { svc, sessions, sent } = await build('CLIENT_ADMIN', { isSuperAdmin: true });
    await svc.login({ email: 'staff@infosys.com', password } as any);
    await expect(svc.resendLoginOtp('s1')).rejects.toThrow(/wait/);
    sessions.s1.otpSentAt = new Date(Date.now() - 61_000);
    await svc.resendLoginOtp('s1');
    expect(sent).toHaveLength(2);
    if (sent[0] !== sent[1]) await expect(svc.verifyMfa('s1', sent[0]!)).rejects.toThrow(/Wrong code/);
    await expect(svc.verifyMfa('s1', sent[1]!)).resolves.toMatchObject({ mfaVerified: true });
  });

  it('when the code e-mail cannot be sent in production, the sign-in is refused', async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const { svc, sessions } = await build('CLIENT_ADMIN', { mailOk: false });
      await expect(svc.login({ email: 'staff@infosys.com', password } as any)).rejects.toThrow(/couldn't e-mail/);
      expect(sessions.s1.revokedAt).toBeInstanceOf(Date);
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});
