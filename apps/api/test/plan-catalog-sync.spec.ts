import { CANONICAL_PLANS, PLAN_FEATURE_LABELS } from '@kalpak/types';
import { FEATURE_KEYS, defaultFeatureFor, PlanCode } from '../src/core/entitlements/features';
import { AI_CALLS_MONTHLY_DEFAULT } from '../src/core/billing/plan-catalog';

// The plans shown on the home page, plans page and super admin editor must match what the API enforces.
describe('built-in plans match the feature rules', () => {
  for (const plan of CANONICAL_PLANS) {
    const code = plan.code as PlanCode;
    it(`${code}: every feature switch matches the lowest plan that includes it`, () => {
      for (const key of FEATURE_KEYS) {
        expect({ key, on: plan.features[key] }).toEqual({ key, on: defaultFeatureFor(code, key) });
      }
    });
    it(`${code}: AI allowance matches the built-in default`, () => {
      expect(plan.limits.aiCallsMonthly).toBe(AI_CALLS_MONTHLY_DEFAULT[code]);
    });
  }

  it('every switchable feature has a label in the plan editor', () => {
    for (const key of FEATURE_KEYS) expect(PLAN_FEATURE_LABELS[key]).toBeTruthy();
  });
});
