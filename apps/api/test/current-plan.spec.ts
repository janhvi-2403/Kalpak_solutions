import { currentPlanOf } from '../src/modules/tenants/tenants.service';

describe('currentPlanOf: the plan a company is really on', () => {
  const now = new Date('2027-01-01T00:00:00Z');
  const future = new Date('2027-06-01T00:00:00Z');
  const past = new Date('2026-12-01T00:00:00Z');

  it('paid and running plan wins', () => {
    const r = currentPlanOf({ status: 'ACTIVE', settings: { selectedPlan: 'STARTER' }, subscriptions: [{ plan: 'ENTERPRISE', status: 'ACTIVE', endsAt: future }] }, now);
    expect(r).toMatchObject({ plan: 'ENTERPRISE', state: 'PAID' });
  });

  it('ignores an ended plan still marked active, and reports it as expired', () => {
    const r = currentPlanOf({ status: 'ACTIVE', settings: {}, subscriptions: [{ plan: 'PROFESSIONAL', status: 'ACTIVE', endsAt: past }] }, now);
    expect(r).toMatchObject({ plan: 'PROFESSIONAL', state: 'EXPIRED' });
  });

  it('trial company: the plan chosen at sign-up', () => {
    expect(currentPlanOf({ status: 'TRIAL', settings: { selectedPlan: 'professional' }, subscriptions: [] }, now)).toMatchObject({
      plan: 'PROFESSIONAL',
      state: 'TRIAL',
    });
  });

  it('no paid plan at all → Starter', () => {
    expect(currentPlanOf({ status: 'ACTIVE', settings: {}, subscriptions: [] }, now)).toMatchObject({ plan: 'STARTER', state: 'NONE' });
  });
});
