import {
  ImapSmtpProvider,
  isAutomatedMessage,
  stripQuotedReply,
} from '../src/modules/email-integration/providers/imap-smtp.provider';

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

    it('detects newsletters and notification senders', () => {
      expect(isAutomatedMessage(headers({ 'list-unsubscribe': '<mailto:u@x.com>' }), 'editor@economictimes.com')).toBe(true);
      expect(isAutomatedMessage(headers({ 'list-id': 'devpost' }), 'darlyze@devpost.com')).toBe(true);
      expect(isAutomatedMessage(headers({ 'feedback-id': '1:2:3' }), 'team@brevo.com')).toBe(true);
      expect(isAutomatedMessage(headers({}), 'notifications-noreply@linkedin.com')).toBe(true);
      expect(isAutomatedMessage(headers({}), 'news@company.com')).toBe(true);
    });

    it('does not flag real people whose names contain keywords', () => {
      expect(isAutomatedMessage(headers({}), 'andrews@factory.com')).toBe(false);
      expect(isAutomatedMessage(headers({}), 'promod.k@factory.com')).toBe(false);
      expect(isAutomatedMessage(headers({}), 'janhvi.1252010010@vit.edu')).toBe(false);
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

  describe('nextCursor (sync position, independent of read/unread)', () => {
    it('moves to the last scanned message when everything succeeded', () => {
      expect(ImapSmtpProvider.nextCursor('77', 10, 15, [])).toBe('77:15');
    });

    it('stops before the first failed message so it is retried next poll', () => {
      expect(ImapSmtpProvider.nextCursor('77', 10, 15, ['imap:77:13', 'imap:77:14'])).toBe('77:12');
    });

    it('never moves backwards', () => {
      expect(ImapSmtpProvider.nextCursor('77', 10, 10, [])).toBe('77:10');
      expect(ImapSmtpProvider.nextCursor('77', 10, 15, ['imap:77:5'])).toBe('77:10');
    });
  });
});
