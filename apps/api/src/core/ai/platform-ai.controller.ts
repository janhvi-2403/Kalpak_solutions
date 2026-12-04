import { Body, Controller, ForbiddenException, Get, Patch, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, Max, Min } from 'class-validator';
import { PermissionCode, UserPrincipal } from '@kalpak/types';
import { CurrentUser } from '../auth/current-user.decorator';
import { PermissionsGuard } from '../rbac/permissions.guard';
import { RequirePermissions } from '../rbac/require-permissions.decorator';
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
}

/** Super admin: platform AI on/off, daily limit per company and usage. */
@ApiTags('Platform AI')
@Controller('platform/ai')
export class PlatformAiController {
  constructor(private readonly ai: PlatformAiService) {}

  @Get()
  @UseGuards(PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  @ApiOperation({ summary: 'Super Admin: platform AI status and usage per company' })
  async report(@CurrentUser() user: UserPrincipal) {
    if (!user?.isSuperAdmin) throw new ForbiddenException('Only the platform super admin can see AI usage.');
    return this.ai.usageReport();
  }

  @Patch()
  @UseGuards(PermissionsGuard)
  @RequirePermissions(PermissionCode.TENANT_MANAGE_ALL)
  @ApiOperation({ summary: 'Super Admin: switch platform AI on/off or change the daily limit per company' })
  async update(@CurrentUser() user: UserPrincipal, @Body() dto: UpdatePlatformAiDto) {
    if (!user?.isSuperAdmin) throw new ForbiddenException('Only the platform super admin can change AI settings.');
    await this.ai.updateSettings(dto);
    return this.ai.usageReport();
  }
}
