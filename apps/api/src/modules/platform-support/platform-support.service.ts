import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { logger } from '@kalpak/logger';
import { PrismaService } from '../../core/database/prisma.service';
import { MailService } from '../../core/mail/mail.service';
import { NotificationsService } from '../notifications/notifications.service';

export const SUPPORT_CATEGORIES = [
  'Technical Issue',
  'Configuration',
  'SLA Issue',
  'Integration',
  'Data/Database Issue',
  'Billing/Subscription',
  'Feature Request',
  'Account Access',
  'Other',
] as const;

export const SUPPORT_PRIORITIES = ['P1', 'P2', 'P3', 'P4'] as const;
export type SupportPriority = (typeof SUPPORT_PRIORITIES)[number];

/** OPEN → IN_PROGRESS → WAITING_ON_COMPANY → RESOLVED → CLOSED (a company reply reopens a resolved one) */
export const SUPPORT_STATUSES = ['OPEN', 'IN_PROGRESS', 'WAITING_ON_COMPANY', 'RESOLVED', 'CLOSED'] as const;
export type SupportStatus = (typeof SUPPORT_STATUSES)[number];

/** How soon Kalpak aims to send its first reply (shown to the company). */
export const FIRST_RESPONSE_HOURS: Record<SupportPriority, number> = { P1: 2, P2: 8, P3: 24, P4: 72 };

const STATUS_TEXT: Record<SupportStatus, string> = {
  OPEN: 'Open',
  IN_PROGRESS: 'In progress',
  WAITING_ON_COMPANY: 'Waiting for your reply',
  RESOLVED: 'Resolved',
  CLOSED: 'Closed',
};

const MAX_BODY = 5000;

export interface Viewer {
  userId: string;
  fullName: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/**
 * Company ↔ Kalpak support. Company admins see only their company's requests and never see
 * Kalpak's internal notes; Kalpak super admins see everything.
 */
@Injectable()
export class PlatformSupportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly mail: MailService,
    private readonly notifications: NotificationsService,
  ) {}

  // ─────────────────────────────────────────────────────────────────────────
  // Company side
  // ─────────────────────────────────────────────────────────────────────────
  async companyList(tenantId: string) {
    const rows = await this.prisma.platformSupportRequest.findMany({
      where: { tenantId },
      orderBy: { lastMessageAt: 'desc' },
      take: 200,
      select: this.summarySelect(),
    });
    return rows.map((r) => this.summary(r, 'COMPANY'));
  }

  async companyCreate(
    tenantId: string,
    viewer: Viewer,
    input: { subject: string; category: string; priority?: string; message: string },
  ) {
    const subject = input.subject?.trim();
    const body = this.cleanBody(input.message);
    if (!subject) throw new BadRequestException('Add a short subject');
    const category = (SUPPORT_CATEGORIES as readonly string[]).includes(input.category) ? input.category : 'Other';
    const priority = (SUPPORT_PRIORITIES as readonly string[]).includes(input.priority ?? '') ? input.priority! : 'P3';

    const open = await this.prisma.platformSupportRequest.count({
      where: { tenantId, status: { in: ['OPEN', 'IN_PROGRESS', 'WAITING_ON_COMPANY'] } },
    });
    if (open >= 50) throw new BadRequestException('You have many open requests. Please add to an existing one.');

    const request = await this.prisma.platformSupportRequest.create({
      data: {
        reference: await this.nextReference(),
        tenantId,
        raisedByUserId: viewer.userId,
        subject: subject.slice(0, 200),
        category,
        priority,
        companyLastSeenAt: new Date(),
        messages: { create: { authorType: 'COMPANY', authorUserId: viewer.userId, authorName: viewer.fullName, body } },
      },
      select: { id: true, reference: true, subject: true, priority: true },
    });
    await this.emailKalpak(tenantId, request, viewer.fullName, body, true);
    return this.companyView(tenantId, request.id);
  }

  /**
   * Next reference (KSR-001001, KSR-001002...). Made here rather than as a column default, so the
   * database can also be set up with "prisma db push" (which cannot create sequences).
   */
  private async nextReference(): Promise<string> {
    try {
      await this.prisma.$executeRawUnsafe('CREATE SEQUENCE IF NOT EXISTS platform_support_ref_seq START 1001');
      const rows = await this.prisma.$queryRawUnsafe<Array<{ n: bigint | number }>>("SELECT nextval('platform_support_ref_seq') AS n");
      return `KSR-${String(rows[0]!.n).padStart(6, '0')}`;
    } catch (err) {
      logger.warn({ err: String(err) }, "[PlatformSupport] Reference sequence unavailable, using a time-based one");
      return `KSR-T${Date.now().toString(36).toUpperCase()}`;
    }
  }

  async companyView(tenantId: string, requestId: string, after?: string) {
    const request = await this.findForCompany(tenantId, requestId);
    await this.prisma.platformSupportRequest.update({ where: { id: request.id }, data: { companyLastSeenAt: new Date() } });
    return this.conversation(request.id, 'COMPANY', after);
  }

  async companyReply(tenantId: string, requestId: string, viewer: Viewer, message: string) {
    const request = await this.findForCompany(tenantId, requestId);
    if (request.status === 'CLOSED') {
      throw new BadRequestException('This request is closed. Please raise a new request.');
    }
    const body = this.cleanBody(message);
    const reopen = request.status === 'RESOLVED' || request.status === 'WAITING_ON_COMPANY';
    await this.prisma.$transaction([
      this.prisma.platformSupportMessage.create({
        data: { requestId: request.id, authorType: 'COMPANY', authorUserId: viewer.userId, authorName: viewer.fullName, body },
      }),
      this.prisma.platformSupportRequest.update({
        where: { id: request.id },
        data: {
          lastMessageAt: new Date(),
          lastMessageBy: 'COMPANY',
          companyLastSeenAt: new Date(),
          ...(reopen && { status: request.status === 'RESOLVED' ? 'OPEN' : 'IN_PROGRESS', resolvedAt: null }),
        },
      }),
    ]);
    await this.emailKalpak(tenantId, request, viewer.fullName, body, false);
    return this.conversation(request.id, 'COMPANY');
  }

  /** The company confirms it is sorted (or gives up on it). */
  async companyClose(tenantId: string, requestId: string, viewer: Viewer) {
    const request = await this.findForCompany(tenantId, requestId);
    if (request.status === 'CLOSED') return this.conversation(request.id, 'COMPANY');
    await this.setStatusInternal(request.id, 'CLOSED', `${viewer.fullName} closed the request.`);
    return this.conversation(request.id, 'COMPANY');
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Kalpak (super admin) side
  // ─────────────────────────────────────────────────────────────────────────
  async adminList(query: { status?: string; q?: string }) {
    const q = query.q?.trim();
    const statusFilter =
      query.status === 'ACTIVE'
        ? { in: ['OPEN', 'IN_PROGRESS', 'WAITING_ON_COMPANY'] }
        : (SUPPORT_STATUSES as readonly string[]).includes(query.status ?? '')
          ? query.status
          : undefined;
    const rows = await this.prisma.platformSupportRequest.findMany({
      where: {
        ...(statusFilter && { status: statusFilter as any }),
        ...(q && {
          OR: [
            { reference: { contains: q, mode: 'insensitive' } },
            { subject: { contains: q, mode: 'insensitive' } },
            { tenant: { name: { contains: q, mode: 'insensitive' } } },
          ],
        }),
      },
      // Urgent first, then the ones waiting longest for Kalpak
      orderBy: [{ priority: 'asc' }, { lastMessageAt: 'asc' }],
      take: 300,
      select: { ...this.summarySelect(), tenant: { select: { name: true, slug: true } } },
    });
    const counts = await this.prisma.platformSupportRequest.groupBy({ by: ['status'], _count: { _all: true } });
    return {
      counts: Object.fromEntries(counts.map((c) => [c.status, c._count._all])),
      requests: rows.map((r) => ({ ...this.summary(r, 'KALPAK'), companyName: r.tenant.name, companySlug: r.tenant.slug })),
    };
  }

  async adminView(requestId: string, after?: string) {
    const request = await this.prisma.platformSupportRequest.findUnique({ where: { id: requestId }, select: { id: true } });
    if (!request) throw new NotFoundException('Request not found');
    await this.prisma.platformSupportRequest.update({ where: { id: requestId }, data: { kalpakLastSeenAt: new Date() } });
    return this.conversation(requestId, 'KALPAK', after);
  }

  /**
   * Kalpak replies (or adds an internal note). A reply moves an open request to "in progress"
   * unless a status is given, and tells the person who raised it.
   */
  async adminReply(requestId: string, viewer: Viewer, input: { message: string; internal?: boolean; status?: string }) {
    const request = await this.prisma.platformSupportRequest.findUnique({ where: { id: requestId } });
    if (!request) throw new NotFoundException('Request not found');
    const body = this.cleanBody(input.message);
    const internal = Boolean(input.internal);
    const nextStatus = this.validStatus(input.status) ?? (internal ? undefined : request.status === 'OPEN' ? 'IN_PROGRESS' : undefined);
    const now = new Date();

    await this.prisma.$transaction([
      this.prisma.platformSupportMessage.create({
        data: { requestId, authorType: 'KALPAK', authorUserId: viewer.userId, authorName: viewer.fullName, body, isInternal: internal },
      }),
      this.prisma.platformSupportRequest.update({
        where: { id: requestId },
        data: {
          kalpakLastSeenAt: now,
          ...(!internal && {
            lastMessageAt: now,
            lastMessageBy: 'KALPAK',
            ...(request.firstResponseAt ? {} : { firstResponseAt: now }),
          }),
          ...(request.assignedToUserId ? {} : { assignedToUserId: viewer.userId }),
          ...(nextStatus && this.statusFields(nextStatus, now)),
        },
      }),
    ]);

    if (!internal) await this.tellCompany(request, `Kalpak replied to ${request.reference}`, body, nextStatus);
    return this.conversation(requestId, 'KALPAK');
  }

  async adminSetStatus(requestId: string, viewer: Viewer, status: string) {
    const next = this.validStatus(status);
    if (!next) throw new BadRequestException('Unknown status');
    const request = await this.prisma.platformSupportRequest.findUnique({ where: { id: requestId } });
    if (!request) throw new NotFoundException('Request not found');
    if (request.status === next) return this.conversation(requestId, 'KALPAK');
    await this.setStatusInternal(requestId, next, `${viewer.fullName} (Kalpak) set the status to "${STATUS_TEXT[next]}".`);
    await this.tellCompany(request, `${request.reference} is now "${STATUS_TEXT[next]}"`, null, next);
    return this.conversation(requestId, 'KALPAK');
  }

  assertSuperAdmin(isSuperAdmin: boolean) {
    if (!isSuperAdmin) throw new ForbiddenException('Only Kalpak administrators can do this');
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Helpers
  // ─────────────────────────────────────────────────────────────────────────
  private async findForCompany(tenantId: string, requestId: string) {
    const request = await this.prisma.platformSupportRequest.findFirst({ where: { id: requestId, tenantId } });
    if (!request) throw new NotFoundException('Request not found');
    return request;
  }

  private async conversation(requestId: string, viewer: 'COMPANY' | 'KALPAK', after?: string) {
    const afterDate = after ? new Date(after) : null;
    const [request, messages] = await Promise.all([
      this.prisma.platformSupportRequest.findUnique({
        where: { id: requestId },
        select: { ...this.summarySelect(), tenant: { select: { name: true } } },
      }),
      this.prisma.platformSupportMessage.findMany({
        where: {
          requestId,
          ...(viewer === 'COMPANY' && { isInternal: false }),
          ...(afterDate && !Number.isNaN(afterDate.getTime()) && { createdAt: { gt: afterDate } }),
        },
        orderBy: { createdAt: 'asc' },
        take: 500,
        select: { id: true, authorType: true, authorName: true, body: true, isInternal: true, createdAt: true },
      }),
    ]);
    return {
      request: { ...this.summary(request!, viewer), companyName: request!.tenant.name },
      messages,
      serverTime: new Date().toISOString(),
    };
  }

  private summarySelect() {
    return {
      id: true,
      reference: true,
      subject: true,
      category: true,
      priority: true,
      status: true,
      lastMessageAt: true,
      lastMessageBy: true,
      companyLastSeenAt: true,
      kalpakLastSeenAt: true,
      firstResponseAt: true,
      createdAt: true,
      resolvedAt: true,
      closedAt: true,
    } as const;
  }

  private summary(
    r: {
      id: string;
      reference: string;
      subject: string;
      category: string;
      priority: string;
      status: string;
      lastMessageAt: Date;
      lastMessageBy: string;
      companyLastSeenAt: Date | null;
      kalpakLastSeenAt: Date | null;
      firstResponseAt: Date | null;
      createdAt: Date;
      resolvedAt: Date | null;
      closedAt: Date | null;
    },
    viewer: 'COMPANY' | 'KALPAK',
  ) {
    const seen = viewer === 'COMPANY' ? r.companyLastSeenAt : r.kalpakLastSeenAt;
    const otherSide = viewer === 'COMPANY' ? 'KALPAK' : 'COMPANY';
    const hours = FIRST_RESPONSE_HOURS[r.priority as SupportPriority] ?? 24;
    const respondBy = new Date(r.createdAt.getTime() + hours * 3_600_000);
    return {
      id: r.id,
      reference: r.reference,
      subject: r.subject,
      category: r.category,
      priority: r.priority,
      status: r.status,
      statusText: STATUS_TEXT[r.status as SupportStatus] ?? r.status,
      lastMessageAt: r.lastMessageAt,
      createdAt: r.createdAt,
      resolvedAt: r.resolvedAt,
      closedAt: r.closedAt,
      firstResponseAt: r.firstResponseAt,
      firstResponseHours: hours,
      /** Kalpak's first reply is late (no reply yet and the target time passed) */
      firstResponseOverdue: !r.firstResponseAt && respondBy < new Date() && !['RESOLVED', 'CLOSED'].includes(r.status),
      unread: r.lastMessageBy === otherSide && (!seen || seen < r.lastMessageAt),
    };
  }

  private cleanBody(raw: string): string {
    const body = (raw ?? '').replace(/\r\n/g, '\n').trim();
    if (!body) throw new BadRequestException('Write a message first');
    if (body.length > MAX_BODY) throw new BadRequestException(`Messages can be at most ${MAX_BODY} characters`);
    return body;
  }

  private validStatus(status?: string): SupportStatus | undefined {
    return (SUPPORT_STATUSES as readonly string[]).includes(status ?? '') ? (status as SupportStatus) : undefined;
  }

  private statusFields(status: SupportStatus, now: Date) {
    return {
      status,
      resolvedAt: status === 'RESOLVED' ? now : status === 'CLOSED' ? undefined : null,
      closedAt: status === 'CLOSED' ? now : null,
    };
  }

  private async setStatusInternal(requestId: string, status: SupportStatus, line: string) {
    const now = new Date();
    await this.prisma.$transaction([
      this.prisma.platformSupportRequest.update({ where: { id: requestId }, data: this.statusFields(status, now) }),
      this.prisma.platformSupportMessage.create({ data: { requestId, authorType: 'SYSTEM', body: line } }),
    ]);
  }

  /** Email every active Kalpak super admin about a new request or a company reply. */
  private async emailKalpak(
    tenantId: string,
    request: { id: string; reference: string; subject: string; priority: string },
    from: string,
    body: string,
    isNew: boolean,
  ) {
    try {
      const [admins, tenant] = await Promise.all([
        this.prisma.user.findMany({ where: { isSuperAdmin: true, isActive: true, deletedAt: null }, select: { email: true } }),
        this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { name: true } }),
      ]);
      if (admins.length === 0) return;
      const company = tenant?.name ?? 'A company';
      const subject = `${isNew ? '[New]' : '[Reply]'} ${request.priority} ${request.reference}: ${request.subject} (${company})`;
      const link = `${this.mail.getWebBaseUrl()}/super-admin/dashboard?tab=support&request=${request.id}`;
      await this.mail.sendEmail({
        to: admins.map((a) => a.email),
        subject,
        text: `${from} (${company}) ${isNew ? 'raised a support request' : 'replied'}:\n\n${body}\n\nOpen: ${link}`,
        html: `<p><strong>${esc(from)}</strong> (${esc(company)}) ${isNew ? 'raised a support request' : 'replied'}:</p>
<blockquote style="border-left:3px solid #cbd5e1;margin:0;padding:4px 12px;color:#334155;white-space:pre-wrap">${esc(body)}</blockquote>
<p><a href="${esc(link)}">Open ${esc(request.reference)} in the Kalpak support inbox</a></p>`,
      });
    } catch (err) {
      logger.warn({ err, requestId: request.id }, '[PlatformSupport] Could not email Kalpak admins');
    }
  }

  /** Bell alert + email to the person who raised the request. */
  private async tellCompany(
    request: { id: string; tenantId: string; raisedByUserId: string; reference: string; subject: string },
    title: string,
    body: string | null,
    status?: SupportStatus,
  ) {
    const link = `/dashboard/support?request=${request.id}`;
    const line = body ? body.slice(0, 280) : status ? `Status: ${STATUS_TEXT[status]}` : request.subject;
    await this.notifications
      .createNotification({
        tenantId: request.tenantId,
        userId: request.raisedByUserId,
        type: (body ? 'NOTE_ADDED' : 'STATUS_CHANGED') as any,
        title,
        message: line,
        link,
        metadata: { platformSupportRequestId: request.id },
      })
      .catch(() => undefined);
    try {
      const user = await this.prisma.user.findUnique({ where: { id: request.raisedByUserId }, select: { email: true, isActive: true } });
      if (!user?.isActive) return;
      const url = `${this.mail.getWebBaseUrl()}${link}`;
      await this.mail.sendEmail({
        to: user.email,
        fromName: 'Kalpak Support',
        subject: `${request.reference}: ${request.subject}`,
        text: `${title}\n\n${body ?? line}\n\nOpen the conversation: ${url}`,
        html: `<p>${esc(title)}</p>${
          body ? `<blockquote style="border-left:3px solid #cbd5e1;margin:0;padding:4px 12px;color:#334155;white-space:pre-wrap">${esc(body)}</blockquote>` : `<p>${esc(line)}</p>`
        }<p><a href="${esc(url)}">Open the conversation</a></p>`,
      });
    } catch (err) {
      logger.warn({ err, requestId: request.id }, '[PlatformSupport] Could not email the company');
    }
  }
}
