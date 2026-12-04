import { Body, Controller, ForbiddenException, Get, Param, ParseUUIDPipe, Patch, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsNumber, IsOptional, Max, Min, ValidateIf } from 'class-validator';
import { PermissionCode, TenantContext, UserPrincipal } from '@kalpak/types';
import { CurrentUser } from '../auth/current-user.decorator';
import { PermissionsGuard } from '../rbac/permissions.guard';
import { RequirePermissions } from '../rbac/require-permissions.decorator';
import { TenantGuard } from '../tenant/tenant.guard';
import { CurrentTenant } from '../tenant/current-tenant.decorator';
import { PlatformAiService } from './platform-ai.service';

class UpdatePlatformAiDto {
  @IsOptional()
  @IsBoolean()
  enabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(10000)
  dailyLimitPerCompany?: number;

  /** Rupees per million input tokens (0 on Google's free tier) */
  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1_000_000)
  inputPricePerMillion?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1_000_000)
  outputPricePerMillion?: number;
}

class CompanyAllowanceDto {
  /** AI calls a month for this company; null = use its plan's allowance */
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(0)
  @Max(1_000_000)
  monthlyAllowance!: number | null;
}

/** Super admin: platform AI on/off, limits, allowance per company, usage and cost. */
@ApiTags('Platform AI')
@Controller('platform/ai')
@UseGuards(PermissionsGuard)
export class PlatformAiController {
  constructor(private readonly ai: PlatformAiService) {}

  private superAdminOnly(user: UserPrincipal) {
    if (!user?.isSuperAdmin) throw new ForbiddenException('Only the platform super admin can manage Kalpak AI.');
  }

  @Get()
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  @ApiOperation({ summary: 'Super Admin: platform AI status, usage and cost per company' })
  async report(@CurrentUser() user: UserPrincipal) {
    this.superAdminOnly(user);
    return this.ai.usageReport();
  }

  @Patch()
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  @ApiOperation({ summary: 'Super Admin: switch platform AI on/off, daily limit, token prices' })
  async update(@CurrentUser() user: UserPrincipal, @Body() dto: UpdatePlatformAiDto) {
    this.superAdminOnly(user);
    await this.ai.updateSettings(dto);
    return this.ai.usageReport();
  }

  @Patch('companies/:tenantId')
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  @ApiOperation({ summary: "Super Admin: set one company's monthly AI allowance (null = its plan's)" })
  async setAllowance(
    @CurrentUser() user: UserPrincipal,
    @Param('tenantId', ParseUUIDPipe) tenantId: string,
    @Body() dto: CompanyAllowanceDto,
  ) {
    this.superAdminOnly(user);
    await this.ai.setCompanyAllowance(tenantId, dto.monthlyAllowance ?? null);
    return this.ai.usageReport();
  }
}

/** Company admins: this month's AI use against the plan's allowance. */
@ApiTags('AI')
@Controller('ai')
@UseGuards(TenantGuard, PermissionsGuard)
export class CompanyAiController {
  constructor(private readonly ai: PlatformAiService) {}

  @Get('usage')
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  @ApiOperation({ summary: "This month's AI use and allowance for the company" })
  usage(@CurrentTenant() ctx: TenantContext) {
    return this.ai.companyUsage(ctx.tenantId);
  }
}
