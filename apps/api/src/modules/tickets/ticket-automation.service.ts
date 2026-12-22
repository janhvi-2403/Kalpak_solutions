import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { hostname } from 'os';
import { TicketEventType, TicketStatus } from '@kalpak/database';
import { SystemRole } from '@kalpak/types';
import { EntitlementsService } from '../../core/entitlements/entitlements.service';
import { FeatureKey } from '../../core/entitlements/features';
import { PrismaService } from '../../core/database/prisma.service';
import { NotificationsService } from '../notifications/notifications.service';
import { TicketsService } from './tickets.service';
import { TicketAssignmentService } from './ticket-assignment.service';
import { EscalationSettings, escalationDelaysMs, SlaPolicy, slaHoursFor } from './ticket-sla';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How often the automation runs, and the first run after boot (lets the server warm up). */
const RUN_EVERY_MS = 5 * MINUTE;
const FIRST_RUN_AFTER_MS = 90 * 1000;
/** Only one API instance runs a pass; the lease outlives one pass comfortably. */
const LEASE_NAME = 'ticket-automation';
const LEASE_SECONDS = 4 * 60;
/** Tickets handled per job per company per pass (the rest are picked up next pass). */
const BATCH = 100;
/** Unassigned tickets: first reminder after the accept timeout, then once a day. */
const QUEUE_REMINDER_REPEAT_MS = DAY;
const PRIORITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const;

/** Statuses where the deadline counts. AWAITING_CUSTOMER pauses escalation (ball is in their court). */
const SLA_STATUSES: TicketStatus[] = [TicketStatus.OPEN, TicketStatus.ASSIGNED, TicketStatus.IN_PROGRESS];

interface PolicyView extends SlaPolicy, EscalationSettings {
  assignmentStrategy: string;
  acceptTimeoutMinutes: number;
  autoCloseResolvedDays: number;
  /** Plan without head/admin escalation (Starter): an overdue ticket also e-mails the admins once */
  basicOverdueAlert: boolean;
}

export interface AutomationSummary {
  companies: number;
  acceptReminders: number;
  autoReassigned: number;
  queueReminders: number;
  queueAutoAssigned: number;
  escalated: number;
  autoClosed: number;
  emailsSent: number;
}

function emptySummary(): AutomationSummary {
  return {
    companies: 0,
    acceptReminders: 0,
    autoReassigned: 0,
    queueReminders: 0,
    queueAutoAssigned: 0,
    escalated: 0,
    autoClosed: 0,
    emailsSent: 0,
  };
}

function waitedFor(ms: number): string {
  if (ms < HOUR) return `${Math.max(1, Math.round(ms / MINUTE))} minutes`;
  if (ms < 2 * DAY) return `${Math.round(ms / HOUR)} hours`;
  return `${Math.round(ms / DAY)} days`;
}

/**
 * Collects staff alerts during a pass: an in-app (bell) alert per ticket right away, but at most
 * ONE email per person per pass, listing every ticket that needs them. Keeps inboxes usable
 * (e.g. the first pass after deploy, when many old tickets are already overdue).
 */
class AlertBatch {
  private readonly byRecipient = new Map<string, { tenantId: string; userId: string; items: { ticketId: string; title: string; line: string }[] }>();

  constructor(private readonly notifications: NotificationsService) {}

  async add(tenantId: string, userId: string, ticketId: string, title: string, line: string, type = 'SLA_BREACH') {
    await this.notifications
      .createNotification({
        tenantId,
        userId,
        type: type as any,
        title,
        message: line,
        link: `/dashboard/tickets/${ticketId}`,
        metadata: { ticketId, automated: true },
      })
      .catch(() => undefined);
    const key = `${tenantId}:${userId}`;
    const entry = this.byRecipient.get(key) ?? { tenantId, userId, items: [] };
    if (!entry.items.some((i) => i.ticketId === ticketId && i.title === title)) entry.items.push({ ticketId, title, line });
    this.byRecipient.set(key, entry);
  }

  async flush(): Promise<number> {
    let sent = 0;
    for (const { tenantId, userId, items } of this.byRecipient.values()) {
      const single = items.length === 1 ? items[0]! : null;
      try {
        await this.notifications.emailStaff({
          tenantId,
          userId,
          subject: single ? single.title : `${items.length} tickets need your attention`,
          message: single
            ? single.line
            : items.map((i) => `• ${i.title}\n  ${i.line}`).join('\n\n') + '\n\nOpen Kalpak to act on them.',
          ticketId: single?.ticketId,
        });
        sent++;
      } catch {
        /* one failed email must not stop the others */
      }
    }
    this.byRecipient.clear();
    return sent;
  }
}

/**
 * Phase 4: background rules that keep tickets moving without anyone watching the clock.
 *
 * 1. Accept timeout: an assigned ticket nobody accepted within the company's accept timeout
 *    goes to the next available employee (auto modes, only if someone else can take it);
 *    otherwise the assignee is reminded and the department head alerted. Once per assignment.
 * 2. Queue reminders: unassigned tickets. Auto modes retry assignment (someone may be free
 *    now); manual mode reminds the department head (or admins when there is no department)
 *    after the accept timeout, then daily.
 * 3. Overdue escalation, once per level: assignee at the deadline, then the department head,
 *    then client admins. The steps scale with the priority's deadline (Critical: 2h / 4h after
 *    the deadline; Medium and Low: 1 / 2 days). Paused while waiting for the customer.
 * 4. Auto-close: resolved tickets the customer did not answer within the company's
 *    auto-close days are closed; the customer gets the "closed, reply to reopen" email.
 *
 * Runs inside the API every few minutes (no paid worker/Redis needed). Every rule is driven by
 * timestamps stored on the ticket, so a pass that was missed (e.g. the free server was asleep)
 * simply catches up on the next one, and nothing is sent twice. A database lease keeps two
 * instances (e.g. during a deploy) from running at the same time.
 */
@Injectable()
export class TicketAutomationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(TicketAutomationService.name);
  private readonly holder = `${hostname()}-${process.pid}-${randomBytes(4).toString('hex')}`.slice(0, 100);
  private firstRun: ReturnType<typeof setTimeout> | null = null;
  private interval: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly ticketsService: TicketsService,
    private readonly assignmentService: TicketAssignmentService,
    private readonly notificationsService: NotificationsService,
    @Optional() private readonly entitlements?: EntitlementsService,
  ) {}

  private async planAllows(tenantId: string, feature: FeatureKey): Promise<boolean> {
    return this.entitlements ? this.entitlements.has(tenantId, feature) : true;
  }

  onModuleInit() {
    if (process.env.NODE_ENV === 'test' || process.env.DISABLE_TICKET_AUTOMATION === 'true') {
      this.logger.log('Ticket automation disabled for this process');
      return;
    }
    this.firstRun = setTimeout(() => void this.tick(), FIRST_RUN_AFTER_MS);
    this.interval = setInterval(() => void this.tick(), RUN_EVERY_MS);
    this.firstRun.unref?.();
    this.interval.unref?.();
    this.logger.log(`Ticket automation scheduled every ${RUN_EVERY_MS / MINUTE} minutes`);
  }

  onModuleDestroy() {
    if (this.firstRun) clearTimeout(this.firstRun);
    if (this.interval) clearInterval(this.interval);
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      if (!(await this.acquireLease())) return;
      const summary = await this.runOnce();
      const acted = Object.entries(summary).filter(([k, v]) => k !== 'companies' && v > 0);
      if (acted.length > 0) this.logger.log(`Ticket automation pass: ${JSON.stringify(summary)}`);
    } catch (err) {
      this.logger.error(`Ticket automation pass failed: ${err}`);
    } finally {
      this.running = false;
    }
  }

  /** Atomically takes (or renews) the lease if it is free, expired, or already ours. */
  private async acquireLease(): Promise<boolean> {
    const rows = await this.prisma.$queryRaw<{ holder: string }[]>`
      INSERT INTO scheduler_leases (name, holder, lease_until)
      VALUES (${LEASE_NAME}, ${this.holder}, now() + (${LEASE_SECONDS}::int * interval '1 second'))
      ON CONFLICT (name) DO UPDATE
        SET holder = EXCLUDED.holder, lease_until = EXCLUDED.lease_until
        WHERE scheduler_leases.lease_until < now() OR scheduler_leases.holder = EXCLUDED.holder
      RETURNING holder`;
    return rows.length > 0;
  }

  /** One pass over every active company. Public for tests and the "run checks now" action. */
  async runOnce(now = new Date(), onlyTenantId?: string): Promise<AutomationSummary> {
    const summary = emptySummary();
    const tenants = await this.prisma.tenant.findMany({
      where: {
        deletedAt: null,
        status: { in: ['ACTIVE', 'TRIAL'] as any },
        ...(onlyTenantId && { id: onlyTenantId }),
      },
      select: {
        id: true,
        policy: {
          select: {
            assignmentStrategy: true,
            acceptTimeoutMinutes: true,
            autoCloseResolvedDays: true,
            slaHoursCritical: true,
            slaHoursHigh: true,
            slaHoursMedium: true,
            slaHoursLow: true,
            escalationEnabled: true,
            escalateHeadAfterHours: true,
            escalateAdminsAfterHours: true,
          },
        },
      },
    });

    const alerts = new AlertBatch(this.notificationsService);
    for (const tenant of tenants) {
      // Paused companies (trial or plan ended without payment): no reminders or escalations.
      if (this.entitlements && (await this.entitlements.get(tenant.id).catch(() => null))?.access === 'BLOCKED') continue;
      summary.companies++;
      const planEscalates = await this.planAllows(tenant.id, 'ticketAgingAlerts');
      const policy: PolicyView = {
        assignmentStrategy: await this.assignmentService.effectiveStrategy(tenant.id, tenant.policy?.assignmentStrategy),
        acceptTimeoutMinutes: tenant.policy?.acceptTimeoutMinutes ?? 120,
        autoCloseResolvedDays: tenant.policy?.autoCloseResolvedDays ?? 3,
        slaHoursCritical: tenant.policy?.slaHoursCritical,
        slaHoursHigh: tenant.policy?.slaHoursHigh,
        slaHoursMedium: tenant.policy?.slaHoursMedium,
        slaHoursLow: tenant.policy?.slaHoursLow,
        // Head/admin escalation is a plan feature; without it only the assignee is reminded
        escalationEnabled: (tenant.policy?.escalationEnabled ?? true) && planEscalates,
        basicOverdueAlert: !planEscalates,
        escalateHeadAfterHours: tenant.policy?.escalateHeadAfterHours ?? null,
        escalateAdminsAfterHours: tenant.policy?.escalateAdminsAfterHours ?? null,
      };
      const staff = new StaffDirectory(this.prisma, tenant.id);
      const jobs: [string, () => Promise<void>][] = [
        ['accept timeout', () => this.acceptTimeouts(tenant.id, policy, now, alerts, staff, summary)],
        ['queue reminders', () => this.queueReminders(tenant.id, policy, now, alerts, staff, summary)],
        ['overdue escalation', () => this.overdueEscalation(tenant.id, policy, now, alerts, staff, summary)],
        ['auto-close', () => this.autoClose(tenant.id, policy, now, summary)],
      ];
      for (const [name, job] of jobs) {
        try {
          await job();
        } catch (err) {
          this.logger.error(`Automation "${name}" failed for tenant ${tenant.id}: ${err}`);
        }
      }
    }
    summary.emailsSent = await alerts.flush();
    return summary;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 1. Accept timeout
  // ─────────────────────────────────────────────────────────────────────────
  private async acceptTimeouts(tenantId: string, policy: PolicyView, now: Date, alerts: AlertBatch, staff: StaffDirectory, summary: AutomationSummary) {
    const minutes = policy.acceptTimeoutMinutes;
    const tickets = await this.prisma.serviceTicket.findMany({
      where: {
        tenantId,
        deletedAt: null,
        status: TicketStatus.ASSIGNED,
        acceptedAt: null,
        acceptEscalatedAt: null,
        assignedToUserId: { not: null },
        assignedAt: { lt: new Date(now.getTime() - minutes * MINUTE) },
      },
      orderBy: { assignedAt: 'asc' },
      take: BATCH,
      select: { id: true, ticketNumber: true, title: true, assignedToUserId: true, departmentId: true, assignedTo: { select: { fullName: true } } },
    });

    for (const t of tickets) {
      const assigneeId = t.assignedToUserId!;
      // Claim: only one pass handles this assignment, and never after the assignee accepted
      const claimed = await this.prisma.serviceTicket.updateMany({
        where: { id: t.id, tenantId, status: TicketStatus.ASSIGNED, acceptedAt: null, acceptEscalatedAt: null, assignedToUserId: assigneeId },
        data: { acceptEscalatedAt: now },
      });
      if (claimed.count === 0) continue;

      const moved = await this.assignmentService.reassignAfterAcceptTimeout(tenantId, t.id, assigneeId, minutes);
      if (moved.reassigned) {
        summary.autoReassigned++;
        continue;
      }

      summary.acceptReminders++;
      const name = t.assignedTo?.fullName || 'The assignee';
      await this.writeInternalNote(tenantId, t.id, `Not accepted within ${minutes} minutes. Reminder sent and the department head was alerted.`);
      await alerts.add(
        tenantId,
        assigneeId,
        t.id,
        `Please accept ${t.ticketNumber}`,
        `"${t.title}" was assigned to you over ${waitedFor(minutes * MINUTE)} ago and is not accepted yet. Accept it, or return it to the queue if you cannot take it.`,
        'TICKET_ASSIGNED',
      );
      for (const userId of await staff.headOrAdmins(t.departmentId, [assigneeId])) {
        await alerts.add(
          tenantId,
          userId,
          t.id,
          `${t.ticketNumber} not accepted by ${name}`,
          `"${t.title}" has waited ${waitedFor(minutes * MINUTE)} for ${name} to accept it. Reassign it if they are unavailable.`,
        );
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 2. Unassigned queue reminders
  // ─────────────────────────────────────────────────────────────────────────
  private async queueReminders(tenantId: string, policy: PolicyView, now: Date, alerts: AlertBatch, staff: StaffDirectory, summary: AutomationSummary) {
    const firstAfter = new Date(now.getTime() - policy.acceptTimeoutMinutes * MINUTE);
    const repeatAfter = new Date(now.getTime() - QUEUE_REMINDER_REPEAT_MS);
    const tickets = await this.prisma.serviceTicket.findMany({
      where: {
        tenantId,
        deletedAt: null,
        status: TicketStatus.OPEN,
        assignedToUserId: null,
        OR: [
          { queueRemindedAt: null, queuedAt: { lt: firstAfter } },
          { queueRemindedAt: null, queuedAt: null, createdAt: { lt: firstAfter } },
          { queueRemindedAt: { lt: repeatAfter } },
        ],
      },
      orderBy: { createdAt: 'asc' },
      take: BATCH,
      select: { id: true, ticketNumber: true, title: true, departmentId: true, createdAt: true, queuedAt: true, queueRemindedAt: true },
    });

    for (const t of tickets) {
      const claimed = await this.prisma.serviceTicket.updateMany({
        where: { id: t.id, tenantId, assignedToUserId: null, queueRemindedAt: t.queueRemindedAt },
        data: { queueRemindedAt: now },
      });
      if (claimed.count === 0) continue;
      const waited = waitedFor(now.getTime() - (t.queuedAt ?? t.createdAt).getTime());

      // Auto modes: someone may be free now. If not, autoAssign alerts the head itself.
      if (policy.assignmentStrategy !== 'MANUAL_DEPT_HEAD') {
        const res = await this.assignmentService.autoAssignTicket(tenantId, t.id, { queueReason: `Still unassigned after ${waited}` });
        if (res.outcome === 'ASSIGNED') summary.queueAutoAssigned++;
        else summary.queueReminders++;
        continue;
      }

      summary.queueReminders++;
      const recipients = await staff.headOrAdmins(t.departmentId, []);
      for (const userId of recipients) {
        await alerts.add(
          tenantId,
          userId,
          t.id,
          t.departmentId ? `${t.ticketNumber} still has no assignee` : `${t.ticketNumber} still needs a department`,
          t.departmentId
            ? `"${t.title}" has been waiting in the queue for ${waited}. Assign it to someone.`
            : `"${t.title}" has been waiting for ${waited}. Pick a department or assign it.`,
          'TICKET_CREATED',
        );
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 3. Overdue escalation
  // ─────────────────────────────────────────────────────────────────────────
  private async overdueEscalation(tenantId: string, policy: PolicyView, now: Date, alerts: AlertBatch, staff: StaffDirectory, summary: AutomationSummary) {
    // Escalation steps scale with each priority's deadline (Critical within hours, Low in days)
    for (const priority of PRIORITIES) {
      const delays = escalationDelaysMs(slaHoursFor(policy, priority), policy);
      await this.escalatePriority(tenantId, priority, delays, now, alerts, staff, summary, policy.basicOverdueAlert);
    }
  }

  private async escalatePriority(
    tenantId: string,
    priority: (typeof PRIORITIES)[number],
    delays: { head: number; admins: number },
    now: Date,
    alerts: AlertBatch,
    staff: StaffDirectory,
    summary: AutomationSummary,
    basicOverdueAlert = false,
  ) {
    const headCutoff = new Date(now.getTime() - delays.head);
    const adminCutoff = new Date(now.getTime() - delays.admins);
    const tickets = await this.prisma.serviceTicket.findMany({
      where: {
        tenantId,
        deletedAt: null,
        priority: priority as any,
        status: { in: SLA_STATUSES },
        OR: [
          { escalationLevel: 0, dueAt: { lt: now } },
          { escalationLevel: 1, dueAt: { lt: headCutoff } },
          { escalationLevel: 2, dueAt: { lt: adminCutoff } },
        ],
      },
      orderBy: { dueAt: 'asc' },
      take: BATCH,
      select: {
        id: true,
        ticketNumber: true,
        title: true,
        dueAt: true,
        escalationLevel: true,
        departmentId: true,
        assignedToUserId: true,
        assignedTo: { select: { fullName: true } },
      },
    });

    for (const t of tickets) {
      const due = t.dueAt!;
      const target = due < adminCutoff ? 3 : due < headCutoff ? 2 : 1;
      if (target <= t.escalationLevel) continue;
      const claimed = await this.prisma.serviceTicket.updateMany({
        where: { id: t.id, tenantId, escalationLevel: t.escalationLevel, status: { in: SLA_STATUSES } },
        data: { escalationLevel: target, isOverdue: true },
      });
      if (claimed.count === 0) continue;
      summary.escalated++;

      const late = waitedFor(now.getTime() - due.getTime());
      const owner = t.assignedTo?.fullName ? `assigned to ${t.assignedTo.fullName}` : 'not assigned to anyone';
      const levelText = target === 1 ? 'Overdue' : target === 2 ? 'Escalated to department head' : 'Escalated to admins';
      await this.prisma.ticketTimeline
        .create({
          data: {
            tenantId,
            ticketId: t.id,
            eventType: TicketEventType.OVERDUE_FLAGGED,
            note: `${levelText}: past its deadline by ${late}.`,
            visibility: 'INTERNAL',
            metadata: { escalationLevel: target, dueAt: due.toISOString() },
          },
        })
        .catch(() => undefined);

      let recipients: string[];
      if (target === 1) {
        recipients = t.assignedToUserId ? [t.assignedToUserId] : await staff.headOrAdmins(t.departmentId, []);
        // Starter has no escalation steps, so the admins hear about every overdue ticket once, here
        if (basicOverdueAlert) recipients = [...new Set([...recipients, ...(await staff.admins())])];
      } else if (target === 2) {
        recipients = await staff.headOrAdmins(t.departmentId, t.assignedToUserId ? [t.assignedToUserId] : []);
      } else {
        recipients = await staff.admins();
      }
      for (const userId of recipients) {
        await alerts.add(
          tenantId,
          userId,
          t.id,
          target === 1 ? `${t.ticketNumber} is overdue` : `Escalation: ${t.ticketNumber} overdue by ${late}`,
          `"${t.title}" (${owner}) passed its deadline ${late} ago.${target > 1 ? ' Please follow up or reassign it.' : ' Please resolve it or update the customer.'}`,
        );
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // 4. Auto-close resolved tickets the customer did not answer
  // ─────────────────────────────────────────────────────────────────────────
  private async autoClose(tenantId: string, policy: PolicyView, now: Date, summary: AutomationSummary) {
    const days = policy.autoCloseResolvedDays;
    if (!days || days < 1) return;
    const tickets = await this.prisma.serviceTicket.findMany({
      where: {
        tenantId,
        deletedAt: null,
        status: TicketStatus.RESOLVED,
        resolvedAt: { lt: new Date(now.getTime() - days * DAY) },
      },
      orderBy: { resolvedAt: 'asc' },
      take: BATCH,
      select: { id: true, ticketNumber: true },
    });
    for (const t of tickets) {
      try {
        await this.ticketsService.updateStatus(
          tenantId,
          t.id,
          '',
          {
            status: 'CLOSED',
            note: `Closed automatically: we did not hear back within ${days} day${days === 1 ? '' : 's'} after the fix. If the problem comes back, just reply to this email and we will reopen it.`,
          },
          'SYSTEM',
        );
        summary.autoClosed++;
      } catch (err) {
        // e.g. the customer replied (reopened) a moment ago: the status check rejects the close
        this.logger.warn(`Auto-close skipped for ${t.ticketNumber}: ${err}`);
      }
    }
  }

  private async writeInternalNote(tenantId: string, ticketId: string, note: string) {
    await this.prisma.ticketTimeline
      .create({ data: { tenantId, ticketId, eventType: TicketEventType.NOTE_ADDED, note, visibility: 'INTERNAL', metadata: { automated: true } } })
      .catch(() => undefined);
  }
}

/** Department heads and client admins of one company, looked up once per pass. */
class StaffDirectory {
  private adminIds: string[] | null = null;
  private readonly heads = new Map<string, string | null>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantId: string,
  ) {}

  async admins(): Promise<string[]> {
    if (!this.adminIds) {
      const rows = await this.prisma.tenantMembership.findMany({
        where: { tenantId: this.tenantId, role: { name: SystemRole.CLIENT_ADMIN }, user: { isActive: true, deletedAt: null } },
        select: { userId: true },
      });
      this.adminIds = rows.map((r) => r.userId);
    }
    return this.adminIds;
  }

  /** The department head (unless excluded, e.g. they are the assignee); otherwise the admins. */
  async headOrAdmins(departmentId: string | null, exclude: string[]): Promise<string[]> {
    if (departmentId) {
      if (!this.heads.has(departmentId)) {
        const dept = await this.prisma.department.findFirst({
          where: { id: departmentId, tenantId: this.tenantId, deletedAt: null },
          select: { headUserId: true, headUser: { select: { isActive: true, deletedAt: true } } },
        });
        // A head who was switched off or removed cannot act: their alerts go to the admins
        const headActive = !dept?.headUser || (dept.headUser.isActive !== false && !dept.headUser.deletedAt);
        this.heads.set(departmentId, headActive ? (dept?.headUserId ?? null) : null);
      }
      const head = this.heads.get(departmentId);
      if (head && !exclude.includes(head)) return [head];
    }
    return (await this.admins()).filter((id) => !exclude.includes(id));
  }
}
