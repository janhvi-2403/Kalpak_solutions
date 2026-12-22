import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { TicketEventType, TicketStatus } from '@kalpak/database';
import { SystemRole } from '@kalpak/types';
import { EntitlementsService } from '../../core/entitlements/entitlements.service';
import { PrismaService } from '../../core/database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { rankAssignees, RankedAssignee } from './assignment-engine';
import { TicketAccessScope } from './ticket-access';
import { countOpenTicketsByUser } from './ticket-workload';
import { decideHybrid, usesSkills } from './hybrid-assignment';
import { ROUTING_CONFIDENCE } from './ticket-classifier';

const STAFF_ROLES: string[] = [SystemRole.SUPPORT_EMPLOYEE, SystemRole.DEPARTMENT_ADMIN, SystemRole.CLIENT_ADMIN];
const FINAL_STATUSES: TicketStatus[] = [TicketStatus.CLOSED, TicketStatus.CANCELLED];

export type AssignmentMode = 'MANUAL' | 'AUTO' | 'SELF';

export interface AutoAssignResult {
  outcome: 'ASSIGNED' | 'QUEUED' | 'UNROUTED' | 'SKIPPED';
  assigneeId?: string;
  departmentId?: string | null;
  reason?: string;
}

/**
 * Owns every change of a ticket's assignee: automatic assignment, manual (re)assignment by a
 * department head or admin, and employees taking tickets from their department queue.
 */
/** Whether a department head can still act on an alert: false only when switched off or removed. */
function isActiveUser(u: { isActive: boolean; deletedAt: Date | null } | null | undefined): boolean {
  return !u || (u.isActive !== false && !u.deletedAt);
}

@Injectable()
export class TicketAssignmentService {
  private readonly logger = new Logger(TicketAssignmentService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly notificationsService: NotificationsService,
    @Optional() private readonly entitlements?: EntitlementsService,
  ) {}

  /** Automatic modes only when the plan includes automatic assignment; otherwise manual (queue). */
  async effectiveStrategy(tenantId: string, configured: string | null | undefined): Promise<string> {
    const strategy = configured ?? 'MANUAL_DEPT_HEAD';
    if (strategy === 'MANUAL_DEPT_HEAD' || !this.entitlements) return strategy;
    return (await this.entitlements.has(tenantId, 'autoAssignment')) ? strategy : 'MANUAL_DEPT_HEAD';
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Automatic assignment (called when a ticket is created, and by timers later)
  // ─────────────────────────────────────────────────────────────────────────
  async autoAssignTicket(
    tenantId: string,
    ticketId: string,
    opts: { excludeUserIds?: string[]; queueReason?: string } = {},
  ): Promise<AutoAssignResult> {
    const [ticket, policy] = await Promise.all([
      this.prisma.serviceTicket.findFirst({
        where: { id: ticketId, tenantId, deletedAt: null },
        select: {
          id: true,
          title: true,
          category: true,
          status: true,
          departmentId: true,
          assignedToUserId: true,
          priority: true,
          contractId: true,
          reopenCount: true,
          routingMethod: true,
          routingConfidence: true,
          assignmentHoldReason: true,
          customerAssetId: true,
          raisedForCustomerId: true,
          product: { select: { name: true } },
          customerAsset: { select: { product: { select: { name: true } } } },
        },
      }),
      this.prisma.tenantPolicy.findUnique({ where: { tenantId } }),
    ]);
    if (!ticket || ticket.assignedToUserId || FINAL_STATUSES.includes(ticket.status)) {
      return { outcome: 'SKIPPED', reason: 'Ticket missing, already assigned or closed' };
    }

    // 1. Department: routing result, else the company's default department
    let departmentId = ticket.departmentId;
    let routingMethod = ticket.routingMethod;
    let routingConfidence = ticket.routingConfidence;
    if (!departmentId && policy?.defaultDepartmentId) {
      departmentId = policy.defaultDepartmentId;
      routingMethod = 'DEFAULT';
      routingConfidence = ROUTING_CONFIDENCE.DEFAULT;
      await this.prisma.serviceTicket.updateMany({
        where: { id: ticketId, tenantId, departmentId: null },
        data: { departmentId, routingMethod, routingConfidence },
      });
    }
    if (!departmentId) {
      await this.notifyAdminsUnrouted(tenantId, ticketId);
      return { outcome: 'UNROUTED', departmentId: null, reason: 'No department matched and no default department set' };
    }

    // 2. Manual mode: the ticket waits in the department queue for the head
    const strategy = await this.effectiveStrategy(tenantId, policy?.assignmentStrategy);
    if (strategy === 'MANUAL_DEPT_HEAD') {
      await this.notifyDepartmentQueue(tenantId, ticketId, departmentId, opts.queueReason || 'Manual assignment mode');
      return { outcome: 'QUEUED', departmentId, reason: 'Manual assignment mode' };
    }

    // 3. Hybrid: only when the system is sure; otherwise the head decides (with the reason)
    let notifyHead = false;
    if (strategy === 'HYBRID') {
      const decision = decideHybrid(
        { routingConfidence, routingMethod, priority: ticket.priority, contractId: ticket.contractId, reopenCount: ticket.reopenCount },
        policy,
      );
      if (!decision.auto) {
        const holdReason = `Needs your decision: ${decision.holdReasons.join('; ')}`.slice(0, 500);
        await this.holdForHead(tenantId, ticketId, holdReason, ticket.assignmentHoldReason);
        await this.notifyDepartmentQueue(tenantId, ticketId, departmentId, opts.queueReason ? `${opts.queueReason}. ${holdReason}` : holdReason);
        return { outcome: 'QUEUED', departmentId, reason: holdReason };
      }
      notifyHead = decision.notifyHead;
    }

    // 4. Auto (or confident hybrid): pick the best available employee in the department
    const { pick, candidateCount } = await this.findBestAssignee(tenantId, ticket, departmentId, policy, opts.excludeUserIds ?? []);

    if (!pick) {
      const reason =
        candidateCount === 0
          ? 'No available employees in this department'
          : 'Every available employee is at their open-ticket limit';
      await this.notifyDepartmentQueue(tenantId, ticketId, departmentId, opts.queueReason ? `${opts.queueReason}. ${reason}` : reason);
      return { outcome: 'QUEUED', departmentId, reason };
    }

    const note = pick.previous
      ? `Auto-assigned to the technician who served this customer/machine before (${pick.reason})`
      : pick.matchedSkill
        ? `Auto-assigned (skill "${pick.matchedSkill}", ${pick.openTickets} open tickets)`
        : `Auto-assigned to least busy available employee (${pick.openTickets} open tickets)`;
    const ok = await this.applyAssignment({
      tenantId,
      ticketId,
      assigneeId: pick.userId,
      actorUserId: null,
      departmentId,
      note,
      expectedAssigneeId: null,
      mode: 'AUTO',
    });
    if (!ok) return { outcome: 'SKIPPED', reason: 'Ticket was assigned by someone else meanwhile' };
    if (notifyHead) await this.notifyHeadOfCritical(tenantId, ticketId, departmentId, pick.userId);
    return { outcome: 'ASSIGNED', assigneeId: pick.userId, departmentId };
  }

  /** Records why hybrid left the ticket for the head (timeline note only when the reason changes). */
  private async holdForHead(tenantId: string, ticketId: string, reason: string, previous: string | null) {
    if (reason === previous) return;
    await this.prisma.$transaction([
      this.prisma.serviceTicket.updateMany({ where: { id: ticketId, tenantId }, data: { assignmentHoldReason: reason } }),
      this.prisma.ticketTimeline.create({
        data: {
          tenantId,
          ticketId,
          eventType: TicketEventType.NOTE_ADDED,
          actorUserId: null,
          note: `Left for the department head (hybrid assignment). ${reason}.`,
          visibility: 'INTERNAL',
          metadata: { hybridHold: true },
        },
      }),
    ]);
  }

  /** Hybrid, Critical: auto-assigned, but the department head is told straight away. */
  private async notifyHeadOfCritical(tenantId: string, ticketId: string, departmentId: string, assigneeId: string) {
    try {
      const [ticket, dept, tech] = await Promise.all([
        this.prisma.serviceTicket.findFirst({ where: { id: ticketId, tenantId }, select: { ticketNumber: true, title: true } }),
        this.prisma.department.findFirst({
          where: { id: departmentId, tenantId },
          select: { headUserId: true, headUser: { select: { isActive: true, deletedAt: true } } },
        }),
        this.prisma.user.findUnique({ where: { id: assigneeId }, select: { fullName: true } }),
      ]);
      if (!ticket || !dept?.headUserId || !isActiveUser(dept.headUser) || dept.headUserId === assigneeId) return;
      await this.notificationsService.createNotification({
        tenantId,
        userId: dept.headUserId,
        type: 'TICKET_ASSIGNED' as any,
        title: `Critical ${ticket.ticketNumber} auto-assigned`,
        message: `"${ticket.title}" was assigned to ${tech?.fullName ?? 'an employee'} automatically. Reassign it if needed.`,
        link: `/dashboard/tickets/${ticketId}`,
        metadata: { ticketId, departmentId, assigneeId },
      });
    } catch (err) {
      this.logger.warn(`Critical auto-assign notice failed for ticket ${ticketId}: ${err}`);
    }
  }

  /** Best available employee of a department for this ticket (engine rules), excluding some people. */
  async findBestAssignee(
    tenantId: string,
    ticket: {
      id?: string;
      title: string;
      category: string | null;
      customerAssetId?: string | null;
      raisedForCustomerId?: string | null;
      product: { name: string } | null;
      customerAsset: { product: { name: string } | null } | null;
    },
    departmentId: string,
    policy: { maxOpenTicketsPerAgent?: number | null; assignmentStrategy?: string | null; preferPreviousTechnician?: boolean | null } | null,
    excludeUserIds: string[],
  ): Promise<{ pick: RankedAssignee | null; ranked: RankedAssignee[]; candidateCount: number }> {
    const department = await this.prisma.department.findFirst({
      where: { id: departmentId, tenantId, deletedAt: null },
      select: { headUserId: true },
    });
    const exclude = [...excludeUserIds, ...(department?.headUserId ? [department.headUserId] : [])];

    const profiles = await this.prisma.employeeProfile.findMany({
      where: {
        tenantId,
        departmentId,
        isAvailable: true,
        ...(exclude.length > 0 && { userId: { notIn: exclude } }),
        user: {
          isActive: true,
          deletedAt: null,
          memberships: { some: { tenantId, role: { name: SystemRole.SUPPORT_EMPLOYEE } } },
        },
      },
      select: { userId: true, skills: true, maxOpenTickets: true, lastAssignedAt: true },
    });

    const [openTickets, previousUserIds] = await Promise.all([
      countOpenTicketsByUser(this.prisma, tenantId, profiles.map((p) => p.userId)),
      policy?.preferPreviousTechnician === false || profiles.length === 0
        ? Promise.resolve([] as string[])
        : this.previousTechnicians(tenantId, ticket),
    ]);
    const ticketText = [ticket.category, ticket.product?.name, ticket.customerAsset?.product?.name, ticket.title]
      .filter(Boolean)
      .join(' ');

    const ranked = rankAssignees({
      candidates: profiles,
      openTickets,
      defaultCapacity: policy?.maxOpenTicketsPerAgent ?? 10,
      ticketText,
      useSkills: usesSkills(policy?.assignmentStrategy),
      previousUserIds,
    });
    return { pick: ranked[0] ?? null, ranked, candidateCount: profiles.length };
  }

  /** Who served the same machine (first) or the same customer before, most recent first. */
  private async previousTechnicians(
    tenantId: string,
    ticket: { id?: string; customerAssetId?: string | null; raisedForCustomerId?: string | null },
  ): Promise<string[]> {
    const or: any[] = [];
    if (ticket.customerAssetId) or.push({ customerAssetId: ticket.customerAssetId });
    if (ticket.raisedForCustomerId) or.push({ raisedForCustomerId: ticket.raisedForCustomerId });
    if (or.length === 0) return [];
    try {
      const rows = await this.prisma.serviceTicket.findMany({
        where: {
          tenantId,
          deletedAt: null,
          assignedToUserId: { not: null },
          createdAt: { gte: new Date(Date.now() - 365 * 86_400_000) },
          ...(ticket.id && { id: { not: ticket.id } }),
          OR: or,
        },
        orderBy: { createdAt: 'desc' },
        take: 20,
        select: { assignedToUserId: true, customerAssetId: true },
      });
      const sameMachine = rows.filter((r) => ticket.customerAssetId && r.customerAssetId === ticket.customerAssetId);
      const ids = [...sameMachine, ...rows].map((r) => r.assignedToUserId!).filter(Boolean);
      return [...new Set(ids)];
    } catch {
      return [];
    }
  }

  /**
   * Accept timeout in an auto-assignment mode: hand the ticket to the next best available
   * employee, but only if there is one (otherwise it stays with the current person and the
   * caller alerts the department head). Race-safe: does nothing if the assignee accepted or the
   * ticket changed meanwhile.
   */
  async reassignAfterAcceptTimeout(
    tenantId: string,
    ticketId: string,
    currentAssigneeId: string,
    minutes: number,
  ): Promise<{ reassigned: boolean; newAssigneeId?: string }> {
    const [ticket, policy] = await Promise.all([
      this.prisma.serviceTicket.findFirst({
        where: { id: ticketId, tenantId, deletedAt: null },
        select: {
          title: true,
          category: true,
          status: true,
          departmentId: true,
          assignedToUserId: true,
          acceptedAt: true,
          ticketNumber: true,
          customerAssetId: true,
          raisedForCustomerId: true,
          product: { select: { name: true } },
          customerAsset: { select: { product: { select: { name: true } } } },
        },
      }),
      this.prisma.tenantPolicy.findUnique({ where: { tenantId } }),
    ]);
    const strategy = await this.effectiveStrategy(tenantId, policy?.assignmentStrategy);
    if (
      !ticket ||
      strategy === 'MANUAL_DEPT_HEAD' ||
      !ticket.departmentId ||
      ticket.status !== TicketStatus.ASSIGNED ||
      ticket.acceptedAt ||
      ticket.assignedToUserId !== currentAssigneeId
    ) {
      return { reassigned: false };
    }

    const { pick } = await this.findBestAssignee(tenantId, ticket, ticket.departmentId, policy, [currentAssigneeId]);
    if (!pick) return { reassigned: false };

    const ok = await this.applyAssignment({
      tenantId,
      ticketId,
      assigneeId: pick.userId,
      actorUserId: null,
      departmentId: ticket.departmentId,
      note: `Reassigned automatically: not accepted within ${minutes} minutes`,
      expectedAssigneeId: currentAssigneeId,
      expectedStatus: TicketStatus.ASSIGNED,
      mode: 'AUTO',
    });
    if (!ok) return { reassigned: false };

    await this.notificationsService
      .createNotification({
        tenantId,
        userId: currentAssigneeId,
        type: 'TICKET_ASSIGNED' as any,
        title: `${ticket.ticketNumber} was given to someone else`,
        message: `It was not accepted within ${minutes} minutes, so it was reassigned.`,
        link: `/dashboard/tickets/${ticketId}`,
        metadata: { ticketId },
      })
      .catch(() => undefined);
    return { reassigned: true, newAssigneeId: pick.userId };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Manual assignment / reassignment (department head or admin)
  // ─────────────────────────────────────────────────────────────────────────
  async assignManually(
    tenantId: string,
    ticketId: string,
    actorUserId: string,
    dto: { assignedToUserId: string; departmentId?: string; note?: string },
    scope?: TicketAccessScope,
  ): Promise<void> {
    const ticket = await this.prisma.serviceTicket.findFirst({
      where: { id: ticketId, tenantId, deletedAt: null },
      select: { id: true, status: true, assignedToUserId: true, departmentId: true },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    if (FINAL_STATUSES.includes(ticket.status)) {
      throw new BadRequestException(`Cannot assign a ${ticket.status} ticket`);
    }
    if (ticket.assignedToUserId === dto.assignedToUserId) {
      throw new BadRequestException('Ticket is already assigned to this person');
    }
    const isReassign = Boolean(ticket.assignedToUserId);
    if (isReassign && !dto.note?.trim()) {
      throw new BadRequestException('A reason is required when reassigning a ticket');
    }

    if (dto.departmentId) {
      const dept = await this.prisma.department.findFirst({
        where: { id: dto.departmentId, tenantId, deletedAt: null },
        select: { id: true },
      });
      if (!dept) throw new NotFoundException('Department not found in this organization');
    }

    // Department heads may only hand tickets to people in the departments they manage
    const restrictTo = scope?.kind === 'DEPARTMENTS' ? scope.departmentIds : undefined;
    await this.validateAssignee(tenantId, dto.assignedToUserId, restrictTo);

    const ok = await this.applyAssignment({
      tenantId,
      ticketId,
      assigneeId: dto.assignedToUserId,
      actorUserId,
      departmentId: dto.departmentId ?? null,
      note: dto.note?.trim(),
      expectedAssigneeId: ticket.assignedToUserId,
      mode: 'MANUAL',
    });
    if (!ok) {
      throw new ConflictException('This ticket was just assigned by someone else. Refresh and try again.');
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Self-assignment from the department queue ("Take it")
  // ─────────────────────────────────────────────────────────────────────────
  async takeTicket(tenantId: string, ticketId: string, userId: string): Promise<void> {
    const [ticket, policy, profile] = await Promise.all([
      this.prisma.serviceTicket.findFirst({
        where: { id: ticketId, tenantId, deletedAt: null },
        select: { id: true, status: true, assignedToUserId: true, departmentId: true },
      }),
      this.prisma.tenantPolicy.findUnique({ where: { tenantId } }),
      this.prisma.employeeProfile.findFirst({
        where: { tenantId, userId },
        select: { departmentId: true, maxOpenTickets: true },
      }),
    ]);
    if (!ticket) throw new NotFoundException('Ticket not found');
    if (policy && !policy.allowSelfAssign) {
      throw new ForbiddenException('Your organization does not allow taking tickets from the queue');
    }
    if (ticket.assignedToUserId) {
      throw new ConflictException('This ticket has already been taken');
    }
    if (FINAL_STATUSES.includes(ticket.status)) {
      throw new BadRequestException(`Cannot take a ${ticket.status} ticket`);
    }
    if (!profile?.departmentId || profile.departmentId !== ticket.departmentId) {
      throw new ForbiddenException('You can only take tickets from your own department queue');
    }

    const open = (await countOpenTicketsByUser(this.prisma, tenantId, [userId])).get(userId) ?? 0;
    const cap = profile.maxOpenTickets ?? policy?.maxOpenTicketsPerAgent ?? 10;
    if (open >= cap) {
      throw new BadRequestException(`You already have ${open} open tickets (limit ${cap}). Finish some first.`);
    }

    const ok = await this.applyAssignment({
      tenantId,
      ticketId,
      assigneeId: userId,
      actorUserId: userId,
      departmentId: null,
      note: 'Taken from the department queue',
      expectedAssigneeId: null,
      mode: 'SELF',
    });
    if (!ok) throw new ConflictException('This ticket has already been taken');
  }

  /**
   * People the ticket can be handed to by this user: the same rules as validateAssignee (active
   * staff; a department head only sees their own departments), with live workload so the picker
   * can show who is free. Ticket's own department first, then available, then least busy.
   */
  async listAssignees(tenantId: string, ticketId: string, scope?: TicketAccessScope) {
    const [ticket, policy, memberships, departments] = await Promise.all([
      this.prisma.serviceTicket.findFirst({
        where: { id: ticketId, tenantId, deletedAt: null },
        select: { departmentId: true, assignedToUserId: true },
      }),
      this.prisma.tenantPolicy.findUnique({ where: { tenantId }, select: { maxOpenTicketsPerAgent: true } }),
      this.prisma.tenantMembership.findMany({
        where: {
          tenantId,
          role: { name: { in: STAFF_ROLES } },
          user: { isActive: true, deletedAt: null },
        },
        select: {
          role: { select: { name: true } },
          user: {
            select: {
              id: true,
              fullName: true,
              email: true,
              employeeProfile: {
                where: { tenantId },
                select: {
                  departmentId: true,
                  designation: true,
                  skills: true,
                  isAvailable: true,
                  maxOpenTickets: true,
                  department: { select: { name: true } },
                },
              },
            },
          },
        },
      }),
      this.prisma.department.findMany({
        where: { tenantId, deletedAt: null, headUserId: { not: null } },
        select: { id: true, name: true, headUserId: true },
      }),
    ]);
    if (!ticket) throw new NotFoundException('Ticket not found');

    const restrictTo = scope?.kind === 'DEPARTMENTS' ? scope.departmentIds : undefined;
    const openCounts = await countOpenTicketsByUser(this.prisma, tenantId);
    const defaultCap = policy?.maxOpenTicketsPerAgent ?? 10;

    const people = memberships
      .map((m) => {
        const profile = m.user.employeeProfile as any;
        const profileRow = Array.isArray(profile) ? profile[0] : profile;
        const headOf = departments.filter((d) => d.headUserId === m.user.id);
        const departmentIds = [
          ...(profileRow?.departmentId ? [profileRow.departmentId as string] : []),
          ...headOf.map((d) => d.id),
        ];
        const openTickets = openCounts.get(m.user.id) ?? 0;
        const capacity: number = profileRow?.maxOpenTickets ?? defaultCap;
        return {
          userId: m.user.id,
          fullName: m.user.fullName,
          email: m.user.email,
          role: m.role.name,
          designation: profileRow?.designation ?? null,
          departmentId: profileRow?.departmentId ?? headOf[0]?.id ?? null,
          departmentName: profileRow?.department?.name ?? headOf[0]?.name ?? null,
          isDepartmentHead: headOf.length > 0,
          skills: (profileRow?.skills as string[]) ?? [],
          isAvailable: profileRow?.isAvailable ?? true,
          openTickets,
          capacity,
          atCapacity: openTickets >= capacity,
          isCurrentAssignee: ticket.assignedToUserId === m.user.id,
          inTicketDepartment: Boolean(ticket.departmentId && departmentIds.includes(ticket.departmentId)),
          departmentIds,
        };
      })
      .filter((p) => !restrictTo || p.departmentIds.some((id) => restrictTo.includes(id)));

    people.sort(
      (a, b) =>
        Number(b.inTicketDepartment) - Number(a.inTicketDepartment) ||
        Number(b.isAvailable && !b.atCapacity) - Number(a.isAvailable && !a.atCapacity) ||
        a.openTickets - b.openTickets ||
        a.fullName.localeCompare(b.fullName),
    );
    return people.map(({ departmentIds: _ids, ...rest }) => rest);
  }

  /** Ensures an assignee is an active staff member of this tenant (and, if given, of these departments). */
  async validateAssignee(tenantId: string, userId: string, restrictToDepartmentIds?: string[]) {
    const membership = await this.prisma.tenantMembership.findUnique({
      where: { uq_membership_tenant_user: { tenantId, userId } },
      select: {
        role: { select: { name: true } },
        user: { select: { isActive: true, deletedAt: true } },
      },
    });
    if (!membership || !membership.user.isActive || membership.user.deletedAt) {
      throw new NotFoundException('Assignee is not an active member of this organization');
    }
    if (!STAFF_ROLES.includes(membership.role.name)) {
      throw new BadRequestException('Tickets can only be assigned to staff members');
    }

    if (restrictToDepartmentIds) {
      const [profile, headed] = await Promise.all([
        this.prisma.employeeProfile.findFirst({ where: { tenantId, userId }, select: { departmentId: true } }),
        this.prisma.department.count({
          where: { tenantId, headUserId: userId, id: { in: restrictToDepartmentIds }, deletedAt: null },
        }),
      ]);
      const inDept = profile?.departmentId ? restrictToDepartmentIds.includes(profile.departmentId) : false;
      if (!inDept && headed === 0) {
        throw new ForbiddenException('You can only assign tickets to members of your department');
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Core: race-safe assignee change + history + notification
  // ─────────────────────────────────────────────────────────────────────────
  /**
   * Changes the assignee only if it is still `expectedAssigneeId` (optimistic concurrency), so a
   * department head and the engine (or two employees) can never both win. Returns false if the
   * ticket changed in the meantime.
   */
  private async applyAssignment(p: {
    tenantId: string;
    ticketId: string;
    assigneeId: string;
    actorUserId: string | null;
    departmentId: string | null;
    note?: string;
    expectedAssigneeId: string | null;
    /** Only change the assignee if the ticket is still in this status (e.g. not accepted yet) */
    expectedStatus?: TicketStatus;
    mode: AssignmentMode;
  }): Promise<boolean> {
    const now = new Date();
    let wasUnassigned = false;

    const changed = await this.prisma.$transaction(async (tx) => {
      const ticket = await tx.serviceTicket.findFirst({
        where: { id: p.ticketId, tenantId: p.tenantId, deletedAt: null },
        select: { status: true, departmentId: true, assignedToUserId: true },
      });
      if (!ticket) return false;
      wasUnassigned = !ticket.assignedToUserId;

      // A newly assigned person must accept the ticket again
      const newStatus: TicketStatus = ['OPEN', 'ASSIGNED', 'IN_PROGRESS'].includes(ticket.status)
        ? TicketStatus.ASSIGNED
        : ticket.status;

      const res = await tx.serviceTicket.updateMany({
        where: {
          id: p.ticketId,
          tenantId: p.tenantId,
          deletedAt: null,
          assignedToUserId: p.expectedAssigneeId,
          status: p.expectedStatus ?? { notIn: FINAL_STATUSES },
        },
        data: {
          assignedToUserId: p.assigneeId,
          departmentId: p.departmentId ?? ticket.departmentId,
          status: newStatus,
          assignedAt: now,
          acceptedAt: null,
          // New assignment: the accept timer and queue reminders start over
          acceptEscalatedAt: null,
          queueRemindedAt: null,
          assignmentHoldReason: null,
        },
      });
      if (res.count === 0) return false;

      if (ticket.assignedToUserId) {
        await tx.ticketAssignment.updateMany({
          where: { ticketId: p.ticketId, isActive: true },
          data: { isActive: false, unassignedAt: now },
        });
        await tx.employeeProfile.updateMany({
          where: { userId: ticket.assignedToUserId, tenantId: p.tenantId, activeTicketsCount: { gt: 0 } },
          data: { activeTicketsCount: { decrement: 1 } },
        });
      }

      await tx.ticketAssignment.create({
        data: {
          tenantId: p.tenantId,
          ticketId: p.ticketId,
          assignedToUserId: p.assigneeId,
          assignedByUserId: p.actorUserId,
          departmentId: p.departmentId ?? ticket.departmentId,
          isActive: true,
        },
      });
      await tx.employeeProfile.updateMany({
        where: { userId: p.assigneeId, tenantId: p.tenantId },
        data: { activeTicketsCount: { increment: 1 }, lastAssignedAt: now },
      });
      await tx.ticketTimeline.create({
        data: {
          tenantId: p.tenantId,
          ticketId: p.ticketId,
          eventType: ticket.assignedToUserId ? TicketEventType.REASSIGNED : TicketEventType.ASSIGNED,
          actorUserId: p.actorUserId,
          previousStatus: ticket.status,
          newStatus,
          note: p.note,
          visibility: 'INTERNAL',
          metadata: {
            mode: p.mode,
            assignedToUserId: p.assigneeId,
            previousAssigneeId: ticket.assignedToUserId,
          },
        },
      });
      return true;
    });

    if (changed) {
      await this.notifyAssignee(p.tenantId, p.ticketId, p.assigneeId, p.actorUserId).catch((err) =>
        this.logger.warn(`Assignment notification failed for ticket ${p.ticketId}: ${err}`),
      );
      // Customers hear who is handling their ticket the first time it gets an owner
      if (wasUnassigned) {
        await this.notifyCustomerAssigned(p.tenantId, p.ticketId, p.assigneeId).catch((err) =>
          this.logger.warn(`Customer assignment email failed for ticket ${p.ticketId}: ${err}`),
        );
      }
    }
    return changed;
  }

  private async notifyCustomerAssigned(tenantId: string, ticketId: string, assigneeId: string) {
    const [ticket, engineer] = await Promise.all([
      this.prisma.serviceTicket.findFirst({
        where: { id: ticketId, tenantId },
        select: { id: true, ticketNumber: true, title: true, raisedForCustomer: { select: { email: true } } },
      }),
      this.prisma.user.findUnique({ where: { id: assigneeId }, select: { fullName: true } }),
    ]);
    const customerEmail = ticket?.raisedForCustomer?.email;
    if (!ticket || !customerEmail || !engineer) return;
    await this.notificationsService.dispatchCustomerAssigned({
      tenantId,
      ticket,
      engineerName: engineer.fullName,
      customerEmail,
    });
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Unassigning: employee returns a ticket, or a ticket moves to another department
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Removes the current owner (race-safe) and puts the ticket back in its department queue
   * as OPEN. Returns false if the owner changed meanwhile.
   */
  private async clearAssignment(p: {
    tenantId: string;
    ticketId: string;
    actorUserId: string;
    expectedAssigneeId: string;
    note: string;
    departmentId?: string;
  }): Promise<boolean> {
    const now = new Date();
    return this.prisma.$transaction(async (tx) => {
      const ticket = await tx.serviceTicket.findFirst({
        where: { id: p.ticketId, tenantId: p.tenantId, deletedAt: null },
        select: { status: true },
      });
      if (!ticket) return false;
      const newStatus: TicketStatus = ['ASSIGNED', 'IN_PROGRESS'].includes(ticket.status)
        ? TicketStatus.OPEN
        : ticket.status;

      const res = await tx.serviceTicket.updateMany({
        where: {
          id: p.ticketId,
          tenantId: p.tenantId,
          assignedToUserId: p.expectedAssigneeId,
          status: { notIn: FINAL_STATUSES },
        },
        data: {
          assignedToUserId: null,
          status: newStatus,
          acceptedAt: null,
          assignedAt: null,
          acceptEscalatedAt: null,
          queuedAt: now,
          queueRemindedAt: null,
          ...(p.departmentId && { departmentId: p.departmentId }),
        },
      });
      if (res.count === 0) return false;

      await tx.ticketAssignment.updateMany({
        where: { ticketId: p.ticketId, isActive: true },
        data: { isActive: false, unassignedAt: now },
      });
      await tx.employeeProfile.updateMany({
        where: { userId: p.expectedAssigneeId, tenantId: p.tenantId, activeTicketsCount: { gt: 0 } },
        data: { activeTicketsCount: { decrement: 1 } },
      });
      await tx.ticketTimeline.create({
        data: {
          tenantId: p.tenantId,
          ticketId: p.ticketId,
          eventType: TicketEventType.REASSIGNED,
          actorUserId: p.actorUserId,
          previousStatus: ticket.status,
          newStatus,
          note: p.note,
          visibility: 'INTERNAL',
          metadata: { unassigned: p.expectedAssigneeId, ...(p.departmentId && { movedToDepartmentId: p.departmentId }) },
        },
      });
      return true;
    });
  }

  /**
   * The assignee hands a ticket back (e.g. needs a different skill). It returns to the department
   * queue: auto mode immediately offers it to someone else, manual mode alerts the head.
   */
  async releaseTicket(tenantId: string, ticketId: string, userId: string, reason: string): Promise<AutoAssignResult> {
    const ticket = await this.prisma.serviceTicket.findFirst({
      where: { id: ticketId, tenantId, deletedAt: null },
      select: { assignedToUserId: true, status: true, departmentId: true },
    });
    if (!ticket) throw new NotFoundException('Ticket not found');
    if (ticket.assignedToUserId !== userId) {
      throw new ForbiddenException('Only the person this ticket is assigned to can return it');
    }
    if (!['ASSIGNED', 'IN_PROGRESS'].includes(ticket.status)) {
      throw new BadRequestException(`A ${ticket.status} ticket cannot be returned to the queue`);
    }
    if (!reason?.trim()) throw new BadRequestException('Say why you are returning this ticket');

    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { fullName: true } });
    const ok = await this.clearAssignment({
      tenantId,
      ticketId,
      actorUserId: userId,
      expectedAssigneeId: userId,
      note: `Returned to the queue: ${reason.trim()}`,
    });
    if (!ok) throw new ConflictException('This ticket changed meanwhile. Refresh and try again.');

    // Offer it to someone else (never straight back to the person who returned it)
    return this.autoAssignTicket(tenantId, ticketId, {
      excludeUserIds: [userId],
      queueReason: `Returned by ${user?.fullName || 'the assignee'}: ${reason.trim()}`,
    });
  }

  /**
   * Moves a ticket to another department (triage). If its current owner does not belong to the
   * new department, the ticket goes back to that department's queue.
   */
  async moveToDepartment(
    tenantId: string,
    ticketId: string,
    actorUserId: string,
    departmentId: string,
    reason?: string,
  ): Promise<{ moved: boolean; requeued: boolean }> {
    const [ticket, dept] = await Promise.all([
      this.prisma.serviceTicket.findFirst({
        where: { id: ticketId, tenantId, deletedAt: null },
        select: { departmentId: true, assignedToUserId: true, status: true, routingMethod: true, title: true, description: true },
      }),
      this.prisma.department.findFirst({ where: { id: departmentId, tenantId, deletedAt: null }, select: { id: true, name: true, isActive: true } }),
    ]);
    if (!ticket) throw new NotFoundException('Ticket not found');
    if (!dept) throw new NotFoundException('Department not found in this organization');
    if (dept.isActive === false) throw new BadRequestException(`The ${dept.name} department is switched off. Pick an active department.`);
    if (FINAL_STATUSES.includes(ticket.status)) throw new BadRequestException(`Cannot move a ${ticket.status} ticket`);
    if (ticket.departmentId === departmentId) return { moved: false, requeued: false };

    const note = `Moved to ${dept.name}${reason?.trim() ? `: ${reason.trim()}` : ''}`;
    let ownerStays = false;
    if (ticket.assignedToUserId) {
      const owner = await this.prisma.employeeProfile.findFirst({
        where: { tenantId, userId: ticket.assignedToUserId },
        select: { departmentId: true },
      });
      ownerStays = owner?.departmentId === departmentId;
    }

    if (ticket.assignedToUserId && !ownerStays) {
      const ok = await this.clearAssignment({
        tenantId,
        ticketId,
        actorUserId,
        expectedAssigneeId: ticket.assignedToUserId,
        note,
        departmentId,
      });
      if (!ok) throw new ConflictException('This ticket changed meanwhile. Refresh and try again.');
    } else {
      await this.prisma.$transaction([
        this.prisma.serviceTicket.updateMany({ where: { id: ticketId, tenantId }, data: { departmentId } }),
        this.prisma.ticketTimeline.create({
          data: {
            tenantId,
            ticketId,
            eventType: TicketEventType.NOTE_ADDED,
            actorUserId,
            note,
            visibility: 'INTERNAL',
            metadata: { movedFromDepartmentId: ticket.departmentId, movedToDepartmentId: departmentId },
          },
        }),
      ]);
    }

    // Learning from corrections: an automatically routed ticket was moved by a person
    if (ticket.routingMethod && ticket.routingMethod !== 'STAFF') {
      await this.prisma.routingCorrection
        .createMany({
          data: [
            {
              tenantId,
              ticketId,
              fromDepartmentId: ticket.departmentId,
              toDepartmentId: departmentId,
              fromMethod: ticket.routingMethod,
              text: `${ticket.title}
${ticket.description ?? ''}`.slice(0, 1200),
              actorUserId,
            },
          ],
          skipDuplicates: true,
        })
        .catch((err: unknown) => this.logger.warn(`Could not record routing correction for ${ticketId}: ${err}`));
    }

    // A person chose this department: hybrid trusts it fully
    await this.prisma.serviceTicket.updateMany({
      where: { id: ticketId, tenantId },
      data: { routingMethod: 'STAFF', routingConfidence: ROUTING_CONFIDENCE.STAFF, assignmentHoldReason: null },
    });

    const requeued = !ticket.assignedToUserId || !ownerStays;
    if (requeued) {
      await this.autoAssignTicket(tenantId, ticketId, { queueReason: note }).catch((err) =>
        this.logger.warn(`Routing after department move failed for ${ticketId}: ${err}`),
      );
    }
    return { moved: true, requeued };
  }

  private async notifyAssignee(tenantId: string, ticketId: string, userId: string, actorUserId: string | null) {
    const [ticket, tech] = await Promise.all([
      this.prisma.serviceTicket.findFirst({
        where: { id: ticketId, tenantId },
        select: {
          id: true,
          ticketNumber: true,
          title: true,
          priority: true,
          raisedForCustomer: { select: { companyName: true } },
          customerAsset: {
            select: { serialNumber: true, product: { select: { name: true, modelNumber: true } } },
          },
        },
      }),
      this.prisma.user.findUnique({
        where: { id: userId },
        select: { id: true, fullName: true, email: true, phoneNumber: true },
      }),
    ]);
    if (!ticket || !tech) return;
    await this.notificationsService.dispatchTicketAssigned({
      tenantId,
      ticket: ticket as any,
      technician: { id: tech.id, fullName: tech.fullName, email: tech.email, phone: tech.phoneNumber },
      assignedByUserId: actorUserId || undefined,
    });
  }

  /** Tells the department head(s) that a ticket is waiting in their queue. */
  private async notifyDepartmentQueue(tenantId: string, ticketId: string, departmentId: string, reason: string) {
    try {
      const [ticket, dept] = await Promise.all([
        this.prisma.serviceTicket.findFirst({ where: { id: ticketId, tenantId }, select: { ticketNumber: true, title: true } }),
        this.prisma.department.findFirst({
          where: { id: departmentId, tenantId },
          select: { name: true, headUserId: true, headUser: { select: { isActive: true, deletedAt: true } } },
        }),
      ]);
      // No head, or the head was switched off or removed: the admins pick it up instead
      if (!ticket || !dept?.headUserId || !isActiveUser(dept.headUser)) {
        await this.notifyAdminsUnrouted(tenantId, ticketId);
        return;
      }
      const title = `${ticket.ticketNumber} waiting in ${dept.name} queue`;
      const message = `"${ticket.title}" needs an assignee. ${reason}.`;
      await this.notificationsService.createNotification({
        tenantId,
        userId: dept.headUserId,
        type: 'TICKET_CREATED' as any,
        title,
        message,
        link: `/dashboard/tickets/${ticketId}`,
        metadata: { ticketId, departmentId, reason },
      });
      await this.notificationsService
        .emailStaff({ tenantId, userId: dept.headUserId, subject: title, message, ticketId })
        .catch((err) => this.logger.warn(`Queue email failed for ticket ${ticketId}: ${err}`));
    } catch (err) {
      this.logger.warn(`Queue notification failed for ticket ${ticketId}: ${err}`);
    }
  }

  /** Tickets with no department (and no default) go to the client admins to route. */
  private async notifyAdminsUnrouted(tenantId: string, ticketId: string) {
    try {
      const [ticket, admins] = await Promise.all([
        this.prisma.serviceTicket.findFirst({ where: { id: ticketId, tenantId }, select: { ticketNumber: true, title: true } }),
        this.prisma.tenantMembership.findMany({
          where: { tenantId, role: { name: SystemRole.CLIENT_ADMIN } },
          select: { userId: true },
        }),
      ]);
      if (!ticket) return;
      for (const admin of admins) {
        const title = `${ticket.ticketNumber} needs a department`;
        const message = `"${ticket.title}" could not be routed. Pick a department on the ticket, or set a default department in Settings.`;
        await this.notificationsService.createNotification({
          tenantId,
          userId: admin.userId,
          type: 'TICKET_CREATED' as any,
          title,
          message,
          link: `/dashboard/tickets/${ticketId}`,
          metadata: { ticketId },
        });
        await this.notificationsService
          .emailStaff({ tenantId, userId: admin.userId, subject: title, message, ticketId })
          .catch((err) => this.logger.warn(`Unrouted email failed for ticket ${ticketId}: ${err}`));
      }
    } catch (err) {
      this.logger.warn(`Unrouted notification failed for ticket ${ticketId}: ${err}`);
    }
  }
}
