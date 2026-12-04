/**
 * Kalpak provides the AI: one platform key (AI_GEMINI_API_KEY, set by the platform owner in
 * Render) serves every company, so companies never deal with keys or models. Kalpak picks the
 * model and moves to the next one if Google retires it.
 *
 * Cost control, the way SaaS help desks do it:
 * - Monthly AI allowance per plan (plan limits `aiCallsMonthly`; Starter 0, Professional 1000,
 *   Enterprise 5000 by default), which the super admin can raise or lower for one company.
 * - Daily fair-use limit per company, so one company cannot use the shared quota in an hour.
 * - Company admins are told at 80% and 100% of the allowance (once each per month).
 * - Tokens are counted per company and day, so the super admin sees the real cost.
 * When AI cannot be used, callers carry on without it (rules / articles). A company that saved
 * its own key earlier keeps using it, outside these limits.
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { getConfig } from '@kalpak/config';
import { decryptSecret } from '@kalpak/auth';
import { SystemRole } from '@kalpak/types';
import { PrismaService } from '../database/prisma.service';
import { EntitlementsService } from '../entitlements/entitlements.service';
import { AI_PROVIDERS, AiCallOptions, AiProvider, AiTokenUsage, callLlm } from '../../modules/chatbot/ai-answer';

export type AiPurpose = 'ROUTING' | 'CHATBOT';

/**
 * Tried in order; a model Google has retired, or one that is too slow right now, is skipped.
 * Fixed fast models first: "gemini-flash-latest" points at Google's newest model, which "thinks"
 * before answering and can take longer than a customer should wait.
 */
export const PLATFORM_GEMINI_MODELS = ['gemini-2.5-flash', 'gemini-2.0-flash', 'gemini-flash-latest'];

export interface PlatformAiSettings {
  enabled: boolean;
  /** Fair-use cap per company per day */
  dailyLimitPerCompany: number;
  /** Price per million tokens in rupees, for the cost estimate (0 on Google's free tier) */
  inputPricePerMillion: number;
  outputPricePerMillion: number;
}

/** AI cannot be used right now; `reason` is safe to show to the company. */
export class AiUnavailableError extends Error {
  constructor(
    readonly reason: string,
    readonly attempted: boolean,
  ) {
    super(reason);
  }
}

export const AI_ALERT_THRESHOLDS = [80, 100];
const SETTINGS_KEY = 'ai';
const CACHE_MS = 60_000;
const IST_MS = 5.5 * 3_600_000;
const isModelGone = (msg: string) => /not found|is not supported|no longer available|deprecated|404/i.test(msg);
const isTimeout = (msg: string) => /timeout|timed out|aborted/i.test(msg);
const isQuota = (msg: string) => /quota|rate limit|resource.?exhausted|429|too many requests/i.test(msg);

/** Today's date (India) as a DATE column value. */
export function usageDay(now = new Date()): Date {
  const ist = new Date(now.getTime() + IST_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()));
}

/** First day of this month (India) as a DATE column value. */
export function usageMonthStart(now = new Date()): Date {
  const ist = new Date(now.getTime() + IST_MS);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), 1));
}

/** First day of next month (India): when the allowance starts again. */
export function usageMonthReset(now = new Date()): Date {
  const start = usageMonthStart(now);
  return new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1));
}

const monthKey = (now = new Date()) => usageMonthStart(now).toISOString().slice(0, 7);
const fmt = (n: number) => n.toLocaleString('en-IN');
const resetText = (now = new Date()) =>
  usageMonthReset(now).toLocaleDateString('en-IN', { day: 'numeric', month: 'long', timeZone: 'UTC' });

export interface CompanyAiAllowance {
  /** AI calls a month; null = unlimited, 0 = none */
  allowance: number | null;
  /** PLAN: from the company's plan; CUSTOM: set by the super admin for this company */
  source: 'PLAN' | 'CUSTOM';
  planName: string | null;
}

@Injectable()
export class PlatformAiService {
  private readonly logger = new Logger(PlatformAiService.name);
  private readonly config = getConfig();
  private cached: { at: number; value: PlatformAiSettings } | null = null;
  /** Model that last worked with the platform key */
  private workingModel: string | null = null;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly entitlements?: EntitlementsService,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  get platformKeyConfigured(): boolean {
    return Boolean(this.config.AI_GEMINI_API_KEY?.trim());
  }

  get currentModel(): string {
    return this.workingModel ?? PLATFORM_GEMINI_MODELS[0]!;
  }

  async settings(): Promise<PlatformAiSettings> {
    if (this.cached && Date.now() - this.cached.at < CACHE_MS) return this.cached.value;
    const fallback: PlatformAiSettings = {
      enabled: true,
      dailyLimitPerCompany: this.config.AI_DAILY_CALLS_PER_COMPANY ?? 200,
      inputPricePerMillion: 0,
      outputPricePerMillion: 0,
    };
    let value = fallback;
    try {
      const row = await this.prisma.platformSetting.findUnique({ where: { key: SETTINGS_KEY } });
      const v = (row?.value ?? {}) as Partial<PlatformAiSettings>;
      const num = (x: unknown, d: number) => (x !== null && x !== undefined && Number.isFinite(Number(x)) ? Number(x) : d);
      value = {
        enabled: typeof v.enabled === 'boolean' ? v.enabled : fallback.enabled,
        dailyLimitPerCompany: num(v.dailyLimitPerCompany, fallback.dailyLimitPerCompany),
        inputPricePerMillion: num(v.inputPricePerMillion, 0),
        outputPricePerMillion: num(v.outputPricePerMillion, 0),
      };
    } catch {
      /* table missing on an old database: defaults */
    }
    this.cached = { at: Date.now(), value };
    return value;
  }

  async updateSettings(patch: Partial<PlatformAiSettings>): Promise<PlatformAiSettings> {
    const current = await this.settings();
    const price = (x: number | undefined, d: number) => (x === undefined ? d : Math.max(0, Math.min(1_000_000, Number(x) || 0)));
    const value: PlatformAiSettings = {
      enabled: patch.enabled ?? current.enabled,
      dailyLimitPerCompany: Math.max(0, Math.min(10_000, Math.floor(patch.dailyLimitPerCompany ?? current.dailyLimitPerCompany))),
      inputPricePerMillion: price(patch.inputPricePerMillion, current.inputPricePerMillion),
      outputPricePerMillion: price(patch.outputPricePerMillion, current.outputPricePerMillion),
    };
    await this.prisma.platformSetting.upsert({
      where: { key: SETTINGS_KEY },
      create: { key: SETTINGS_KEY, value: value as any },
      update: { value: value as any },
    });
    this.cached = { at: Date.now(), value };
    return value;
  }

  /** Whether AI can be used for this company (no usage counted, allowance not checked). */
  async availability(tenantId: string): Promise<{ available: boolean; reason: string | null; source: 'COMPANY' | 'PLATFORM' | null }> {
    const own = await this.ownKey(tenantId);
    if (own) return { available: true, reason: null, source: 'COMPANY' };
    if (!this.platformKeyConfigured) return { available: false, reason: 'AI is not set up by Kalpak yet', source: null };
    const s = await this.settings();
    if (!s.enabled) return { available: false, reason: 'AI is switched off by Kalpak', source: null };
    return { available: true, reason: null, source: 'PLATFORM' };
  }

  /** The company's AI calls a month: its custom allowance, else its plan's. */
  async allowanceFor(tenantId: string): Promise<CompanyAiAllowance> {
    const [policy, ent] = await Promise.all([
      this.prisma.tenantPolicy.findUnique({ where: { tenantId }, select: { aiMonthlyAllowance: true } }).catch(() => null),
      this.entitlements?.get(tenantId).catch(() => null) ?? Promise.resolve(null),
    ]);
    const planName = ent?.planName ?? null;
    if (policy?.aiMonthlyAllowance !== null && policy?.aiMonthlyAllowance !== undefined) {
      return { allowance: policy.aiMonthlyAllowance, source: 'CUSTOM', planName };
    }
    return { allowance: ent ? ent.limits.aiCallsMonthly : null, source: 'PLAN', planName };
  }

  /** AI calls (routing + chatbot) the company made this month. */
  async usedThisMonth(tenantId: string, now = new Date()): Promise<number> {
    try {
      const agg = await this.prisma.aiUsage.aggregate({
        where: { tenantId, day: { gte: usageMonthStart(now) } },
        _sum: { routingCalls: true, chatbotCalls: true },
      });
      return (agg._sum.routingCalls ?? 0) + (agg._sum.chatbotCalls ?? 0);
    } catch {
      return 0;
    }
  }

  /**
   * One AI call for a company. Throws AiUnavailableError (with a reason the company can read) when
   * AI is not available, the allowance or daily limit is used up, or the provider fails.
   */
  async complete(
    tenantId: string,
    purpose: AiPurpose,
    prompt: { system: string; user: string },
    opts: Omit<AiCallOptions, 'onUsage'> = {},
  ): Promise<string> {
    let tokens: AiTokenUsage | null = null;
    const callOpts: AiCallOptions = { ...opts, onUsage: (u) => (tokens = u) };

    const own = await this.ownKey(tenantId);
    if (own) {
      await this.count(tenantId, purpose);
      try {
        const text = await callLlm(own.provider, own.key, own.model, prompt, callOpts);
        await this.recordTokens(tenantId, tokens);
        return text;
      } catch (err) {
        await this.count(tenantId, 'FAILURE');
        throw new AiUnavailableError(this.friendly(err), true);
      }
    }

    const avail = await this.availability(tenantId);
    if (!avail.available) throw new AiUnavailableError(avail.reason ?? 'AI unavailable', false);

    const { allowance } = await this.allowanceFor(tenantId);
    if (allowance === 0) throw new AiUnavailableError('AI is not included in your plan', false);
    const usedBefore = allowance === null ? 0 : await this.usedThisMonth(tenantId);
    if (allowance !== null && usedBefore >= allowance) {
      await this.count(tenantId, 'LIMITED');
      throw new AiUnavailableError("this month's AI allowance is used up", false);
    }

    const { dailyLimitPerCompany } = await this.settings();
    const usedToday = await this.count(tenantId, purpose);
    if (usedToday > dailyLimitPerCompany) {
      await this.count(tenantId, 'LIMITED');
      throw new AiUnavailableError('daily AI limit reached', false);
    }
    if (allowance !== null) void this.alertIfCrossed(tenantId, usedBefore, usedBefore + 1, allowance);

    const key = this.config.AI_GEMINI_API_KEY.trim();
    const models = [this.currentModel, ...PLATFORM_GEMINI_MODELS.filter((m) => m !== this.currentModel)];
    let lastErr: unknown = null;
    for (const model of models) {
      try {
        const text = await callLlm('GEMINI', key, model, prompt, callOpts);
        this.workingModel = model;
        await this.recordTokens(tenantId, tokens);
        return text;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (!isModelGone(msg) && !isTimeout(msg)) break; // quota or bad key: another model will not help
        this.logger.warn(`Platform AI model ${model} unavailable, trying the next one: ${msg.slice(0, 120)}`);
      }
    }
    await this.count(tenantId, 'FAILURE');
    throw new AiUnavailableError(this.friendly(lastErr), true);
  }

  /** What a company admin sees: this month's AI use against the allowance. */
  async companyUsage(tenantId: string) {
    const now = new Date();
    const [avail, allowance, used, today, settings] = await Promise.all([
      this.availability(tenantId),
      this.allowanceFor(tenantId),
      this.usedThisMonth(tenantId, now),
      this.prisma.aiUsage
        .findUnique({ where: { tenantId_day: { tenantId, day: usageDay(now) } } })
        .catch(() => null),
      this.settings(),
    ]);
    const limit = allowance.allowance;
    let reason = avail.reason;
    if (!reason && avail.source === 'PLATFORM') {
      if (limit === 0) reason = 'AI is not included in your plan';
      else if (limit !== null && used >= limit) reason = "This month's AI allowance is used up";
    }
    return {
      available: avail.available && !reason,
      reason,
      ownKey: avail.source === 'COMPANY',
      planName: allowance.planName,
      allowance: limit,
      custom: allowance.source === 'CUSTOM',
      usedThisMonth: used,
      remaining: limit === null ? null : Math.max(0, limit - used),
      percent: limit ? Math.min(100, Math.round((used / limit) * 100)) : 0,
      resetsOn: usageMonthReset(now).toISOString().slice(0, 10),
      usedToday: (today?.routingCalls ?? 0) + (today?.chatbotCalls ?? 0),
      dailyLimit: settings.dailyLimitPerCompany,
    };
  }

  /** Super admin: give one company its own monthly allowance (null = back to its plan's). */
  async setCompanyAllowance(tenantId: string, allowance: number | null) {
    const value = allowance === null ? null : Math.max(0, Math.min(1_000_000, Math.floor(allowance)));
    await this.prisma.tenantPolicy.update({ where: { tenantId }, data: { aiMonthlyAllowance: value } });
  }

  /** Super admin view: this month per company, last 7 days, settings and estimated cost. */
  async usageReport() {
    const now = new Date();
    const today = usageDay(now);
    const monthStart = usageMonthStart(now);
    const weekAgo = new Date(today.getTime() - 6 * 86_400_000);
    const sums = { routingCalls: true, chatbotCalls: true, failures: true, limited: true, inputTokens: true, outputTokens: true } as const;
    const [month, todayRows, week, custom, settings] = await Promise.all([
      this.prisma.aiUsage.groupBy({ by: ['tenantId'], where: { day: { gte: monthStart } }, _sum: sums }),
      this.prisma.aiUsage.findMany({ where: { day: today }, select: { tenantId: true, routingCalls: true, chatbotCalls: true } }),
      this.prisma.aiUsage.groupBy({ by: ['day'], where: { day: { gte: weekAgo } }, _sum: sums, orderBy: { day: 'asc' } }),
      this.prisma.tenantPolicy.findMany({ where: { aiMonthlyAllowance: { not: null } }, select: { tenantId: true } }),
      this.settings(),
    ]);
    const cost = (input: number, output: number) =>
      Math.round(((input * settings.inputPricePerMillion + output * settings.outputPricePerMillion) / 1_000_000) * 100) / 100;

    const ids = [...new Set([...month.map((m) => m.tenantId), ...custom.map((c) => c.tenantId)])].slice(0, 500);
    const tenants = await this.prisma.tenant.findMany({ where: { id: { in: ids } }, select: { id: true, name: true } });
    const nameOf = new Map(tenants.map((t) => [t.id, t.name]));
    const todayOf = new Map(todayRows.map((r) => [r.tenantId, r.routingCalls + r.chatbotCalls]));
    const monthOf = new Map(month.map((m) => [m.tenantId, m._sum]));

    const companies = await Promise.all(
      ids.map(async (tenantId) => {
        const s = monthOf.get(tenantId);
        const a = await this.allowanceFor(tenantId);
        const calls = (s?.routingCalls ?? 0) + (s?.chatbotCalls ?? 0);
        const input = s?.inputTokens ?? 0;
        const output = s?.outputTokens ?? 0;
        return {
          tenantId,
          companyName: nameOf.get(tenantId) ?? '—',
          planName: a.planName,
          allowance: a.allowance,
          custom: a.source === 'CUSTOM',
          routingCalls: s?.routingCalls ?? 0,
          chatbotCalls: s?.chatbotCalls ?? 0,
          calls,
          today: todayOf.get(tenantId) ?? 0,
          failures: s?.failures ?? 0,
          limited: s?.limited ?? 0,
          inputTokens: input,
          outputTokens: output,
          cost: cost(input, output),
        };
      }),
    );
    companies.sort((a, b) => b.calls - a.calls);
    const total = companies.reduce(
      (t, c) => ({ calls: t.calls + c.calls, inputTokens: t.inputTokens + c.inputTokens, outputTokens: t.outputTokens + c.outputTokens, cost: t.cost + c.cost }),
      { calls: 0, inputTokens: 0, outputTokens: 0, cost: 0 },
    );
    total.cost = Math.round(total.cost * 100) / 100;

    return {
      configured: this.platformKeyConfigured,
      enabled: settings.enabled,
      dailyLimitPerCompany: settings.dailyLimitPerCompany,
      inputPricePerMillion: settings.inputPricePerMillion,
      outputPricePerMillion: settings.outputPricePerMillion,
      model: this.currentModel,
      month: monthKey(now),
      resetsOn: usageMonthReset(now).toISOString().slice(0, 10),
      total,
      companies,
      last7Days: week.map((w) => ({
        day: w.day.toISOString().slice(0, 10),
        calls: (w._sum.routingCalls ?? 0) + (w._sum.chatbotCalls ?? 0),
        failures: w._sum.failures ?? 0,
        limited: w._sum.limited ?? 0,
        cost: cost(w._sum.inputTokens ?? 0, w._sum.outputTokens ?? 0),
      })),
    };
  }

  /**
   * Tells the company admins (bell + email) when this call took the month's use past 80% or to
   * 100% of the allowance. The alert row makes each one go out once a month, even with many
   * API instances.
   */
  private async alertIfCrossed(tenantId: string, before: number, after: number, allowance: number) {
    for (const threshold of AI_ALERT_THRESHOLDS) {
      const mark = Math.ceil((allowance * threshold) / 100);
      if (!(before < mark && after >= mark)) continue;
      try {
        await this.prisma.aiUsageAlert.create({ data: { tenantId, month: monthKey(), threshold } });
      } catch {
        continue; // already sent this month
      }
      await this.notifyAdmins(tenantId, threshold, after, allowance).catch((err) =>
        this.logger.warn(`AI allowance alert failed for ${tenantId}: ${err}`),
      );
    }
  }

  private async notifyAdmins(tenantId: string, threshold: number, used: number, allowance: number) {
    const { NotificationsService } = await import('../../modules/notifications/notifications.service');
    const notifications = this.moduleRef?.get(NotificationsService, { strict: false });
    if (!notifications) return;
    const admins = await this.prisma.tenantMembership.findMany({
      where: { tenantId, role: { name: SystemRole.CLIENT_ADMIN } },
      select: { userId: true },
    });
    const title = threshold >= 100 ? "This month's AI allowance is used up" : `${threshold}% of this month's AI allowance used`;
    const message =
      threshold >= 100
        ? `Your company has used all ${fmt(allowance)} AI calls included this month. Until ${resetText()}, tickets are routed by your rules and the chatbot answers from your articles. Upgrade your plan under Subscription for more AI.`
        : `Your company has used ${fmt(used)} of ${fmt(allowance)} AI calls included this month. When they are used up, Kalpak carries on without AI until ${resetText()}.`;
    for (const admin of admins) {
      await notifications.createNotification({
        tenantId,
        userId: admin.userId,
        type: 'SYSTEM_ALERT' as any,
        title,
        message,
        link: '/dashboard/settings',
        metadata: { aiAllowance: allowance, aiUsed: used, threshold },
      });
      await notifications
        .emailStaff({ tenantId, userId: admin.userId, subject: title, message })
        .catch((err: unknown) => this.logger.warn(`AI allowance email failed for ${tenantId}: ${err}`));
    }
  }

  /** A key the company saved itself earlier (kept working, never shown). */
  private async ownKey(tenantId: string): Promise<{ provider: AiProvider; key: string; model: string | null } | null> {
    try {
      const s = await this.prisma.chatbotSettings.findUnique({
        where: { tenantId },
        select: { aiProvider: true, aiModel: true, aiApiKeyEnc: true },
      });
      if (!s?.aiApiKeyEnc) return null;
      const provider = (s.aiProvider in AI_PROVIDERS ? s.aiProvider : 'GEMINI') as AiProvider;
      return { provider, key: decryptSecret(s.aiApiKeyEnc, this.config.MFA_ENCRYPTION_KEY), model: s.aiModel };
    } catch {
      return null;
    }
  }

  /** Adds one to today's counter and returns today's AI calls (routing + chatbot) for the company. */
  private async count(tenantId: string, what: AiPurpose | 'FAILURE' | 'LIMITED'): Promise<number> {
    const field =
      what === 'ROUTING' ? 'routingCalls' : what === 'CHATBOT' ? 'chatbotCalls' : what === 'FAILURE' ? 'failures' : 'limited';
    try {
      const row = await this.prisma.aiUsage.upsert({
        where: { tenantId_day: { tenantId, day: usageDay() } },
        create: { tenantId, day: usageDay(), [field]: 1 },
        update: { [field]: { increment: 1 } },
      });
      return row.routingCalls + row.chatbotCalls;
    } catch (err) {
      this.logger.warn(`AI usage count failed for ${tenantId}: ${err}`);
      return 0;
    }
  }

  private async recordTokens(tenantId: string, tokens: AiTokenUsage | null) {
    if (!tokens || (!tokens.inputTokens && !tokens.outputTokens)) return;
    try {
      await this.prisma.aiUsage.upsert({
        where: { tenantId_day: { tenantId, day: usageDay() } },
        create: { tenantId, day: usageDay(), inputTokens: tokens.inputTokens, outputTokens: tokens.outputTokens },
        update: { inputTokens: { increment: tokens.inputTokens }, outputTokens: { increment: tokens.outputTokens } },
      });
    } catch (err) {
      this.logger.warn(`AI token count failed for ${tenantId}: ${err}`);
    }
  }

  private friendly(err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err);
    if (/timeout|aborted/i.test(msg)) return 'AI did not answer in time';
    if (isQuota(msg)) return 'AI is busy (free quota reached), try later';
    if (/api key|permission|unauthori[sz]ed|403|401/i.test(msg)) return 'AI key was refused';
    return `AI unavailable: ${msg.slice(0, 160)}`;
  }
}
