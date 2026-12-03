import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Signed link behind the "How did we do?" (1-5) buttons in the ticket-closed email.
 * Names one tenant, ticket, customer and ONE closure (closedAt), so a link from an earlier
 * closure stops working after a reopen. Domain-separated from the chat and feedback links.
 */
export interface RatingTokenPayload {
  tn: string; // tenant id
  t: string; // ticket id
  c: string; // customer id
  cl: number; // closedAt (ms) of the closure being rated
  exp: number; // expiry (ms)
}

/** Customers can rate (or change their rating) for this long after closure. */
export const RATING_LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function secret(): string {
  const s = process.env.SESSION_SECRET || process.env.TICKET_FEEDBACK_SECRET;
  if (!s || s.length < 16) {
    if (process.env.NODE_ENV === 'production') throw new Error('SESSION_SECRET is not configured');
    return 'kalpak-dev-only-ticket-rating-secret';
  }
  return s;
}

function sign(body: string): string {
  return createHmac('sha256', secret()).update(`ticket-rating:${body}`).digest('base64url');
}

export function createRatingToken(payload: RatingTokenPayload): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${sign(body)}`;
}

export function verifyRatingToken(token: string, now = Date.now()): RatingTokenPayload | null {
  if (typeof token !== 'string' || token.length > 2000) return null;
  const [body, signature, extra] = token.split('.');
  if (!body || !signature || extra !== undefined) return null;

  const expected = Buffer.from(sign(body));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;

  try {
    const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as RatingTokenPayload;
    if (!p.tn || !p.t || !p.c || typeof p.cl !== 'number' || typeof p.exp !== 'number') return null;
    if (p.exp < now) return null;
    return p;
  } catch {
    return null;
  }
}
