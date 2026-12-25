import {
  Controller,
  Get,
  Post,
  Patch,
  Put,
  Delete,
  Body,
  Param,
  ParseUUIDPipe,
  Query,
  Req,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { Request } from 'express';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { TenantsService } from './tenants.service';
import { SwitchTenantDto } from './dto/switch-tenant.dto';
import { CreateInvitationDto, CreateTeamInvitationDto } from './dto/create-invitation.dto';
import { UpdateOnboardingDto } from './dto/update-onboarding.dto';
import { CreateManagedCompanyDto, CustomSetupDto } from './dto/create-managed-company.dto';
import { UpdateTenantPolicyDto } from './dto/update-tenant-policy.dto';
import { IsObject, IsOptional } from 'class-validator';
import { EntitlementsService } from '../../core/entitlements/entitlements.service';
import { FEATURE_KEYS, FEATURES, PLAN_NAMES } from '../../core/entitlements/features';
import { LIMIT_LABELS } from '../../core/entitlements/limit-adjustments';

class FeatureOverridesDto {
  /** e.g. { "whatsappNotifications": true, "chatbot": null } */
  @IsOptional()
  @IsObject()
  overrides?: Record<string, boolean | null>;

  /** e.g. { "maxUsers": 10, "maxDepartments": "UNLIMITED", "aiCallsMonthly": null } */
  @IsOptional()
  @IsObject()
  limitAdjustments?: Record<string, number | 'UNLIMITED' | null>;
}
import { UpdateCompanyProfileDto } from './dto/update-company-profile.dto';
import { CurrentUser } from '../../core/auth/current-user.decorator';
import { CurrentTenant } from '../../core/tenant/current-tenant.decorator';
import { UserPrincipal, TenantContext, PermissionCode } from '@kalpak/types';
import { TenantGuard } from '../../core/tenant/tenant.guard';
import { PermissionsGuard } from '../../core/rbac/permissions.guard';
import { RequirePermissions } from '../../core/rbac/require-permissions.decorator';

import { Public } from '../../core/auth/public.decorator';

@ApiTags('Tenants')
@ApiBearerAuth()
@Controller('tenants')
export class TenantsController {
  constructor(
    private readonly tenantsService: TenantsService,
    private readonly entitlements: EntitlementsService,
  ) {}

  @Public()
  @Get('by-subdomain/:subdomain')
  @ApiOperation({ summary: 'Public: Retrieve tenant organization metadata and branding by subdomain' })
  async getTenantBySubdomain(@Param('subdomain') subdomain: string) {
    return this.tenantsService.getTenantBySubdomain(subdomain);
  }

  @Get('current')

  @UseGuards(TenantGuard, PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_READ)
  @ApiOperation({ summary: 'Get current active tenant details' })
  async getCurrentTenant(@CurrentTenant() tenantCtx: TenantContext) {
    return this.tenantsService.getTenantDetails(tenantCtx.tenantId);
  }

  @Patch('profile')
  @UseGuards(TenantGuard, PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_UPDATE)
  @ApiOperation({ summary: 'Update company profile, branding, logo, address, phone and website' })
  async updateTenantProfile(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Body() dto: UpdateCompanyProfileDto
  ) {
    return this.tenantsService.updateTenantProfile(tenantCtx.tenantId, user.id, dto);
  }

  @Get('platform-overview')
  @ApiOperation({ summary: 'SuperAdmin: Retrieve executive SaaS platform overview, tenant lifecycle and revenue metrics' })
  async getPlatformOverview(@CurrentUser() user: UserPrincipal) {
    return this.tenantsService.getPlatformOverview(user.isSuperAdmin);
  }

  @Post('system/reset-test-data')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Super Admin: Clean wipe all test tenants, customers, users, tickets, and sessions for fresh onboarding testing' })
  async resetTestData(
    @CurrentUser() user: UserPrincipal,
    @Body() body?: { recreateAcmeDemo?: boolean }
  ) {
    return this.tenantsService.resetTestData(user.id, body?.recreateAcmeDemo ?? false);
  }



  @Post('switch')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Switch active tenant context for the current session' })
  async switchTenant(
    @CurrentUser() user: UserPrincipal,
    @Body() dto: SwitchTenantDto,
    @Req() req: Request & { session?: { id: string } }
  ) {
    const ipAddress = req.ip || req.socket.remoteAddress;
    const userAgent = req.get('user-agent');
    const sessionId = req.session?.id as string;

    return this.tenantsService.switchTenant(
      user.id,
      dto.tenantId,
      sessionId,
      user.isSuperAdmin,
      ipAddress,
      userAgent
    );
  }

  // --------------------------------------------------------------------------
  // Onboarding Endpoints
  // --------------------------------------------------------------------------

  @Get('onboarding')
  @UseGuards(TenantGuard)
  @ApiOperation({ summary: 'Get onboarding wizard status and stored step data' })
  async getOnboarding(@CurrentTenant() tenantCtx: TenantContext) {
    return this.tenantsService.getOnboardingState(tenantCtx.tenantId);
  }

  @Patch('onboarding')
  @UseGuards(TenantGuard)
  @ApiOperation({ summary: 'Save onboarding progress or configuration step' })
  async updateOnboarding(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Body() dto: UpdateOnboardingDto
  ) {
    return this.tenantsService.updateOnboardingState(tenantCtx.tenantId, user.id, dto);
  }

  @Post('onboarding/complete')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantGuard)
  @ApiOperation({ summary: 'Finalize onboarding wizard and activate organization operational mode' })
  async completeOnboarding(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal
  ) {
    return this.tenantsService.completeOnboarding(tenantCtx.tenantId, user.id);
  }

  // --------------------------------------------------------------------------
  // Employee Invitation Endpoints
  // --------------------------------------------------------------------------

  @Post('invitations')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(TenantGuard, PermissionsGuard)
  @RequirePermissions(PermissionCode.USER_CREATE)
  @ApiOperation({ summary: 'Invite a new employee to join this organization' })
  async createInvitation(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Body() dto: CreateInvitationDto
  ) {
    return this.tenantsService.createInvitation(tenantCtx.tenantId, user.id, dto);
  }

  @Get('invitations')
  @UseGuards(TenantGuard, PermissionsGuard)
  @RequirePermissions(PermissionCode.USER_READ)
  @ApiOperation({ summary: 'List pending invitations for the current organization' })
  async listInvitations(@CurrentTenant() tenantCtx: TenantContext) {
    return this.tenantsService.listInvitations(tenantCtx.tenantId);
  }

  @Delete('invitations/:id')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantGuard, PermissionsGuard)
  @RequirePermissions(PermissionCode.USER_DELETE)
  @ApiOperation({ summary: 'Revoke a pending employee invitation' })
  async revokeInvitation(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Param('id') id: string
  ) {
    return this.tenantsService.revokeInvitation(tenantCtx.tenantId, id, user.id);
  }

  @Post('invitations/:id/resend')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantGuard, PermissionsGuard)
  @RequirePermissions(PermissionCode.USER_CREATE)
  @ApiOperation({ summary: 'Resend a pending employee invitation' })
  async resendInvitation(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Param('id') id: string
  ) {
    return this.tenantsService.resendInvitation(tenantCtx.tenantId, id, user.id);
  }

  // --------------------------------------------------------------------------
  // Team invitations: department heads invite support employees into their own department
  // (client admins may use these for any department). Role is always SUPPORT_EMPLOYEE.
  // --------------------------------------------------------------------------

  @Post('team-invitations')
  @HttpCode(HttpStatus.CREATED)
  @UseGuards(TenantGuard, PermissionsGuard)
  @RequirePermissions(PermissionCode.TICKET_ASSIGN)
  @ApiOperation({ summary: 'Department head: invite a support employee into your department' })
  async createTeamInvitation(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Body() dto: CreateTeamInvitationDto
  ) {
    return this.tenantsService.createTeamInvitation(tenantCtx.tenantId, user.id, tenantCtx.roles[0], dto);
  }

  @Get('team-invitations')
  @UseGuards(TenantGuard, PermissionsGuard)
  @RequirePermissions(PermissionCode.TICKET_ASSIGN)
  @ApiOperation({ summary: 'Department head: pending employee invitations for your department(s)' })
  async listTeamInvitations(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Query('departmentId') departmentId?: string
  ) {
    return this.tenantsService.listTeamInvitations(tenantCtx.tenantId, user.id, tenantCtx.roles[0], departmentId);
  }

  @Delete('team-invitations/:id')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantGuard, PermissionsGuard)
  @RequirePermissions(PermissionCode.TICKET_ASSIGN)
  @ApiOperation({ summary: 'Department head: cancel a pending employee invitation' })
  async revokeTeamInvitation(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Param('id') id: string
  ) {
    return this.tenantsService.revokeTeamInvitation(tenantCtx.tenantId, id, user.id, tenantCtx.roles[0]);
  }

  @Post('team-invitations/:id/resend')
  @HttpCode(HttpStatus.OK)
  @UseGuards(TenantGuard, PermissionsGuard)
  @RequirePermissions(PermissionCode.TICKET_ASSIGN)
  @ApiOperation({ summary: 'Department head: resend a pending employee invitation' })
  async resendTeamInvitation(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Param('id') id: string
  ) {
    return this.tenantsService.resendTeamInvitation(tenantCtx.tenantId, id, user.id, tenantCtx.roles[0]);
  }

  // --------------------------------------------------------------------------
  // Tenant Configuration Matrix & Policy Endpoints
  // --------------------------------------------------------------------------

  @Get('policy')
  @UseGuards(TenantGuard, PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_READ)
  @ApiOperation({ summary: 'Get current tenant configuration and policy matrix' })
  async getTenantPolicy(@CurrentTenant() tenantCtx: TenantContext) {
    return this.tenantsService.getTenantPolicy(tenantCtx.tenantId);
  }

  @Patch('policy')
  @UseGuards(TenantGuard, PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  @ApiOperation({ summary: 'Update current tenant configuration and policy matrix' })
  async updateTenantPolicy(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Body() dto: UpdateTenantPolicyDto
  ) {
    return this.tenantsService.updateTenantPolicy(tenantCtx.tenantId, user.id, dto);
  }

  @Get('entitlements')
  @UseGuards(TenantGuard)
  @ApiOperation({ summary: "Current company's plan and which features it includes" })
  async getEntitlements(@CurrentTenant() tenantCtx: TenantContext) {
    return this.entitlementsView(tenantCtx.tenantId);
  }

  @Get('feature-catalog')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  @ApiOperation({ summary: 'Super Admin: every feature that can be given to a company' })
  getFeatureCatalog() {
    return FEATURE_KEYS.map((key) => ({ key, label: FEATURES[key].label }));
  }

  @Get('plan-features/:code')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  @ApiOperation({ summary: 'Super Admin: what a plan includes (features and limits), before giving it to a company' })
  async getPlanFeatures(@Param('code') code: string) {
    return this.tenantsService.planFeaturesPreview(code);
  }

  @Get(':id/features')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  @ApiOperation({ summary: "Super Admin: a company's plan features and overrides" })
  async getFeatures(@Param('id', ParseUUIDPipe) tenantId: string) {
    return this.entitlementsView(tenantId);
  }

  @Patch(':id/features')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  @ApiOperation({ summary: 'Super Admin: switch features on/off for one company (null = follow the plan)' })
  async setFeatures(
    @Param('id', ParseUUIDPipe) tenantId: string,
    @CurrentUser() user: UserPrincipal,
    @Body() body: FeatureOverridesDto,
  ) {
    if (body.overrides) await this.entitlements.setOverrides(tenantId, body.overrides);
    if (body.limitAdjustments) await this.entitlements.setLimitAdjustments(tenantId, body.limitAdjustments);
    await this.tenantsService.recordCompanyCustomization(tenantId, user.id, body);
    return this.entitlementsView(tenantId);
  }

  private async entitlementsView(tenantId: string) {
    const e = await this.entitlements.get(tenantId);
    return {
      ...e,
      catalog: FEATURE_KEYS.map((key) => ({
        key,
        label: FEATURES[key].label,
        minPlan: FEATURES[key].minPlan,
        minPlanName: PLAN_NAMES[FEATURES[key].minPlan],
        enabled: e.features[key],
        overridden: e.overrides[key] !== undefined,
      })),
      limitLabels: LIMIT_LABELS,
    };
  }

  @Get(':id/policy')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  @ApiOperation({ summary: 'Super Admin: Get policy matrix for any tenant' })
  async getTenantPolicyById(@Param('id') tenantId: string) {
    return this.tenantsService.getTenantPolicy(tenantId);
  }

  @Patch(':id/policy')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  @ApiOperation({ summary: 'Super Admin: Update policy matrix for any tenant' })
  async updateTenantPolicyById(
    @Param('id') tenantId: string,
    @CurrentUser() user: UserPrincipal,
    @Body() dto: UpdateTenantPolicyDto
  ) {
    return this.tenantsService.updateTenantPolicy(tenantId, user.id, dto, { allowPlatformFields: true });
  }

  @Post('managed')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  @ApiOperation({ summary: 'Super Admin: add a company by hand with a plan until a date; its Client Admin gets an invite' })
  async createManagedCompany(@CurrentUser() user: UserPrincipal, @Body() dto: CreateManagedCompanyDto) {
    return this.tenantsService.createManagedCompany(user.id, dto);
  }

  @Put(':id/custom-setup')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  @ApiOperation({ summary: "Super Admin: change a custom company's features and limits" })
  async updateCustomSetup(@Param('id', ParseUUIDPipe) tenantId: string, @CurrentUser() user: UserPrincipal, @Body() dto: CustomSetupDto) {
    return this.tenantsService.updateCustomSetup(tenantId, user.id, dto);
  }

  @Patch(':id/subscription')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  @ApiOperation({ summary: 'Super Admin: Upgrade, downgrade or change plan and lifecycle for any client tenant' })
  async updateTenantSubscriptionById(
    @Param('id') tenantId: string,
    @CurrentUser() user: UserPrincipal,
    @Body() dto: {
      plan: string;
      billingCycle?: 'MONTHLY' | 'ANNUAL';
      status?: 'ACTIVE' | 'TRIAL' | 'EXPIRED' | 'CANCELLED';
      endsAt?: string;
      manual?: boolean;
    }
  ) {
    return this.tenantsService.updateTenantSubscription(tenantId, user.id, dto);
  }

  @Post(':id/trial')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  @ApiOperation({ summary: 'Super Admin: give a company a free trial or more trial days (1-90)' })
  async grantTrial(
    @Param('id', ParseUUIDPipe) tenantId: string,
    @CurrentUser() user: UserPrincipal,
    @Body() dto: { days: number },
  ) {
    return this.tenantsService.grantTrial(tenantId, user.id, dto?.days);
  }

  @Patch(':id/status')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  @ApiOperation({ summary: 'Super Admin: Activate, suspend, or deactivate a client tenant organization' })
  async updateTenantStatusById(
    @Param('id') tenantId: string,
    @CurrentUser() user: UserPrincipal,
    @Body() dto: {
      status: 'ACTIVE' | 'SUSPENDED' | 'TRIAL' | 'CANCELLED';
      reason: string;
      category?: string;
    }
  ) {
    return this.tenantsService.updateTenantStatus(tenantId, user.id, dto);
  }

  @Delete(':identifier')
  @UseGuards(PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  @ApiOperation({ summary: 'Super Admin: Permanently purge any tenant organization and its data by slug or ID' })
  async deleteTenantByIdentifier(
    @Param('identifier') identifier: string,
    @CurrentUser() user: UserPrincipal
  ) {
    return this.tenantsService.purgeTenant(identifier, user?.id);
  }
}
