import { AiUnavailableError, PlatformAiService, PLATFORM_GEMINI_MODELS, usageDay } from '../src/core/ai/platform-ai.service';

function build(opts: { key?: string; settings?: any; ownKey?: boolean; usedToday?: number } = {}) {
  let used = opts.usedToday ?? 0;
  const prisma: any = {
    platformSetting: {
      findUnique: jest.fn().mockResolvedValue(opts.settings ? { value: opts.settings } : null),
      upsert: jest.fn(),
    },
    chatbotSettings: { findUnique: jest.fn().mockResolvedValue(opts.ownKey ? { aiProvider: 'GEMINI', aiModel: null, aiApiKeyEnc: 'enc' } : null) },
    aiUsage: {
      upsert: jest.fn(async ({ update }: any) => {
        if (update.routingCalls || update.chatbotCalls) used++;
        return { routingCalls: used, chatbotCalls: 0 };
      }),
    },
  };
  const svc = new PlatformAiService(prisma);
  (svc as any).config = { AI_GEMINI_API_KEY: opts.key ?? 'platform-key', AI_DAILY_CALLS_PER_COMPANY: 200, MFA_ENCRYPTION_KEY: 'k'.repeat(40) };
  return { svc, prisma };
}

const ok = (text: string) => ({ ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text }] } }] }) });
const fail = (status: number, message: string) => ({ ok: false, status, json: async () => ({ error: { message } }) });
const PROMPT = { system: 's', user: 'u' };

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

  it('does not try other models on quota errors, and says so plainly', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue(fail(429, 'Resource has been exhausted (e.g. check quota).') as any);
    const { svc } = build();
    await expect(svc.complete('t1', 'ROUTING', PROMPT)).rejects.toMatchObject({ reason: 'AI is busy (free quota reached), try later' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('stops at the daily limit per company without calling Google', async () => {
    const fetchMock = jest.spyOn(global, 'fetch' as any);
    const { svc } = build({ settings: { dailyLimitPerCompany: 5 }, usedToday: 5 });
    const err = await svc.complete('t1', 'ROUTING', PROMPT).catch((e) => e);
    expect(err).toBeInstanceOf(AiUnavailableError);
    expect(err.reason).toBe('daily AI limit reached');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a company that saved its own key earlier keeps using it (no platform limit)', async () => {
    const { encryptSecret } = jest.requireActual('@kalpak/auth');
    const fetchMock = jest.spyOn(global, 'fetch' as any).mockResolvedValue(ok('own') as any);
    const { svc, prisma } = build({ key: '', settings: { dailyLimitPerCompany: 0 } });
    prisma.chatbotSettings.findUnique.mockResolvedValue({ aiProvider: 'GEMINI', aiModel: null, aiApiKeyEnc: encryptSecret('company-key', 'k'.repeat(40)) });
    expect(await svc.complete('t1', 'ROUTING', PROMPT)).toBe('own');
    expect((fetchMock.mock.calls[0]![1] as any).headers['x-goog-api-key']).toBe('company-key');
  });

  it('usage day is the Indian calendar day', () => {
    expect(usageDay(new Date('2026-12-04T20:00:00Z')).toISOString().slice(0, 10)).toBe('2026-12-05');
    expect(usageDay(new Date('2026-12-04T10:00:00Z')).toISOString().slice(0, 10)).toBe('2026-12-04');
  });
});
