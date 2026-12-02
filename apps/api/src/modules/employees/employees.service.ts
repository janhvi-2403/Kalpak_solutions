import {
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../core/database/prisma.service';
import { countOpenTicketsByUser } from '../tickets/ticket-workload';
import { AuditService } from '../audit/audit.service';
import { UpdateEmployeeProfileDto } from './dto/employee.dto';
import { AuditEventType } from '@kalpak/types';

@Injectable()
export class EmployeesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService
  ) {}

  async listEmployees(tenantId: string) {
    const memberships = await this.prisma.tenantMembership.findMany({
      where: {
        tenantId,
        user: { deletedAt: null },
      },
      include: {
        user: {
          select: {
            id: true,
            email: true,
            fullName: true,
            phoneNumber: true,
            isActive: true,
            employeeProfile: {
              where: { tenantId },
              include: {
                department: {
                  select: {
                    id: true,
                    name: true,
                    code: true,
                  },
                },
              },
            },
          },
        },
        role: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    const openCounts = await countOpenTicketsByUser(this.prisma, tenantId);

    return memberships.map((m) => {
      const profile = m.user.employeeProfile;
      return {
        id: profile?.id || m.id,
        tenantId: m.tenantId,
        userId: m.user.id,
        fullName: m.user.fullName,
        email: m.user.email,
        phone: profile?.phone || m.user.phoneNumber || null,
        role: m.role.name,
        roleId: m.role.id,
        departmentId: profile?.departmentId || null,
        departmentName: profile?.department?.name || null,
        departmentCode: profile?.department?.code || null,
        designation: profile?.designation || null,
        skills: profile?.skills || [],
        isAvailable: profile?.isAvailable ?? true,
        activeTicketsCount: openCounts.get(m.user.id) ?? 0,
        maxOpenTickets: profile?.maxOpenTickets ?? null,
        lastAssignedAt: profile?.lastAssignedAt ?? null,
        isActive: m.user.isActive,
      };
    });
  }

  async updateEmployee(tenantId: string, userId: string, actorId: string, dto: UpdateEmployeeProfileDto) {
    const membership = await this.prisma.tenantMembership.findUnique({
      where: {
        uq_membership_tenant_user: {
          tenantId,
          userId,
        },
      },
    });

    if (!membership) {
      throw new NotFoundException('User is not a member of this organization');
    }

    if (dto.departmentId) {
      const dept = await this.prisma.department.findFirst({
        where: { id: dto.departmentId, tenantId, deletedAt: null },
        select: { id: true },
      });
      if (!dept) throw new NotFoundException('Department not found in this organization');
    }

    // Skills are matched against ticket categories: store them trimmed, lower-case, unique
    const skills =
      dto.skills !== undefined
        ? Array.from(new Set(dto.skills.map((sk) => sk.trim().toLowerCase()).filter(Boolean)))
        : undefined;

    const profile = await this.prisma.employeeProfile.upsert({
      where: { userId },
      create: {
        tenantId,
        userId,
        departmentId: dto.departmentId || null,
        designation: dto.designation?.trim(),
        skills: skills || [],
        phone: dto.phone?.trim(),
        isAvailable: dto.isAvailable ?? true,
        maxOpenTickets: dto.maxOpenTickets ?? null,
      },
      update: {
        departmentId: dto.departmentId !== undefined ? dto.departmentId : undefined,
        designation: dto.designation !== undefined ? dto.designation?.trim() : undefined,
        skills,
        phone: dto.phone !== undefined ? dto.phone?.trim() : undefined,
        isAvailable: dto.isAvailable !== undefined ? dto.isAvailable : undefined,
        maxOpenTickets: dto.maxOpenTickets !== undefined ? dto.maxOpenTickets : undefined,
      },
      include: {
        department: true,
        user: {
          select: {
            fullName: true,
            email: true,
          },
        },
      },
    });

    await this.auditService.record({
      tenantId,
      actorId,
      eventType: AuditEventType.USER_UPDATED,
      resourceType: 'EMPLOYEE_PROFILE',
      resourceId: profile.id,
      action: 'UPDATE_EMPLOYEE_PROFILE',
      metadata: { userId, designation: profile.designation, departmentId: profile.departmentId },
    });

    return profile;
  }

  /** The signed-in staff member's own work profile (for the availability toggle). */
  async getMyProfile(tenantId: string, userId: string) {
    const [profile, openCounts] = await Promise.all([
      this.prisma.employeeProfile.findFirst({
        where: { tenantId, userId },
        include: { department: { select: { id: true, name: true } } },
      }),
      countOpenTicketsByUser(this.prisma, tenantId, [userId]),
    ]);
    return {
      userId,
      departmentId: profile?.departmentId ?? null,
      departmentName: profile?.department?.name ?? null,
      skills: profile?.skills ?? [],
      isAvailable: profile?.isAvailable ?? true,
      openTickets: openCounts.get(userId) ?? 0,
    };
  }

  /**
   * Lets any staff member mark themselves Available / On leave. Unavailable people are skipped by
   * automatic assignment; tickets they already hold stay with them.
   */
  async setMyAvailability(tenantId: string, userId: string, isAvailable: boolean) {
    const membership = await this.prisma.tenantMembership.findUnique({
      where: { uq_membership_tenant_user: { tenantId, userId } },
      select: { id: true },
    });
    if (!membership) throw new NotFoundException('User is not a member of this organization');

    const profile = await this.prisma.employeeProfile.upsert({
      where: { userId },
      create: { tenantId, userId, isAvailable },
      update: { isAvailable },
    });

    await this.auditService.record({
      tenantId,
      actorId: userId,
      eventType: AuditEventType.USER_UPDATED,
      resourceType: 'EMPLOYEE_PROFILE',
      resourceId: profile.id,
      action: isAvailable ? 'SET_AVAILABLE' : 'SET_UNAVAILABLE',
      metadata: { userId, isAvailable },
    });

    return this.getMyProfile(tenantId, userId);
  }
}
