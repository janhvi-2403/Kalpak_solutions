import {
  Res,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Logger,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { PermissionCode, TenantContext } from '@kalpak/types';
import { CurrentTenant } from '../../core/tenant/current-tenant.decorator';
import { TenantGuard } from '../../core/tenant/tenant.guard';
import { PermissionsGuard } from '../../core/rbac/permissions.guard';
import { RequirePermissions } from '../../core/rbac/require-permissions.decorator';
import { Public } from '../../core/auth/public.decorator';
import { RateLimit, RateLimiterGuard } from '../../core/auth/rate-limiter.guard';
import { WhatsAppService } from '../../core/whatsapp/whatsapp.service';
import { WhatsAppInboundService } from './whatsapp-inbound.service';

class ConnectWhatsAppDto {
  @IsString()
  @Matches(/^\d{5,40}$/, { message: 'Phone number ID is digits only (copy it from Meta).' })
  phoneNumberId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  businessAccountId?: string;

  /** Leave empty to keep the saved token */
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  accessToken?: string;

  /** Leave empty to keep the saved secret */
  @IsOptional()
  @IsString()
  @MaxLength(200)
  appSecret?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  templateName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(15)
  templateLanguage?: string;
}

class ActiveDto {
  @IsBoolean()
  isActive!: boolean;
}

class TestDto {
  @IsString()
  @MinLength(8)
  @MaxLength(30)
  phone!: string;
}

/** A company connects its own WhatsApp Business number (Settings → WhatsApp). */
@ApiTags('WhatsApp (company settings)')
@ApiBearerAuth()
@Controller('whatsapp')
@UseGuards(TenantGuard, PermissionsGuard)
export class WhatsAppSettingsController {
  constructor(private readonly whatsapp: WhatsAppService) {}

  @Get()
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  @ApiOperation({ summary: 'WhatsApp connection, webhook details and the template to create in Meta' })
  view(@CurrentTenant() ctx: TenantContext) {
    return this.whatsapp.view(ctx.tenantId);
  }

  @Put()
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  @ApiOperation({ summary: 'Connect or update (details are checked with Meta before saving)' })
  connect(@CurrentTenant() ctx: TenantContext, @Body() dto: ConnectWhatsAppDto) {
    return this.whatsapp.connect(ctx.tenantId, dto);
  }

  @Post('template')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  @ApiOperation({ summary: 'Check the message template in Meta; create it if missing, fix its language' })
  setupTemplate(@CurrentTenant() ctx: TenantContext) {
    return this.whatsapp.setupTemplate(ctx.tenantId);
  }

  @Patch()
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  @ApiOperation({ summary: 'Pause or resume WhatsApp without deleting the connection' })
  setActive(@CurrentTenant() ctx: TenantContext, @Body() dto: ActiveDto) {
    return this.whatsapp.setActive(ctx.tenantId, dto.isActive);
  }

  @Delete()
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  @ApiOperation({ summary: 'Disconnect WhatsApp (messages go by email again)' })
  disconnect(@CurrentTenant() ctx: TenantContext) {
    return this.whatsapp.disconnect(ctx.tenantId);
  }

  @Post('test')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  @ApiOperation({ summary: 'Send the template to a phone number to check everything works' })
  test(@CurrentTenant() ctx: TenantContext, @Body() dto: TestDto) {
    return this.whatsapp.sendTest(ctx.tenantId, dto.phone);
  }
}

/** Meta calls this for each company's number (URL shown in the company's WhatsApp settings). */
@ApiTags('WhatsApp webhook (Meta)')
@Controller('public/whatsapp/webhook')
@UseGuards(RateLimiterGuard)
export class WhatsAppWebhookController {
  private readonly logger = new Logger(WhatsAppWebhookController.name);

  constructor(
    private readonly whatsapp: WhatsAppService,
    private readonly inbound: WhatsAppInboundService,
  ) {}

  @Get(':connectionId')
  @Public()
  @RateLimit({ points: 30, durationSeconds: 60 })
  @ApiOperation({ summary: "Meta's verification call" })
  async verify(
    @Param('connectionId') connectionId: string,
    @Query('hub.mode') mode: string,
    @Query('hub.verify_token') token: string,
    @Query('hub.challenge') challenge: string,
    @Res() res: { status: (code: number) => any },
  ) {
    const ok = await this.whatsapp.verifyChallenge(connectionId, mode, token, challenge);
    if (ok === null) throw new ForbiddenException('Verification failed');
    // Meta wants the bare challenge back. @Res() skips the global {success, data} wrapper,
    // which made Meta reject the callback URL.
    res.status(200).type('text/plain').send(String(ok));
  }

  @Post(':connectionId')
  @Public()
  @HttpCode(HttpStatus.OK)
  @RateLimit({ points: 600, durationSeconds: 60 })
  @ApiOperation({ summary: 'Incoming messages and delivery receipts (signed by Meta)' })
  async receive(
    @Param('connectionId') connectionId: string,
    @Req() req: { rawBody?: Buffer; body: any },
    @Headers('x-hub-signature-256') signature: string | undefined,
  ) {
    const conn = await this.whatsapp.verifySignature(connectionId, req.rawBody, signature);
    if (!conn) throw new UnauthorizedException('Invalid signature');
    if (!conn.isActive) return { ok: true };
    // Answer Meta at once; tickets are created in the background
    void this.inbound.handleWebhook(conn.tenantId, req.body).catch((err) => this.logger.error(`WhatsApp webhook failed: ${err}`));
    return { ok: true };
  }
}
