import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { PermissionCode, TenantContext } from '@kalpak/types';
import { CurrentTenant } from '../../core/tenant/current-tenant.decorator';
import { TenantGuard } from '../../core/tenant/tenant.guard';
import { PermissionsGuard } from '../../core/rbac/permissions.guard';
import { RequirePermissions } from '../../core/rbac/require-permissions.decorator';
import { CannedRepliesService, CannedVisibility } from './canned-replies.service';

class CannedReplyDto {
  @IsString()
  @MinLength(1)
  @MaxLength(120)
  title!: string;

  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  body!: string;

  @IsOptional()
  @IsIn(['PERSONAL', 'SHARED'])
  visibility?: CannedVisibility;
}

class CannedSearchDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  q?: string;
}

@ApiTags('Saved replies')
@ApiBearerAuth()
@Controller('canned-replies')
@UseGuards(TenantGuard, PermissionsGuard)
export class CannedRepliesController {
  constructor(private readonly canned: CannedRepliesService) {}

  @Get()
  @RequirePermissions(PermissionCode.TICKET_READ)
  @ApiOperation({ summary: 'Team replies plus my personal ones, most used first' })
  list(@CurrentTenant() ctx: TenantContext, @Query() query: CannedSearchDto) {
    return this.canned.list(ctx, query.q);
  }

  @Post()
  @RequirePermissions(PermissionCode.TICKET_UPDATE)
  @ApiOperation({ summary: 'Save a reply (team-wide replies need settings permission)' })
  create(@CurrentTenant() ctx: TenantContext, @Body() dto: CannedReplyDto) {
    return this.canned.create(ctx, dto);
  }

  @Patch(':id')
  @RequirePermissions(PermissionCode.TICKET_UPDATE)
  update(@CurrentTenant() ctx: TenantContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: CannedReplyDto) {
    return this.canned.update(ctx, id, dto);
  }

  @Delete(':id')
  @RequirePermissions(PermissionCode.TICKET_UPDATE)
  remove(@CurrentTenant() ctx: TenantContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.canned.remove(ctx, id);
  }

  @Post(':id/used')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionCode.TICKET_READ)
  markUsed(@CurrentTenant() ctx: TenantContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.canned.markUsed(ctx, id);
  }
}
