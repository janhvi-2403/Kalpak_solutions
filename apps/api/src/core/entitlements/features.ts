/**
 * Features a plan can switch on or off, with the lowest plan that includes each one by default.
 * The plan records in the database (subscription_plans.features) can change these per plan, and
 * the platform super admin can override them per company.
 */
export type PlanCode = 'STARTER' | 'PROFESSIONAL' | 'ENTERPRISE';

export const PLAN_ORDER: PlanCode[] = ['STARTER', 'PROFESSIONAL', 'ENTERPRISE'];

export const PLAN_NAMES: Record<PlanCode, string> = {
  STARTER: 'Starter',
  PROFESSIONAL: 'Professional',
  ENTERPRISE: 'Enterprise',
};

export interface FeatureInfo {
  label: string;
  /** Lowest plan that includes it by default */
  minPlan: PlanCode;
}

export const FEATURES = {
  autoAssignment: { label: 'Automatic ticket assignment', minPlan: 'PROFESSIONAL' },
  workloadBalancing: { label: 'Workload balancing', minPlan: 'PROFESSIONAL' },
  employeeOnBehalf: { label: 'Employees raise tickets for customers', minPlan: 'PROFESSIONAL' },
  ticketAgingAlerts: { label: 'Overdue escalation to heads and admins', minPlan: 'PROFESSIONAL' },
  whatsappNotifications: { label: 'WhatsApp notifications', minPlan: 'ENTERPRISE' },
  advancedReports: { label: 'Advanced reports', minPlan: 'PROFESSIONAL' },
  customSla: { label: 'Custom deadlines and escalation rules', minPlan: 'ENTERPRISE' },
  bulkImport: { label: 'Bulk import of customers', minPlan: 'STARTER' },
  // Key kept from when import and export were one switch, so saved per-company settings still apply
  bulkImportExport: { label: 'Bulk export', minPlan: 'PROFESSIONAL' },
  chatbot: { label: 'Customer chatbot (answers from your FAQ)', minPlan: 'STARTER' },
  aiChatbot: { label: 'AI answers in the chatbot', minPlan: 'PROFESSIONAL' },
  aiRouting: { label: 'AI ticket routing (Indian languages, unclear tickets)', minPlan: 'PROFESSIONAL' },
} satisfies Record<string, FeatureInfo>;

export type FeatureKey = keyof typeof FEATURES;
export const FEATURE_KEYS = Object.keys(FEATURES) as FeatureKey[];

export function isFeatureKey(key: string): key is FeatureKey {
  return Object.prototype.hasOwnProperty.call(FEATURES, key);
}

/** Built-in default for a plan (used when the plan record does not mention the feature). */
export function defaultFeatureFor(plan: PlanCode, feature: FeatureKey): boolean {
  return PLAN_ORDER.indexOf(plan) >= PLAN_ORDER.indexOf(FEATURES[feature].minPlan);
}

export function upgradeMessage(feature: FeatureKey): string {
  const info = FEATURES[feature];
  return `${info.label} is available on the ${PLAN_NAMES[info.minPlan]} plan and above. Upgrade under Subscription to use it.`;
}
