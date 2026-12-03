import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Signed "My requests" link: lists every ticket of ONE customer of ONE company, without login.
 * Sent only to the customer's own email address (the same address that already receives every
 * one of those tickets' emails). Domain-separated ("ticket-history:") from the chat, feedback and
 * rating links, so none can be used as another.
 */
export interface HistoryTokenPayload {
  tn: string; // tenant id
  c: string; // customer id
  exp: number; // expiry (ms)
}

export const HISTORY_LINK_TTL_MS = 180 * 24 * 60 * 60 * 1000;

function secret(): string {
  const s = process.env.SESSION_SECRET || process.env.TICKET_FEEDBACK_SECRET;
  if (!s || s.length < 16) {
    if (process.env.NODE_ENV === 'production') throw new Error('SESSION_SECRET is not configured');
    return 'kalpak-dev-only-ticket-history-secret';
  }
  return s;
}

function sign(body: string): string {
  return createHmac('sha256', secret()).update(`ticket-history:${body}`).digest('base64url');
}

export function createHistoryToken(payload: HistoryTokenPayload): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${sign(body)}`;
}

export function verifyHistoryToken(token: string, now = Date.now()): HistoryTokenPayload | null {
  if (typeof token !== 'string' || token.length > 2000) return null;
  const [body, signature, extra] = token.split('.');
  if (!body || !signature || extra !== undefined) return null;
  const expected = Buffer.from(sign(body));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as HistoryTokenPayload;
    if (!payload.tn || !payload.c || typeof payload.exp !== 'number') return null;
    // A chat/feedback payload carries a ticket id; never accept one here
    if ((payload as any).t !== undefined) return null;
    if (payload.exp < now) return null;
    return payload;
  } catch {
    return null;
  }
}

export function historyTokenFor(tenantId: string, customerId: string): string {
  return createHistoryToken({ tn: tenantId, c: customerId, exp: Date.now() + HISTORY_LINK_TTL_MS });
}
