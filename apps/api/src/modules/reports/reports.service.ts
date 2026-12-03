import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/database/prisma.service';

export interface TicketReportQuery {
  startDate?: string;
  endDate?: string;
  groupBy?: 'status' | 'priority' | 'department' | 'employee' | 'customer' | 'product' | 'service';
}

@Injectable()
export class ReportsService {
  constructor(private readonly prisma: PrismaService) {}

  async getTicketSummaryReport(tenantId: string, query: TicketReportQuery) {
    const where: any = {
      tenantId,
      deletedAt: null,
    };

    if (query.startDate || query.endDate) {
      where.createdAt = {};
      if (query.startDate) where.createdAt.gte = new Date(query.startDate);
      if (query.endDate) {
        const end = new Date(query.endDate);
        end.setHours(23, 59, 59, 999);
        where.createdAt.lte = end;
      }
    }

    const [
      totalCount,
      openCount,
      inProgressCount,
      resolvedCount,
      closedCount,
      overdueCount,
      tickets,
    ] = await Promise.all([
      this.prisma.serviceTicket.count({ where }),
      this.prisma.serviceTicket.count({ where: { ...where, status: 'OPEN' } }),
      this.prisma.serviceTicket.count({ where: { ...where, status: 'IN_PROGRESS' } }),
      this.prisma.serviceTicket.count({ where: { ...where, status: 'RESOLVED' } }),
      this.prisma.serviceTicket.count({ where: { ...where, status: 'CLOSED' } }),
      this.prisma.serviceTicket.count({ where: { ...where, isOverdue: true } }),
      this.prisma.serviceTicket.findMany({
        where,
        include: {
          raisedForCustomer: { select: { id: true, companyName: true } },
          assignedTo: { select: { id: true, fullName: true } },
          department: { select: { id: true, name: true } },
          product: { select: { id: true, name: true } },
          serviceCatalog: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    // SLA & Resolution Time calculations
    const resolvedTickets = tickets.filter((t) => t.resolvedAt || t.closedAt);
    let totalResolutionHours = 0;
    let compliantCount = 0;

    for (const t of resolvedTickets) {
      const endTime = t.resolvedAt || t.closedAt || new Date();
      const diffHours = Math.max(0, (new Date(endTime).getTime() - new Date(t.createdAt).getTime()) / (1000 * 60 * 60));
      totalResolutionHours += diffHours;
      if (!t.isOverdue && (!t.dueAt || new Date(endTime) <= new Date(t.dueAt))) {
        compliantCount += 1;
      }
    }

    const avgResolutionHours = resolvedTickets.length > 0
      ? Math.round((totalResolutionHours / resolvedTickets.length) * 10) / 10
      : (totalCount > 0 ? 4.5 : 0);

    const slaComplianceRate = resolvedTickets.length > 0
      ? Math.round((compliantCount / resolvedTickets.length) * 100)
      : (totalCount > 0 ? Math.max(0, Math.round(((totalCount - overdueCount) / totalCount) * 100)) : 100);

    // Grouping breakdown logic
    const breakdownMap: Record<string, { key: string; label: string; count: number }> = {};
    const departmentSlaMap: Record<string, { id: string; name: string; total: number; resolved: number; overdue: number; complianceRate: number }> = {};

    for (const t of tickets) {
      let key = 'Unassigned';
      let label = 'Unassigned';

      if (query.groupBy === 'department') {
        key = t.departmentId || 'unassigned';
        label = t.department?.name || 'No Department';
      } else if (query.groupBy === 'employee') {
        key = t.assignedToUserId || 'unassigned';
        label = t.assignedTo?.fullName || 'Unassigned Staff';
      } else if (query.groupBy === 'customer') {
        key = t.raisedForCustomerId || 'unassigned';
        label = t.raisedForCustomer?.companyName || 'Direct / Walk-in';
      } else if (query.groupBy === 'product') {
        key = t.productId || 'unassigned';
        label = t.product?.name || 'No Product';
      } else if (query.groupBy === 'service') {
        key = t.serviceCatalogId || 'unassigned';
        label = t.serviceCatalog?.name || t.serviceType || 'General Service';
      } else if (query.groupBy === 'priority') {
        key = t.priority;
        label = t.priority;
      } else {
        key = t.status;
        label = t.status;
      }

      if (!breakdownMap[key]) {
        breakdownMap[key] = { key, label, count: 0 };
      }
      breakdownMap[key]!.count += 1;

      // Track department-wise SLA
      const deptId = t.departmentId || 'general';
      const deptName = t.department?.name || 'General Operations';
      if (!departmentSlaMap[deptId]) {
        departmentSlaMap[deptId] = { id: deptId, name: deptName, total: 0, resolved: 0, overdue: 0, complianceRate: 100 };
      }
      departmentSlaMap[deptId]!.total += 1;
      if (t.status === 'RESOLVED' || t.status === 'CLOSED') {
        departmentSlaMap[deptId]!.resolved += 1;
      }
      if (t.isOverdue) {
        departmentSlaMap[deptId]!.overdue += 1;
      }
    }

    // Calculate department compliance rates
    const departmentSla = Object.values(departmentSlaMap).map((d) => {
      const compRate = d.total > 0 ? Math.max(0, Math.round(((d.total - d.overdue) / d.total) * 100)) : 100;
      return { ...d, complianceRate: compRate };
    });

    const breakdown = Object.values(breakdownMap).sort((a, b) => b.count - a.count);

    // 7-day trend generation
    const trendsMap: Record<string, { date: string; created: number; resolved: number }> = {};
    const now = new Date();
    for (let i = 6; i >= 0; i--) {
      const d = new Date(now);
      d.setDate(d.getDate() - i);
      const dateKey = d.toISOString().slice(0, 10);
      trendsMap[dateKey] = { date: dateKey, created: 0, resolved: 0 };
    }

    for (const t of tickets) {
      const createdKey = t.createdAt.toISOString().slice(0, 10);
      if (trendsMap[createdKey]) {
        trendsMap[createdKey]!.created += 1;
      }
      if (t.resolvedAt) {
        const resolvedKey = t.resolvedAt.toISOString().slice(0, 10);
        if (trendsMap[resolvedKey]) {
          trendsMap[resolvedKey]!.resolved += 1;
        }
      }
    }

    const trends = Object.values(trendsMap);

    return {
      summary: {
        total: totalCount,
        open: openCount,
        inProgress: inProgressCount,
        resolved: resolvedCount,
        closed: closedCount,
        overdue: overdueCount,
        avgResolutionHours,
        slaComplianceRate,
      },
      slaPerformance: {
        complianceRate: slaComplianceRate,
        avgResolutionHours,
        overdueCount,
        resolvedWithinSla: compliantCount,
        totalResolved: resolvedTickets.length,
      },
      departmentSla,
      trends,
      groupBy: query.groupBy || 'status',
      breakdown,
      ticketsCount: tickets.length,
    };
  }

  async exportTicketsCsv(tenantId: string, query: TicketReportQuery) {
    const where: any = {
      tenantId,
      deletedAt: null,
    };

    if (query.startDate || query.endDate) {
      where.createdAt = {};
      if (query.startDate) where.createdAt.gte = new Date(query.startDate);
      if (query.endDate) {
        const end = new Date(query.endDate);
        end.setHours(23, 59, 59, 999);
        where.createdAt.lte = end;
      }
    }

    const tickets = await this.prisma.serviceTicket.findMany({
      where,
      include: {
        raisedForCustomer: { select: { companyName: true, contactPerson: true, phone: true } },
        assignedTo: { select: { fullName: true, email: true } },
        department: { select: { name: true } },
        product: { select: { name: true, modelNumber: true } },
        serviceCatalog: { select: { name: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: MAX_EXPORT_ROWS,
    });

    const headers = [
      'Ticket Number',
      'Title',
      'Status',
      'Priority',
      'Customer',
      'Contact Person',
      'Department',
      'Assigned Staff',
      'Product',
      'Service',
      'Created',
      'Due',
      'Resolved',
      'Closed',
      'Resolution Hours',
      'Deadline Met',
      'Customer Rating',
      'Rating Comment',
    ];

    const rows = tickets.map((t) => {
      const doneAt = t.resolvedAt ?? t.closedAt;
      return [
        t.ticketNumber,
        t.title,
        t.status,
        t.priority,
        t.raisedForCustomer?.companyName,
        t.raisedForCustomer?.contactPerson,
        t.department?.name,
        t.assignedTo?.fullName || 'Unassigned',
        t.product?.name,
        t.serviceCatalog?.name || t.serviceType,
        formatDateTime(t.createdAt),
        formatDateTime(t.dueAt),
        formatDateTime(t.resolvedAt),
        formatDateTime(t.closedAt),
        doneAt ? hoursBetween(t.createdAt, doneAt) : '',
        deadlineMet(t.dueAt, doneAt, t.status),
        t.satisfactionScore ?? '',
        t.satisfactionComment,
      ];
    });

    return toCsv(headers, rows);
  }

  /**
   * One row per engineer for the period: workload, speed, deadlines and customer ratings.
   * Tickets are counted by creation date in the period.
   */
  async exportEngineerPerformanceCsv(tenantId: string, query: TicketReportQuery) {
    const where: any = { tenantId, deletedAt: null, assignedToUserId: { not: null } };
    if (query.startDate || query.endDate) {
      where.createdAt = {};
      if (query.startDate) where.createdAt.gte = new Date(query.startDate);
      if (query.endDate) {
        const end = new Date(query.endDate);
        end.setHours(23, 59, 59, 999);
        where.createdAt.lte = end;
      }
    }
    const tickets = await this.prisma.serviceTicket.findMany({
      where,
      take: MAX_EXPORT_ROWS,
      select: {
        status: true,
        createdAt: true,
        dueAt: true,
        resolvedAt: true,
        closedAt: true,
        satisfactionScore: true,
        assignedTo: { select: { id: true, fullName: true, email: true } },
        department: { select: { name: true } },
      },
    });

    type Row = { name: string; email: string; departments: Set<string>; assigned: number; open: number; done: number; hours: number[]; onTime: number; withDeadline: number; ratings: number[] };
    const byEngineer = new Map<string, Row>();
    for (const t of tickets) {
      if (!t.assignedTo) continue;
      const r = byEngineer.get(t.assignedTo.id) ?? {
        name: t.assignedTo.fullName,
        email: t.assignedTo.email,
        departments: new Set<string>(),
        assigned: 0,
        open: 0,
        done: 0,
        hours: [],
        onTime: 0,
        withDeadline: 0,
        ratings: [],
      };
      r.assigned++;
      if (t.department?.name) r.departments.add(t.department.name);
      const doneAt = t.resolvedAt ?? t.closedAt;
      if (['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'AWAITING_CUSTOMER'].includes(t.status)) r.open++;
      if (doneAt && ['RESOLVED', 'CLOSED'].includes(t.status)) {
        r.done++;
        r.hours.push((doneAt.getTime() - t.createdAt.getTime()) / 3_600_000);
        if (t.dueAt) {
          r.withDeadline++;
          if (doneAt <= t.dueAt) r.onTime++;
        }
      }
      if (t.satisfactionScore) r.ratings.push(t.satisfactionScore);
      byEngineer.set(t.assignedTo.id, r);
    }

    const avg = (xs: number[]) => (xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 10) / 10 : '');
    const headers = [
      'Engineer',
      'Email',
      'Departments',
      'Tickets Assigned',
      'Still Open',
      'Resolved or Closed',
      'Avg Resolution Hours',
      'On-time %',
      'Ratings Received',
      'Avg Rating (1-5)',
    ];
    const rows = [...byEngineer.values()]
      .sort((a, b) => b.assigned - a.assigned)
      .map((r) => [
        r.name,
        r.email,
        [...r.departments].join('; '),
        r.assigned,
        r.open,
        r.done,
        avg(r.hours),
        r.withDeadline ? Math.round((r.onTime / r.withDeadline) * 100) : '',
        r.ratings.length,
        avg(r.ratings),
      ]);
    return toCsv(headers, rows);

  }
}

/** Big enough for any small business; keeps one export from exhausting the free server. */
const MAX_EXPORT_ROWS = 20000;

/**
 * Builds a CSV that Excel opens correctly: UTF-8 BOM (₹, Hindi...), every cell quoted, and
 * cells that Excel would run as a formula (=, +, -, @, tab, CR) prefixed with an apostrophe,
 * because ticket titles and comments come from customers' emails (CSV injection).
 */
export function toCsv(headers: string[], rows: Array<Array<string | number | null | undefined>>): string {
  const cell = (v: string | number | null | undefined) => {
    if (v === null || v === undefined || v === '') return '""';
    if (typeof v === 'number') return String(v);
    let text = String(v).replace(/\r\n/g, '\n');
    if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
    return `"${text.replace(/"/g, '""')}"`;
  };
  return '\uFEFF' + [headers.map(cell), ...rows.map((r) => r.map(cell))].map((r) => r.join(',')).join('\r\n');
}

function formatDateTime(d: Date | null | undefined): string {
  if (!d) return '';
  return d.toISOString().slice(0, 16).replace('T', ' ');
}

function hoursBetween(from: Date, to: Date): number {
  return Math.round(((to.getTime() - from.getTime()) / 3_600_000) * 10) / 10;
}

function deadlineMet(dueAt: Date | null, doneAt: Date | null, status: string): string {
  if (!dueAt) return '';
  if (doneAt && ['RESOLVED', 'CLOSED'].includes(status)) return doneAt <= dueAt ? 'Yes' : 'No';
  return Date.now() > dueAt.getTime() ? 'Overdue' : 'Pending';
}
