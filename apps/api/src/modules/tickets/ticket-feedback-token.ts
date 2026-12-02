import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Signed, expiring link token that lets an email-only customer answer "Is your issue fixed?"
 * without logging in (the same idea as Zendesk/Freshdesk satisfaction and close links).
 *
 * The token names one tenant, one ticket, one customer and ONE resolution (resolvedAt), so:
 * - it cannot be edited to point at another ticket (HMAC signature),
 * - it stops working once the ticket is reopened and resolved again,
 * - it expires after the reopen window.
 */
export interface FeedbackTokenPayload {
  tn: string; // tenant id
  t: string; // ticket id
  c: string; // customer id
  r: number; // resolvedAt (ms) of the resolution being confirmed
  exp: number; // expiry (ms)
}

function secret(): string {
  const s = process.env.SESSION_SECRET || process.env.TICKET_FEEDBACK_SECRET;
  if (!s || s.length < 16) {
    // Never sign with a guessable default in production
    if (process.env.NODE_ENV === 'production') throw new Error('SESSION_SECRET is not configured');
    return 'kalpak-dev-only-ticket-feedback-secret';
  }
  return s;
}

function sign(body: string): string {
  return createHmac('sha256', secret()).update(`ticket-feedback:${body}`).digest('base64url');
}

export function createFeedbackToken(payload: FeedbackTokenPayload): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${sign(body)}`;
}

/** Returns the payload when the signature is valid and the token has not expired; otherwise null. */
export function verifyFeedbackToken(token: string, now = Date.now()): FeedbackTokenPayload | null {
  if (typeof token !== 'string' || token.length > 2000) return null;
  const [body, signature] = token.split('.');
  if (!body || !signature) return null;

  const expected = Buffer.from(sign(body));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;

  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as FeedbackTokenPayload;
    if (!payload.tn || !payload.t || !payload.c || typeof payload.r !== 'number' || typeof payload.exp !== 'number') {
      return null;
    }
    if (payload.exp < now) return null;
    return payload;
  } catch {
    return null;
  }
}
