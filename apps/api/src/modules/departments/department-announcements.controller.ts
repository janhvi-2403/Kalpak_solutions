import { Body, Controller, Delete, Get, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsNotEmpty, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { PermissionCode, TenantContext } from '@kalpak/types';
import { CurrentTenant } from '../../core/tenant/current-tenant.decorator';
import { TenantGuard } from '../../core/tenant/tenant.guard';
import { PermissionsGuard } from '../../core/rbac/permissions.guard';
import { RequirePermissions } from '../../core/rbac/require-permissions.decorator';
import { DepartmentAnnouncementsService } from './department-announcements.service';

export class CreateDepartmentAnnouncementDto {
  @IsUUID()
  departmentId!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(150)
  title!: string;

  @IsString()
  @IsNotEmpty()
  @MaxLength(2000)
  message!: string;

  @IsOptional()
  @IsBoolean()
  isUrgent?: boolean;
}

@ApiTags('Department notices')
@ApiBearerAuth()
@Controller('department-announcements')
@UseGuards(TenantGuard, PermissionsGuard)
export class DepartmentAnnouncementsController {
  constructor(private readonly service: DepartmentAnnouncementsService) {}

  @Get('mine')
  @RequirePermissions(PermissionCode.TICKET_READ)
  @ApiOperation({ summary: 'Notices of the departments I belong to' })
  listMine(@CurrentTenant() ctx: TenantContext) {
    return this.service.listMine(ctx);
  }

  @Get()
  @RequirePermissions(PermissionCode.TICKET_READ)
  @ApiOperation({ summary: "One department's notices, newest first" })
  list(@CurrentTenant() ctx: TenantContext, @Query('departmentId', ParseUUIDPipe) departmentId: string) {
    return this.service.list(ctx, departmentId);
  }

  @Post()
  @RequirePermissions(PermissionCode.TICKET_ASSIGN)
  @ApiOperation({ summary: 'Post a notice (department head or company admin)' })
  create(@CurrentTenant() ctx: TenantContext, @Body() dto: CreateDepartmentAnnouncementDto) {
    return this.service.create(ctx, dto.departmentId, dto);
  }

  @Delete(':id')
  @RequirePermissions(PermissionCode.TICKET_ASSIGN)
  @ApiOperation({ summary: 'Remove a notice (department head or company admin)' })
  remove(@CurrentTenant() ctx: TenantContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.remove(ctx, id);
  }
}
