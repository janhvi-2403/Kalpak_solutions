import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Signed link that opens the live chat for ONE ticket as ONE customer, without logging in
 * (the "magic link" pattern help desks use for email-only customers).
 *
 * - HMAC-signed, so it cannot be edited to open another ticket or another company's data.
 * - Domain-separated from the feedback-link token ("ticket-chat:" prefix), so neither can be
 *   used as the other.
 * - Expires; the server additionally refuses new messages on long-closed tickets.
 */
export interface ChatTokenPayload {
  tn: string; // tenant id
  t: string; // ticket id
  c: string; // customer id
  exp: number; // expiry (ms)
}

/** How long a chat link from an email keeps working. */
export const CHAT_LINK_TTL_MS = 180 * 24 * 60 * 60 * 1000;

function secret(): string {
  const s = process.env.SESSION_SECRET || process.env.TICKET_FEEDBACK_SECRET;
  if (!s || s.length < 16) {
    if (process.env.NODE_ENV === 'production') throw new Error('SESSION_SECRET is not configured');
    return 'kalpak-dev-only-ticket-chat-secret';
  }
  return s;
}

function sign(body: string): string {
  return createHmac('sha256', secret()).update(`ticket-chat:${body}`).digest('base64url');
}

export function createChatToken(payload: ChatTokenPayload): string {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${sign(body)}`;
}

/** Payload when the signature is valid and the link has not expired; otherwise null. */
export function verifyChatToken(token: string, now = Date.now()): ChatTokenPayload | null {
  if (typeof token !== 'string' || token.length > 2000) return null;
  const [body, signature, extra] = token.split('.');
  if (!body || !signature || extra !== undefined) return null;

  const expected = Buffer.from(sign(body));
  const given = Buffer.from(signature);
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) return null;

  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as ChatTokenPayload;
    if (!payload.tn || !payload.t || !payload.c || typeof payload.exp !== 'number') return null;
    if (payload.exp < now) return null;
    return payload;
  } catch {
    return null;
  }
}

/**
 * Someone counts as "online" in a ticket chat if their chat window checked in this recently
 * (the open window polls every few seconds).
 */
export const CHAT_PRESENCE_WINDOW_MS = 45_000;

export function isChatOnline(lastSeenAt: Date | null | undefined, now = Date.now()): boolean {
  return Boolean(lastSeenAt && now - lastSeenAt.getTime() < CHAT_PRESENCE_WINDOW_MS);
}
