import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PrismaService } from '../../../core/database/prisma.service';
import { logger } from '@kalpak/logger';
import { getConfig } from '@kalpak/config';
import { MailboxService } from '../../email-integration/mailbox.service';
import { MailService } from '../../../core/mail/mail.service';
import { EmailConnectionStatus, EmailDirection, EmailProcessingStatus } from '@kalpak/database';

export interface EmailDispatchPayload {
  tenantId?: string;
  ticketId?: string;
  to: string;
  recipientName?: string;
  subject: string;
  template: 'TICKET_CREATED' | 'TICKET_ASSIGNED' | 'STATUS_CHANGED' | 'SLA_BREACH' | 'GENERIC';
  data: Record<string, any>;
}

@Injectable()
export class EmailNotificationAdapter {
  private readonly config = getConfig();

  constructor(
    private readonly prisma: PrismaService,
    private readonly moduleRef: ModuleRef,
    private readonly mailService: MailService
  ) {}

  private getWebBaseUrl(): string {
    const configured = this.config.WEB_BASE_URL;
    if (process.env.NODE_ENV === 'production' && (!configured || configured.includes('localhost'))) {
      return 'https://kalpak-web-wzow.onrender.com';
    }
    return configured || 'http://localhost:3000';
  }

  async send(payload: EmailDispatchPayload): Promise<{ success: boolean; messageId: string }> {
    // link === null means the recipient has no account to open (email-only customer)
    const link: string | null =
      payload.data.link === null ? null : payload.data.link || `${this.getWebBaseUrl()}/dashboard/tickets`;

    // ─────────────────────────────────────────────────────────────────────────
    // If tenantId is provided, check for active Gmail connection and settings
    // ─────────────────────────────────────────────────────────────────────────
    if (payload.tenantId) {
      try {
        const emailConfig = await this.prisma.emailConfiguration.findUnique({
          where: { tenantId: payload.tenantId },
        });

        // Respect Client Admin notification preference toggles
        if (emailConfig) {
          if (payload.template === 'TICKET_CREATED' && !emailConfig.notifyTicketCreated) {
            return { success: true, messageId: 'skipped_by_tenant_policy' };
          }
          if (payload.template === 'TICKET_ASSIGNED' && !emailConfig.notifyTicketAssigned) {
            return { success: true, messageId: 'skipped_by_tenant_policy' };
          }
          if (payload.template === 'STATUS_CHANGED') {
            if (payload.data?.newStatus === 'RESOLVED' && !emailConfig.notifyTicketResolved) {
              return { success: true, messageId: 'skipped_by_tenant_policy' };
            }
            if (payload.data?.newStatus === 'CLOSED' && !emailConfig.notifyTicketClosed) {
              return { success: true, messageId: 'skipped_by_tenant_policy' };
            }
            if (!emailConfig.notifyTicketStatusChanged) {
              return { success: true, messageId: 'skipped_by_tenant_policy' };
            }
          }
          if (payload.template === 'SLA_BREACH' && !emailConfig.notifyLongOpenTicket) {
            return { success: true, messageId: 'skipped_by_tenant_policy' };
          }
        }

        const connection = await this.prisma.emailConnection.findUnique({
          where: { tenantId: payload.tenantId },
        });

        if (connection && connection.status === EmailConnectionStatus.CONNECTED) {
          const mailbox = this.moduleRef.get(MailboxService, { strict: false });
          const htmlContent = this.generateHtml(payload, link);
          const thread = await this.findThreadHeaders(payload.tenantId, payload.ticketId);
          const tenant = await this.prisma.tenant.findUnique({
            where: { id: payload.tenantId },
            select: { name: true },
          });

          const sent = await mailbox.sendEmail(connection, {
            fromName: tenant?.name ? `${tenant.name} Support` : undefined,
            to: payload.to,
            subject: payload.subject,
            bodyHtml: htmlContent,
            inReplyTo: thread?.inReplyTo,
            references: thread?.references,
          });

          await this.prisma.emailMessage.create({
            data: {
              tenantId: payload.tenantId,
              ticketId: payload.ticketId || null,
              provider: connection.provider,
              providerMessageId: sent.providerMessageId,
              messageId: sent.messageId,
              inReplyTo: thread?.inReplyTo || null,
              references: thread?.references || null,
              fromEmail: connection.emailAddress,
              toEmail: payload.to,
              subject: payload.subject,
              bodyHtml: htmlContent,
              direction: EmailDirection.OUTBOUND,
              processingStatus: EmailProcessingStatus.PROCESSED,
              receivedAt: new Date(),
            },
          });

          logger.info(
            { tenantId: payload.tenantId, to: payload.to, subject: payload.subject, provider: connection.provider },
            '[EmailNotificationAdapter] Notification email sent from company mailbox'
          );
          return { success: true, messageId: sent.messageId };
        }
      } catch (err) {
        logger.error(
          { err, tenantId: payload.tenantId, to: payload.to, subject: payload.subject },
          '[EmailNotificationAdapter] Company mailbox send failed, falling back to platform mailer'
        );
      }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // Fallback: platform mailer (Kalpak's Gmail SMTP / Resend). Replies go to the
    // company's support address when one is configured.
    // ─────────────────────────────────────────────────────────────────────────
    let replyTo: string | undefined;
    if (payload.tenantId) {
      const cfg = await this.prisma.emailConfiguration
        .findUnique({ where: { tenantId: payload.tenantId }, select: { supportEmail: true } })
        .catch(() => null);
      replyTo = cfg?.supportEmail || undefined;
    }

    const result = await this.mailService.sendEmail({
      to: payload.to,
      subject: payload.subject,
      html: this.generateHtml(payload, link),
      text: [
        payload.subject,
        payload.data.message || payload.data.note || '',
        payload.data.chatUrl ? `Chat with our support team: ${payload.data.chatUrl}` : '',
        payload.data.historyUrl ? `All your requests: ${payload.data.historyUrl}` : '',
        link ? `View details: ${link}` : 'Reply to this email to add details.',
      ]
        .filter(Boolean)
        .join('\n\n'),
      replyTo,
    });

    if (!result.success) {
      logger.warn(
        { to: payload.to, subject: payload.subject, error: result.error },
        '[EmailNotificationAdapter] Notification email could not be delivered (no mailbox connected and platform mailer failed)'
      );
    }
    return { success: result.success, messageId: result.messageId || 'not_sent' };
  }

  /**
   * Returns In-Reply-To/References so every email about one ticket shows as a single
   * conversation in the customer's inbox.
   */
  private async findThreadHeaders(
    tenantId: string,
    ticketId?: string
  ): Promise<{ inReplyTo: string; references: string } | null> {
    if (!ticketId) return null;
    const messages = await this.prisma.emailMessage.findMany({
      where: { tenantId, ticketId, messageId: { not: null } },
      orderBy: { createdAt: 'asc' },
      select: { messageId: true },
      take: 20,
    });
    const ids = messages.map((m) => m.messageId).filter((id): id is string => !!id);
    if (ids.length === 0) return null;
    return { inReplyTo: ids[ids.length - 1]!, references: ids.join(' ') };
  }

  private generateHtml(payload: EmailDispatchPayload, link: string | null): string {
    const esc = (v: unknown) =>
      String(v ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
    const message: string = payload.data.message || payload.data.note || '';
    const fromLine = payload.data.authorName ? `<p style="margin: 0 0 6px; font-size: 12px; color: #64748b;">${esc(payload.data.authorName)} wrote:</p>` : '';
    return `
      <div style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; max-width: 600px; margin: 0 auto; color: #1e293b; line-height: 1.6;">
        <div style="background-color: #f97316; padding: 18px 24px; border-radius: 8px 8px 0 0;">
          <h2 style="color: #ffffff; margin: 0; font-size: 20px;">Kalpak Service Notification</h2>
        </div>
        <div style="padding: 24px; border: 1px solid #e2e8f0; border-top: none; border-radius: 0 0 8px 8px; background-color: #ffffff;">
          <p style="font-size: 16px; margin-top: 0;">Hello ${esc(payload.recipientName || 'Valued Customer')},</p>
          <p style="font-size: 15px; color: #334155;">${esc(payload.subject)}</p>
          ${message ? `<div style="margin: 16px 0; padding: 14px 16px; border: 1px solid #e2e8f0; border-radius: 6px;">${fromLine}<div style="font-size: 14px; color: #0f172a; white-space: pre-wrap;">${esc(message)}</div></div>` : ''}
          
          <div style="background-color: #f8fafc; border-left: 4px solid #f97316; padding: 14px 16px; margin: 20px 0; border-radius: 4px;">
            <p style="margin: 0; font-size: 14px;"><strong>Ticket:</strong> ${esc(payload.data.ticketNumber || 'N/A')}</p>
            ${payload.data.title ? `<p style="margin: 4px 0 0; font-size: 14px;"><strong>Subject:</strong> ${esc(payload.data.title)}</p>` : ''}
            ${payload.data.priority ? `<p style="margin: 4px 0 0; font-size: 14px;"><strong>Priority:</strong> ${esc(payload.data.priority)}</p>` : ''}
            ${payload.data.newStatus ? `<p style="margin: 4px 0 0; font-size: 14px;"><strong>New Status:</strong> ${esc(payload.data.newStatus)}</p>` : ''}
          </div>

          ${payload.data.feedbackYesUrl && payload.data.feedbackNoUrl ? `
          <div style="margin: 24px 0; padding: 16px; border: 1px solid #bbf7d0; background-color: #f0fdf4; border-radius: 8px;">
            <p style="margin: 0 0 12px; font-size: 15px; font-weight: bold; color: #14532d;">Is your issue fixed?</p>
            <a href="${esc(payload.data.feedbackYesUrl)}" style="background-color: #16a34a; color: #ffffff; padding: 10px 18px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 14px; display: inline-block; margin-right: 8px;">Yes, it's fixed</a>
            <a href="${esc(payload.data.feedbackNoUrl)}" style="background-color: #ffffff; color: #b91c1c; padding: 9px 17px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 14px; display: inline-block; border: 1px solid #fca5a5;">No, still a problem</a>
          </div>` : ''}

          ${Array.isArray(payload.data.ratingUrls) && payload.data.ratingUrls.length === 5 ? `
          <div style="margin: 24px 0; padding: 16px; border: 1px solid #e2e8f0; background-color: #f8fafc; border-radius: 8px; text-align: center;">
            <p style="margin: 0 0 12px; font-size: 15px; font-weight: bold; color: #0f172a;">How did we do?</p>
            ${['Very poor', 'Poor', 'Okay', 'Good', 'Excellent']
              .map(
                (label, i) =>
                  `<a href="${esc(payload.data.ratingUrls[i])}" style="display: inline-block; margin: 3px; padding: 8px 10px; min-width: 64px; border-radius: 6px; border: 1px solid #cbd5e1; background-color: #ffffff; color: #0f172a; text-decoration: none; font-size: 13px;"><strong style="font-size: 16px;">${i + 1}</strong><br/>${label}</a>`,
              )
              .join('')}
            <p style="margin: 10px 0 0; font-size: 12px; color: #64748b;">One click. It helps us improve.</p>
          </div>` : ''}

          ${payload.data.chatUrl ? `
          <p style="margin: 24px 0 8px;">
            <a href="${esc(payload.data.chatUrl)}" style="background-color: #2563eb; color: #ffffff; padding: 10px 20px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 14px; display: inline-block;">
              Chat with our support team
            </a>
          </p>
          <p style="margin: 0 0 16px; font-size: 12px; color: #64748b;">Opens a live conversation about this ticket. No login needed.</p>` : ''}

          ${payload.data.historyUrl ? `
          <p style="margin: 0 0 16px; font-size: 12px; color: #64748b;">
            <a href="${esc(payload.data.historyUrl)}" style="color: #2563eb;">See all your requests and their status</a>
          </p>` : ''}

          ${link ? `<p style="margin: 24px 0;">
            <a href="${esc(link)}" style="background-color: #f97316; color: #ffffff; padding: 10px 20px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 14px; display: inline-block;">
              View Ticket in Portal
            </a>
          </p>` : ''}

          <p style="font-size: 13px; color: #64748b; margin-top: 32px; border-top: 1px solid #f1f5f9; padding-top: 16px;">
            ${link ? 'You can also reply directly to this email to add notes or provide updates.' : 'Simply reply to this email to add details or answer our questions. Keep the ticket number in the subject.'}<br/>
            &copy; Kalpak Solutions. All rights reserved.
          </p>
        </div>
      </div>
    `;
  }
}
