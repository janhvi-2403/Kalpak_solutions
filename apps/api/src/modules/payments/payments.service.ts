import {
  Injectable,
  Optional,
  BadRequestException,
  ForbiddenException,
  NotFoundException,
  BadGatewayException,
} from '@nestjs/common';
import crypto from 'crypto';
import Razorpay from 'razorpay';
import { PrismaService } from '../../core/database/prisma.service';
import { EntitlementsService } from '../../core/entitlements/entitlements.service';
import { activateDueSubscriptions } from '../../core/billing/plan-schedule';
import { comparePlans, findPlan, planCodeOf, PlanInfo, planLabel, userQuotaOf } from '../../core/billing/plan-catalog';
import { effectiveUserQuota } from '../../core/entitlements/limit-adjustments';
import { getConfig } from '@kalpak/config';
import { logger } from '@kalpak/logger';
import { CreatePaymentOrderDto } from './dto/create-order.dto';
import { VerifyPaymentDto } from './dto/verify-payment.dto';
import { PlanPricing, PlanTier } from '@kalpak/types';

// Official Plan Pricing Structure (Server-side ground truth in INR)
export const PLAN_PRICING: Record<'STARTER' | 'PROFESSIONAL' | 'ENTERPRISE', PlanPricing> = {
  STARTER: {
    plan: 'STARTER',
    monthlyPrice: 2999, // ₹2,999 / month
    annualMonthlyPrice: 2399, // ₹2,399 / month (Save 20%)
    annualTotalPrice: 28788, // ₹28,788 / year
    discountPercent: 20,
    maxTechnicians: 5,
    features: [
      'Ticket & Service Call Management',
      'Customer & Employee Profiles',
      'Centralized Status & SLA Tracking',
      '2FA Security & Audit Logs',
      'Up to 5 Technicians / Staff',
      'Unlimited Service Tickets',
    ],
  },
  PROFESSIONAL: {
    plan: 'PROFESSIONAL',
    monthlyPrice: 6999,
    annualMonthlyPrice: 5599,
    annualTotalPrice: 67188,
    discountPercent: 20,
    maxTechnicians: 25,
    features: [
      'Everything in Starter',
      'Automatic Skill & Dept Ticket Routing',
      'Workload Balancing & Aging Alerts',
      'Up to 25 Technicians',
    ],
  },
  ENTERPRISE: {
    plan: 'ENTERPRISE',
    monthlyPrice: 14999,
    annualMonthlyPrice: 11999,
    annualTotalPrice: 143988,
    discountPercent: 20,
    maxTechnicians: 9999,
    features: [
      'Everything in Professional',
      'Multi-Location / Multi-Org Management',
      'Custom ERP & API Integrations',
      'Dedicated Account Manager',
    ],
  },
};

const GST_RATE = 0.18; // 18% GST

@Injectable()
export class PaymentsService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly entitlements?: EntitlementsService,
  ) {}

  private getRazorpayConfig() {
    const config = getConfig();
    const keyId = (config.RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY_ID || '').trim();
    const keySecret = (config.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_KEY_SECRET || '').trim();
    const webhookSecret = (config.RAZORPAY_WEBHOOK_SECRET || process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();

    const isConfigured = Boolean(
      keyId.length > 0 &&
      keySecret.length > 0 &&
      !keyId.includes('mock') &&
      !keySecret.includes('mock')
    );

    return { keyId, keySecret, webhookSecret, isConfigured };
  }

  /** A plan that can be bought now: the super admin's record (built-in or custom), or the built-in prices. */
  private async planFor(plan: string): Promise<PlanInfo> {
    const code = String(plan ?? '').trim().toUpperCase();
    const info = code ? await findPlan(this.prisma, code, { activeOnly: true }) : null;
    if (!info) throw new BadRequestException(`The plan '${plan}' is not available.`);
    if (info.monthlyPrice <= 0 || info.annualTotalPrice <= 0) {
      throw new BadRequestException(`The plan '${info.name}' has no price yet. Contact support.`);
    }
    return info;
  }

  /** Name of the plan on a subscription or payment (custom plans keep their own name). */
  private async nameOf(row: { plan?: string | null; planCode?: string | null }) {
    const code = planCodeOf(row);
    return (await findPlan(this.prisma, code))?.name ?? planLabel(code);
  }

  /**
   * What a plan change costs and when it starts. The same numbers are shown to the company
   * before paying and charged by createOrder.
   *
   * - No paid plan running → NEW, starts now.
   * - Higher plan → UPGRADE, starts now; the unused part of the current plan is credited.
   * - Same plan (monthly or yearly) → RENEWAL, starts when the current plan ends.
   * - Lower plan → DOWNGRADE, starts when the current plan ends; employees must fit the new limit.
   */
  async quote(tenantId: string, plan: string, billingCycle: 'MONTHLY' | 'ANNUAL', now = new Date()) {
    const code = String(plan).toUpperCase();
    const cycle = billingCycle === 'MONTHLY' ? 'MONTHLY' : 'ANNUAL';
    const target = await this.planFor(code);
    await activateDueSubscriptions(this.prisma, tenantId, now).catch(() => false);

    const [current, scheduled, employees] = await Promise.all([
      this.prisma.subscription.findFirst({
        where: { tenantId, status: 'ACTIVE', endsAt: { gt: now } },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.subscription.findFirst({ where: { tenantId, status: 'SCHEDULED' as any }, orderBy: { startsAt: 'asc' } }),
      this.prisma.tenantMembership.count({ where: { tenantId, user: { isActive: true } } }),
    ]);

    const price = cycle === 'ANNUAL' ? target.annualTotalPrice : target.monthlyPrice;
    const months = cycle === 'ANNUAL' ? 12 : 1;
    let type: 'NEW' | 'UPGRADE' | 'RENEWAL' | 'DOWNGRADE' = 'NEW';
    const currentCode = current ? planCodeOf(current) : null;
    const currentInfo = currentCode ? await findPlan(this.prisma, currentCode) : null;
    if (current) {
      const diff = currentInfo ? comparePlans(target, currentInfo) : currentCode === target.code ? 0 : 1;
      type = diff > 0 ? 'UPGRADE' : diff === 0 ? 'RENEWAL' : 'DOWNGRADE';
    }

    let credit = 0;
    let startsAt = now;
    let blockedReason: string | null = null;

    if (type === 'UPGRADE' && current) {
      const total = current.endsAt.getTime() - current.startsAt.getTime();
      const left = current.endsAt.getTime() - now.getTime();
      const paidBase = Math.max(0, Number(current.amount) - Number(current.taxAmount ?? 0));
      credit = total > 0 ? Math.max(0, Math.floor((paidBase * Math.min(left, total)) / total)) : 0;
      if (credit >= price) {
        blockedReason = `The unused part of your current plan (₹${credit.toLocaleString('en-IN')}) is more than this price. Choose yearly billing for this upgrade.`;
      }
    } else if (current && (type === 'RENEWAL' || type === 'DOWNGRADE')) {
      startsAt = current.endsAt;
      if (scheduled) {
        blockedReason = `${await this.nameOf(scheduled)} (${scheduled.billingCycle === 'ANNUAL' ? 'yearly' : 'monthly'}) is already paid and starts on ${scheduled.startsAt.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' })}. You can change again after it starts.`;
      }
    }

    const limit = userQuotaOf(target);
    if (!blockedReason && limit < 9999 && employees > limit) {
      blockedReason = `${target.name} allows ${limit} employees and you have ${employees}. Deactivate ${employees - limit} employee${employees - limit === 1 ? '' : 's'} first.`;
    }

    const endsAt = new Date(startsAt);
    endsAt.setMonth(endsAt.getMonth() + months);
    const payableBase = Math.max(0, price - credit);
    const gstAmount = Math.round(payableBase * GST_RATE);

    return {
      plan: target.code,
      planName: target.name,
      billingCycle: cycle,
      type,
      currentPlan: currentCode,
      price,
      credit,
      baseAmount: payableBase,
      gstAmount,
      totalAmount: payableBase + gstAmount,
      startsNow: startsAt.getTime() === now.getTime(),
      startsAt: startsAt.toISOString(),
      endsAt: endsAt.toISOString(),
      employees,
      employeeLimit: limit >= 9999 ? null : limit,
      blockedReason,
    };
  }

  /**
   * After a confirmed payment: switch the plan on now (new / upgrade) or schedule it to start
   * when the current plan ends (renewal / other plan). Used by verify and by the webhook.
   */
  private async applyPaidOrder(tx: any, transaction: any, paymentId: string | null, actorId: string | null, now: Date) {
    const months = transaction.billingCycle === 'ANNUAL' ? 12 : 1;
    const current = await tx.subscription.findFirst({
      where: { tenantId: transaction.tenantId, status: 'ACTIVE', endsAt: { gt: now } },
      orderBy: { createdAt: 'desc' },
    });
    const boughtCode = planCodeOf(transaction);
    const bought = await findPlan(tx, boughtCode);
    const currentInfo = current ? await findPlan(tx, planCodeOf(current)) : null;
    const startsNow =
      !current || (bought && currentInfo ? comparePlans(bought, currentInfo) > 0 : boughtCode !== planCodeOf(current));
    const startsAt = startsNow ? now : new Date(current.endsAt);
    const endsAt = new Date(startsAt);
    endsAt.setMonth(endsAt.getMonth() + months);
    const kind = !current ? 'NEW' : startsNow ? 'UPGRADE' : boughtCode === planCodeOf(current) ? 'RENEWAL' : 'DOWNGRADE';

    if (startsNow) {
      await tx.subscription.updateMany({
        where: { tenantId: transaction.tenantId, status: 'ACTIVE', NOT: { gatewayOrderId: transaction.orderId } },
        data: { status: 'EXPIRED' },
      });
      // A plan already paid for later now starts after the new period instead.
      const later = await tx.subscription.findFirst({ where: { tenantId: transaction.tenantId, status: 'SCHEDULED' } });
      if (later) {
        const laterEnd = new Date(endsAt);
        laterEnd.setMonth(laterEnd.getMonth() + (later.billingCycle === 'ANNUAL' ? 12 : 1));
        await tx.subscription.update({ where: { id: later.id }, data: { startsAt: endsAt, endsAt: laterEnd } });
      }
    }

    const data = {
      status: startsNow ? 'ACTIVE' : 'SCHEDULED',
      startsAt,
      endsAt,
      gatewayPaymentId: paymentId,
    };
    const existing = await tx.subscription.findFirst({
      where: { tenantId: transaction.tenantId, gatewayOrderId: transaction.orderId },
      orderBy: { createdAt: 'desc' },
    });
    const meta = { paidAt: now.toISOString(), paidByUserId: actorId, type: kind };
    const sub = existing
      ? await tx.subscription.update({
          where: { id: existing.id },
          data: { ...data, metadata: { ...((existing.metadata as any) || {}), ...meta } },
        })
      : await tx.subscription.create({
          data: {
            ...data,
            tenantId: transaction.tenantId,
            plan: transaction.plan,
            planCode: boughtCode,
            billingCycle: transaction.billingCycle,
            amount: transaction.amount,
            taxAmount: Math.round((Number(transaction.amount) * 0.18) / 1.18),
            currency: 'INR',
            gatewayOrderId: transaction.orderId,
            metadata: meta,
          },
        });

    // Paying brings a trial or paused (EXPIRED) company back; a company the super admin suspended
    // or deactivated stays that way until the super admin reactivates it.
    await tx.tenant.updateMany({
      where: { id: transaction.tenantId, status: { in: ['TRIAL', 'EXPIRED', 'ACTIVE'] as any } },
      data: { status: 'ACTIVE' },
    });
    if (startsNow) {
      const limit = userQuotaOf(bought);
      await tx.tenantPolicy.upsert({
        where: { tenantId: transaction.tenantId },
        create: { tenantId: transaction.tenantId, subscriptionStartsAt: startsAt, subscriptionEndsAt: endsAt, maxUsersQuota: limit },
        update: { subscriptionStartsAt: startsAt, subscriptionEndsAt: endsAt, maxUsersQuota: limit },
      });
    }
    return { sub, startsNow, startsAt, endsAt, kind };
  }


  /**
   * 1. Validate security, calculate price + GST, create REAL Razorpay Order & Pending Subscription
   */
  async createOrder(
    userId: string,
    tenantId: string,
    dto: CreatePaymentOrderDto,
    userIp?: string
  ) {
    if (!dto.agreedToTerms) {
      throw new BadRequestException('You must agree to the Terms of Service to proceed.');
    }

    // A. Verify Tenant Exists and User has Admin Role in that Tenant
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      include: {
        policy: true,
        memberships: {
          where: { userId },
          include: { role: true },
        },
      },
    });

    if (!tenant) {
      throw new NotFoundException('Tenant organization not found.');
    }

    const membership = tenant.memberships[0];
    if (!membership) {
      throw new ForbiddenException('User is not a member of this tenant.');
    }

    const roleName = membership.role?.name?.toUpperCase() || '';
    const isAdmin = roleName.includes('ADMIN') || roleName.includes('OWNER') || roleName.includes('CLIENT_ADMIN');
    if (!isAdmin) {
      throw new ForbiddenException('Only a Client Administrator or Owner can manage subscriptions.');
    }

    // B. Server-side price (same calculation the company saw before paying)
    const quote = await this.quote(tenantId, dto.plan, dto.billingCycle);
    if (quote.blockedReason) throw new BadRequestException(quote.blockedReason);
    const baseAmount = quote.baseAmount;
    const gstAmount = quote.gstAmount;
    const totalAmount = quote.totalAmount; // in INR
    const totalAmountInPaise = totalAmount * 100; // Razorpay requires paise

    // C. Fetch user details for Razorpay prefill
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    // D. Call REAL Razorpay API to create order
    const { keyId, keySecret, isConfigured } = this.getRazorpayConfig();
    if (!isConfigured) {
      throw new BadGatewayException(
        'Razorpay payment gateway credentials (RAZORPAY_KEY_ID, RAZORPAY_KEY_SECRET) are not configured on the server. Please set valid Razorpay API keys in environment variables.'
      );
    }

    const receipt = `rcpt_${tenant.slug.slice(0, 8)}_${Date.now().toString().slice(-8)}`;

    let orderId: string;
    try {
      const razorpay = new Razorpay({
        key_id: keyId,
        key_secret: keySecret,
      });

      const razorpayOrder = await razorpay.orders.create({
        amount: totalAmountInPaise,
        currency: 'INR',
        receipt,
        notes: {
          tenantId,
          tenantSlug: tenant.slug,
          userId,
          plan: dto.plan,
          billingCycle: dto.billingCycle,
          gstin: dto.gstin || '',
        },
      });

      if (!razorpayOrder || !razorpayOrder.id) {
        throw new Error('Razorpay Orders API did not return an order ID');
      }

      orderId = razorpayOrder.id;
    } catch (err: any) {
      const errMsg = err?.error?.description || err?.message || 'Failed to create Razorpay order';
      logger.error({ err, tenantId, plan: dto.plan }, 'Razorpay Orders API error');
      throw new BadGatewayException(`Razorpay Order creation failed: ${errMsg}`);
    }

    // E. Initial Subscription status = PENDING_PAYMENT (Starter has no trial)
    const now = new Date();
    const durationMonths = dto.billingCycle === 'ANNUAL' ? 12 : 1;
    const endsAt = new Date(now);
    endsAt.setMonth(endsAt.getMonth() + durationMonths);

    // The plan column holds the built-in plan; a custom plan keeps its own code in planCode.
    const boughtPlan = await this.planFor(quote.plan);
    const planTierEnum: PlanTier = boughtPlan.tier as PlanTier;

    await this.prisma.$transaction(async (tx) => {
      // Create or update subscription record as PENDING_PAYMENT
      await tx.subscription.create({
        data: {
          tenantId,
          plan: planTierEnum,
          planCode: boughtPlan.code,
          billingCycle: dto.billingCycle,
          status: 'PENDING_PAYMENT',
          amount: totalAmount,
          taxAmount: gstAmount,
          currency: 'INR',
          startsAt: now,
          endsAt,
          gatewayOrderId: orderId,
          metadata: {
            actualPlanCode: boughtPlan.code,
            initiatedByUserId: userId,
            receipt,
            baseAmount,
            gstAmount,
            gstin: dto.gstin || null,
            change: { type: quote.type, credit: quote.credit, price: quote.price },
          },
        },
      });

      // Record pending PaymentTransaction
      await tx.paymentTransaction.create({
        data: {
          tenantId,
          userId,
          orderId,
          amount: totalAmount,
          currency: 'INR',
          status: 'CREATED',
          plan: planTierEnum,
          planCode: boughtPlan.code,
          billingCycle: dto.billingCycle,
          rawGatewayResponse: {
            actualPlanCode: boughtPlan.code,
            receipt,
            baseAmount,
            gstAmount,
            gstin: dto.gstin || null,
            change: { type: quote.type, credit: quote.credit, price: quote.price },
            billingAddress: dto.billingAddress ? { ...dto.billingAddress } : null,
            ip: userIp || null,
          } as any,
        },
      });
    });

    logger.info(
      { tenantId, plan: dto.plan, billingCycle: dto.billingCycle, orderId, totalAmount },
      'Razorpay order and pending subscription created successfully'
    );

    return {
      orderId,
      amount: totalAmountInPaise,
      amountInRupees: totalAmount,
      baseAmount,
      gstAmount,
      currency: 'INR',
      keyId,
      plan: quote.plan,
      billingCycle: dto.billingCycle,
      change: quote,
      companyName: tenant.name,
      customerEmail: user?.email || '',
      customerPhone: user?.phoneNumber || tenant.policy?.notificationChannels || '',
    };
  }

  /**
   * 2. Verify Razorpay cryptographic HMAC SHA-256 signature and activate subscription
   */
  async verifyPayment(
    userId: string,
    tenantId: string,
    dto: VerifyPaymentDto
  ) {
    const { keySecret, isConfigured } = this.getRazorpayConfig();
    if (!isConfigured) {
      throw new BadGatewayException(
        'Razorpay payment gateway credentials (RAZORPAY_KEY_SECRET) are not configured on the server.'
      );
    }

    if (!dto.razorpay_order_id || !dto.razorpay_payment_id || !dto.razorpay_signature) {
      throw new BadRequestException('Missing required Razorpay payment verification parameters.');
    }

    // A. Find existing transaction
    const transaction = await this.prisma.paymentTransaction.findUnique({
      where: { orderId: dto.razorpay_order_id },
    });

    if (!transaction || transaction.tenantId !== tenantId) {
      throw new NotFoundException('Transaction record matching this order was not found for your organization.');
    }

    // B. Check for duplicate processing / Idempotency
    if (transaction.status === 'CAPTURED') {
      if (transaction.paymentId === dto.razorpay_payment_id) {
        const activeSub = await this.prisma.subscription.findFirst({
          where: { tenantId, gatewayOrderId: dto.razorpay_order_id, status: 'ACTIVE' },
        });
        return {
          success: true,
          message: 'Payment has already been verified and processed.',
          subscriptionId: activeSub?.id || transaction.id,
          plan: planCodeOf(transaction),
          billingCycle: transaction.billingCycle,
          status: 'ACTIVE' as const,
          startsAt: activeSub?.startsAt.toISOString() || transaction.createdAt.toISOString(),
          endsAt: activeSub?.endsAt.toISOString() || new Date(Date.now() + 30 * 86400000).toISOString(),
          redirectUrl: '/dashboard',
        };
      }
      throw new BadRequestException('This order has already been captured with a different payment ID.');
    }

    // C. Verify cryptographic HMAC SHA-256 Signature (REAL Razorpay verification)
    const expectedSignature = crypto
      .createHmac('sha256', keySecret)
      .update(`${dto.razorpay_order_id}|${dto.razorpay_payment_id}`)
      .digest('hex');

    const signatureBuffer = Buffer.from(dto.razorpay_signature, 'utf8');
    const expectedBuffer = Buffer.from(expectedSignature, 'utf8');

    const isValidSignature =
      signatureBuffer.length === expectedBuffer.length &&
      crypto.timingSafeEqual(signatureBuffer, expectedBuffer);

    if (!isValidSignature) {
      // Log payment failure in database
      await this.prisma.paymentTransaction.update({
        where: { id: transaction.id },
        data: {
          status: 'FAILED',
          errorMessage: 'Cryptographic HMAC signature verification failed',
        },
      });

      throw new BadRequestException('Payment verification failed: Invalid transaction signature.');
    }

    // D. Switch the plan on (or schedule it) atomically
    const now = new Date();
    const result = await this.prisma.$transaction(async (tx) => {
      await tx.paymentTransaction.update({
        where: { id: transaction.id },
        data: {
          status: 'CAPTURED',
          paymentId: dto.razorpay_payment_id,
          signature: dto.razorpay_signature,
        },
      });
      const applied = await this.applyPaidOrder(tx, transaction, dto.razorpay_payment_id, userId, now);
      await tx.auditEvent.create({
        data: {
          tenantId,
          actorId: userId,
          eventType: 'SUBSCRIPTION_PURCHASED',
          resourceType: 'Subscription',
          resourceId: applied.sub.id,
          action: 'PURCHASE',
          metadata: {
            plan: planCodeOf(transaction),
            billingCycle: transaction.billingCycle,
            change: applied.kind,
            startsAt: applied.startsAt.toISOString(),
            amount: (transaction.amount ?? 0).toString(),
            orderId: dto.razorpay_order_id,
            paymentId: dto.razorpay_payment_id,
          },
        },
      });
      return applied;
    });

    logger.info(
      { tenantId, subscriptionId: result.sub.id, plan: planCodeOf(transaction), change: result.kind, startsAt: result.startsAt },
      'Subscription payment applied'
    );
    // New plan features apply immediately (not after the cache expires).
    this.entitlements?.invalidate(tenantId);

    const name = await this.nameOf(transaction);
    const fmt = (d: Date) => d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
    return {
      success: true,
      message: result.startsNow
        ? `Payment verified. ${name} plan is now active.`
        : `Payment verified. ${name} plan starts on ${fmt(result.startsAt)}, when your current plan ends.`,
      subscriptionId: result.sub.id,
      plan: planCodeOf(transaction),
      billingCycle: transaction.billingCycle,
      status: result.sub.status,
      scheduled: !result.startsNow,
      startsAt: result.startsAt.toISOString(),
      endsAt: result.endsAt.toISOString(),
      redirectUrl: '/dashboard',
    };
  }

  /**
   * 2b. Explicitly record payment cancellation or client-side failure
   */
  async recordPaymentFailure(
    tenantId: string,
    dto: { orderId: string; reason?: string }
  ) {
    const transaction = await this.prisma.paymentTransaction.findUnique({
      where: { orderId: dto.orderId },
    });

    if (!transaction || transaction.tenantId !== tenantId) {
      throw new NotFoundException('Transaction record not found.');
    }

    if (transaction.status === 'CAPTURED') {
      return transaction;
    }

    return this.prisma.paymentTransaction.update({
      where: { id: transaction.id },
      data: {
        status: 'FAILED',
        errorMessage: dto.reason || 'Payment was declined or cancelled by the user.',
      },
    });
  }

  /**
   * 3. Webhook listener for background payment reconciliation with cryptographic verification and idempotency
   */
  async processWebhook(rawBodyBuffer: Buffer, signature: string, eventIdHeader?: string) {
    const { webhookSecret } = this.getRazorpayConfig();

    // A. Cryptographic Signature Verification (HMAC-SHA256)
    const expectedSignature = crypto
      .createHmac('sha256', webhookSecret)
      .update(rawBodyBuffer)
      .digest('hex');

    const signatureBuffer = Buffer.from(signature, 'utf8');
    const expectedBuffer = Buffer.from(expectedSignature, 'utf8');

    const isValidSignature =
      signatureBuffer.length === expectedBuffer.length &&
      crypto.timingSafeEqual(signatureBuffer, expectedBuffer);

    if (!isValidSignature) {
      logger.warn('[Webhook] Razorpay webhook signature verification failed');
      throw new BadRequestException('Invalid webhook signature');
    }

    // B. Parse JSON Payload
    let payload: any;
    try {
      payload = JSON.parse(rawBodyBuffer.toString('utf8'));
    } catch {
      throw new BadRequestException('Malformed JSON body');
    }

    // C. Extract Unique Event ID for Idempotency
    const eventType: string = payload.event || 'unknown';
    const eventId: string =
      eventIdHeader ||
      payload.id ||
      payload.event_id ||
      `${eventType}_${payload.payload?.payment?.entity?.id || payload.payload?.order?.entity?.id || Date.now()}`;

    // D. Idempotency Check: Store/process event IDs so the same webhook cannot activate twice
    const existingEvent = await this.prisma.webhookEvent.findUnique({
      where: { eventId },
    });

    if (existingEvent) {
      logger.info(
        { eventId, eventType, status: existingEvent.status },
        '[Webhook] Duplicate Razorpay event received - skipping processing (idempotent)'
      );
      return {
        status: 'already_processed',
        eventId,
        message: 'Webhook event was already processed previously.',
      };
    }

    // E. Extract Order and Payment Entities
    const paymentEntity = payload.payload?.payment?.entity;
    const orderEntity = payload.payload?.order?.entity;
    const orderId: string | undefined = orderEntity?.id || paymentEntity?.order_id;
    const paymentId: string | undefined = paymentEntity?.id;
    const paymentMethod: string | undefined = paymentEntity?.method;

    logger.info(
      { eventId, eventType, orderId, paymentId },
      '[Webhook] Processing verified Razorpay event'
    );

    // F. Handle Event Types in Atomic Database Transactions
    if (eventType === 'payment.captured' || eventType === 'order.paid') {
      if (!orderId && !paymentId) {
        // Record event and finish
        await this.prisma.webhookEvent.create({
          data: {
            eventId,
            event: eventType,
            status: 'IGNORED_NO_ENTITY',
            payload: payload as any,
          },
        });
        return { status: 'ok', message: 'No order or payment entity found' };
      }

      // Find transaction
      const transaction = await this.prisma.paymentTransaction.findFirst({
        where: {
          OR: [
            ...(orderId ? [{ orderId }] : []),
            ...(paymentId ? [{ paymentId }] : []),
          ],
        },
        include: {
          tenant: {
            include: { policy: true },
          },
        },
      });

      if (!transaction) {
        logger.warn(
          { orderId, paymentId, eventId },
          '[Webhook] No matching payment transaction found in database'
        );
        await this.prisma.webhookEvent.create({
          data: {
            eventId,
            event: eventType,
            status: 'IGNORED_UNMATCHED',
            payload: payload as any,
          },
        });
        return { status: 'ok', message: 'Unmatched transaction recorded' };
      }

      const tenantId = transaction.tenantId;

      // Already activated (by the browser's verify call, or by the other of order.paid /
      // payment.captured): do not activate again, it would reset the dates.
      if (transaction.status === 'CAPTURED') {
        await this.prisma.webhookEvent.create({
          data: { eventId, event: eventType, status: 'IGNORED_ALREADY_CAPTURED', payload: payload as any },
        });
        this.entitlements?.invalidate(tenantId);
        return { status: 'ok', eventId, message: 'Payment already processed' };
      }

      const now = new Date();

      await this.prisma.$transaction(async (tx) => {
        // 1. Record Webhook Event for idempotency
        await tx.webhookEvent.create({
          data: {
            eventId,
            event: eventType,
            status: 'PROCESSED',
            payload: payload as any,
          },
        });

        // 2. Update Payment Transaction to CAPTURED
        await tx.paymentTransaction.update({
          where: { id: transaction.id },
          data: {
            status: 'CAPTURED',
            paymentId: paymentId || transaction.paymentId,
            paymentMethod: paymentMethod || transaction.paymentMethod,
            rawGatewayResponse: {
              ...(typeof transaction.rawGatewayResponse === 'object' && transaction.rawGatewayResponse !== null
                ? transaction.rawGatewayResponse
                : {}),
              webhookEvent: eventType,
              webhookProcessedAt: now.toISOString(),
            } as any,
          },
        });

        // 3. Switch the plan on now, or schedule it after the current plan
        const applied = await this.applyPaidOrder(tx, transaction, paymentId || transaction.paymentId || null, transaction.userId || null, now);
        const subId = applied.sub.id;

        // 6. Create immutable Audit Event
        await tx.auditEvent.create({
          data: {
            tenantId,
            actorId: transaction.userId || null,
            eventType: 'WEBHOOK_PAYMENT_CAPTURED',
            resourceType: 'Subscription',
            resourceId: subId,
            action: 'WEBHOOK_CAPTURE',
            metadata: {
              eventId,
              eventType,
              orderId: transaction.orderId,
              paymentId,
              plan: planCodeOf(transaction),
              billingCycle: transaction.billingCycle,
              amount: transaction.amount.toString(),
            },
          },
        });
      });

      logger.info(
        { tenantId, orderId, paymentId, eventId },
        '[Webhook] Subscription successfully activated via webhook'
      );
      this.entitlements?.invalidate(tenantId);

      return {
        status: 'success',
        eventId,
        message: 'Payment captured and subscription activated successfully',
      };
    } else if (eventType === 'payment.failed') {
      const errorDesc =
        paymentEntity?.error_description ||
        paymentEntity?.error_reason ||
        'Payment was failed or cancelled by customer';

      const transaction = await this.prisma.paymentTransaction.findFirst({
        where: {
          OR: [
            ...(orderId ? [{ orderId }] : []),
            ...(paymentId ? [{ paymentId }] : []),
          ],
        },
      });

      await this.prisma.$transaction(async (tx) => {
        // 1. Record Webhook Event for idempotency
        await tx.webhookEvent.create({
          data: {
            eventId,
            event: eventType,
            status: 'PROCESSED',
            payload: payload as any,
          },
        });

        // 2. Mark Transaction as FAILED
        if (transaction) {
          await tx.paymentTransaction.update({
            where: { id: transaction.id },
            data: {
              status: 'FAILED',
              errorMessage: errorDesc,
              rawGatewayResponse: {
                ...(typeof transaction.rawGatewayResponse === 'object' && transaction.rawGatewayResponse !== null
                  ? transaction.rawGatewayResponse
                  : {}),
                failureReason: errorDesc,
                webhookFailedAt: new Date().toISOString(),
              } as any,
            },
          });

          // 3. Mark Subscription as FAILED (or leave PENDING_PAYMENT, Tenant must NOT be activated)
          await tx.subscription.updateMany({
            where: { tenantId: transaction.tenantId, gatewayOrderId: transaction.orderId },
            data: {
              status: 'FAILED',
            },
          });

          // 4. Create immutable Audit Event
          await tx.auditEvent.create({
            data: {
              tenantId: transaction.tenantId,
              actorId: transaction.userId || null,
              eventType: 'WEBHOOK_PAYMENT_FAILED',
              resourceType: 'PaymentTransaction',
              resourceId: transaction.id,
              action: 'WEBHOOK_PAYMENT_FAILED',
              metadata: {
                eventId,
                orderId: transaction.orderId,
                paymentId,
                errorMessage: errorDesc,
              },
            },
          });
        }
      });

      logger.warn(
        { orderId, paymentId, eventId, errorDesc },
        '[Webhook] Payment failed webhook handled safely'
      );

      return {
        status: 'success',
        eventId,
        message: 'Payment failure recorded',
      };
    } else {
      // Store any other unhandled event for logging/audit purposes
      await this.prisma.webhookEvent.create({
        data: {
          eventId,
          event: eventType,
          status: 'IGNORED',
          payload: payload as any,
        },
      });

      return {
        status: 'ignored_unhandled_event',
        eventId,
        event: eventType,
      };
    }
  }

  /**
   * 4. Fetch current active subscription, limits, history, and expiry alerts for tenant
   */
  async getCurrentSubscription(tenantId: string) {
    await activateDueSubscriptions(this.prisma, tenantId).catch(() => false);
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      include: {
        policy: true,
      },
    });

    const now = new Date();

    // Latest active subscription
    const activeSubscription = await this.prisma.subscription.findFirst({
      where: {
        tenantId,
        status: 'ACTIVE',
      },
      orderBy: { createdAt: 'desc' },
    });
    // Plan already paid for that starts when the current one ends
    const scheduledSubscription = await this.prisma.subscription.findFirst({
      where: { tenantId, status: 'SCHEDULED' as any },
      orderBy: { startsAt: 'asc' },
    });

    // Check expiry
    const isSubscriptionActive = !!activeSubscription && new Date(activeSubscription.endsAt) > now;
    const isExpired = !!activeSubscription && new Date(activeSubscription.endsAt) <= now;

    // Calculate days remaining
    const daysRemaining = (activeSubscription && new Date(activeSubscription.endsAt) > now)
      ? Math.max(0, Math.ceil((new Date(activeSubscription.endsAt).getTime() - now.getTime()) / (1000 * 60 * 60 * 24)))
      : 0;

    // The company's plan (custom plans by their own code), its prices and its limits
    const ent = this.entitlements ? await this.entitlements.get(tenantId).catch(() => null) : null;
    const currentPlanTier = activeSubscription ? planCodeOf(activeSubscription) : (ent?.planCode ?? 'STARTER');
    const currentInfo = (await findPlan(this.prisma, currentPlanTier)) ?? (await findPlan(this.prisma, 'STARTER'))!;
    const planPricing = {
      monthlyPrice: currentInfo.monthlyPrice,
      annualTotalPrice: currentInfo.annualTotalPrice,
      maxTechnicians: userQuotaOf(currentInfo),
    };
    const limits = ent?.limits ?? currentInfo.limits;
    const isTrial = ent?.source === 'TRIAL';
    const trialEndsAt = ent?.trialEndsAt ? new Date(ent.trialEndsAt) : null;
    const trialDaysLeft = trialEndsAt ? Math.max(0, Math.ceil((trialEndsAt.getTime() - now.getTime()) / 86_400_000)) : 0;

    // Status string
    let planStatus: 'ACTIVE' | 'EXPIRED' | 'TRIAL' | 'TRIAL_ENDED' | 'PENDING_PAYMENT' = 'TRIAL';
    if (isSubscriptionActive) {
      planStatus = 'ACTIVE';
    } else if (
      (tenant?.status === 'TRIAL' || ((tenant?.status as string) === 'EXPIRED' && Boolean(ent?.trialEndsAt))) &&
      !isTrial &&
      !activeSubscription
    ) {
      planStatus = 'TRIAL_ENDED';
    } else if (isExpired) {
      planStatus = 'EXPIRED';
    } else if (activeSubscription?.status === 'PENDING_PAYMENT') {
      planStatus = 'PENDING_PAYMENT';
    }

    // Expiry notification alert logic
    let alertLevel: 'EXPIRED' | 'CRITICAL_1_DAY' | 'WARNING_3_DAYS' | 'NOTICE_7_DAYS' | 'PAYMENT_FAILED' | 'NONE' = 'NONE';
    let alertMessage = '';

    const graceEndsAt = ent?.graceEndsAt ? new Date(ent.graceEndsAt) : null;
    if (ent?.trialDenied && !isSubscriptionActive && ent.access === 'BLOCKED') {
      alertLevel = 'EXPIRED';
      alertMessage = 'This business has already used its free trial. Choose a plan to start using Kalpak.';
    } else if (planStatus === 'TRIAL_ENDED') {
      alertLevel = 'EXPIRED';
      alertMessage = 'Your free trial has ended, so your account is read-only. Choose a plan to continue. All company data is safely preserved.';
    } else if (ent?.access === 'GRACE' && graceEndsAt) {
      const left = Math.max(1, Math.ceil((graceEndsAt.getTime() - now.getTime()) / 86_400_000));
      alertLevel = 'CRITICAL_1_DAY';
      alertMessage = `Your plan has ended. Everything keeps working for ${left} more day${left === 1 ? '' : 's'}; renew now to avoid your account being paused.`;
    } else if (isTrial && trialDaysLeft <= 3) {
      alertLevel = trialDaysLeft <= 1 ? 'CRITICAL_1_DAY' : 'WARNING_3_DAYS';
      alertMessage = `Your free trial ends in ${trialDaysLeft} day${trialDaysLeft === 1 ? '' : 's'}. Choose a plan to keep every feature.`;
    } else if (isExpired) {
      alertLevel = 'EXPIRED';
      alertMessage = 'Your subscription has expired, so your account is read-only. All company data is safely preserved. Renew to restore full access.';
    } else if (isSubscriptionActive) {
      if (daysRemaining <= 1) {
        alertLevel = 'CRITICAL_1_DAY';
        alertMessage = 'Urgent: Only 1 day remaining on your subscription! Renew today to prevent service interruption.';
      } else if (daysRemaining <= 3) {
        alertLevel = 'WARNING_3_DAYS';
        alertMessage = `Warning: ${daysRemaining} days remaining on your subscription. Renew now to maintain uninterrupted access.`;
      } else if (daysRemaining <= 7) {
        alertLevel = 'NOTICE_7_DAYS';
        alertMessage = `Notice: ${daysRemaining} days remaining on your current subscription plan.`;
      }
    }

    // Fetch Usage Metrics in parallel
    const [employeesCount, departmentsCount, ticketsCount, transactions, allSubscriptions] = await Promise.all([
      this.prisma.tenantMembership.count({
        where: { tenantId, user: { isActive: true } },
      }),
      this.prisma.department.count({
        where: { tenantId, deletedAt: null },
      }),
      this.prisma.serviceTicket.count({
        where: { tenantId, createdAt: { gte: new Date(now.getFullYear(), now.getMonth(), 1) } },
      }),
      this.prisma.paymentTransaction.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        take: 30,
      }),
      this.prisma.subscription.findMany({
        where: { tenantId },
        orderBy: { createdAt: 'desc' },
        take: 20,
      }),
    ]);

    // Check if recent transaction failed
    const latestPaymentFailed = transactions.length > 0 && transactions[0]?.status === 'FAILED';
    if (latestPaymentFailed && alertLevel === 'NONE') {
      alertLevel = 'PAYMENT_FAILED';
      alertMessage = 'Your recent payment attempt could not be processed. Please retry or update your payment details.';
    }

    // Plan Limits
    // 9999 = unlimited (shown as "Unlimited")
    // limits already carry the Super Admin's per-company change; so does the stored quota here
    const allowedEmployees = Math.min(limits.maxUsers ?? 9999, effectiveUserQuota(tenant?.policy, 9999));
    const allowedDepartments = limits.maxDepartments ?? 9999;
    const allowedTickets = limits.maxTicketsMonthly ?? 9999;
    const allowedStorageMB = currentPlanTier === 'ENTERPRISE' ? 500000 : currentPlanTier === 'PROFESSIONAL' ? 50000 : 5000;
    
    // Estimated storage based on activity
    const estimatedStorageMB = Math.min(allowedStorageMB, Math.round(120 + ticketsCount * 0.5));

    const pct = (used: number, allowed: number) => (allowed >= 9999 ? 0 : Math.min(100, Math.round((used / Math.max(1, allowed)) * 100)));
    const empPercent = pct(employeesCount, allowedEmployees);
    const deptPercent = pct(departmentsCount, allowedDepartments);
    const ticketPercent = pct(ticketsCount, allowedTickets);
    const storagePercent = Math.min(100, Math.round((estimatedStorageMB / allowedStorageMB) * 100));

    // Current plan object
    const currentPrice = activeSubscription
      ? Number(activeSubscription.amount)
      : planPricing.annualTotalPrice;
    const taxAmount = activeSubscription
      ? Number(activeSubscription.taxAmount)
      : Math.round((currentPrice * 0.18) / 1.18);
    const basePrice = currentPrice - taxAmount;

    // Available plans for comparison & upgrades (loaded from database or canonical fallback)
    let availablePlans: any[] = [];
    try {
      const dbActivePlans = await (this.prisma as any).subscriptionPlan.findMany({
        where: { status: 'ACTIVE' },
        orderBy: { displayOrder: 'asc' },
      });
      if (dbActivePlans && dbActivePlans.length > 0) {
        availablePlans = dbActivePlans.map((p: any) => {
          const limits = (p.limits as any) || {};
          const maxTechnicians = limits.maxUsers === 'Unlimited' ? 9999 : Number(limits.maxUsers || 5);
          return {
            plan: p.code,
            planName: p.name,
            badge: p.badge || `${p.name} Plan`,
            description: p.description || '',
            monthlyPrice: Number(p.monthlyPrice),
            annualMonthlyPrice: Number(p.annualMonthlyPrice),
            annualTotalPrice: Number(p.annualTotalPrice),
            discountPercent: p.discountPercent || 20,
            maxTechnicians,
            features: Array.isArray(p.highlights) && p.highlights.length > 0 ? p.highlights : [],
            isCurrent: isSubscriptionActive && String(p.code).toUpperCase() === currentPlanTier,
          };
        });
      }
    } catch {}

    if (availablePlans.length === 0) {
      availablePlans = Object.values(PLAN_PRICING).map((p) => ({
        plan: p.plan,
        planName: `${p.plan.charAt(0) + p.plan.slice(1).toLowerCase()} Plan`,
        monthlyPrice: p.monthlyPrice,
        annualMonthlyPrice: p.annualMonthlyPrice,
        annualTotalPrice: p.annualTotalPrice,
        discountPercent: p.discountPercent,
        maxTechnicians: p.maxTechnicians,
        features: p.features,
        isCurrent: isSubscriptionActive && p.plan === currentPlanTier,
      }));
    }

    // Renewal pricing
    const renewalBaseAnnual = planPricing.annualTotalPrice;
    const renewalGstAnnual = Math.round(renewalBaseAnnual * GST_RATE);
    const renewalTotalAnnual = renewalBaseAnnual + renewalGstAnnual;

    const renewalBaseMonthly = planPricing.monthlyPrice;
    const renewalGstMonthly = Math.round(renewalBaseMonthly * GST_RATE);
    const renewalTotalMonthly = renewalBaseMonthly + renewalGstMonthly;

    // Billing history (all transactions)
    const billingHistory = transactions.map((tx) => {
      const year = new Date(tx.createdAt).getFullYear();
      const seq = tx.id.replace(/-/g, '').slice(-4).toUpperCase();
      return {
        id: tx.id,
        invoiceNumber: `INV-${year}-${seq}`,
        orderId: tx.orderId,
        paymentId: tx.paymentId,
        amount: Number(tx.amount),
        currency: tx.currency,
        plan: planCodeOf(tx),
        billingCycle: tx.billingCycle,
        paymentStatus: tx.status,
        paymentMethod: tx.paymentMethod || 'Razorpay Online',
        paymentDate: tx.createdAt.toISOString(),
      };
    });

    // Subscription history
    const planNames = new Map<string, string>();
    for (const code of new Set(allSubscriptions.map((x) => planCodeOf(x)))) {
      planNames.set(code, (await findPlan(this.prisma, code))?.name ?? planLabel(code));
    }
    const subscriptionHistory = allSubscriptions.map((s, idx) => {
      let type: 'NEW_PURCHASE' | 'RENEWAL' | 'UPGRADE' = 'NEW_PURCHASE';
      if (idx < allSubscriptions.length - 1) {
        const nextOlder = allSubscriptions[idx + 1];
        if (nextOlder && planCodeOf(nextOlder) !== planCodeOf(s)) {
          type = 'UPGRADE';
        } else {
          type = 'RENEWAL';
        }
      }
      return {
        id: s.id,
        plan: planCodeOf(s),
        planName: `${planNames.get(planCodeOf(s)) ?? planLabel(planCodeOf(s))} Plan`,
        billingCycle: s.billingCycle,
        status: s.status,
        startsAt: s.startsAt.toISOString(),
        endsAt: s.endsAt.toISOString(),
        amount: Number(s.amount),
        currency: s.currency,
        createdAt: s.createdAt.toISOString(),
        type,
      };
    });

    return {
      hasActiveSubscription: isSubscriptionActive,
      isExpired,
      /** FULL, GRACE (plan ended, renew within graceEndsAt) or BLOCKED (read-only until a plan is bought) */
      access: ent?.access ?? 'FULL',
      graceEndsAt: ent?.graceEndsAt ?? null,
      /** USED_BEFORE when this business already had its free trial */
      trialDenied: ent?.trialDenied ?? null,
      tenantStatus: tenant?.status || 'TRIAL',
      currentPlan: {
        plan: currentPlanTier,
        planName: `${currentInfo.name} Plan`,
        status: planStatus,
        trialEndsAt: trialEndsAt ? trialEndsAt.toISOString() : null,
        trialDaysLeft: isTrial ? trialDaysLeft : 0,
        isActive: isSubscriptionActive,
        isExpired,
        startsAt: activeSubscription?.startsAt.toISOString() || null,
        endsAt: activeSubscription?.endsAt.toISOString() || null,
        daysRemaining,
        billingCycle: activeSubscription?.billingCycle || 'ANNUAL',
        currentPrice,
        basePrice,
        taxAmount,
        currency: activeSubscription?.currency || 'INR',
      },
      scheduledChange: scheduledSubscription
        ? {
            plan: planCodeOf(scheduledSubscription),
            planName: await this.nameOf(scheduledSubscription),
            billingCycle: scheduledSubscription.billingCycle,
            startsAt: scheduledSubscription.startsAt.toISOString(),
            endsAt: scheduledSubscription.endsAt.toISOString(),
            amount: Number(scheduledSubscription.amount),
          }
        : null,
      renewalInfo: {
        plan: currentPlanTier,
        annual: {
          basePrice: renewalBaseAnnual,
          gstAmount: renewalGstAnnual,
          totalAmount: renewalTotalAnnual,
        },
        monthly: {
          basePrice: renewalBaseMonthly,
          gstAmount: renewalGstMonthly,
          totalAmount: renewalTotalMonthly,
        },
      },
      availablePlans,
      usageAndLimits: {
        employees: {
          used: employeesCount,
          allowed: allowedEmployees,
          percentage: empPercent,
          isApproachingLimit: empPercent >= 80,
          isLimitReached: employeesCount >= allowedEmployees,
        },
        departments: {
          used: departmentsCount,
          allowed: allowedDepartments,
          percentage: deptPercent,
          isApproachingLimit: deptPercent >= 80,
          isLimitReached: departmentsCount >= allowedDepartments,
        },
        tickets: {
          used: ticketsCount,
          allowed: allowedTickets,
          percentage: ticketPercent,
          isApproachingLimit: ticketPercent >= 80,
          isLimitReached: ticketsCount >= allowedTickets,
        },
        storage: {
          usedMB: estimatedStorageMB,
          allowedMB: allowedStorageMB,
          percentage: storagePercent,
          isApproachingLimit: storagePercent >= 80,
          isLimitReached: estimatedStorageMB >= allowedStorageMB,
        },
      },
      billingHistory,
      subscriptionHistory,
      expiryNotification: {
        alertLevel,
        alertMessage,
        daysRemaining,
        isExpired,
        /** Read-only until a plan is bought (trial over / plan ended / trial refused) */
        blocked: ent?.access === 'BLOCKED',
        latestPaymentFailed,
      },
      policy: tenant?.policy
        ? {
            maxUsersQuota: tenant.policy.maxUsersQuota,
            platformAccess: tenant.policy.platformAccess,
            allowCustomerToRaise: tenant.policy.allowCustomerToRaise,
          }
        : null,
      invoices: billingHistory.filter((b) => b.paymentStatus === 'CAPTURED'),
    };
  }

  /**
   * 5. Generate and retrieve official GST Tax Invoice payload
   */
  async getInvoice(tenantId: string, transactionId: string) {
    const transaction = await this.prisma.paymentTransaction.findFirst({
      where: { id: transactionId, tenantId },
      include: {
        tenant: true,
        user: true,
      },
    });

    if (!transaction) {
      throw new NotFoundException('Tax Invoice transaction was not found.');
    }

    const total = Number(transaction.amount);
    const base = Math.round(total / (1 + GST_RATE));
    const gst = total - base;
    const cgst = Math.round(gst / 2);
    const sgst = gst - cgst;

    const year = new Date(transaction.createdAt).getFullYear();
    const seq = transaction.id.replace(/-/g, '').slice(-4).toUpperCase();
    const invoiceNumber = `INV-${year}-${seq}`;

    return {
      invoiceNumber,
      orderId: transaction.orderId,
      paymentId: transaction.paymentId,
      paymentDate: transaction.createdAt.toISOString(),
      paymentStatus: transaction.status,
      plan: planCodeOf(transaction),
      planName: `${await this.nameOf(transaction)} Plan`,
      billingCycle: transaction.billingCycle,
      currency: transaction.currency,
      baseAmount: base,
      gstAmount: gst,
      cgstAmount: cgst,
      sgstAmount: sgst,
      totalAmount: total,
      sacCode: '998313', // IT & Software SaaS consulting / subscription services
      seller: {
        companyName: 'Kalpak Solutions Inc.',
        gstin: '27AABCK1234F1Z5',
        address: 'Kalpak Tech Park, Baner-Pashan Link Road, Pune, Maharashtra 411045',
        supportEmail: 'billing@kalpak.com',
        website: 'https://kalpak.com',
      },
      buyer: {
        companyName: transaction.tenant.name,
        slug: transaction.tenant.slug,
        contactName: transaction.user?.fullName || 'Client Administrator',
        contactEmail: transaction.user?.email || '',
        gstin: (transaction.rawGatewayResponse as any)?.gstin || 'Unregistered Business',
        address: (transaction.rawGatewayResponse as any)?.billingAddress || null,
      },
    };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // Super admin: every company's payments
  // ───────────────────────────────────────────────────────────────────────────

  /** Plain-language status of a payment, as shown to the platform owner. */
  private static adminStatus(status: string): 'PAID' | 'FAILED' | 'NOT_FINISHED' | 'PROCESSING' | 'REFUNDED' {
    if (status === 'CAPTURED') return 'PAID';
    if (status === 'FAILED') return 'FAILED';
    if (status === 'AUTHORIZED') return 'PROCESSING';
    if (status === 'REFUNDED') return 'REFUNDED';
    return 'NOT_FINISHED'; // CREATED: checkout opened but never paid
  }

  /**
   * All payments, newest first, with totals for the same period and search. The status filter
   * narrows the list only; the totals always count every status.
   */
  async adminListTransactions(q: { status?: string; search?: string; from?: string; to?: string; limit?: number }) {
    const STATUS: Record<string, string[]> = {
      PAID: ['CAPTURED'],
      FAILED: ['FAILED'],
      NOT_FINISHED: ['CREATED'],
      PROCESSING: ['AUTHORIZED'],
      REFUNDED: ['REFUNDED'],
    };
    const base: any = {};
    const from = q.from ? new Date(q.from) : null;
    const to = q.to ? new Date(q.to) : null;
    if ((from && !Number.isNaN(from.getTime())) || (to && !Number.isNaN(to.getTime()))) {
      base.createdAt = {};
      if (from && !Number.isNaN(from.getTime())) base.createdAt.gte = from;
      if (to && !Number.isNaN(to.getTime())) base.createdAt.lte = to;
    }
    const search = String(q.search ?? '').trim().slice(0, 100);
    if (search) {
      base.OR = [
        { tenant: { name: { contains: search, mode: 'insensitive' } } },
        { tenant: { slug: { contains: search, mode: 'insensitive' } } },
        { orderId: { contains: search, mode: 'insensitive' } },
        { paymentId: { contains: search, mode: 'insensitive' } },
        { user: { email: { contains: search, mode: 'insensitive' } } },
      ];
    }
    const statusKey = String(q.status ?? '').toUpperCase();
    const where = STATUS[statusKey] ? { ...base, status: { in: STATUS[statusKey] } } : base;
    const limit = Math.min(Math.max(Number(q.limit) || 200, 1), 1000);

    const [rows, total, grouped] = await Promise.all([
      this.prisma.paymentTransaction.findMany({
        where,
        orderBy: { createdAt: 'desc' },
        take: limit,
        include: {
          tenant: { select: { id: true, name: true, slug: true } },
          user: { select: { fullName: true, email: true } },
        },
      }),
      this.prisma.paymentTransaction.count({ where }),
      this.prisma.paymentTransaction.groupBy({ by: ['status'], where: base, _count: { _all: true }, _sum: { amount: true } }),
    ]);

    const summary = { collected: 0, paid: 0, failed: 0, notFinished: 0, processing: 0, refunded: 0 };
    for (const g of grouped as any[]) {
      const n = g._count?._all ?? 0;
      const st = PaymentsService.adminStatus(g.status);
      if (st === 'PAID') {
        summary.paid += n;
        summary.collected += Number(g._sum?.amount ?? 0);
      } else if (st === 'FAILED') summary.failed += n;
      else if (st === 'NOT_FINISHED') summary.notFinished += n;
      else if (st === 'PROCESSING') summary.processing += n;
      else if (st === 'REFUNDED') summary.refunded += n;
    }

    const names = new Map<string, string>();
    for (const code of new Set(rows.map((r) => planCodeOf(r)))) {
      names.set(code, (await findPlan(this.prisma, code))?.name ?? planLabel(code));
    }

    return {
      summary,
      total,
      items: rows.map((r) => {
        const raw = (r.rawGatewayResponse ?? {}) as Record<string, any>;
        const code = planCodeOf(r);
        return {
          id: r.id,
          createdAt: r.createdAt.toISOString(),
          company: { id: r.tenant.id, name: r.tenant.name, slug: r.tenant.slug },
          paidBy: r.user ? { name: r.user.fullName, email: r.user.email } : null,
          plan: code,
          planName: names.get(code) ?? planLabel(code),
          billingCycle: r.billingCycle,
          amount: Number(r.amount),
          baseAmount: typeof raw.baseAmount === 'number' ? raw.baseAmount : null,
          gstAmount: typeof raw.gstAmount === 'number' ? raw.gstAmount : null,
          change: typeof raw.change?.type === 'string' ? raw.change.type : null,
          orderId: r.orderId,
          paymentId: r.paymentId,
          status: PaymentsService.adminStatus(r.status),
          gatewayStatus: r.status,
          failureReason: r.status === 'FAILED' ? r.errorMessage || 'Payment failed' : null,
        };
      }),
    };
  }

  /** One payment in full: what it bought, when that plan runs, billing details and the invoice. */
  async adminGetTransaction(id: string) {
    const tx = await this.prisma.paymentTransaction.findUnique({
      where: { id },
      include: {
        tenant: { select: { id: true, name: true, slug: true } },
        user: { select: { fullName: true, email: true, phoneNumber: true } },
      },
    });
    if (!tx) throw new NotFoundException('Payment not found.');
    const raw = (tx.rawGatewayResponse ?? {}) as Record<string, any>;
    const sub = await this.prisma.subscription.findFirst({
      where: { tenantId: tx.tenantId, gatewayOrderId: tx.orderId },
      orderBy: { createdAt: 'desc' },
      select: { status: true, startsAt: true, endsAt: true },
    });
    const status = PaymentsService.adminStatus(tx.status);
    return {
      id: tx.id,
      createdAt: tx.createdAt.toISOString(),
      updatedAt: tx.updatedAt.toISOString(),
      company: tx.tenant,
      paidBy: tx.user ? { name: tx.user.fullName, email: tx.user.email, phone: tx.user.phoneNumber } : null,
      plan: planCodeOf(tx),
      planName: await this.nameOf(tx),
      billingCycle: tx.billingCycle,
      amount: Number(tx.amount),
      baseAmount: typeof raw.baseAmount === 'number' ? raw.baseAmount : null,
      gstAmount: typeof raw.gstAmount === 'number' ? raw.gstAmount : null,
      change: raw.change && typeof raw.change === 'object'
        ? { type: raw.change.type ?? null, credit: Number(raw.change.credit) || 0, price: Number(raw.change.price) || 0 }
        : null,
      gstin: raw.gstin || null,
      billingAddress: raw.billingAddress || null,
      orderId: tx.orderId,
      paymentId: tx.paymentId,
      paymentMethod: tx.paymentMethod,
      status,
      gatewayStatus: tx.status,
      failureReason: tx.status === 'FAILED' ? tx.errorMessage || 'Payment failed' : null,
      subscription: sub
        ? { status: sub.status, startsAt: sub.startsAt.toISOString(), endsAt: sub.endsAt.toISOString() }
        : null,
      invoice: status === 'PAID' ? await this.getInvoice(tx.tenantId, tx.id) : null,
    };
  }
}
