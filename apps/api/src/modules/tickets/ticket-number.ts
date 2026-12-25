/**
 * Ticket numbers carry the client company's own prefix: Infosys -> INF-2026-0001.
 * The company admin can set the prefix in Settings; otherwise it is the first letters of the
 * company name. Pure functions, no database access.
 */

export const TICKET_PREFIX_RE = /^[A-Z]{2,6}$/;

/** Prefix to use: the saved one if valid, else the first 3 letters of the company name (or slug). */
export function ticketPrefixFor(saved: string | null | undefined, companyName: string | null | undefined, slug?: string | null): string {
  const clean = (v: string | null | undefined) => (v ?? '').toUpperCase().replace(/[^A-Z]/g, '');
  const own = clean(saved);
  if (TICKET_PREFIX_RE.test(own)) return own;
  const fromName = clean(companyName).slice(0, 3);
  if (fromName.length >= 2) return fromName;
  const fromSlug = clean(slug).slice(0, 3);
  return fromSlug.length >= 2 ? fromSlug : 'TKT';
}

export function formatTicketNumber(prefix: string, year: number, seq: number): string {
  return `${prefix}-${year}-${String(seq).padStart(4, '0')}`;
}

/**
 * Finds a ticket number in an email subject, e.g. "Re: [INF-2026-0007] Spindle noise".
 * Accepts any company prefix (and the older KAL- numbers); the caller looks it up within the
 * company, so another company's number never matches.
 */
export function findTicketNumber(text: string | null | undefined): string | null {
  const m = (text ?? '').match(/\b([A-Z]{2,6}-\d{4}-\d{4,})\b/i) ?? (text ?? '').match(/\b(TK-\d{4,})\b/i);
  return m?.[1] ? m[1].toUpperCase() : null;
}
