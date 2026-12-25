import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { SystemRole } from '@kalpak/types';
import { PrismaService } from '../../core/database/prisma.service';
import { TicketAssignmentService } from './ticket-assignment.service';
import { classifyTicket, loadRoutingData, Priority, rankDepartments, ROUTING_CONFIDENCE, ROUTING_METHOD_LABEL, RoutingMethod } from './ticket-classifier';
import { AI_ROUTING_BELOW, AiRoutingService, AiRoutingSuggestion, combineWithAi } from './ai-routing';
import { suggestKeywords } from './routing-learning';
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
    @Optional() private readonly aiRouting?: AiRoutingService,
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
        preferPreviousTechnician: policy?.preferPreviousTechnician ?? true,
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
    const ai = this.aiRouting ? await this.aiRouting.status(tenantId) : null;
    return {
      ...summary,
      ai: ai ?? { enabled: false, trust: false, reason: 'not available' },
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
    const { departments, products, priorityWords } = await loadRoutingData(this.prisma as any, tenantId);
    const c = classifyTicket({ title: text, description: '' }, departments, products, priorityWords);

    // Same decisions as ticket creation: classifier (if on) → default department → nobody
    let departmentId: string | null = null;
    let departmentSource: 'MATCHED' | 'AI' | 'DEFAULT' | 'NONE' = 'NONE';
    let reason: string | null = null;
    let method: RoutingMethod | null = null;
    let confidence = 0;
    if (summary.autoRouting && c.departmentId) {
      departmentId = c.departmentId;
      departmentSource = 'MATCHED';
      reason = c.reason;
      method = c.method;
      confidence = c.confidence;
    }

    // AI fallback, exactly as at ticket creation (only when the rules are unsure)
    let ai: { suggestion: AiRoutingSuggestion | null; note: string | null; error: string | null } | null = null;
    if (summary.autoRouting && this.aiRouting && confidence < AI_ROUTING_BELOW) {
      const r = await this.aiRouting.suggest(tenantId, text, departments, products);
      if (r.suggestion) {
        const combined = combineWithAi({ departmentId, method, confidence }, r.suggestion, r.trust);
        if (combined.departmentId !== departmentId) departmentSource = 'AI';
        departmentId = combined.departmentId;
        method = combined.method as RoutingMethod;
        confidence = combined.confidence ?? 0;
        if (departmentSource === 'AI') reason = r.suggestion.reason;
        ai = { suggestion: r.suggestion, note: combined.note, error: null };
      } else if (r.attempted) {
        ai = { suggestion: null, note: null, error: r.error };
      }
    }

    if (!departmentId && summary.defaultDepartmentId && departments.some((d) => d.id === summary.defaultDepartmentId)) {
      departmentId = summary.defaultDepartmentId;
      departmentSource = 'DEFAULT';
      reason = summary.autoRouting ? 'nothing matched, so the default department is used' : 'automatic routing is off, so the default department is used';
      method = 'DEFAULT';
      confidence = ROUTING_CONFIDENCE.DEFAULT;
    }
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
      ai,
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

  // ─────────────────────────────────────────────────────────────────────────
  // Suggestions for the department head on one ticket (hybrid "needs your decision")
  // ─────────────────────────────────────────────────────────────────────────
  async ticketSuggestions(tenantId: string, ticketId: string) {
    const [ticket, policy] = await Promise.all([
      this.prisma.serviceTicket.findFirst({
        where: { id: ticketId, tenantId, deletedAt: null },
        select: {
          id: true,
          title: true,
          description: true,
          category: true,
          status: true,
          departmentId: true,
          assignedToUserId: true,
          routingMethod: true,
          routingConfidence: true,
          assignmentHoldReason: true,
          aiRoutingSuggestion: true,
          customerAssetId: true,
          raisedForCustomerId: true,
          productId: true,
          department: { select: { name: true } },
          product: { select: { name: true } },
          customerAsset: { select: { productId: true, product: { select: { name: true } } } },
        },
      }),
      this.prisma.tenantPolicy.findUnique({ where: { tenantId } }),
    ]);
    if (!ticket) throw new NotFoundException('Ticket not found');

    const { departments, products } = await loadRoutingData(this.prisma as any, tenantId);
    const productId = ticket.productId ?? ticket.customerAsset?.productId ?? null;
    const otherDepartments = rankDepartments(
      { title: ticket.title, description: ticket.description, productId },
      departments,
      products,
    )
      .filter((d) => d.departmentId !== ticket.departmentId)
      .slice(0, 3)
      .map((d) => ({ id: d.departmentId, name: d.departmentName, confidence: d.confidence, reason: d.reason }));

    const ai = ticket.aiRoutingSuggestion as unknown as (AiRoutingSuggestion & { used?: boolean }) | null;
    const aiOther =
      ai && ai.departmentId !== ticket.departmentId && departments.some((d) => d.id === ai.departmentId)
        ? { id: ai.departmentId, name: ai.departmentName, reason: ai.reason, language: ai.language, provider: ai.provider }
        : null;

    // Technicians: always rank by skills, then continuity and load (suggestions, not a decision)
    let technicians: Array<{ userId: string; name: string; reason: string; openTickets: number; previous: boolean }> = [];
    if (ticket.departmentId && !['CLOSED', 'CANCELLED'].includes(ticket.status)) {
      const { ranked } = await this.assignment.findBestAssignee(
        tenantId,
        ticket,
        ticket.departmentId,
        { ...(policy ?? {}), assignmentStrategy: 'AUTO_SKILLS' },
        ticket.assignedToUserId ? [ticket.assignedToUserId] : [],
      );
      const top = ranked.slice(0, 3);
      const users = top.length
        ? await this.prisma.user.findMany({ where: { id: { in: top.map((t) => t.userId) } }, select: { id: true, fullName: true } })
        : [];
      technicians = top.map((t) => ({
        userId: t.userId,
        name: users.find((u) => u.id === t.userId)?.fullName ?? 'Employee',
        reason: t.reason,
        openTickets: t.openTickets,
        previous: Boolean(t.previous),
      }));
    }

    const method = ticket.routingMethod as RoutingMethod | null;
    return {
      department: ticket.departmentId ? { id: ticket.departmentId, name: ticket.department?.name ?? null } : null,
      routing: {
        method,
        methodLabel: method ? ROUTING_METHOD_LABEL[method] ?? null : null,
        confidence: ticket.routingConfidence,
      },
      holdReason: ticket.assignmentHoldReason,
      technicians,
      otherDepartments,
      ai: aiOther,
    };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Learning from corrections: keyword suggestions for admins
  // ─────────────────────────────────────────────────────────────────────────
  async keywordSuggestions(tenantId: string) {
    const [corrections, departments, policy] = await Promise.all([
      this.prisma.routingCorrection.findMany({
        where: { tenantId, createdAt: { gte: new Date(Date.now() - 180 * 86_400_000) } },
        select: { toDepartmentId: true, text: true },
        take: 2000,
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.department.findMany({
        where: { tenantId, isActive: true, deletedAt: null },
        select: { id: true, name: true, routingKeywords: true },
      }),
      this.prisma.tenantPolicy.findUnique({ where: { tenantId }, select: { dismissedKeywordSuggestions: true } }),
    ]);
    return {
      corrections: corrections.length,
      suggestions: suggestKeywords(corrections, departments, policy?.dismissedKeywordSuggestions ?? []),
    };
  }

  async acceptKeyword(tenantId: string, departmentId: string, keyword: string) {
    const word = keyword.trim().toLowerCase();
    if (!word) throw new BadRequestException('Keyword is empty');
    const dept = await this.prisma.department.findFirst({
      where: { id: departmentId, tenantId, deletedAt: null },
      select: { id: true, routingKeywords: true },
    });
    if (!dept) throw new NotFoundException('Department not found');
    if (!(dept.routingKeywords ?? []).some((k) => k.trim().toLowerCase() === word)) {
      await this.prisma.department.update({ where: { id: dept.id }, data: { routingKeywords: [...(dept.routingKeywords ?? []), word] } });
    }
    return { added: true };
  }

  async dismissKeyword(tenantId: string, departmentId: string, keyword: string) {
    const key = `${departmentId}:${keyword.trim().toLowerCase()}`;
    const policy = await this.prisma.tenantPolicy.findUnique({ where: { tenantId }, select: { dismissedKeywordSuggestions: true } });
    if (!policy) throw new NotFoundException('Company settings not found');
    if (!policy.dismissedKeywordSuggestions.includes(key)) {
      await this.prisma.tenantPolicy.update({
        where: { tenantId },
        data: { dismissedKeywordSuggestions: [...policy.dismissedKeywordSuggestions, key].slice(-500) },
      });
    }
    return { dismissed: true };
  }
}
