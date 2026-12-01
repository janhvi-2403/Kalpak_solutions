import { Injectable, Inject, Logger, forwardRef } from '@nestjs/common';
import { MailService } from '../../core/mail/mail.service';
import { encryptSecret, decryptSecret } from '@kalpak/auth';
import { getConfig } from '@kalpak/config';
import { EmailConnection } from '@kalpak/database';
import { GmailEmailProvider, ParsedGmailMessage } from './providers/gmail.provider';
import { ImapSmtpProvider, ImapSmtpCredentials, OutgoingMailOptions } from './providers/imap-smtp.provider';
import { GmailSyncService } from './gmail-sync.service';

export const IMAP_PROVIDER = 'IMAP_SMTP';

/**
 * Single entry point for reading from and sending through a tenant's connected mailbox,
 * whichever way it was connected (Google OAuth or IMAP/SMTP with an app password).
 */
@Injectable()
export class MailboxService {
  private readonly config = getConfig();
  private readonly logger = new Logger(MailboxService.name);

  constructor(
    private readonly gmailProvider: GmailEmailProvider,
    private readonly imapProvider: ImapSmtpProvider,
    @Inject(forwardRef(() => GmailSyncService))
    private readonly gmailSync: GmailSyncService,
    private readonly mailService: MailService
  ) {}

  private get encryptionKey(): string {
    return this.config.SESSION_SECRET || 'kalpak_default_secure_token_encryption_key_32_chars';
  }

  isImap(connection: Pick<EmailConnection, 'provider'>): boolean {
    return connection.provider === IMAP_PROVIDER;
  }

  encryptImapCredentials(creds: ImapSmtpCredentials): string {
    return encryptSecret(JSON.stringify(creds), this.encryptionKey);
  }

  decryptImapCredentials(connection: EmailConnection): ImapSmtpCredentials {
    return JSON.parse(decryptSecret(connection.encryptedTokenData, this.encryptionKey));
  }

  async fetchNewMessages(connection: EmailConnection): Promise<ParsedGmailMessage[]> {
    if (this.isImap(connection)) {
      return this.imapProvider.fetchNewMessages(this.decryptImapCredentials(connection));
    }
    const accessToken = await this.gmailSync.getValidAccessToken(connection);
    return this.gmailProvider.fetchNewMessages(accessToken, 'label:INBOX is:unread');
  }

  async markAsProcessed(connection: EmailConnection, providerMessageIds: string[]): Promise<void> {
    if (providerMessageIds.length === 0) return;
    if (this.isImap(connection)) {
      await this.imapProvider.markAsProcessed(this.decryptImapCredentials(connection), providerMessageIds);
      return;
    }
    const accessToken = await this.gmailSync.getValidAccessToken(connection);
    for (const id of providerMessageIds) {
      await this.gmailProvider.modifyMessageLabels(accessToken, id, { removeLabelIds: ['UNREAD'] });
    }
  }

  async sendEmail(
    connection: EmailConnection,
    options: OutgoingMailOptions
  ): Promise<{ providerMessageId: string; messageId: string }> {
    if (this.isImap(connection)) {
      const creds = this.decryptImapCredentials(connection);
      if (creds.smtpAvailable !== false) {
        try {
          return await this.imapProvider.sendEmail(creds, options);
        } catch (err) {
          this.logger.warn(`Direct SMTP send failed for ${connection.emailAddress}, using platform mailer: ${err}`);
        }
      }
      return this.sendViaPlatform(connection.emailAddress, options);
    }
    const accessToken = await this.gmailSync.getValidAccessToken(connection);
    return this.gmailProvider.sendEmail(accessToken, connection.emailAddress, {
      to: options.to,
      subject: options.subject,
      bodyHtml: options.bodyHtml,
      bodyText: options.bodyText,
      inReplyTo: options.inReplyTo,
      references: options.references,
    });
  }

  /**
   * Sends through the platform mailer (works where SMTP ports are blocked). The company name is
   * shown as the sender and Reply-To points at the company mailbox, so customer replies are
   * picked up by mailbox sync and threaded into the ticket.
   */
  private async sendViaPlatform(
    mailboxAddress: string,
    options: OutgoingMailOptions
  ): Promise<{ providerMessageId: string; messageId: string }> {
    const result = await this.mailService.sendEmail({
      to: options.to,
      subject: options.subject,
      html: options.bodyHtml || '',
      text: options.bodyText || options.subject,
      fromName: options.fromName,
      replyTo: mailboxAddress,
      inReplyTo: options.inReplyTo,
      references: options.references,
    });
    if (!result.success) {
      throw new Error(`Platform mailer failed: ${result.error || 'unknown error'}`);
    }
    const id = result.messageId || `platform-${Date.now()}`;
    return { providerMessageId: id, messageId: id };
  }
}
