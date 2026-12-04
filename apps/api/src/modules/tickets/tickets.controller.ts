import {
  ForbiddenException,
  Controller,
  Get,
  Post,
  Patch,
  Body,
  Param,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  ParseUUIDPipe,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { ApiTags, ApiOperation, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import { TicketsService } from './tickets.service';
import {
  CreateTicketDto,
  UpdateTicketStatusDto,
  AssignTicketDto,
  AddTicketNoteDto,
  UpdateTicketPriorityDto,
  TicketStatsQueryDto,
  MarkTicketsSpamDto,
  TriageTicketDto,
  ReleaseTicketDto,
} from './dto/ticket.dto';
import { CurrentUser } from '../../core/auth/current-user.decorator';
import { CurrentTenant } from '../../core/tenant/current-tenant.decorator';
import { UserPrincipal, TenantContext, PermissionCode } from '@kalpak/types';
import { TenantGuard } from '../../core/tenant/tenant.guard';
import { PermissionsGuard } from '../../core/rbac/permissions.guard';
import { RequirePermissions } from '../../core/rbac/require-permissions.decorator';
import { PrismaService } from '../../core/database/prisma.service';
import { resolveTicketAccessScope } from './ticket-access';
import { TicketChatService } from './ticket-chat.service';
import { TicketAutomationService } from './ticket-automation.service';
import { TicketRoutingPreviewService } from './ticket-routing-preview.service';
import { SendChatMessageDto, UPLOAD_OPTIONS } from './ticket-chat.controller';
import { sendAttachment, UploadedFileLike } from './ticket-attachments.service';

class KeywordSuggestionDto {
  @IsUUID()
  departmentId!: string;

  @IsString()
  @MaxLength(60)
  keyword!: string;
}

class RoutingPreviewDto {
  @IsString()
  @MaxLength(2000)
  text!: string;
}

class StaffAttachmentDto {
  @IsOptional()
  @IsString()
  @MaxLength(3800)
  message?: string;

  /** PUBLIC = sent to the customer (chat + email); INTERNAL = team only */
  @IsOptional()
  @IsIn(['PUBLIC', 'INTERNAL'])
  visibility?: 'PUBLIC' | 'INTERNAL';

  @IsOptional()
  @IsIn(['CHAT'])
  channel?: 'CHAT';
}

@ApiTags('Tickets')
@ApiBearerAuth()
@Controller('tickets')
@UseGuards(TenantGuard, PermissionsGuard)
export class TicketsController {
  constructor(
    private readonly ticketsService: TicketsService,
    private readonly prisma: PrismaService,
    private readonly chatService: TicketChatService,
    private readonly automationService: TicketAutomationService,
    private readonly routingPreview: TicketRoutingPreviewService,
  ) {}

  /** Role-based visibility, enforced server-side for every ticket endpoint. */
  private scopeFor(tenantCtx: TenantContext) {
    return resolveTicketAccessScope(this.prisma, tenantCtx);
  }

  /** 404s when the ticket is outside the caller's scope, before any change is made. */
  private async guardTicket(tenantCtx: TenantContext, ticketId: string) {
    await this.ticketsService.assertTicketAccess(tenantCtx.tenantId, ticketId, await this.scopeFor(tenantCtx));
  }

  /**
   * For changing a ticket's work state: employees may only work on tickets assigned to them
   * (queue tickets must be taken first). Heads and admins may act on any ticket in scope.
   */
  private async guardWork(tenantCtx: TenantContext, ticketId: string) {
    const scope = await this.scopeFor(tenantCtx);
    await this.ticketsService.assertTicketAccess(tenantCtx.tenantId, ticketId, scope);
    if (scope.kind === 'OWN') {
      const assignee = await this.ticketsService.getAssigneeId(tenantCtx.tenantId, ticketId);
      if (assignee !== tenantCtx.userId) {
        throw new ForbiddenException('Take this ticket from the queue before working on it');
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // POST /api/v1/tickets/automation/run — run the timers now (this company only)
  // ─────────────────────────────────────────────────────────────────────────
  @Post('automation/run')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  @ApiOperation({ summary: 'Run accept-timeout, queue, overdue and auto-close checks now (normally every 5 minutes)' })
  async runAutomationNow(@CurrentTenant() tenantCtx: TenantContext) {
    return this.automationService.runOnce(new Date(), tenantCtx.tenantId);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Routing & assignment: read-only overview and a dry run on sample text
  // ─────────────────────────────────────────────────────────────────────────
  @Get('routing/overview')
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  @ApiOperation({ summary: 'How new tickets are routed and assigned for this company' })
  async routingOverview(@CurrentTenant() tenantCtx: TenantContext) {
    return this.routingPreview.overview(tenantCtx.tenantId);
  }

  @Post('routing/preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  @ApiOperation({ summary: 'Dry run: department, priority, deadline and assignee for a sample complaint (nothing is saved)' })
  async routingPreviewRun(@CurrentTenant() tenantCtx: TenantContext, @Body() dto: RoutingPreviewDto) {
    return this.routingPreview.preview(tenantCtx.tenantId, dto.text);
  }

  @Get('routing/keyword-suggestions')
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  @ApiOperation({ summary: 'Keywords to add, learned from tickets people moved to another department' })
  async keywordSuggestions(@CurrentTenant() tenantCtx: TenantContext) {
    return this.routingPreview.keywordSuggestions(tenantCtx.tenantId);
  }

  @Post('routing/keyword-suggestions/accept')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  @ApiOperation({ summary: 'Add a suggested keyword to its department' })
  async acceptKeyword(@CurrentTenant() tenantCtx: TenantContext, @Body() dto: KeywordSuggestionDto) {
    return this.routingPreview.acceptKeyword(tenantCtx.tenantId, dto.departmentId, dto.keyword);
  }

  @Post('routing/keyword-suggestions/dismiss')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  @ApiOperation({ summary: 'Stop suggesting a keyword for a department' })
  async dismissKeyword(@CurrentTenant() tenantCtx: TenantContext, @Body() dto: KeywordSuggestionDto) {
    return this.routingPreview.dismissKeyword(tenantCtx.tenantId, dto.departmentId, dto.keyword);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // GET /api/v1/tickets/stats — Dashboard statistics
  // ─────────────────────────────────────────────────────────────────────────
  @Get('stats')
  @RequirePermissions(PermissionCode.TICKET_READ)
  @ApiOperation({ summary: 'Get ticket dashboard statistics for the current tenant' })
  async getStats(
    @CurrentTenant() tenantCtx: TenantContext,
    @Query() query: TicketStatsQueryDto,
  ) {
    return this.ticketsService.getStats(tenantCtx.tenantId, query, await this.scopeFor(tenantCtx));
  }

  // ─────────────────────────────────────────────────────────────────────────
  // GET /api/v1/tickets — List with full filtering and pagination
  // ─────────────────────────────────────────────────────────────────────────
  @Get()
  @RequirePermissions(PermissionCode.TICKET_READ)
  @ApiOperation({ summary: 'List tickets with filters, search, and pagination' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'pageSize', required: false, type: Number })
  @ApiQuery({ name: 'status', required: false, enum: ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'AWAITING_CUSTOMER', 'RESOLVED', 'CLOSED', 'CANCELLED'] })
  @ApiQuery({ name: 'priority', required: false, enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] })
  @ApiQuery({ name: 'source', required: false, enum: ['EMAIL', 'PORTAL', 'PHONE', 'MANUAL'] })
  @ApiQuery({ name: 'departmentId', required: false, type: String })
  @ApiQuery({ name: 'assignedToUserId', required: false, type: String })
  @ApiQuery({ name: 'raisedForCustomerId', required: false, type: String })
  @ApiQuery({ name: 'isOverdue', required: false, type: Boolean })
  @ApiQuery({ name: 'unassigned', required: false, type: Boolean, description: 'Only tickets waiting in a queue' })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'sortBy', required: false, enum: ['createdAt', 'updatedAt', 'priority', 'status', 'ticketNumber'] })
  @ApiQuery({ name: 'sortOrder', required: false, enum: ['asc', 'desc'] })
  async listTickets(
    @CurrentTenant() tenantCtx: TenantContext,
    @Query('page') page?: string,
    @Query('pageSize') pageSize?: string,
    @Query('status') status?: string,
    @Query('priority') priority?: string,
    @Query('source') source?: string,
    @Query('departmentId') departmentId?: string,
    @Query('assignedToUserId') assignedToUserId?: string,
    @Query('raisedForCustomerId') raisedForCustomerId?: string,
    @Query('isOverdue') isOverdue?: string,
    @Query('unassigned') unassigned?: string,
    @Query('search') search?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
  ) {
    return this.ticketsService.listTickets(tenantCtx.tenantId, {
      page: page ? parseInt(page, 10) : 1,
      pageSize: pageSize ? parseInt(pageSize, 10) : 20,
      status,
      priority,
      source,
      departmentId,
      assignedToUserId,
      raisedForCustomerId,
      isOverdue: isOverdue !== undefined ? isOverdue === 'true' : undefined,
      unassigned: unassigned === 'true',
      search,
      sortBy,
      sortOrder: sortOrder as 'asc' | 'desc' | undefined,
    }, await this.scopeFor(tenantCtx));
  }

  // ─────────────────────────────────────────────────────────────────────────
  // POST /api/v1/tickets — Create a new ticket
  // ─────────────────────────────────────────────────────────────────────────
  @Post()
  @RequirePermissions(PermissionCode.TICKET_CREATE)
  @ApiOperation({ summary: 'Create a new service ticket (policy-aware intake)' })
  async createTicket(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Body() dto: CreateTicketDto,
  ) {
    return this.ticketsService.createTicket(
      tenantCtx.tenantId,
      user.id,
      dto,
    );
  }

  // ─────────────────────────────────────────────────────────────────────────
  // GET /api/v1/tickets/:id — Single ticket with full timeline
  // ─────────────────────────────────────────────────────────────────────────
  @Get(':id')
  @RequirePermissions(PermissionCode.TICKET_READ)
  @ApiOperation({ summary: 'Get ticket detail with full timeline and assignment history' })
  async getTicket(
    @CurrentTenant() tenantCtx: TenantContext,
    @Param('id') id: string,
  ) {
    return this.ticketsService.getTicketById(tenantCtx.tenantId, id, await this.scopeFor(tenantCtx));
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PATCH /api/v1/tickets/:id/status — Status state machine transition
  // ─────────────────────────────────────────────────────────────────────────
  @Patch(':id/status')
  @RequirePermissions(PermissionCode.TICKET_UPDATE)
  @ApiOperation({ summary: 'Transition ticket status (state machine enforced)' })
  async updateStatus(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Param('id') id: string,
    @Body() dto: UpdateTicketStatusDto,
  ) {
    await this.guardWork(tenantCtx, id);
    return this.ticketsService.updateStatus(
      tenantCtx.tenantId,
      id,
      user.id,
      dto,
    );
  }

  // ─────────────────────────────────────────────────────────────────────────
  // GET /api/v1/tickets/:id/assignees — who this user may (re)assign the ticket to
  // ─────────────────────────────────────────────────────────────────────────
  @Get(':id/suggestions')
  @RequirePermissions(PermissionCode.TICKET_ASSIGN)
  @ApiOperation({ summary: 'Suggested technicians and departments for this ticket, with reasons' })
  async ticketSuggestions(@CurrentTenant() tenantCtx: TenantContext, @Param('id') id: string) {
    const scope = await this.scopeFor(tenantCtx);
    await this.ticketsService.assertTicketAccess(tenantCtx.tenantId, id, scope);
    return this.routingPreview.ticketSuggestions(tenantCtx.tenantId, id);
  }

  @Get(':id/assignees')
  @RequirePermissions(PermissionCode.TICKET_ASSIGN)
  @ApiOperation({ summary: 'Staff this ticket can be assigned to, with workload and availability' })
  async listAssignees(@CurrentTenant() tenantCtx: TenantContext, @Param('id') id: string) {
    const scope = await this.scopeFor(tenantCtx);
    await this.ticketsService.assertTicketAccess(tenantCtx.tenantId, id, scope);
    return this.ticketsService.listAssignees(tenantCtx.tenantId, id, scope);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PATCH /api/v1/tickets/:id/assign — Manual assignment
  // ─────────────────────────────────────────────────────────────────────────
  @Patch(':id/assign')
  @RequirePermissions(PermissionCode.TICKET_ASSIGN)
  @ApiOperation({ summary: 'Assign or re-assign ticket to a team member' })
  async assignTicket(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Param('id') id: string,
    @Body() dto: AssignTicketDto,
  ) {
    const scope = await this.scopeFor(tenantCtx);
    await this.ticketsService.assertTicketAccess(tenantCtx.tenantId, id, scope);
    return this.ticketsService.assignTicket(tenantCtx.tenantId, id, user.id, dto, scope);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PATCH /api/v1/tickets/:id/triage — Department / category (admin, department head)
  // ─────────────────────────────────────────────────────────────────────────
  @Patch(':id/triage')
  @RequirePermissions(PermissionCode.TICKET_ASSIGN)
  @ApiOperation({ summary: 'Set ticket category and/or move it to another department' })
  async triageTicket(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Param('id') id: string,
    @Body() dto: TriageTicketDto,
  ) {
    await this.guardTicket(tenantCtx, id);
    return this.ticketsService.triageTicket(tenantCtx.tenantId, id, user.id, dto);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // POST /api/v1/tickets/:id/release — Assignee returns the ticket to the queue
  // ─────────────────────────────────────────────────────────────────────────
  @Post(':id/release')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionCode.TICKET_UPDATE)
  @ApiOperation({ summary: 'Return an assigned ticket to the department queue (reason required)' })
  async releaseTicket(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Param('id') id: string,
    @Body() dto: ReleaseTicketDto,
  ) {
    await this.guardTicket(tenantCtx, id);
    return this.ticketsService.releaseTicket(tenantCtx.tenantId, id, user.id, dto.reason);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // POST /api/v1/tickets/:id/accept — Assignee accepts and starts work
  // ─────────────────────────────────────────────────────────────────────────
  @Post(':id/accept')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionCode.TICKET_UPDATE)
  @ApiOperation({ summary: 'Accept an assigned ticket (ASSIGNED -> IN_PROGRESS)' })
  async acceptTicket(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Param('id') id: string,
  ) {
    await this.guardTicket(tenantCtx, id);
    return this.ticketsService.acceptTicket(tenantCtx.tenantId, id, user.id);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // POST /api/v1/tickets/:id/take — Employee takes a ticket from their dept queue
  // ─────────────────────────────────────────────────────────────────────────
  @Post(':id/take')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionCode.TICKET_UPDATE)
  @ApiOperation({ summary: 'Take an unassigned ticket from your department queue' })
  async takeTicket(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Param('id') id: string,
  ) {
    await this.guardTicket(tenantCtx, id);
    return this.ticketsService.takeTicket(tenantCtx.tenantId, id, user.id);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // POST /api/v1/tickets/mark-spam — Remove junk tickets (newsletters, alerts)
  // ─────────────────────────────────────────────────────────────────────────
  @Post('mark-spam')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionCode.TICKET_DELETE)
  @ApiOperation({ summary: 'Remove tickets as spam and optionally block their email senders' })
  async markSpam(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Body() dto: MarkTicketsSpamDto,
  ) {
    return this.ticketsService.markAsSpam(tenantCtx.tenantId, user.id, dto.ticketIds, dto.blockSenders ?? true);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Live chat with the customer (same conversation as email/portal replies)
  // ─────────────────────────────────────────────────────────────────────────
  @Post(':id/chat/typing')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionCode.TICKET_READ)
  @ApiOperation({ summary: 'Staff member is typing in the customer chat' })
  async chatTyping(@CurrentTenant() tenantCtx: TenantContext, @Param('id', ParseUUIDPipe) id: string) {
    await this.guardTicket(tenantCtx, id);
    return this.chatService.staffTyping(tenantCtx.tenantId, id);
  }

  @Get(':id/chat')
  @RequirePermissions(PermissionCode.TICKET_READ)
  @ApiOperation({ summary: 'Customer conversation for this ticket, with customer presence' })
  @ApiQuery({ name: 'after', required: false, description: 'Only messages newer than this ISO time' })
  async getChat(
    @CurrentTenant() tenantCtx: TenantContext,
    @Param('id') id: string,
    @Query('after') after?: string,
  ) {
    await this.guardTicket(tenantCtx, id);
    return this.chatService.staffView(tenantCtx.tenantId, id, after);
  }

  @Post(':id/chat')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionCode.TICKET_UPDATE)
  @ApiOperation({ summary: 'Send a chat message to the customer' })
  async sendChat(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Param('id') id: string,
    @Body() dto: SendChatMessageDto,
  ) {
    await this.guardWork(tenantCtx, id);
    return this.chatService.staffSend(tenantCtx.tenantId, id, user.id, dto.message);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Attachments (photos, PDFs, logs) on ticket messages
  // ─────────────────────────────────────────────────────────────────────────
  @Post(':id/attachments')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionCode.TICKET_UPDATE)
  @UseInterceptors(FileInterceptor('file', UPLOAD_OPTIONS))
  @ApiOperation({ summary: 'Attach a file with an optional message (to the customer or internal)' })
  async addAttachment(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Param('id') id: string,
    @Body() dto: StaffAttachmentDto,
    @UploadedFile() file?: UploadedFileLike,
  ) {
    await this.guardWork(tenantCtx, id);
    return this.chatService.staffSendFile(tenantCtx.tenantId, id, user.id, file, dto.message, dto.visibility ?? 'PUBLIC', dto.channel);
  }

  @Get(':id/attachments/:attachmentId')
  @RequirePermissions(PermissionCode.TICKET_READ)
  @ApiOperation({ summary: 'Download a ticket attachment' })
  async getAttachment(
    @CurrentTenant() tenantCtx: TenantContext,
    @Param('id') id: string,
    @Param('attachmentId', ParseUUIDPipe) attachmentId: string,
    @Res() res: Response,
  ) {
    await this.guardTicket(tenantCtx, id);
    sendAttachment(res, await this.chatService.staffFile(tenantCtx.tenantId, id, attachmentId));
  }

  // ─────────────────────────────────────────────────────────────────────────
  // POST /api/v1/tickets/:id/notes — Add a comment/note
  // ─────────────────────────────────────────────────────────────────────────
  @Post(':id/notes')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions(PermissionCode.TICKET_UPDATE)
  @ApiOperation({ summary: 'Add a note or comment to the ticket timeline' })
  async addNote(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Param('id') id: string,
    @Body() dto: AddTicketNoteDto,
  ) {
    await this.guardWork(tenantCtx, id);
    return this.ticketsService.addNote(tenantCtx.tenantId, id, user.id, dto);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // PATCH /api/v1/tickets/:id/priority — Change priority
  // ─────────────────────────────────────────────────────────────────────────
  @Patch(':id/priority')
  @RequirePermissions(PermissionCode.TICKET_UPDATE)
  @ApiOperation({ summary: 'Update ticket priority with timeline entry' })
  async updatePriority(
    @CurrentTenant() tenantCtx: TenantContext,
    @CurrentUser() user: UserPrincipal,
    @Param('id') id: string,
    @Body() dto: UpdateTicketPriorityDto,
  ) {
    await this.guardWork(tenantCtx, id);
    return this.ticketsService.updatePriority(tenantCtx.tenantId, id, user.id, dto);
  }
}
