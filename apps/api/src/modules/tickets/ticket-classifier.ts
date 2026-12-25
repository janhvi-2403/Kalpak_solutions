/**
 * Picks the department and priority for a new ticket from what the customer wrote. One
 * classifier for every channel (email, portal, chat, staff, bot), so all tickets are sorted the
 * same way. Pure function: callers load the company's departments and products.
 *
 * Department, first match wins:
 *   1. the ticket's product (or the customer's machine) belongs to a department
 *   2. the text names one of the company's products (name or model number)
 *   3. the company's own keywords for each department (most matches wins)
 *   4. a department's name appears in the text
 *   5. built-in keywords, mapped to departments with a matching code
 *   6. none → the caller uses the company's default department
 *
 * All matching is on whole words/phrases ("fire" does not match "firewall", "IT" does not match
 * "with").
 */

export type Priority = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';

export interface RoutingDepartment {
  id: string;
  name: string;
  code: string;
  routingKeywords: string[];
}

export interface RoutingProduct {
  id: string;
  name: string;
  modelNumber: string;
  departmentId: string | null;
}

export interface ClassifyInput {
  title: string;
  description?: string | null;
  /** Product chosen on the ticket, or the product of the customer's machine */
  productId?: string | null;
}

export interface Classification {
  departmentId: string | null;
  departmentName: string | null;
  /** Why this department (shown to staff in an internal note) */
  reason: string | null;
  matched: string[];
  priority: Priority;
  priorityReason: string | null;
  /** Built-in category label (for reports), when a built-in rule matched */
  category: string | null;
  /** Which check picked the department (null = nothing matched) */
  method: RoutingMethod | null;
  /** How sure the department is, 0-100 (see ROUTING_CONFIDENCE); 0 when nothing matched */
  confidence: number;
}

export type RoutingMethod = 'PRODUCT' | 'MODEL' | 'KEYWORDS' | 'KEYWORD' | 'NAME' | 'BUILT_IN' | 'DEFAULT' | 'STAFF' | 'AI';

/**
 * How sure each kind of evidence makes us about the department (hybrid assignment uses this).
 * Structured evidence (the machine's product) beats text; several company keywords beat one.
 */
export const ROUTING_CONFIDENCE: Record<RoutingMethod, number> = {
  STAFF: 100, // a person chose the department
  PRODUCT: 95,
  MODEL: 90,
  KEYWORDS: 80,
  KEYWORD: 65,
  NAME: 60,
  AI: 55, // capped: an AI suggestion alone never clears the default hybrid threshold
  BUILT_IN: 40,
  DEFAULT: 10,
};

export const ROUTING_METHOD_LABEL: Record<RoutingMethod, string> = {
  STAFF: 'chosen by a person',
  PRODUCT: 'product of the machine',
  MODEL: 'product named in the text',
  KEYWORDS: 'several department keywords',
  KEYWORD: 'one department keyword',
  NAME: 'department named in the text',
  AI: 'AI suggestion',
  BUILT_IN: 'general built-in words',
  DEFAULT: 'default department (nothing matched)',
};

const BUILT_IN_RULES: Array<{ category: string; keywords: string[]; codes: string[] }> = [
  {
    category: 'Information Technology & Networks',
    keywords: ['wifi', 'wi-fi', 'laptop', 'computer', 'network', 'internet', 'email', 'password', 'login', 'vpn', 'router', 'firewall', 'printer', 'server', 'software', 'monitor', 'slow connection', 'cannot connect'],
    codes: ['IT', 'TECH', 'NET', 'INFRA'],
  },
  {
    category: 'Electrical & Automation',
    keywords: ['electrical', 'power', 'circuit', 'voltage', 'sensor', 'plc', 'vfd', 'drive', 'tripping', 'short circuit', 'transformer', 'breaker', 'fuse', 'wiring', 'panel', 'automation'],
    codes: ['ELEC', 'AUTO', 'ELECTRICAL'],
  },
  {
    category: 'Mechanical & Hydraulics',
    keywords: ['mechanical', 'machine', 'spindle', 'bearing', 'gearbox', 'hydraulic', 'pneumatic', 'oil', 'pump', 'conveyor', 'noise', 'vibration', 'leakage', 'leak', 'seizure', 'jam', 'motor'],
    codes: ['MECH', 'MAINT', 'HYDR'],
  },
  {
    category: 'Finance & Billing',
    keywords: ['invoice', 'billing', 'payment', 'receipt', 'charge', 'tax', 'gst', 'refund', 'pricing', 'bank'],
    codes: ['FIN', 'BILLING', 'ACCOUNTS'],
  },
  {
    category: 'Human Resources',
    keywords: ['salary', 'payroll', 'leave', 'attendance', 'hiring', 'benefits', 'bonus'],
    codes: ['HR', 'PEOPLE'],
  },
];

const CRITICAL_WORDS = ['critical', 'emergency', 'smoke', 'fire', 'explosion', 'outage', 'halted', 'production stopped', 'production down', 'factory stopped', 'plant stopped', 'line stopped', 'severe', 'catastrophic', 'safety hazard', 'injury', 'shock'];
const HIGH_WORDS = ['not working', 'stopped working', 'cannot connect', 'down', 'failed', 'failure', 'urgent', 'asap', 'immediately', 'broken', 'blocked', 'error code', 'offline', 'damaged', 'dead'];
const LOW_WORDS = ['question', 'inquiry', 'enquiry', 'clarification', 'how to', 'how do i', 'request for information', 'feedback', 'suggestion'];

const normalize = (text: string) =>
  ` ${text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()} `;

/** Whole-word / whole-phrase match on normalised text. */
export function containsTerm(normalizedText: string, term: string): boolean {
  const t = normalize(term).trim();
  if (t.length < 2) return false;
  return normalizedText.includes(` ${t} `);
}

/** A company's own urgency words, set by its admin in Settings (added to the built-in words). */
export interface PriorityWords {
  critical?: string[];
  high?: string[];
  low?: string[];
}

/**
 * Priority from urgency words. The company's own words are checked first (so "printer down"
 * can be made LOW even though "down" is a built-in HIGH word), then the built-in words.
 * Within each list, Critical beats High beats Low. No word = MEDIUM, reason null.
 */
export function detectPriority(text: string, companyWords?: PriorityWords | null): { priority: Priority; reason: string | null } {
  const n = normalize(text);
  const levels: { priority: Priority; words: string[] }[][] = [
    [
      { priority: 'CRITICAL', words: companyWords?.critical ?? [] },
      { priority: 'HIGH', words: companyWords?.high ?? [] },
      { priority: 'LOW', words: companyWords?.low ?? [] },
    ],
    [
      { priority: 'CRITICAL', words: CRITICAL_WORDS },
      { priority: 'HIGH', words: HIGH_WORDS },
      { priority: 'LOW', words: LOW_WORDS },
    ],
  ];
  for (const level of levels) {
    for (const { priority, words } of level) {
      const hit = words.find((w) => containsTerm(n, w));
      if (hit) return { priority, reason: `"${hit}"` };
    }
  }
  return { priority: 'MEDIUM', reason: null };
}

export function classifyTicket(
  input: ClassifyInput,
  departments: RoutingDepartment[],
  products: RoutingProduct[],
  priorityWords?: PriorityWords | null,
): Classification {
  const text = `${input.title ?? ''} ${input.description ?? ''}`;
  const n = normalize(text);
  const byId = new Map(departments.map((d) => [d.id, d]));
  const { priority, reason: priorityReason } = detectPriority(text, priorityWords);
  const result = (
    dept: RoutingDepartment | undefined,
    reason: string,
    matched: string[],
    category: string | null = null,
    method: RoutingMethod | null = null,
  ): Classification => ({
    departmentId: dept?.id ?? null,
    departmentName: dept?.name ?? null,
    reason: dept ? reason : null,
    matched,
    priority,
    priorityReason,
    category,
    method: dept ? method : null,
    confidence: dept && method ? ROUTING_CONFIDENCE[method] : 0,
  });

  // 1. Product on the ticket
  if (input.productId) {
    const product = products.find((p) => p.id === input.productId);
    const dept = product?.departmentId ? byId.get(product.departmentId) : undefined;
    if (product && dept) return result(dept, `product "${product.name}" belongs to ${dept.name}`, [product.name], null, 'PRODUCT');
  }

  // 2. Product named in the text
  for (const p of products) {
    if (!p.departmentId || !byId.has(p.departmentId)) continue;
    const hit = [p.modelNumber, p.name].find((term) => term && term.trim().length >= 3 && containsTerm(n, term));
    if (hit) {
      const dept = byId.get(p.departmentId)!;
      return result(dept, `mentions product "${hit}" (${dept.name})`, [hit], null, 'MODEL');
    }
  }

  // 3. Company keywords per department
  let best: { dept: RoutingDepartment; hits: string[] } | null = null;
  for (const d of departments) {
    const hits = (d.routingKeywords ?? []).filter((k) => containsTerm(n, k));
    if (hits.length > 0 && (!best || hits.length > best.hits.length)) best = { dept: d, hits };
  }
  if (best) return result(best.dept, `matched ${best.dept.name} keywords: ${best.hits.join(', ')}`, best.hits, null, best.hits.length >= 2 ? 'KEYWORDS' : 'KEYWORD');

  // 4. Department name in the text
  const named = departments.find((d) => d.name.trim().length >= 3 && containsTerm(n, d.name));
  if (named) return result(named, `mentions "${named.name}"`, [named.name], null, 'NAME');

  // 5. Built-in keywords → department with a matching code
  let bestRule: { rule: (typeof BUILT_IN_RULES)[number]; hits: string[] } | null = null;
  for (const rule of BUILT_IN_RULES) {
    const hits = rule.keywords.filter((k) => containsTerm(n, k));
    if (hits.length > 0 && (!bestRule || hits.length > bestRule.hits.length)) bestRule = { rule, hits };
  }
  if (bestRule) {
    const dept = departments.find((d) => bestRule!.rule.codes.includes(d.code.trim().toUpperCase()));
    if (dept) return result(dept, `matched ${bestRule.rule.category}: ${bestRule.hits.join(', ')}`, bestRule.hits, bestRule.rule.category, 'BUILT_IN');
    return { ...result(undefined, '', bestRule.hits, bestRule.rule.category) };
  }

  // 6. Nothing matched
  return result(undefined, '', []);
}

export interface DepartmentCandidate {
  departmentId: string;
  departmentName: string;
  method: RoutingMethod;
  confidence: number;
  reason: string;
}

/**
 * Every department with any evidence for this ticket, strongest first (used to suggest other
 * departments to the head). Same evidence and confidence as classifyTicket.
 */
export function rankDepartments(
  input: ClassifyInput,
  departments: RoutingDepartment[],
  products: RoutingProduct[],
): DepartmentCandidate[] {
  const n = normalize(`${input.title ?? ''} ${input.description ?? ''}`);
  const best = new Map<string, DepartmentCandidate>();
  const offer = (dept: RoutingDepartment | undefined, method: RoutingMethod, reason: string) => {
    if (!dept) return;
    const confidence = ROUTING_CONFIDENCE[method];
    const cur = best.get(dept.id);
    if (!cur || confidence > cur.confidence) best.set(dept.id, { departmentId: dept.id, departmentName: dept.name, method, confidence, reason });
  };
  const byId = new Map(departments.map((d) => [d.id, d]));

  if (input.productId) {
    const product = products.find((p) => p.id === input.productId);
    if (product?.departmentId) offer(byId.get(product.departmentId), 'PRODUCT', `product "${product.name}" belongs here`);
  }
  for (const p of products) {
    if (!p.departmentId) continue;
    const hit = [p.modelNumber, p.name].find((term) => term && term.trim().length >= 3 && containsTerm(n, term));
    if (hit) offer(byId.get(p.departmentId), 'MODEL', `mentions product "${hit}"`);
  }
  for (const d of departments) {
    const hits = (d.routingKeywords ?? []).filter((k) => containsTerm(n, k));
    if (hits.length > 0) offer(d, hits.length >= 2 ? 'KEYWORDS' : 'KEYWORD', `keywords: ${hits.join(', ')}`);
    if (d.name.trim().length >= 3 && containsTerm(n, d.name)) offer(d, 'NAME', `mentions "${d.name}"`);
  }
  for (const rule of BUILT_IN_RULES) {
    const hits = rule.keywords.filter((k) => containsTerm(n, k));
    if (hits.length === 0) continue;
    for (const d of departments.filter((x) => rule.codes.includes(x.code.trim().toUpperCase()))) {
      offer(d, 'BUILT_IN', `${rule.category}: ${hits.join(', ')}`);
    }
  }
  return [...best.values()].sort((a, b) => b.confidence - a.confidence);
}

/** Loads what the classifier needs for one company (active departments, products, urgency words). */
export async function loadRoutingData(
  prisma: {
    department: { findMany: (args: any) => Promise<any[]> };
    product?: { findMany: (args: any) => Promise<any[]> };
    tenantPolicy?: { findUnique: (args: any) => Promise<any> };
  },
  tenantId: string,
): Promise<{ departments: RoutingDepartment[]; products: RoutingProduct[]; priorityWords: PriorityWords }> {
  const [departments, products, policy] = await Promise.all([
    prisma.department.findMany({
      where: { tenantId, isActive: true, deletedAt: null },
      select: { id: true, name: true, code: true, routingKeywords: true },
    }),
    prisma.product?.findMany
      ? prisma.product.findMany({
          where: { tenantId, deletedAt: null, departmentId: { not: null } },
          select: { id: true, name: true, modelNumber: true, departmentId: true },
          take: 2000,
        })
      : Promise.resolve([]),
    prisma.tenantPolicy?.findUnique
      ? prisma.tenantPolicy
          .findUnique({
            where: { tenantId },
            select: { priorityWordsCritical: true, priorityWordsHigh: true, priorityWordsLow: true },
          })
          .catch(() => null)
      : Promise.resolve(null),
  ]);
  return {
    departments: (departments ?? []).map((d) => ({ ...d, routingKeywords: d.routingKeywords ?? [] })),
    products: products ?? [],
    priorityWords: {
      critical: policy?.priorityWordsCritical ?? [],
      high: policy?.priorityWordsHigh ?? [],
      low: policy?.priorityWordsLow ?? [],
    },
  };
}
