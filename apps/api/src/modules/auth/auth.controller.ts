import {
  Controller,
  Post,
  Get,
  Body,
  Param,
  Query,
  Req,
  Res,
  HttpCode,
  HttpStatus,
  UseGuards,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth } from '@nestjs/swagger';
import { AuthService } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { SignupDto } from './dto/signup.dto';
import { VerifyEmailDto } from './dto/verify-email.dto';
import { ResendVerificationDto } from './dto/resend-verification.dto';
import { ForgotPasswordDto } from './dto/forgot-password.dto';
import { ResetPasswordDto } from './dto/reset-password.dto';
import { AcceptInvitationDto } from './dto/accept-invitation.dto';
import { MfaVerifyDto } from './dto/mfa-verify.dto';
import { Public } from '../../core/auth/public.decorator';
import { AllowUnverifiedMfa } from '../../core/auth/session-auth.guard';
import { CurrentUser } from '../../core/auth/current-user.decorator';
import { UserPrincipal } from '@kalpak/types';
import { getConfig } from '@kalpak/config';
import { generateCsrfToken } from '@kalpak/auth';
import { SubdomainResolverService } from '../../core/tenant/subdomain-resolver.service';
import { ChangePasswordDto, DisableMfaDto } from './dto/change-password.dto';
import { RateLimiterGuard, RateLimit } from '../../core/auth/rate-limiter.guard';

@ApiTags('Authentication')
@Controller('auth')
@UseGuards(RateLimiterGuard)
export class AuthController {
  private readonly config = getConfig();

  constructor(
    private readonly authService: AuthService,
    private readonly subdomainResolver: SubdomainResolverService
  ) {}

  /**
   * Resolves top-level domain for cookie sharing across tenant subdomains (*.kalpaksolutions.com).
   */
  private getCookieDomain(req?: Request): string | undefined {
    const host = req?.get('host')?.toLowerCase() || '';
    const forwardedHost = req?.get('x-forwarded-host')?.toLowerCase() || '';
    const origin = req?.get('origin')?.toLowerCase() || '';

    // If the request originates from or targets onrender.com staging or localhost, omit domain
    // (Render's shared public suffix *.onrender.com forbids cross-service domain cookies)
    if (
      host.includes('onrender.com') ||
      forwardedHost.includes('onrender.com') ||
      origin.includes('onrender.com') ||
      host.includes('localhost') ||
      host.includes('127.0.0.1')
    ) {
      return undefined;
    }

    const raw = this.config.COOKIE_DOMAIN?.trim();
    if (!raw || raw === 'localhost' || raw.includes('onrender.com')) {
      return undefined;
    }
    return raw.startsWith('.') ? raw : `.${raw}`;
  }

  @Public()
  @Get('resolve-subdomain')
  @ApiOperation({ summary: 'Resolve tenant metadata and branding from host subdomain or parameters' })
  async resolveSubdomain(
    @Req() req: Request,
    @Query('subdomain') querySubdomain?: string
  ) {
    const host = req.get('host');
    const forwardedHost = req.get('x-forwarded-host');
    const tenantSlugHeader = querySubdomain || req.get('x-tenant-slug');
    const origin = req.get('origin');

    return this.authService.resolveSubdomainInfo(host, forwardedHost, tenantSlugHeader, origin);
  }

  @Public()
  @RateLimit({ points: 10, durationSeconds: 60 })
  @Post('login')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Authenticate user with email and password' })
  @ApiResponse({ status: 200, description: 'Authentication successful. HttpOnly session cookie issued.' })
  @ApiResponse({ status: 401, description: 'Invalid credentials' })
  async login(
    @Body() dto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response
  ) {
    const ipAddress = req.ip || req.socket.remoteAddress;
    const userAgent = req.get('user-agent');

    const host = req.get('host');
    const forwardedHost = req.get('x-forwarded-host');
    const tenantSlugHeader = req.get('x-tenant-slug');
    const origin = req.get('origin');
    const subdomain = this.subdomainResolver.extractSubdomain(host, forwardedHost, tenantSlugHeader, origin) || undefined;

    const result = await this.authService.login(dto, ipAddress, userAgent, subdomain);

    // Set secure HttpOnly cookie for browser clients (shared across tenant subdomains)
    const maxAgeMs = this.config.SESSION_TTL_HOURS * 60 * 60 * 1000;
    const cookieDomain = this.getCookieDomain(req);
    const isSecure = this.config.COOKIE_SECURE || process.env.NODE_ENV === 'production' || !!process.env.RENDER;
    res.cookie(this.config.SESSION_COOKIE_NAME, result.rawToken, {
      httpOnly: true,
      secure: isSecure,
      sameSite: isSecure ? 'none' : 'lax',
      maxAge: maxAgeMs,
      path: '/',
      domain: cookieDomain,
    });

    return {
      user: result.user,
      activeTenantId: result.activeTenantId,
      memberships: result.memberships,
      mfaRequired: result.mfaRequired,
      tenantSelectionRequired: result.tenantSelectionRequired,
      // Provide session token explicitly for headless/mobile API clients
      token: result.rawToken,
    };
  }


  @Public()
  @RateLimit({ points: 5, durationSeconds: 900 })
  @Post('signup')
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Register a new B2B tenant organization and first client administrator' })
  async signup(
    @Body() dto: SignupDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response
  ) {
    const ipAddress = req.ip || req.socket.remoteAddress;
    const userAgent = req.get('user-agent');

    const result = await this.authService.signup(dto, ipAddress, userAgent);

    // Set secure HttpOnly session cookie for browser clients only if an active session token is issued
    if ((result as any).rawToken) {
      const maxAgeMs = this.config.SESSION_TTL_HOURS * 60 * 60 * 1000;
      const cookieDomain = this.getCookieDomain(req);
      const isSecure = this.config.COOKIE_SECURE || process.env.NODE_ENV === 'production' || !!process.env.RENDER;
      res.cookie(this.config.SESSION_COOKIE_NAME, (result as any).rawToken, {
        httpOnly: true,
        secure: isSecure,
        sameSite: isSecure ? 'none' : 'lax',
        maxAge: maxAgeMs,
        path: '/',
        domain: cookieDomain,
      });
    }

    return result;
  }

  @Public()
  @RateLimit({ points: 10, durationSeconds: 300 })
  @Post('verify-email')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify email address with single-use expiring token' })
  async verifyEmail(
    @Body() dto: VerifyEmailDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response
  ) {
    const ipAddress = req.ip || req.socket.remoteAddress;
    const userAgent = req.get('user-agent');

    const result = await this.authService.verifyEmail(dto, ipAddress, userAgent);

    if (result.token) {
      const maxAgeMs = this.config.SESSION_TTL_HOURS * 60 * 60 * 1000;
      const cookieDomain = this.getCookieDomain(req);
      const isSecure = this.config.COOKIE_SECURE || process.env.NODE_ENV === 'production' || !!process.env.RENDER;
      res.cookie(this.config.SESSION_COOKIE_NAME, result.token, {
        httpOnly: true,
        secure: isSecure,
        sameSite: isSecure ? 'none' : 'lax',
        maxAge: maxAgeMs,
        path: '/',
        domain: cookieDomain,
      });
    }

    return result;
  }

  @Public()
  @Get('verification-status')
  @ApiOperation({ summary: 'Check if user has verified email on mobile device and fetch 2FA QR code for computer screen' })
  async getVerificationStatus(
    @Query('email') email: string,
    @Query('key') key: string | undefined,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response
  ) {
    const ipAddress = req.ip || req.socket.remoteAddress;
    const userAgent = req.get('user-agent');
    const result = await this.authService.getVerificationStatus(email, ipAddress, userAgent, key);

    if (result.token) {
      const maxAgeMs = this.config.SESSION_TTL_HOURS * 60 * 60 * 1000;
      const cookieDomain = this.getCookieDomain(req);
      const isSecure = this.config.COOKIE_SECURE || process.env.NODE_ENV === 'production' || !!process.env.RENDER;
      res.cookie(this.config.SESSION_COOKIE_NAME, result.token, {
        httpOnly: true,
        secure: isSecure,
        sameSite: isSecure ? 'none' : 'lax',
        maxAge: maxAgeMs,
        path: '/',
        domain: cookieDomain,
      });
    }

    return result;
  }

  @Public()
  @RateLimit({ points: 3, durationSeconds: 300 })
  @Post('resend-verification')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Resend email verification token' })
  async resendVerification(@Body() dto: ResendVerificationDto) {
    return this.authService.resendVerification(dto);
  }


  @Public()
  @RateLimit({ points: 5, durationSeconds: 900 })
  @Post('forgot-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Request password reset token email' })
  async forgotPassword(
    @Body() dto: ForgotPasswordDto,
    @Req() req: Request
  ) {
    const ipAddress = req.ip || req.socket.remoteAddress;
    const userAgent = req.get('user-agent');

    return this.authService.forgotPassword(dto, ipAddress, userAgent);
  }

  @Public()
  @RateLimit({ points: 5, durationSeconds: 900 })
  @Post('reset-password')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Reset account password with valid token' })
  async resetPassword(
    @Body() dto: ResetPasswordDto,
    @Req() req: Request
  ) {
    const ipAddress = req.ip || req.socket.remoteAddress;
    const userAgent = req.get('user-agent');

    return this.authService.resetPassword(dto, ipAddress, userAgent);
  }

  @Public()
  @Get('invitations/:token')
  @ApiOperation({ summary: 'Get public invitation details for employee acceptance' })
  async getPublicInvitation(@Param('token') token: string) {
    return this.authService.getPublicInvitation(token);
  }

  @Public()
  @Post('invitations/accept')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Accept employee invitation and set account password' })
  async acceptInvitation(
    @Body() dto: AcceptInvitationDto,
    @Req() req: Request
  ) {
    const ipAddress = req.ip || req.socket.remoteAddress;
    const userAgent = req.get('user-agent');

    return this.authService.acceptInvitation(dto, ipAddress, userAgent);
  }

  @AllowUnverifiedMfa()
  @Post('mfa/verify')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify 6-digit TOTP code for MFA challenge' })
  async verifyMfa(
    @Body() dto: MfaVerifyDto,
    @Req() req: Request & { session?: { id: string } }
  ) {
    const ipAddress = req.ip || req.socket.remoteAddress;
    const userAgent = req.get('user-agent');
    const sessionId = req.session?.id as string;

    return this.authService.verifyMfa(sessionId, dto.code, ipAddress, userAgent);
  }

  @Get('mfa/status')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current user MFA status and backup codes state' })
  async getMfaStatus(@CurrentUser() user: UserPrincipal) {
    return this.authService.getUserMfaStatus(user.id);
  }

  @Post('mfa/setup')
  @AllowUnverifiedMfa()
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Generate TOTP secret and QR code for in-app 2-step authentication configuration' })
  async setupMfa(@CurrentUser() user: UserPrincipal) {
    return this.authService.setupUserMfa(user.id);
  }

  @Post('mfa/enable')
  @AllowUnverifiedMfa()
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Verify 6-digit code and activate Two-Factor Authentication' })
  async enableMfa(
    @CurrentUser() user: UserPrincipal,
    @Body() dto: MfaVerifyDto,
    @Req() req: Request & { session?: { id: string } }
  ) {
    const ipAddress = req.ip || req.socket.remoteAddress;
    const userAgent = req.get('user-agent');
    return this.authService.enableUserMfa(user.id, dto.code, req.session?.id, ipAddress, userAgent);
  }

  @Post('mfa/disable')
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Disable Two-Factor Authentication for current user' })
  async disableMfa(
    @CurrentUser() user: UserPrincipal,
    @Body() body: DisableMfaDto,
    @Req() req: Request
  ) {
    const ipAddress = req.ip || req.socket.remoteAddress;
    const userAgent = req.get('user-agent');
    return this.authService.disableUserMfa(user.id, body.password, ipAddress, userAgent);
  }

  @Post('change-password')
  @RateLimit({ points: 5, durationSeconds: 900 })
  @ApiBearerAuth()
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Change my password (other devices are signed out)' })
  async changePassword(
    @CurrentUser() user: UserPrincipal,
    @Body() dto: ChangePasswordDto,
    @Req() req: Request & { session?: { id: string } }
  ) {
    const ipAddress = req.ip || req.socket.remoteAddress;
    const userAgent = req.get('user-agent');
    return this.authService.changePassword(user.id, dto.currentPassword, dto.newPassword, req.session?.id, ipAddress, userAgent);
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Revoke active session and clear authentication cookie' })
  async logout(
    @Req() req: Request & { session?: { id: string } },
    @Res({ passthrough: true }) res: Response
  ) {
    const ipAddress = req.ip || req.socket.remoteAddress;
    const userAgent = req.get('user-agent');
    const sessionId = req.session?.id;

    if (sessionId) {
      await this.authService.logout(sessionId, ipAddress, userAgent);
    }

    const cookieDomain = this.getCookieDomain(req);
    const isSecure = this.config.COOKIE_SECURE || process.env.NODE_ENV === 'production' || !!process.env.RENDER;
    res.clearCookie(this.config.SESSION_COOKIE_NAME, {
      httpOnly: true,
      secure: isSecure,
      sameSite: isSecure ? 'none' : 'lax',
      path: '/',
      domain: cookieDomain,
    });

    return { message: 'Logged out successfully' };
  }

  @Get('me')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current user identity, active tenant, and assigned permissions' })
  async getMe(
    @CurrentUser() user: UserPrincipal,
    @Req() req: Request & { session?: { id: string } }
  ) {
    return this.authService.getCurrentSession(user.id, req.session?.id as string);
  }

  @Get('csrf')
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Generate CSRF protection token for active session' })
  getCsrfToken(@Req() req: Request & { session?: { id: string } }) {
    const sessionId = req.session?.id || 'anonymous';
    const csrfToken = generateCsrfToken(sessionId, this.config.CSRF_SECRET);
    return { csrfToken };
  }
}
