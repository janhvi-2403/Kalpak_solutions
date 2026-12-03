import { Injectable, NotFoundException, BadRequestException, Optional } from '@nestjs/common';
import { PrismaService } from '../../core/database/prisma.service';
import { EmailNotificationAdapter } from './adapters/email-notification.adapter';
import { WhatsAppNotificationAdapter } from './adapters/whatsapp-notification.adapter';
import { NotificationType, NotificationDeliveryChannel, Prisma } from '@kalpak/database';
import { NotificationListQueryDto, TestNotificationDispatchDto } from './dto/notification.dto';
import { getConfig } from '@kalpak/config';
import { logger } from '@kalpak/logger';
import { createChatToken, CHAT_LINK_TTL_MS } from '../tickets/ticket-chat-token';
import { EntitlementsService } from '../../core/entitlements/entitlements.service';
import { historyTokenFor } from '../tickets/ticket-history-token';

@Injectable()
export class NotificationsService {
  private readonly config = getConfig();

  public getWebBaseUrl(): string {
    const configured = this.config.WEB_BASE_URL;
    if (process.env.NODE_ENV === 'production' && (!configured || configured.includes('localhost'))) {
      return 'https://kalpak-web-wzow.onrender.com';
    }
    return configured || 'http://localhost:3000';
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailAdapter: EmailNotificationAdapter,
    private readonly whatsappAdapter: WhatsAppNotificationAdapter,
    @Optional() private readonly entitlements?: EntitlementsService,
  ) {}

  /**
   * Which channels to use for a company. WhatsApp only when the plan includes it AND WhatsApp is
   * actually connected; otherwise email is used, so a "WhatsApp only" company never goes silent.
   */
  private async channelsFor(tenantId: string, setting: string | null | undefined): Promise<{ email: boolean; whatsapp: boolean }> {
    const wanted = setting || 'BOTH';
    if (wanted === 'NONE') return { email: false, whatsapp: false }; // in-app (bell) only
    const wantsWhatsapp = wanted === 'WHATSAPP' || wanted === 'BOTH';
    const whatsapp =
      wantsWhatsapp &&
      (await this.whatsappAdapter.isConfigured(tenantId)) &&
      (this.entitlements ? await this.entitlements.has(tenantId, 'whatsappNotifications') : true);
    const email = wanted === 'EMAIL' || wanted === 'BOTH' || !whatsapp;
    return { email, whatsapp };
  }

  /**
   * Sends a customer update on WhatsApp first (when the company uses it, or the customer is
   * chatting with us on WhatsApp right now), then decides about email:
   * - email when the company sends email, unless the customer is active on WhatsApp and got it there
   * - email as a fallback whenever WhatsApp was wanted but failed (no customer goes silent)
   */
  private async sendCustomerUpdate(
    tenantId: string,
    ch: { email: boolean; whatsapp: boolean },
    customerPhone: string | null | undefined,
    whatsapp: { ticketId: string; bodyText: string; reference: string; update: string; extra?: string | null },
    sendEmail: () => Promise<unknown>,
  ) {
    const viaWindow =
      !ch.whatsapp &&
      Boolean(customerPhone) &&
      (ch.email || false) &&
      (await this.whatsappAdapter.isConfigured(tenantId)) &&
      (await this.whatsappAdapter.windowOpen(tenantId, customerPhone));
    const wantWhatsapp = Boolean(customerPhone) && (ch.whatsapp || viaWindow);
    let waOk = false;
    if (wantWhatsapp) {
      const result = await this.whatsappAdapter.send({ tenantId, toPhone: customerPhone!, ...whatsapp }).catch((err) => ({ ok: false, error: String(err) }));
      waOk = result.ok;
      if (!waOk) logger.warn({ tenantId, ticketId: whatsapp.ticketId, error: (result as any).error }, '[Notifications] WhatsApp failed, using email');
    }
    const emailNeeded = (ch.email && !(viaWindow && waOk)) || (ch.whatsapp && !waOk);
    if (emailNeeded) await sendEmail();
    return { whatsapp: waOk, email: emailNeeded };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Query User Notifications (Paginated)
  // ─────────────────────────────────────────────────────────────────────────
  async getUserNotifications(tenantId: string, userId: string, query: NotificationListQueryDto) {
    const page = Math.max(1, Number(query.page) || 1);
    const pageSize = Math.min(100, Math.max(1, Number(query.pageSize) || 20));
    const skip = (page - 1) * pageSize;

    const where: Prisma.NotificationWhereInput = {
      tenantId,
      userId,
      ...(query.unreadOnly ? { isRead: false } : {}),
    };

    const [data, total, unreadCount] = await Promise.all([
      this.prisma.notification.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        skip,
        take: pageSize,
      }),
      this.prisma.notification.count({ where }),
      this.prisma.notification.count({
        where: { tenantId, userId, isRead: false },
      }),
    ]);

    const totalPages = Math.ceil(total / pageSize) || 1;

    return {
      data,
      total,
      page,
      pageSize,
      totalPages,
      unreadCount,
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Get Unread Count for Header Badge
  // ─────────────────────────────────────────────────────────────────────────
  async getUnreadCount(tenantId: string, userId: string) {
    if (!tenantId || !userId) {
      return { unreadCount: 0 };
    }
    const unreadCount = await this.prisma.notification.count({
      where: {
        tenantId,
        userId,
        isRead: false,
      },
    });
    return { unreadCount };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Mark Single Notification as Read
  // ─────────────────────────────────────────────────────────────────────────
  async markAsRead(tenantId: string, userId: string, notificationId: string) {
    const existing = await this.prisma.notification.findFirst({
      where: { id: notificationId, tenantId, userId },
    });

    if (!existing) {
      throw new NotFoundException('Notification not found');
    }

    if (existing.isRead) {
      return existing;
    }

    return this.prisma.notification.update({
      where: { id: notificationId },
      data: {
        isRead: true,
        readAt: new Date(),
      },
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Mark All Notifications as Read
  // ─────────────────────────────────────────────────────────────────────────
  async markAllAsRead(tenantId: string, userId: string) {
    const result = await this.prisma.notification.updateMany({
      where: {
        tenantId,
        userId,
        isRead: false,
      },
      data: {
        isRead: true,
        readAt: new Date(),
      },
    });

    return { updatedCount: result.count };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Internal In-App Notification Recorder
  // ─────────────────────────────────────────────────────────────────────────
  async createNotification(params: {
    tenantId: string;
    userId: string;
    type: NotificationType;
    channel?: NotificationDeliveryChannel;
    title: string;
    message: string;
    link?: string;
    metadata?: Record<string, any>;
  }) {
    try {
      return await this.prisma.notification.create({
        data: {
          tenantId: params.tenantId,
          userId: params.userId,
          type: params.type,
          channel: params.channel ?? NotificationDeliveryChannel.IN_APP,
          title: params.title,
          message: params.message,
          link: params.link,
          metadata: params.metadata ?? {},
        },
      });
    } catch (err) {
      logger.error({ err, params }, '[NotificationsService] Failed to create notification record');
      return null;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Event Dispatcher: Ticket Created
  // ─────────────────────────────────────────────────────────────────────────
  async dispatchTicketCreated(params: {
    tenantId: string;
    ticket: {
      id: string;
      ticketNumber: string;
      title: string;
      priority: string;
      raisedForCustomer?: { id: string; companyName: string } | null;
    };
    actorUserId?: string | null;
    customerEmail?: string | null;
    customerPhone?: string | null;
  }) {
    const { tenantId, ticket, actorUserId, customerEmail, customerPhone } = params;
    const inAppTicketLink = `/dashboard/tickets/${ticket.id}`;
    const externalTicketLink = await this.getCustomerTicketLink(tenantId, ticket.id);

    // 1. In-App Notification to ticket creator (if registered user)
    if (actorUserId) {
      await this.createNotification({
        tenantId,
        userId: actorUserId,
        type: NotificationType.TICKET_CREATED,
        channel: NotificationDeliveryChannel.IN_APP,
        title: `Ticket Created: ${ticket.ticketNumber}`,
        message: `Your ticket "${ticket.title}" (${ticket.priority} priority) has been successfully logged.`,
        link: inAppTicketLink,
        metadata: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, priority: ticket.priority },
      });
    }

    // 2. Tenant Policy check for outbound channels
    const policy = await this.prisma.tenantPolicy.findUnique({ where: { tenantId } });
    const ch = await this.channelsFor(tenantId, policy?.notificationChannels);

    // 3. Customer: WhatsApp and/or email
    const createdLinks = await this.getCustomerLinks(tenantId, ticket.id);
    await this.sendCustomerUpdate(
      tenantId,
      ch,
      customerPhone,
      {
        ticketId: ticket.id,
        reference: ticket.ticketNumber,
        update: `we have received your request "${ticket.title}" and our team will look into it`,
        extra: createdLinks.chatUrl ? `Track or chat: ${createdLinks.chatUrl}` : externalTicketLink ? `Details: ${externalTicketLink}` : null,
        bodyText: `Thank you! We registered your request ${ticket.ticketNumber}: "${ticket.title}". Our team will get back to you here.${
          createdLinks.chatUrl ? `\n\nTrack it: ${createdLinks.chatUrl}` : ''
        }`,
      },
      async () => {
        if (!customerEmail) return;
        await this.emailAdapter.send({
          tenantId,
          ticketId: ticket.id,
          to: customerEmail,
          subject: `[${ticket.ticketNumber}] Service Request Acknowledged: ${ticket.title}`,
          template: 'TICKET_CREATED',
          data: {
            ticketNumber: ticket.ticketNumber,
            title: ticket.title,
            priority: ticket.priority,
            customerName: ticket.raisedForCustomer?.companyName || 'Valued Customer',
            link: externalTicketLink,
            ...createdLinks,
          },
        });
      },
    );
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Event Dispatcher: Ticket Assigned
  // ─────────────────────────────────────────────────────────────────────────
  async dispatchTicketAssigned(params: {
    tenantId: string;
    ticket: {
      id: string;
      ticketNumber: string;
      title: string;
      priority: string;
      customerAsset?: { serialNumber: string; product: { name: string; modelNumber: string } } | null;
      raisedForCustomer?: { companyName: string } | null;
    };
    technician: {
      id: string;
      fullName: string;
      email: string;
      phone?: string | null;
    };
    assignedByUserId?: string;
  }) {
    const { tenantId, ticket, technician } = params;
    const inAppTicketLink = `/dashboard/tickets/${ticket.id}`;
    const externalTicketLink = `${this.getWebBaseUrl()}/dashboard/tickets/${ticket.id}`;

    // 1. In-App Notification to Technician
    await this.createNotification({
      tenantId,
      userId: technician.id,
      type: NotificationType.TICKET_ASSIGNED,
      channel: NotificationDeliveryChannel.IN_APP,
      title: `Assigned: ${ticket.ticketNumber}`,
      message: `You have been assigned to "${ticket.title}" (${ticket.priority} priority).`,
      link: inAppTicketLink,
      metadata: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, priority: ticket.priority },
    });

    // 2. Tenant Policy check
    const policy = await this.prisma.tenantPolicy.findUnique({ where: { tenantId } });
    const ch = await this.channelsFor(tenantId, policy?.notificationChannels);

    // 3. Outbound Email to Technician
    if (technician.email && ch.email) {
      await this.emailAdapter.send({
        tenantId,
        ticketId: ticket.id,
        to: technician.email,
        recipientName: technician.fullName,
        subject: `Assignment: [${ticket.ticketNumber}] ${ticket.title}`,
        template: 'TICKET_ASSIGNED',
        data: {
          ticketNumber: ticket.ticketNumber,
          title: ticket.title,
          priority: ticket.priority,
          customer: ticket.raisedForCustomer?.companyName || 'N/A',
          asset: ticket.customerAsset?.product?.name || 'N/A',
          link: externalTicketLink,
        },
      });
    }

    // 4. Outbound WhatsApp to Technician
    if (technician.phone && ch.whatsapp) {
      await this.whatsappAdapter
        .send({
          tenantId,
          toPhone: technician.phone,
          ticketId: ticket.id,
          reference: ticket.ticketNumber,
          update: `assigned to you (${ticket.priority} priority) for ${ticket.raisedForCustomer?.companyName || 'a customer'}`,
          extra: `Open: ${externalTicketLink}`,
          bodyText: `New assignment: ${ticket.ticketNumber} (${ticket.priority}) for ${ticket.raisedForCustomer?.companyName || 'a customer'}: "${ticket.title}". Open: ${externalTicketLink}`,
        })
        .catch(() => undefined);
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Event Dispatcher: Status Changed
  // ─────────────────────────────────────────────────────────────────────────
  async dispatchStatusChanged(params: {
    tenantId: string;
    ticket: {
      id: string;
      ticketNumber: string;
      title: string;
      status: string;
      raisedForCustomer?: { companyName: string } | null;
      assignedTo?: { id: string; fullName: string; email: string; phone?: string | null } | null;
    };
    oldStatus: string;
    newStatus: string;
    notifyUserIds: string[];
    customerEmail?: string | null;
    customerPhone?: string | null;
    note?: string;
    /** One-click "Is your issue fixed?" links for the RESOLVED email */
    feedbackLinks?: { yes: string; no: string };
    /** "How did we do?" links (scores 1..5) for the CLOSED email */
    ratingLinks?: string[];
  }) {
    const { tenantId, ticket, oldStatus, newStatus, notifyUserIds, customerEmail, customerPhone, note, feedbackLinks, ratingLinks } = params;
    const inAppTicketLink = `/dashboard/tickets/${ticket.id}`;
    const externalTicketLink = await this.getCustomerTicketLink(tenantId, ticket.id);

    const isResolved = newStatus === 'RESOLVED';
    const isClosed = newStatus === 'CLOSED';
    const notifType = isResolved
      ? NotificationType.TICKET_RESOLVED
      : isClosed
      ? NotificationType.TICKET_CLOSED
      : NotificationType.STATUS_CHANGED;

    // 1. In-App Notifications for all designated users
    const uniqueUserIds = [...new Set(notifyUserIds.filter(Boolean))];
    await Promise.all(
      uniqueUserIds.map((userId) =>
        this.createNotification({
          tenantId,
          userId,
          type: notifType,
          channel: NotificationDeliveryChannel.IN_APP,
          title: `Status: ${ticket.ticketNumber} -> ${newStatus}`,
          message: `Ticket "${ticket.title}" changed from ${oldStatus} to ${newStatus}.${note ? ` Note: ${note}` : ''}`,
          link: inAppTicketLink,
          metadata: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, oldStatus, newStatus },
        }),
      ),
    );

    // 2. Policy check
    const policy = await this.prisma.tenantPolicy.findUnique({ where: { tenantId } });
    const ch = await this.channelsFor(tenantId, policy?.notificationChannels);

    // 3. Customer: WhatsApp and/or email (links to the customer portal, not the staff dashboard)
    if (!customerEmail && !customerPhone) return;
    const customerSubject: Record<string, string> = {
      AWAITING_CUSTOMER: `[${ticket.ticketNumber}] We need some information from you`,
      RESOLVED: `[${ticket.ticketNumber}] Your issue has been resolved. Reply if it is not fixed`,
      CLOSED: `[${ticket.ticketNumber}] Your ticket is closed`,
      CANCELLED: `[${ticket.ticketNumber}] Your ticket was cancelled`,
      IN_PROGRESS: `[${ticket.ticketNumber}] We are working on your ticket again`,
    };
    const statusUpdate: Record<string, string> = {
      ASSIGNED: 'an engineer has been assigned',
      IN_PROGRESS: 'our team is working on it',
      AWAITING_CUSTOMER: `we need some information from you${note ? `: ${note}` : ''}`,
      RESOLVED: `it has been resolved${note ? `: ${note}` : ''}. Reply if it is not fixed`,
      CLOSED: 'it is now closed',
      CANCELLED: 'it was cancelled',
    };
    const links = await this.getCustomerLinks(tenantId, ticket.id);
    const update = statusUpdate[newStatus] || `the status is now ${newStatus}`;
    await this.sendCustomerUpdate(
      tenantId,
      ch,
      customerPhone,
      {
        ticketId: ticket.id,
        reference: ticket.ticketNumber,
        update,
        extra: links.chatUrl ? `Details: ${links.chatUrl}` : externalTicketLink ? `Details: ${externalTicketLink}` : null,
        bodyText: `Update on ${ticket.ticketNumber} ("${ticket.title}"): ${update}.${links.chatUrl ? `\n\nDetails: ${links.chatUrl}` : ''}`,
      },
      async () => {
        if (!customerEmail) return;
        await this.emailAdapter.send({
          tenantId,
          ticketId: ticket.id,
          to: customerEmail,
          subject: customerSubject[newStatus] || `Update on [${ticket.ticketNumber}]: Status is now ${newStatus}`,
          template: 'STATUS_CHANGED',
          data: {
            ticketNumber: ticket.ticketNumber,
            title: ticket.title,
            oldStatus,
            newStatus,
            note: note || '',
            link: externalTicketLink,
            ...links,
            ...(feedbackLinks && { feedbackYesUrl: feedbackLinks.yes, feedbackNoUrl: feedbackLinks.no }),
            ...(ratingLinks && ratingLinks.length === 5 && { ratingUrls: ratingLinks }),
          },
        });
      },
    );
  }

  /**
   * Portal link for customers who have a portal login; null for email-only customers (most
   * customers who just email support), whose emails tell them to reply instead.
   */
  async getCustomerTicketLink(tenantId: string, ticketId: string): Promise<string | null> {
    const [tenant, ticket] = await Promise.all([
      this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { slug: true } }),
      this.prisma.serviceTicket.findFirst({
        where: { id: ticketId, tenantId },
        select: { raisedForCustomer: { select: { portalAccessEnabled: true, userId: true } } },
      }),
    ]);
    const customer = ticket?.raisedForCustomer;
    const hasPortal = Boolean(customer?.portalAccessEnabled && customer.userId);
    if (!hasPortal || !tenant?.slug) return null;
    return `${this.getWebBaseUrl()}/portal/${tenant.slug}/tickets/${ticketId}`;
  }

  /**
   * "Chat with us" link for the customer behind this ticket. Works without logging in (signed
   * link for this ticket and customer only). Null when the ticket has no customer.
   */
  /** Chat link for this ticket plus the customer's "My requests" link (both work without login). */
  async getCustomerLinks(tenantId: string, ticketId: string): Promise<{ chatUrl: string | null; historyUrl: string | null }> {
    const chatUrl = await this.getCustomerChatLink(tenantId, ticketId);
    if (!chatUrl) return { chatUrl: null, historyUrl: null };
    const ticket = await this.prisma.serviceTicket.findFirst({
      where: { id: ticketId, tenantId },
      select: { raisedForCustomerId: true },
    });
    try {
      const token = historyTokenFor(tenantId, ticket!.raisedForCustomerId!);
      return { chatUrl, historyUrl: `${this.getWebBaseUrl()}/my-requests?token=${encodeURIComponent(token)}` };
    } catch {
      return { chatUrl, historyUrl: null };
    }
  }

  async getCustomerChatLink(tenantId: string, ticketId: string): Promise<string | null> {
    const ticket = await this.prisma.serviceTicket.findFirst({
      where: { id: ticketId, tenantId },
      select: { raisedForCustomerId: true },
    });
    if (!ticket?.raisedForCustomerId) return null;
    try {
      const token = createChatToken({
        tn: tenantId,
        t: ticketId,
        c: ticket.raisedForCustomerId,
        exp: Date.now() + CHAT_LINK_TTL_MS,
      });
      return `${this.getWebBaseUrl()}/ticket-chat?token=${encodeURIComponent(token)}`;
    } catch (err) {
      logger.warn({ err, ticketId }, '[NotificationsService] Could not create chat link');
      return null;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Staff alert by email (queue waiting, unrouted ticket, ticket returned to queue)
  // ─────────────────────────────────────────────────────────────────────────
  async emailStaff(params: { tenantId: string; userId: string; subject: string; message: string; ticketId?: string }) {
    const policy = await this.prisma.tenantPolicy.findUnique({ where: { tenantId: params.tenantId } });
    if (!(await this.channelsFor(params.tenantId, policy?.notificationChannels)).email) return;
    const user = await this.prisma.user.findUnique({
      where: { id: params.userId },
      select: { email: true, fullName: true },
    });
    if (!user?.email) return;
    await this.emailAdapter.send({
      tenantId: params.tenantId,
      to: user.email,
      recipientName: user.fullName,
      subject: params.subject,
      template: 'GENERIC',
      data: {
        message: params.message,
        link: params.ticketId
          ? `${this.getWebBaseUrl()}/dashboard/tickets/${params.ticketId}`
          : `${this.getWebBaseUrl()}/dashboard`,
      },
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Event Dispatcher: tell the customer who is handling their ticket
  // ─────────────────────────────────────────────────────────────────────────
  async dispatchCustomerAssigned(params: {
    tenantId: string;
    ticket: { id: string; ticketNumber: string; title: string };
    engineerName: string;
    customerEmail: string;
  }) {
    const policy = await this.prisma.tenantPolicy.findUnique({ where: { tenantId: params.tenantId } });
    if (!(await this.channelsFor(params.tenantId, policy?.notificationChannels)).email) return;
    await this.emailAdapter.send({
      tenantId: params.tenantId,
      ticketId: params.ticket.id,
      to: params.customerEmail,
      subject: `[${params.ticket.ticketNumber}] ${params.engineerName} is handling your request`,
      template: 'GENERIC',
      data: {
        ticketNumber: params.ticket.ticketNumber,
        title: params.ticket.title,
        message: `${params.engineerName} from our support team has been assigned to your ticket and will contact you shortly. You can reply to this email to add details.`,
        link: await this.getCustomerTicketLink(params.tenantId, params.ticket.id),
        ...(await this.getCustomerLinks(params.tenantId, params.ticket.id)),
      },
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Event Dispatcher: Public reply from staff to the customer
  // ─────────────────────────────────────────────────────────────────────────
  async dispatchPublicReply(params: {
    tenantId: string;
    ticket: { id: string; ticketNumber: string; title: string };
    message: string;
    authorName?: string | null;
    customerEmail?: string | null;
    customerPhone?: string | null;
  }) {
    const policy = await this.prisma.tenantPolicy.findUnique({ where: { tenantId: params.tenantId } });
    const ch = await this.channelsFor(params.tenantId, policy?.notificationChannels);
    const links = await this.getCustomerLinks(params.tenantId, params.ticket.id);
    const who = params.authorName ? `${params.authorName}: ` : '';
    await this.sendCustomerUpdate(
      params.tenantId,
      ch,
      params.customerPhone,
      {
        ticketId: params.ticket.id,
        reference: params.ticket.ticketNumber,
        update: `new reply from our team: ${who}${params.message}`,
        extra: links.chatUrl ? `Reply here or open: ${links.chatUrl}` : null,
        bodyText: `${params.ticket.ticketNumber} · ${who}${params.message}`,
      },
      async () => {
        if (!params.customerEmail) return;
        await this.emailAdapter.send({
          tenantId: params.tenantId,
          ticketId: params.ticket.id,
          to: params.customerEmail,
          subject: `Re: [${params.ticket.ticketNumber}] ${params.ticket.title}`,
          template: 'GENERIC',
          data: {
            ticketNumber: params.ticket.ticketNumber,
            title: params.ticket.title,
            message: params.message,
            authorName: params.authorName || undefined,
            link: await this.getCustomerTicketLink(params.tenantId, params.ticket.id),
            ...links,
          },
        });
      },
    );
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Event Dispatcher: SLA Breach Overdue
  // ─────────────────────────────────────────────────────────────────────────
  async dispatchSlaBreach(params: {
    tenantId: string;
    ticket: {
      id: string;
      ticketNumber: string;
      title: string;
      priority: string;
      dueAt?: Date | null;
      raisedForCustomer?: { companyName: string } | null;
      assignedTo?: { id: string; fullName: string; email: string; phone?: string | null } | null;
    };
    adminUserIds: string[];
  }) {
    const { tenantId, ticket, adminUserIds } = params;
    const inAppTicketLink = `/dashboard/tickets/${ticket.id}`;
    const externalTicketLink = `${this.getWebBaseUrl()}/dashboard/tickets/${ticket.id}`;

    // In-app notifications to admins and assigned technician
    const recipientUserIds = [...new Set([...adminUserIds, ticket.assignedTo?.id].filter(Boolean) as string[])];

    await Promise.all(
      recipientUserIds.map((userId) =>
        this.createNotification({
          tenantId,
          userId,
          type: NotificationType.SLA_BREACH,
          channel: NotificationDeliveryChannel.IN_APP,
          title: `⚠️ SLA OVERDUE: ${ticket.ticketNumber}`,
          message: `Ticket "${ticket.title}" (${ticket.priority}) has breached its SLA response/resolution deadline!`,
          link: inAppTicketLink,
          metadata: { ticketId: ticket.id, ticketNumber: ticket.ticketNumber, priority: ticket.priority, dueAt: ticket.dueAt },
        }),
      ),
    );

    // Email dispatch to admins / technician
    const policy = await this.prisma.tenantPolicy.findUnique({ where: { tenantId } });
    const ch = await this.channelsFor(tenantId, policy?.notificationChannels);

    if (ticket.assignedTo?.email && ch.email) {
      await this.emailAdapter.send({
        tenantId,
        ticketId: ticket.id,
        to: ticket.assignedTo.email,
        recipientName: ticket.assignedTo.fullName,
        subject: `URGENT: SLA Overdue Breach on [${ticket.ticketNumber}]`,
        template: 'SLA_BREACH',
        data: {
          ticketNumber: ticket.ticketNumber,
          title: ticket.title,
          priority: ticket.priority,
          customer: ticket.raisedForCustomer?.companyName || 'N/A',
          dueAt: ticket.dueAt?.toISOString() || 'Past due',
          link: externalTicketLink,
        },
      });
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Test Dispatch Endpoint
  // ─────────────────────────────────────────────────────────────────────────
  async testDispatch(tenantId: string, userId: string, dto: TestNotificationDispatchDto) {
    if (dto.channel === NotificationDeliveryChannel.IN_APP) {
      const record = await this.createNotification({
        tenantId,
        userId,
        type: NotificationType.TICKET_CREATED,
        channel: NotificationDeliveryChannel.IN_APP,
        title: dto.title,
        message: dto.message,
        link: dto.link,
      });
      return { success: true, channel: 'IN_APP', notification: record };
    }

    if (dto.channel === NotificationDeliveryChannel.EMAIL) {
      const result = await this.emailAdapter.send({
        to: dto.recipient,
        subject: dto.title,
        template: 'GENERIC',
        data: { message: dto.message, link: dto.link },
      });
      return { channel: 'EMAIL', ...result };
    }

    if (dto.channel === NotificationDeliveryChannel.WHATSAPP) {
      const result = await this.whatsappAdapter.send({
        tenantId,
        toPhone: dto.recipient,
        reference: 'TEST',
        update: `${dto.title}: ${dto.message}`,
        extra: dto.link || null,
        bodyText: `${dto.title}: ${dto.message} ${dto.link ? `(${dto.link})` : ''}`,
      });
      return { channel: 'WHATSAPP', ...result };
    }

    throw new BadRequestException(`Unsupported notification channel: ${dto.channel}`);
  }
}
