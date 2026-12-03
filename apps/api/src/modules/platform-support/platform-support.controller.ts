import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { PermissionCode, TenantContext, UserPrincipal } from '@kalpak/types';
import { CurrentUser } from '../../core/auth/current-user.decorator';
import { CurrentTenant } from '../../core/tenant/current-tenant.decorator';
import { TenantGuard } from '../../core/tenant/tenant.guard';
import { PermissionsGuard } from '../../core/rbac/permissions.guard';
import { RequirePermissions } from '../../core/rbac/require-permissions.decorator';
import { PlatformSupportService, SUPPORT_CATEGORIES, SUPPORT_PRIORITIES, SUPPORT_STATUSES } from './platform-support.service';

class CreateSupportRequestDto {
  @IsString()
  @MinLength(3)
  @MaxLength(200)
  subject!: string;

  @IsIn(SUPPORT_CATEGORIES as unknown as string[])
  category!: string;

  @IsOptional()
  @IsIn(SUPPORT_PRIORITIES as unknown as string[])
  priority?: string;

  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  message!: string;
}

class SupportMessageDto {
  @IsString()
  @MinLength(1)
  @MaxLength(5000)
  message!: string;
}

class AdminReplyDto extends SupportMessageDto {
  /** Kalpak team note, never shown to the company */
  @IsOptional()
  @IsBoolean()
  internal?: boolean;

  @IsOptional()
  @IsIn(SUPPORT_STATUSES as unknown as string[])
  status?: string;
}

class StatusDto {
  @IsIn(SUPPORT_STATUSES as unknown as string[])
  status!: string;
}

class AfterQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(40)
  after?: string;
}

class AdminListQueryDto {
  @IsOptional()
  @IsString()
  @MaxLength(30)
  status?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;
}

/** Company admins asking Kalpak for help. */
@ApiTags('Kalpak support (company)')
@ApiBearerAuth()
@Controller('platform-support/requests')
@UseGuards(TenantGuard, PermissionsGuard)
export class PlatformSupportController {
  constructor(private readonly support: PlatformSupportService) {}

  @Get()
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  @ApiOperation({ summary: "This company's requests to Kalpak" })
  list(@CurrentTenant() ctx: TenantContext) {
    return this.support.companyList(ctx.tenantId);
  }

  @Post()
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  @ApiOperation({ summary: 'Raise a request to Kalpak' })
  create(@CurrentTenant() ctx: TenantContext, @CurrentUser() user: UserPrincipal, @Body() dto: CreateSupportRequestDto) {
    return this.support.companyCreate(ctx.tenantId, { userId: user.id, fullName: user.fullName }, dto);
  }

  @Get(':id')
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  view(@CurrentTenant() ctx: TenantContext, @Param('id', ParseUUIDPipe) id: string, @Query() q: AfterQueryDto) {
    return this.support.companyView(ctx.tenantId, id, q.after);
  }

  @Post(':id/messages')
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  reply(
    @CurrentTenant() ctx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SupportMessageDto,
  ) {
    return this.support.companyReply(ctx.tenantId, id, { userId: user.id, fullName: user.fullName }, dto.message);
  }

  @Post(':id/close')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  close(@CurrentTenant() ctx: TenantContext, @CurrentUser() user: UserPrincipal, @Param('id', ParseUUIDPipe) id: string) {
    return this.support.companyClose(ctx.tenantId, id, { userId: user.id, fullName: user.fullName });
  }
}

/** Kalpak's support inbox (platform super admins only). */
@ApiTags('Kalpak support (inbox)')
@ApiBearerAuth()
@Controller('platform-support/admin/requests')
@UseGuards(PermissionsGuard)
export class PlatformSupportAdminController {
  constructor(private readonly support: PlatformSupportService) {}

  @Get()
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  list(@CurrentUser() user: UserPrincipal, @Query() q: AdminListQueryDto) {
    this.support.assertSuperAdmin(user.isSuperAdmin);
    return this.support.adminList(q);
  }

  @Get(':id')
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  view(@CurrentUser() user: UserPrincipal, @Param('id', ParseUUIDPipe) id: string, @Query() q: AfterQueryDto) {
    this.support.assertSuperAdmin(user.isSuperAdmin);
    return this.support.adminView(id, q.after);
  }

  @Post(':id/messages')
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  reply(@CurrentUser() user: UserPrincipal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: AdminReplyDto) {
    this.support.assertSuperAdmin(user.isSuperAdmin);
    return this.support.adminReply(id, { userId: user.id, fullName: user.fullName }, dto);
  }

  @Patch(':id/status')
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  setStatus(@CurrentUser() user: UserPrincipal, @Param('id', ParseUUIDPipe) id: string, @Body() dto: StatusDto) {
    this.support.assertSuperAdmin(user.isSuperAdmin);
    return this.support.adminSetStatus(id, { userId: user.id, fullName: user.fullName }, dto.status);
  }
}
