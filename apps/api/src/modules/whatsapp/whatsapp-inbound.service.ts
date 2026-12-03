import { Injectable, Logger } from '@nestjs/common';
import { PrismaService } from '../../core/database/prisma.service';
import { normalizePhone, WhatsAppService } from '../../core/whatsapp/whatsapp.service';
import { TicketsService } from '../tickets/tickets.service';

const ACTIVE_STATUSES = ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'AWAITING_CUSTOMER'];
/** A resolved ticket still "owns" the conversation for this long (customer may say "not fixed") */
const RESOLVED_GRACE_MS = 3 * 24 * 60 * 60 * 1000;

/**
 * Customer WhatsApp messages → tickets.
 * - Message from a customer with an open (or just-resolved) ticket → goes into that ticket's chat.
 * - Otherwise → a new ticket (sorted by the automatic ticket flow), customer created if unknown.
 * Staff replies go back on WhatsApp for free while the customer's 24 h window is open.
 */
@Injectable()
export class WhatsAppInboundService {
  private readonly logger = new Logger(WhatsAppInboundService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly whatsapp: WhatsAppService,
    private readonly tickets: TicketsService,
  ) {}

  /** Handles one webhook body from Meta for one company. Never throws (Meta retries on errors). */
  async handleWebhook(tenantId: string, payload: any) {
    if (!(await this.whatsapp.planAllows(tenantId))) return;
    for (const entry of payload?.entry ?? []) {
      for (const change of entry?.changes ?? []) {
        const value = change?.value ?? {};
        if (Array.isArray(value.statuses)) {
          await this.whatsapp.applyStatuses(tenantId, value.statuses).catch((err) => this.logger.warn(`status update failed: ${err}`));
        }
        const names = new Map<string, string>();
        for (const c of value.contacts ?? []) if (c?.wa_id) names.set(String(c.wa_id), String(c?.profile?.name ?? '').slice(0, 90));
        for (const m of value.messages ?? []) {
          await this.handleMessage(tenantId, m, names.get(String(m?.from)) || null).catch((err) =>
            this.logger.error(`WhatsApp message ${m?.id} for tenant ${tenantId} failed: ${err?.stack ?? err}`),
          );
        }
      }
    }
  }

  private messageText(m: any): string {
    switch (m?.type) {
      case 'text':
        return String(m.text?.body ?? '');
      case 'button':
        return String(m.button?.text ?? '');
      case 'interactive':
        return String(m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? '');
      case 'image':
      case 'video':
      case 'document':
      case 'audio':
      case 'sticker': {
        const caption = m[m.type]?.caption ? `: ${m[m.type].caption}` : '';
        const what = m.type === 'document' ? `a document${m.document?.filename ? ` (${m.document.filename})` : ''}` : `a ${m.type}`;
        return `[Sent ${what} on WhatsApp${caption}. Open WhatsApp on the company phone to see it, or ask the customer to upload it with the chat link.]`;
      }
      case 'location':
        return `[Shared a location: https://maps.google.com/?q=${m.location?.latitude},${m.location?.longitude}]`;
      default:
        return `[Sent a ${m?.type ?? 'message'} on WhatsApp]`;
    }
  }

  private async handleMessage(tenantId: string, m: any, profileName: string | null) {
    const phone = normalizePhone(m?.from);
    const waMessageId = m?.id ? String(m.id) : null;
    if (!phone || !waMessageId) return;

    // Meta may deliver the same message twice: handle it once
    const seen = await this.prisma.whatsAppMessage.findUnique({ where: { waMessageId }, select: { id: true } });
    if (seen) return;

    const text = this.messageText(m).trim().slice(0, 5000) || '(empty message)';
    const log = await this.prisma.whatsAppMessage.create({
      data: { tenantId, direction: 'IN', phone, waMessageId, kind: m?.type === 'text' ? 'TEXT' : 'MEDIA', body: text, status: 'RECEIVED' },
    });
    await this.whatsapp.markInbound(tenantId);

    const customer = await this.findOrCreateCustomer(tenantId, phone, profileName);
    const ticket = await this.prisma.serviceTicket.findFirst({
      where: {
        tenantId,
        raisedForCustomerId: customer.id,
        deletedAt: null,
        OR: [{ status: { in: ACTIVE_STATUSES as any } }, { status: 'RESOLVED', updatedAt: { gte: new Date(Date.now() - RESOLVED_GRACE_MS) } }],
      },
      orderBy: { updatedAt: 'desc' },
      select: { id: true },
    });

    let ticketId: string;
    if (ticket) {
      const outcome = await this.tickets.handleCustomerReply(tenantId, ticket.id, {
        fromEmail: `WhatsApp +${phone}`,
        body: text,
        source: 'WHATSAPP',
      });
      ticketId = outcome.ticketId;
    } else {
      const firstLine = text.split('\n').find((l) => l.trim())?.trim() ?? 'WhatsApp request';
      const created = await this.tickets.createTicket(tenantId, null, {
        title: (firstLine.length > 5 ? firstLine : `WhatsApp: ${firstLine}`).slice(0, 120),
        description: text,
        raisedBy: 'CUSTOMER',
        raisedForCustomerId: customer.id,
        source: 'WHATSAPP',
      } as any);
      ticketId = created.id;
    }
    await this.prisma.whatsAppMessage.update({ where: { id: log.id }, data: { ticketId } }).catch(() => undefined);
  }

  /** Same customer when the last 10 digits of their phone match; otherwise a new one. */
  private async findOrCreateCustomer(tenantId: string, phone: string, profileName: string | null) {
    const last10 = phone.slice(-10);
    const candidates = await this.prisma.customer.findMany({
      where: { tenantId, deletedAt: null, OR: [{ phone: { contains: last10.slice(-4) } }, { alternatePhone: { contains: last10.slice(-4) } }] },
      select: { id: true, phone: true, alternatePhone: true },
      orderBy: { createdAt: 'asc' },
      take: 200,
    });
    const match = candidates.find((c) => [c.phone, c.alternatePhone].some((p) => normalizePhone(p)?.slice(-10) === last10));
    if (match) return match;

    const name = profileName?.trim() || `+${phone}`;
    return this.prisma.customer.create({
      data: {
        tenantId,
        companyName: `${name} (WhatsApp)`.slice(0, 150),
        contactPerson: name.slice(0, 100),
        email: '',
        phone: `+${phone}`,
        status: 'ACTIVE',
        notes: 'Created automatically from a WhatsApp message',
      },
      select: { id: true, phone: true, alternatePhone: true },
    });
  }
}
