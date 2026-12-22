import {
  Optional,
  Injectable,
  NotFoundException,
  ConflictException,
  BadRequestException,
} from '@nestjs/common';
import { PrismaService } from '../../core/database/prisma.service';
import { AuditService } from '../audit/audit.service';
import { EntitlementsService } from '../../core/entitlements/entitlements.service';
import {
  CreateDepartmentDto,
  UpdateDepartmentDto,
  DepartmentQueryDto,
} from './dto/department.dto';
import { AuditEventType, SystemRole } from '@kalpak/types';
import { Prisma } from '@prisma/client';

/** Trimmed, lower-case, de-duplicated routing keywords (max 50). */
function cleanKeywords(list: string[] | undefined): string[] {
  const seen = new Set<string>();
  for (const k of list ?? []) {
    const v = String(k).trim().toLowerCase().replace(/\s+/g, ' ');
    if (v.length >= 2 && v.length <= 60) seen.add(v);
  }
  return [...seen].slice(0, 50);
}

/** Trimmed list with repeats dropped (any case), first spelling kept: skills, services, issue types. */
function cleanList(list: string[] | undefined): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of list ?? []) {
    const v = String(raw).trim().replace(/\s+/g, ' ');
    if (!v || v.length > 80 || seen.has(v.toLowerCase())) continue;
    seen.add(v.toLowerCase());
    out.push(v);
  }
  return out.slice(0, 100);
}

/** Staff roles that may head a department or be its contact person (never a customer). */
const STAFF_ROLES = [SystemRole.CLIENT_ADMIN, SystemRole.DEPARTMENT_ADMIN, SystemRole.SUPPORT_EMPLOYEE];

/** Tickets still being worked on: a department holding any of these cannot be closed down. */
const OPEN_TICKET_STATUSES = ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'AWAITING_CUSTOMER'] as const;

/** Code given to a deleted department so its old code is free again (fits the 50-character column). */
function deletedCode(code: string, id: string): string {
  return `${code.slice(0, 36)}~DEL-${id.slice(0, 8)}`;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

@Injectable()
export class DepartmentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    @Optional() private readonly entitlements?: EntitlementsService,
  ) {}

  /** Head and contact person must be active staff of this company: a customer would see internal alerts. */
  private async assertStaff(tenantId: string, userId: string | null | undefined, field: string) {
    if (!userId) return;
    const member = await this.prisma.tenantMembership.findFirst({
      where: { tenantId, userId, role: { name: { in: STAFF_ROLES } }, user: { isActive: true, deletedAt: null } },
      select: { id: true },
    });
    if (!member) throw new BadRequestException(`${field} must be an active staff member of your company.`);
  }

  /** Active departments count against the plan; checked when one is added or switched back on. */
  private async requireDepartmentSlot(tenantId: string) {
    await this.entitlements?.requireWithinLimit(tenantId, 'maxDepartments', () =>
      this.prisma.department.count({ where: { tenantId, deletedAt: null, isActive: true } }),
    );
  }

  /**
   * A deleted department keeps its row (history), and the database keeps codes unique per company
   * including deleted rows. Rename a deleted holder of the code so the code can be used again.
   */
  private async releaseCodeFromDeleted(tenantId: string, code: string) {
    const holders = await this.prisma.department.findMany({
      where: { tenantId, code, deletedAt: { not: null } },
      select: { id: true },
    });
    for (const h of holders) {
      await this.prisma.department.update({ where: { id: h.id }, data: { code: deletedCode(code, h.id) } });
    }
  }

  /** Open tickets and active staff still in a department, for the close-down checks. */
  private async workLeftIn(tenantId: string, departmentId: string) {
    const [openTickets, staff] = await Promise.all([
      this.prisma.serviceTicket.count({
        where: { tenantId, departmentId, deletedAt: null, status: { in: [...OPEN_TICKET_STATUSES] as any } },
      }),
      this.prisma.employeeProfile.count({
        where: { tenantId, departmentId, user: { isActive: true, deletedAt: null } },
      }),
    ]);
    return { openTickets, staff };
  }

  private async assertCanDeactivate(tenantId: string, departmentId: string, name: string) {
    const { openTickets } = await this.workLeftIn(tenantId, departmentId);
    if (openTickets > 0) {
      throw new BadRequestException(
        `'${name}' still has ${plural(openTickets, 'open ticket')}. Move or close them before switching the department off.`,
      );
    }
  }

  /**
   * Make exactly these products (of this company) belong to the department: the ones listed move
   * here, the department's other products are released. A product belongs to one department.
   */
  private async setProducts(tenantId: string, departmentId: string, productIds: string[]) {
    const ids = [...new Set(productIds)];
    if (ids.length > 0) {
      const found = await this.prisma.product.count({ where: { tenantId, id: { in: ids }, deletedAt: null } });
      if (found !== ids.length) throw new BadRequestException('Some products were not found in your company.');
    }
    await this.prisma.$transaction([
      this.prisma.product.updateMany({
        where: { tenantId, departmentId, deletedAt: null, id: { notIn: ids } },
        data: { departmentId: null },
      }),
      this.prisma.product.updateMany({ where: { tenantId, id: { in: ids }, deletedAt: null }, data: { departmentId } }),
    ]);
  }

  async listDepartments(tenantId: string, query?: DepartmentQueryDto) {
    const where: Prisma.DepartmentWhereInput = {
      tenantId,
      deletedAt: null,
    };

    if (query?.status === 'ACTIVE') {
      where.isActive = true;
    } else if (query?.status === 'INACTIVE') {
      where.isActive = false;
    }

    if (query?.search && query.search.trim()) {
      const search = query.search.trim();
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { code: { contains: search, mode: 'insensitive' } },
        { pocName: { contains: search, mode: 'insensitive' } },
        { pocEmail: { contains: search, mode: 'insensitive' } },
        { headUser: { fullName: { contains: search, mode: 'insensitive' } } },
      ];
    }

    const departments = await this.prisma.department.findMany({
      where,
      include: {
        headUser: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phoneNumber: true,
          },
        },
        pocUser: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phoneNumber: true,
          },
        },
        _count: {
          select: {
            tickets: {
              where: { deletedAt: null },
            },
            employeeProfiles: { where: { user: { isActive: true, deletedAt: null } } },
            products: { where: { deletedAt: null } },
          },
        },
        products: { where: { deletedAt: null }, select: { id: true }, orderBy: { name: 'asc' } },
      },
      orderBy: { name: 'asc' },
    });

    return departments.map((d) => ({
      id: d.id,
      tenantId: d.tenantId,
      name: d.name,
      code: d.code,
      description: d.description,
      isActive: d.isActive,
      headUserId: d.headUserId,
      headUser: d.headUser,
      routingKeywords: d.routingKeywords ?? [],
      skills: d.skills ?? [],
      services: d.services ?? [],
      issueTypes: d.issueTypes ?? [],
      productIds: d.products.map((p) => p.id),
      memberCount: d._count.employeeProfiles,
      productCount: d._count.products,
      pocUserId: d.pocUserId,
      poc: {
        name: d.pocName || d.pocUser?.fullName || null,
        email: d.pocEmail || d.pocUser?.email || null,
        phone: d.pocPhone || d.pocUser?.phoneNumber || null,
        userId: d.pocUserId || null,
      },
      totalTickets: d._count.tickets,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
    }));
  }

  async getDepartment(tenantId: string, departmentId: string) {
    const department = await this.prisma.department.findFirst({
      where: {
        id: departmentId,
        tenantId,
        deletedAt: null,
      },
      include: {
        headUser: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phoneNumber: true,
          },
        },
        pocUser: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phoneNumber: true,
          },
        },
      },
    });

    if (!department) {
      throw new NotFoundException('Department not found');
    }

    // Ticket metrics
    const tickets = await this.prisma.serviceTicket.findMany({
      where: {
        departmentId,
        tenantId,
        deletedAt: null,
      },
      select: {
        id: true,
        status: true,
        isOverdue: true,
        dueAt: true,
        createdAt: true,
      },
    });

    const totalTickets = tickets.length;
    const openTickets = tickets.filter((t) =>
      ['OPEN', 'NEW', 'TRIAGED', 'ASSIGNED'].includes(t.status)
    ).length;
    const inProgressTickets = tickets.filter((t) =>
      ['IN_PROGRESS', 'WAITING_PARTS', 'SCHEDULED'].includes(t.status)
    ).length;
    const closedTickets = tickets.filter((t) =>
      ['RESOLVED', 'CLOSED'].includes(t.status)
    ).length;

    const now = new Date();
    const overdueTickets = tickets.filter((t) => {
      if (['RESOLVED', 'CLOSED', 'CANCELLED'].includes(t.status)) return false;
      if (t.isOverdue) return true;
      if (t.dueAt && new Date(t.dueAt) < now) return true;
      const ageMs = now.getTime() - new Date(t.createdAt).getTime();
      return ageMs > 3 * 24 * 60 * 60 * 1000; // 3 days aging
    }).length;

    const statusDistribution: Record<string, number> = {};
    for (const t of tickets) {
      statusDistribution[t.status] = (statusDistribution[t.status] || 0) + 1;
    }

    // Customers served (distinct customers with tickets in this department)
    const customers = await this.prisma.customer.findMany({
      where: {
        tenantId,
        deletedAt: null,
        tickets: {
          some: {
            departmentId,
            deletedAt: null,
          },
        },
      },
      select: {
        id: true,
        companyName: true,
        contactPerson: true,
        email: true,
        phone: true,
        city: true,
        _count: {
          select: {
            tickets: {
              where: { departmentId, deletedAt: null },
            },
          },
        },
      },
      orderBy: { companyName: 'asc' },
      take: 20,
    });

    const customersServed = customers.map((c) => ({
      id: c.id,
      companyName: c.companyName,
      contactPerson: c.contactPerson,
      email: c.email,
      phone: c.phone,
      city: c.city,
      ticketCount: c._count.tickets,
    }));

    // Products handled
    const products = await this.prisma.product.findMany({
      where: {
        tenantId,
        departmentId,
        deletedAt: null,
      },
      select: {
        id: true,
        name: true,
        modelNumber: true,
        category: true,
        description: true,
      },
      orderBy: { name: 'asc' },
    });

    // Services handled from ticket catalogs & service types
    const ticketServices = await this.prisma.serviceTicket.findMany({
      where: {
        departmentId,
        tenantId,
        deletedAt: null,
      },
      select: {
        serviceType: true,
        serviceCatalog: {
          select: {
            id: true,
            name: true,
            code: true,
            description: true,
          },
        },
      },
    });

    const serviceMap = new Map<string, { id?: string; name: string; code?: string; category?: string }>();
    for (const ts of ticketServices) {
      if (ts.serviceCatalog) {
        serviceMap.set(ts.serviceCatalog.id, {
          id: ts.serviceCatalog.id,
          name: ts.serviceCatalog.name,
          code: ts.serviceCatalog.code,
          category: 'Catalog Service',
        });
      } else if (ts.serviceType) {
        serviceMap.set(ts.serviceType, {
          name: ts.serviceType.replace(/_/g, ' '),
          category: 'Standard Service',
        });
      }
    }
    const servicesHandled = Array.from(serviceMap.values());

    // Recent department-level ticket activity (Strictly ticket-level: no employee assignments or workload details)
    const recentActivity = await this.prisma.ticketTimeline.findMany({
      where: {
        tenantId,
        ticket: {
          departmentId,
          deletedAt: null,
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 15,
      include: {
        ticket: {
          select: {
            id: true,
            ticketNumber: true,
            title: true,
            status: true,
            priority: true,
          },
        },
        actor: {
          select: {
            id: true,
            fullName: true,
            email: true,
          },
        },
      },
    });

    return {
      department: {
        id: department.id,
        tenantId: department.tenantId,
        name: department.name,
        code: department.code,
        description: department.description,
        isActive: department.isActive,
        createdAt: department.createdAt,
        updatedAt: department.updatedAt,
        headUserId: department.headUserId,
        headUser: department.headUser,
        pocUserId: department.pocUserId,
        poc: {
          name: department.pocName || department.pocUser?.fullName || null,
          email: department.pocEmail || department.pocUser?.email || null,
          phone: department.pocPhone || department.pocUser?.phoneNumber || null,
          userId: department.pocUserId || null,
        },
      },
      metrics: {
        totalTickets,
        openTickets,
        inProgressTickets,
        closedTickets,
        overdueTickets,
      },
      statusDistribution,
      customersServed,
      productsHandled: products,
      servicesHandled,
      recentActivity: recentActivity.map((a) => ({
        id: a.id,
        eventType: a.eventType,
        previousStatus: a.previousStatus,
        newStatus: a.newStatus,
        note: a.note,
        createdAt: a.createdAt,
        ticket: a.ticket,
        actor: a.actor
          ? {
              fullName: a.actor.fullName,
              email: a.actor.email,
            }
          : null,
      })),
    };
  }

  async createDepartment(tenantId: string, actorId: string, dto: CreateDepartmentDto) {
    const existing = await this.prisma.department.findFirst({
      where: {
        tenantId,
        code: dto.code.trim().toUpperCase(),
        deletedAt: null,
      },
    });

    if (existing) {
      throw new ConflictException(`Department code '${dto.code}' is already registered`);
    }

    await this.assertStaff(tenantId, dto.headUserId, 'Department head');
    await this.assertStaff(tenantId, dto.pocUserId, 'Contact person');
    if (dto.isActive !== false) await this.requireDepartmentSlot(tenantId);
    await this.releaseCodeFromDeleted(tenantId, dto.code.trim().toUpperCase());

    const department = await this.prisma.department.create({
      data: {
        tenantId,
        name: dto.name.trim(),
        code: dto.code.trim().toUpperCase(),
        description: dto.description?.trim(),
        headUserId: dto.headUserId || null,
        pocName: dto.pocName?.trim() || null,
        pocEmail: dto.pocEmail?.trim().toLowerCase() || null,
        pocPhone: dto.pocPhone?.trim() || null,
        pocUserId: dto.pocUserId || null,
        routingKeywords: cleanKeywords(dto.routingKeywords),
        skills: cleanList(dto.skills),
        services: cleanList(dto.services),
        issueTypes: cleanList(dto.issueTypes),
        isActive: dto.isActive !== undefined ? dto.isActive : true,
      },
      include: {
        headUser: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phoneNumber: true,
          },
        },
        pocUser: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phoneNumber: true,
          },
        },
      },
    });

    if (dto.productIds !== undefined) await this.setProducts(tenantId, department.id, dto.productIds);

    await this.auditService.record({
      tenantId,
      actorId,
      eventType: AuditEventType.DEPARTMENT_CREATED,
      resourceType: 'DEPARTMENT',
      resourceId: department.id,
      action: 'CREATE_DEPARTMENT',
      metadata: { name: department.name, code: department.code },
    });

    return {
      ...department,
      poc: {
        name: department.pocName || department.pocUser?.fullName || null,
        email: department.pocEmail || department.pocUser?.email || null,
        phone: department.pocPhone || department.pocUser?.phoneNumber || null,
        userId: department.pocUserId || null,
      },
    };
  }

  async updateDepartment(tenantId: string, departmentId: string, actorId: string, dto: UpdateDepartmentDto) {
    const existing = await this.prisma.department.findFirst({
      where: { id: departmentId, tenantId, deletedAt: null },
    });

    if (!existing) {
      throw new NotFoundException('Department not found');
    }

    if (dto.code && dto.code.trim().toUpperCase() !== existing.code) {
      const duplicate = await this.prisma.department.findFirst({
        where: {
          tenantId,
          code: dto.code.trim().toUpperCase(),
          id: { not: departmentId },
          deletedAt: null,
        },
      });

      if (duplicate) {
        throw new ConflictException(`Department code '${dto.code}' is already in use`);
      }
      await this.releaseCodeFromDeleted(tenantId, dto.code.trim().toUpperCase());
    }

    if (dto.headUserId) await this.assertStaff(tenantId, dto.headUserId, 'Department head');
    if (dto.pocUserId) await this.assertStaff(tenantId, dto.pocUserId, 'Contact person');
    if (dto.isActive === true && !existing.isActive) await this.requireDepartmentSlot(tenantId);
    if (dto.isActive === false && existing.isActive) await this.assertCanDeactivate(tenantId, departmentId, existing.name);

    const updated = await this.prisma.department.update({
      where: { id: departmentId },
      data: {
        name: dto.name?.trim(),
        code: dto.code?.trim().toUpperCase(),
        description: dto.description !== undefined ? dto.description?.trim() : undefined,
        headUserId: dto.headUserId !== undefined ? dto.headUserId : undefined,
        pocName: dto.pocName !== undefined ? (dto.pocName ? dto.pocName.trim() : null) : undefined,
        pocEmail: dto.pocEmail !== undefined ? (dto.pocEmail ? dto.pocEmail.trim().toLowerCase() : null) : undefined,
        pocPhone: dto.pocPhone !== undefined ? (dto.pocPhone ? dto.pocPhone.trim() : null) : undefined,
        pocUserId: dto.pocUserId !== undefined ? dto.pocUserId : undefined,
        routingKeywords: dto.routingKeywords !== undefined ? cleanKeywords(dto.routingKeywords) : undefined,
        skills: dto.skills !== undefined ? cleanList(dto.skills) : undefined,
        services: dto.services !== undefined ? cleanList(dto.services) : undefined,
        issueTypes: dto.issueTypes !== undefined ? cleanList(dto.issueTypes) : undefined,
        isActive: dto.isActive !== undefined ? dto.isActive : undefined,
      },
      include: {
        headUser: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phoneNumber: true,
          },
        },
        pocUser: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phoneNumber: true,
          },
        },
      },
    });

    if (dto.productIds !== undefined) await this.setProducts(tenantId, departmentId, dto.productIds);

    await this.auditService.record({
      tenantId,
      actorId,
      eventType: AuditEventType.DEPARTMENT_UPDATED,
      resourceType: 'DEPARTMENT',
      resourceId: updated.id,
      action: 'UPDATE_DEPARTMENT',
      metadata: { ...dto },
    });

    return {
      ...updated,
      poc: {
        name: updated.pocName || updated.pocUser?.fullName || null,
        email: updated.pocEmail || updated.pocUser?.email || null,
        phone: updated.pocPhone || updated.pocUser?.phoneNumber || null,
        userId: updated.pocUserId || null,
      },
    };
  }

  async toggleDepartmentStatus(tenantId: string, departmentId: string, actorId: string, isActive: boolean) {
    const existing = await this.prisma.department.findFirst({
      where: { id: departmentId, tenantId, deletedAt: null },
    });

    if (!existing) {
      throw new NotFoundException('Department not found');
    }
    if (isActive && !existing.isActive) await this.requireDepartmentSlot(tenantId);
    if (!isActive && existing.isActive) await this.assertCanDeactivate(tenantId, departmentId, existing.name);

    const updated = await this.prisma.department.update({
      where: { id: departmentId },
      data: { isActive },
      include: {
        headUser: {
          select: { id: true, fullName: true, email: true },
        },
      },
    });

    await this.auditService.record({
      tenantId,
      actorId,
      eventType: AuditEventType.DEPARTMENT_UPDATED,
      resourceType: 'DEPARTMENT',
      resourceId: departmentId,
      action: isActive ? 'ACTIVATE_DEPARTMENT' : 'DEACTIVATE_DEPARTMENT',
      metadata: { departmentId, isActive, name: existing.name },
    });

    return {
      id: updated.id,
      name: updated.name,
      code: updated.code,
      isActive: updated.isActive,
      message: `Department '${updated.name}' has been ${isActive ? 'activated' : 'deactivated'} successfully`,
    };
  }

  async deleteDepartment(tenantId: string, departmentId: string, actorId: string) {
    const existing = await this.prisma.department.findFirst({
      where: { id: departmentId, tenantId, deletedAt: null },
    });

    if (!existing) {
      throw new NotFoundException('Department not found');
    }

    const { openTickets, staff } = await this.workLeftIn(tenantId, departmentId);
    if (openTickets > 0 || staff > 0) {
      const left = [openTickets > 0 ? plural(openTickets, 'open ticket') : '', staff > 0 ? plural(staff, 'staff member') : '']
        .filter(Boolean)
        .join(' and ');
      throw new BadRequestException(`'${existing.name}' still has ${left}. Move them to another department before deleting it.`);
    }

    // Free the code at once, so a new department can use it
    await this.prisma.department.update({
      where: { id: departmentId },
      data: { deletedAt: new Date(), code: deletedCode(existing.code, existing.id) },
    });

    await this.auditService.record({
      tenantId,
      actorId,
      eventType: AuditEventType.DEPARTMENT_DELETED,
      resourceType: 'DEPARTMENT',
      resourceId: departmentId,
      action: 'DELETE_DEPARTMENT',
      metadata: { name: existing.name },
    });

    return { success: true, message: 'Department deleted successfully' };
  }

  async getEligibleUsers(tenantId: string) {
    const memberships = await this.prisma.tenantMembership.findMany({
      where: {
        tenantId,
        role: { name: { in: STAFF_ROLES } },
        user: {
          deletedAt: null,
          isActive: true,
        },
      },
      include: {
        user: {
          select: {
            id: true,
            fullName: true,
            email: true,
            phoneNumber: true,
          },
        },
      },
      orderBy: { user: { fullName: 'asc' } },
    });

    return memberships.map((m) => m.user);
  }
}
