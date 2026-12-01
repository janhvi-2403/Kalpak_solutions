import { Injectable, Inject, forwardRef } from '@nestjs/common';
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

  constructor(
    private readonly gmailProvider: GmailEmailProvider,
    private readonly imapProvider: ImapSmtpProvider,
    @Inject(forwardRef(() => GmailSyncService))
    private readonly gmailSync: GmailSyncService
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
      return this.imapProvider.sendEmail(this.decryptImapCredentials(connection), options);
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
}
