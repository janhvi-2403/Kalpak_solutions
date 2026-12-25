import {
  adjustLimit,
  applyLimitAdjustments,
  effectiveUserQuota,
  readLimitAdjustments,
} from '../src/core/entitlements/limit-adjustments';

describe('Super Admin extra (or fewer) limits for one company', () => {
  const enterprise = { maxUsers: 75, maxDepartments: null, maxTicketsMonthly: null, aiCallsMonthly: 5000 };

  it('adds to and takes from the plan limit', () => {
    expect(applyLimitAdjustments(enterprise, { maxUsers: 10, aiCallsMonthly: -1000 })).toEqual({
      maxUsers: 85,
      maxDepartments: null,
      maxTicketsMonthly: null,
      aiCallsMonthly: 4000,
    });
  });

  it('can remove a limit, keeps unlimited unlimited, and never goes below the floor', () => {
    expect(adjustLimit('maxUsers', 25, 'UNLIMITED')).toBeNull();
    expect(adjustLimit('maxDepartments', null, -5)).toBeNull();
    expect(adjustLimit('maxUsers', 5, -50)).toBe(1);
    expect(adjustLimit('aiCallsMonthly', 0, 500)).toBe(500);
    expect(adjustLimit('aiCallsMonthly', 500, -900)).toBe(0);
  });

  it('ignores unknown limits and bad values', () => {
    expect(readLimitAdjustments({ maxUsers: '10', storage: 5, maxDepartments: 1.5, maxTicketsMonthly: 0, aiCallsMonthly: 'UNLIMITED' })).toEqual({
      maxUsers: 10,
      aiCallsMonthly: 'UNLIMITED',
    });
    expect(readLimitAdjustments(null)).toEqual({});
  });

  it('applies the change to the stored staff quota (9999 = unlimited)', () => {
    expect(effectiveUserQuota({ maxUsersQuota: 75, limitAdjustments: { maxUsers: 10 } })).toBe(85);
    expect(effectiveUserQuota({ maxUsersQuota: 25, limitAdjustments: { maxUsers: 'UNLIMITED' } })).toBe(9999);
    expect(effectiveUserQuota({ maxUsersQuota: 9999, limitAdjustments: { maxUsers: -5 } })).toBe(9999);
    expect(effectiveUserQuota(null, 5)).toBe(5);
  });
});
