import { Injectable, Logger } from '@nestjs/common';
import { ImapFlow } from 'imapflow';
import { simpleParser, AddressObject } from 'mailparser';

/** Attachments kept per inbound email (each is still checked for type and size). */
const MAX_EMAIL_ATTACHMENTS = 5;
import * as nodemailer from 'nodemailer';
import { randomUUID } from 'crypto';
import { ParsedGmailMessage } from './gmail.provider';

/**
 * Mailbox credentials for a company mailbox connected over IMAP (receive) + SMTP (send).
 * Works with any provider that supports app passwords (Gmail, Zoho, Yahoo, custom hosting).
 * Stored encrypted in EmailConnection.encryptedTokenData — never returned to the client.
 */
export interface ImapSmtpCredentials {
  type: 'IMAP_SMTP';
  username: string;
  password: string;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  /**
   * False when the server cannot reach the SMTP port (e.g. Render free tier blocks 25/465/587).
   * Sending then goes through the platform mailer with Reply-To set to this mailbox.
   */
  smtpAvailable?: boolean;
}

export type MailboxPreset = 'GMAIL' | 'ZOHO' | 'YAHOO' | 'CUSTOM';

export const MAILBOX_PRESETS: Record<Exclude<MailboxPreset, 'CUSTOM'>, Omit<ImapSmtpCredentials, 'type' | 'username' | 'password'>> = {
  GMAIL: { imapHost: 'imap.gmail.com', imapPort: 993, smtpHost: 'smtp.gmail.com', smtpPort: 465 },
  ZOHO: { imapHost: 'imap.zoho.in', imapPort: 993, smtpHost: 'smtp.zoho.in', smtpPort: 465 },
  YAHOO: { imapHost: 'imap.mail.yahoo.com', imapPort: 993, smtpHost: 'smtp.mail.yahoo.com', smtpPort: 465 },
};

export interface OutgoingMailOptions {
  fromName?: string;
  to: string;
  subject: string;
  bodyHtml?: string;
  bodyText?: string;
  inReplyTo?: string;
  references?: string;
}

const MAX_MESSAGES_PER_POLL = 25;
const SYSTEM_SENDER_WORDS = new Set([
  'newsletter',
  'newsletters',
  'news',
  'notification',
  'notifications',
  'notify',
  'digest',
  'marketing',
  'mailer',
  'promo',
  'promotions',
  'alerts',
  'updates',
]);

function uidOf(providerMessageId: string): number {
  return Number(providerMessageId.split(':').pop()) || 0;
}

@Injectable()
export class ImapSmtpProvider {
  private readonly logger = new Logger(ImapSmtpProvider.name);

  private createImapClient(creds: ImapSmtpCredentials): ImapFlow {
    return new ImapFlow({
      host: creds.imapHost,
      port: creds.imapPort,
      secure: creds.imapPort === 993,
      auth: { user: creds.username, pass: creds.password },
      logger: false,
      socketTimeout: 30000,
    });
  }

  private createSmtpTransport(creds: ImapSmtpCredentials) {
    return nodemailer.createTransport({
      host: creds.smtpHost,
      port: creds.smtpPort,
      secure: creds.smtpPort === 465,
      auth: { user: creds.username, pass: creds.password },
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 15000,
    });
  }

  /**
   * Verifies IMAP login (required) and SMTP login (optional). Throws a user-readable error when
   * the mailbox cannot be read. Returns whether direct SMTP sending is possible from this server.
   */
  async verifyCredentials(creds: ImapSmtpCredentials): Promise<{ smtpAvailable: boolean; smtpError?: string }> {
    const client = this.createImapClient(creds);
    try {
      await client.connect();
      await client.mailboxOpen('INBOX', { readOnly: true });
    } catch (err: any) {
      throw new Error(
        `Could not sign in to the mailbox (IMAP ${creds.imapHost}). Check the email address and App Password, ` +
          `and make sure IMAP is enabled in the mailbox settings. Details: ${err?.responseText || err?.message || err}`
      );
    } finally {
      await client.logout().catch(() => undefined);
    }

    try {
      await this.createSmtpTransport(creds).verify();
      return { smtpAvailable: true };
    } catch (err: any) {
      const message = String(err?.message || err);
      // A wrong password on SMTP (but not IMAP) is a real configuration problem.
      if (/auth|credential|535|534/i.test(message)) {
        throw new Error(`Mailbox can receive but SMTP sign-in was rejected (${creds.smtpHost}). Details: ${message}`);
      }
      // Network blocks/timeouts are expected on some hosts; sending will use the platform mailer.
      this.logger.warn(`SMTP ${creds.smtpHost}:${creds.smtpPort} unreachable, using platform mailer: ${message}`);
      return { smtpAvailable: false, smtpError: message };
    }
  }

  /**
   * Fetches INBOX messages newer than the sync cursor ("uidValidity:lastUid"). Read/unread status
   * is ignored, so an email someone already opened in Gmail still becomes a ticket. Without a
   * cursor (first sync after connecting) it only records the current position.
   * Messages come back oldest first so the cursor only moves forward.
   */
  async fetchNewMessages(
    creds: ImapSmtpCredentials,
    cursor?: string | null
  ): Promise<{ messages: ParsedGmailMessage[]; uidValidity: string; baselineUid: number; scannedUpToUid: number }> {
    const client = this.createImapClient(creds);
    const messages: ParsedGmailMessage[] = [];

    await client.connect();
    try {
      const lock = await client.getMailboxLock('INBOX');
      try {
        const mailbox = client.mailbox;
        const uidValidity = mailbox ? String(mailbox.uidValidity) : '0';
        const highestUid = mailbox && mailbox.uidNext ? Number(mailbox.uidNext) - 1 : 0;

        const [cursorValidity, cursorUid] = (cursor || '').split(':');
        const lastUid = cursorValidity === uidValidity ? Number(cursorUid) || 0 : null;

        // First sync after connecting: start from "now". Importing older mail would turn the
        // mailbox's existing newsletters and alerts into tickets.
        if (lastUid === null) {
          return { messages, uidValidity, baselineUid: highestUid, scannedUpToUid: highestUid };
        }

        if (highestUid <= lastUid) {
          return { messages, uidValidity, baselineUid: lastUid, scannedUpToUid: lastUid };
        }
        const found = await client.search({ uid: `${lastUid + 1}:*` }, { uid: true });
        const uids = (Array.isArray(found) ? found : [])
          .filter((u) => u > lastUid)
          .sort((x, y) => x - y)
          .slice(0, MAX_MESSAGES_PER_POLL);
        if (uids.length === 0) {
          return { messages, uidValidity, baselineUid: lastUid, scannedUpToUid: lastUid };
        }

        for await (const msg of client.fetch(uids, { uid: true, source: true }, { uid: true })) {
          if (!msg.source) continue;
          try {
            messages.push(await this.parseRawMessage(`imap:${uidValidity}:${msg.uid}`, msg.uid, msg.source));
          } catch (err) {
            this.logger.warn(`Skipping unparsable IMAP message uid=${msg.uid}: ${err}`);
          }
        }
        messages.sort((x, y) => uidOf(x.providerMessageId) - uidOf(y.providerMessageId));
        return { messages, uidValidity, baselineUid: lastUid, scannedUpToUid: uids[uids.length - 1] ?? lastUid };
      } finally {
        lock.release();
      }
    } finally {
      await client.logout().catch(() => undefined);
    }
  }

  /**
   * Computes the next sync cursor: up to the last message handled, but never past a message that
   * failed, so failed messages are retried on the next poll (successes are de-duplicated by ID).
   */
  static nextCursor(
    uidValidity: string,
    baselineUid: number,
    scannedUpToUid: number,
    failedIds: string[]
  ): string {
    const failed = failedIds.map(uidOf).filter((u) => u > 0);
    let last = Math.max(baselineUid, scannedUpToUid);
    if (failed.length > 0) last = Math.max(baselineUid, Math.min(...failed) - 1);
    return `${uidValidity}:${last}`;
  }

  async sendEmail(
    creds: ImapSmtpCredentials,
    options: OutgoingMailOptions
  ): Promise<{ providerMessageId: string; messageId: string }> {
    const domain = creds.username.split('@')[1] || 'kalpak.local';
    const messageId = `<${randomUUID()}@${domain}>`;
    const from = options.fromName
      ? `"${options.fromName.replace(/"/g, '')}" <${creds.username}>`
      : creds.username;

    const info = await this.createSmtpTransport(creds).sendMail({
      from,
      to: options.to,
      subject: options.subject,
      html: options.bodyHtml,
      text: options.bodyText,
      messageId,
      inReplyTo: options.inReplyTo,
      references: options.references,
      headers: {
        // Tell other mail systems this is an automated system message, so their
        // auto-responders do not reply to it (prevents ticket/email loops).
        'Auto-Submitted': 'auto-generated',
        'X-Auto-Response-Suppress': 'All',
      },
    });

    return { providerMessageId: info.messageId || messageId, messageId: info.messageId || messageId };
  }

  private async parseRawMessage(
    providerMessageId: string,
    uid: number,
    source: Buffer
  ): Promise<ParsedGmailMessage> {
    const parsed = await simpleParser(source);

    const firstAddress = (field?: AddressObject | AddressObject[]) => {
      const obj = Array.isArray(field) ? field[0] : field;
      return obj?.value?.[0];
    };
    const joinAddresses = (field?: AddressObject | AddressObject[]) => {
      const list = Array.isArray(field) ? field : field ? [field] : [];
      return list.flatMap((o) => o.value.map((v) => v.address).filter(Boolean)).join(', ');
    };

    const from = firstAddress(parsed.from);
    const references = Array.isArray(parsed.references)
      ? parsed.references.join(' ')
      : parsed.references || undefined;

    return {
      providerMessageId,
      messageId: parsed.messageId || `<imap-${uid}-${Date.now()}@kalpak.local>`,
      fromEmail: (from?.address || '').toLowerCase().trim(),
      fromName: from?.name || undefined,
      toEmail: joinAddresses(parsed.to),
      ccEmail: joinAddresses(parsed.cc) || undefined,
      subject: parsed.subject || '(No subject)',
      bodyText: stripQuotedReply(parsed.text || ''),
      bodyHtml: typeof parsed.html === 'string' ? parsed.html : undefined,
      inReplyTo: parsed.inReplyTo || undefined,
      references,
      receivedAt: parsed.date || new Date(),
      isAutomated: isAutomatedMessage(parsed.headers, from?.address || ''),
      // Real attachments only: skip images embedded in the HTML (logos in signatures)
      attachments: (parsed.attachments || [])
        .filter((a) => !a.related && a.content && a.content.length > 0)
        .slice(0, MAX_EMAIL_ATTACHMENTS)
        .map((a) => ({
          fileName: a.filename || 'attachment',
          contentType: a.contentType || 'application/octet-stream',
          content: a.content,
        })),
      rawPayload: null,
    };
  }
}

/**
 * Detects mail that must never become a ticket: auto-replies, bounces, newsletters, marketing,
 * social/notification digests and no-reply senders. Ticketing these floods the queue with junk
 * and auto-replying to them can cause email loops.
 */
export function isAutomatedMessage(headers: Map<string, any>, fromAddress: string): boolean {
  const header = (name: string) => String(headers.get(name) ?? '').toLowerCase();
  const from = fromAddress.toLowerCase();
  const localPart = from.split('@')[0] || '';

  // System senders: bounces, no-reply and notification/newsletter mailboxes.
  // Keywords are matched as whole words so real people (e.g. "andrews@", "promod@") pass.
  const compact = localPart.replace(/[._-]/g, '');
  if (/^(mailerdaemon|postmaster|bounces?)$/.test(compact)) return true;
  if (compact.includes('noreply') || compact.includes('donotreply')) return true;
  const words = localPart.split(/[._+-]+/);
  if (words.some((w) => SYSTEM_SENDER_WORDS.has(w))) return true;

  // Auto-replies (out-of-office etc.)
  const autoSubmitted = header('auto-submitted');
  if (autoSubmitted && autoSubmitted !== 'no') return true;
  if (headers.has('x-autoreply') || headers.has('x-autorespond')) return true;
  if (header('x-auto-response-suppress').includes('all')) return true;

  // Bulk mail: mailing lists, newsletters and marketing platforms always send these headers
  if (['bulk', 'junk', 'list', 'auto_reply'].includes(header('precedence'))) return true;
  if (headers.has('list-unsubscribe') || headers.has('list-id')) return true;
  if (headers.has('feedback-id') || headers.has('x-campaign') || headers.has('x-mailchimp-id')) return true;

  return false;
}

/**
 * Keeps only the new text of a reply, dropping the quoted previous conversation
 * ("On Mon, X wrote:" and "> quoted" lines), so ticket timelines stay readable.
 */
export function stripQuotedReply(text: string): string {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const kept: string[] = [];
  for (const line of lines) {
    if (/^On .+wrote:\s*$/i.test(line.trim())) break;
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(line.trim())) break;
    if (/^From:\s.+/i.test(line.trim()) && kept.length > 0) break;
    if (line.trim().startsWith('>')) continue;
    kept.push(line);
  }
  const result = kept.join('\n').trim();
  return result || text.trim();
}
