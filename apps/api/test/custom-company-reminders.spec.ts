import { billingReminderFor } from '../src/modules/payments/billing-reminders.service';
import { isCustomPlanCode, planLabel, tierFor } from '../src/core/billing/plan-catalog';

describe('custom companies (set up by Kalpak)', () => {
  const now = new Date('2027-01-01T06:00:00Z');
  const base = { trialEndsAt: null, graceEndsAt: null, trialDenied: null };

  it('are told to contact Kalpak, not to buy a plan, before access ends', () => {
    const r = billingReminderFor(
      { ...base, access: 'FULL', source: 'SUBSCRIPTION', custom: true },
      { endsAt: new Date('2027-01-05T18:29:59Z'), renewed: false, everPaid: true },
      now,
    );
    expect(r?.key).toMatch(/^custom-7:/);
    expect(r?.message).toMatch(/Contact Kalpak/);
    expect(r?.message).not.toMatch(/Subscription/);
  });

  it('are told when paused', () => {
    const r = billingReminderFor(
      { ...base, access: 'BLOCKED', source: 'EXPIRED', custom: true },
      { endsAt: new Date('2026-12-20T18:29:59Z'), renewed: false, everPaid: true },
      now,
    );
    expect(r?.key).toMatch(/^custom-paused:/);
  });

  it('keep their own private setup code, shown as "Custom"', () => {
    expect(isCustomPlanCode('CUSTOM-ABC')).toBe(true);
    expect(isCustomPlanCode('PROFESSIONAL')).toBe(false);
    expect(planLabel('CUSTOM-ABC')).toBe('Custom');
    expect(tierFor('CUSTOM-ABC', 0)).toBe('ENTERPRISE');
  });
});
