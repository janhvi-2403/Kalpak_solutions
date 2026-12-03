import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { TicketEventType } from '@kalpak/database';
import { PrismaService } from '../../core/database/prisma.service';
import { TicketsService } from './tickets.service';
import { historyTokenFor } from './ticket-history-token';
import { isChatOnline, verifyChatToken } from './ticket-chat-token';
import { AttachmentInfo, TicketAttachmentsService, UploadedFileLike } from './ticket-attachments.service';

export type ChatAuthor = 'CUSTOMER' | 'STAFF' | 'SYSTEM';

export interface ChatMessage {
  id: string;
  at: string;
  author: ChatAuthor;
  authorName: string | null;
  body: string;
  /** Where a customer/staff message came from: EMAIL, PORTAL, CHAT, DASHBOARD */
  channel: string | null;
  attachments: AttachmentInfo[];
}

export interface ChatConversation {
  /** Customer view only: token for the "My requests" page */
  historyToken?: string;
  ticket: {
    ticketNumber: string;
    title: string;
    status: string;
    companyName: string;
    engineerName: string | null;
    customerName: string | null;
  };
  messages: ChatMessage[];
  /** The other side of the conversation: is their chat window open right now, and when did they last look */
  counterpart: { online: boolean; lastSeenAt: string | null; typing: boolean };
  canSend: boolean;
  notice: string | null;
  serverTime: string;
}

const MAX_MESSAGE_LENGTH = 4000;
const MAX_HISTORY = 300;
const CUSTOMER_PREFIX = /^\[Customer reply from [^\]]*\]\s*/;

const STATUS_TEXT: Record<string, string> = {
  OPEN: 'Ticket reopened',
  ASSIGNED: 'An engineer was assigned',
  IN_PROGRESS: 'We are working on it',
  AWAITING_CUSTOMER: 'Waiting for your reply',
  RESOLVED: 'Marked as resolved',
  CLOSED: 'Ticket closed',
  CANCELLED: 'Ticket cancelled',
};

/**
 * Live conversation between a customer and the support team about one ticket.
 *
 * There is ONE conversation per ticket: chat messages, email replies and portal replies are
 * all customer-visible (PUBLIC) timeline entries, so either side can switch channel at any time
 * and managers see everything in one place. Internal notes never appear here.
 *
 * Customers reach it through a signed link in their emails (no login); staff through the
 * ticket page. Both sides poll every few seconds, which also records presence ("online") and
 * read receipts ("Seen") via customerLastSeenAt / staffLastSeenAt on the ticket.
 */
/** A typing signal counts for this long (the typing side re-sends every few seconds). */
export const TYPING_WINDOW_MS = 7000;

@Injectable()
export class TicketChatService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly ticketsService: TicketsService,
    private readonly attachments: TicketAttachmentsService,
  ) {}

  /**
   * "Typing..." signals. Short-lived, so kept in memory rather than the database (one API
   * instance on the free plan; with several instances it would simply show less often).
   */
  private readonly typing = new Map<string, { CUSTOMER?: number; STAFF?: number }>();

  private markTyping(ticketId: string, who: 'CUSTOMER' | 'STAFF', typing: boolean) {
    const entry = this.typing.get(ticketId) ?? {};
    if (typing) entry[who] = Date.now();
    else delete entry[who];
    if (entry.CUSTOMER || entry.STAFF) this.typing.set(ticketId, entry);
    else this.typing.delete(ticketId);
    // Drop stale entries so the map never grows without bound
    if (this.typing.size > 5000) {
      const cutoff = Date.now() - TYPING_WINDOW_MS;
      for (const [id, e] of this.typing) {
        if ((e.CUSTOMER ?? 0) < cutoff && (e.STAFF ?? 0) < cutoff) this.typing.delete(id);
      }
    }
  }

  private isTyping(ticketId: string, who: 'CUSTOMER' | 'STAFF'): boolean {
    const at = this.typing.get(ticketId)?.[who];
    return Boolean(at && Date.now() - at < TYPING_WINDOW_MS);
  }

  async customerTyping(token: string) {
    const { ticketId } = await this.authorizeCustomer(token);
    this.markTyping(ticketId, 'CUSTOMER', true);
    return { ok: true };
  }

  async staffTyping(tenantId: string, ticketId: string) {
    const exists = await this.prisma.serviceTicket.count({ where: { id: ticketId, tenantId, deletedAt: null } });
    if (!exists) throw new NotFoundException('Ticket not found');
    this.markTyping(ticketId, 'STAFF', true);
    return { ok: true };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Customer side (signed link)
  // ─────────────────────────────────────────────────────────────────────────
  async customerView(token: string, after?: string): Promise<ChatConversation> {
    const { tenantId, ticketId, customerId } = await this.authorizeCustomer(token);
    await this.prisma.serviceTicket.updateMany({
      where: { id: ticketId, tenantId },
      data: { customerLastSeenAt: new Date() },
    });
    const conversation = await this.buildConversation(tenantId, ticketId, 'CUSTOMER', after);
    // Link to all of this customer's requests (only on the first load, not every poll)
    return after ? conversation : { ...conversation, historyToken: historyTokenFor(tenantId, customerId) };
  }

  async customerSend(token: string, rawBody: string) {
    const { tenantId, ticketId, customerEmail } = await this.authorizeCustomer(token);
    const body = this.cleanBody(rawBody);
    this.markTyping(ticketId, 'CUSTOMER', false);

    const outcome = await this.ticketsService.handleCustomerReply(tenantId, ticketId, {
      fromEmail: customerEmail,
      body,
      source: 'CHAT',
    });
    await this.prisma.serviceTicket.updateMany({
      where: { id: ticketId, tenantId },
      data: { customerLastSeenAt: new Date() },
    });

    if (outcome.action === 'FOLLOW_UP_CREATED') {
      const followUp = await this.prisma.serviceTicket.findFirst({
        where: { id: outcome.ticketId, tenantId },
        select: { ticketNumber: true },
      });
      return {
        action: outcome.action,
        message: `This ticket was closed a while ago, so we opened a new one (${followUp?.ticketNumber ?? 'new ticket'}) with your message. You will get an email with its chat link.`,
      };
    }
    return {
      action: outcome.action,
      message: outcome.action === 'REOPENED' ? 'Your ticket has been reopened and the engineer has been told.' : null,
    };
  }

  /** Customer sends a file (photo of the error, invoice PDF...) with an optional message. */
  async customerSendFile(token: string, file: UploadedFileLike | undefined, rawMessage?: string) {
    const { tenantId, ticketId, customerEmail } = await this.authorizeCustomer(token);
    const info = await this.attachments.precheck(tenantId, ticketId, file);
    const body = withFileLine(rawMessage, info.fileName);

    const outcome = await this.ticketsService.handleCustomerReply(tenantId, ticketId, {
      fromEmail: customerEmail,
      body,
      source: 'CHAT',
    });
    const stored = await this.attachments.store(tenantId, outcome.ticketId, file!, info, {
      timelineId: outcome.messageId ?? null,
      visibility: 'PUBLIC',
      uploadedByUserId: null,
      uploadedByCustomer: true,
    });
    await this.prisma.serviceTicket.updateMany({
      where: { id: ticketId, tenantId },
      data: { customerLastSeenAt: new Date() },
    });
    return {
      action: outcome.action,
      attachment: stored,
      message:
        outcome.action === 'FOLLOW_UP_CREATED'
          ? 'This ticket was closed a while ago, so we opened a new one with your file. You will get an email with its chat link.'
          : outcome.action === 'REOPENED'
            ? 'Your ticket has been reopened and the engineer has been told.'
            : null,
    };
  }

  /** A file from the customer's own ticket conversation (never internal files). */
  async customerFile(token: string, attachmentId: string) {
    const { tenantId, ticketId } = await this.authorizeCustomer(token);
    return this.attachments.getFile(tenantId, ticketId, attachmentId, true);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Staff side (ticket page; access already checked by the controller)
  // ─────────────────────────────────────────────────────────────────────────
  async staffView(tenantId: string, ticketId: string, after?: string): Promise<ChatConversation> {
    await this.prisma.serviceTicket.updateMany({
      where: { id: ticketId, tenantId },
      data: { staffLastSeenAt: new Date() },
    });
    return this.buildConversation(tenantId, ticketId, 'STAFF', after);
  }

  async staffSend(tenantId: string, ticketId: string, userId: string, rawBody: string) {
    const body = this.cleanBody(rawBody);
    this.markTyping(ticketId, 'STAFF', false);
    const ticket = await this.prisma.serviceTicket.findFirst({
      where: { id: ticketId, tenantId, deletedAt: null },
      select: { raisedForCustomerId: true },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    if (!ticket.raisedForCustomerId) {
      throw new BadRequestException('This ticket has no customer to chat with');
    }
    await this.ticketsService.addNote(tenantId, ticketId, userId, { note: body, visibility: 'PUBLIC' }, { channel: 'CHAT' });
    await this.prisma.serviceTicket.updateMany({
      where: { id: ticketId, tenantId },
      data: { staffLastSeenAt: new Date() },
    });
    return { ok: true };
  }

  /**
   * Staff attach a file: PUBLIC goes to the customer (chat + email), INTERNAL stays in the team.
   */
  async staffSendFile(
    tenantId: string,
    ticketId: string,
    userId: string,
    file: UploadedFileLike | undefined,
    rawMessage: string | undefined,
    visibility: 'PUBLIC' | 'INTERNAL',
    channel?: 'CHAT',
  ) {
    const ticket = await this.prisma.serviceTicket.findFirst({
      where: { id: ticketId, tenantId, deletedAt: null },
      select: { raisedForCustomerId: true },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    if (visibility === 'PUBLIC' && !ticket.raisedForCustomerId) {
      throw new BadRequestException('This ticket has no customer to send the file to. Save it as an internal note instead.');
    }
    const info = await this.attachments.precheck(tenantId, ticketId, file);
    const event = await this.ticketsService.addNote(
      tenantId,
      ticketId,
      userId,
      { note: withFileLine(rawMessage, info.fileName), visibility },
      channel ? { channel } : {},
    );
    const stored = await this.attachments.store(tenantId, ticketId, file!, info, {
      timelineId: event.id,
      visibility,
      uploadedByUserId: userId,
      uploadedByCustomer: false,
    });
    if (visibility === 'PUBLIC') {
      await this.prisma.serviceTicket.updateMany({ where: { id: ticketId, tenantId }, data: { staffLastSeenAt: new Date() } });
    }
    return { attachment: stored, messageId: event.id };
  }

  async staffFile(tenantId: string, ticketId: string, attachmentId: string) {
    return this.attachments.getFile(tenantId, ticketId, attachmentId, false);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Internals
  // ─────────────────────────────────────────────────────────────────────────
  private cleanBody(raw: unknown): string {
    const body = typeof raw === 'string' ? raw.replace(/\r\n/g, '\n').trim() : '';
    if (!body) throw new BadRequestException('Message cannot be empty');
    if (body.length > MAX_MESSAGE_LENGTH) {
      throw new BadRequestException(`Message is too long (max ${MAX_MESSAGE_LENGTH} characters)`);
    }
    return body;
  }

  /** Everything comes from the signed token; the ticket must still belong to that customer. */
  private async authorizeCustomer(token: string) {
    const payload = verifyChatToken(token);
    if (!payload) {
      throw new NotFoundException('This chat link is invalid or has expired. Please reply to the email instead.');
    }
    const [ticket, customer] = await Promise.all([
      this.prisma.serviceTicket.findFirst({
        where: { id: payload.t, tenantId: payload.tn, raisedForCustomerId: payload.c, deletedAt: null },
        select: { id: true },
      }),
      this.prisma.customer.findFirst({
        where: { id: payload.c, tenantId: payload.tn, deletedAt: null },
        select: { email: true },
      }),
    ]);
    if (!ticket || !customer) {
      throw new NotFoundException('This chat link is invalid or has expired. Please reply to the email instead.');
    }
    return { tenantId: payload.tn, ticketId: ticket.id, customerId: payload.c, customerEmail: customer.email };
  }

  private async buildConversation(
    tenantId: string,
    ticketId: string,
    viewer: 'CUSTOMER' | 'STAFF',
    after?: string,
  ): Promise<ChatConversation> {
    const afterDate = after ? new Date(after) : null;
    const since = afterDate && !Number.isNaN(afterDate.getTime()) ? afterDate : null;

    const [ticket, company] = await Promise.all([
      this.prisma.serviceTicket.findFirst({
        where: { id: ticketId, tenantId, deletedAt: null },
        select: {
          id: true,
          ticketNumber: true,
          title: true,
          description: true,
          status: true,
          raisedBy: true,
          createdAt: true,
          customerLastSeenAt: true,
          staffLastSeenAt: true,
          raisedForCustomerId: true,
          assignedTo: { select: { fullName: true } },
          raisedForCustomer: { select: { companyName: true, contactPerson: true } },
        },
      }),
      this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { name: true } }),
    ]);
    if (!ticket) throw new NotFoundException('Ticket not found');

    const timeline = await this.prisma.ticketTimeline.findMany({
      where: {
        tenantId,
        ticketId,
        visibility: 'PUBLIC',
        eventType: { in: [TicketEventType.NOTE_ADDED, TicketEventType.STATUS_CHANGED, TicketEventType.RESOLVED, TicketEventType.CLOSED, TicketEventType.REOPENED] },
        ...(since && { createdAt: { gt: since } }),
      },
      orderBy: { createdAt: 'desc' },
      take: MAX_HISTORY,
      select: {
        id: true,
        eventType: true,
        newStatus: true,
        note: true,
        metadata: true,
        createdAt: true,
        actorUserId: true,
        actor: { select: { fullName: true } },
      },
    });

    const messages: ChatMessage[] = [];
    if (!since) {
      messages.push({
        id: `ticket-${ticket.id}`,
        at: ticket.createdAt.toISOString(),
        author: ticket.raisedBy === 'CUSTOMER' ? 'CUSTOMER' : 'SYSTEM',
        authorName: ticket.raisedBy === 'CUSTOMER' ? ticket.raisedForCustomer?.contactPerson ?? null : null,
        body: ticket.raisedBy === 'CUSTOMER' ? ticket.description : `Ticket opened: ${ticket.description}`,
        channel: null,
        attachments: [],
      });
    }

    for (const e of timeline.reverse()) {
      const meta = (e.metadata ?? {}) as Record<string, unknown>;
      const channel = typeof meta.channel === 'string' ? meta.channel : null;
      const note = (e.note ?? '').trim();

      if (e.eventType === TicketEventType.NOTE_ADDED) {
        if (e.actorUserId) {
          messages.push({ id: e.id, at: e.createdAt.toISOString(), author: 'STAFF', authorName: e.actor?.fullName ?? 'Support', body: note, channel, attachments: [] });
        } else if (meta.kind === 'CUSTOMER_MESSAGE' || CUSTOMER_PREFIX.test(note)) {
          messages.push({
            id: e.id,
            at: e.createdAt.toISOString(),
            author: 'CUSTOMER',
            authorName: ticket.raisedForCustomer?.contactPerson ?? null,
            body: note.replace(CUSTOMER_PREFIX, ''),
            channel,
            attachments: [],
          });
        } else if (note) {
          messages.push({ id: e.id, at: e.createdAt.toISOString(), author: 'SYSTEM', authorName: null, body: note, channel: null, attachments: [] });
        }
        continue;
      }

      // Status events: a short system line, plus the customer-facing note (e.g. what was fixed)
      const label = (e.newStatus && STATUS_TEXT[e.newStatus]) || null;
      const body = [label, note].filter(Boolean).join(': ');
      if (body) {
        messages.push({ id: e.id, at: e.createdAt.toISOString(), author: 'SYSTEM', authorName: null, body, channel: null, attachments: [] });
      }
    }

    // Files: attached to their message; files without a message go with the original request
    const byMessage = await this.attachments.listByTimeline(
      tenantId,
      messages.filter((m) => !m.id.startsWith('ticket-')).map((m) => m.id),
      viewer === 'CUSTOMER',
    );
    for (const m of messages) m.attachments = byMessage.get(m.id) ?? [];
    if (!since && messages[0]?.id.startsWith('ticket-')) {
      messages[0].attachments = await this.attachments.listLoose(tenantId, ticketId, viewer === 'CUSTOMER');
    }

    const counterpartSeen = viewer === 'CUSTOMER' ? ticket.staffLastSeenAt : ticket.customerLastSeenAt;
    const closed = ['CLOSED', 'CANCELLED'].includes(ticket.status);

    let canSend: boolean;
    let notice: string | null = null;
    if (viewer === 'CUSTOMER') {
      // Customers may always write: a message on a resolved/closed ticket reopens it (within the
      // reopen window) or starts a follow-up ticket, exactly like replying to the email.
      canSend = true;
      if (ticket.status === 'RESOLVED') notice = 'We marked this as resolved. Write here if the problem is not fixed.';
      else if (closed) notice = 'This ticket is closed. Sending a message will reopen it or start a new ticket.';
    } else {
      canSend = !closed && Boolean(ticket.raisedForCustomerId);
      if (!ticket.raisedForCustomerId) notice = 'This ticket has no customer attached, so there is nobody to chat with.';
      else if (closed) notice = `This ticket is ${ticket.status.toLowerCase()}. Reopen it to message the customer.`;
    }

    return {
      ticket: {
        ticketNumber: ticket.ticketNumber,
        title: ticket.title,
        status: ticket.status,
        companyName: company?.name ?? 'Support',
        engineerName: ticket.assignedTo?.fullName ?? null,
        customerName: ticket.raisedForCustomer?.contactPerson || ticket.raisedForCustomer?.companyName || null,
      },
      messages,
      counterpart: {
        online: isChatOnline(counterpartSeen),
        lastSeenAt: counterpartSeen?.toISOString() ?? null,
        typing: this.isTyping(ticketId, viewer === 'CUSTOMER' ? 'STAFF' : 'CUSTOMER'),
      },
      canSend,
      notice,
      serverTime: new Date().toISOString(),
    };
  }
}

/**
 * Message text that goes with a file. The "📎 name" line keeps emails and the history readable
 * (the email says a file was sent); the chat shows the file itself.
 */
export function withFileLine(rawMessage: string | undefined, fileName: string): string {
  const text = (rawMessage ?? '').replace(/\r\n/g, '\n').trim().slice(0, 3800);
  return text ? `${text}\n\n📎 ${fileName}` : `📎 ${fileName}`;
}
