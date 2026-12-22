/**
 * The three built-in Kalpak plans: the single source for the API (first-time plan records),
 * the home page, the plans/checkout pages and the super admin's plan editor.
 *
 * Only list features that Kalpak actually has. Which plan includes a switchable feature is
 * decided in apps/api/src/core/entitlements/features.ts (keep the two in step).
 */
import type { PlanDefinition, PlanFeatures } from './payment';

/** Names for the plan feature switches (super admin plan editor). */
export const PLAN_FEATURE_LABELS: Record<string, string> = {
  ticketManagement: 'Tickets and service calls',
  customerPortal: 'Customer portal',
  manualAssignment: 'Manual assignment by department heads',
  emailNotifications: 'E-mail notifications',
  pushNotifications: 'In-app notifications',
  basicReports: 'Basic dashboard and reports',
  autoAssignment: 'Automatic and Hybrid ticket assignment',
  workloadBalancing: 'Workload balancing',
  employeeOnBehalf: 'Employees raise tickets for customers',
  ticketAgingAlerts: 'Overdue escalation to heads and admins',
  advancedReports: 'Advanced reports',
  bulkImport: 'Bulk import of customers',
  bulkImportExport: 'Bulk export',
  chatbot: 'Customer chatbot (answers from your FAQ)',
  aiChatbot: 'AI answers in the chatbot',
  aiRouting: 'AI ticket routing (Indian languages, unclear tickets)',
  whatsappNotifications: 'WhatsApp notifications',
  customSla: 'Custom deadlines and escalation rules',
};

const features = (on: string[]): PlanFeatures => {
  const always = ['ticketManagement', 'customerPortal', 'manualAssignment', 'emailNotifications', 'pushNotifications', 'basicReports'];
  return Object.fromEntries(Object.keys(PLAN_FEATURE_LABELS).map((k) => [k, always.includes(k) || on.includes(k)])) as PlanFeatures;
};

/** In Starter and every plan above it. */
const STARTER_FEATURES = ['bulkImport', 'chatbot'];

const PROFESSIONAL_FEATURES = [
  ...STARTER_FEATURES,
  'autoAssignment',
  'workloadBalancing',
  'employeeOnBehalf',
  'ticketAgingAlerts',
  'advancedReports',
  'bulkImportExport',
  'aiChatbot',
  'aiRouting',
];

export const CANONICAL_PLANS: PlanDefinition[] = [
  {
    id: 'STARTER',
    code: 'STARTER',
    name: 'Starter',
    badge: 'Starter → Manage',
    description: 'Manage service calls, customer history and your support team from one place.',
    monthlyPrice: 2999,
    annualMonthlyPrice: 2399,
    annualTotalPrice: 28788,
    discountPercent: 20,
    currency: 'INR',
    billingIntervals: ['MONTHLY', 'ANNUAL'],
    trialDays: 0,
    isFreeTrialAllowed: false,
    effectiveDate: 'Immediate',
    status: 'ACTIVE',
    isRecommended: false,
    displayOrder: 1,
    limits: {
      maxUsers: 5,
      maxDepartments: 2,
      maxTicketsMonthly: 'Unlimited',
      storageGb: 5,
      maxIntegrations: 0,
      aiCallsMonthly: 0,
    },
    features: features(STARTER_FEATURES),
    highlights: [
      'Up to 5 staff members, 2 departments',
      'Unlimited customers and customer-portal users',
      'Unlimited tickets from the customer portal and e-mail',
      'Manual assignment by department heads',
      'Customer, machine and product records, with bulk import',
      'Deadline (SLA) tracking, with an e-mail to admins when a ticket is overdue',
      'Customer chatbot answering from your FAQ',
      'E-mail and in-app notifications',
      'Basic dashboard and reports',
      'Two-factor login and audit log',
    ],
  },
  {
    id: 'PROFESSIONAL',
    code: 'PROFESSIONAL',
    name: 'Professional',
    badge: 'Professional → Automate',
    description: 'Automatic and Hybrid ticket assignment, escalations and a customer chatbot with built-in AI.',
    monthlyPrice: 6999,
    annualMonthlyPrice: 5599,
    annualTotalPrice: 67188,
    discountPercent: 20,
    currency: 'INR',
    billingIntervals: ['MONTHLY', 'ANNUAL'],
    trialDays: 14,
    isFreeTrialAllowed: true,
    effectiveDate: 'Immediate',
    status: 'ACTIVE',
    isRecommended: true,
    displayOrder: 2,
    limits: {
      maxUsers: 25,
      maxDepartments: 5,
      maxTicketsMonthly: 'Unlimited',
      storageGb: 25,
      maxIntegrations: 5,
      aiCallsMonthly: 1000,
    },
    features: features(PROFESSIONAL_FEATURES),
    highlights: [
      'Everything in Starter',
      'Up to 25 staff members, 5 departments',
      'Automatic and Hybrid assignment (department, skill, workload)',
      'AI answers in the customer chatbot',
      'AI routing for unclear and Indian-language tickets',
      '1,000 AI calls a month included',
      'Overdue escalation to heads and admins',
      'Employees raise tickets for customers',
      'Advanced reports and bulk export',
    ],
  },
  {
    id: 'ENTERPRISE',
    code: 'ENTERPRISE',
    name: 'Enterprise',
    badge: 'Enterprise → Scale',
    description: 'For larger service organisations: up to 75 staff, no department limit, WhatsApp alerts and your own escalation rules.',
    monthlyPrice: 14999,
    annualMonthlyPrice: 11999,
    annualTotalPrice: 143988,
    discountPercent: 20,
    currency: 'INR',
    billingIntervals: ['MONTHLY', 'ANNUAL'],
    trialDays: 14,
    isFreeTrialAllowed: true,
    effectiveDate: 'Immediate',
    status: 'ACTIVE',
    isRecommended: false,
    displayOrder: 3,
    limits: {
      maxUsers: 75,
      maxDepartments: 'Unlimited',
      maxTicketsMonthly: 'Unlimited',
      storageGb: 'Unlimited',
      maxIntegrations: 'Unlimited',
      aiCallsMonthly: 5000,
    },
    features: features([...PROFESSIONAL_FEATURES, 'whatsappNotifications', 'customSla']),
    highlights: [
      'Everything in Professional',
      'Up to 75 staff members, unlimited departments',
      'WhatsApp notifications',
      'Custom deadlines and escalation rules',
      '5,000 AI calls a month included',
    ],
  },
];
