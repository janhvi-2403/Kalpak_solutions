/**
 * What still works for a company whose trial or plan has ended without payment (access BLOCKED).
 * Payment routes do not go through the tenant guard, so paying always works.
 */
import { SystemRole } from '@kalpak/types';

/** Routes every member may use while blocked: who am I, what is my plan, the bell, support. */
const ALWAYS_ALLOWED = [
  /\/tenants\/(entitlements|current|onboarding)(\/|$)/,
  /\/notifications(\/|$)/,
  /\/platform-support\//,
  /\/ai\/usage$/,
];

export function allowedWhileBlocked(method: string, url: string, roleName: string | null | undefined): boolean {
  const path = String(url ?? '').split('?')[0]!.replace(/\/+$/, '');
  if (ALWAYS_ALLOWED.some((re) => re.test(path))) return true;
  // The company admin keeps read-only access to the company's data, to decide and pay.
  return roleName === SystemRole.CLIENT_ADMIN && String(method).toUpperCase() === 'GET';
}

export function blockedMessage(roleName: string | null | undefined): string {
  if (roleName === SystemRole.CLIENT_ADMIN) {
    return 'Your free trial or plan has ended, so your account is read-only. Choose a plan under Subscription to continue.';
  }
  if (roleName === SystemRole.CUSTOMER) {
    return 'This service desk is not accepting requests online right now. Please contact the company directly.';
  }
  return "Your company's Kalpak account is paused because its plan has ended. Please ask your administrator to choose a plan.";
}

/** Shown to customers and channels when a paused company cannot take new tickets. */
export const BLOCKED_INTAKE_MESSAGE =
  'This service desk is not accepting new requests online right now. Please contact the company directly.';
