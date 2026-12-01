import { isAutomatedMessage, stripQuotedReply } from '../src/modules/email-integration/providers/imap-smtp.provider';

const headers = (entries: Record<string, string>) => new Map(Object.entries(entries));

describe('IMAP/SMTP mailbox helpers', () => {
  describe('isAutomatedMessage (email loop protection)', () => {
    it('treats a normal customer email as human', () => {
      expect(isAutomatedMessage(headers({}), 'ravi@customer.com')).toBe(false);
      expect(isAutomatedMessage(headers({ 'auto-submitted': 'no' }), 'ravi@customer.com')).toBe(false);
    });

    it('detects bounces and no-reply senders', () => {
      expect(isAutomatedMessage(headers({}), 'MAILER-DAEMON@googlemail.com')).toBe(true);
      expect(isAutomatedMessage(headers({}), 'no-reply@shop.com')).toBe(true);
      expect(isAutomatedMessage(headers({}), 'donotreply@bank.com')).toBe(true);
    });

    it('detects auto-replies and bulk mail by header', () => {
      expect(isAutomatedMessage(headers({ 'auto-submitted': 'auto-replied' }), 'a@b.com')).toBe(true);
      expect(isAutomatedMessage(headers({ precedence: 'bulk' }), 'a@b.com')).toBe(true);
      expect(isAutomatedMessage(headers({ 'x-autoreply': 'yes' }), 'a@b.com')).toBe(true);
    });
  });

  describe('stripQuotedReply', () => {
    it('keeps only the new part of a Gmail-style reply', () => {
      const text = 'Still not working after restart.\n\nOn Mon, 1 Dec 2026 at 10:00, Support <s@x.com> wrote:\n> Please restart the machine.';
      expect(stripQuotedReply(text)).toBe('Still not working after restart.');
    });

    it('drops Outlook-style original message blocks', () => {
      const text = 'Thanks, fixed now.\n-----Original Message-----\nFrom: Support';
      expect(stripQuotedReply(text)).toBe('Thanks, fixed now.');
    });

    it('returns the original text when everything would be stripped', () => {
      expect(stripQuotedReply('> only quoted')).toBe('> only quoted');
    });
  });
});
