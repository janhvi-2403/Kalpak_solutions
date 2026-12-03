import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Patch, Post, Put, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsEmail,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  MinLength,
} from 'class-validator';
import { PermissionCode, TenantContext, UserPrincipal } from '@kalpak/types';
import { CurrentUser } from '../../core/auth/current-user.decorator';
import { CurrentTenant } from '../../core/tenant/current-tenant.decorator';
import { TenantGuard } from '../../core/tenant/tenant.guard';
import { PermissionsGuard } from '../../core/rbac/permissions.guard';
import { RequirePermissions } from '../../core/rbac/require-permissions.decorator';
import { Public } from '../../core/auth/public.decorator';
import { RateLimit, RateLimiterGuard } from '../../core/auth/rate-limiter.guard';
import { ChatbotService } from './chatbot.service';

const SLUG = /^[a-z0-9-]{2,60}$/;

class SessionDto {
  @IsOptional()
  @IsString()
  @Matches(/^[a-f0-9]{48}$/)
  sessionKey?: string;
}

class BotMessageDto extends SessionDto {
  @IsString()
  @MinLength(1)
  @MaxLength(1000)
  message!: string;
}

class BotFeedbackDto extends SessionDto {
  @IsUUID()
  articleId!: string;

  @IsBoolean()
  helpful!: boolean;
}

class BotTicketDto extends SessionDto {
  @IsString()
  @MinLength(2)
  @MaxLength(100)
  name!: string;

  @IsOptional()
  @IsEmail()
  @MaxLength(255)
  email?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  phone?: string;

  @IsString()
  @MinLength(10)
  @MaxLength(5000)
  description!: string;

  @IsOptional()
  @IsUUID()
  productId?: string;
}

class BotStatusDto extends SessionDto {
  @IsString()
  @MinLength(5)
  @MaxLength(40)
  ticketNumber!: string;

  @IsString()
  @MinLength(5)
  @MaxLength(255)
  contact!: string;
}

class ChatbotSettingsDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsString() @MaxLength(60) botName?: string;
  @IsOptional() @IsString() @MaxLength(500) greeting?: string;
  @IsOptional() @IsString() @Matches(/^#[0-9a-fA-F]{6}$/) accentColor?: string;
  @IsOptional() @IsBoolean() allowTicketCreation?: boolean;
  @IsOptional() @IsString() @MaxLength(1000) instructions?: string;
  @IsOptional() @IsBoolean() aiEnabled?: boolean;
  @IsOptional() @IsIn(['GEMINI', 'GROQ']) aiProvider?: string;
  @IsOptional() @IsString() @MaxLength(80) aiModel?: string;
  @IsOptional() @IsString() @MaxLength(300) aiApiKey?: string;
  @IsOptional() @IsBoolean() clearAiKey?: boolean;
}

class ArticleDto {
  @IsOptional() @IsString() @MinLength(3) @MaxLength(200) title?: string;
  @IsOptional() @IsString() @MinLength(10) @MaxLength(20000) body?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) @MaxLength(60, { each: true }) keywords?: string[];
  @IsOptional() @IsString() @MaxLength(80) category?: string;
  @IsOptional() @IsUUID() productId?: string | null;
  @IsOptional() @IsBoolean() isPublished?: boolean;
}

class CreateArticleDto extends ArticleDto {
  @IsString() @MinLength(3) @MaxLength(200) declare title: string;
  @IsString() @MinLength(10) @MaxLength(20000) declare body: string;
}

/** The public chat window (/help/<company>). No login; rate limited per visitor. */
@ApiTags('Chatbot (public)')
@Controller('public/chatbot/:slug')
@UseGuards(RateLimiterGuard)
export class ChatbotPublicController {
  constructor(private readonly bot: ChatbotService) {}

  private slug(slug: string) {
    return SLUG.test(slug) ? slug : '-';
  }

  @Get()
  @Public()
  @RateLimit({ points: 60, durationSeconds: 60 })
  @ApiOperation({ summary: 'Chat window settings (name, greeting, colour, popular questions)' })
  config(@Param('slug') slug: string) {
    return this.bot.publicConfig(this.slug(slug));
  }

  @Post('message')
  @Public()
  @HttpCode(HttpStatus.OK)
  @RateLimit({ points: 20, durationSeconds: 60 })
  @ApiOperation({ summary: 'Ask the bot' })
  message(@Param('slug') slug: string, @Body() dto: BotMessageDto) {
    return this.bot.message(this.slug(slug), dto.sessionKey, dto.message);
  }

  @Get('articles/:id')
  @Public()
  @RateLimit({ points: 60, durationSeconds: 60 })
  @ApiOperation({ summary: 'Read a full help article' })
  article(@Param('slug') slug: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.bot.publicArticle(this.slug(slug), id);
  }

  @Post('feedback')
  @Public()
  @HttpCode(HttpStatus.OK)
  @RateLimit({ points: 20, durationSeconds: 60 })
  @ApiOperation({ summary: '"Did this help?"' })
  feedback(@Param('slug') slug: string, @Body() dto: BotFeedbackDto) {
    return this.bot.feedback(this.slug(slug), dto.sessionKey ?? '', dto.articleId, dto.helpful);
  }

  @Post('ticket')
  @Public()
  @HttpCode(HttpStatus.OK)
  @RateLimit({ points: 5, durationSeconds: 300 })
  @ApiOperation({ summary: 'Raise a support ticket from the chat' })
  ticket(@Param('slug') slug: string, @Body() dto: BotTicketDto) {
    return this.bot.createTicket(this.slug(slug), dto.sessionKey ?? '', dto);
  }

  @Post('status')
  @Public()
  @HttpCode(HttpStatus.OK)
  @RateLimit({ points: 10, durationSeconds: 300 })
  @ApiOperation({ summary: 'Ticket status (needs the email or phone on the ticket)' })
  status(@Param('slug') slug: string, @Body() dto: BotStatusDto) {
    return this.bot.ticketStatus(this.slug(slug), dto.sessionKey ?? '', dto.ticketNumber, dto.contact);
  }
}

/** Company admins: chatbot settings, knowledge base and conversations. */
@ApiTags('Chatbot (company)')
@ApiBearerAuth()
@Controller('chatbot')
@UseGuards(TenantGuard, PermissionsGuard)
export class ChatbotAdminController {
  constructor(private readonly bot: ChatbotService) {}

  @Get('settings')
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  settings(@CurrentTenant() ctx: TenantContext) {
    return this.bot.settingsView(ctx.tenantId);
  }

  @Put('settings')
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  updateSettings(@CurrentTenant() ctx: TenantContext, @Body() dto: ChatbotSettingsDto) {
    return this.bot.updateSettings(ctx.tenantId, dto);
  }

  @Post('settings/test-ai')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  testAi(@CurrentTenant() ctx: TenantContext) {
    return this.bot.testAi(ctx.tenantId);
  }

  @Get('articles')
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  articles(@CurrentTenant() ctx: TenantContext, @Query('q') q?: string) {
    return this.bot.listArticles(ctx.tenantId, q?.slice(0, 100));
  }

  @Post('articles')
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  createArticle(@CurrentTenant() ctx: TenantContext, @CurrentUser() user: UserPrincipal, @Body() dto: CreateArticleDto) {
    return this.bot.createArticle(ctx.tenantId, user.id, dto);
  }

  @Patch('articles/:id')
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  updateArticle(@CurrentTenant() ctx: TenantContext, @Param('id', ParseUUIDPipe) id: string, @Body() dto: ArticleDto) {
    return this.bot.updateArticle(ctx.tenantId, id, dto);
  }

  @Delete('articles/:id')
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  deleteArticle(@CurrentTenant() ctx: TenantContext, @Param('id', ParseUUIDPipe) id: string) {
    return this.bot.deleteArticle(ctx.tenantId, id);
  }

  @Get('conversations')
  @RequirePermissions(PermissionCode.TENANT_SETTINGS)
  conversations(@CurrentTenant() ctx: TenantContext, @Query('status') status?: string) {
    const allowed = ['OPEN', 'ANSWERED', 'UNANSWERED', 'TICKET_CREATED'];
    return this.bot.conversations(ctx.tenantId, status && allowed.includes(status) ? status : undefined);
  }
}
