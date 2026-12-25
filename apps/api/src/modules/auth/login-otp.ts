import { createHash, randomInt, timingSafeEqual } from 'crypto';

/** How long an e-mailed sign-in code works */
export const LOGIN_OTP_TTL_MS = 10 * 60 * 1000;
/** Wrong codes allowed before the sign-in must start again */
export const LOGIN_OTP_MAX_ATTEMPTS = 5;
/** Wait before another code can be sent */
export const LOGIN_OTP_RESEND_MS = 60 * 1000;

/** A random 6-digit code, 000000-999999 */
export function generateLoginOtp(): string {
  return String(randomInt(0, 1_000_000)).padStart(6, '0');
}

/** Stored form of a code, tied to its session so it cannot be used for another one */
export function hashLoginOtp(sessionId: string, code: string): string {
  return createHash('sha256').update(`${sessionId}:${code}`).digest('hex');
}

export function loginOtpMatches(sessionId: string, code: string, storedHash: string | null | undefined): boolean {
  if (!storedHash || !/^\d{6}$/.test(code)) return false;
  const a = Buffer.from(hashLoginOtp(sessionId, code), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Who enters an e-mailed code at sign-in: the Super Admin and company staff (Client Admin,
 * Department Head, Employee). Customers on the portal sign in with their password only.
 */
export function needsLoginOtp(user: { isSuperAdmin: boolean }, roles: string[]): boolean {
  if (user.isSuperAdmin) return true;
  if (roles.length === 0) return true;
  return roles.some((r) => r !== 'CUSTOMER');
}

/** j***@gmail.com: shown on the code screen so people know which inbox to check */
export function maskEmail(email: string): string {
  const [name, domain] = email.split('@');
  if (!name || !domain) return email;
  return `${name[0]}${'*'.repeat(Math.max(2, Math.min(name.length - 1, 6)))}@${domain}`;
}
