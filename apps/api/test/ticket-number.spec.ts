import { findTicketNumber, formatTicketNumber, ticketPrefixFor } from '../src/modules/tickets/ticket-number';

describe('ticket numbers with the company prefix', () => {
  it('uses the first letters of the company name', () => {
    expect(ticketPrefixFor(null, 'Infosys')).toBe('INF');
    expect(ticketPrefixFor(undefined, 'Tata Motors Ltd')).toBe('TAT');
  });

  it("prefers the admin's own prefix", () => {
    expect(ticketPrefixFor('infy', 'Infosys')).toBe('INFY');
  });

  it('ignores an invalid saved prefix and falls back', () => {
    expect(ticketPrefixFor('X', 'Infosys')).toBe('INF');
    expect(ticketPrefixFor(null, '3M', '3m-india')).toBe('MIN');
    expect(ticketPrefixFor(null, '', '')).toBe('TKT');
  });

  it('formats the number', () => {
    expect(formatTicketNumber('INF', 2026, 7)).toBe('INF-2026-0007');
  });

  it('finds new and old numbers in an email subject', () => {
    expect(findTicketNumber('Re: [INF-2026-0007] Spindle noise')).toBe('INF-2026-0007');
    expect(findTicketNumber('Re: kal-2026-0002 VPN')).toBe('KAL-2026-0002');
    expect(findTicketNumber('Hello, machine stopped')).toBeNull();
  });
});
