'use client';

import React, { useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { apiClient, ApiClientError, setAuthToken } from '@/lib/api-client';
import {
  Button,
  Input,
  PasswordInput,
  Checkbox,
  Alert,
} from '@/components/ui';
import {
  Building2,
  ArrowRight,
  ArrowLeft,
  Mail,
} from 'lucide-react';
import { AuthLoginResponse } from '@kalpak/types';

import { useAuth } from '@/lib/auth-context';
import { KalpakLogo } from '@/components/KalpakLogo';
import {
  buildTenantSubdomainUrl,
  sanitizeReturnUrl,
  getDefaultDashboardForRole,
} from '@/lib/subdomain';

export function LoginForm() {
  const { refetchSession, subdomainSlug, subdomainTenant } = useAuth();
  const searchParams = useSearchParams();

  // Login form state
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [tenantSlug, setTenantSlug] = useState(subdomainSlug || '');
  const [rememberMe, setRememberMe] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [isLoading, setIsLoading] = useState(false);

  // Unverified email handler state
  const [unverifiedEmail, setUnverifiedEmail] = useState<string | null>(null);
  const [isResendingVerification, setIsResendingVerification] = useState(false);
  const [resendStatusMessage, setResendStatusMessage] = useState<string | null>(null);

  // Sync subdomain slug if loaded asynchronously
  React.useEffect(() => {
    if (subdomainSlug && !tenantSlug) {
      setTenantSlug(subdomainSlug);
    }
  }, [subdomainSlug, tenantSlug]);

  // Inline MFA Challenge state
  const [isMfaStep, setIsMfaStep] = useState(false);
  const [totpCode, setTotpCode] = useState('');
  const [otpSentTo, setOtpSentTo] = useState<string | null>(null);
  const [resendIn, setResendIn] = useState(0);
  const [isResendingCode, setIsResendingCode] = useState(false);
  const [codeNotice, setCodeNotice] = useState<string | null>(null);

  // Countdown before "Send a new code" works again
  React.useEffect(() => {
    if (resendIn <= 0) return;
    const t = setTimeout(() => setResendIn((n) => n - 1), 1000);
    return () => clearTimeout(t);
  }, [resendIn]);
  const [cachedUser, setCachedUser] = useState<AuthLoginResponse['user'] | null>(null);

  const [warmingStatus, setWarmingStatus] = useState<string | null>(null);

  React.useEffect(() => {
    const handleWarming = (e: Event) => {
      const customEvent = e as CustomEvent<{ retryCount: number; maxRetries: number }>;
      const attempt = customEvent.detail?.retryCount || 1;
      setWarmingStatus(`Waking up cloud server (attempt ${attempt}/5)... please wait`);
    };
    const handleReady = () => {
      setWarmingStatus(null);
    };

    window.addEventListener('kalpak:server-warming', handleWarming);
    window.addEventListener('kalpak:server-ready', handleReady);
    return () => {
      window.removeEventListener('kalpak:server-warming', handleWarming);
      window.removeEventListener('kalpak:server-ready', handleReady);
    };
  }, []);

  const navigateAfterAuth = (
    isSuperAdmin: boolean,
    userRole: string | null | undefined,
    tenantSlug: string | null | undefined,
    tenantSettings?: any
  ) => {
    if (isSuperAdmin && userRole !== 'CLIENT_ADMIN') {
      const dest = sanitizeReturnUrl(searchParams?.get('returnUrl'), '/super-admin/dashboard');
      window.location.href = dest;
      return;
    }

    const defaultDest = getDefaultDashboardForRole(userRole, false, tenantSlug);
    const planParam = searchParams?.get('plan');
    let dest = planParam
      ? `/checkout?plan=${planParam}`
      : sanitizeReturnUrl(searchParams?.get('returnUrl'), defaultDest);

    // If Client Admin has not finished onboarding, always route to plans page
    // unless they are already heading to plans, checkout, or onboarding
    const onboardingCompleted = (tenantSettings as any)?.onboarding?.completed;
    if (
      userRole === 'CLIENT_ADMIN' &&
      onboardingCompleted === false &&
      !dest.startsWith('/plans') &&
      !dest.startsWith('/checkout') &&
      !dest.startsWith('/onboarding')
    ) {
      dest = '/plans';
    }

    if (tenantSlug && !dest.startsWith('/plans') && !dest.startsWith('/checkout') && !dest.startsWith('/onboarding') && userRole !== 'CUSTOMER') {
      window.location.href = buildTenantSubdomainUrl(tenantSlug, dest);
    } else {
      window.location.href = dest;
    }
  };

  const triggerLogin = async (loginEmail: string, loginPassword: string, loginTenantSlug?: string) => {
    setError(null);
    setIsLoading(true);

    try {
      const response = await apiClient<AuthLoginResponse>('/auth/login', {
        method: 'POST',
        body: JSON.stringify({
          email: loginEmail.trim().toLowerCase(),
          password: loginPassword,
          tenantSlug: loginTenantSlug?.trim() || undefined,
        }),
      });

      setCachedUser(response.user);
      if ((response as any).token) {
        setAuthToken((response as any).token);
      }

      // Handle MFA Challenge
      if (response.mfaRequired) {
        setIsMfaStep(true);
        setTotpCode('');
        setOtpSentTo((response as any).otpSentTo || loginEmail.trim().toLowerCase());
        setCodeNotice(null);
        setResendIn(60);
        setIsLoading(false);
        return;
      }



      // Refresh session state and route according to authoritative role and environment
      const freshSession = await refetchSession();
      const isSuperAdmin = Boolean(
        response.user?.isSuperAdmin ||
        freshSession?.user?.isSuperAdmin ||
        freshSession?.activeRole === 'SUPER_ADMIN'
      );
      const userRole = freshSession?.activeRole;
      const targetTenantSlug = freshSession?.activeTenant?.slug;

      navigateAfterAuth(isSuperAdmin, userRole, targetTenantSlug, freshSession?.activeTenant?.settings);
    } catch (err) {
      if (err instanceof ApiClientError) {
        const rawMsg = err.errorResponse?.message || '';
        const errCode = (err.errorResponse as any)?.code;
        const errEmail = (err.errorResponse as any)?.email;

        if (errCode === 'EMAIL_NOT_VERIFIED' || rawMsg.toLowerCase().includes('verify your email')) {
          setUnverifiedEmail(errEmail || loginEmail.trim().toLowerCase());
          setError(rawMsg || 'Please verify your email address before signing in.');
          return;
        }

        const isLocalhost =
          typeof window !== 'undefined' &&
          (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');

        if (
          !rawMsg ||
          rawMsg.includes('<html') ||
          rawMsg.includes('<!DOCTYPE') ||
          rawMsg.includes('502 Bad Gateway') ||
          rawMsg.trim().startsWith('<')
        ) {
          setError(
            isLocalhost
              ? 'Backend API server is not running on port 4000. Please start the backend with: pnpm --filter @kalpak/api run start:dev'
              : 'The server is waking up from sleep on the Render free tier (cold start). Please wait ~30-60 seconds and try again.'
          );
        } else {
          setError(rawMsg);
        }
      } else if (err instanceof Error && err.name === 'AbortError') {
        setError('The server is taking longer than usual to respond (waking up). Please try again in a moment.');
      } else {
        setError('Unable to communicate with the authentication service. Please check your connection.');
      }
    } finally {
      setIsLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    await triggerLogin(email, password, tenantSlug);
  };

  const handleResendFromLogin = async () => {
    const targetEmail = unverifiedEmail || email.trim().toLowerCase();
    if (!targetEmail) return;
    setIsResendingVerification(true);
    setResendStatusMessage(null);
    try {
      const res = await apiClient<{ message: string; verificationUrl?: string; emailDelivered?: boolean }>(
        '/auth/resend-verification',
        {
          method: 'POST',
          body: JSON.stringify({ email: targetEmail }),
        }
      );
      setResendStatusMessage(res.message || 'Verification link has been dispatched.');
    } catch (err: any) {
      setResendStatusMessage(err?.errorResponse?.message || 'Failed to request verification email.');
    } finally {
      setIsResendingVerification(false);
    }
  };

  const handleMfaSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setIsLoading(true);

    try {
      await apiClient('/auth/mfa/verify', {
        method: 'POST',
        body: JSON.stringify({ code: totpCode.trim() }),
      });

      const freshSession = await refetchSession();
      const isSuperAdmin = Boolean(
        cachedUser?.isSuperAdmin ||
        freshSession?.user?.isSuperAdmin ||
        freshSession?.activeRole === 'SUPER_ADMIN'
      );
      const userRole = freshSession?.activeRole;
      const targetTenantSlug = freshSession?.activeTenant?.slug;

      navigateAfterAuth(isSuperAdmin, userRole, targetTenantSlug, freshSession?.activeTenant?.settings);
    } catch (err) {
      if (err instanceof ApiClientError) {
        if ((err.errorResponse as any)?.code === 'OTP_LOCKED') {
          // Too many wrong codes: start again with the password
          setIsMfaStep(false);
          setTotpCode('');
        }
        setError(err.errorResponse.message || 'Wrong code. Please try again.');
      } else {
        setError('Failed to verify code. Please check your network connection.');
      }
    } finally {
      setIsLoading(false);
    }
  };



  const handleResendCode = async () => {
    setError(null);
    setCodeNotice(null);
    setIsResendingCode(true);
    try {
      const res = await apiClient<{ otpSentTo?: string }>('/auth/mfa/resend', { method: 'POST' });
      if (res.otpSentTo) setOtpSentTo(res.otpSentTo);
      setTotpCode('');
      setResendIn(60);
      setCodeNotice('A new code is on its way. The earlier code no longer works.');
    } catch (err) {
      setError(err instanceof ApiClientError ? err.errorResponse.message || 'Could not send a new code.' : 'Could not send a new code.');
    } finally {
      setIsResendingCode(false);
    }
  };

  return (
    <div className="w-full max-w-xl">
      <div className="bg-white p-8 sm:p-10 rounded-2xl border border-slate-200/80 shadow-xl shadow-orange-500/5">
        <div className="mb-8">
          <div className="mb-4">
            <KalpakLogo />
          </div>

          {!isMfaStep ? (
            <>
              {subdomainSlug ? (
                <div className="mb-3 inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-orange-50 text-orange-800 border border-orange-200 text-xs font-bold tracking-wide">
                  <Building2 className="w-3.5 h-3.5 text-orange-600" />
                  <span>Signing in to {subdomainTenant?.name || subdomainSlug}</span>
                </div>
              ) : null}
              <h1 className="text-2xl font-extrabold text-slate-900 tracking-tight">
                {subdomainTenant ? `${subdomainTenant.name} Portal` : 'Sign In to Platform'}
              </h1>
              <p className="text-sm text-slate-500 mt-1">
                {subdomainTenant
                  ? 'Enter your credentials to access your organization workspace.'
                  : 'Enter your credentials to access your service management workspace.'}
              </p>
            </>
          ) : (
            <>
              <div className="flex items-center gap-2 mb-2">
                <div className="w-8 h-8 rounded-lg bg-orange-500/10 text-orange-600 border border-orange-500/20 flex items-center justify-center">
                  <Mail className="w-4 h-4" />
                </div>
                <h1 className="text-xl font-extrabold text-slate-900 tracking-tight">Check your email</h1>
              </div>
              <p className="text-sm text-slate-500">
                We sent a 6-digit code to <strong className="font-semibold text-slate-800">{otpSentTo}</strong>. It works for 10 minutes.
              </p>
            </>
          )}
        </div>

        {unverifiedEmail ? (
          <div className="mb-6 p-4 rounded-xl border border-amber-300 bg-amber-50/90 text-amber-900 shadow-sm text-left">
            <div className="flex items-start gap-3">
              <Mail className="w-5 h-5 text-amber-600 mt-0.5 shrink-0" />
              <div className="flex-1">
                <h4 className="text-sm font-bold text-amber-900">Email Verification Required</h4>
                <p className="text-xs text-amber-800 mt-1 leading-relaxed">
                  Your account (<strong className="font-semibold text-amber-950">{unverifiedEmail}</strong>) is registered, but your email address has not been verified yet. Check your inbox or spam folder.
                </p>

                {resendStatusMessage && (
                  <p className="text-xs font-semibold text-emerald-800 bg-emerald-100/70 border border-emerald-300 rounded-lg p-2.5 mt-2.5">
                    {resendStatusMessage}
                  </p>
                )}

                <div className="mt-3 flex flex-wrap items-center gap-2 pt-2 border-t border-amber-200/80">
                  <button
                    type="button"
                    onClick={handleResendFromLogin}
                    disabled={isResendingVerification}
                    className="text-xs font-bold text-orange-700 hover:text-orange-900 underline disabled:opacity-50"
                  >
                    {isResendingVerification ? 'Resending...' : 'Resend Verification Email'}
                  </button>
                  <span className="text-amber-400">&bull;</span>
                  <Link
                    href={`/verify-email?email=${encodeURIComponent(unverifiedEmail)}`}
                    className="text-xs font-bold text-slate-700 hover:text-slate-900 underline"
                  >
                    Verification Page &rarr;
                  </Link>
                </div>
              </div>
            </div>
          </div>
        ) : error ? (
          <div className="mb-6">
            <Alert variant="error">{error}</Alert>
          </div>
        ) : searchParams?.get('setup') === 'complete' && !isMfaStep ? (
          <div className="mb-6">
            <Alert variant="success">
              Your plan is active and your company workspace is configured. Sign in to open your Client Admin dashboard.
            </Alert>
          </div>
        ) : null}

        {!isMfaStep ? (
          <>
            {/* Step 1: Standard / Super Admin Login Form */}
            <form onSubmit={handleSubmit} className="space-y-4">
            <Input
              id="login-email"
              type="email"
              label="Work or Official Email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="alice@company.com"
            />

            <PasswordInput
              id="login-password"
              label="Password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="••••••••••••"
            />

            {!subdomainSlug ? (
              <div className="pt-1">
                <Input
                  id="login-tenant"
                  type="text"
                  label="Organization Slug (Optional)"
                  value={tenantSlug}
                  onChange={(e) => setTenantSlug(e.target.value)}
                  placeholder="e.g. acme-corp"
                  helperText="Leave empty for Super Admin or default workspace"
                />
              </div>
            ) : null}


            <div className="flex items-center justify-between pt-1 text-sm">
              <Checkbox
                id="remember-session"
                label="Remember session"
                checked={rememberMe}
                onChange={(e) => setRememberMe(e.target.checked)}
              />
              <Link
                href="/forgot-password"
                className="font-semibold text-orange-600 hover:text-orange-700 transition-colors text-xs"
              >
                Forgot password?
              </Link>
            </div>

            <Button
              id="login-submit-btn"
              type="submit"
              isLoading={isLoading}
              className="w-full mt-4 h-11 text-sm font-extrabold shadow-lg shadow-orange-500/20"
            >
              <span>{warmingStatus ? 'Connecting to Cloud...' : 'Sign In to Workspace'}</span>
              {!warmingStatus && <ArrowRight className="ml-2 w-4 h-4" />}
            </Button>
            {warmingStatus && (
              <p className="text-center text-xs text-orange-600 font-semibold animate-pulse mt-2">
                {warmingStatus}
              </p>
            )}
          </form>
        </>
      ) : (
          /* Step 2: 6-digit code e-mailed after the password */
          <form onSubmit={handleMfaSubmit} className="space-y-4">
            {codeNotice ? <Alert variant="success">{codeNotice}</Alert> : null}
            <div>
              <Input
                id="login-mfa-code"
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                label="6-digit code"
                required
                autoFocus
                maxLength={6}
                value={totpCode}
                onChange={(e) => setTotpCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="123456"
                className="text-center tracking-widest text-2xl font-mono font-bold"
              />
              <p className="mt-1.5 text-xs text-slate-500">Not in your inbox? Check the spam folder.</p>
            </div>

            <Button
              type="submit"
              isLoading={isLoading}
              disabled={totpCode.length !== 6}
              className="w-full h-11 text-sm font-extrabold shadow-lg shadow-orange-500/20 mt-2"
            >
              <span>Verify & Continue</span>
              <ArrowRight className="ml-2 w-4 h-4" />
            </Button>

            <div className="flex items-center justify-between pt-3 text-xs">
              <button
                type="button"
                onClick={() => void handleResendCode()}
                disabled={resendIn > 0 || isResendingCode}
                className="text-orange-600 hover:text-orange-700 font-bold transition-colors disabled:text-slate-400 disabled:cursor-not-allowed"
              >
                {isResendingCode ? 'Sending...' : resendIn > 0 ? `Send a new code in ${resendIn}s` : 'Send a new code'}
              </button>

              <button
                type="button"
                onClick={() => {
                  setIsMfaStep(false);
                  setTotpCode('');
                  setError(null);
                  setCodeNotice(null);
                }}
                className="text-slate-500 hover:text-slate-700 font-medium inline-flex items-center gap-1 transition-colors"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Back</span>
              </button>
            </div>
          </form>
        )}

        <div className="mt-6 pt-4 border-t border-slate-100 text-center text-sm text-slate-600">
          Need a new organization account?{' '}
          <Link href="/signup" className="font-bold text-orange-600 hover:text-orange-700 transition-colors">
            Register Organization
          </Link>
        </div>
      </div>

    </div>
  );
}
