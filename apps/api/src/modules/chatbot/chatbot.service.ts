import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException, Optional } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { encryptSecret, decryptSecret } from '@kalpak/auth';
import { getConfig } from '@kalpak/config';
import { PrismaService } from '../../core/database/prisma.service';
import { EntitlementsService } from '../../core/entitlements/entitlements.service';
import { normalizePhone } from '../../core/whatsapp/whatsapp.service';
import { TicketsService } from '../tickets/tickets.service';
import { NotificationsService } from '../notifications/notifications.service';
import { bestExcerpt, isConfident, searchDocs, SearchDoc, SearchHit } from './kb-search';
import { AI_PROVIDERS, AiProvider, askAi, isNoAnswer } from './ai-answer';

export interface BotMessage {
  text: string;
  /** Articles shown with this answer (titles open the full article) */
  articles?: Array<{ id: string; title: string }>;
  /** Ask "Did this help?" for this article */
  feedbackFor?: string;
  ai?: boolean;
}

export interface BotReply {
  sessionKey: string;
  messages: BotMessage[];
  /** What the chat window should show next */
  action?: 'OFFER_TICKET' | 'TICKET_FORM' | 'VERIFY_TICKET';
  ticketNumber?: string;
  suggestions?: string[];
}

type StoredMessage = { role: 'user' | 'bot'; text: string; at: string; articleIds?: string[] };

const MAX_STORED_MESSAGES = 60;
const MAX_TICKETS_PER_SESSION = 3;
const TICKET_NUMBER = /\b([A-Z]{2,8}-\d{4}-\d{2,7})\b/i;
const HUMAN_INTENT =
  /\b(human|agent|real person|representative|executive|engineer visit|talk to (someone|support|a person)|call me|call back|complain(t)?|raise (a )?(ticket|complaint|request)|create (a )?ticket|new ticket|open (a )?ticket|register (a )?(complaint|ticket))\b/i;
const STATUS_INTENT = /\b(status|update|progress|where is|track)\b.*\b(ticket|complaint|request|case)\b/i;
const GREETING_ONLY = /^\s*(hi+|hello+|hey+|namaste|good (morning|afternoon|evening)|hii+)[\s!.]*$/i;
const THANKS_ONLY = /^\s*(thanks?|thank you|thx|ok(ay)?|great|perfect|done|got it|cool)[\s!.]*$/i;

const STATUS_TEXT: Record<string, string> = {
  OPEN: 'received and waiting for an engineer',
  ASSIGNED: 'assigned to an engineer',
  IN_PROGRESS: 'being worked on',
  AWAITING_CUSTOMER: 'waiting for information from you',
  RESOLVED: 'resolved',
  CLOSED: 'closed',
  CANCELLED: 'cancelled',
};

/**
 * Each company's customer chatbot. Answers from the company's own help articles and products
 * (so it behaves differently per company), checks ticket status, and raises a ticket when it
 * cannot help. Optional AI wording uses the company's own free-tier key.
 */
@Injectable()
export class ChatbotService {
  private readonly logger = new Logger(ChatbotService.name);
  private readonly config = getConfig();

  constructor(
    private readonly prisma: PrismaService,
    private readonly tickets: TicketsService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly entitlements?: EntitlementsService,
  ) {}

  private get key(): string {
    return this.config.MFA_ENCRYPTION_KEY;
  }

  private async has(tenantId: string, feature: 'chatbot' | 'aiChatbot') {
    return this.entitlements ? this.entitlements.has(tenantId, feature) : true;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Public chat (no login)
  // ─────────────────────────────────────────────────────────────────────────

  private async resolve(slug: string) {
    const tenant = await this.prisma.tenant.findFirst({
      where: { slug: String(slug ?? '').toLowerCase(), deletedAt: null, status: { in: ['ACTIVE', 'TRIAL'] as any } },
      select: { id: true, name: true, slug: true, chatbotSettings: true },
    });
    const settings = tenant?.chatbotSettings;
    if (!tenant || !settings?.enabled || !(await this.has(tenant.id, 'chatbot'))) {
      throw new NotFoundException('This help chat is not available.');
    }
    return { tenant, settings };
  }

  async publicConfig(slug: string) {
    const { tenant, settings } = await this.resolve(slug);
    const [popular, products] = await Promise.all([
      this.prisma.knowledgeArticle.findMany({
        where: { tenantId: tenant.id, isPublished: true, deletedAt: null },
        orderBy: [{ viewCount: 'desc' }, { updatedAt: 'desc' }],
        select: { title: true },
        take: 4,
      }),
      this.prisma.product.findMany({
        where: { tenantId: tenant.id, deletedAt: null },
        select: { id: true, name: true, modelNumber: true },
        orderBy: { name: 'asc' },
        take: 200,
      }),
    ]);
    return {
      companyName: tenant.name,
      botName: settings.botName,
      greeting: settings.greeting,
      accentColor: settings.accentColor,
      allowTicketCreation: settings.allowTicketCreation,
      suggestions: popular.map((a) => a.title),
      products: products.map((p) => ({ id: p.id, name: p.modelNumber ? `${p.name} (${p.modelNumber})` : p.name })),
    };
  }

  private async session(tenantId: string, sessionKey?: string | null) {
    if (sessionKey && /^[a-f0-9]{48}$/.test(sessionKey)) {
      const existing = await this.prisma.chatbotConversation.findUnique({ where: { sessionKey } });
      if (existing && existing.tenantId === tenantId) return existing;
    }
    return this.prisma.chatbotConversation.create({
      data: { tenantId, sessionKey: randomBytes(24).toString('hex'), messages: [] },
    });
  }

  private async save(
    convo: { id: string; messages: unknown },
    add: StoredMessage[],
    data: { status?: string; lastQuestion?: string; unansweredInc?: boolean; ticketId?: string } = {},
  ) {
    const messages = [...((convo.messages as StoredMessage[]) ?? []), ...add].slice(-MAX_STORED_MESSAGES);
    await this.prisma.chatbotConversation.update({
      where: { id: convo.id },
      data: {
        messages: messages as any,
        ...(data.status && { status: data.status }),
        ...(data.lastQuestion && { lastQuestion: data.lastQuestion.slice(0, 1000) }),
        ...(data.unansweredInc && { unanswered: { increment: 1 } }),
        ...(data.ticketId && { ticketId: data.ticketId }),
      },
    });
  }

  private async docs(tenantId: string): Promise<SearchDoc[]> {
    const [articles, products] = await Promise.all([
      this.prisma.knowledgeArticle.findMany({
        where: { tenantId, isPublished: true, deletedAt: null },
        select: { id: true, title: true, body: true, keywords: true },
        take: 1000,
      }),
      this.prisma.product.findMany({
        where: { tenantId, deletedAt: null },
        select: { id: true, name: true, modelNumber: true, category: true, description: true },
        take: 500,
      }),
    ]);
    return [
      ...articles.map((a) => ({ id: a.id, title: a.title, body: a.body, keywords: a.keywords, kind: 'article' as const })),
      ...products
        .filter((p) => p.description?.trim())
        .map((p) => ({
          id: `product:${p.id}`,
          title: `${p.name}${p.modelNumber ? ` (${p.modelNumber})` : ''}`,
          body: `${p.category ?? ''}\n\n${p.description}`,
          keywords: [p.name, p.modelNumber].filter(Boolean) as string[],
          kind: 'product' as const,
        })),
    ];
  }

  async message(slug: string, sessionKey: string | undefined, rawText: string): Promise<BotReply> {
    const { tenant, settings } = await this.resolve(slug);
    const text = String(rawText ?? '').trim().slice(0, 1000);
    if (!text) throw new BadRequestException('Type a message.');
    const convo = await this.session(tenant.id, sessionKey);
    const now = new Date().toISOString();
    const userMsg: StoredMessage = { role: 'user', text, at: now };
    const reply = (messages: BotMessage[], extra: Partial<BotReply> = {}, data: Parameters<ChatbotService['save']>[2] = {}) =>
      this.save(
        convo,
        [userMsg, ...messages.map((m) => ({ role: 'bot' as const, text: m.text, at: now, articleIds: m.articles?.map((a) => a.id) }))],
        data,
      ).then(() => ({ sessionKey: convo.sessionKey, messages, ...extra }));
    const offerTicket = settings.allowTicketCreation ? ({ action: 'OFFER_TICKET' } as const) : {};

    if (GREETING_ONLY.test(text)) {
      return reply([{ text: settings.greeting }], { suggestions: (await this.publicConfig(slug)).suggestions });
    }
    if (THANKS_ONLY.test(text)) {
      return reply([{ text: 'Glad I could help! Anything else?' }]);
    }

    const ticketNumber = text.match(TICKET_NUMBER)?.[1]?.toUpperCase();
    if (ticketNumber || STATUS_INTENT.test(text)) {
      return reply(
        [{ text: 'I can check that. Please confirm the email address or mobile number you used when raising the ticket.' }],
        { action: 'VERIFY_TICKET', ...(ticketNumber && { ticketNumber }) },
      );
    }

    if (HUMAN_INTENT.test(text)) {
      return settings.allowTicketCreation
        ? reply([{ text: 'Sure, I will raise a support ticket so our team can help you. Please fill in a few details.' }], { action: 'TICKET_FORM' })
        : reply([{ text: 'Please contact our support team directly. I can still try to answer questions here.' }]);
    }

    // Answer from the company's knowledge base
    const allDocs = await this.docs(tenant.id);
    const hits = searchDocs(text, allDocs, 3);
    const top = hits[0];
    const asLinks = (list: SearchHit[]) =>
      list.filter((h) => h.doc.kind === 'article').map((h) => ({ id: h.doc.id, title: h.doc.title }));

    // Optional AI wording (company's own key, Enterprise)
    if (hits.length > 0 && settings.aiEnabled && settings.aiApiKeyEnc && (await this.has(tenant.id, 'aiChatbot'))) {
      try {
        const answer = await askAi(settings.aiProvider as AiProvider, decryptSecret(settings.aiApiKeyEnc, this.key), settings.aiModel, {
          companyName: tenant.name,
          botName: settings.botName,
          instructions: settings.instructions,
          articles: hits.map((h) => ({ title: h.doc.title, body: h.doc.body })),
          history: ((convo.messages as StoredMessage[]) ?? []).map((m) => ({ role: m.role, text: m.text })),
          question: text,
        });
        if (settings.aiLastError) await this.prisma.chatbotSettings.update({ where: { id: settings.id }, data: { aiLastError: null } });
        if (!isNoAnswer(answer)) {
          await this.countView(hits);
          const links = asLinks(hits);
          return reply([{ text: answer.slice(0, 2000), articles: links, feedbackFor: links[0]?.id, ai: true }], {}, { status: 'ANSWERED' });
        }
        return this.unanswered(reply, text, offerTicket, asLinks(hits));
      } catch (err: any) {
        this.logger.warn(`Chatbot AI failed for ${tenant.slug}: ${err?.message ?? err}`);
        await this.prisma.chatbotSettings
          .update({ where: { id: settings.id }, data: { aiLastError: String(err?.message ?? err).slice(0, 500) } })
          .catch(() => undefined);
        // fall through to the keyword answer
      }
    }

    if (top && isConfident(top, text)) {
      await this.countView(hits);
      const others = asLinks(hits.slice(1));
      const isArticle = top.doc.kind === 'article';
      return reply(
        [
          {
            text: `${top.doc.title}\n\n${bestExcerpt(top.doc.body, text)}`,
            articles: isArticle ? [{ id: top.doc.id, title: top.doc.title }, ...others] : others,
            ...(isArticle && { feedbackFor: top.doc.id }),
          },
        ],
        {},
        { status: 'ANSWERED' },
      );
    }

    return this.unanswered(reply, text, offerTicket, asLinks(hits));
  }

  private unanswered(
    reply: (m: BotMessage[], extra?: Partial<BotReply>, data?: any) => Promise<BotReply>,
    question: string,
    offerTicket: Partial<BotReply>,
    maybe: Array<{ id: string; title: string }>,
  ) {
    const text = maybe.length
      ? 'I am not sure I have the exact answer. These articles might help:'
      : 'Sorry, I could not find an answer to that.';
    const messages: BotMessage[] = [{ text, ...(maybe.length && { articles: maybe }) }];
    if (offerTicket.action) messages.push({ text: 'Would you like me to raise a support ticket so our team can help?' });
    return reply(messages, offerTicket, { status: 'UNANSWERED', lastQuestion: question, unansweredInc: true });
  }

  private async countView(hits: SearchHit[]) {
    const id = hits.find((h) => h.doc.kind === 'article')?.doc.id;
    if (id) await this.prisma.knowledgeArticle.update({ where: { id }, data: { viewCount: { increment: 1 } } }).catch(() => undefined);
  }

  async publicArticle(slug: string, articleId: string) {
    const { tenant } = await this.resolve(slug);
    const a = await this.prisma.knowledgeArticle.findFirst({
      where: { id: articleId, tenantId: tenant.id, isPublished: true, deletedAt: null },
      select: { id: true, title: true, body: true, category: true, updatedAt: true },
    });
    if (!a) throw new NotFoundException('Article not found');
    await this.prisma.knowledgeArticle.update({ where: { id: a.id }, data: { viewCount: { increment: 1 } } }).catch(() => undefined);
    return a;
  }

  async feedback(slug: string, sessionKey: string, articleId: string, helpful: boolean): Promise<BotReply> {
    const { tenant, settings } = await this.resolve(slug);
    const convo = await this.session(tenant.id, sessionKey);
    await this.prisma.knowledgeArticle
      .updateMany({
        where: { id: articleId, tenantId: tenant.id },
        data: helpful ? { helpfulCount: { increment: 1 } } : { notHelpfulCount: { increment: 1 } },
      })
      .catch(() => undefined);
    const now = new Date().toISOString();
    if (helpful) {
      const text = 'Great! Glad that helped.';
      await this.save(convo, [{ role: 'bot', text, at: now }], { status: 'ANSWERED' });
      return { sessionKey: convo.sessionKey, messages: [{ text }] };
    }
    const text = settings.allowTicketCreation
      ? 'Sorry about that. Shall I raise a support ticket so our team can help you directly?'
      : 'Sorry about that. Please try asking in a different way.';
    await this.save(convo, [{ role: 'bot', text, at: now }], { status: 'UNANSWERED', unansweredInc: true });
    return { sessionKey: convo.sessionKey, messages: [{ text }], ...(settings.allowTicketCreation && { action: 'OFFER_TICKET' as const }) };
  }

  async createTicket(
    slug: string,
    sessionKey: string,
    dto: { name: string; email?: string; phone?: string; description: string; productId?: string },
  ): Promise<BotReply & { chatUrl: string | null }> {
    const { tenant, settings } = await this.resolve(slug);
    if (!settings.allowTicketCreation) throw new ForbiddenException('Tickets cannot be raised from this chat.');
    const convo = await this.session(tenant.id, sessionKey);
    const ticketsThisSession = ((convo.messages as StoredMessage[]) ?? []).filter((m) => m.role === 'bot' && m.text.startsWith('Done! Your ticket')).length;
    if (ticketsThisSession >= MAX_TICKETS_PER_SESSION) throw new BadRequestException('Too many tickets from this chat. Please wait for our team to reply.');

    const name = dto.name.trim().slice(0, 100);
    const email = dto.email?.trim().toLowerCase() || null;
    const phone = dto.phone?.trim() ? normalizePhone(dto.phone) : null;
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new BadRequestException('Please enter a valid email address.');
    if (dto.phone?.trim() && !phone) throw new BadRequestException('Please enter a valid mobile number with country code.');
    if (!email && !phone) throw new BadRequestException('Please give an email address or mobile number so we can update you.');

    const product = dto.productId
      ? await this.prisma.product.findFirst({ where: { id: dto.productId, tenantId: tenant.id, deletedAt: null }, select: { id: true, name: true, modelNumber: true } })
      : null;
    const customer = await this.findOrCreateCustomer(tenant.id, name, email, phone);
    const asset = product
      ? await this.prisma.customerAsset.findFirst({ where: { tenantId: tenant.id, customerId: customer.id, productId: product.id, deletedAt: null }, select: { id: true } })
      : null;

    const description = dto.description.trim().slice(0, 5000);
    const transcript = ((convo.messages as StoredMessage[]) ?? [])
      .slice(-10)
      .map((m) => `${m.role === 'user' ? 'Customer' : 'Bot'}: ${m.text.slice(0, 300)}`)
      .join('\n');
    const firstLine = description.split('\n').find((l) => l.trim())?.trim() ?? 'Request from chatbot';
    const ticket = await this.tickets.createTicket(tenant.id, null, {
      title: (product ? `${product.name}: ${firstLine}` : firstLine).slice(0, 120),
      description: [
        description,
        product ? `Product: ${product.name}${product.modelNumber ? ` (${product.modelNumber})` : ''}` : '',
        transcript ? `--- Chatbot conversation ---\n${transcript}` : '',
      ]
        .filter(Boolean)
        .join('\n\n'),
      raisedBy: 'CUSTOMER',
      raisedForCustomerId: customer.id,
      ...(asset && { customerAssetId: asset.id }),
      source: 'CHATBOT',
    } as any);

    const chatUrl = await this.notifications.getCustomerChatLink(tenant.id, ticket.id).catch(() => null);
    const text = `Done! Your ticket ${ticket.ticketNumber} is registered. Our team will update you${email ? ' by email' : ''}${phone ? `${email ? ' and' : ''} on WhatsApp/SMS where available` : ''}.${
      chatUrl ? ' You can also follow it and chat with the engineer using the link below.' : ''
    }`;
    await this.save(convo, [{ role: 'bot', text, at: new Date().toISOString() }], { status: 'TICKET_CREATED', ticketId: ticket.id });
    return { sessionKey: convo.sessionKey, messages: [{ text }], ticketNumber: ticket.ticketNumber, chatUrl };
  }

  private async findOrCreateCustomer(tenantId: string, name: string, email: string | null, phone: string | null) {
    if (email) {
      const byEmail = await this.prisma.customer.findFirst({
        where: { tenantId, deletedAt: null, email: { equals: email, mode: 'insensitive' } },
        select: { id: true },
      });
      if (byEmail) return byEmail;
    }
    if (phone) {
      const last10 = phone.slice(-10);
      const candidates = await this.prisma.customer.findMany({
        where: { tenantId, deletedAt: null, phone: { contains: last10.slice(-4) } },
        select: { id: true, phone: true },
        take: 200,
      });
      const match = candidates.find((c) => normalizePhone(c.phone)?.slice(-10) === last10);
      if (match) return { id: match.id };
    }
    return this.prisma.customer.create({
      data: {
        tenantId,
        companyName: `${name} (Chatbot)`.slice(0, 150),
        contactPerson: name,
        email: email ?? '',
        phone: phone ? `+${phone}` : 'N/A',
        status: 'ACTIVE',
        notes: 'Created automatically from the website chatbot',
      },
      select: { id: true },
    });
  }

  /** Ticket status for a visitor who proves it is theirs (email or phone on the ticket). */
  async ticketStatus(slug: string, sessionKey: string, ticketNumber: string, contact: string): Promise<BotReply & { chatUrl?: string | null }> {
    const { tenant } = await this.resolve(slug);
    const convo = await this.session(tenant.id, sessionKey);
    const now = new Date().toISOString();
    const notFound = async () => {
      const text = 'I could not find a ticket with that number and contact. Please check both and try again.';
      await this.save(convo, [{ role: 'bot', text, at: now }]);
      return { sessionKey: convo.sessionKey, messages: [{ text }], action: 'VERIFY_TICKET' as const };
    };
    const ticket = await this.prisma.serviceTicket.findFirst({
      where: { tenantId: tenant.id, ticketNumber: ticketNumber.trim().toUpperCase(), deletedAt: null },
      select: {
        id: true,
        ticketNumber: true,
        title: true,
        status: true,
        updatedAt: true,
        dueAt: true,
        raisedForCustomer: { select: { email: true, phone: true, alternatePhone: true } },
        assignedTo: { select: { fullName: true } },
      },
    });
    const c = ticket?.raisedForCustomer;
    const wanted = contact.trim().toLowerCase();
    const wantedPhone = normalizePhone(contact)?.slice(-10);
    const owns =
      Boolean(c) &&
      ((wanted.includes('@') && c!.email?.toLowerCase() === wanted) ||
        (Boolean(wantedPhone) && [c!.phone, c!.alternatePhone].some((p) => normalizePhone(p)?.slice(-10) === wantedPhone)));
    if (!ticket || !owns) return notFound();

    const engineer = ticket.assignedTo?.fullName?.split(' ')[0];
    const lines = [
      `${ticket.ticketNumber} (“${ticket.title}”) is ${STATUS_TEXT[ticket.status] ?? ticket.status.toLowerCase()}${engineer && ['ASSIGNED', 'IN_PROGRESS'].includes(ticket.status) ? ` (engineer: ${engineer})` : ''}.`,
      `Last update: ${ticket.updatedAt.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' })}.`,
    ];
    if (ticket.dueAt && !['RESOLVED', 'CLOSED', 'CANCELLED'].includes(ticket.status)) {
      lines.push(`Target: ${ticket.dueAt.toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata' })}.`);
    }
    const chatUrl = await this.notifications.getCustomerChatLink(tenant.id, ticket.id).catch(() => null);
    const text = lines.join(' ');
    await this.save(convo, [{ role: 'bot', text, at: now }], { status: 'ANSWERED' });
    return { sessionKey: convo.sessionKey, messages: [{ text }], chatUrl };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Company admin
  // ─────────────────────────────────────────────────────────────────────────

  async settingsView(tenantId: string) {
    const [tenant, s, chatbot, ai] = await Promise.all([
      this.prisma.tenant.findUnique({ where: { id: tenantId }, select: { slug: true } }),
      this.prisma.chatbotSettings.findUnique({ where: { tenantId } }),
      this.has(tenantId, 'chatbot'),
      this.has(tenantId, 'aiChatbot'),
    ]);
    const publicUrl = `${this.notifications.getWebBaseUrl()}/help/${tenant?.slug ?? ''}`;
    return {
      plan: { chatbot, aiChatbot: ai },
      publicUrl,
      embedCode: `<iframe src="${publicUrl}?embed=1" title="Support chat" style="position:fixed;bottom:16px;right:16px;width:380px;height:600px;max-height:85vh;border:0;border-radius:16px;box-shadow:0 10px 40px rgba(0,0,0,.2);z-index:2147483000"></iframe>`,
      providers: Object.entries(AI_PROVIDERS).map(([id, p]) => ({ id, ...p })),
      settings: {
        enabled: s?.enabled ?? false,
        botName: s?.botName ?? 'Support Assistant',
        greeting: s?.greeting ?? 'Hi! Ask me anything about our products and services, or I can raise a support ticket for you.',
        accentColor: s?.accentColor ?? '#2563eb',
        allowTicketCreation: s?.allowTicketCreation ?? true,
        instructions: s?.instructions ?? '',
        aiEnabled: s?.aiEnabled ?? false,
        aiProvider: s?.aiProvider ?? 'GEMINI',
        aiModel: s?.aiModel ?? '',
        hasAiKey: Boolean(s?.aiApiKeyEnc),
        aiLastError: s?.aiLastError ?? null,
      },
    };
  }

  async updateSettings(
    tenantId: string,
    dto: {
      enabled?: boolean;
      botName?: string;
      greeting?: string;
      accentColor?: string;
      allowTicketCreation?: boolean;
      instructions?: string;
      aiEnabled?: boolean;
      aiProvider?: string;
      aiModel?: string;
      aiApiKey?: string;
      clearAiKey?: boolean;
    },
  ) {
    if (dto.enabled === true && !(await this.has(tenantId, 'chatbot'))) {
      throw new ForbiddenException('The customer chatbot is not in your plan. Upgrade to Professional or ask Kalpak.');
    }
    if (dto.aiEnabled === true && !(await this.has(tenantId, 'aiChatbot'))) {
      throw new ForbiddenException('AI answers are not in your plan. Upgrade to Enterprise or ask Kalpak.');
    }
    if (dto.aiProvider && !(dto.aiProvider in AI_PROVIDERS)) throw new BadRequestException('Unknown AI provider');
    if (dto.accentColor && !/^#[0-9a-f]{6}$/i.test(dto.accentColor)) throw new BadRequestException('Colour must look like #2563eb');
    const existing = await this.prisma.chatbotSettings.findUnique({ where: { tenantId } });
    const hasKey = dto.clearAiKey ? false : Boolean(dto.aiApiKey?.trim() || existing?.aiApiKeyEnc);
    if ((dto.aiEnabled ?? existing?.aiEnabled) && !hasKey) throw new BadRequestException('Add your AI API key to turn on AI answers.');

    const data = {
      ...(dto.enabled !== undefined && { enabled: dto.enabled }),
      ...(dto.botName !== undefined && { botName: dto.botName.trim().slice(0, 60) || 'Support Assistant' }),
      ...(dto.greeting !== undefined && { greeting: dto.greeting.trim().slice(0, 500) || 'Hi! How can I help?' }),
      ...(dto.accentColor !== undefined && { accentColor: dto.accentColor }),
      ...(dto.allowTicketCreation !== undefined && { allowTicketCreation: dto.allowTicketCreation }),
      ...(dto.instructions !== undefined && { instructions: dto.instructions.trim().slice(0, 1000) || null }),
      ...(dto.aiEnabled !== undefined && { aiEnabled: dto.aiEnabled }),
      ...(dto.aiProvider !== undefined && { aiProvider: dto.aiProvider }),
      ...(dto.aiModel !== undefined && { aiModel: dto.aiModel.trim().slice(0, 80) || null }),
      ...(dto.aiApiKey?.trim() && { aiApiKeyEnc: encryptSecret(dto.aiApiKey.trim(), this.key), aiLastError: null }),
      ...(dto.clearAiKey && { aiApiKeyEnc: null, aiEnabled: false }),
    };
    await this.prisma.chatbotSettings.upsert({ where: { tenantId }, create: { tenantId, ...data }, update: data });
    return this.settingsView(tenantId);
  }

  /** Tries the company's AI key with a tiny sample so they know it works before customers use it. */
  async testAi(tenantId: string) {
    if (!(await this.has(tenantId, 'aiChatbot'))) throw new ForbiddenException('AI answers are not in your plan.');
    const s = await this.prisma.chatbotSettings.findUnique({ where: { tenantId } });
    if (!s?.aiApiKeyEnc) throw new BadRequestException('Save your AI API key first.');
    try {
      const answer = await askAi(s.aiProvider as AiProvider, decryptSecret(s.aiApiKeyEnc, this.key), s.aiModel, {
        companyName: 'Test Company',
        botName: s.botName,
        articles: [{ title: 'Opening hours', body: 'Our support team works Monday to Saturday, 9 am to 6 pm.' }],
        history: [],
        question: 'When is support open?',
      });
      await this.prisma.chatbotSettings.update({ where: { tenantId }, data: { aiLastError: null } });
      return { ok: true, answer };
    } catch (err: any) {
      const error = String(err?.message ?? err).slice(0, 500);
      await this.prisma.chatbotSettings.update({ where: { tenantId }, data: { aiLastError: error } });
      return { ok: false, error };
    }
  }

  async listArticles(tenantId: string, q?: string) {
    const term = q?.trim();
    return this.prisma.knowledgeArticle.findMany({
      where: {
        tenantId,
        deletedAt: null,
        ...(term && { OR: [{ title: { contains: term, mode: 'insensitive' } }, { body: { contains: term, mode: 'insensitive' } }] }),
      },
      orderBy: { updatedAt: 'desc' },
      take: 500,
    });
  }

  private async cleanArticle(tenantId: string, dto: { title?: string; body?: string; keywords?: string[]; category?: string | null; productId?: string | null }) {
    if (dto.productId) {
      const p = await this.prisma.product.findFirst({ where: { id: dto.productId, tenantId, deletedAt: null }, select: { id: true } });
      if (!p) throw new BadRequestException('Product not found');
    }
    return {
      ...(dto.title !== undefined && { title: dto.title.trim().slice(0, 200) }),
      ...(dto.body !== undefined && { body: dto.body.trim().slice(0, 20000) }),
      ...(dto.keywords !== undefined && {
        keywords: [...new Set(dto.keywords.map((k) => k.trim().toLowerCase()).filter((k) => k.length >= 2))].slice(0, 30),
      }),
      ...(dto.category !== undefined && { category: dto.category?.trim().slice(0, 80) || null }),
      ...(dto.productId !== undefined && { productId: dto.productId || null }),
    };
  }

  async createArticle(tenantId: string, userId: string, dto: { title: string; body: string; keywords?: string[]; category?: string | null; productId?: string | null; isPublished?: boolean }) {
    const data = await this.cleanArticle(tenantId, dto);
    return this.prisma.knowledgeArticle.create({
      data: { tenantId, createdById: userId, title: data.title!, body: data.body!, ...data, isPublished: dto.isPublished ?? true },
    });
  }

  async updateArticle(tenantId: string, id: string, dto: { title?: string; body?: string; keywords?: string[]; category?: string | null; productId?: string | null; isPublished?: boolean }) {
    const existing = await this.prisma.knowledgeArticle.findFirst({ where: { id, tenantId, deletedAt: null }, select: { id: true } });
    if (!existing) throw new NotFoundException('Article not found');
    const data = await this.cleanArticle(tenantId, dto);
    return this.prisma.knowledgeArticle.update({ where: { id }, data: { ...data, ...(dto.isPublished !== undefined && { isPublished: dto.isPublished }) } });
  }

  async deleteArticle(tenantId: string, id: string) {
    const res = await this.prisma.knowledgeArticle.updateMany({ where: { id, tenantId, deletedAt: null }, data: { deletedAt: new Date() } });
    if (res.count === 0) throw new NotFoundException('Article not found');
    return { ok: true };
  }

  async conversations(tenantId: string, status?: string) {
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const [rows, grouped] = await Promise.all([
      this.prisma.chatbotConversation.findMany({
        where: { tenantId, ...(status && { status }), NOT: { messages: { equals: [] } } },
        orderBy: { updatedAt: 'desc' },
        take: 100,
      }),
      this.prisma.chatbotConversation.groupBy({
        by: ['status'],
        where: { tenantId, createdAt: { gte: since }, NOT: { messages: { equals: [] } } },
        _count: { _all: true },
      }),
    ]);
    const ticketIds = rows.map((r) => r.ticketId).filter(Boolean) as string[];
    const tickets = ticketIds.length
      ? await this.prisma.serviceTicket.findMany({ where: { id: { in: ticketIds }, tenantId }, select: { id: true, ticketNumber: true } })
      : [];
    const num = new Map(tickets.map((t) => [t.id, t.ticketNumber]));
    const stats = Object.fromEntries(grouped.map((g) => [g.status, g._count._all]));
    const total = Object.values(stats).reduce((a: number, b) => a + (b as number), 0);
    return {
      last30Days: {
        conversations: total,
        answered: stats.ANSWERED ?? 0,
        unanswered: stats.UNANSWERED ?? 0,
        ticketsCreated: stats.TICKET_CREATED ?? 0,
      },
      conversations: rows.map((r) => {
        const messages = (r.messages as StoredMessage[]) ?? [];
        return {
          id: r.id,
          status: r.status,
          updatedAt: r.updatedAt,
          firstQuestion: messages.find((m) => m.role === 'user')?.text ?? '',
          lastQuestion: r.lastQuestion,
          unanswered: r.unanswered,
          ticketId: r.ticketId,
          ticketNumber: r.ticketId ? num.get(r.ticketId) ?? null : null,
          messages,
        };
      }),
    };
  }
}
