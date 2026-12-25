import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { activateDueSubscriptions } from '../billing/plan-schedule';
import { AI_CALLS_MONTHLY_DEFAULT, customPlanCodeFor, findPlan, isCustomPlanCode, planCodeOf, PlanInfo, PlanLimits, trialEndsAtOf, trialPlanFor } from '../billing/plan-catalog';
import { defaultFeatureFor, FEATURES, FEATURE_KEYS, FeatureKey, isFeatureKey, PLAN_NAMES, PlanCode, upgradeMessage } from './features';
import { applyLimitAdjustments, cleanAdjustment, isLimitKey, LimitAdjustment, LimitAdjustments, readLimitAdjustments } from './limit-adjustments';

export type PlanSource = 'SUBSCRIPTION' | 'GRACE' | 'TRIAL' | 'EXPIRED' | 'NONE';

/**
 * FULL: paid plan or free trial. GRACE: a paid plan ended less than GRACE_DAYS ago (everything
 * still works, renew now). BLOCKED: trial over or plan ended without payment: the company admin can
 * sign in, look at the data and pay; nothing else works until a plan is bought.
 */
export type AccessState = 'FULL' | 'GRACE' | 'BLOCKED';

/** Days a company keeps working after a paid plan ends, to renew. */
export const GRACE_DAYS = 3;

export type LimitKey = keyof PlanLimits;

const FEATURE_LABEL = (f: FeatureKey) => FEATURES[f].label;

const LIMIT_TEXT: Record<LimitKey, (n: number) => string> = {
  maxUsers: (n) => `Your plan allows ${n} staff member${n === 1 ? '' : 's'}.`,
  maxDepartments: (n) => `Your plan allows ${n} department${n === 1 ? '' : 's'}.`,
  maxTicketsMonthly: (n) => `Your plan allows ${n} new ticket${n === 1 ? '' : 's'} a month, and this month's are used up.`,
  aiCallsMonthly: (n) => `Your plan includes ${n} AI call${n === 1 ? '' : 's'} a month, and this month's are used up.`,
};

export interface Entitlements {
  /** Built-in plan the company's plan is filed under (feature defaults) */
  plan: PlanCode;
  /** The company's own plan code: a built-in plan or a custom plan */
  planCode: string;
  planName: string;
  /** Number limits of the plan; null = unlimited */
  limits: PlanLimits;
  /** End of the free trial (trial companies only) */
  trialEndsAt: string | null;
  /** Where the plan comes from: a paid subscription (or its grace days), a trial (everything on), or none / expired */
  source: PlanSource;
  access: AccessState;
  /** Last day of the grace period (GRACE only) */
  graceEndsAt: string | null;
  /** Why there is no free trial: USED_BEFORE = this business already had one */
  trialDenied: string | null;
  features: Record<FeatureKey, boolean>;
  /** Features a super admin switched on/off for this company only */
  overrides: Partial<Record<FeatureKey, boolean>>;
  /** Custom company: set up by Kalpak with its own features and limits, no plan bought */
  custom: boolean;
  /** The plan's own limits, before the super admin's per-company change */
  planLimits: PlanLimits;
  /** Super admin's per-company change to each limit (number added, or UNLIMITED) */
  limitAdjustments: LimitAdjustments;
}

const CACHE_MS = 60_000;

/**
 * What a company may use, from its plan. One place for every check, so the API, the timers and
 * the web app always agree.
 *
 * - Active, unexpired subscription → that plan's features (plan record in the database, falling
 *   back to built-in defaults for features the record does not mention).
 * - Trial company without a paid subscription, until the trial ends → every feature (so they can
 *   try everything), with the limits of the plan being tried.
 * - Paid plan ended less than GRACE_DAYS ago → that plan still works (GRACE).
 * - Trial over, plan ended longer ago, or never paid → BLOCKED (Starter features shown, but the
 *   tenant guard only lets the company admin read and pay).
 * - Super admin overrides per company win over all of the above.
 */
@Injectable()
export class EntitlementsService {
  private readonly cache = new Map<string, { at: number; value: Entitlements }>();

  constructor(private readonly prisma: PrismaService) {}

  async get(tenantId: string): Promise<Entitlements> {
    const hit = this.cache.get(tenantId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.value;

    const now = new Date();
    // A plan paid in advance starts once the previous one has ended.
    await activateDueSubscriptions(this.prisma, tenantId, now).catch(() => false);
    const [tenant, subscription, policy] = await Promise.all([
      this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { status: true, settings: true, createdAt: true } }),
      this.prisma.subscription.findFirst({
        where: { tenantId, status: 'ACTIVE' },
        orderBy: { createdAt: 'desc' },
        select: { plan: true, planCode: true, endsAt: true },
      }),
      this.prisma.tenantPolicy.findUnique({ where: { tenantId }, select: { featureOverrides: true, limitAdjustments: true } }),
    ]);

    let source: PlanSource = 'NONE';
    let allOn = false;
    let info: PlanInfo | null = null;
    let trialEndsAt: Date | null = null;
    let graceEndsAt: Date | null = null;
    if (subscription && subscription.endsAt > now) {
      info = await findPlan(this.prisma, planCodeOf(subscription));
      source = 'SUBSCRIPTION';
    } else if (subscription && now.getTime() < subscription.endsAt.getTime() + GRACE_DAYS * 86_400_000) {
      // A paid plan just ended: keep it working for a few days so the company can renew.
      info = await findPlan(this.prisma, planCodeOf(subscription));
      source = 'GRACE';
      graceEndsAt = new Date(subscription.endsAt.getTime() + GRACE_DAYS * 86_400_000);
    } else if (tenant?.status === 'TRIAL') {
      // Free trial: every feature, with the limits of the plan being tried, until the trial ends.
      trialEndsAt = await trialEndsAtOf(this.prisma, tenant);
      if (trialEndsAt > now) {
        const s = (tenant.settings ?? {}) as Record<string, unknown>;
        info = (await trialPlanFor(this.prisma, typeof s.selectedPlan === 'string' ? s.selectedPlan : null)).plan;
        source = 'TRIAL';
        allOn = true;
      } else {
        source = 'EXPIRED'; // the free trial is over
      }
    } else if (subscription) {
      source = 'EXPIRED';
    } else if (tenant?.status === 'EXPIRED' && (tenant.settings as Record<string, unknown> | null)?.trialEndsAt) {
      // Paused after the free trial: keep the trial end date for messages and reminders.
      trialEndsAt = await trialEndsAtOf(this.prisma, tenant);
      source = 'EXPIRED';
    }
    // No running plan (trial over, expired, never paid): blocked; Starter features for display.
    if (!info && source !== 'TRIAL') {
      // A paused custom company still shows its own setup (it stays blocked until Kalpak extends it)
      const pausedCustom = (tenant?.settings as Record<string, unknown> | null)?.accessType === 'CUSTOM';
      info = (pausedCustom ? await findPlan(this.prisma, customPlanCodeFor(tenantId)) : null) ?? (await findPlan(this.prisma, 'STARTER'));
    }
    const plan: PlanCode = info?.tier ?? (allOn ? 'ENTERPRISE' : 'STARTER');
    const planCode = info?.code ?? plan;
    const planLimits: PlanLimits = info?.limits ?? { maxUsers: null, maxDepartments: null, maxTicketsMonthly: null, aiCallsMonthly: AI_CALLS_MONTHLY_DEFAULT[plan] };
    // Super admin's extra (or fewer) for this company, on top of the plan's own limits
    const limitAdjustments = readLimitAdjustments(policy?.limitAdjustments);
    const limits = applyLimitAdjustments(planLimits, limitAdjustments);

    const recordFeatures = (allOn ? {} : (info?.features ?? {})) as Record<string, unknown>;

    const overrides: Partial<Record<FeatureKey, boolean>> = {};
    for (const [k, v] of Object.entries((policy?.featureOverrides ?? {}) as Record<string, unknown>)) {
      if (isFeatureKey(k) && typeof v === 'boolean') overrides[k] = v;
    }

    const features = {} as Record<FeatureKey, boolean>;
    for (const key of FEATURE_KEYS) {
      const fromRecord = recordFeatures[key];
      const base = allOn ? true : typeof fromRecord === 'boolean' ? fromRecord : defaultFeatureFor(plan, key);
      features[key] = overrides[key] ?? base;
    }

    const settings = (tenant?.settings ?? {}) as Record<string, unknown>;
    // Custom while its running setup is the private custom record (buying a plan ends it); paused ones keep the flag
    const custom = subscription ? isCustomPlanCode(planCodeOf(subscription)) : settings.accessType === 'CUSTOM';
    const value: Entitlements = {
      custom,
      access: source === 'SUBSCRIPTION' || source === 'TRIAL' ? 'FULL' : source === 'GRACE' ? 'GRACE' : 'BLOCKED',
      graceEndsAt: graceEndsAt ? graceEndsAt.toISOString() : null,
      trialDenied: typeof settings.trialDenied === 'string' ? settings.trialDenied : null,
      plan,
      planCode,
      planName: info?.name ?? PLAN_NAMES[plan] ?? plan,
      limits,
      planLimits,
      limitAdjustments,
      trialEndsAt: trialEndsAt ? trialEndsAt.toISOString() : null,
      source,
      features,
      overrides,
    };
    this.cache.set(tenantId, { at: Date.now(), value });
    if (this.cache.size > 2000) this.cache.delete(this.cache.keys().next().value!);
    return value;
  }

  async has(tenantId: string, feature: FeatureKey): Promise<boolean> {
    return (await this.get(tenantId)).features[feature];
  }

  /** Throws a clear "upgrade" error when the company's plan does not include the feature. */
  async require(tenantId: string, feature: FeatureKey): Promise<void> {
    const e = await this.get(tenantId);
    if (e.features[feature]) return;
    throw new ForbiddenException(
      e.custom ? `${FEATURE_LABEL(feature)} is not part of your company's setup. Contact Kalpak to add it.` : upgradeMessage(feature),
    );
  }

  /**
   * Throws a clear "upgrade" error when adding one more would go past the plan's limit.
   * `used` is how many the company has now (or this month, for tickets).
   */
  async requireWithinLimit(tenantId: string, key: LimitKey, used: number | (() => Promise<number>)): Promise<void> {
    const { limits, plan } = await this.get(tenantId);
    const max = limits[key];
    if (max === null) return;
    const count = typeof used === 'function' ? await used() : used;
    if (count >= max) {
      // Enterprise has no plan above it: larger teams are arranged with Kalpak directly
      const next = plan === 'ENTERPRISE' ? 'Contact Kalpak support to add more.' : 'Upgrade under Subscription to add more.';
      throw new ForbiddenException(`${LIMIT_TEXT[key](max)} ${next}`);
    }
  }

  /** Call after a plan or override change so it applies immediately. */
  invalidate(tenantId?: string) {
    if (tenantId) this.cache.delete(tenantId);
    else this.cache.clear();
  }

  /** Super admin: change one company's limits (number added to the plan's, UNLIMITED, or null = follow the plan). */
  async setLimitAdjustments(tenantId: string, changes: Record<string, unknown>) {
    const policy = await this.prisma.tenantPolicy.findUnique({ where: { tenantId }, select: { limitAdjustments: true } });
    if (!policy) throw new ForbiddenException('Company policy not found');
    const next: Record<string, LimitAdjustment> = { ...readLimitAdjustments(policy.limitAdjustments) };
    for (const [k, v] of Object.entries(changes)) {
      if (!isLimitKey(k)) continue;
      const a = v === null ? undefined : cleanAdjustment(v);
      if (a === undefined) delete next[k];
      else next[k] = a;
    }
    await this.prisma.tenantPolicy.update({ where: { tenantId }, data: { limitAdjustments: next } });
    this.invalidate(tenantId);
    return this.get(tenantId);
  }

  /** Super admin: switch features on/off for one company; null removes the override. */
  async setOverrides(tenantId: string, changes: Record<string, boolean | null>) {
    const policy = await this.prisma.tenantPolicy.findUnique({ where: { tenantId }, select: { featureOverrides: true } });
    if (!policy) throw new ForbiddenException('Company policy not found');
    const next = { ...((policy.featureOverrides ?? {}) as Record<string, boolean>) };
    for (const [k, v] of Object.entries(changes)) {
      if (!isFeatureKey(k)) continue;
      if (v === null) delete next[k];
      else next[k] = Boolean(v);
    }
    await this.prisma.tenantPolicy.update({ where: { tenantId }, data: { featureOverrides: next } });
    this.invalidate(tenantId);
    return this.get(tenantId);
  }
}
