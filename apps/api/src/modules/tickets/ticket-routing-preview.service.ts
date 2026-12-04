import { Injectable } from '@nestjs/common';
import { SystemRole } from '@kalpak/types';
import { PrismaService } from '../../core/database/prisma.service';
import { TicketAssignmentService } from './ticket-assignment.service';
import { classifyTicket, loadRoutingData, Priority, ROUTING_CONFIDENCE, ROUTING_METHOD_LABEL, RoutingMethod } from './ticket-classifier';
import { criticalModeOf, decideHybrid, DEFAULT_HYBRID_MIN_CONFIDENCE } from './hybrid-assignment';
import { escalationDelaysMs, slaHoursFor } from './ticket-sla';

const PRIORITIES: Priority[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
const HOUR = 3_600_000;
/** Escalation switched off is reported as null hours. */
const hoursOrNull = (ms: number) => (Number.isFinite(ms) && ms < 10 * 365 * 24 * HOUR ? Math.round((ms / HOUR) * 10) / 10 : null);

/**
 * Read-only view of how this company's tickets are routed and assigned, and a dry run of the
 * real classifier and assignment engine on a sample text. Nothing is saved.
 */
@Injectable()
export class TicketRoutingPreviewService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly assignment: TicketAssignmentService,
  ) {}

  private async policySummary(tenantId: string) {
    const policy = await this.prisma.tenantPolicy.findUnique({ where: { tenantId } });
    const configured = policy?.assignmentStrategy ?? 'MANUAL_DEPT_HEAD';
    const effective = await this.assignment.effectiveStrategy(tenantId, configured);
    return {
      policy,
      summary: {
        autoRouting: policy?.autoRouting ?? true,
        configuredStrategy: configured,
        strategy: effective,
        /** Auto mode chosen but the plan does not include automatic assignment */
        autoAssignmentBlockedByPlan: configured !== effective,
        maxOpenTicketsPerAgent: policy?.maxOpenTicketsPerAgent ?? 10,
        acceptTimeoutMinutes: policy?.acceptTimeoutMinutes ?? 120,
        defaultDepartmentId: policy?.defaultDepartmentId ?? null,
        escalationEnabled: policy?.escalationEnabled ?? true,
        hybrid: {
          minConfidence: policy?.hybridMinConfidence ?? DEFAULT_HYBRID_MIN_CONFIDENCE,
          criticalMode: criticalModeOf(policy),
          holdContract: policy?.hybridHoldContract ?? false,
          holdReopened: policy?.hybridHoldReopened ?? true,
        },
        deadlines: PRIORITIES.map((p) => {
          const hours = slaHoursFor(policy as any, p);
          const d = escalationDelaysMs(hours, policy as any);
          return { priority: p, hours, headAfterHours: hoursOrNull(d.head), adminsAfterHours: hoursOrNull(d.admins) };
        }),
      },
    };
  }

  async overview(tenantId: string) {
    const [{ summary }, departments, products, staff] = await Promise.all([
      this.policySummary(tenantId),
      this.prisma.department.findMany({
        where: { tenantId, isActive: true, deletedAt: null },
        select: { id: true, name: true, code: true, routingKeywords: true, headUser: { select: { fullName: true } } },
        orderBy: { name: 'asc' },
      }),
      this.prisma.product.findMany({
        where: { tenantId, deletedAt: null, departmentId: { not: null } },
        select: { name: true, modelNumber: true, departmentId: true },
        take: 2000,
      }),
      this.prisma.employeeProfile.findMany({
        where: {
          tenantId,
          departmentId: { not: null },
          user: {
            isActive: true,
            deletedAt: null,
            memberships: { some: { tenantId, role: { name: SystemRole.SUPPORT_EMPLOYEE } } },
          },
        },
        select: { departmentId: true, isAvailable: true },
      }),
    ]);

    const defaultDept = departments.find((d) => d.id === summary.defaultDepartmentId);
    return {
      ...summary,
      defaultDepartmentName: defaultDept?.name ?? null,
      departments: departments.map((d) => {
        const people = staff.filter((s) => s.departmentId === d.id);
        return {
          id: d.id,
          name: d.name,
          code: d.code,
          headName: d.headUser?.fullName ?? null,
          keywords: d.routingKeywords ?? [],
          products: products
            .filter((p) => p.departmentId === d.id)
            .map((p) => ({ name: p.name, modelNumber: p.modelNumber })),
          technicians: people.length,
          availableTechnicians: people.filter((s) => s.isAvailable).length,
        };
      }),
    };
  }

  async preview(tenantId: string, text: string) {
    const { policy, summary } = await this.policySummary(tenantId);
    const { departments, products } = await loadRoutingData(this.prisma as any, tenantId);
    const c = classifyTicket({ title: text, description: '' }, departments, products);

    // Same decisions as ticket creation: classifier (if on) → default department → nobody
    let departmentId: string | null = null;
    let departmentSource: 'MATCHED' | 'DEFAULT' | 'NONE' = 'NONE';
    let reason: string | null = null;
    let method: RoutingMethod | null = null;
    if (summary.autoRouting && c.departmentId) {
      departmentId = c.departmentId;
      departmentSource = 'MATCHED';
      reason = c.reason;
      method = c.method;
    } else if (summary.defaultDepartmentId && departments.some((d) => d.id === summary.defaultDepartmentId)) {
      departmentId = summary.defaultDepartmentId;
      departmentSource = 'DEFAULT';
      reason = summary.autoRouting ? 'nothing matched, so the default department is used' : 'automatic routing is off, so the default department is used';
      method = 'DEFAULT';
    }
    const confidence = method ? ROUTING_CONFIDENCE[method] : 0;
    const departmentName = departments.find((d) => d.id === departmentId)?.name ?? null;

    const priority: Priority = summary.autoRouting && c.priorityReason ? c.priority : 'MEDIUM';
    const priorityReason = summary.autoRouting && c.priorityReason ? `customer wrote ${c.priorityReason}` : 'no urgent or low-priority words, so Medium';
    const deadline = summary.deadlines.find((d) => d.priority === priority)!;

    let assignee: { name: string; matchedSkill: string | null; openTickets: number } | null = null;
    let assignmentNote: string;
    /** AUTO = system assigns, HEAD = department head decides, NONE = admins must route */
    let decision: 'AUTO' | 'HEAD' | 'NONE' = 'HEAD';
    const hybrid =
      summary.strategy === 'HYBRID'
        ? decideHybrid({ routingConfidence: confidence, routingMethod: method, priority, contractId: null, reopenCount: 0 }, policy)
        : null;
    if (!departmentId) {
      decision = 'NONE';
      assignmentNote = 'No department: company admins would be alerted to route it by hand.';
    } else if (hybrid && !hybrid.auto) {
      assignmentNote = `Hybrid: the department head decides — ${hybrid.holdReasons.join('; ')}.`;
    } else if (summary.strategy === 'MANUAL_DEPT_HEAD') {
      assignmentNote = summary.autoAssignmentBlockedByPlan
        ? 'Your plan does not include automatic assignment, so it waits in the department queue for the head.'
        : 'Manual mode: it waits in the department queue for the head to assign.';
    } else {
      const { pick, candidateCount } = await this.assignment.findBestAssignee(
        tenantId,
        { title: text, category: c.category, product: null, customerAsset: null },
        departmentId,
        policy,
        [],
      );
      if (pick) {
        decision = 'AUTO';
        const user = await this.prisma.user.findUnique({ where: { id: pick.userId }, select: { fullName: true } });
        assignee = { name: user?.fullName ?? 'Employee', matchedSkill: pick.matchedSkill, openTickets: pick.openTickets };
        assignmentNote = pick.matchedSkill
          ? `Skill "${pick.matchedSkill}" matches and they have the fewest open tickets (${pick.openTickets}).`
          : `Least busy available technician (${pick.openTickets} open tickets).`;
        if (hybrid?.notifyHead) assignmentNote += ' Critical: the department head is told as well.';
      } else {
        assignmentNote =
          candidateCount === 0
            ? 'No available technicians in this department, so it waits in the queue.'
            : 'Every available technician is at their open-ticket limit, so it waits in the queue.';
      }
    }

    return {
      department: departmentId ? { id: departmentId, name: departmentName } : null,
      departmentSource,
      reason,
      matched: c.matched,
      method,
      methodLabel: method ? ROUTING_METHOD_LABEL[method] : null,
      confidence,
      decision,
      category: c.category,
      priority,
      priorityReason,
      deadlineHours: deadline.hours,
      headAfterHours: deadline.headAfterHours,
      adminsAfterHours: deadline.adminsAfterHours,
      strategy: summary.strategy,
      assignee,
      assignmentNote,
    };
  }
}
