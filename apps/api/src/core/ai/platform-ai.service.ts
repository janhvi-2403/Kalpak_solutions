/**
 * Kalpak provides the AI: one platform key (AI_GEMINI_API_KEY, set by the platform owner in
 * Render) serves every company, so companies never deal with keys or models. Kalpak picks the
 * model and moves to the next one if Google retires it.
 *
 * The shared free quota is protected by a daily limit per company; when it is reached (or Google's
 * quota is), callers carry on without AI. A company that saved its own key earlier keeps using it.
 */
import { Injectable, Logger } from '@nestjs/common';
import { getConfig } from '@kalpak/config';
import { decryptSecret } from '@kalpak/auth';
import { PrismaService } from '../database/prisma.service';
import { AI_PROVIDERS, AiProvider, callLlm } from '../../modules/chatbot/ai-answer';

export type AiPurpose = 'ROUTING' | 'CHATBOT';

/** Tried in order; a model Google has retired is skipped automatically. */
export const PLATFORM_GEMINI_MODELS = ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-2.0-flash'];

export interface PlatformAiSettings {
  enabled: boolean;
  dailyLimitPerCompany: number;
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

const SETTINGS_KEY = 'ai';
const CACHE_MS = 60_000;
const isModelGone = (msg: string) => /not found|is not supported|no longer available|deprecated|404/i.test(msg);
const isQuota = (msg: string) => /quota|rate limit|resource.?exhausted|429|too many requests/i.test(msg);

/** Today's date (India) as a DATE column value. */
export function usageDay(now = new Date()): Date {
  const ist = new Date(now.getTime() + 5.5 * 3_600_000);
  return new Date(Date.UTC(ist.getUTCFullYear(), ist.getUTCMonth(), ist.getUTCDate()));
}

@Injectable()
export class PlatformAiService {
  private readonly logger = new Logger(PlatformAiService.name);
  private readonly config = getConfig();
  private cached: { at: number; value: PlatformAiSettings } | null = null;
  /** Model that last worked with the platform key */
  private workingModel: string | null = null;

  constructor(private readonly prisma: PrismaService) {}

  get platformKeyConfigured(): boolean {
    return Boolean(this.config.AI_GEMINI_API_KEY?.trim());
  }

  get currentModel(): string {
    return this.workingModel ?? PLATFORM_GEMINI_MODELS[0]!;
  }

  async settings(): Promise<PlatformAiSettings> {
    if (this.cached && Date.now() - this.cached.at < CACHE_MS) return this.cached.value;
    const fallback: PlatformAiSettings = { enabled: true, dailyLimitPerCompany: this.config.AI_DAILY_CALLS_PER_COMPANY ?? 200 };
    let value = fallback;
    try {
      const row = await this.prisma.platformSetting.findUnique({ where: { key: SETTINGS_KEY } });
      const v = (row?.value ?? {}) as Partial<PlatformAiSettings>;
      value = {
        enabled: typeof v.enabled === 'boolean' ? v.enabled : fallback.enabled,
        dailyLimitPerCompany: Number.isFinite(Number(v.dailyLimitPerCompany)) ? Number(v.dailyLimitPerCompany) : fallback.dailyLimitPerCompany,
      };
    } catch {
      /* table missing on an old database: defaults */
    }
    this.cached = { at: Date.now(), value };
    return value;
  }

  async updateSettings(patch: Partial<PlatformAiSettings>): Promise<PlatformAiSettings> {
    const current = await this.settings();
    const value: PlatformAiSettings = {
      enabled: patch.enabled ?? current.enabled,
      dailyLimitPerCompany: Math.max(0, Math.min(10_000, Math.floor(patch.dailyLimitPerCompany ?? current.dailyLimitPerCompany))),
    };
    await this.prisma.platformSetting.upsert({
      where: { key: SETTINGS_KEY },
      create: { key: SETTINGS_KEY, value: value as any },
      update: { value: value as any },
    });
    this.cached = { at: Date.now(), value };
    return value;
  }

  /** Whether AI can be used for this company (no usage counted). */
  async availability(tenantId: string): Promise<{ available: boolean; reason: string | null; source: 'COMPANY' | 'PLATFORM' | null }> {
    const own = await this.ownKey(tenantId);
    if (own) return { available: true, reason: null, source: 'COMPANY' };
    if (!this.platformKeyConfigured) return { available: false, reason: 'AI is not set up by Kalpak yet', source: null };
    const s = await this.settings();
    if (!s.enabled) return { available: false, reason: 'AI is switched off by Kalpak', source: null };
    return { available: true, reason: null, source: 'PLATFORM' };
  }

  /**
   * One AI call for a company. Throws AiUnavailableError (with a reason the company can read) when
   * AI is not available, the daily limit is reached, or the provider fails.
   */
  async complete(
    tenantId: string,
    purpose: AiPurpose,
    prompt: { system: string; user: string },
    opts: { maxTokens?: number; timeoutMs?: number; json?: boolean } = {},
  ): Promise<string> {
    const own = await this.ownKey(tenantId);
    if (own) {
      await this.count(tenantId, purpose);
      try {
        return await callLlm(own.provider, own.key, own.model, prompt, opts);
      } catch (err) {
        await this.count(tenantId, 'FAILURE');
        throw new AiUnavailableError(this.friendly(err), true);
      }
    }

    const avail = await this.availability(tenantId);
    if (!avail.available) throw new AiUnavailableError(avail.reason ?? 'AI unavailable', false);
    const { dailyLimitPerCompany } = await this.settings();
    const used = await this.count(tenantId, purpose);
    if (used > dailyLimitPerCompany) {
      await this.count(tenantId, 'LIMITED');
      throw new AiUnavailableError('daily AI limit reached', false);
    }

    const key = this.config.AI_GEMINI_API_KEY.trim();
    const models = [this.currentModel, ...PLATFORM_GEMINI_MODELS.filter((m) => m !== this.currentModel)];
    let lastErr: unknown = null;
    for (const model of models) {
      try {
        const text = await callLlm('GEMINI', key, model, prompt, opts);
        this.workingModel = model;
        return text;
      } catch (err) {
        lastErr = err;
        const msg = err instanceof Error ? err.message : String(err);
        if (!isModelGone(msg)) break; // quota, timeout, bad key: another model will not help
        this.logger.warn(`Platform AI model ${model} unavailable, trying the next one: ${msg.slice(0, 120)}`);
      }
    }
    await this.count(tenantId, 'FAILURE');
    throw new AiUnavailableError(this.friendly(lastErr), true);
  }

  /** Super admin view: today's usage per company and the last 7 days. */
  async usageReport() {
    const today = usageDay();
    const weekAgo = new Date(today.getTime() - 6 * 86_400_000);
    const [rows, week, settings] = await Promise.all([
      this.prisma.aiUsage.findMany({
        where: { day: today },
        orderBy: { updatedAt: 'desc' },
        take: 500,
        include: { tenant: { select: { name: true } } },
      }),
      this.prisma.aiUsage.groupBy({
        by: ['day'],
        where: { day: { gte: weekAgo } },
        _sum: { routingCalls: true, chatbotCalls: true, failures: true, limited: true },
        orderBy: { day: 'asc' },
      }),
      this.settings(),
    ]);
    return {
      configured: this.platformKeyConfigured,
      enabled: settings.enabled,
      dailyLimitPerCompany: settings.dailyLimitPerCompany,
      model: this.currentModel,
      today: rows
        .map((r) => ({
          tenantId: r.tenantId,
          companyName: r.tenant?.name ?? '—',
          routingCalls: r.routingCalls,
          chatbotCalls: r.chatbotCalls,
          failures: r.failures,
          limited: r.limited,
        }))
        .sort((a, b) => b.routingCalls + b.chatbotCalls - (a.routingCalls + a.chatbotCalls)),
      last7Days: week.map((w) => ({
        day: w.day.toISOString().slice(0, 10),
        calls: (w._sum.routingCalls ?? 0) + (w._sum.chatbotCalls ?? 0),
        failures: w._sum.failures ?? 0,
        limited: w._sum.limited ?? 0,
      })),
    };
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

  private friendly(err: unknown): string {
    const msg = err instanceof Error ? err.message : String(err);
    if (/timeout|aborted/i.test(msg)) return 'AI did not answer in time';
    if (isQuota(msg)) return 'AI is busy (free quota reached), try later';
    if (/api key|permission|unauthori[sz]ed|403|401/i.test(msg)) return 'AI key was refused';
    return `AI unavailable: ${msg.slice(0, 160)}`;
  }
}
