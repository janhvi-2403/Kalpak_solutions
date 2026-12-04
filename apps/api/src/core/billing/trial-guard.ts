/**
 * One free trial per business. A business is recognised by its admin e-mail, its phone number and
 * its company e-mail domain (not for public providers such as gmail.com). Only SHA-256 hashes of
 * the normalised values are stored, and the record outlives the company, so deleting a company and
 * signing up again (with any of the same details) does not give a second trial.
 *
 * The trial is claimed when the admin verifies their e-mail: an abandoned, never-verified sign-up
 * does not use up the business's trial.
 */
import { createHash } from 'crypto';

export type TrialIdKind = 'EMAIL' | 'PHONE' | 'DOMAIN';
export interface TrialId {
  kind: TrialIdKind;
  hash: string;
}

/** Public e-mail providers: their domain says nothing about the business. */
export const PUBLIC_EMAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.in', 'yahoo.in', 'ymail.com', 'rediffmail.com', 'rediff.com',
  'outlook.com', 'hotmail.com', 'live.com', 'msn.com', 'icloud.com', 'me.com', 'mac.com', 'aol.com', 'proton.me',
  'protonmail.com', 'zoho.com', 'zohomail.com', 'zohomail.in', 'gmx.com', 'gmx.net', 'mail.com', 'yandex.com',
  'tutanota.com', 'fastmail.com', 'hey.com', 'inbox.com',
]);

/** a.b+promo@gmail.com and ab@gmail.com are the same mailbox; +tags are ignored everywhere. */
export function normaliseEmail(email: string | null | undefined): string | null {
  const e = String(email ?? '').trim().toLowerCase();
  const at = e.lastIndexOf('@');
  if (at < 1 || at === e.length - 1) return null;
  let local = e.slice(0, at).split('+')[0]!;
  let domain = e.slice(at + 1);
  if (domain === 'googlemail.com') domain = 'gmail.com';
  if (domain === 'gmail.com') local = local.replace(/\./g, '');
  return local ? `${local}@${domain}` : null;
}

export function businessDomain(email: string | null | undefined): string | null {
  const n = normaliseEmail(email);
  if (!n) return null;
  const domain = n.slice(n.indexOf('@') + 1);
  return PUBLIC_EMAIL_DOMAINS.has(domain) ? null : domain;
}

/** Last 10 digits: +91 98765 43210, 098765-43210 and 9876543210 are the same phone. */
export function normalisePhone(phone: string | null | undefined): string | null {
  const digits = String(phone ?? '').replace(/\D/g, '');
  return digits.length >= 8 ? digits.slice(-10) : null;
}

const hash = (kind: TrialIdKind, value: string) => createHash('sha256').update(`${kind}:${value}`).digest('hex');

/** The identifiers of a business signing up. */
export function trialIdsFor(input: { adminEmail?: string | null; businessEmail?: string | null; phone?: string | null }): TrialId[] {
  const out = new Map<string, TrialId>();
  const add = (kind: TrialIdKind, value: string | null) => {
    if (!value) return;
    const id = { kind, hash: hash(kind, value) };
    out.set(`${kind}:${id.hash}`, id);
  };
  add('EMAIL', normaliseEmail(input.adminEmail));
  add('EMAIL', normaliseEmail(input.businessEmail));
  add('DOMAIN', businessDomain(input.adminEmail));
  add('DOMAIN', businessDomain(input.businessEmail));
  add('PHONE', normalisePhone(input.phone));
  return [...out.values()];
}

/** True when any of these identifiers already had a free trial (on another company). */
export async function trialUsedBefore(prisma: any, ids: TrialId[], excludeTenantId?: string): Promise<boolean> {
  if (ids.length === 0) return false;
  try {
    const hit = await prisma.trialClaim.findFirst({
      where: {
        OR: ids.map((i) => ({ kind: i.kind, valueHash: i.hash })),
        ...(excludeTenantId && { NOT: { tenantId: excludeTenantId } }),
      },
      select: { id: true },
    });
    return Boolean(hit);
  } catch {
    return false; // table missing on an old database: do not block sign-ups
  }
}

/** Records that this company used the free trial (existing records are kept). */
export async function recordTrialClaim(prisma: any, tenantId: string, ids: TrialId[]): Promise<void> {
  if (ids.length === 0) return;
  await prisma.trialClaim.createMany({
    data: ids.map((i) => ({ kind: i.kind, valueHash: i.hash, tenantId })),
    skipDuplicates: true,
  });
}

/** Message shown when the business already had its free trial. */
export const TRIAL_USED_MESSAGE =
  'This business has already used its free trial. Choose a plan to continue using Kalpak.';
