import { ForbiddenException, Injectable } from '@nestjs/common';
import { PrismaService } from '../database/prisma.service';
import { activateDueSubscriptions } from '../billing/plan-schedule';
import { defaultFeatureFor, FEATURE_KEYS, FeatureKey, isFeatureKey, PLAN_NAMES, PlanCode, upgradeMessage } from './features';

export type PlanSource = 'SUBSCRIPTION' | 'TRIAL' | 'EXPIRED' | 'NONE';

export interface Entitlements {
  plan: PlanCode;
  planName: string;
  /** Where the plan comes from: a paid subscription, a trial (everything on), or none / expired (Starter) */
  source: PlanSource;
  features: Record<FeatureKey, boolean>;
  /** Features a super admin switched on/off for this company only */
  overrides: Partial<Record<FeatureKey, boolean>>;
}

const CACHE_MS = 60_000;

/**
 * What a company may use, from its plan. One place for every check, so the API, the timers and
 * the web app always agree.
 *
 * - Active, unexpired subscription → that plan's features (plan record in the database, falling
 *   back to built-in defaults for features the record does not mention).
 * - Trial company without a paid subscription → every feature (so they can try everything).
 * - Expired or no subscription on a non-trial company → Starter.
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
      this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { status: true } }),
      this.prisma.subscription.findFirst({
        where: { tenantId, status: 'ACTIVE' },
        orderBy: { createdAt: 'desc' },
        select: { plan: true, endsAt: true },
      }),
      this.prisma.tenantPolicy.findUnique({ where: { tenantId }, select: { featureOverrides: true } }),
    ]);

    let plan: PlanCode = 'STARTER';
    let source: PlanSource = 'NONE';
    let allOn = false;
    if (subscription && subscription.endsAt > now) {
      plan = subscription.plan as PlanCode;
      source = 'SUBSCRIPTION';
    } else if (tenant?.status === 'TRIAL') {
      plan = 'ENTERPRISE';
      source = 'TRIAL';
      allOn = true;
    } else if (subscription) {
      source = 'EXPIRED';
    }

    const planRecord = allOn
      ? null
      : await this.prisma.subscriptionPlan.findUnique({ where: { code: plan }, select: { features: true } }).catch(() => null);
    const recordFeatures = (planRecord?.features ?? {}) as Record<string, unknown>;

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

    const value: Entitlements = { plan, planName: PLAN_NAMES[plan] ?? plan, source, features, overrides };
    this.cache.set(tenantId, { at: Date.now(), value });
    if (this.cache.size > 2000) this.cache.delete(this.cache.keys().next().value!);
    return value;
  }

  async has(tenantId: string, feature: FeatureKey): Promise<boolean> {
    return (await this.get(tenantId)).features[feature];
  }

  /** Throws a clear "upgrade" error when the company's plan does not include the feature. */
  async require(tenantId: string, feature: FeatureKey): Promise<void> {
    if (!(await this.has(tenantId, feature))) throw new ForbiddenException(upgradeMessage(feature));
  }

  /** Call after a plan or override change so it applies immediately. */
  invalidate(tenantId?: string) {
    if (tenantId) this.cache.delete(tenantId);
    else this.cache.clear();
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
