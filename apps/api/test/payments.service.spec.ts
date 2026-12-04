import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import crypto from 'crypto';
import { PaymentsService } from '../src/modules/payments/payments.service';
import { PrismaService } from '../src/core/database/prisma.service';

const TEST_KEY_ID = 'rzp_test_realKeyId1234';
const TEST_KEY_SECRET = 'secret_realKeySecret9876';

// Mock Razorpay SDK class
const mockOrdersCreate = jest.fn();
jest.mock('razorpay', () => {
  return jest.fn().mockImplementation(() => {
    return {
      orders: {
        create: mockOrdersCreate,
      },
    };
  });
});

describe('PaymentsService - Real Razorpay Production Integration', () => {
  let service: PaymentsService;
  let prismaMock: any;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.RAZORPAY_KEY_ID = TEST_KEY_ID;
    process.env.RAZORPAY_KEY_SECRET = TEST_KEY_SECRET;

    prismaMock = {
      tenant: {
        findUnique: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      user: {
        findUnique: jest.fn(),
      },
      paymentTransaction: {
        create: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
      subscription: {
        create: jest.fn(),
        findFirst: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
      },
      tenantPolicy: {
        upsert: jest.fn(),
        updateMany: jest.fn(),
      },
      tenantMembership: {
        count: jest.fn().mockResolvedValue(1),
      },
      auditEvent: {
        create: jest.fn(),
      },
      $transaction: jest.fn().mockImplementation(async (callback) => {
        return callback(prismaMock);
      }),
    };

    service = new PaymentsService(prismaMock as unknown as PrismaService);
  });

  const validTenant = {
    id: 'tenant-100',
    slug: 'acme-corp',
    name: 'Acme Corp',
    policy: { notificationChannels: '9876543210' },
    memberships: [
      {
        userId: 'admin-user-1',
        role: { name: 'CLIENT_ADMIN' },
      },
    ],
  };

  const validUser = {
    id: 'admin-user-1',
    email: 'admin@acme.com',
    fullName: 'Acme Admin',
    phoneNumber: '9876543210',
  };

  // ───────────────────────────────────────────────────────────────────────────
  // 1. Create Razorpay order
  // ───────────────────────────────────────────────────────────────────────────
  it('1. should create a real Razorpay order with server-calculated amount + GST and store pending records', async () => {
    prismaMock.tenant.findUnique.mockResolvedValue(validTenant);
    prismaMock.user.findUnique.mockResolvedValue(validUser);

    mockOrdersCreate.mockResolvedValue({
      id: 'order_test_rzp_99999',
      amount: 353882, // (2999 * 1.18 = 3538.82) -> 3539 * 100 paise
      currency: 'INR',
      status: 'created',
    });

    const result = await service.createOrder('admin-user-1', 'tenant-100', {
      plan: 'STARTER',
      billingCycle: 'MONTHLY',
      agreedToTerms: true,
    });

    expect(mockOrdersCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        currency: 'INR',
        amount: (2999 + Math.round(2999 * 0.18)) * 100,
        notes: expect.objectContaining({
          tenantId: 'tenant-100',
          plan: 'STARTER',
        }),
      })
    );

    expect(prismaMock.paymentTransaction.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          tenantId: 'tenant-100',
          orderId: 'order_test_rzp_99999',
          status: 'CREATED',
        }),
      })
    );

    expect(result.orderId).toBe('order_test_rzp_99999');
    expect(result.keyId).toBe(TEST_KEY_ID);
    expect(result.amount).toBe((2999 + Math.round(2999 * 0.18)) * 100);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 2. Invalid plan
  // ───────────────────────────────────────────────────────────────────────────
  it('2. should reject order creation if the plan is invalid', async () => {
    prismaMock.tenant.findUnique.mockResolvedValue(validTenant);

    await expect(
      service.createOrder('admin-user-1', 'tenant-100', {
        plan: 'UNKNOWN_PLAN' as any,
        billingCycle: 'MONTHLY',
        agreedToTerms: true,
      })
    ).rejects.toThrow(BadRequestException);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 3. Invalid tenant
  // ───────────────────────────────────────────────────────────────────────────
  it('3. should reject order creation if tenant does not exist', async () => {
    prismaMock.tenant.findUnique.mockResolvedValue(null);

    await expect(
      service.createOrder('admin-user-1', 'non-existent-tenant', {
        plan: 'STARTER',
        billingCycle: 'MONTHLY',
        agreedToTerms: true,
      })
    ).rejects.toThrow(NotFoundException);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 4. Razorpay verification success
  // ───────────────────────────────────────────────────────────────────────────
  it('4. should verify valid Razorpay cryptographic signature and activate subscription', async () => {
    const orderId = 'order_test_rzp_valid';
    const paymentId = 'pay_test_real_777';

    // Calculate genuine HMAC SHA-256 using test key secret
    const validSignature = crypto
      .createHmac('sha256', TEST_KEY_SECRET)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    prismaMock.paymentTransaction.findUnique.mockResolvedValue({
      id: 'tx-100',
      tenantId: 'tenant-100',
      orderId,
      status: 'PENDING',
      plan: 'STARTER',
      billingCycle: 'MONTHLY',
      amount: 3539,
      createdAt: new Date(),
    });

    prismaMock.paymentTransaction.update.mockResolvedValue({
      id: 'tx-100',
      status: 'CAPTURED',
      paymentId,
    });

    prismaMock.subscription.findFirst.mockResolvedValue(null);
    prismaMock.subscription.create.mockResolvedValue({
      id: 'sub-new-1',
      status: 'ACTIVE',
      plan: 'STARTER',
      billingCycle: 'MONTHLY',
      startsAt: new Date(),
      endsAt: new Date(Date.now() + 30 * 86400000),
    });

    const verifyResult = await service.verifyPayment('admin-user-1', 'tenant-100', {
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: validSignature,
    });

    expect(verifyResult.success).toBe(true);
    expect(verifyResult.status).toBe('ACTIVE');
    expect(prismaMock.paymentTransaction.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'tx-100' },
        data: expect.objectContaining({
          status: 'CAPTURED',
          paymentId,
          signature: validSignature,
        }),
      })
    );
    expect(prismaMock.subscription.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'ACTIVE',
          tenantId: 'tenant-100',
          plan: 'STARTER',
        }),
      })
    );
    // Back to ACTIVE, but never lifting a super admin's suspension or deactivation
    expect(prismaMock.tenant.updateMany).toHaveBeenCalledWith({
      where: { id: 'tenant-100', status: { in: ['TRIAL', 'EXPIRED', 'ACTIVE'] } },
      data: { status: 'ACTIVE' },
    });
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 5. Razorpay verification failure
  // ───────────────────────────────────────────────────────────────────────────
  it('5. should reject invalid signature, record transaction failure, and NEVER activate subscription', async () => {
    const orderId = 'order_test_rzp_valid';
    const paymentId = 'pay_test_real_777';
    const forgedSignature = 'forged_fake_signature_abc123';

    prismaMock.paymentTransaction.findUnique.mockResolvedValue({
      id: 'tx-100',
      tenantId: 'tenant-100',
      orderId,
      status: 'PENDING',
      plan: 'STARTER',
      billingCycle: 'MONTHLY',
    });

    await expect(
      service.verifyPayment('admin-user-1', 'tenant-100', {
        razorpay_order_id: orderId,
        razorpay_payment_id: paymentId,
        razorpay_signature: forgedSignature,
      })
    ).rejects.toThrow(BadRequestException);

    // Verify transaction status was set to FAILED
    expect(prismaMock.paymentTransaction.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'tx-100' },
        data: expect.objectContaining({
          status: 'FAILED',
        }),
      })
    );

    // Verify subscription was NOT created or activated
    expect(prismaMock.subscription.create).not.toHaveBeenCalled();
    expect(prismaMock.tenant.update).not.toHaveBeenCalled();
    expect(prismaMock.tenant.updateMany).not.toHaveBeenCalled();
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 6. Duplicate verification / Idempotency
  // ───────────────────────────────────────────────────────────────────────────
  it('6. should handle duplicate verification idempotently without double-activating or charging', async () => {
    const orderId = 'order_test_rzp_duplicate';
    const paymentId = 'pay_test_real_888';
    const validSignature = crypto
      .createHmac('sha256', TEST_KEY_SECRET)
      .update(`${orderId}|${paymentId}`)
      .digest('hex');

    prismaMock.paymentTransaction.findUnique.mockResolvedValue({
      id: 'tx-already-captured',
      tenantId: 'tenant-100',
      orderId,
      status: 'CAPTURED',
      paymentId,
      plan: 'STARTER',
      billingCycle: 'MONTHLY',
      createdAt: new Date(),
    });

    prismaMock.subscription.findFirst.mockResolvedValue({
      id: 'sub-existing-active',
      status: 'ACTIVE',
      plan: 'STARTER',
      startsAt: new Date(),
      endsAt: new Date(Date.now() + 30 * 86400000),
    });

    const res = await service.verifyPayment('admin-user-1', 'tenant-100', {
      razorpay_order_id: orderId,
      razorpay_payment_id: paymentId,
      razorpay_signature: validSignature,
    });

    expect(res.success).toBe(true);
    expect(res.message).toContain('already been verified');
    expect(prismaMock.paymentTransaction.update).not.toHaveBeenCalled();
    expect(prismaMock.subscription.create).not.toHaveBeenCalled();
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 7. Unauthorized tenant access
  // ───────────────────────────────────────────────────────────────────────────
  it('7. should reject verification if an order belongs to another tenant', async () => {
    const orderId = 'order_test_rzp_other_tenant';

    prismaMock.paymentTransaction.findUnique.mockResolvedValue({
      id: 'tx-other',
      tenantId: 'different-tenant-999', // Belongs to someone else
      orderId,
      status: 'PENDING',
    });

    await expect(
      service.verifyPayment('attacker-user', 'tenant-100', {
        razorpay_order_id: orderId,
        razorpay_payment_id: 'pay_123',
        razorpay_signature: 'any_sig',
      })
    ).rejects.toThrow(NotFoundException);
  });

  it('7b. should reject order creation if user is not a Client Admin of the tenant', async () => {
    const nonAdminTenant = {
      ...validTenant,
      memberships: [
        {
          userId: 'regular-user-2',
          role: { name: 'TECHNICIAN' },
        },
      ],
    };
    prismaMock.tenant.findUnique.mockResolvedValue(nonAdminTenant);

    await expect(
      service.createOrder('regular-user-2', 'tenant-100', {
        plan: 'STARTER',
        billingCycle: 'MONTHLY',
        agreedToTerms: true,
      })
    ).rejects.toThrow(ForbiddenException);
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 8. Payment failure / cancellation
  // ───────────────────────────────────────────────────────────────────────────
  it('8. should record explicit payment cancellation/failure', async () => {
    prismaMock.paymentTransaction.findUnique.mockResolvedValue({
      id: 'tx-cancel-1',
      tenantId: 'tenant-100',
      orderId: 'order_test_cancelled',
      status: 'PENDING',
    });

    await service.recordPaymentFailure('tenant-100', {
      orderId: 'order_test_cancelled',
      reason: 'User cancelled payment modal on Razorpay checkout',
    });

    expect(prismaMock.paymentTransaction.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'tx-cancel-1' },
        data: expect.objectContaining({
          status: 'FAILED',
          errorMessage: 'User cancelled payment modal on Razorpay checkout',
        }),
      })
    );
  });

  // ───────────────────────────────────────────────────────────────────────────
  // 9. Subscription is activated ONLY after successful verification
  // ───────────────────────────────────────────────────────────────────────────
  it('9. should ensure pending order does NOT activate subscription before verification', async () => {
    prismaMock.tenant.findUnique.mockResolvedValue(validTenant);
    prismaMock.user.findUnique.mockResolvedValue(validUser);
    mockOrdersCreate.mockResolvedValue({
      id: 'order_unverified_1',
      amount: 10000,
      currency: 'INR',
    });

    // Step A: Create order
    await service.createOrder('admin-user-1', 'tenant-100', {
      plan: 'STARTER',
      billingCycle: 'MONTHLY',
      agreedToTerms: true,
    });

    // Subscription status created in createOrder must be PENDING_PAYMENT, NOT ACTIVE
    expect(prismaMock.subscription.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: 'PENDING_PAYMENT',
        }),
      })
    );
    // Tenant plan/status is NOT updated to ACTIVE during createOrder
    expect(prismaMock.tenant.update).not.toHaveBeenCalled();
  });
  it('10. upgrade starts now, ends the old plan and clears the feature cache', async () => {
    const entitlements = { invalidate: jest.fn() };
    const svc = new PaymentsService(prismaMock as unknown as PrismaService, entitlements as any);
    const orderId = 'order_upgrade_1';
    const paymentId = 'pay_upgrade_1';
    const sig = crypto.createHmac('sha256', TEST_KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
    prismaMock.paymentTransaction.findUnique.mockResolvedValue({
      id: 'tx-up', tenantId: 'tenant-100', orderId, status: 'CREATED', plan: 'ENTERPRISE', billingCycle: 'ANNUAL', amount: 100, createdAt: new Date(),
    });
    prismaMock.subscription.findFirst
      .mockResolvedValueOnce({ id: 'sub-pro', plan: 'PROFESSIONAL', startsAt: new Date(Date.now() - 86400000), endsAt: new Date(Date.now() + 86400000 * 100) }) // current
      .mockResolvedValueOnce(null) // nothing scheduled
      .mockResolvedValueOnce({ id: 'sub-pending', metadata: {} }); // this order
    prismaMock.subscription.update.mockImplementation(async ({ data }: any) => ({ id: 'sub-pending', ...data }));

    const r = await svc.verifyPayment('admin-user-1', 'tenant-100', { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig });

    expect(r).toMatchObject({ scheduled: false, status: 'ACTIVE' });
    expect(r.message).toContain('Enterprise plan is now active');
    expect(prismaMock.subscription.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ tenantId: 'tenant-100', status: 'ACTIVE' }), data: { status: 'EXPIRED' } }),
    );
    expect(prismaMock.tenantPolicy.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: expect.objectContaining({ maxUsersQuota: 9999 }) }));
    expect(entitlements.invalidate).toHaveBeenCalledWith('tenant-100');
  });

  it('10b. a lower plan is paid now but starts when the current plan ends', async () => {
    const orderId = 'order_down_1';
    const paymentId = 'pay_down_1';
    const sig = crypto.createHmac('sha256', TEST_KEY_SECRET).update(`${orderId}|${paymentId}`).digest('hex');
    const currentEnd = new Date(Date.now() + 86400000 * 20);
    prismaMock.paymentTransaction.findUnique.mockResolvedValue({
      id: 'tx-down', tenantId: 'tenant-100', orderId, status: 'CREATED', plan: 'STARTER', billingCycle: 'MONTHLY', amount: 3539, createdAt: new Date(),
    });
    prismaMock.subscription.findFirst
      .mockResolvedValueOnce({ id: 'sub-pro', plan: 'PROFESSIONAL', startsAt: new Date(), endsAt: currentEnd })
      .mockResolvedValueOnce({ id: 'sub-pending', metadata: {} });
    prismaMock.subscription.update.mockImplementation(async ({ data }: any) => ({ id: 'sub-pending', ...data }));

    const r = await service.verifyPayment('admin-user-1', 'tenant-100', { razorpay_order_id: orderId, razorpay_payment_id: paymentId, razorpay_signature: sig });

    expect(r).toMatchObject({ scheduled: true, status: 'SCHEDULED', startsAt: currentEnd.toISOString() });
    expect(r.message).toContain('Starter plan starts on');
    expect(prismaMock.subscription.updateMany).not.toHaveBeenCalled(); // current plan keeps running
    expect(prismaMock.tenantPolicy.upsert).not.toHaveBeenCalled();
  });

  describe('quote (price of a plan change)', () => {
    const now = new Date('2027-01-01T00:00:00Z');
    const pro = {
      id: 'sub-pro',
      plan: 'PROFESSIONAL',
      amount: 67188 + 12094,
      taxAmount: 12094,
      startsAt: new Date('2026-07-01T00:00:00Z'),
      endsAt: new Date('2027-07-01T00:00:00Z'),
      billingCycle: 'ANNUAL',
    };

    it('credits the unused part of the current plan on upgrade', async () => {
      prismaMock.subscription.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(pro).mockResolvedValueOnce(null);
      const q = await service.quote('tenant-100', 'ENTERPRISE', 'ANNUAL', now);
      expect(q.type).toBe('UPGRADE');
      expect(q.startsNow).toBe(true);
      // 181 of 365 days left of ₹67,188
      expect(q.credit).toBe(Math.floor((67188 * 181) / 365));
      expect(q.baseAmount).toBe(143988 - q.credit);
      expect(q.totalAmount).toBe(q.baseAmount + Math.round(q.baseAmount * 0.18));
      expect(q.blockedReason).toBeNull();
    });

    it('asks for yearly billing when the credit is more than a monthly upgrade', async () => {
      prismaMock.subscription.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(pro).mockResolvedValueOnce(null);
      const q = await service.quote('tenant-100', 'ENTERPRISE', 'MONTHLY', now);
      expect(q.blockedReason).toMatch(/Choose yearly billing/);
    });

    it('a lower plan or the same plan starts when the current plan ends, at full price', async () => {
      prismaMock.subscription.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(pro).mockResolvedValueOnce(null);
      const q = await service.quote('tenant-100', 'STARTER', 'MONTHLY', now);
      expect(q).toMatchObject({ type: 'DOWNGRADE', startsNow: false, startsAt: pro.endsAt.toISOString(), credit: 0, baseAmount: 2999 });
      prismaMock.subscription.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(pro).mockResolvedValueOnce(null);
      expect((await service.quote('tenant-100', 'PROFESSIONAL', 'MONTHLY', now)).type).toBe('RENEWAL');
    });

    it('employees must fit the lower plan', async () => {
      prismaMock.tenantMembership.count.mockResolvedValue(12);
      prismaMock.subscription.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(pro).mockResolvedValueOnce(null);
      const q = await service.quote('tenant-100', 'STARTER', 'ANNUAL', now);
      expect(q.blockedReason).toBe('Starter allows 5 employees and you have 12. Deactivate 7 employees first.');
    });

    it('only one future plan at a time', async () => {
      const later = { plan: 'STARTER', billingCycle: 'MONTHLY', startsAt: pro.endsAt };
      prismaMock.subscription.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(pro).mockResolvedValueOnce(later);
      const q = await service.quote('tenant-100', 'PROFESSIONAL', 'ANNUAL', now);
      expect(q.blockedReason).toMatch(/already paid and starts on/);
    });

    it('a company with no paid plan pays full price and starts now', async () => {
      prismaMock.subscription.findFirst.mockResolvedValue(null);
      const q = await service.quote('tenant-100', 'PROFESSIONAL', 'MONTHLY', now);
      expect(q).toMatchObject({ type: 'NEW', startsNow: true, credit: 0, baseAmount: 6999, totalAmount: 6999 + 1260 });
    });
  });

  describe('custom plans made by the super admin', () => {
    const now = new Date('2027-01-01T00:00:00Z');
    const custom = {
      code: 'GROWTH',
      name: 'Growth',
      status: 'ACTIVE',
      monthlyPrice: 9999,
      annualMonthlyPrice: 7999,
      annualTotalPrice: 95988,
      limits: { maxUsers: 15, maxDepartments: 3, maxTicketsMonthly: 'Unlimited' },
      features: {},
    };
    const byCode = (recs: any[]) =>
      jest.fn().mockImplementation(({ where }: any) => Promise.resolve(recs.find((r) => r.code === where.code) ?? null));

    it('can be bought: priced from its record, filed under the closest built-in plan', async () => {
      prismaMock.subscriptionPlan = { findUnique: byCode([custom]) };
      prismaMock.subscription.findFirst.mockResolvedValue(null);
      const q = await service.quote('tenant-100', 'growth', 'MONTHLY', now);
      expect(q).toMatchObject({ plan: 'GROWTH', planName: 'Growth', type: 'NEW', baseAmount: 9999, employeeLimit: 15 });
    });

    it('is ranked by price: from Professional it is an upgrade, from Enterprise a later switch', async () => {
      prismaMock.subscriptionPlan = { findUnique: byCode([custom]) };
      const pro = { plan: 'PROFESSIONAL', amount: 6999, taxAmount: 0, billingCycle: 'MONTHLY', startsAt: new Date('2026-12-20T00:00:00Z'), endsAt: new Date('2027-01-20T00:00:00Z') };
      prismaMock.subscription.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(pro).mockResolvedValueOnce(null);
      expect((await service.quote('tenant-100', 'GROWTH', 'ANNUAL', now)).type).toBe('UPGRADE');
      const ent = { ...pro, plan: 'ENTERPRISE' };
      prismaMock.subscription.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(ent).mockResolvedValueOnce(null);
      expect((await service.quote('tenant-100', 'GROWTH', 'ANNUAL', now)).type).toBe('DOWNGRADE');
      // Already on the custom plan: renewal
      const own = { ...pro, plan: 'PROFESSIONAL', planCode: 'GROWTH' };
      prismaMock.subscription.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(own).mockResolvedValueOnce(null);
      expect((await service.quote('tenant-100', 'GROWTH', 'ANNUAL', now)).type).toBe('RENEWAL');
    });

    it('a plan that is not on sale cannot be bought', async () => {
      prismaMock.subscriptionPlan = { findUnique: byCode([{ ...custom, status: 'ARCHIVED' }]) };
      await expect(service.quote('tenant-100', 'GROWTH', 'MONTHLY', now)).rejects.toThrow(/not available/);
      await expect(service.quote('tenant-100', 'NOPE', 'MONTHLY', now)).rejects.toThrow(/not available/);
    });

    it('the order stores the custom code next to the built-in plan', async () => {
      prismaMock.subscriptionPlan = { findUnique: byCode([custom]) };
      prismaMock.subscription.findFirst.mockResolvedValue(null);
      prismaMock.tenant.findUnique.mockResolvedValue(validTenant);
      prismaMock.user.findUnique.mockResolvedValue(validUser);
      mockOrdersCreate.mockResolvedValue({ id: 'order_growth_1' });
      const res = await service.createOrder('admin-user-1', 'tenant-100', { plan: 'GROWTH', billingCycle: 'MONTHLY', agreedToTerms: true } as any);
      expect(res.plan).toBe('GROWTH');
      const sub = prismaMock.subscription.create.mock.calls[0][0].data;
      expect(sub).toMatchObject({ plan: 'PROFESSIONAL', planCode: 'GROWTH' });
      expect(prismaMock.paymentTransaction.create.mock.calls[0][0].data).toMatchObject({ plan: 'PROFESSIONAL', planCode: 'GROWTH' });
    });
  });

  describe('super admin: all payments', () => {
    const row = (over: any) => ({
      id: 'tx-' + over.status,
      createdAt: new Date('2026-12-04T10:00:00Z'),
      tenant: { id: 't1', name: 'Acme', slug: 'acme' },
      user: { fullName: 'Asha', email: 'asha@acme.com' },
      plan: 'PROFESSIONAL',
      planCode: null,
      billingCycle: 'ANNUAL',
      amount: 79282,
      rawGatewayResponse: { baseAmount: 67188, gstAmount: 12094, change: { type: 'NEW' }, ip: '1.2.3.4' },
      orderId: 'order_1',
      paymentId: null,
      errorMessage: null,
      ...over,
    });

    it('lists payments in plain words, with totals that ignore the status filter', async () => {
      prismaMock.paymentTransaction.findMany = jest.fn().mockResolvedValue([
        row({ status: 'CAPTURED', paymentId: 'pay_1' }),
        row({ status: 'FAILED', errorMessage: 'Card declined' }),
        row({ status: 'CREATED' }),
      ]);
      prismaMock.paymentTransaction.count = jest.fn().mockResolvedValue(3);
      prismaMock.paymentTransaction.groupBy = jest.fn().mockResolvedValue([
        { status: 'CAPTURED', _count: { _all: 2 }, _sum: { amount: 100000 } },
        { status: 'FAILED', _count: { _all: 1 }, _sum: { amount: 3539 } },
        { status: 'CREATED', _count: { _all: 4 }, _sum: { amount: 50000 } },
      ]);
      const res = await service.adminListTransactions({ status: 'paid', search: 'acme' });
      expect(res.summary).toMatchObject({ collected: 100000, paid: 2, failed: 1, notFinished: 4 });
      expect(res.items.map((i: any) => i.status)).toEqual(['PAID', 'FAILED', 'NOT_FINISHED']);
      expect(res.items[1]!.failureReason).toBe('Card declined');
      expect(res.items[0]).toMatchObject({ planName: 'Professional', change: 'NEW', baseAmount: 67188 });
      expect((res.items[0] as any).ip).toBeUndefined(); // gateway details are not passed on
      const where = prismaMock.paymentTransaction.findMany.mock.calls[0][0].where;
      expect(where.status).toEqual({ in: ['CAPTURED'] });
      expect(prismaMock.paymentTransaction.groupBy.mock.calls[0][0].where.status).toBeUndefined();
    });
  });

  it('a paid future plan switches on once the current plan has ended', async () => {
    const { activateDueSubscriptions } = await import('../src/core/billing/plan-schedule');
    prismaMock.subscription.findFirst.mockResolvedValueOnce({ id: 'sub-next', plan: 'STARTER', startsAt: new Date(Date.now() - 1000), endsAt: new Date(Date.now() + 86400000) });
    expect(await activateDueSubscriptions(prismaMock, 'tenant-100')).toBe(true);
    expect(prismaMock.subscription.update).toHaveBeenCalledWith({ where: { id: 'sub-next' }, data: { status: 'ACTIVE' } });
    expect(prismaMock.tenantPolicy.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ maxUsersQuota: 5 }) }));
    prismaMock.subscription.findFirst.mockResolvedValueOnce(null);
    expect(await activateDueSubscriptions(prismaMock, 'tenant-100')).toBe(false);
  });

  it('11. a late webhook for an already verified payment does not activate it again', async () => {
    process.env.RAZORPAY_WEBHOOK_SECRET = 'whsec_test';
    const entitlements = { invalidate: jest.fn() };
    prismaMock.webhookEvent = { findUnique: jest.fn().mockResolvedValue(null), create: jest.fn() };
    prismaMock.paymentTransaction.findFirst = jest.fn().mockResolvedValue({ id: 'tx-1', tenantId: 'tenant-100', status: 'CAPTURED', plan: 'ENTERPRISE' });
    const svc = new PaymentsService(prismaMock as unknown as PrismaService, entitlements as any);
    const body = Buffer.from(JSON.stringify({ id: 'evt_1', event: 'order.paid', payload: { order: { entity: { id: 'order_1' } } } }));
    const sig = crypto.createHmac('sha256', 'whsec_test').update(body).digest('hex');

    const r = await svc.processWebhook(body, sig);

    expect(r.message).toBe('Payment already processed');
    expect(prismaMock.$transaction).not.toHaveBeenCalled();
    expect(prismaMock.webhookEvent.create).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: 'IGNORED_ALREADY_CAPTURED' }) }));
    delete process.env.RAZORPAY_WEBHOOK_SECRET;
  });
});
