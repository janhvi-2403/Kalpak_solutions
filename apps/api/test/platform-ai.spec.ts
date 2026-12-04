import {
  AiUnavailableError,
  PlatformAiService,
  PLATFORM_GEMINI_MODELS,
  usageDay,
  usageMonthReset,
  usageMonthStart,
} from '../src/core/ai/platform-ai.service';
import { aiLimit } from '../src/core/billing/plan-catalog';

interface BuildOpts {
  key?: string;
  settings?: any;
  usedToday?: number;
  /** Plan's monthly allowance (null = unlimited) */
  allowance?: number | null;
  /** Super admin's custom allowance for the company */
  custom?: number | null;
  usedThisMonth?: number;
}

function build(opts: BuildOpts = {}) {
  let used = opts.usedToday ?? 0;
  const prisma: any = {
    platformSetting: {
      findUnique: jest.fn().mockResolvedValue(opts.settings ? { value: opts.settings } : null),
      upsert: jest.fn(),
    },
    chatbotSettings: { findUnique: jest.fn().mockResolvedValue(null) },
    tenantPolicy: {
      findUnique: jest.fn().mockResolvedValue({ aiMonthlyAllowance: opts.custom ?? null }),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn(),
    },
    tenant: { findMany: jest.fn().mockResolvedValue([{ id: 't1', name: 'Acme' }]) },
    tenantMembership: { findMany: jest.fn().mockResolvedValue([{ userId: 'admin1' }]) },
    aiUsageAlert: { create: jest.fn().mockResolvedValue({}) },
    aiUsage: {
      upsert: jest.fn(async ({ update }: any) => {
        if (update.routingCalls || update.chatbotCalls) used++;
        return { routingCalls: used, chatbotCalls: 0 };
      }),
      aggregate: jest.fn().mockResolvedValue({ _sum: { routingCalls: opts.usedThisMonth ?? 0, chatbotCalls: 0 } }),
      findUnique: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      groupBy: jest.fn().mockResolvedValue([]),
    },
  };
  const entitlements: any = {
    get: jest.fn().mockResolvedValue({
      planName: 'Professional',
      limits: { aiCallsMonthly: opts.allowance === undefined ? 1000 : opts.allowance },
    }),
  };
  const notifications = { createNotification: jest.fn().mockResolvedValue({}), emailStaff: jest.fn().mockResolvedValue(undefined) };
  const moduleRef: any = { get: jest.fn().mockReturnValue(notifications) };
  const svc = new PlatformAiService(prisma, entitlements, moduleRef);
  (svc as any).config = { AI_GEMINI_API_KEY: opts.key ?? 'platform-key', AI_DAILY_CALLS_PER_COMPANY: 200, MFA_ENCRYPTION_KEY: 'k'.repeat(40) };
  return { svc, prisma, notifications };
}

const ok = (text: string, usage?: any) => ({
  ok: true,
  json: async () => ({ candidates: [{ content: { parts: [{ text }] } }], ...(usage && { usageMetadata: usage }) }),
});
const fail = (status: number, message: string) => ({ ok: false, status, json: async () => ({ error: { message } }) });
const PROMPT = { system: 's', user: 'u' };
const flush = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

describe('Platform AI (Kalpak provides the AI)', () => {
  afterEach(() => jest.restoreAllMocks());

  it('is unavailable until the platform owner sets AI_GEMINI_API_KEY', async () => {
    const { svc } = build({ key: '' });
    expect(await svc.availability('t1')).toEqual({ available: false, reason: 'AI is not set up by Kalpak yet', source: null });
    await expect(svc.complete('t1', 'ROUTING', PROMPT)).rejects.toMatchObject({ reason: 'AI is not set up by Kalpak yet', attempted: false });
  });

  it('can be switched off for the whole platform by the super admin', async () => {
    const { svc } = build({ settings: { enabled: false } });
    expect((await svc.availability('t1')).reason).toBe('AI is switched off by Kalpak');
  });

  it('answers with the platform key and counts the call for the company', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue(ok('hello') as any);
    const { svc, prisma } = build();
    expect(await svc.complete('t1', 'CHATBOT', PROMPT)).toBe('hello');
    expect(String(fetchMock.mock.calls[0]![0])).toContain(PLATFORM_GEMINI_MODELS[0]);
    expect((fetchMock.mock.calls[0]![1] as any).headers['x-goog-api-key']).toBe('platform-key');
    expect(prisma.aiUsage.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ where: { tenantId_day: { tenantId: 't1', day: usageDay() } }, update: { chatbotCalls: { increment: 1 } } }),
    );
  });

  it('records the tokens Google billed for the call (thinking tokens count as output)', async () => {
    jest.spyOn(global, 'fetch' as any).mockResolvedValue(ok('hi', { promptTokenCount: 400, candidatesTokenCount: 30, thoughtsTokenCount: 20 }) as any);
    const { svc, prisma } = build();
    await svc.complete('t1', 'ROUTING', PROMPT);
    expect(prisma.aiUsage.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { inputTokens: { increment: 400 }, outputTokens: { increment: 50 } } }),
    );
  });

  it('moves to the next model when Google retired one, and remembers it', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch' as any)
      .mockResolvedValueOnce(fail(404, 'models/gemini-flash-latest is not found') as any)
      .mockResolvedValueOnce(ok('from fallback') as any);
    const { svc } = build();
    expect(await svc.complete('t1', 'ROUTING', PROMPT)).toBe('from fallback');
    expect(String(fetchMock.mock.calls[1]![0])).toContain(PLATFORM_GEMINI_MODELS[1]);
    expect(svc.currentModel).toBe(PLATFORM_GEMINI_MODELS[1]);
  });

  it('asks the fast model first, with thinking switched off', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue(ok('hi') as any);
    const { svc } = build();
    await svc.complete('t1', 'CHATBOT', PROMPT);
    expect(String(fetchMock.mock.calls[0]![0])).toContain('gemini-2.5-flash');
    const body = JSON.parse(String((fetchMock.mock.calls[0]![1] as any).body));
    expect(body.generationConfig.thinkingConfig).toEqual({ thinkingBudget: 0 });
  });

  it('tries the next model when one is too slow', async () => {
    const slow = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    const fetchMock = jest
      .spyOn(global, 'fetch' as any)
      .mockRejectedValueOnce(slow)
      .mockResolvedValueOnce(ok('from fallback') as any);
    const { svc } = build();
    expect(await svc.complete('t1', 'CHATBOT', PROMPT)).toBe('from fallback');
    expect(String(fetchMock.mock.calls[1]![0])).toContain(PLATFORM_GEMINI_MODELS[1]);
    const body = JSON.parse(String((fetchMock.mock.calls[1]![1] as any).body));
    expect(body.generationConfig.thinkingConfig).toBeUndefined();
  });

  it('does not try other models on quota errors, and says so plainly', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue(fail(429, 'Resource has been exhausted (e.g. check quota).') as any);
    const { svc } = build();
    await expect(svc.complete('t1', 'ROUTING', PROMPT)).rejects.toMatchObject({ reason: 'AI is busy (free quota reached), try later' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stops at the daily fair-use limit without calling Google', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any);
    const { svc } = build({ settings: { dailyLimitPerCompany: 5 }, usedToday: 5 });
    const err = await svc.complete('t1', 'ROUTING', PROMPT).catch((e) => e);
    expect(err).toBeInstanceOf(AiUnavailableError);
    expect(err.reason).toBe('daily AI limit reached');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a company that saved its own key earlier keeps using it (no platform limits)', async () => {
    const { encryptSecret } = jest.requireActual('@kalpak/auth');
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue(ok('own') as any);
    const { svc, prisma } = build({ key: '', allowance: 0 });
    prisma.chatbotSettings.findUnique.mockResolvedValue({ aiProvider: 'GEMINI', aiModel: null, aiApiKeyEnc: encryptSecret('company-key', 'k'.repeat(40)) });
    expect(await svc.complete('t1', 'ROUTING', PROMPT)).toBe('own');
    expect((fetchMock.mock.calls[0]![1] as any).headers['x-goog-api-key']).toBe('company-key');
  });

  it('usage day and month are Indian calendar dates', () => {
    expect(usageDay(new Date('2026-12-04T20:00:00Z')).toISOString().slice(0, 10)).toBe('2026-12-05');
    expect(usageDay(new Date('2026-12-04T10:00:00Z')).toISOString().slice(0, 10)).toBe('2026-12-04');
    expect(usageMonthStart(new Date('2026-11-30T20:00:00Z')).toISOString().slice(0, 10)).toBe('2026-12-01');
    expect(usageMonthReset(new Date('2026-12-31T10:00:00Z')).toISOString().slice(0, 10)).toBe('2027-01-01');
  });
});

describe('Monthly AI allowance per plan', () => {
  afterEach(() => jest.restoreAllMocks());

  it('plan records: missing = plan default, 0 = no AI, Unlimited = no cap', () => {
    expect(aiLimit(undefined, 'STARTER')).toBe(0);
    expect(aiLimit(undefined, 'PROFESSIONAL')).toBe(1000);
    expect(aiLimit(undefined, 'ENTERPRISE')).toBe(5000);
    expect(aiLimit(0, 'ENTERPRISE')).toBe(0);
    expect(aiLimit('Unlimited', 'STARTER')).toBeNull();
    expect(aiLimit(250, 'STARTER')).toBe(250);
  });

  it('a plan without AI never calls Google', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any);
    const { svc } = build({ allowance: 0 });
    await expect(svc.complete('t1', 'ROUTING', PROMPT)).rejects.toMatchObject({ reason: 'AI is not included in your plan' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stops when this month's allowance is used up and counts the refusal", async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any);
    const { svc, prisma } = build({ allowance: 1000, usedThisMonth: 1000 });
    await expect(svc.complete('t1', 'CHATBOT', PROMPT)).rejects.toMatchObject({ reason: "this month's AI allowance is used up" });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(prisma.aiUsage.upsert).toHaveBeenCalledWith(expect.objectContaining({ update: { limited: { increment: 1 } } }));
  });

  it("the super admin's custom allowance wins over the plan's", async () => {
    const { svc } = build({ allowance: 1000, custom: 50 });
    expect(await svc.allowanceFor('t1')).toEqual({ allowance: 50, source: 'CUSTOM', planName: 'Professional' });
  });

  it('tells the company admins once when 80% is reached', async () => {
    jest.spyOn(global, 'fetch' as any).mockResolvedValue(ok('x') as any);
    const { svc, prisma, notifications } = build({ allowance: 100, usedThisMonth: 79 });
    await svc.complete('t1', 'ROUTING', PROMPT);
    await flush();
    expect(prisma.aiUsageAlert.create).toHaveBeenCalledWith({ data: { tenantId: 't1', month: expect.any(String), threshold: 80 } });
    expect(notifications.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'admin1', type: 'SYSTEM_ALERT', title: "80% of this month's AI allowance used" }),
    );
    expect(notifications.emailStaff).toHaveBeenCalled();
  });

  it('does not repeat an alert already sent this month', async () => {
    jest.spyOn(global, 'fetch' as any).mockResolvedValue(ok('x') as any);
    const { svc, prisma, notifications } = build({ allowance: 100, usedThisMonth: 99 });
    prisma.aiUsageAlert.create.mockRejectedValue(new Error('Unique constraint failed'));
    await svc.complete('t1', 'ROUTING', PROMPT);
    await flush();
    expect(notifications.createNotification).not.toHaveBeenCalled();
  });

  it('no alert while well below the allowance', async () => {
    jest.spyOn(global, 'fetch' as any).mockResolvedValue(ok('x') as any);
    const { svc, prisma } = build({ allowance: 1000, usedThisMonth: 10 });
    await svc.complete('t1', 'ROUTING', PROMPT);
    await flush();
    expect(prisma.aiUsageAlert.create).not.toHaveBeenCalled();
  });

  it("company view shows this month's use against the allowance", async () => {
    const { svc } = build({ allowance: 1000, usedThisMonth: 250 });
    const u = await svc.companyUsage('t1');
    expect(u).toMatchObject({ available: true, allowance: 1000, usedThisMonth: 250, remaining: 750, percent: 25, custom: false, reason: null });
  });

  it('company view explains when the allowance is used up', async () => {
    const { svc } = build({ allowance: 100, usedThisMonth: 100 });
    expect(await svc.companyUsage('t1')).toMatchObject({ available: false, reason: "This month's AI allowance is used up", remaining: 0 });
  });

  it('super admin report estimates cost from tokens and the prices set', async () => {
    const { svc, prisma } = build({ settings: { inputPricePerMillion: 25, outputPricePerMillion: 200 } });
    prisma.aiUsage.groupBy.mockImplementation(async ({ by }: any) =>
      by[0] === 'tenantId'
        ? [{ tenantId: 't1', _sum: { routingCalls: 900, chatbotCalls: 100, failures: 2, limited: 0, inputTokens: 1_000_000, outputTokens: 100_000 } }]
        : [],
    );
    const r = await svc.usageReport();
    expect(r.companies[0]).toMatchObject({ companyName: 'Acme', calls: 1000, allowance: 1000, cost: 45 });
    expect(r.total).toMatchObject({ calls: 1000, cost: 45 });
  });
});
