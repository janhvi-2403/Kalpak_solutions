import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  ConflictException,
  BadRequestException,
  Optional,
} from '@nestjs/common';
import { EntitlementsService } from '../../core/entitlements/entitlements.service';
import { effectiveUserQuota, readLimitAdjustments } from '../../core/entitlements/limit-adjustments';
import { FEATURE_KEYS, FEATURES, FeatureKey, defaultFeatureFor } from '../../core/entitlements/features';
import { PrismaService } from '../../core/database/prisma.service';
import { logger } from '@kalpak/logger';
import { AuditService } from '../audit/audit.service';
import { syncTenantStatus, expiredText, LONG_UNPAID_DAYS } from '../../core/billing/tenant-lifecycle';
import { MailService } from '../../core/mail/mail.service';
import { CreateInvitationDto, CreateTeamInvitationDto } from './dto/create-invitation.dto';
import { UpdateOnboardingDto } from './dto/update-onboarding.dto';
import { AuditEventType, RESERVED_SUBDOMAINS, SystemRole, TenantStatus } from '@kalpak/types';
import { CreateManagedCompanyDto, CustomSetupDto } from './dto/create-managed-company.dto';
import { generateSessionToken, hashToken } from '@kalpak/auth';
import { CUSTOM_PLAN_STATUS, customPlanCodeFor, findPlan, isCustomPlanCode, planCodeOf, planLabel, UNLIMITED, userQuotaOf } from '../../core/billing/plan-catalog';
import { isValidIanaTimezone, normalizePhoneNumber } from '@kalpak/validation';

/**
 * The plan a company is really on: the paid, running subscription. Not an unfinished checkout,
 * a failed payment or a plan that starts later. Without one: the plan chosen at sign-up (trial)
 * or the last paid plan (expired).
 */
export function currentPlanOf(
  t: { status: string; settings: unknown; subscriptions?: any[] },
  now = new Date(),
): {
  /** The plan's own code (a custom plan keeps its code) */
  plan: string;
  /** Built-in plan it is filed under */
  tier: 'STARTER' | 'PROFESSIONAL' | 'ENTERPRISE';
  sub: any | null;
  state: 'PAID' | 'TRIAL' | 'EXPIRED' | 'NONE';
} {
  const tierOf = (v: unknown) => {
    const p = String(v ?? '').toUpperCase();
    return (p === 'PROFESSIONAL' || p === 'ENTERPRISE' ? p : 'STARTER') as 'STARTER' | 'PROFESSIONAL' | 'ENTERPRISE';
  };
  const subs = t.subscriptions ?? [];
  const live = subs.find((s) => s.status === 'ACTIVE' && new Date(s.endsAt) > now);
  if (live) return { plan: planCodeOf(live), tier: tierOf(live.plan), sub: live, state: 'PAID' };
  const last = subs.find((s) => s.status === 'ACTIVE' || s.status === 'EXPIRED');
  if (t.status === 'TRIAL' || !last) {
    const chosen = String(((t.settings as Record<string, any>) || {}).selectedPlan || 'STARTER').toUpperCase();
    return { plan: chosen, tier: tierOf(chosen), sub: null, state: t.status === 'TRIAL' ? 'TRIAL' : 'NONE' };
  }
  return { plan: planCodeOf(last), tier: tierOf(last.plan), sub: last, state: 'EXPIRED' };
}

/** Access given by Kalpak by hand (Super Admin), not bought online */
export function isManualAccess(sub: { metadata?: unknown } | null | undefined): boolean {
  return ((sub?.metadata as Record<string, unknown> | undefined)?.source ?? null) === 'MANUAL';
}

/** "Infosys Ltd." -> "infosys-ltd" */
export function slugForCompany(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/, '');
}

/** "2027-03-31" -> the end of that day in India; a full date-time is used as given */
export function endOfAccessDay(value: string): Date {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T23:59:59+05:30`) : new Date(value);
}

@Injectable()
export class TenantsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly mailService: MailService,
    @Optional() private readonly entitlements?: EntitlementsService,
  ) {}

  /**
   * Refuses switching ON settings the company's plan does not include. Unchanged values always
   * pass, so a company that already has a setting can keep saving the page.
   */
  private async assertPlanAllowsPolicy(tenantId: string, dto: any) {
    if (!this.entitlements) return;
    const current = await this.prisma.tenantPolicy.findUnique({ where: { tenantId } });
    if (!current) return;
    const changed = (key: string) => dto[key] !== undefined && dto[key] !== (current as any)[key];
    const checks: Array<[boolean, FeatureKey]> = [
      [changed('assignmentStrategy') && dto.assignmentStrategy !== 'MANUAL_DEPT_HEAD', 'autoAssignment'],
      [changed('aiRoutingEnabled') && dto.aiRoutingEnabled === true, 'aiRouting'],
      [changed('notificationChannels') && ['WHATSAPP', 'BOTH'].includes(dto.notificationChannels), 'whatsappNotifications'],
      [changed('allowEmployeeOnBehalf') && dto.allowEmployeeOnBehalf === true, 'employeeOnBehalf'],
      [
        ['slaHoursCritical', 'slaHoursHigh', 'slaHoursMedium', 'slaHoursLow', 'escalateHeadAfterHours', 'escalateAdminsAfterHours'].some(
          (k) => dto[k] !== undefined && (dto[k] ?? null) !== ((current as any)[k] ?? null),
        ),
        'customSla',
      ],
      [changed('escalationEnabled') && dto.escalationEnabled === true, 'ticketAgingAlerts'],
    ];
    for (const [needed, feature] of checks) {
      if (needed) await this.entitlements.require(tenantId, feature);
    }
  }

  async getTenantDetails(tenantId: string) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        settings: true,
        createdAt: true,
        updatedAt: true,
        deletedAt: true,
      },
    });

    if (!tenant || tenant.deletedAt !== null) {
      throw new NotFoundException('Tenant not found');
    }

    return {
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      status: tenant.status,
      settings: tenant.settings,
      createdAt: tenant.createdAt,
      updatedAt: tenant.updatedAt,
    };
  }

  async getTenantBySubdomain(subdomain: string) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { slug: subdomain.toLowerCase() },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        settings: true,
        createdAt: true,
        deletedAt: true,
      },
    });

    if (!tenant || tenant.deletedAt !== null || tenant.status === TenantStatus.CANCELLED) {
      throw new NotFoundException(`Tenant organization with subdomain "${subdomain}" not found`);
    }

    const settings = (tenant.settings as any) || {};
    return {
      id: tenant.id,
      name: tenant.name,
      slug: tenant.slug,
      status: tenant.status,
      settings: tenant.settings,
      logoUrl: settings.logoUrl || null,
      primaryColor: settings.primaryColor || null,
    };
  }

  async updateTenantProfile(
    tenantId: string,
    actorId: string,
    dto: {
      name?: string;
      logoUrl?: string;
      address?: string;
      phone?: string;
      website?: string;
      supportEmail?: string;
      primaryColor?: string;
      city?: string;
      state?: string;
      country?: string;
      pincode?: string;
      timezone?: string;
      dateTimeFormat?: string;
      workingDays?: string[];
      businessHours?: string;
      businessHoursStart?: string;
      businessHoursEnd?: string;
      holidays?: Array<{ name: string; date: string }>;
      serviceCategories?: any[];
      priorities?: any[];
      assignmentRules?: any[];
      notificationPreferences?: Record<string, any>;
      supportRequests?: any[];
      customerChannels?: Record<string, any>;
    }
  ) {
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
    });

    if (!tenant || tenant.deletedAt !== null) {
      throw new NotFoundException('Tenant organization not found');
    }

    // Validate timezone if provided
    let validatedTimezone = dto.timezone;
    if (dto.timezone !== undefined && dto.timezone !== null && dto.timezone.trim()) {
      const cleanTz = dto.timezone.trim();
      if (!isValidIanaTimezone(cleanTz)) {
        throw new BadRequestException(
          `Invalid timezone identifier "${cleanTz}". Please provide a valid IANA timezone identifier (e.g. "Asia/Kolkata", "America/New_York").`
        );
      }
      validatedTimezone = cleanTz;
    }

    // Validate and normalize phone number if provided
    let validatedPhone = dto.phone;
    if (dto.phone !== undefined && dto.phone !== null && dto.phone.trim()) {
      // A number without "+" belongs to the company's country (India by default)
      const settingsNow = (tenant.settings as Record<string, any>) || {};
      const phoneResult = normalizePhoneNumber(
        dto.phone.trim(),
        dto.country || settingsNow.companyProfile?.country || settingsNow.country,
      );
      if (!phoneResult.isValid) {
        throw new BadRequestException(
          phoneResult.error || `Invalid international phone number format: "${dto.phone}".`
        );
      }
      validatedPhone = phoneResult.e164 || dto.phone;
    }

    const currentSettings = (tenant.settings as Record<string, any>) || {};
    const updatedCompanyProfile = {
      ...(currentSettings.companyProfile || {}),
      name: dto.name?.trim() || currentSettings.companyProfile?.name || tenant.name,
      logoUrl: dto.logoUrl !== undefined ? dto.logoUrl : currentSettings.companyProfile?.logoUrl || currentSettings.logoUrl,
      address: dto.address !== undefined ? dto.address?.trim() : currentSettings.companyProfile?.address,
      phone: validatedPhone !== undefined ? validatedPhone : currentSettings.companyProfile?.phone,
      website: dto.website !== undefined ? dto.website?.trim() : currentSettings.companyProfile?.website,
      supportEmail: dto.supportEmail !== undefined ? dto.supportEmail?.trim() : currentSettings.companyProfile?.supportEmail,
      city: dto.city !== undefined ? dto.city?.trim() : currentSettings.companyProfile?.city,
      state: dto.state !== undefined ? dto.state?.trim() : currentSettings.companyProfile?.state,
      country: dto.country !== undefined ? dto.country?.trim() : currentSettings.companyProfile?.country || 'India',
      pincode: dto.pincode !== undefined ? dto.pincode?.trim() : currentSettings.companyProfile?.pincode,
      timezone: validatedTimezone !== undefined ? validatedTimezone : currentSettings.companyProfile?.timezone || 'Asia/Kolkata',
      dateTimeFormat: dto.dateTimeFormat !== undefined ? dto.dateTimeFormat : currentSettings.companyProfile?.dateTimeFormat || 'DD/MM/YYYY hh:mm A',
      workingDays: dto.workingDays !== undefined ? dto.workingDays : currentSettings.companyProfile?.workingDays || ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
      businessHours: dto.businessHours !== undefined ? dto.businessHours : currentSettings.companyProfile?.businessHours || '09:00 AM - 06:00 PM',
      businessHoursStart: dto.businessHoursStart !== undefined ? dto.businessHoursStart : currentSettings.companyProfile?.businessHoursStart || '09:00',
      businessHoursEnd: dto.businessHoursEnd !== undefined ? dto.businessHoursEnd : currentSettings.companyProfile?.businessHoursEnd || '18:00',
      holidays: dto.holidays !== undefined ? dto.holidays : currentSettings.companyProfile?.holidays || [],
    };

    const updatedSettings = {
      ...currentSettings,
      timezone: updatedCompanyProfile.timezone,
      phoneNumber: updatedCompanyProfile.phone,
      companyProfile: updatedCompanyProfile,
      logoUrl: dto.logoUrl !== undefined ? dto.logoUrl : currentSettings.logoUrl,
      primaryColor: dto.primaryColor !== undefined ? dto.primaryColor : currentSettings.primaryColor,
      serviceCategories: dto.serviceCategories !== undefined ? dto.serviceCategories : currentSettings.serviceCategories,
      priorities: dto.priorities !== undefined ? dto.priorities : currentSettings.priorities,
      assignmentRules: dto.assignmentRules !== undefined ? dto.assignmentRules : currentSettings.assignmentRules,
      notificationPreferences: dto.notificationPreferences !== undefined ? dto.notificationPreferences : currentSettings.notificationPreferences,
      supportRequests: dto.supportRequests !== undefined ? dto.supportRequests : currentSettings.supportRequests,
      customerChannels: dto.customerChannels !== undefined ? dto.customerChannels : currentSettings.customerChannels,
      basicSetupCompleted: true,
    };

    const updatedTenant = await this.prisma.tenant.update({
      where: { id: tenantId },
      data: {
        name: dto.name?.trim() || tenant.name,
        settings: updatedSettings,
      },
      select: {
        id: true,
        name: true,
        slug: true,
        status: true,
        settings: true,
        updatedAt: true,
      },
    });

    await this.auditService.record({
      tenantId,
      actorId,
      eventType: AuditEventType.TENANT_UPDATED,
      resourceType: 'TENANT',
      resourceId: tenantId,
      action: 'UPDATE_COMPANY_PROFILE',
      metadata: { name: updatedTenant.name, basicSetupCompleted: true },
    });

    return {
      id: updatedTenant.id,
      name: updatedTenant.name,
      slug: updatedTenant.slug,
      status: updatedTenant.status,
      settings: updatedTenant.settings,
      companyProfile: updatedCompanyProfile,
      updatedAt: updatedTenant.updatedAt,
    };
  }



  async switchTenant(
    userId: string,
    targetTenantId: string,
    sessionId: string,
    isSuperAdmin: boolean,
    ipAddress?: string,
    userAgent?: string
  ) {
    // 1. Verify tenant exists and is active
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: targetTenantId },
    });

    if (!tenant || tenant.deletedAt !== null) {
      throw new NotFoundException('Target tenant organization not found');
    }

    if (tenant.status === TenantStatus.CANCELLED || tenant.status === TenantStatus.SUSPENDED) {
      throw new ForbiddenException(`Cannot switch to tenant: Organization is ${tenant.status}`);
    }

    // 2. Verify user has membership in target tenant (or is super admin)
    let membershipRole: string | null = null;
    if (!isSuperAdmin) {
      const membership = await this.prisma.tenantMembership.findUnique({
        where: {
          uq_membership_tenant_user: {
            tenantId: targetTenantId,
            userId,
          },
        },
        include: { role: true },
      });

      if (!membership) {
        throw new ForbiddenException('You are not a member of the target tenant organization');
      }
      membershipRole = membership.role.name;
    } else {
      membershipRole = 'SUPER_ADMIN';
    }

    // 3. Update session activeTenantId
    await this.prisma.session.update({
      where: { id: sessionId },
      data: { activeTenantId: targetTenantId },
    });

    // 4. Audit event
    await this.auditService.record({
      tenantId: targetTenantId,
      actorId: userId,
      eventType: AuditEventType.TENANT_UPDATED,
      resourceType: 'SESSION',
      resourceId: sessionId,
      action: 'SWITCH_ACTIVE_TENANT',
      metadata: { targetTenantId, role: membershipRole },
      ipAddress,
      userAgent,
    });

    return {
      success: true,
      activeTenantId: targetTenantId,
      tenantName: tenant.name,
      tenantSlug: tenant.slug,
      role: membershipRole,
    };
  }

  // --------------------------------------------------------------------------
  // Client Admin Onboarding
  // --------------------------------------------------------------------------

  async getOnboardingState(tenantId: string | null | undefined) {
    if (!tenantId) {
      return {
        tenantName: 'Platform Superadmin',
        tenantSlug: 'superadmin',
        onboarding: {
          completed: true,
          currentStep: 9,
        },
      };
    }

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { settings: true, name: true, slug: true },
    });

    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    const settings = (tenant.settings as Record<string, any>) || {};
    const onboarding = settings.onboarding || {
      completed: false,
      currentStep: 1,
    };

    return {
      tenantName: tenant.name,
      tenantSlug: tenant.slug,
      onboarding,
    };
  }

  async updateOnboardingState(tenantId: string | null | undefined, actorId: string, dto: UpdateOnboardingDto) {
    if (!tenantId) {
      throw new BadRequestException('A valid active organization must be selected for onboarding operations');
    }

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
    });

    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    const currentSettings = (tenant.settings as Record<string, any>) || {};
    const currentOnboarding = currentSettings.onboarding || {};

    const updatedOnboarding = {
      ...currentOnboarding,
      ...dto,
      currentStep: dto.currentStep !== undefined ? dto.currentStep : currentOnboarding.currentStep || 1,
      completed: dto.completed !== undefined ? dto.completed : currentOnboarding.completed || false,
    };

    const newSettings = {
      ...currentSettings,
      onboarding: updatedOnboarding,
    };

    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: { settings: newSettings },
    });

    await this.auditService.record({
      tenantId,
      actorId,
      eventType: AuditEventType.ONBOARDING_UPDATED,
      resourceType: 'TENANT',
      resourceId: tenantId,
      action: 'UPDATE_ONBOARDING',
      metadata: { step: updatedOnboarding.currentStep, completed: updatedOnboarding.completed },
    });

    return {
      success: true,
      onboarding: updatedOnboarding,
    };
  }

  async completeOnboarding(tenantId: string | null | undefined, actorId: string) {
    if (!tenantId) {
      throw new BadRequestException('A valid active organization must be selected for onboarding operations');
    }

    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
    });

    if (!tenant) {
      throw new NotFoundException('Tenant not found');
    }

    const currentSettings = (tenant.settings as Record<string, any>) || {};
    const updatedOnboarding = {
      ...(currentSettings.onboarding || {}),
      completed: true,
      currentStep: 9,
    };

    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: {
        settings: {
          ...currentSettings,
          onboarding: updatedOnboarding,
        },
      },
    });

    await this.auditService.record({
      tenantId,
      actorId,
      eventType: AuditEventType.ONBOARDING_COMPLETED,
      resourceType: 'TENANT',
      resourceId: tenantId,
      action: 'COMPLETE_ONBOARDING',
    });

    return {
      success: true,
      message: 'Onboarding completed successfully!',
      onboarding: updatedOnboarding,
    };
  }

  // --------------------------------------------------------------------------
  // Employee Invitations
  // --------------------------------------------------------------------------

  async createInvitation(
    tenantId: string,
    actorId: string,
    dto: CreateInvitationDto,
    options: { departmentId?: string } = {},
  ) {
    try {
      const email = dto.email.trim().toLowerCase();

    // 1. Verify tenant exists
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
    });
    if (!tenant) {
      throw new NotFoundException('Tenant organization not found');
    }

    // 2. Check if user already a member of THIS tenant
    const existingUser = await this.prisma.user.findUnique({ where: { email } });
    if (existingUser) {
      const existingMembership = await this.prisma.tenantMembership.findUnique({
        where: {
          uq_membership_tenant_user: {
            tenantId,
            userId: existingUser.id,
          },
        },
      });
      if (existingMembership) {
        throw new ConflictException('This user is already an active member of this organization');
      }
    }

    // 3. Resolve Role (with baseline RBAC fallback if role is missing in DB)
    let roleRecord = await this.prisma.role.findFirst({
      where: {
        name: dto.role,
        OR: [{ tenantId }, { tenantId: null }],
      },
    });

    if (!roleRecord) {
      await this.prisma.ensureBaselineRbac();
      roleRecord = await this.prisma.role.findFirst({
        where: {
          name: dto.role,
          OR: [{ tenantId }, { tenantId: null }],
        },
      });
    }

    if (!roleRecord) {
      throw new BadRequestException(`Role "${dto.role}" is invalid or not found in system permissions`);
    }

    // 3.5. Enforce Starter Plan Max Employee / Technicians Quota (applicable to staff roles)
    if (roleRecord.name !== 'CLIENT_ADMIN') {
      const policy = await this.prisma.tenantPolicy.findUnique({ where: { tenantId } });
      // Plan quota with the Super Admin's extra (or fewer) for this company
      const maxQuota = effectiveUserQuota(policy, 5);
      const currentActiveEmployees = await this.prisma.tenantMembership.count({
        where: {
          tenantId,
          role: { name: { in: ['SUPPORT_EMPLOYEE', 'DEPARTMENT_ADMIN'] } },
          user: { deletedAt: null },
        },
      });
      if (currentActiveEmployees >= maxQuota) {
        throw new BadRequestException(
          `Your organization has reached the ${maxQuota}-technician limit for your current subscription plan. Please upgrade to add more team members.`
        );
      }
      // The plan's own staff limit (also covers trials and custom plans)
      await this.entitlements?.requireWithinLimit(tenantId, 'maxUsers', currentActiveEmployees);
    }

    // 4. Invalidate existing pending invitations for this email in this tenant
    await this.prisma.invitation.updateMany({
      where: {
        tenantId,
        email: { equals: email, mode: 'insensitive' },
        acceptedAt: null,
        revokedAt: null,
      },
      data: { revokedAt: new Date() },
    });

    // 5. Generate secure token & validate actor to avoid FK violation
    const rawToken = generateSessionToken();
    const tokenHash = hashToken(rawToken);
    const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days

    let validActorId: string | null = null;
    if (actorId) {
      const actorExists = await this.prisma.user.findUnique({ where: { id: actorId }, select: { id: true } });
      if (actorExists) {
        validActorId = actorExists.id;
      }
    }

    const invitation = await this.prisma.invitation.create({
      data: {
        tenantId,
        email,
        roleId: roleRecord.id,
        department: dto.department?.trim() || null,
        departmentId: options.departmentId ?? null,
        fullName: dto.fullName?.trim() || null,
        phone: dto.phone?.trim() || null,
        tokenHash,
        invitedByUserId: validActorId,
        expiresAt,
      },
      include: {
        role: true,
      },
    });

    // 6. Send Invitation Email in real time
    const delivery = await this.mailService.sendInvitationEmail(
      email,
      rawToken,
      tenant.name,
      roleRecord.name,
      dto.department,
      dto.fullName,
      dto.phone
    );

    const inviteUrl = `${this.mailService.getWebBaseUrl()}/accept-invitation?token=${rawToken}`;

    // 7. Audit log
    await this.auditService.record({
      tenantId,
      actorId,
      eventType: AuditEventType.INVITATION_CREATED,
      resourceType: 'INVITATION',
      resourceId: invitation.id,
      action: 'INVITE_EMPLOYEE',
      metadata: {
        email,
        role: roleRecord.name,
        department: dto.department,
        emailDelivered: delivery.success,
        emailProvider: delivery.provider,
      },
    });

    const isSandboxRerouted = Boolean(delivery.sandboxRerouted);
    return {
      success: true,
      message: isSandboxRerouted
        ? `Resend sandbox restriction: delivered to verified account (${delivery.authorizedOwner}). To send directly to ${email}, add GMAIL_USER + GMAIL_APP_PASSWORD on Render or verify your domain in Resend.`
        : (delivery.success
          ? `Official invitation sent in real time to ${email}`
          : `Invitation created for ${email}. Outbound email delivery (${delivery.provider}): ${delivery.error || 'Provider unconfigured'}.`),
      invitation: {
        id: invitation.id,
        email: invitation.email,
        role: roleRecord.name,
        department: invitation.department,
        fullName: invitation.fullName,
        phone: invitation.phone,
        expiresAt: invitation.expiresAt,
        token: rawToken,
        inviteUrl,
        emailProvider: delivery.provider,
        emailDelivered: delivery.success,
        sandboxRerouted: isSandboxRerouted,
        authorizedOwner: delivery.authorizedOwner,
      },
    };
    } catch (err: any) {
      if (err instanceof NotFoundException || err instanceof BadRequestException || err instanceof ConflictException) {
        throw err;
      }
      throw new BadRequestException(err?.message || 'Failed to dispatch invitation. Please verify email address.');
    }
  }

  // --------------------------------------------------------------------------
  // Team invitations: department heads invite support employees into their department
  // --------------------------------------------------------------------------

  /** Departments the caller may invite into: all for client admins, headed ones for heads. */
  private async managedDepartmentIds(tenantId: string, actorId: string, actorRole?: string): Promise<string[] | 'ALL'> {
    if (actorRole === SystemRole.CLIENT_ADMIN) return 'ALL';
    const headed = await this.prisma.department.findMany({
      where: { tenantId, headUserId: actorId, deletedAt: null },
      select: { id: true },
    });
    return headed.map((d) => d.id);
  }

  private async assertCanManageDepartment(tenantId: string, actorId: string, actorRole: string | undefined, departmentId: string) {
    const managed = await this.managedDepartmentIds(tenantId, actorId, actorRole);
    if (managed !== 'ALL' && !managed.includes(departmentId)) {
      throw new ForbiddenException('You can only invite employees into a department you head');
    }
  }

  async createTeamInvitation(tenantId: string, actorId: string, actorRole: string | undefined, dto: CreateTeamInvitationDto) {
    const dept = await this.prisma.department.findFirst({
      where: { id: dto.departmentId, tenantId, deletedAt: null },
      select: { id: true, name: true },
    });
    if (!dept) throw new NotFoundException('Department not found in this organization');
    await this.assertCanManageDepartment(tenantId, actorId, actorRole, dept.id);

    // Always a support employee: a department head cannot create admins or other heads
    return this.createInvitation(
      tenantId,
      actorId,
      {
        email: dto.email,
        role: SystemRole.SUPPORT_EMPLOYEE,
        department: dept.name,
        fullName: dto.fullName,
        phone: dto.phone,
        designation: dto.designation,
      },
      { departmentId: dept.id },
    );
  }

  /** Pending employee invitations for the departments the caller manages. */
  async listTeamInvitations(tenantId: string, actorId: string, actorRole: string | undefined, departmentId?: string) {
    const managed = await this.managedDepartmentIds(tenantId, actorId, actorRole);
    let ids: string[] | 'ALL' = managed;
    if (departmentId) {
      if (managed !== 'ALL' && !managed.includes(departmentId)) {
        throw new ForbiddenException('You can only view invitations for a department you head');
      }
      ids = [departmentId];
    }
    if (ids !== 'ALL' && ids.length === 0) return [];

    const invitations = await this.prisma.invitation.findMany({
      where: {
        tenantId,
        acceptedAt: null,
        revokedAt: null,
        role: { name: SystemRole.SUPPORT_EMPLOYEE },
        ...(ids !== 'ALL' && { departmentId: { in: ids } }),
      },
      include: { role: true, invitedBy: { select: { fullName: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return invitations.map((inv) => ({
      id: inv.id,
      email: inv.email,
      fullName: inv.fullName,
      phone: inv.phone,
      role: inv.role.name,
      department: inv.department,
      departmentId: inv.departmentId,
      invitedBy: inv.invitedBy?.fullName || 'Administrator',
      expiresAt: inv.expiresAt,
      isExpired: inv.expiresAt.getTime() < Date.now(),
      createdAt: inv.createdAt,
    }));
  }

  /** Loads an employee invitation the caller is allowed to manage (404 otherwise). */
  private async getManagedTeamInvitation(tenantId: string, invitationId: string, actorId: string, actorRole?: string) {
    const invitation = await this.prisma.invitation.findFirst({
      where: { id: invitationId, tenantId },
      select: { id: true, departmentId: true, role: { select: { name: true } } },
    });
    const managed = invitation ? await this.managedDepartmentIds(tenantId, actorId, actorRole) : [];
    const allowed =
      invitation &&
      invitation.role.name === SystemRole.SUPPORT_EMPLOYEE &&
      (managed === 'ALL' || (invitation.departmentId !== null && managed.includes(invitation.departmentId)));
    if (!allowed) throw new NotFoundException('Invitation not found');
    return invitation;
  }

  async revokeTeamInvitation(tenantId: string, invitationId: string, actorId: string, actorRole?: string) {
    await this.getManagedTeamInvitation(tenantId, invitationId, actorId, actorRole);
    return this.revokeInvitation(tenantId, invitationId, actorId);
  }

  async resendTeamInvitation(tenantId: string, invitationId: string, actorId: string, actorRole?: string) {
    await this.getManagedTeamInvitation(tenantId, invitationId, actorId, actorRole);
    return this.resendInvitation(tenantId, invitationId, actorId);
  }

  async listInvitations(tenantId: string) {
    // Auto-reconcile: If any pending invitation belongs to an email that is already an active member of this tenant,
    // automatically mark those invitations as accepted so they are immediately removed from pending!
    try {
      const activeMembers = await this.prisma.tenantMembership.findMany({
        where: { tenantId },
        include: { user: { select: { email: true } } },
      });
      const activeEmails = activeMembers
        .map((m) => m.user?.email?.toLowerCase().trim())
        .filter((e): e is string => Boolean(e));

      if (activeEmails.length > 0) {
        await this.prisma.invitation.updateMany({
          where: {
            tenantId,
            email: { in: activeEmails },
            acceptedAt: null,
          },
          data: {
            acceptedAt: new Date(),
          },
        });
      }
    } catch {
      // Non-fatal reconciliation fallback
    }

    const invitations = await this.prisma.invitation.findMany({
      where: {
        tenantId,
        acceptedAt: null,
        revokedAt: null,
      },
      include: {
        role: true,
        invitedBy: {
          select: {
            fullName: true,
            email: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return invitations.map((inv) => ({
      id: inv.id,
      email: inv.email,
      fullName: inv.fullName,
      phone: inv.phone,
      role: inv.role.name,
      department: inv.department,
      invitedBy: inv.invitedBy?.fullName || 'Administrator',
      expiresAt: inv.expiresAt,
      createdAt: inv.createdAt,
    }));
  }

  async revokeInvitation(tenantId: string, invitationId: string, actorId: string) {
    const invitation = await this.prisma.invitation.findFirst({
      where: { id: invitationId, tenantId },
    });

    if (!invitation) {
      throw new NotFoundException('Invitation not found');
    }

    if (invitation.acceptedAt !== null) {
      throw new BadRequestException('Cannot revoke an invitation that has already been accepted');
    }

    await this.prisma.invitation.update({
      where: { id: invitationId },
      data: { revokedAt: new Date() },
    });

    await this.auditService.record({
      tenantId,
      actorId,
      eventType: AuditEventType.INVITATION_REVOKED,
      resourceType: 'INVITATION',
      resourceId: invitationId,
      action: 'REVOKE_INVITATION',
      metadata: { email: invitation.email },
    });

    return {
      success: true,
      message: 'Invitation revoked successfully',
    };
  }

  async resendInvitation(tenantId: string, invitationId: string, actorId: string) {
    try {
      const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(invitationId);
      if (!isUuid) {
        throw new NotFoundException('Invitation not found or invalid format');
      }

      const invitation = await this.prisma.invitation.findFirst({
        where: { id: invitationId, tenantId },
        include: { role: true, tenant: true },
      });

      if (!invitation) {
        throw new NotFoundException('Invitation not found');
      }

      if (invitation.acceptedAt !== null) {
        throw new BadRequestException('This invitation has already been accepted');
      }

      const rawToken = generateSessionToken();
      const tokenHash = hashToken(rawToken);
      const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

      const updated = await this.prisma.invitation.update({
        where: { id: invitationId },
        data: {
          tokenHash,
          expiresAt,
          revokedAt: null,
        },
      });

      const orgName = invitation.tenant?.name || 'Kalpak Solutions';
      const roleName = invitation.role?.name || 'DEPARTMENT_ADMIN';

      const delivery = await this.mailService.sendInvitationEmail(
        invitation.email,
        rawToken,
        orgName,
        roleName,
        invitation.department || undefined,
        invitation.fullName || undefined,
        invitation.phone || undefined
      );

      const inviteUrl = `${this.mailService.getWebBaseUrl()}/accept-invitation?token=${rawToken}`;

      let validActorId: string | null = null;
      if (actorId) {
        const actorExists = await this.prisma.user.findUnique({ where: { id: actorId }, select: { id: true } });
        if (actorExists) validActorId = actorExists.id;
      }

      await this.auditService.record({
        tenantId,
        actorId: validActorId,
        eventType: AuditEventType.INVITATION_CREATED,
        resourceType: 'INVITATION',
        resourceId: invitationId,
        action: 'RESEND_INVITATION',
        metadata: {
          email: invitation.email,
          emailDelivered: delivery.success,
          provider: delivery.provider,
        },
      });

      const isSandboxRerouted = Boolean(delivery.sandboxRerouted);
      return {
        success: true,
        message: isSandboxRerouted
          ? `Resend sandbox notice: test copy delivered to verified account (${delivery.authorizedOwner}).`
          : (delivery.success
            ? `Invitation resent in real time to ${invitation.email}`
            : `Fresh invitation token generated. Email delivery attempt (${delivery.provider}): ${delivery.error || 'Provider unconfigured'}.`),
        expiresAt: updated.expiresAt,
        token: rawToken,
        inviteUrl,
        emailProvider: delivery.provider,
        emailDelivered: delivery.success,
        sandboxRerouted: isSandboxRerouted,
        authorizedOwner: delivery.authorizedOwner,
      };
    } catch (err: any) {
      if (err instanceof NotFoundException || err instanceof BadRequestException || err instanceof ConflictException) {
        throw err;
      }
      throw new BadRequestException(err?.message || 'Failed to resend invitation. Please try again.');
    }
  }

  // --------------------------------------------------------------------------
  // Tenant Configuration Matrix & Policy
  // --------------------------------------------------------------------------

  async getTenantPolicy(tenantId: string) {
    let policy = await this.prisma.tenantPolicy.findUnique({
      where: { tenantId },
    });

    if (!policy) {
      // Auto-provision default policy
      policy = await this.prisma.tenantPolicy.create({
        data: {
          tenantId,
          businessType: 'BOTH',
          purposeOfUse: 'BOTH',
          allowCustomerToRaise: true,
          allowEmployeeOnBehalf: true,
          assignmentStrategy: 'MANUAL_DEPT_HEAD',
          closureAuthority: 'SUPPORT_EMPLOYEE',
          tolerableOpenDays: 3,
          notificationChannels: 'EMAIL',
          platformAccess: 'BOTH',
          pushNotifications: true,
          maxUsersQuota: 25,
        },
      });
    }

    return policy;
  }

  async updateTenantPolicy(
    tenantId: string,
    actorId: string,
    dto: any,
    options: { allowPlatformFields: boolean } = { allowPlatformFields: false },
  ) {
    // Ensure policy exists
    await this.getTenantPolicy(tenantId);

    // Subscription dates and user quota are billing controls: only the platform (super admin)
    // may change them. Without this a client admin could extend their own subscription.
    if (!options.allowPlatformFields) {
      dto = { ...dto };
      delete dto.subscriptionEndsAt;
      delete dto.subscriptionStartsAt;
      delete dto.maxUsersQuota;
    }

    if (!options.allowPlatformFields) {
      await this.assertPlanAllowsPolicy(tenantId, dto);
    }
    // Features are managed by the platform only
    delete dto.featureOverrides;

    // Ticket prefix: upper case letters; empty = from the company name
    if (dto.ticketPrefix !== undefined) {
      const prefix = String(dto.ticketPrefix ?? '').trim().toUpperCase();
      dto.ticketPrefix = prefix || null;
    }

    // Urgency words: trimmed, lower case, no blanks or repeats; a word belongs to one level only
    const seenWords = new Set<string>();
    for (const key of ['priorityWordsCritical', 'priorityWordsHigh', 'priorityWordsLow']) {
      if (!Array.isArray(dto[key])) continue;
      dto[key] = (dto[key] as string[])
        .map((w) => String(w).trim().toLowerCase().replace(/\s+/g, ' '))
        .filter((w) => w.length >= 2 && !seenWords.has(w) && (seenWords.add(w), true));
    }

    if (dto.escalateHeadAfterHours && dto.escalateAdminsAfterHours && dto.escalateAdminsAfterHours < dto.escalateHeadAfterHours) {
      throw new BadRequestException('Admins should be alerted after the department head, not before');
    }

    if (dto.defaultDepartmentId) {
      const dept = await this.prisma.department.findFirst({
        where: { id: dto.defaultDepartmentId, tenantId, deletedAt: null },
        select: { id: true },
      });
      if (!dept) throw new BadRequestException('Default department does not belong to this organization');
    }

    const updated = await this.prisma.tenantPolicy.update({
      where: { tenantId },
      data: {
        ...dto,
        subscriptionEndsAt: dto.subscriptionEndsAt !== undefined
          ? (dto.subscriptionEndsAt ? new Date(dto.subscriptionEndsAt) : null)
          : undefined,
      },
    });

    await this.auditService.record({
      tenantId,
      actorId,
      eventType: AuditEventType.POLICY_UPDATED,
      resourceType: 'TENANT_POLICY',
      resourceId: updated.id,
      action: 'UPDATE_POLICY',
      metadata: { ...dto },
    });

    return updated;
  }

  // --------------------------------------------------------------------------
  // Super Admin Platform Overview Metrics (Real Database Queries)
  // --------------------------------------------------------------------------

  async getPlatformOverview(isSuperAdmin: boolean) {
    if (!isSuperAdmin) {
      throw new ForbiddenException('Super Administrator authorization required');
    }

    const startOfMonth = new Date();
    startOfMonth.setDate(1);
    startOfMonth.setHours(0, 0, 0, 0);

    const now = new Date();
    const inThreeDays = new Date();
    inThreeDays.setDate(now.getDate() + 3);

    const [dbTenants, dbSubscriptions, dbFailedPayments, dbAuditEvents] = await Promise.all([
      this.prisma.tenant.findMany({
        where: { deletedAt: null },
        include: {
          // Paid records only; see currentPlanOf
          subscriptions: {
            where: { status: { in: ['ACTIVE', 'EXPIRED'] } },
            orderBy: { createdAt: 'desc' },
            take: 5,
          },
          policy: true,
          memberships: {
            include: {
              user: true,
              role: true,
            },
          },
          departments: true,
          customers: true,
          tickets: true,
          auditEvents: {
            orderBy: { createdAt: 'desc' },
            take: 10,
            include: {
              actor: {
                select: { fullName: true, email: true },
              },
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.subscription.findMany({
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.paymentTransaction.findMany({
        where: {
          status: 'FAILED',
        },
      }),
      this.prisma.auditEvent.findMany({
        where: {
          tenantId: { not: null },
          tenant: { deletedAt: null },
          // Exclude internal authentication/login events - only show customer business actions
          eventType: {
            notIn: [
              'AUTH_LOGIN_SUCCESS',
              'AUTH_MFA_ENABLED',
              'BOOTSTRAP_STARTED',
              'BOOTSTRAP_COMPLETED',
              'USER_LOGGED_IN',
              'USER_LOGGED_OUT',
              'SESSION_REFRESHED',
              'USER_LOGGED_IN_PASSWORD',
            ],
          },
        },
        take: 30,
        orderBy: { createdAt: 'desc' },
        include: {
          tenant: {
            select: { id: true, name: true, slug: true, status: true },
          },
        },
      }),
    ]);

    // 1. Real Client Tenant Overview Counts
    const totalTenants = dbTenants.length;
    const activeTenants = dbTenants.filter((t) => t.status === TenantStatus.ACTIVE).length;
    const trialTenants = dbTenants.filter((t) => t.status === TenantStatus.TRIAL).length;
    const expiredTenants = dbTenants.filter((t) => (t.status as string) === 'EXPIRED').length;
    const suspendedTenants = dbTenants.filter(
      (t) => t.status === TenantStatus.SUSPENDED || t.status === TenantStatus.CANCELLED
    ).length;

    const planNames = new Map<string, string>(
      ((await (this.prisma as any).subscriptionPlan.findMany({ select: { code: true, name: true } }).catch(() => [])) as any[]).map(
        (p) => [String(p.code).toUpperCase(), String(p.name)],
      ),
    );
    const nameOfPlan = (code: string) => planNames.get(code) ?? planLabel(code);

    // 2. Real Plan Breakdown
    let starterCount = 0;
    let professionalCount = 0;
    let enterpriseCount = 0;
    let customCount = 0;

    for (const tenant of dbTenants) {
      const { tier: plan, plan: code } = currentPlanOf(tenant, now);

      if (isCustomPlanCode(code)) {
        customCount++;
      } else if (plan === 'ENTERPRISE') {
        enterpriseCount++;
      } else if (plan === 'PROFESSIONAL') {
        professionalCount++;
      } else {
        starterCount++;
      }
    }

    // 3. Real Revenue & Velocity Metrics
    let mrr = 0;
    for (const sub of dbSubscriptions) {
      if (sub.status === 'ACTIVE' && new Date(sub.endsAt) > now) {
        const amt = Number(sub.amount) || 0;
        if (sub.billingCycle === 'ANNUAL') {
          mrr += Math.round(amt / 12);
        } else {
          mrr += amt;
        }
      }
    }

    const arr = mrr * 12;

    const newSubscriptionsThisMonth = dbSubscriptions.filter(
      (s) => new Date(s.createdAt) >= startOfMonth
    ).length || dbTenants.filter((t) => new Date(t.createdAt) >= startOfMonth).length;

    const renewalsThisMonth = dbSubscriptions.filter(
      (s) => s.status === 'ACTIVE' && new Date(s.updatedAt) >= startOfMonth && new Date(s.createdAt) < startOfMonth
    ).length;

    const cancellationsThisMonth = dbSubscriptions.filter(
      (s) => s.status === 'CANCELLED' && new Date(s.updatedAt) >= startOfMonth
    ).length + dbTenants.filter((t) => t.status === TenantStatus.CANCELLED && new Date(t.updatedAt) >= startOfMonth).length;

    const churnRate = activeTenants > 0
      ? `${((cancellationsThisMonth / activeTenants) * 100).toFixed(1)}%`
      : '0.0%';

    const trialsExpiringSoon = dbSubscriptions.filter(
      (s) => s.status === 'TRIAL' && new Date(s.endsAt) <= inThreeDays && new Date(s.endsAt) >= now
    ).length + dbTenants.filter((t) => t.status === TenantStatus.TRIAL).length;

    const paymentsRequiringAttention = dbFailedPayments.length;

    // 4. Real Recent Customer & Client Admin Activity Stream (No login spam)
    const recentActivity: Array<{
      id: string;
      tenantName: string;
      tenantSlug: string;
      action: string;
      badge: string;
      variant: 'emerald' | 'blue' | 'red' | 'orange' | 'purple';
      timestamp: string;
    }> = [];

    const formatTimeAgo = (date: Date) => {
      const seconds = Math.floor((now.getTime() - new Date(date).getTime()) / 1000);
      if (seconds < 60) return 'Just now';
      const minutes = Math.floor(seconds / 60);
      if (minutes < 60) return `${minutes} min${minutes > 1 ? 's' : ''} ago`;
      const hours = Math.floor(minutes / 60);
      if (hours < 24) return `${hours} hour${hours > 1 ? 's' : ''} ago`;
      const days = Math.floor(hours / 24);
      if (days < 7) return `${days} day${days > 1 ? 's' : ''} ago`;
      return new Date(date).toLocaleDateString('en-IN', { month: 'short', day: 'numeric' });
    };

    if (dbAuditEvents && dbAuditEvents.length > 0) {
      for (const evt of dbAuditEvents) {
        if (!evt.tenant) continue;
        const tName = evt.tenant.name;
        const tSlug = evt.tenant.slug;

        let action = evt.action.replace(/_/g, ' ').toLowerCase();
        action = action.charAt(0).toUpperCase() + action.slice(1);
        let badge = 'Client Action';
        let variant: 'emerald' | 'blue' | 'red' | 'orange' | 'purple' = 'emerald';

        if (evt.eventType.includes('TENANT_CREATED') || evt.action.includes('REGISTER')) {
          badge = 'New Registration';
          variant = 'emerald';
          action = 'Client registered organization';
        } else if (evt.eventType.includes('SUBSCRIPTION_RENEW') || evt.action.includes('RENEW')) {
          badge = 'Renewed';
          variant = 'emerald';
          action = 'Subscription renewed';
        } else if (evt.eventType.includes('SUBSCRIPTION') || evt.action.includes('TRIAL')) {
          badge = 'Trial Started';
          variant = 'blue';
          action = 'Trial started';
        } else if (evt.eventType.includes('FAIL') || evt.action.includes('FAIL')) {
          badge = 'Payment Failed';
          variant = 'red';
          action = 'Subscription payment failed';
        } else if (evt.eventType.includes('UPDATE_COMPANY') || evt.action.includes('PROFILE')) {
          badge = 'Profile Setup';
          variant = 'orange';
          action = 'Company profile configured';
        } else if (evt.eventType.includes('INVITATION')) {
          badge = 'Team Member';
          variant = 'blue';
          action = 'Staff invitation sent';
        } else {
          continue; // Skip any non-customer actions
        }

        recentActivity.push({
          id: evt.id,
          tenantName: tName,
          tenantSlug: tSlug,
          action,
          badge,
          variant,
          timestamp: formatTimeAgo(evt.createdAt),
        });
      }
    }

    // Populate with real registered client tenants (customer companies)
    for (const t of dbTenants) {
      if (!recentActivity.some((a) => a.tenantSlug === t.slug)) {
        const cur = currentPlanOf(t, now);
        const planName = nameOfPlan(cur.plan);
        const isTrial = t.status === TenantStatus.TRIAL;

        recentActivity.push({
          id: `tenant-${t.id}`,
          tenantName: t.name,
          tenantSlug: t.slug,
          action: isTrial ? `${planName} trial started` : 'Account activated & operational',
          badge: isTrial ? 'Trial Started' : 'Account Activated',
          variant: isTrial ? 'blue' : 'emerald',
          timestamp: formatTimeAgo(t.createdAt),
        });
      }
    }

    return {
      overview: {
        totalTenants,
        activeTenants,
        trialTenants,
        expiredTenants,
        suspendedTenants,
      },
      planBreakdown: {
        starter: starterCount,
        professional: professionalCount,
        enterprise: enterpriseCount,
        custom: customCount,
      },
      revenueMetrics: {
        mrr,
        arr,
        newSubscriptionsThisMonth,
        renewalsThisMonth,
        cancellationsThisMonth,
        churnRate,
        trialsExpiringSoon,
        paymentsRequiringAttention,
      },
      recentActivity: recentActivity.slice(0, 10),
      tenants: dbTenants.slice(0, 50).map((t) => {
        const cur = currentPlanOf(t, now);
        const sub = cur.sub;
        const settings = (t.settings as Record<string, any>) || {};
        const plan = cur.plan;
        const adminMember =
          t.memberships?.find((m) => m.role?.name?.toUpperCase().includes('ADMIN')) || t.memberships?.[0];
        const adminUser = adminMember?.user;

        return {
          id: t.id,
          name: t.name,
          displayName: settings.displayName || t.name,
          industry: settings.industry || 'IT & Services',
          clientAdminName: adminUser?.fullName || 'Not specified',
          clientAdminEmail: adminUser?.email || settings.businessEmail || 'Not specified',
          contactPhone: adminUser?.phoneNumber || settings.phoneNumber || settings.phone || 'Not provided',
          status: t.status,
          // Why and since when a company is paused (EXPIRED), and its trial end date
          billingStatus: {
            expiredAt: typeof settings.expiredAt === 'string' ? settings.expiredAt : null,
            expiredReason: typeof settings.expiredReason === 'string' ? settings.expiredReason : null,
            expiredText: (t.status as string) === 'EXPIRED' ? expiredText(settings.expiredReason) : null,
            unpaidDays:
              (t.status as string) === 'EXPIRED' && typeof settings.expiredAt === 'string'
                ? Math.max(0, Math.floor((now.getTime() - new Date(settings.expiredAt).getTime()) / 86_400_000))
                : null,
            longUnpaid:
              (t.status as string) === 'EXPIRED' && typeof settings.expiredAt === 'string'
                ? now.getTime() - new Date(settings.expiredAt).getTime() >= LONG_UNPAID_DAYS * 86_400_000
                : false,
            trialEndsAt: typeof settings.trialEndsAt === 'string' ? settings.trialEndsAt : null,
            trialDenied: typeof settings.trialDenied === 'string',
          },
          plan,
          planName: isCustomPlanCode(plan) || settings.accessType === 'CUSTOM' ? 'Custom' : nameOfPlan(plan),
          planState: cur.state,
          // MANUAL = access given by the Super Admin; otherwise bought (PAID), trial or expired
          accessType:
            isCustomPlanCode(plan) || (cur.state !== 'PAID' && settings.accessType === 'CUSTOM')
              ? 'CUSTOM'
              : cur.state === 'PAID' && isManualAccess(sub)
                ? 'MANUAL'
                : cur.state,
          billingCycle: sub?.billingCycle || 'ANNUAL',
          amount: sub ? Number(sub.amount) || 0 : (cur.tier === 'ENTERPRISE' ? 143988 : cur.tier === 'PROFESSIONAL' ? 67188 : 28788),
          startsAt: sub?.startsAt || t.createdAt,
          endsAt: sub?.endsAt || (t.policy?.subscriptionEndsAt) || null,
          createdAt: t.createdAt,
          policy: t.policy,
          maxUsersQuota: effectiveUserQuota(t.policy, cur.tier === 'ENTERPRISE' ? 9999 : cur.tier === 'PROFESSIONAL' ? 25 : 5),
          // Super Admin changed features or limits for this company only
          customized:
            Object.keys((t.policy?.featureOverrides as object) || {}).length > 0 ||
            Object.keys(readLimitAdjustments(t.policy?.limitAdjustments)).length > 0,
          activeUsers: t.memberships?.length || 0,
          departmentsCount: t.departments?.length || 0,
          customersCount: t.customers?.length || 0,
          ticketsCount: t.tickets?.length || 0,
          website: settings.website || '',
          businessAddress: settings.addressLine1 || settings.address || '',
          country: settings.country || 'India',
          timezone: settings.timezone || 'Asia/Kolkata (IST)',
          members: (t.memberships || []).map((m: any) => ({
            id: m.id,
            fullName: m.user?.fullName || 'User',
            email: m.user?.email || '',
            phone: m.user?.phoneNumber || 'Not provided',
            role: m.role?.name || 'Member',
            isActive: m.user?.isActive ?? true,
            lastLoginAt: m.user?.lastLoginAt || null,
          })),
          auditLogs: (t.auditEvents || []).map((a: any) => ({
            id: a.id,
            action: a.action,
            actor: a.actor?.fullName || a.actor?.email || 'System',
            timestamp: new Date(a.createdAt).toLocaleString('en-IN'),
            details: `Action: ${a.action} (${a.eventType})`,
          })),
        };
      }),
    };
  }

  async updateTenantSubscription(
    tenantId: string,
    actorUserId: string,
    dto: {
      plan: string;
      billingCycle?: 'MONTHLY' | 'ANNUAL';
      status?: 'ACTIVE' | 'TRIAL' | 'EXPIRED' | 'CANCELLED';
      endsAt?: string;
      /** Access given by Kalpak (no payment): the plan is free for this company */
      manual?: boolean;
    }
  ) {
    this.entitlements?.invalidate(tenantId);
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      include: {
        subscriptions: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
        policy: true,
      },
    });

    if (!tenant) {
      throw new NotFoundException(`Tenant with id ${tenantId} not found`);
    }

    // Any plan the super admin created, built-in or custom
    const planInfo = await findPlan(this.prisma, dto.plan);
    if (!planInfo) throw new BadRequestException(`Plan '${dto.plan}' does not exist.`);
    dto = { ...dto, plan: planInfo.code };
    const tier = planInfo.tier;
    const planLimits = planInfo;
    const maxTechnicians = userQuotaOf(planInfo);
    const billingCycle = dto.billingCycle || 'ANNUAL';
    const listPrice = billingCycle === 'ANNUAL' ? planLimits.annualTotalPrice : planLimits.monthlyPrice;
    const endsAt = dto.endsAt ? new Date(dto.endsAt) : new Date(Date.now() + 365 * 86400000);

    // 1. The new plan replaces the running one (other records, e.g. unfinished checkouts or a
    //    plan paid to start later, are left alone; editing "the latest record" changed those).
    const now = new Date();
    const status = (dto.status || 'ACTIVE') as any;
    const existingSub = await this.prisma.subscription.findFirst({
      where: { tenantId, status: 'ACTIVE', endsAt: { gt: now } },
      orderBy: { createdAt: 'desc' },
    });
    // Manual access stays manual when the Super Admin changes its plan or date, unless told otherwise
    const isManual = dto.manual ?? isManualAccess(existingSub);
    const amount = isManual ? 0 : listPrice;
    await this.prisma.$transaction(async (tx) => {
      if (status === 'ACTIVE') {
        await tx.subscription.updateMany({ where: { tenantId, status: 'ACTIVE' }, data: { status: 'EXPIRED' } });
      }
      await tx.subscription.create({
        data: {
          tenantId,
          plan: tier as any,
          planCode: planInfo.code,
          billingCycle: billingCycle as any,
          status,
          amount,
          startsAt: now,
          endsAt,
          metadata: { setBySuperAdminId: actorUserId, setAt: now.toISOString(), ...(isManual && { source: 'MANUAL' }) },
        },
      });
    });

    // 2. Update tenant policy max quota & strategy based on tier
    await this.prisma.tenantPolicy.upsert({
      where: { tenantId },
      // Keep the company's own assignment choice; only Starter (no automatic assignment) forces manual
      update: {
        maxUsersQuota: maxTechnicians,
        ...(tier === 'STARTER' && { assignmentStrategy: 'MANUAL_DEPT_HEAD' as const }),
        platformAccess: tier === 'STARTER' ? 'WEB' : 'BOTH',
      },
      create: {
        tenantId,
        maxUsersQuota: maxTechnicians,
        assignmentStrategy: tier === 'STARTER' ? 'MANUAL_DEPT_HEAD' : 'HYBRID',
        platformAccess: tier === 'STARTER' ? 'WEB' : 'BOTH',
      },
    });

    // 3. Update tenant settings
    const currentSettings = (tenant.settings as Record<string, any>) || {};
    await this.prisma.tenant.update({
      where: { id: tenantId },
      data: {
        status: (dto.status === 'TRIAL' ? 'TRIAL' : 'ACTIVE') as any,
        settings: {
          ...currentSettings,
          selectedPlan: dto.plan,
          accessType: isCustomPlanCode(planInfo.code) ? 'CUSTOM' : isManual ? 'MANUAL' : 'SUBSCRIPTION',
        },
      },
    });

    await this.auditService.record({
      tenantId,
      actorId: actorUserId,
      eventType: AuditEventType.TENANT_UPDATED,
      resourceType: 'TENANT_SUBSCRIPTION',
      resourceId: tenantId,
      action: 'SUPER_ADMIN_PLAN_CHANGE',
      metadata: {
        previousPlan: (existingSub ? planCodeOf(existingSub) : null) || currentSettings.selectedPlan || 'STARTER',
        newPlan: dto.plan,
        billingCycle,
        maxUsersQuota: maxTechnicians,
        manualAccess: isManual,
        endsAt: endsAt.toISOString(),
      },
    });

    this.entitlements?.invalidate(tenantId);
    return {
      success: true,
      message: `Successfully updated tenant ${tenant.name} to ${planInfo.name} (${billingCycle})`,
      tenantId,
      plan: dto.plan,
      billingCycle,
      maxUsersQuota: maxTechnicians,
    };
  }

  /**
   * Super Admin adds a company by hand: the company gets the chosen plan until the chosen date,
   * without paying online, and its Client Admin is e-mailed an invite to set a password.
   */
  /**
   * A custom company's features and limits, kept in its private plan record (never on sale,
   * not in plan lists). Every feature key is written, so nothing falls back to a plan default.
   */
  async saveCustomSetup(tenantId: string, companyName: string, setup: { features: Record<string, unknown>; limits: Partial<Record<'maxUsers' | 'maxDepartments' | 'maxTicketsMonthly' | 'aiCallsMonthly', unknown>> }) {
    const code = customPlanCodeFor(tenantId);
    const features: Record<string, boolean> = {};
    for (const key of FEATURE_KEYS) features[key] = setup.features?.[key] === true;
    const num = (v: unknown, min: number) => {
      if (v === null || v === undefined || v === '') return null;
      const n = Math.floor(Number(v));
      if (!Number.isFinite(n) || n < min) throw new BadRequestException('Limits must be whole numbers (or unlimited).');
      return n >= UNLIMITED ? null : n;
    };
    const limits = {
      maxUsers: num(setup.limits?.maxUsers, 1),
      maxDepartments: num(setup.limits?.maxDepartments, 1),
      maxTicketsMonthly: num(setup.limits?.maxTicketsMonthly, 1),
      aiCallsMonthly: num(setup.limits?.aiCallsMonthly, 0),
    };
    // Stored the way plan records keep limits: a number, or "Unlimited"
    const stored = Object.fromEntries(Object.entries(limits).map(([k, v]) => [k, v === null ? 'Unlimited' : v]));
    const data = {
      name: 'Custom',
      description: `Custom setup for ${companyName}`.slice(0, 500),
      monthlyPrice: 0,
      annualMonthlyPrice: 0,
      annualTotalPrice: 0,
      discountPercent: 0,
      trialDays: 0,
      isFreeTrialAllowed: false,
      status: CUSTOM_PLAN_STATUS,
      displayOrder: 9999,
      limits: stored,
      features,
      highlights: [] as string[],
    };
    await (this.prisma as any).subscriptionPlan.upsert({ where: { code }, create: { code, ...data }, update: data });
    return { code, features, limits };
  }

  /** Super Admin changes a custom company's features and limits; applies immediately. */
  async updateCustomSetup(tenantId: string, actorId: string, dto: CustomSetupDto) {
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { name: true, settings: true } });
    if (!tenant) throw new NotFoundException('Company not found');
    const settings = (tenant.settings ?? {}) as Record<string, unknown>;
    const active = await this.prisma.subscription.findFirst({
      where: { tenantId, status: 'ACTIVE' },
      orderBy: { createdAt: 'desc' },
      select: { plan: true, planCode: true },
    });
    if (!(active ? isCustomPlanCode(planCodeOf(active)) : settings.accessType === 'CUSTOM')) {
      throw new BadRequestException(`${tenant.name} is on a plan, not a custom setup. Change its features with the plan switches.`);
    }
    const setup = await this.saveCustomSetup(tenantId, tenant.name, dto);
    await this.prisma.tenantPolicy.update({
      where: { tenantId },
      data: {
        maxUsersQuota: setup.limits.maxUsers ?? UNLIMITED,
        // A custom company has no plan switches on top: its setup is the whole truth
        featureOverrides: {},
        limitAdjustments: {},
        ...(!setup.features.autoAssignment && { assignmentStrategy: 'MANUAL_DEPT_HEAD' as const }),
      },
    });
    this.entitlements?.invalidate(tenantId);
    try {
      await this.auditService.record({
        tenantId,
        actorId,
        eventType: AuditEventType.POLICY_UPDATED,
        resourceType: 'TENANT',
        resourceId: tenantId,
        action: 'SUPER_ADMIN_CHANGED_CUSTOM_SETUP',
        metadata: { features: setup.features, limits: setup.limits } as any,
      });
    } catch (e: any) {
      logger.warn({ tenantId, error: e?.message }, '[TenantsService] Could not record custom setup change');
    }
    return { success: true, message: `Saved. ${tenant.name} now has the features and limits you chose.` };
  }

  /** Audit log entry when the Super Admin changes one company's features or limits. */
  async recordCompanyCustomization(tenantId: string, actorId: string, changes: { overrides?: unknown; limitAdjustments?: unknown }) {
    try {
      await this.auditService.record({
        tenantId,
        actorId,
        eventType: AuditEventType.POLICY_UPDATED,
        resourceType: 'TENANT',
        resourceId: tenantId,
        action: 'SUPER_ADMIN_CHANGED_COMPANY_FEATURES',
        metadata: {
          ...(changes.overrides !== undefined && { featureChanges: changes.overrides }),
          ...(changes.limitAdjustments !== undefined && { limitChanges: changes.limitAdjustments }),
        } as any,
      });
    } catch (e: any) {
      logger.warn({ tenantId, error: e?.message }, '[TenantsService] Could not record feature change');
    }
  }

  /** Super Admin: what a plan includes (features and limits), shown before giving it to a company. */
  async planFeaturesPreview(code: string) {
    const plan = await findPlan(this.prisma, code);
    if (!plan) throw new NotFoundException(`Plan "${code}" does not exist.`);
    const record = (plan.features ?? {}) as Record<string, unknown>;
    return {
      code: plan.code,
      name: plan.name,
      limits: plan.limits,
      features: FEATURE_KEYS.map((key) => ({
        key,
        label: FEATURES[key].label,
        included: typeof record[key] === 'boolean' ? (record[key] as boolean) : defaultFeatureFor(plan.tier, key),
      })),
    };
  }

  async createManagedCompany(actorId: string, dto: CreateManagedCompanyDto) {
    const name = dto.companyName.trim();
    const adminEmail = dto.adminEmail.trim().toLowerCase();
    const slug = (dto.slug?.trim().toLowerCase() || slugForCompany(name)).slice(0, 60).replace(/-+$/, '');

    if (slug.length < 3 || !/^[a-z0-9]+(-[a-z0-9]+)*$/.test(slug)) {
      throw new BadRequestException('Web address must be 3-60 small letters, numbers or single hyphens (e.g. infosys).');
    }
    if ((RESERVED_SUBDOMAINS as readonly string[]).includes(slug)) {
      throw new BadRequestException(`"${slug}" is reserved by Kalpak. Please choose another web address.`);
    }
    if (await this.prisma.tenant.findUnique({ where: { slug }, select: { id: true } })) {
      throw new ConflictException(`The web address "${slug}" is already used by another company.`);
    }
    const endsAt = endOfAccessDay(dto.accessUntil);
    const now = Date.now();
    if (Number.isNaN(endsAt.getTime()) || endsAt.getTime() <= now) {
      throw new BadRequestException('Access until must be a date in the future.');
    }
    if (endsAt.getTime() > now + 5 * 366 * 86_400_000) {
      throw new BadRequestException('Access can be given for at most 5 years at a time.');
    }
    const ticketPrefix = dto.ticketPrefix?.trim().toUpperCase() || null;
    const phone = dto.adminPhone?.trim() || null;

    const tenant = await this.prisma.tenant.create({
      data: {
        name,
        slug,
        status: TenantStatus.ACTIVE as any,
        settings: {
          businessEmail: adminEmail,
          phoneNumber: phone,
          country: 'India',
          timezone: 'Asia/Kolkata',
          accessType: 'CUSTOM',
          addedBySuperAdminId: actorId,
          onboarding: { completed: true, currentStep: 9 },
        },
      },
    });

    try {
      // Its own features and limits, kept in a private plan record, then access until the date
      const setup = await this.saveCustomSetup(tenant.id, name, dto);
      await this.updateTenantSubscription(tenant.id, actorId, {
        plan: setup.code,
        status: 'ACTIVE',
        endsAt: endsAt.toISOString(),
        manual: true,
      });
      await this.prisma.tenantPolicy.update({
        where: { tenantId: tenant.id },
        data: {
          ...(ticketPrefix && { ticketPrefix }),
          // Without automatic assignment the department head assigns
          ...(!setup.features.autoAssignment && { assignmentStrategy: 'MANUAL_DEPT_HEAD' as const }),
        },
      });
      this.entitlements?.invalidate(tenant.id);
      const invite = await this.createInvitation(tenant.id, actorId, {
        email: adminEmail,
        role: SystemRole.CLIENT_ADMIN,
        fullName: dto.adminName.trim(),
        ...(phone && { phone }),
      } as CreateInvitationDto);

      await this.auditService.record({
        tenantId: tenant.id,
        actorId,
        eventType: AuditEventType.TENANT_CREATED,
        resourceType: 'TENANT',
        resourceId: tenant.id,
        action: 'SUPER_ADMIN_ADDED_COMPANY',
        metadata: { slug, companyName: name, custom: true, features: setup.features, limits: setup.limits, accessUntil: endsAt.toISOString(), adminEmail } as any,
      });

      const delivered = Boolean(invite.invitation?.emailDelivered) && !invite.invitation?.sandboxRerouted;
      return {
        success: true,
        message: delivered
          ? `${name} is set up until ${endsAt.toLocaleDateString('en-IN')}. An invite was e-mailed to ${adminEmail}.`
          : `${name} is set up until ${endsAt.toLocaleDateString('en-IN')}. The invite e-mail could not be sent; copy the invite link and send it to ${adminEmail}.`,
        tenant: { id: tenant.id, name: tenant.name, slug: tenant.slug },
        accessUntil: endsAt.toISOString(),
        invitation: {
          email: adminEmail,
          inviteUrl: invite.invitation?.inviteUrl,
          emailDelivered: delivered,
          expiresAt: invite.invitation?.expiresAt,
        },
      };
    } catch (err) {
      // Nothing half-made is left behind
      await this.purgeTenant(tenant.id, actorId).catch((e) =>
        logger.error({ tenantId: tenant.id, error: e?.message }, '[TenantsService] Could not remove half-added company'),
      );
      throw err;
    }
  }

  async updateTenantStatus(
    tenantId: string,
    actorUserId: string,
    dto: {
      status: 'ACTIVE' | 'SUSPENDED' | 'TRIAL' | 'CANCELLED';
      reason: string;
      category?: string;
    }
  ) {
    this.entitlements?.invalidate(tenantId);
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
    });

    if (!tenant) {
      throw new NotFoundException(`Tenant with id ${tenantId} not found`);
    }

    const previousStatus = tenant.status;
    const currentSettings = (tenant.settings as Record<string, any>) || {};

    const updatedTenant = await this.prisma.tenant.update({
      where: { id: tenantId },
      data: {
        status: dto.status as any,
        settings: {
          ...currentSettings,
          statusChangeReason: dto.reason,
          statusChangeCategory: dto.category || 'ADMIN_ACTION',
          statusChangedAt: new Date().toISOString(),
          statusChangedBy: actorUserId,
        },
      },
    });

    // "Activate" on a company without a running plan or trial leaves it paused (EXPIRED): it pays,
    // or the super admin gives it a trial or a plan.
    if (dto.status === 'ACTIVE' && this.entitlements) {
      await syncTenantStatus(this.prisma, this.entitlements, tenantId).catch(() => null);
    }

    await this.auditService.record({
      tenantId,
      actorId: actorUserId,
      eventType: AuditEventType.TENANT_UPDATED,
      resourceType: 'TENANT_STATUS',
      resourceId: tenantId,
      action: `SUPER_ADMIN_STATUS_${dto.status}`,
      metadata: {
        previousStatus,
        newStatus: dto.status,
        reason: dto.reason,
        category: dto.category || 'ADMIN_ACTION',
      },
    });

    return {
      success: true,
      tenantId,
      name: tenant.name,
      previousStatus,
      status: updatedTenant.status,
      message: `Successfully transitioned ${tenant.name} to ${dto.status}`,
    };
  }

  /**
   * Super Admin: give a company a free trial (or more trial days), e.g. a genuine business whose
   * trial was refused, or a special deal. The company gets every feature until the new end date.
   */
  async grantTrial(tenantId: string, actorUserId: string, days: number) {
    const d = Math.floor(Number(days));
    if (!Number.isFinite(d) || d < 1 || d > 90) throw new BadRequestException('Trial days must be between 1 and 90.');
    const tenant = await this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { id: true, name: true, status: true, settings: true, deletedAt: true } });
    if (!tenant || tenant.deletedAt) throw new NotFoundException('Company not found');
    if (tenant.status === 'SUSPENDED' || tenant.status === 'CANCELLED') {
      throw new BadRequestException(`${tenant.name} is ${tenant.status.toLowerCase()}. Activate it first.`);
    }
    const now = new Date();
    const paid = await this.prisma.subscription.findFirst({ where: { tenantId, status: 'ACTIVE', endsAt: { gt: now } }, select: { id: true } });
    if (paid) throw new BadRequestException(`${tenant.name} already has a running paid plan.`);

    const s = { ...((tenant.settings ?? {}) as Record<string, unknown>) };
    const previousEnd = typeof s.trialEndsAt === 'string' ? s.trialEndsAt : null;
    const trialEndsAt = new Date(now.getTime() + d * 86_400_000);
    delete s.trialDenied;
    Object.assign(s, { trialEndsAt: trialEndsAt.toISOString(), trialClaimed: true, trialGrantedBy: actorUserId, trialGrantedAt: now.toISOString(), billingReminders: [] });
    await this.prisma.tenant.update({ where: { id: tenantId }, data: { status: 'TRIAL', settings: s as any } });
    this.entitlements?.invalidate(tenantId);

    await this.auditService.record({
      tenantId,
      actorId: actorUserId,
      eventType: AuditEventType.TENANT_UPDATED,
      resourceType: 'TENANT_TRIAL',
      resourceId: tenantId,
      action: 'SUPER_ADMIN_TRIAL_GRANTED',
      metadata: { days: d, previousTrialEndsAt: previousEnd, trialEndsAt: trialEndsAt.toISOString(), previousStatus: tenant.status },
    });
    return { success: true, tenantId, trialEndsAt: trialEndsAt.toISOString(), message: `${tenant.name} has a free trial until ${trialEndsAt.toDateString()}.` };
  }

  /**
   * Super Admin: Completely wipe all test data (tenants, customers, users, tickets, sessions)
   * to allow fresh end-to-end testing from scratch.
   */
  async resetTestData(actorUserId: string, recreateAcmeDemo: boolean = false) {
    const actor = await this.prisma.user.findUnique({
      where: { id: actorUserId },
      select: { isSuperAdmin: true, email: true },
    });

    if (!actor?.isSuperAdmin) {
      throw new ForbiddenException('Only System Super Administrators can reset application test data.');
    }

    // 1. Delete ticket sub-items & work orders
    await this.prisma.ticketPartConsumption.deleteMany({});
    await this.prisma.workOrderChecklistItem.deleteMany({});
    await this.prisma.workOrder.deleteMany({});
    await this.prisma.ticketTimeline.deleteMany({});
    await this.prisma.ticketAssignment.deleteMany({});

    // 2. Delete emails & connections
    await this.prisma.inboundEmail.deleteMany({});
    await this.prisma.emailMessage.deleteMany({});
    await this.prisma.supportEmail.deleteMany({});
    await this.prisma.emailConnection.deleteMany({});
    await this.prisma.emailConfiguration.deleteMany({});

    // 3. Delete service tickets
    await this.prisma.serviceTicket.deleteMany({});

    // 4. Delete contracts, PM schedules, catalogs
    await this.prisma.contractAsset.deleteMany({});
    await this.prisma.preventiveMaintenanceSchedule.deleteMany({});
    await this.prisma.serviceContract.deleteMany({});
    await this.prisma.serviceCatalog.deleteMany({});

    // 5. Delete customer assets, portal users, contacts, branches, and customers
    await this.prisma.customerAsset.deleteMany({});
    await this.prisma.customerUser.deleteMany({});
    await this.prisma.customerContact.deleteMany({});
    await this.prisma.customerBranch.deleteMany({});
    await this.prisma.customer.deleteMany({});

    // 6. Delete inventory & spare parts
    await this.prisma.inventoryTransaction.deleteMany({});
    await this.prisma.partInventory.deleteMany({});
    await this.prisma.sparePart.deleteMany({});
    await this.prisma.storageLocation.deleteMany({});
    await this.prisma.product.deleteMany({});

    // 7. Delete employees, departments, invitations
    await this.prisma.employeeProfile.deleteMany({});
    await this.prisma.invitation.deleteMany({});
    await this.prisma.department.deleteMany({});

    // 8. Delete subscriptions, payments, policies, memberships
    await this.prisma.webhookEvent.deleteMany({});
    await this.prisma.paymentTransaction.deleteMany({});
    await this.prisma.subscription.deleteMany({});
    await this.prisma.tenantPolicy.deleteMany({});
    await this.prisma.tenantMembership.deleteMany({});

    // 9. Delete custom tenant roles
    await this.prisma.rolePermission.deleteMany({
      where: { role: { isSystem: false } },
    });
    await this.prisma.role.deleteMany({
      where: { isSystem: false },
    });

    // 10. Delete notifications, tokens, and sessions
    await this.prisma.notification.deleteMany({});
    await this.prisma.emailVerificationToken.deleteMany({});
    await this.prisma.passwordResetToken.deleteMany({});
    await this.prisma.session.deleteMany({});

    // 11. Delete all non-super-admin users
    await this.prisma.user.deleteMany({
      where: { isSuperAdmin: false },
    });

    // 12. Delete audit events and all tenants (and the free-trial record, so test sign-ups get a trial again)
    await this.prisma.trialClaim.deleteMany({}).catch(() => undefined);
    await this.prisma.auditEvent.deleteMany({});
    await this.prisma.tenant.deleteMany({});

    // 13. Ensure baseline RBAC roles and permissions
    await this.prisma.ensureBaselineRbac();

    // 14. Optionally recreate clean Acme demo organization
    if (recreateAcmeDemo) {
      const { hashPassword } = await import('@kalpak/auth');
      const acme = await this.prisma.tenant.create({
        data: {
          name: 'Acme Corporation',
          slug: 'acme-corp',
          status: 'ACTIVE',
        },
      });

      const clientAdminPass = await hashPassword('AcmeAdmin123!');
      const clientAdmin = await this.prisma.user.create({
        data: {
          email: 'clientadmin@acme.com',
          fullName: 'Alice Johnson (Client Admin)',
          passwordHash: clientAdminPass,
          isActive: true,
          isSuperAdmin: false,
          emailVerified: true,
          emailVerifiedAt: new Date(),
        },
      });

      const clientAdminRole = await this.prisma.role.findFirst({
        where: { name: 'CLIENT_ADMIN', tenantId: null },
      });

      if (clientAdminRole) {
        await this.prisma.tenantMembership.create({
          data: {
            tenantId: acme.id,
            userId: clientAdmin.id,
            roleId: clientAdminRole.id,
          },
        });
      }
    }

    return {
      success: true,
      message: 'All old test data successfully removed. Database is fresh and ready for clean testing.',
      recreatedAcmeDemo: recreateAcmeDemo,
      timestamp: new Date().toISOString(),
    };
  }

  /**
   * Super Admin: Permanently delete any tenant organization and its data by slug or name or ID.
   */
  /**
   * Super admin: delete a company and everything in it, for good. Also deletes the logins that
   * belong only to this company (never a super admin, never someone in another company), so the
   * email can register again. Runs as one transaction: on any error nothing is deleted.
   */
  async purgeTenant(identifier: string, actorId?: string) {
    const term = String(identifier ?? '').trim().toLowerCase();
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(term);
    const tenant = term
      ? await this.prisma.tenant.findFirst({ where: isUuid ? { OR: [{ id: term }, { slug: term }] } : { slug: term } })
      : null;
    if (!tenant) throw new NotFoundException('Company not found.');

    const members = await this.prisma.tenantMembership.findMany({
      where: { tenantId: tenant.id },
      select: { userId: true, user: { select: { email: true, isSuperAdmin: true, memberships: { select: { tenantId: true } } } } },
    });
    // Only logins that exist just for this company
    const ownUsers = members.filter((m) => !m.user.isSuperAdmin && m.user.memberships.every((x) => x.tenantId === tenant.id));
    const userIds = ownUsers.map((m) => m.userId);

    await this.prisma.$transaction(
      async (tx) => {
        // Rows that point at the company without a database link, or block its deletion
        await tx.whatsAppMessage.deleteMany({ where: { tenantId: tenant.id } });
        await tx.chatbotConversation.deleteMany({ where: { tenantId: tenant.id } });
        await tx.auditEvent.deleteMany({ where: { tenantId: tenant.id } });
        await tx.session.deleteMany({ where: { OR: [{ activeTenantId: tenant.id }, { userId: { in: userIds } }] } });

        // Everything else belonging to the company is removed with it (onDelete: Cascade)
        await tx.tenant.delete({ where: { id: tenant.id } });

        if (userIds.length) {
          await tx.auditEvent.updateMany({ where: { actorId: { in: userIds } }, data: { actorId: null } });
          await tx.invitation.updateMany({ where: { invitedByUserId: { in: userIds } }, data: { invitedByUserId: null } });
          await tx.user.deleteMany({ where: { id: { in: userIds } } });
        }

        await tx.auditEvent.create({
          data: {
            tenantId: null,
            actorId: actorId ?? null,
            eventType: 'TENANT_PURGED',
            resourceType: 'Tenant',
            resourceId: tenant.id,
            action: 'DELETE',
            metadata: { name: tenant.name, slug: tenant.slug, deletedLogins: ownUsers.map((m) => m.user.email) },
          },
        });
      },
      { timeout: 60_000, maxWait: 10_000 },
    );

    this.entitlements?.invalidate(tenant.id);
    // A custom company's private setup record goes with it
    await (this.prisma as any).subscriptionPlan
      .deleteMany({ where: { code: customPlanCodeFor(tenant.id) } })
      .catch(() => undefined);
    logger.warn({ tenantId: tenant.id, slug: tenant.slug, deletedLogins: userIds.length, actorId }, 'Company permanently deleted');
    return {
      success: true,
      message: `Deleted "${tenant.name}" with all its data and ${userIds.length} login${userIds.length === 1 ? '' : 's'}.`,
      deletedLogins: ownUsers.map((m) => m.user.email),
    };
  }
}
