import { effectiveUserQuota } from '../../core/entitlements/limit-adjustments';
import {
  Injectable,
  Logger,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  Optional,
} from '@nestjs/common';
import { PrismaService } from '../../core/database/prisma.service';
import { EntitlementsService } from '../../core/entitlements/entitlements.service';
import { AuditService } from '../audit/audit.service';
import {
  CreateTicketDto,
  UpdateTicketStatusDto,
  AssignTicketDto,
  AddTicketNoteDto,
  UpdateTicketPriorityDto,
  TicketStatsQueryDto,
} from './dto/ticket.dto';
import { AuditEventType } from '@kalpak/types';
import { TicketStatus, TicketEventType, Prisma } from '@kalpak/database';
import { NotificationsService } from '../notifications/notifications.service';
import { TicketAccessScope, ticketScopeWhere } from './ticket-access';
import { TicketAssignmentService } from './ticket-assignment.service';
import { createFeedbackToken } from './ticket-feedback-token';
import { isChatOnline } from './ticket-chat-token';
import { computeDueAt, slaDays, slaHoursFor } from './ticket-sla';
import { classifyTicket, loadRoutingData } from './ticket-classifier';
import { formatTicketNumber, ticketPrefixFor } from './ticket-number';
import { AI_ROUTING_BELOW, AiRoutingService, combineWithAi } from './ai-routing';
import { createRatingToken, RATING_LINK_TTL_MS } from './ticket-rating-token';
import { BLOCKED_INTAKE_MESSAGE } from '../../core/billing/access-policy';

export type CustomerMessageChannel = 'EMAIL' | 'PORTAL' | 'CHAT' | 'WHATSAPP';

/** A chat reply the customer has not seen within this time is emailed to them. */
const UNSEEN_REPLY_EMAIL_DELAY_MS = 2 * 60 * 1000;

// State machine: which transitions are allowed
const VALID_TRANSITIONS: Record<TicketStatus, TicketStatus[]> = {
  OPEN: ['ASSIGNED', 'CANCELLED'],
  ASSIGNED: ['IN_PROGRESS', 'OPEN', 'CANCELLED'],
  IN_PROGRESS: ['AWAITING_CUSTOMER', 'RESOLVED', 'CANCELLED'],
  AWAITING_CUSTOMER: ['IN_PROGRESS', 'RESOLVED', 'CANCELLED'],
  RESOLVED: ['CLOSED', 'IN_PROGRESS', 'OPEN'],
  CLOSED: ['OPEN', 'IN_PROGRESS'],
  CANCELLED: ['OPEN'],
};

// Closure authorities that allow CLOSED transition
const CLOSURE_AUTHORITY_MAP: Record<string, string[]> = {
  SUPPORT_EMPLOYEE: ['SUPPORT_EMPLOYEE', 'DEPT_HEAD', 'DEPARTMENT_ADMIN', 'ADMIN', 'SUPER_ADMIN', 'CLIENT_ADMIN'],
  CLIENT: ['CLIENT', 'CUSTOMER', 'ADMIN', 'SUPER_ADMIN', 'CLIENT_ADMIN'],
  ADMIN: ['ADMIN', 'SUPER_ADMIN', 'CLIENT_ADMIN'],
  DEPT_HEAD: ['DEPT_HEAD', 'DEPARTMENT_ADMIN', 'ADMIN', 'SUPER_ADMIN', 'CLIENT_ADMIN'],
  ANYONE: ['CLIENT_ADMIN', 'SUPPORT_EMPLOYEE', 'DEPT_HEAD', 'DEPARTMENT_ADMIN', 'ADMIN', 'SUPER_ADMIN', 'CLIENT', 'CUSTOMER'],
};

const TICKET_SELECT = {
  id: true,
  ticketNumber: true,
  title: true,
  status: true,
  priority: true,
  raisedBy: true,
  source: true,
  isOverdue: true,
  tolerableOpenDays: true,
  dueAt: true,
  resolvedAt: true,
  closedAt: true,
  createdAt: true,
  updatedAt: true,
  satisfactionScore: true,
  satisfactionComment: true,
  satisfactionAt: true,
  raisedForCustomer: {
    select: { id: true, companyName: true },
  },
  assignedTo: {
    select: { id: true, fullName: true, email: true },
  },
  department: {
    select: { id: true, name: true, code: true },
  },
  customerAsset: {
    select: {
      id: true,
      serialNumber: true,
      product: { select: { name: true, modelNumber: true } },
    },
  },
  customerBranch: {
    select: {
      id: true,
      branchName: true,
      branchCode: true,
      city: true,
    },
  },
  customerContact: {
    select: {
      id: true,
      name: true,
      email: true,
      phone: true,
      designation: true,
    },
  },
} satisfies Prisma.ServiceTicketSelect;

@Injectable()
export class TicketsService {
  private readonly logger = new Logger(TicketsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly notificationsService: NotificationsService,
    private readonly assignmentService: TicketAssignmentService,
    @Optional() private readonly entitlements?: EntitlementsService,
    @Optional() private readonly aiRouting?: AiRoutingService,
  ) {}

  // ─────────────────────────────────────────────────────────────────────────
  // Ticket number with the company's own prefix, e.g. INF-2026-0001 (per company, per year)
  // ─────────────────────────────────────────────────────────────────────────
  private async generateTicketNumber(tenantId: string): Promise<string> {
    const year = new Date().getFullYear();
    const [tenant, policy] = await Promise.all([
      this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { name: true, slug: true } }).catch(() => null),
      this.prisma.tenantPolicy.findUnique({ where: { tenantId }, select: { ticketPrefix: true } }).catch(() => null),
    ]);
    const prefix = ticketPrefixFor(policy?.ticketPrefix, tenant?.name, tenant?.slug);
    const start = `${prefix}-${year}-`;

    const lastTicket = await this.prisma.serviceTicket.findFirst({
      where: { tenantId, ticketNumber: { startsWith: start } },
      orderBy: { ticketNumber: 'desc' },
      select: { ticketNumber: true },
    });

    let nextNum = 1;
    const last = lastTicket?.ticketNumber?.slice(start.length);
    if (last && /^\d+$/.test(last)) nextNum = parseInt(last, 10) + 1;

    // Make sure the number is free in this company
    while (true) {
      const candidate = formatTicketNumber(prefix, year, nextNum);
      const existing = await this.prisma.serviceTicket.findFirst({
        where: { tenantId, ticketNumber: candidate },
        select: { id: true },
      });
      if (!existing) return candidate;
      nextNum++;
    }
  }

  /**
   * Monthly new-ticket limit of the company's plan. Emails and WhatsApp messages from customers
   * always become tickets (a customer's request is never dropped); everything else is refused
   * once the month's tickets are used up.
   */
  private async checkMonthlyTicketLimit(tenantId: string, dto: CreateTicketDto) {
    if (!this.entitlements) return;
    const source = String(dto.source ?? '').toUpperCase();
    if (source.startsWith('EMAIL') || source === 'WHATSAPP') return;
    const monthStart = new Date();
    monthStart.setDate(1);
    monthStart.setHours(0, 0, 0, 0);
    try {
      await this.entitlements.requireWithinLimit(tenantId, 'maxTicketsMonthly', () =>
        this.prisma.serviceTicket.count({ where: { tenantId, createdAt: { gte: monthStart } } }),
      );
    } catch (err) {
      if (dto.raisedBy === 'CUSTOMER') {
        throw new ForbiddenException(
          'New requests cannot be raised online right now. Please contact the support team by email or phone.',
        );
      }
      throw err;
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Create ticket with policy-aware intake validation
  // ─────────────────────────────────────────────────────────────────────────
  async createTicket(
    tenantId: string,
    actorUserId: string | null | undefined,
    dto: CreateTicketDto,
    /** routingReason: why the caller already picked dto.departmentId (e.g. email routing), noted on the ticket */
    opts: { routingReason?: string; routingMethod?: string; routingConfidence?: number } = {},
  ) {
    // A company whose trial or plan ended without payment takes no new tickets on any channel.
    if (this.entitlements && (await this.entitlements.get(tenantId).catch(() => null))?.access === 'BLOCKED') {
      throw new ForbiddenException(BLOCKED_INTAKE_MESSAGE);
    }

    // Load policy for intake permission checks
    const policy = await this.prisma.tenantPolicy.findUnique({ where: { tenantId } });

    if (policy) {
      if (dto.source !== 'EMAIL' && dto.raisedBy === 'CUSTOMER' && !policy.allowCustomerToRaise) {
        throw new ForbiddenException('Tenant policy does not allow customers to raise tickets');
      }
      if (dto.source !== 'EMAIL' && dto.raisedBy === 'EMPLOYEE' && dto.raisedForCustomerId && !policy.allowEmployeeOnBehalf) {
        throw new ForbiddenException('Tenant policy does not allow employees to raise tickets on behalf of customers');
      }
    }

    await this.checkMonthlyTicketLimit(tenantId, dto);

    const ticketNumber = await this.generateTicketNumber(tenantId);

    // Validate foreign keys exist in this tenant
    if (dto.raisedForCustomerId) {
      const customer = await this.prisma.customer.findFirst({
        where: { id: dto.raisedForCustomerId, tenantId, deletedAt: null },
      });
      if (!customer) throw new NotFoundException(`Customer not found`);
    }

    if (dto.customerBranchId) {
      const branch = await this.prisma.customerBranch.findFirst({
        where: { id: dto.customerBranchId, tenantId, deletedAt: null },
      });
      if (!branch) throw new NotFoundException(`Customer branch not found`);
    }

    if (dto.customerContactId) {
      const contact = await this.prisma.customerContact.findFirst({
        where: { id: dto.customerContactId, tenantId, deletedAt: null },
      });
      if (!contact) throw new NotFoundException(`Customer contact not found`);
    }

    if (dto.departmentId) {
      const dept = await this.prisma.department.findFirst({
        where: { id: dto.departmentId, tenantId, deletedAt: null },
      });
      if (!dept) throw new NotFoundException(`Department not found`);
      if (dept.isActive === false) throw new BadRequestException(`The ${dept.name} department is switched off. Pick an active department.`);
    }

    let assetProductId: string | null = null;
    if (dto.customerAssetId) {
      const asset = await this.prisma.customerAsset.findFirst({
        where: { id: dto.customerAssetId, tenantId, deletedAt: null },
      });
      if (!asset) throw new NotFoundException(`Asset not found`);
      assetProductId = (asset as any).productId ?? null;
    }

    // Automatic ticket flow: pick the department (and priority, unless someone chose it) from
    // what was written. Every automatic decision is explained to staff in an internal note.
    let departmentId = dto.departmentId;
    let priority = dto.priority;
    const autoNotes: string[] = [];
    // How sure we are of the department (hybrid assignment uses it). Chosen by a person = 100.
    let routingMethod: string | null = dto.departmentId ? (opts.routingMethod ?? 'STAFF') : null;
    let routingConfidence: number | null = dto.departmentId ? (opts.routingConfidence ?? 100) : null;
    if (dto.departmentId && opts.routingReason) autoNotes.push(`Auto-routed ${opts.routingReason}${opts.routingConfidence != null ? ` (confidence ${opts.routingConfidence}%)` : ''}.`);
    if ((policy?.autoRouting ?? true) && (!departmentId || !priority)) {
      try {
        const { departments, products, priorityWords } = await loadRoutingData(this.prisma as any, tenantId);
        const c = classifyTicket({ title: dto.title, description: dto.description, productId: assetProductId }, departments, products, priorityWords);
        if (!departmentId && c.departmentId) {
          departmentId = c.departmentId;
          routingMethod = c.method;
          routingConfidence = c.confidence;
          autoNotes.push(`Auto-routed to ${c.departmentName}: ${c.reason} (confidence ${c.confidence}%).`);
        }
        if (!priority && c.priorityReason) {
          priority = c.priority;
          autoNotes.push(`Priority set to ${c.priority} (customer wrote ${c.priorityReason}).`);
        }
      } catch (err) {
        this.logger.warn(`Ticket classification failed for tenant ${tenantId}: ${err}`);
      }
    }
    // AI fallback (only when the rules are unsure, and only with the company's own AI key)
    let aiRoutingSuggestion: Record<string, unknown> | null = null;
    if ((policy?.autoRouting ?? true) && this.aiRouting && routingMethod !== 'STAFF' && (routingConfidence ?? 0) < AI_ROUTING_BELOW) {
      try {
        const { departments, products } = await loadRoutingData(this.prisma as any, tenantId);
        const ai = await this.aiRouting.suggest(tenantId, `${dto.title}
${dto.description ?? ''}`, departments, products);
        if (ai.suggestion) {
          const combined = combineWithAi(
            { departmentId: departmentId ?? null, method: routingMethod, confidence: routingConfidence },
            ai.suggestion,
            ai.trust,
          );
          departmentId = combined.departmentId ?? undefined;
          routingMethod = combined.method;
          routingConfidence = combined.confidence;
          aiRoutingSuggestion = { ...ai.suggestion, used: combined.departmentId === ai.suggestion.departmentId };
          autoNotes.push(`${combined.note} (confidence ${routingConfidence}%).`);
        } else if (ai.attempted && ai.error) {
          autoNotes.push(`AI routing skipped: ${ai.error}.`);
        }
      } catch (err) {
        this.logger.warn(`AI routing failed for tenant ${tenantId}: ${err}`);
      }
    }
    priority = priority ?? 'MEDIUM';

    // Deadline depends on priority (company SLA settings), e.g. Critical 4h, Low 5 days
    const tolerableOpenDays = slaDays(slaHoursFor(policy, priority));
    const dueAt = computeDueAt(new Date(), policy, priority);

    if (dto.assignedToUserId) {
      await this.assignmentService.validateAssignee(tenantId, dto.assignedToUserId);
    }

    // If assignedToUserId provided at creation, status becomes ASSIGNED
    const initialStatus: TicketStatus = dto.assignedToUserId ? 'ASSIGNED' : 'OPEN';

    const ticket = await this.prisma.$transaction(async (tx) => {
      const created = await tx.serviceTicket.create({
        data: {
          tenantId,
          ticketNumber,
          title: dto.title,
          description: dto.description,
          status: initialStatus,
          priority: priority as any,
          raisedBy: (dto.raisedBy ?? 'EMPLOYEE') as any,
          source: dto.source || 'PORTAL',
          routingMethod,
          routingConfidence,
          ...(aiRoutingSuggestion && { aiRoutingSuggestion: aiRoutingSuggestion as any }),
          raisedByUserId: (actorUserId && actorUserId.length > 0) ? actorUserId : null,
          raisedForCustomerId: dto.raisedForCustomerId,
          customerBranchId: dto.customerBranchId,
          customerContactId: dto.customerContactId,
          departmentId,
          customerAssetId: dto.customerAssetId,
          category: dto.category?.trim().toLowerCase() || undefined,
          assignedToUserId: dto.assignedToUserId,
          tolerableOpenDays,
          dueAt,
        },
        select: TICKET_SELECT,
      });

      // Create CREATED timeline event
      await tx.ticketTimeline.create({
        data: {
          tenantId,
          ticketId: created.id,
          eventType: TicketEventType.CREATED,
          actorUserId: (actorUserId && actorUserId.length > 0) ? actorUserId : null,
          newStatus: 'OPEN',
          metadata: { ticketNumber, title: dto.title, priority, source: dto.source || 'PORTAL' },
        },
      });

      if (autoNotes.length > 0) {
        await tx.ticketTimeline.create({
          data: {
            tenantId,
            ticketId: created.id,
            eventType: TicketEventType.NOTE_ADDED,
            note: autoNotes.join(' '),
            visibility: 'INTERNAL',
            metadata: { automated: true, autoRouting: true },
          },
        });
      }

      // If pre-assigned, create assignment record and ASSIGNED event
      if (dto.assignedToUserId) {
        await tx.ticketAssignment.create({
          data: {
            tenantId,
            ticketId: created.id,
            assignedToUserId: dto.assignedToUserId,
            assignedByUserId: actorUserId,
            departmentId,
            isActive: true,
          },
        });

        await tx.ticketTimeline.create({
          data: {
            tenantId,
            ticketId: created.id,
            eventType: TicketEventType.ASSIGNED,
            actorUserId,
            previousStatus: 'OPEN',
            newStatus: 'ASSIGNED',
            metadata: { assignedToUserId: dto.assignedToUserId },
          },
        });

        // Increment activeTicketsCount on employee
        await tx.employeeProfile.updateMany({
          where: { userId: dto.assignedToUserId, tenantId },
          data: { activeTicketsCount: { increment: 1 } },
        });
      }

      return created;
    });

    await this.auditService.record({
      tenantId,
      actorId: actorUserId,
      eventType: AuditEventType.TENANT_UPDATED,
      resourceType: 'ServiceTicket',
      resourceId: ticket.id,
      action: 'ticket_created',
      metadata: { ticketNumber, action: 'created' },
    });

    // Multi-channel Notification Dispatch
    let customerEmail: string | null = null;
    let customerPhone: string | null = null;
    if (dto.raisedForCustomerId) {
      const customer = await this.prisma.customer.findUnique({
        where: { id: dto.raisedForCustomerId },
        select: { email: true, phone: true },
      });
      customerEmail = customer?.email ?? null;
      customerPhone = customer?.phone ?? null;
    }

    await this.notificationsService.dispatchTicketCreated({
      tenantId,
      ticket: ticket as any,
      actorUserId,
      customerEmail,
      customerPhone,
    });

    if (dto.assignedToUserId) {
      const tech = await this.prisma.user.findUnique({
        where: { id: dto.assignedToUserId },
        select: { id: true, fullName: true, email: true, phoneNumber: true },
      });
      if (tech) {
        await this.notificationsService.dispatchTicketAssigned({
          tenantId,
          ticket: ticket as any,
          technician: {
            id: tech.id,
            fullName: tech.fullName,
            email: tech.email,
            phone: tech.phoneNumber,
          },
          assignedByUserId: actorUserId || undefined,
        });
      }
    } else {
      // Route to an employee (auto mode) or the department queue (manual mode).
      // A failure here must never lose the ticket: it simply stays unassigned.
      try {
        const result = await this.assignmentService.autoAssignTicket(tenantId, ticket.id);
        if (result.outcome === 'ASSIGNED' || result.departmentId !== (ticket.department?.id ?? null)) {
          const fresh = await this.prisma.serviceTicket.findUnique({
            where: { id: ticket.id },
            select: { status: true, assignedToUserId: true, departmentId: true, assignedAt: true },
          });
          if (fresh) return { ...ticket, ...fresh };
        }
      } catch (err) {
        this.logger.warn(`Auto-assignment failed for ticket ${ticket.id}: ${err}`);
      }
    }

    return ticket;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // List tickets with full filtering, pagination, and sorting
  // ─────────────────────────────────────────────────────────────────────────
  async listTickets(tenantId: string, query: {
    page?: number;
    pageSize?: number;
    status?: string;
    priority?: string;
    source?: string;
    departmentId?: string;
    assignedToUserId?: string;
    raisedForCustomerId?: string;
    isOverdue?: boolean;
    unassigned?: boolean;
    search?: string;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
  }, scope?: TicketAccessScope) {
    const page = Math.max(1, query.page ?? 1);
    const pageSize = Math.min(Math.max(1, query.pageSize ?? 20), 100);
    const skip = (page - 1) * pageSize;

    const where: Prisma.ServiceTicketWhereInput = {
      tenantId,
      deletedAt: null,
      AND: [ticketScopeWhere(scope)],
      ...(query.status && { status: query.status as TicketStatus }),
      ...(query.priority && { priority: query.priority as any }),
      ...(query.source && { source: query.source as any }),
      ...(query.departmentId && { departmentId: query.departmentId }),
      ...(query.assignedToUserId && { assignedToUserId: query.assignedToUserId }),
      ...(query.unassigned && { assignedToUserId: null }),
      ...(query.raisedForCustomerId && { raisedForCustomerId: query.raisedForCustomerId }),
      ...(query.isOverdue !== undefined && { isOverdue: query.isOverdue }),
      ...(query.search && {
        OR: [
          { title: { contains: query.search, mode: 'insensitive' } },
          { ticketNumber: { contains: query.search, mode: 'insensitive' } },
          { description: { contains: query.search, mode: 'insensitive' } },
        ],
      }),
    };

    const sortField = query.sortBy ?? 'createdAt';
    const sortOrder = query.sortOrder ?? 'desc';

    const [data, total] = await Promise.all([
      this.prisma.serviceTicket.findMany({
        where,
        select: TICKET_SELECT,
        orderBy: { [sortField]: sortOrder },
        skip,
        take: pageSize,
      }),
      this.prisma.serviceTicket.count({ where }),
    ]);

    return {
      data,
      total,
      page,
      pageSize,
      totalPages: Math.ceil(total / pageSize),
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Get single ticket detail with timeline and assignment history
  // ─────────────────────────────────────────────────────────────────────────
  /**
   * Throws 404 (not 403, so ticket IDs from other departments are not revealed) when the
   * ticket does not exist or is outside the caller's access scope.
   */
  async assertTicketAccess(tenantId: string, ticketId: string, scope?: TicketAccessScope): Promise<void> {
    const visible = await this.prisma.serviceTicket.count({
      where: { id: ticketId, tenantId, deletedAt: null, AND: [ticketScopeWhere(scope)] },
    });
    if (visible === 0) {
      throw new NotFoundException(`Ticket ${ticketId} not found`);
    }
  }

  async getAssigneeId(tenantId: string, ticketId: string): Promise<string | null> {
    const t = await this.prisma.serviceTicket.findFirst({
      where: { id: ticketId, tenantId, deletedAt: null },
      select: { assignedToUserId: true },
    });
    return t?.assignedToUserId ?? null;
  }

  async getTicketById(tenantId: string, id: string, scope?: TicketAccessScope) {
    const ticket = await this.prisma.serviceTicket.findFirst({
      where: { id, tenantId, deletedAt: null, AND: [ticketScopeWhere(scope)] },
      include: {
        raisedForCustomer: { select: { id: true, companyName: true } },
        assignedTo: { select: { id: true, fullName: true, email: true } },
        department: { select: { id: true, name: true, code: true } },
        customerAsset: {
          select: {
            id: true,
            serialNumber: true,
            product: { select: { name: true, modelNumber: true } },
          },
        },
        timeline: {
          orderBy: { createdAt: 'asc' },
          include: {
            actor: { select: { id: true, fullName: true, email: true } },
            attachments: { select: { id: true, fileName: true, mimeType: true, sizeBytes: true, visibility: true } },
          },
        },
        assignments: {
          orderBy: { assignedAt: 'desc' },
          include: {
            assignedTo: { select: { id: true, fullName: true, email: true } },
            assignedBy: { select: { id: true, fullName: true, email: true } },
            department: { select: { id: true, name: true, code: true } },
          },
        },
      },
    });

    if (!ticket) throw new NotFoundException(`Ticket not found`);
    return ticket;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Update ticket status with state machine enforcement
  // ─────────────────────────────────────────────────────────────────────────
  async updateStatus(
    tenantId: string,
    ticketId: string,
    actorUserId: string,
    dto: UpdateTicketStatusDto,
    actorRole?: string,
  ) {
    const ticket = await this.prisma.serviceTicket.findFirst({
      where: { id: ticketId, tenantId, deletedAt: null },
    });
    if (!ticket) throw new NotFoundException(`Ticket not found`);

    const allowed = VALID_TRANSITIONS[ticket.status] ?? [];
    if (!allowed.includes(dto.status as TicketStatus)) {
      throw new BadRequestException(
        `Cannot transition ticket from ${ticket.status} to ${dto.status}. Allowed: [${allowed.join(', ')}]`,
      );
    }

    // For CLOSED, check closure authority from policy. SYSTEM = background automation
    // (auto-close after the customer stayed silent), which follows the company's own settings.
    if (dto.status === 'CLOSED' && actorRole !== 'SYSTEM') {
      const policy = await this.prisma.tenantPolicy.findUnique({ where: { tenantId } });
      const closureAuthority = policy?.closureAuthority ?? 'SUPPORT_EMPLOYEE';
      const allowedRoles = CLOSURE_AUTHORITY_MAP[closureAuthority] ?? [];

      let role = actorRole;
      if (!role) {
        const membership = await this.prisma.tenantMembership.findUnique({
          where: { uq_membership_tenant_user: { tenantId, userId: actorUserId } },
          include: { role: true },
        });
        role = membership?.role?.name ?? 'SUPPORT_EMPLOYEE';
      }

      if (!allowedRoles.includes(role)) {
        throw new ForbiddenException(
          `Closure authority is restricted to roles: ${allowedRoles.join(', ')}. Your role: ${role}`,
        );
      }
    }

    const newStatus = dto.status as TicketStatus;
    const isAccept = ticket.status === 'ASSIGNED' && newStatus === 'IN_PROGRESS';
    const isReopen = ['RESOLVED', 'CLOSED'].includes(ticket.status) && ['IN_PROGRESS', 'OPEN'].includes(newStatus);
    const startsWaiting = newStatus === 'AWAITING_CUSTOMER' && ticket.status !== 'AWAITING_CUSTOMER';
    const stopsWaiting = ticket.status === 'AWAITING_CUSTOMER' && newStatus !== 'AWAITING_CUSTOMER';

    // Resolving needs a summary of the fix (kept on the ticket, emailed to the customer)
    let resolutionSummary: string | undefined;
    if (newStatus === 'RESOLVED') {
      resolutionSummary = (dto.resolutionSummary ?? dto.note ?? '').trim();
      if (resolutionSummary.length < 10) {
        throw new BadRequestException('Describe what was done to fix the issue (at least 10 characters).');
      }
    }
    // Waiting on the customer needs the question we are asking them
    if (newStatus === 'AWAITING_CUSTOMER' && !dto.note?.trim()) {
      throw new BadRequestException('Write the question or information you need from the customer.');
    }

    // Statuses the customer is told about (with the message), everything else stays internal
    const customerFacing =
      ['AWAITING_CUSTOMER', 'RESOLVED', 'CLOSED', 'CANCELLED'].includes(newStatus) || isReopen;
    const customerMessage =
      newStatus === 'RESOLVED' ? resolutionSummary : customerFacing ? dto.note?.trim() : undefined;

    const now = new Date();
    const slaPolicy = isReopen
      ? await this.prisma.tenantPolicy.findUnique({
          where: { tenantId },
          select: { slaHoursCritical: true, slaHoursHigh: true, slaHoursMedium: true, slaHoursLow: true },
        })
      : null;

    // Deadline clock: paused while waiting for the customer, pushed back by the wait on resume
    let slaClock: Prisma.ServiceTicketUpdateInput = {};
    if (startsWaiting && !ticket.slaPausedAt) {
      slaClock = { slaPausedAt: now };
    } else if (stopsWaiting && ticket.slaPausedAt) {
      slaClock = { slaPausedAt: null };
      if (ticket.dueAt && !['RESOLVED', 'CLOSED', 'CANCELLED'].includes(newStatus)) {
        const newDue = new Date(ticket.dueAt.getTime() + (now.getTime() - ticket.slaPausedAt.getTime()));
        const stillLate = newDue < now;
        slaClock = { ...slaClock, dueAt: newDue, isOverdue: stillLate, ...(!stillLate && { escalationLevel: 0 }) };
      }
    }

    const updateData: Prisma.ServiceTicketUpdateInput = {
      ...slaClock,
      status: newStatus,
      ...(newStatus === 'RESOLVED' && { resolvedAt: now, resolutionSummary }),
      ...(newStatus === 'CLOSED' && { closedAt: now }),
      ...(isAccept && !ticket.acceptedAt && { acceptedAt: now }),
      ...(customerMessage && !ticket.firstResponseAt && { firstResponseAt: now }),
      ...(isReopen && {
        resolvedAt: null,
        closedAt: null,
        escalationLevel: 0,
        reopenCount: { increment: 1 },
        // A reopened ticket gets a fresh deadline (for its priority) instead of being instantly overdue
        isOverdue: false,
        slaPausedAt: null,
        dueAt: computeDueAt(now, slaPolicy, ticket.priority),
      }),
    };

    await this.prisma.$transaction(async (tx) => {
      await tx.serviceTicket.update({
        where: { id: ticketId },
        data: updateData,
      });

      await tx.ticketTimeline.create({
        data: {
          tenantId,
          ticketId,
          eventType: TicketEventType.STATUS_CHANGED,
          actorUserId: actorUserId || null, // '' = system (e.g. customer email reply)
          previousStatus: ticket.status,
          newStatus,
          note: newStatus === 'RESOLVED' ? resolutionSummary : dto.note,
          visibility: customerFacing ? 'PUBLIC' : 'INTERNAL',
          metadata: { fromStatus: ticket.status, toStatus: dto.status, ...(isReopen && { reopened: true }) },
        },
      });

      // If resolved or closed, decrement employee active ticket count
      if (['RESOLVED', 'CLOSED', 'CANCELLED'].includes(dto.status) && ticket.assignedToUserId) {
        await tx.employeeProfile.updateMany({
          where: { userId: ticket.assignedToUserId, tenantId },
          data: { activeTicketsCount: { decrement: 1 } },
        });
      }

      // If reopened, the ticket counts towards the assignee's workload again
      if (isReopen && ticket.assignedToUserId) {
        await tx.employeeProfile.updateMany({
          where: { userId: ticket.assignedToUserId, tenantId },
          data: { activeTicketsCount: { increment: 1 } },
        });
      }
    });

    const updated = await this.getTicketById(tenantId, ticketId);

    // Multi-channel Status Notification Dispatch
    let customerEmail: string | null = null;
    let customerPhone: string | null = null;
    if (customerFacing && updated.raisedForCustomer?.id) {
      const customer = await this.prisma.customer.findUnique({
        where: { id: updated.raisedForCustomer.id },
        select: { email: true, phone: true },
      });
      customerEmail = customer?.email ?? null;
      customerPhone = customer?.phone ?? null;
    }

    const notifyUserIds = [
      updated.assignedTo?.id,
      ticket.raisedByUserId,
      actorUserId,
    ].filter(Boolean) as string[];

    // Email-only customers answer "Is your issue fixed?" with one click (signed link, no login)
    let feedbackLinks: { yes: string; no: string } | undefined;
    if (newStatus === 'RESOLVED' && customerEmail && updated.raisedForCustomer?.id) {
      const policy = await this.prisma.tenantPolicy.findUnique({
        where: { tenantId },
        select: { reopenWindowDays: true },
      });
      try {
        const token = createFeedbackToken({
          tn: tenantId,
          t: ticketId,
          c: updated.raisedForCustomer.id,
          r: now.getTime(),
          exp: now.getTime() + (policy?.reopenWindowDays ?? 7) * 24 * 60 * 60 * 1000,
        });
        const base = `${this.notificationsService.getWebBaseUrl()}/ticket-feedback?token=${encodeURIComponent(token)}`;
        feedbackLinks = { yes: `${base}&answer=yes`, no: `${base}&answer=no` };
      } catch (err) {
        // Never block resolving a ticket: the customer can still reply to the email
        this.logger.warn(`Could not create feedback links for ${ticketId}: ${err}`);
      }
    }

    // Closed: ask the customer "How did we do?" (one link per score, tied to this closure)
    let ratingLinks: string[] | undefined;
    if (newStatus === 'CLOSED' && customerEmail && updated.raisedForCustomer?.id) {
      try {
        const token = createRatingToken({
          tn: tenantId,
          t: ticketId,
          c: updated.raisedForCustomer.id,
          cl: now.getTime(),
          exp: now.getTime() + RATING_LINK_TTL_MS,
        });
        const base = `${this.notificationsService.getWebBaseUrl()}/ticket-rating?token=${encodeURIComponent(token)}`;
        ratingLinks = [1, 2, 3, 4, 5].map((score) => `${base}&score=${score}`);
      } catch (err) {
        this.logger.warn(`Could not create rating links for ${ticketId}: ${err}`);
      }
    }

    await this.notificationsService.dispatchStatusChanged({
      tenantId,
      ticket: updated,
      oldStatus: ticket.status,
      newStatus: dto.status,
      notifyUserIds,
      customerEmail,
      customerPhone,
      note: customerMessage,
      feedbackLinks,
      ratingLinks,
    });

    return updated;
  }

  /**
   * Triage: set the issue category and/or move the ticket to the right department.
   * Department heads may move tickets out of their department (e.g. to Network) but only
   * tickets they can see; the receiving department's queue takes over.
   */
  async triageTicket(
    tenantId: string,
    ticketId: string,
    actorUserId: string,
    dto: { departmentId?: string; category?: string; reason?: string },
  ) {
    const ticket = await this.prisma.serviceTicket.findFirst({
      where: { id: ticketId, tenantId, deletedAt: null },
      select: { status: true, category: true },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    if (['CLOSED', 'CANCELLED'].includes(ticket.status)) {
      throw new BadRequestException(`Cannot change a ${ticket.status} ticket`);
    }

    if (dto.category !== undefined) {
      const category = dto.category.trim().toLowerCase() || null;
      if (category !== ticket.category) {
        await this.prisma.serviceTicket.updateMany({ where: { id: ticketId, tenantId }, data: { category } });
        await this.writeTimeline(tenantId, ticketId, actorUserId, TicketEventType.NOTE_ADDED,
          `Category set to "${category ?? 'none'}"`, 'INTERNAL');
      }
    }

    if (dto.departmentId) {
      await this.assignmentService.moveToDepartment(tenantId, ticketId, actorUserId, dto.departmentId, dto.reason);
    }

    return this.getTicketById(tenantId, ticketId);
  }

  /** Customer said "fixed" but may not close tickets themselves: record it and tell the assignee. */
  async recordCustomerConfirmation(tenantId: string, ticketId: string) {
    const ticket = await this.prisma.serviceTicket.findFirst({
      where: { id: ticketId, tenantId, deletedAt: null },
      select: { ticketNumber: true, assignedToUserId: true },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    await this.writeTimeline(tenantId, ticketId, null, TicketEventType.NOTE_ADDED,
      'Customer confirmed the issue is fixed', 'PUBLIC');
    if (ticket.assignedToUserId) {
      await this.notificationsService
        .createNotification({
          tenantId,
          userId: ticket.assignedToUserId,
          type: 'NOTE_ADDED' as any,
          title: `Customer confirmed ${ticket.ticketNumber} is fixed`,
          message: 'You can close the ticket now.',
          link: `/dashboard/tickets/${ticketId}`,
          metadata: { ticketId },
        })
        .catch(() => undefined);
    }
  }

  /** Assignee returns a ticket to the department queue with a reason. */
  async releaseTicket(tenantId: string, ticketId: string, userId: string, reason: string) {
    await this.assignmentService.releaseTicket(tenantId, ticketId, userId, reason);
    return this.getTicketById(tenantId, ticketId);
  }

  /** The assignee accepts a ticket: ASSIGNED -> IN_PROGRESS, acceptance time recorded. */
  async acceptTicket(tenantId: string, ticketId: string, userId: string) {
    const ticket = await this.prisma.serviceTicket.findFirst({
      where: { id: ticketId, tenantId, deletedAt: null },
      select: { status: true, assignedToUserId: true },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    if (ticket.assignedToUserId !== userId) {
      throw new ForbiddenException('Only the person this ticket is assigned to can accept it');
    }
    if (ticket.status !== 'ASSIGNED') {
      throw new BadRequestException(`Ticket is ${ticket.status}; only ASSIGNED tickets can be accepted`);
    }
    return this.updateStatus(tenantId, ticketId, userId, { status: 'IN_PROGRESS', note: 'Accepted and started work' });
  }

  /**
   * A customer replied (email or portal). Adds the reply to the ticket and moves it along:
   * - waiting on customer -> back to in progress
   * - resolved, or closed within the reopen window -> reopened for the same employee
   * - closed longer ago than the reopen window -> a new follow-up ticket is created
   * Returns the ticket the reply ended up on.
   */
  async handleCustomerReply(
    tenantId: string,
    ticketId: string,
    reply: { fromEmail: string; body: string; source: CustomerMessageChannel },
  ): Promise<{ ticketId: string; action: 'NOTED' | 'RESUMED' | 'REOPENED' | 'FOLLOW_UP_CREATED'; messageId?: string }> {
    const [ticket, policy] = await Promise.all([
      this.prisma.serviceTicket.findFirst({
        where: { id: ticketId, tenantId, deletedAt: null },
        select: {
          id: true,
          ticketNumber: true,
          title: true,
          status: true,
          closedAt: true,
          departmentId: true,
          priority: true,
          assignedToUserId: true,
          raisedForCustomerId: true,
          customerAssetId: true,
          staffLastSeenAt: true,
        },
      }),
      this.prisma.tenantPolicy.findUnique({ where: { tenantId }, select: { reopenWindowDays: true } }),
    ]);
    if (!ticket) throw new NotFoundException('Ticket not found');

    const body = reply.body.trim() || '(empty reply)';
    const windowDays = policy?.reopenWindowDays ?? 7;
    const closedTooLongAgo =
      ['CLOSED', 'CANCELLED'].includes(ticket.status) &&
      (!ticket.closedAt || Date.now() - ticket.closedAt.getTime() > windowDays * 24 * 60 * 60 * 1000);

    if (closedTooLongAgo) {
      const followUp = await this.createTicket(tenantId, null, {
        title: `Follow-up: ${ticket.title}`.slice(0, 200),
        description: `${body}\n\n(Follow-up to ${ticket.ticketNumber}, which was closed more than ${windowDays} days ago.)`,
        priority: ticket.priority,
        raisedBy: 'CUSTOMER',
        raisedForCustomerId: ticket.raisedForCustomerId ?? undefined,
        customerAssetId: ticket.customerAssetId ?? undefined,
        departmentId: ticket.departmentId ?? undefined,
        source: reply.source,
      } as any);
      await this.writeTimeline(tenantId, ticket.id, null, TicketEventType.NOTE_ADDED,
        `Customer wrote again after closure. Follow-up ticket ${followUp.ticketNumber} created.`, 'INTERNAL');
      return { ticketId: followUp.id, action: 'FOLLOW_UP_CREATED' };
    }

    const message = await this.writeTimeline(tenantId, ticket.id, null, TicketEventType.NOTE_ADDED,
      `[Customer reply from ${reply.fromEmail}]\n\n${body}`, 'PUBLIC',
      { kind: 'CUSTOMER_MESSAGE', channel: reply.source });
    const messageId = message.id;

    // Whoever handles the ticket hears about it: bell always, email when not looking at it
    await this.notifyStaffOfCustomerMessage(tenantId, ticket, body, reply.source).catch((err) =>
      this.logger.warn(`Customer-message alert for ${ticket.ticketNumber} failed: ${err}`),
    );

    if (ticket.status === 'AWAITING_CUSTOMER') {
      await this.updateStatus(tenantId, ticket.id, '', { status: 'IN_PROGRESS', note: 'Customer replied' });
      return { ticketId: ticket.id, action: 'RESUMED', messageId };
    }

    if (['RESOLVED', 'CLOSED'].includes(ticket.status)) {
      // Reopen to the same employee; without an assignee it goes back through assignment
      if (ticket.assignedToUserId) {
        await this.updateStatus(tenantId, ticket.id, '', {
          status: 'IN_PROGRESS',
          note: 'Reopened: the customer says the issue is not fixed',
        });
      } else {
        await this.updateStatus(tenantId, ticket.id, '', { status: 'OPEN', note: 'Reopened by customer reply' });
        await this.assignmentService.autoAssignTicket(tenantId, ticket.id).catch(() => undefined);
      }
      return { ticketId: ticket.id, action: 'REOPENED', messageId };
    }

    return { ticketId: ticket.id, action: 'NOTED', messageId };
  }

  /**
   * Tells the assigned employee (or, for an unassigned ticket, the department head) that the
   * customer wrote. In-app always; email only when nobody from the team has the ticket open,
   * so an employee chatting live is not flooded with emails.
   */
  private async notifyStaffOfCustomerMessage(
    tenantId: string,
    ticket: {
      id: string;
      ticketNumber: string;
      title: string;
      assignedToUserId: string | null;
      departmentId: string | null;
      staffLastSeenAt: Date | null;
    },
    body: string,
    channel: CustomerMessageChannel,
  ) {
    let recipientId = ticket.assignedToUserId;
    if (!recipientId && ticket.departmentId) {
      const dept = await this.prisma.department.findFirst({
        where: { id: ticket.departmentId, tenantId, deletedAt: null },
        select: { headUserId: true },
      });
      recipientId = dept?.headUserId ?? null;
    }
    if (!recipientId) return;

    const via = channel === 'CHAT' ? 'in chat' : channel === 'PORTAL' ? 'in the portal' : channel === 'WHATSAPP' ? 'on WhatsApp' : 'by email';
    const title = `Customer replied on ${ticket.ticketNumber}`;
    await this.notificationsService.createNotification({
      tenantId,
      userId: recipientId,
      type: 'NOTE_ADDED' as any,
      title,
      message: body.slice(0, 200),
      link: `/dashboard/tickets/${ticket.id}`,
      metadata: { ticketId: ticket.id, channel },
    });

    if (!isChatOnline(ticket.staffLastSeenAt)) {
      await this.notificationsService.emailStaff({
        tenantId,
        userId: recipientId,
        subject: `${title}: ${ticket.title}`.slice(0, 200),
        message: `The customer wrote ${via}:\n\n${body.slice(0, 2000)}\n\nOpen the ticket to reply.`,
        ticketId: ticket.id,
      });
    }
  }

  /** Emails a chat reply later if the customer's chat window has not loaded it by then. */
  private emailIfUnseen(tenantId: string, ticketId: string, sentAt: Date, sendEmail: () => Promise<unknown>) {
    const timer = setTimeout(async () => {
      try {
        const t = await this.prisma.serviceTicket.findFirst({
          where: { id: ticketId, tenantId },
          select: { customerLastSeenAt: true },
        });
        if (!t?.customerLastSeenAt || t.customerLastSeenAt < sentAt) await sendEmail();
      } catch (err) {
        this.logger.warn(`Unseen-reply check for ticket ${ticketId} failed: ${err}`);
      }
    }, UNSEEN_REPLY_EMAIL_DELAY_MS);
    timer.unref?.();
  }

  private async writeTimeline(
    tenantId: string,
    ticketId: string,
    actorUserId: string | null,
    eventType: TicketEventType,
    note: string,
    visibility: 'PUBLIC' | 'INTERNAL',
    metadata: Record<string, string> = {},
  ) {
    return this.prisma.ticketTimeline.create({
      data: { tenantId, ticketId, eventType, actorUserId, note, visibility, metadata },
      include: { actor: { select: { id: true, fullName: true, email: true } } },
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Assign ticket (manual or re-assign)
  // ─────────────────────────────────────────────────────────────────────────
  async assignTicket(
    tenantId: string,
    ticketId: string,
    actorUserId: string,
    dto: AssignTicketDto,
    scope?: TicketAccessScope,
  ) {
    await this.assignmentService.assignManually(tenantId, ticketId, actorUserId, dto, scope);
    return this.getTicketById(tenantId, ticketId);
  }

  /** Staff the ticket can be handed to (respects department-head scope). */
  async listAssignees(tenantId: string, ticketId: string, scope?: TicketAccessScope) {
    return this.assignmentService.listAssignees(tenantId, ticketId, scope);
  }

  /** Employee takes an unassigned ticket from their department queue. */
  async takeTicket(tenantId: string, ticketId: string, userId: string) {
    await this.assignmentService.takeTicket(tenantId, ticketId, userId);
    return this.getTicketById(tenantId, ticketId);
  }

  /**
   * Staff note on a ticket. INTERNAL (default) stays inside the team; PUBLIC is a reply that is
   * emailed to the customer and shown in their portal. Notes without an actor (system/email)
   * are customer-visible.
   */
  async addNote(
    tenantId: string,
    ticketId: string,
    actorUserId: string | null | undefined,
    dto: AddTicketNoteDto,
    opts: { channel?: 'CHAT' } = {},
  ) {
    const ticket = await this.prisma.serviceTicket.findFirst({
      where: { id: ticketId, tenantId, deletedAt: null },
      select: {
        id: true,
        ticketNumber: true,
        title: true,
        status: true,
        firstResponseAt: true,
        raisedForCustomerId: true,
        customerLastSeenAt: true,
      },
    });
    if (!ticket) throw new NotFoundException(`Ticket not found`);
    if (['CLOSED', 'CANCELLED'].includes(ticket.status)) {
      throw new BadRequestException(`Cannot add notes to a ${ticket.status} ticket`);
    }

    const actor = actorUserId && actorUserId.length > 0 ? actorUserId : null;
    const visibility: 'PUBLIC' | 'INTERNAL' = actor ? dto.visibility ?? 'INTERNAL' : 'PUBLIC';
    const isStaffReply = Boolean(actor) && visibility === 'PUBLIC';

    const event = await this.writeTimeline(
      tenantId,
      ticketId,
      actor,
      TicketEventType.NOTE_ADDED,
      dto.note,
      visibility,
      isStaffReply ? { kind: 'STAFF_MESSAGE', channel: opts.channel ?? 'DASHBOARD' } : {},
    );

    if (isStaffReply) {
      if (!ticket.firstResponseAt) {
        await this.prisma.serviceTicket.updateMany({
          where: { id: ticketId, tenantId, firstResponseAt: null },
          data: { firstResponseAt: new Date() },
        });
      }
      const [customer, author] = await Promise.all([
        ticket.raisedForCustomerId
          ? this.prisma.customer.findFirst({
              where: { id: ticket.raisedForCustomerId, tenantId },
              select: { email: true, phone: true },
            })
          : null,
        this.prisma.user.findUnique({ where: { id: actor! }, select: { fullName: true } }),
      ]);
      if (customer?.email || customer?.phone) {
        const sendEmail = () =>
          this.notificationsService
            .dispatchPublicReply({
              tenantId,
              ticket,
              message: dto.note,
              authorName: author?.fullName,
              customerEmail: customer.email || null,
              customerPhone: customer.phone || null,
            })
            .catch((err) => this.logger.warn(`Reply email for ${ticket.ticketNumber} failed: ${err}`));

        if (!isChatOnline(ticket.customerLastSeenAt)) {
          await sendEmail();
        } else {
          // The customer is watching the chat and sees the reply live. If they leave before it
          // shows on their screen, email it after all so nothing is missed.
          this.emailIfUnseen(tenantId, ticketId, event.createdAt, sendEmail);
        }
      }
    }

    return event;
  }


  // ─────────────────────────────────────────────────────────────────────────
  // Update ticket priority
  // ─────────────────────────────────────────────────────────────────────────
  async updatePriority(tenantId: string, ticketId: string, actorUserId: string, dto: UpdateTicketPriorityDto) {
    const [ticket, policy] = await Promise.all([
      this.prisma.serviceTicket.findFirst({ where: { id: ticketId, tenantId, deletedAt: null } }),
      this.prisma.tenantPolicy.findUnique({
        where: { tenantId },
        select: { slaHoursCritical: true, slaHoursHigh: true, slaHoursMedium: true, slaHoursLow: true },
      }),
    ]);
    if (!ticket) throw new NotFoundException(`Ticket not found`);

    // The deadline follows the new priority (counted from when the ticket was raised)
    const open = !['RESOLVED', 'CLOSED', 'CANCELLED'].includes(ticket.status);
    const newDue = open ? computeDueAt(ticket.createdAt, policy, dto.priority) : null;
    const late = newDue ? newDue < new Date() : false;

    await this.prisma.$transaction(async (tx) => {
      await tx.serviceTicket.update({
        where: { id: ticketId },
        data: {
          priority: dto.priority as any,
          ...(newDue && {
            dueAt: newDue,
            tolerableOpenDays: slaDays(slaHoursFor(policy, dto.priority)),
            isOverdue: late,
            ...(!late && { escalationLevel: 0 }),
          }),
        },
      });

      await tx.ticketTimeline.create({
        data: {
          tenantId,
          ticketId,
          eventType: TicketEventType.PRIORITY_CHANGED,
          actorUserId,
          note: dto.note,
          visibility: 'INTERNAL',
          metadata: {
            previousPriority: ticket.priority,
            newPriority: dto.priority,
            ...(newDue && { newDueAt: newDue.toISOString() }),
          },
        },
      });
    });

    return this.getTicketById(tenantId, ticketId);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Dashboard stats — Overall Company View for Client Admin
  // ─────────────────────────────────────────────────────────────────────────
  async getStats(tenantId: string, query?: TicketStatsQueryDto, scope?: TicketAccessScope) {
    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);

    const baseWhere: Prisma.ServiceTicketWhereInput = {
      tenantId,
      deletedAt: null,
      AND: [ticketScopeWhere(scope)],
    };

    // Filter: Date Range
    if (query?.startDate || query?.endDate) {
      baseWhere.createdAt = {};
      if (query.startDate) baseWhere.createdAt.gte = new Date(query.startDate);
      if (query.endDate) {
        const end = new Date(query.endDate);
        end.setHours(23, 59, 59, 999);
        baseWhere.createdAt.lte = end;
      }
    }

    // Filter: Department
    if (query?.departmentId && query.departmentId !== 'ALL') {
      baseWhere.departmentId = query.departmentId;
    }

    // Filter: Employee
    if (query?.employeeId && query.employeeId !== 'ALL') {
      baseWhere.assignedToUserId = query.employeeId;
    }

    // Filter: Customer
    if (query?.customerId && query.customerId !== 'ALL') {
      baseWhere.raisedForCustomerId = query.customerId;
    }

    // Filter: Product
    if (query?.productId && query.productId !== 'ALL') {
      baseWhere.productId = query.productId;
    }

    // Filter: Service
    if (query?.serviceId && query.serviceId !== 'ALL') {
      baseWhere.serviceCatalogId = query.serviceId;
    }

    // Filter: Status
    if (query?.status && query.status !== 'ALL') {
      baseWhere.status = query.status as TicketStatus;
    }

    const policy = await this.prisma.tenantPolicy.findUnique({ where: { tenantId } });
    const tolerableDays = policy?.tolerableOpenDays ?? 5;
    const agingThreshold = new Date(Date.now() - tolerableDays * 24 * 60 * 60 * 1000);

    const [
      totalCount,
      openCount,
      assignedCount,
      inProgressCount,
      awaitingCustomerCount,
      resolvedCount,
      closedCount,
      cancelledCount,
      overdueCount,
      agingCount,
      createdTodayCount,
      closedTodayCount,
      allMatchingTickets,
      departments,
      recentActivity,
      unreadNotifications,
      totalCustomers,
      totalEmployees,
    ] = await Promise.all([
      this.prisma.serviceTicket.count({ where: baseWhere }),
      this.prisma.serviceTicket.count({ where: { ...baseWhere, status: 'OPEN' } }),
      this.prisma.serviceTicket.count({ where: { ...baseWhere, status: 'ASSIGNED' } }),
      this.prisma.serviceTicket.count({ where: { ...baseWhere, status: 'IN_PROGRESS' } }),
      this.prisma.serviceTicket.count({ where: { ...baseWhere, status: 'AWAITING_CUSTOMER' } }),
      this.prisma.serviceTicket.count({ where: { ...baseWhere, status: 'RESOLVED' } }),
      this.prisma.serviceTicket.count({ where: { ...baseWhere, status: 'CLOSED' } }),
      this.prisma.serviceTicket.count({ where: { ...baseWhere, status: 'CANCELLED' } }),
      this.prisma.serviceTicket.count({ where: { ...baseWhere, isOverdue: true } }),
      this.prisma.serviceTicket.count({
        where: {
          ...baseWhere,
          status: { in: ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'AWAITING_CUSTOMER'] },
          createdAt: { lte: agingThreshold },
        },
      }),
      this.prisma.serviceTicket.count({
        where: { ...baseWhere, createdAt: { gte: todayStart } },
      }),
      this.prisma.serviceTicket.count({
        where: {
          ...baseWhere,
          OR: [
            { closedAt: { gte: todayStart } },
            { resolvedAt: { gte: todayStart } },
            { status: 'CLOSED', updatedAt: { gte: todayStart } },
          ],
        },
      }),
      this.prisma.serviceTicket.findMany({
        where: baseWhere,
        select: {
          id: true,
          ticketNumber: true,
          title: true,
          status: true,
          priority: true,
          isOverdue: true,
          createdAt: true,
          departmentId: true,
          department: { select: { id: true, name: true } },
          raisedForCustomerId: true,
          raisedForCustomer: { select: { id: true, companyName: true } },
          productId: true,
          product: { select: { id: true, name: true } },
          serviceCatalogId: true,
          serviceCatalog: { select: { id: true, name: true } },
          serviceType: true,
          assignedTo: { select: { fullName: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.department.findMany({
        where: { tenantId, deletedAt: null },
        select: { id: true, name: true },
      }),
      this.prisma.ticketTimeline.findMany({
        where: {
          tenantId,
          ...(scope && scope.kind !== 'ALL' && { ticket: ticketScopeWhere(scope) }),
        },
        orderBy: { createdAt: 'desc' },
        take: 12,
        include: {
          actor: { select: { fullName: true, email: true } },
          ticket: { select: { ticketNumber: true, title: true, status: true, priority: true } },
        },
      }),
      this.prisma.notification.findMany({
        where: {
          tenantId,
          isRead: false,
          // Staff outside the admin scope only see their own notifications
          ...(scope && scope.kind !== 'ALL' && {
            userId: scope.kind === 'NONE' ? '00000000-0000-0000-0000-000000000000' : scope.userId,
          }),
        },
        orderBy: { createdAt: 'desc' },
        take: 8,
      }),
      this.prisma.customer.count({ where: { tenantId, deletedAt: null } }),
      this.prisma.employeeProfile.count({ where: { tenantId, user: { deletedAt: null } } }),
    ]);

    // Customer satisfaction (CSAT) for the same filtered tickets
    const ratedWhere: Prisma.ServiceTicketWhereInput = { ...baseWhere, satisfactionScore: { not: null } };
    const [csatAgg, csatSatisfied] = await Promise.all([
      this.prisma.serviceTicket.aggregate({ where: ratedWhere, _avg: { satisfactionScore: true }, _count: { satisfactionScore: true } }),
      this.prisma.serviceTicket.count({ where: { ...baseWhere, satisfactionScore: { gte: 4 } } }),
    ]);
    const ratedCount = csatAgg._count.satisfactionScore;
    const customerSatisfaction = {
      ratedCount,
      averageScore: ratedCount ? Math.round((csatAgg._avg.satisfactionScore ?? 0) * 10) / 10 : null,
      /** Share of ratings that were 4 or 5 (the usual CSAT %) */
      satisfiedPercent: ratedCount ? Math.round((csatSatisfied / ratedCount) * 100) : null,
    };

    // 1. Group Breakdown: Tickets by Department
    const deptCountMap: Record<string, { id: string; name: string; count: number }> = {};
    for (const d of departments) {
      deptCountMap[d.id] = { id: d.id, name: d.name, count: 0 };
    }
    let unassignedDeptCount = 0;
    for (const t of allMatchingTickets) {
      const dept = t.departmentId ? deptCountMap[t.departmentId] : undefined;
      if (dept) {
        dept.count += 1;
      } else {
        unassignedDeptCount += 1;
      }
    }
    const ticketsByDepartment = Object.values(deptCountMap).map((d) => ({
      id: d.id,
      name: d.name,
      count: d.count,
      percentage: totalCount > 0 ? Math.round((d.count / totalCount) * 100) : 0,
    }));
    if (unassignedDeptCount > 0) {
      ticketsByDepartment.push({
        id: 'unassigned',
        name: 'General / No Dept',
        count: unassignedDeptCount,
        percentage: totalCount > 0 ? Math.round((unassignedDeptCount / totalCount) * 100) : 0,
      });
    }
    ticketsByDepartment.sort((a, b) => b.count - a.count);

    // 2. Group Breakdown: Tickets by Status
    const statusOrder: { status: TicketStatus; label: string; color: string }[] = [
      { status: 'OPEN', label: 'Open', color: 'bg-sky-500' },
      { status: 'ASSIGNED', label: 'Assigned', color: 'bg-blue-500' },
      { status: 'IN_PROGRESS', label: 'In Progress', color: 'bg-indigo-500' },
      { status: 'AWAITING_CUSTOMER', label: 'Awaiting Customer', color: 'bg-amber-500' },
      { status: 'RESOLVED', label: 'Resolved', color: 'bg-teal-500' },
      { status: 'CLOSED', label: 'Closed', color: 'bg-emerald-500' },
      { status: 'CANCELLED', label: 'Cancelled', color: 'bg-slate-400' },
    ];
    const statusCounts: Record<string, number> = {
      OPEN: openCount,
      ASSIGNED: assignedCount,
      IN_PROGRESS: inProgressCount,
      AWAITING_CUSTOMER: awaitingCustomerCount,
      RESOLVED: resolvedCount,
      CLOSED: closedCount,
      CANCELLED: cancelledCount,
    };
    const ticketsByStatus = statusOrder.map((s) => {
      const c = statusCounts[s.status] || 0;
      return {
        status: s.status,
        label: s.label,
        color: s.color,
        count: c,
        percentage: totalCount > 0 ? Math.round((c / totalCount) * 100) : 0,
      };
    });

    // 3. Group Breakdown: Tickets by Customer
    const customerCountMap: Record<string, { id: string; name: string; count: number }> = {};
    for (const t of allMatchingTickets) {
      const cid = t.raisedForCustomerId || 'walkin';
      const cname = t.raisedForCustomer?.companyName || 'Direct / Walk-in';
      let entry = customerCountMap[cid];
      if (!entry) {
        entry = { id: cid, name: cname, count: 0 };
        customerCountMap[cid] = entry;
      }
      entry.count += 1;
    }
    const ticketsByCustomer = Object.values(customerCountMap)
      .map((c) => ({
        id: c.id,
        name: c.name,
        count: c.count,
        percentage: totalCount > 0 ? Math.round((c.count / totalCount) * 100) : 0,
      }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);

    // 4. Group Breakdown: Tickets by Product / Service
    const productServiceMap: Record<string, { id: string; name: string; type: 'PRODUCT' | 'SERVICE'; count: number }> = {};
    for (const t of allMatchingTickets) {
      if (t.productId && t.product) {
        const key = `prod_${t.productId}`;
        let entry = productServiceMap[key];
        if (!entry) {
          entry = { id: t.productId, name: t.product.name, type: 'PRODUCT', count: 0 };
          productServiceMap[key] = entry;
        }
        entry.count += 1;
      }
      if (t.serviceCatalogId && t.serviceCatalog) {
        const key = `serv_${t.serviceCatalogId}`;
        let entry = productServiceMap[key];
        if (!entry) {
          entry = { id: t.serviceCatalogId, name: t.serviceCatalog.name, type: 'SERVICE', count: 0 };
          productServiceMap[key] = entry;
        }
        entry.count += 1;
      } else if (!t.productId && !t.serviceCatalogId) {
        const key = `type_${t.serviceType || 'General'}`;
        let entry = productServiceMap[key];
        if (!entry) {
          entry = { id: key, name: t.serviceType || 'General Service', type: 'SERVICE', count: 0 };
          productServiceMap[key] = entry;
        }
        entry.count += 1;
      }
    }
    const ticketsByProductService = Object.values(productServiceMap)
      .map((item) => ({
        id: item.id,
        name: item.name,
        type: item.type,
        count: item.count,
        percentage: totalCount > 0 ? Math.round((item.count / totalCount) * 100) : 0,
      }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);

    // 5. Compute Long-open / Overdue
    const overdueOrAgingSet = new Set<string>();
    for (const t of allMatchingTickets) {
      if (t.isOverdue) {
        overdueOrAgingSet.add(t.id);
      } else if (
        ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'AWAITING_CUSTOMER'].includes(t.status) &&
        new Date(t.createdAt) <= agingThreshold
      ) {
        overdueOrAgingSet.add(t.id);
      }
    }
    const longOpenOverdue = overdueOrAgingSet.size;

    // 6. Important Notifications & Alerts
    const importantNotifications: Array<{
      id: string;
      title: string;
      message: string;
      type: 'CRITICAL_TICKET' | 'OVERDUE_SLA' | 'SYSTEM' | 'INFO';
      severity: 'critical' | 'warning' | 'info';
      createdAt: string;
      ticketId?: string;
      ticketNumber?: string;
    }> = [];

    // Critical Open Tickets Alert
    const criticalTickets = allMatchingTickets.filter(
      (t) => t.priority === 'CRITICAL' && !['RESOLVED', 'CLOSED', 'CANCELLED'].includes(t.status)
    );
    if (criticalTickets.length > 0) {
      importantNotifications.push({
        id: 'alert-critical',
        title: `${criticalTickets.length} Critical Ticket${criticalTickets.length > 1 ? 's' : ''} Require Immediate Attention`,
        message: `Highest priority tickets currently active: ${criticalTickets.slice(0, 3).map((t) => t.ticketNumber).join(', ')}`,
        type: 'CRITICAL_TICKET',
        severity: 'critical',
        createdAt: new Date().toISOString(),
        ticketId: criticalTickets[0]?.id,
        ticketNumber: criticalTickets[0]?.ticketNumber,
      });
    }

    // Overdue SLA Alert
    if (overdueCount > 0) {
      importantNotifications.push({
        id: 'alert-overdue',
        title: `${overdueCount} Ticket${overdueCount > 1 ? 's' : ''} Exceeded SLA Resolution Window`,
        message: `Response or resolution time limits breached. Review tickets flagged as overdue.`,
        type: 'OVERDUE_SLA',
        severity: 'warning',
        createdAt: new Date().toISOString(),
      });
    }

    // Append Database Notifications
    for (const n of unreadNotifications) {
      importantNotifications.push({
        id: n.id,
        title: n.title,
        message: n.message,
        type: 'SYSTEM',
        severity: 'info',
        createdAt: n.createdAt.toISOString(),
      });
    }

    return {
      customerSatisfaction,
      total: totalCount,
      open: openCount,
      inProgress: inProgressCount + assignedCount,
      closed: closedCount + resolvedCount,
      longOpenOverdue,
      createdToday: createdTodayCount,
      closedToday: closedTodayCount,

      // Extra statuses & counters
      assigned: assignedCount,
      inProgressOnly: inProgressCount,
      awaitingCustomer: awaitingCustomerCount,
      resolved: resolvedCount,
      closedOnly: closedCount,
      cancelled: cancelledCount,
      overdue: overdueCount,
      aging: agingCount,
      totalCustomers,
      totalEmployees,
      maxUsersQuota: effectiveUserQuota(policy, 5),

      // Group Breakdowns
      ticketsByDepartment,
      ticketsByStatus,
      ticketsByCustomer,
      ticketsByProductService,

      // Streams
      recentActivity,
      importantNotifications,
      recentTickets: allMatchingTickets.slice(0, 6),
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // SLA overdue check — called by BullMQ worker
  // ─────────────────────────────────────────────────────────────────────────
  async flagOverdueTickets(): Promise<{ flagged: number }> {
    const now = new Date();

    // Find tickets that are past their due date and not yet flagged
    const overdueTickets = await this.prisma.serviceTicket.findMany({
      where: {
        deletedAt: null,
        isOverdue: false,
        dueAt: { lt: now },
        status: { notIn: ['RESOLVED', 'CLOSED', 'CANCELLED'] },
      },
      select: { id: true, tenantId: true },
    });

    if (overdueTickets.length === 0) return { flagged: 0 };

    await this.prisma.$transaction([
      this.prisma.serviceTicket.updateMany({
        where: { id: { in: overdueTickets.map((t) => t.id) } },
        data: { isOverdue: true },
      }),
      ...overdueTickets.map((t) =>
        this.prisma.ticketTimeline.create({
          data: {
            tenantId: t.tenantId,
            ticketId: t.id,
            eventType: TicketEventType.OVERDUE_FLAGGED,
            note: 'Ticket exceeded tolerable open period and has been flagged as overdue.',
            metadata: { flaggedAt: now.toISOString() },
          },
        }),
      ),
    ]);

    return { flagged: overdueTickets.length };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Auto assign (round-robin equal distribution)
  // ─────────────────────────────────────────────────────────────────────────
  /**
   * Removes junk tickets (newsletters, alerts, spam) in one step:
   * soft-deletes the tickets, removes customers that were auto-created only for them,
   * and optionally adds the senders to the tenant's email blocklist.
   */
  async markAsSpam(
    tenantId: string,
    actorUserId: string,
    ticketIds: string[],
    blockSenders: boolean,
  ): Promise<{ removedTickets: number; removedCustomers: number; blockedSenders: string[] }> {
    const tickets = await this.prisma.serviceTicket.findMany({
      where: { id: { in: ticketIds }, tenantId, deletedAt: null },
      select: {
        id: true,
        ticketNumber: true,
        status: true,
        assignedToUserId: true,
        raisedForCustomerId: true,
        raisedForCustomer: { select: { id: true, email: true, notes: true } },
      },
    });
    if (tickets.length === 0) {
      return { removedTickets: 0, removedCustomers: 0, blockedSenders: [] };
    }

    const now = new Date();
    const ids = tickets.map((t) => t.id);
    let removedCustomers = 0;
    let blockedSenders: string[] = [];

    await this.prisma.$transaction(async (tx) => {
      await tx.serviceTicket.updateMany({ where: { id: { in: ids }, tenantId }, data: { deletedAt: now } });

      // Keep employee workload counters correct for tickets that were still open
      for (const t of tickets) {
        if (t.assignedToUserId && !['RESOLVED', 'CLOSED', 'CANCELLED'].includes(t.status)) {
          await tx.employeeProfile.updateMany({
            where: { userId: t.assignedToUserId, tenantId, activeTicketsCount: { gt: 0 } },
            data: { activeTicketsCount: { decrement: 1 } },
          });
        }
      }

      // Remove customers that exist only because a junk email auto-created them
      const autoCustomers = new Map<string, string>();
      for (const t of tickets) {
        const c = t.raisedForCustomer;
        if (c && (c.notes || '').startsWith('Auto-provisioned via')) autoCustomers.set(c.id, c.id);
      }
      for (const customerId of autoCustomers.keys()) {
        const remaining = await tx.serviceTicket.count({
          where: { tenantId, raisedForCustomerId: customerId, deletedAt: null },
        });
        if (remaining === 0) {
          await tx.customer.updateMany({ where: { id: customerId, tenantId }, data: { deletedAt: now } });
          removedCustomers++;
        }
      }

      if (blockSenders) {
        const senders = tickets
          .map((t) => t.raisedForCustomer?.email?.trim().toLowerCase())
          .filter((e): e is string => !!e && e.includes('@'));
        if (senders.length > 0) {
          const tenant = await tx.tenant.findUnique({ where: { id: tenantId }, select: { settings: true } });
          const settings = (tenant?.settings as Record<string, any>) || {};
          const existing: string[] = Array.isArray(settings.emailBlocklist) ? settings.emailBlocklist : [];
          const merged = Array.from(new Set([...existing, ...senders])).slice(-1000);
          blockedSenders = merged.filter((e) => !existing.includes(e));
          await tx.tenant.update({
            where: { id: tenantId },
            data: { settings: { ...settings, emailBlocklist: merged } },
          });
        }
      }
    });

    await this.auditService.record({
      tenantId,
      actorId: actorUserId,
      eventType: AuditEventType.TICKET_STATUS_CHANGED,
      resourceType: 'TICKET',
      resourceId: ids[0]!,
      action: 'MARK_SPAM',
      metadata: {
        ticketNumbers: tickets.map((t) => t.ticketNumber),
        removedCustomers,
        blockedSenders,
      },
    });

    return { removedTickets: ids.length, removedCustomers, blockedSenders };
  }
}
