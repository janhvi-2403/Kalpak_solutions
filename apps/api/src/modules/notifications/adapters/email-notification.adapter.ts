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
    const link = payload.data.link || `${this.getWebBaseUrl()}/dashboard/tickets`;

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
      text: `${payload.subject}\n\nView details: ${link}`,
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

  private generateHtml(payload: EmailDispatchPayload, link: string): string {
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
          <p style="font-size: 16px; margin-top: 0;">Hello ${payload.recipientName || 'Valued Customer'},</p>
          <p style="font-size: 15px; color: #334155;">${esc(payload.subject)}</p>
          ${message ? `<div style="margin: 16px 0; padding: 14px 16px; border: 1px solid #e2e8f0; border-radius: 6px;">${fromLine}<div style="font-size: 14px; color: #0f172a; white-space: pre-wrap;">${esc(message)}</div></div>` : ''}
          
          <div style="background-color: #f8fafc; border-left: 4px solid #f97316; padding: 14px 16px; margin: 20px 0; border-radius: 4px;">
            <p style="margin: 0; font-size: 14px;"><strong>Ticket:</strong> ${esc(payload.data.ticketNumber || 'N/A')}</p>
            ${payload.data.title ? `<p style="margin: 4px 0 0; font-size: 14px;"><strong>Subject:</strong> ${esc(payload.data.title)}</p>` : ''}
            ${payload.data.priority ? `<p style="margin: 4px 0 0; font-size: 14px;"><strong>Priority:</strong> ${esc(payload.data.priority)}</p>` : ''}
            ${payload.data.newStatus ? `<p style="margin: 4px 0 0; font-size: 14px;"><strong>New Status:</strong> ${esc(payload.data.newStatus)}</p>` : ''}
          </div>

          <p style="margin: 24px 0;">
            <a href="${esc(link)}" style="background-color: #f97316; color: #ffffff; padding: 10px 20px; text-decoration: none; border-radius: 6px; font-weight: bold; font-size: 14px; display: inline-block;">
              View Ticket in Portal
            </a>
          </p>

          <p style="font-size: 13px; color: #64748b; margin-top: 32px; border-top: 1px solid #f1f5f9; padding-top: 16px;">
            You can also reply directly to this email to add notes or provide updates.<br/>
            &copy; Kalpak Solutions. All rights reserved.
          </p>
        </div>
      </div>
    `;
  }
}
