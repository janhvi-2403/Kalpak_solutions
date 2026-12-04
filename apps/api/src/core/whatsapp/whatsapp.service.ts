import { BadRequestException, Injectable, NotFoundException, Optional } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { encryptSecret, decryptSecret } from '@kalpak/auth';
import { getConfig } from '@kalpak/config';
import { logger } from '@kalpak/logger';
import { PrismaService } from '../database/prisma.service';
import { EntitlementsService } from '../entitlements/entitlements.service';

/**
 * WhatsApp Business (Meta Cloud API). Each company connects ITS OWN number, so Meta bills the
 * company directly and Kalpak pays nothing.
 *
 * Meta rules this follows:
 * - Within 24 h of the customer's last WhatsApp message we may send normal text (free).
 * - Outside that window only a pre-approved template may be sent (Meta charges a "utility" rate).
 */

export const GRAPH_URL = 'https://graph.facebook.com/v21.0';
const CUSTOMER_WINDOW_MS = 24 * 60 * 60 * 1000;
const CACHE_MS = 60_000;

/** The one template each company creates in Meta (category: Utility). */
export const TEMPLATE_GUIDE = {
  name: 'kalpak_ticket_update',
  category: 'Utility',
  body:
    'Hello, there is an update on your service request {{1}}: {{2}}. {{3}} You can reply to this message at any time to talk to our support team. Thank you.',
  example: ['KAL-2026-0042', 'An engineer has been assigned', 'Details: https://example.com/t/abc'],
};

export interface WhatsAppSendInput {
  to: string;
  /** Full message, used inside the 24 h window (free text) */
  text: string;
  /** Template parameters, used outside the window: reference, update, extra line */
  template: { reference: string; update: string; extra?: string | null };
  ticketId?: string | null;
  /** Skip the 24 h window check and always use the template */
  forceTemplate?: boolean;
  /** Try a normal text first (delivers reliably inside the 24 h window), template if Meta refuses it */
  preferText?: boolean;
}

export interface WhatsAppSendResult {
  ok: boolean;
  kind?: 'TEXT' | 'TEMPLATE';
  messageId?: string;
  error?: string;
}

export interface ConnectWhatsAppInput {
  phoneNumberId: string;
  businessAccountId?: string | null;
  accessToken?: string | null;
  appSecret?: string | null;
  templateName?: string | null;
  templateLanguage?: string | null;
}

/** "+91 98765-43210", "098765 43210", "9876543210" → "919876543210". Null when not a phone number. */
export function normalizePhone(raw: string | null | undefined, defaultCountry = '91'): string | null {
  if (!raw) return null;
  let d = String(raw).replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.length === 11 && d.startsWith('0')) d = defaultCountry + d.slice(1);
  if (d.length === 10) d = defaultCountry + d;
  return d.length >= 11 && d.length <= 15 ? d : null;
}

/** Meta refuses template parameters with new lines, tabs or 4+ spaces in a row. */
export function templateParam(value: string | null | undefined, max = 700): string {
  const v = String(value ?? '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/ {2,}/g, ' ')
    .trim();
  return (v || '-').slice(0, max);
}

type ConnectionRow = NonNullable<Awaited<ReturnType<PrismaService['whatsAppConnection']['findUnique']>>>;

@Injectable()
export class WhatsAppService {
  private readonly config = getConfig();
  private readonly cache = new Map<string, { at: number; row: ConnectionRow | null }>();

  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly entitlements?: EntitlementsService,
  ) {}

  private get key(): string {
    return this.config.MFA_ENCRYPTION_KEY;
  }

  apiBaseUrl(): string {
    const configured = (this.config.API_BASE_URL || '').replace(/\/+$/, '');
    if (process.env.NODE_ENV === 'production' && (!configured || configured.includes('localhost'))) {
      return 'https://kalpak-api-o6cm.onrender.com';
    }
    return configured || 'http://localhost:4000';
  }

  webhookUrl(connectionId: string): string {
    return `${this.apiBaseUrl()}/api/v1/public/whatsapp/webhook/${connectionId}`;
  }

  async getConnection(tenantId: string): Promise<ConnectionRow | null> {
    const hit = this.cache.get(tenantId);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.row;
    const row = await this.prisma.whatsAppConnection.findUnique({ where: { tenantId } });
    if (this.cache.size > 5000) this.cache.clear();
    this.cache.set(tenantId, { at: Date.now(), row });
    return row;
  }

  private invalidate(tenantId: string) {
    this.cache.delete(tenantId);
  }

  async planAllows(tenantId: string): Promise<boolean> {
    return this.entitlements ? this.entitlements.has(tenantId, 'whatsappNotifications') : true;
  }

  /** Connected, switched on and included in the company's plan. */
  async isConnected(tenantId: string): Promise<boolean> {
    const c = await this.getConnection(tenantId);
    return Boolean(c?.isActive) && (await this.planAllows(tenantId));
  }

  /** Customer wrote to us on WhatsApp in the last 24 h (free replies allowed). */
  async windowOpen(tenantId: string, phone: string): Promise<boolean> {
    const last = await this.prisma.whatsAppMessage.findFirst({
      where: { tenantId, phone, direction: 'IN', createdAt: { gte: new Date(Date.now() - CUSTOMER_WINDOW_MS) } },
      select: { id: true },
    });
    return Boolean(last);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Sending
  // ─────────────────────────────────────────────────────────────────────────

  async send(tenantId: string, input: WhatsAppSendInput): Promise<WhatsAppSendResult> {
    const conn = await this.getConnection(tenantId);
    if (!conn) return { ok: false, error: 'WhatsApp is not connected' };
    if (!conn.isActive) return { ok: false, error: 'WhatsApp is paused. Switch it on in Settings → Customer Channels.' };
    if (!(await this.planAllows(tenantId))) {
      return { ok: false, error: 'Your plan does not include WhatsApp notifications. Upgrade to Enterprise under Subscription.' };
    }
    const to = normalizePhone(input.to);
    if (!to) return { ok: false, error: `Not a valid phone number: ${input.to}` };

    const useText = Boolean(input.preferText) || (!input.forceTemplate && (await this.windowOpen(tenantId, to)));
    const params = [
      templateParam(input.template.reference, 60),
      templateParam(input.template.update),
      templateParam(input.template.extra || 'Reply to this message to talk to our team.'),
    ];
    const body = useText
      ? { messaging_product: 'whatsapp', to, type: 'text', text: { body: input.text.slice(0, 4000), preview_url: true } }
      : {
          messaging_product: 'whatsapp',
          to,
          type: 'template',
          template: {
            name: conn.templateName,
            language: { code: conn.templateLanguage },
            components: [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }],
          },
        };
    let kind: 'TEXT' | 'TEMPLATE' = useText ? 'TEXT' : 'TEMPLATE';
    let logBody = useText ? input.text.slice(0, 4000) : `[template ${conn.templateName}] ${params.join(' | ')}`;

    let messageId: string | undefined;
    let error: string | undefined;
    try {
      const res = await fetch(`${GRAPH_URL}/${encodeURIComponent(conn.phoneNumberId)}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${decryptSecret(conn.accessTokenEnc, this.key)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      const json: any = await res.json().catch(() => ({}));
      if (res.ok && json?.messages?.[0]?.id) messageId = json.messages[0].id;
      else error = json?.error?.message || `Meta returned HTTP ${res.status}`;
    } catch (err: any) {
      error = `Could not reach WhatsApp: ${err?.message ?? err}`;
    }

    // Text refused because the customer has not written in the last 24 hours: use the template.
    if (useText && error && /131047|re-engagement|24 hours/i.test(error)) {
      try {
        const tplBody = {
          messaging_product: 'whatsapp',
          to,
          type: 'template',
          template: {
            name: conn.templateName,
            language: { code: conn.templateLanguage },
            components: [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }],
          },
        };
        const res = await fetch(`${GRAPH_URL}/${encodeURIComponent(conn.phoneNumberId)}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${decryptSecret(conn.accessTokenEnc, this.key)}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(tplBody),
          signal: AbortSignal.timeout(15_000),
        });
        const json: any = await res.json().catch(() => ({}));
        if (res.ok && json?.messages?.[0]?.id) {
          messageId = json.messages[0].id;
          error = undefined;
          kind = 'TEMPLATE';
          logBody = `[template ${conn.templateName}] ${params.join(' | ')}`;
        } else {
          error = json?.error?.message || error;
        }
      } catch {
        /* keep the text error */
      }
    }

    // Template not usable yet (in review, paused, wrong name): if the customer wrote to us in the
    // last 24 hours, Meta accepts a normal text message instead, so try that once.
    if (!useText && error && /132001|132015|132016|template/i.test(error)) {
      try {
        const res = await fetch(`${GRAPH_URL}/${encodeURIComponent(conn.phoneNumberId)}/messages`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${decryptSecret(conn.accessTokenEnc, this.key)}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'text', text: { body: input.text.slice(0, 4000), preview_url: true } }),
          signal: AbortSignal.timeout(15_000),
        });
        const json: any = await res.json().catch(() => ({}));
        if (res.ok && json?.messages?.[0]?.id) {
          messageId = json.messages[0].id;
          error = undefined;
          kind = 'TEXT';
          logBody = input.text.slice(0, 4000);
        }
      } catch {
        /* keep the template error */
      }
    }

    await this.prisma.whatsAppMessage
      .create({
        data: {
          tenantId,
          direction: 'OUT',
          phone: to,
          ticketId: input.ticketId ?? null,
          waMessageId: messageId ?? null,
          kind,
          body: logBody,
          status: error ? 'FAILED' : 'SENT',
          error: error ?? null,
        },
      })
      .catch((err) => logger.warn({ err: String(err) }, '[WhatsApp] could not log message'));

    if (error) {
      logger.warn({ tenantId, to, kind, error }, '[WhatsApp] send failed');
      await this.prisma.whatsAppConnection.updateMany({ where: { tenantId }, data: { lastError: error.slice(0, 500) } }).catch(() => undefined);
      this.invalidate(tenantId);
      return { ok: false, kind, error };
    }
    if (conn.lastError) {
      await this.prisma.whatsAppConnection.updateMany({ where: { tenantId }, data: { lastError: null } }).catch(() => undefined);
      this.invalidate(tenantId);
    }
    return { ok: true, kind, messageId };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Company settings
  // ─────────────────────────────────────────────────────────────────────────

  async view(tenantId: string) {
    const [conn, allowed] = await Promise.all([
      this.prisma.whatsAppConnection.findUnique({ where: { tenantId } }),
      this.planAllows(tenantId),
    ]);
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const stats = conn
      ? await this.prisma.whatsAppMessage.groupBy({
          by: ['direction', 'status'],
          where: { tenantId, createdAt: { gte: since } },
          _count: { _all: true },
        })
      : [];
    const count = (direction: string, statuses?: string[]) =>
      stats
        .filter((s: any) => s.direction === direction && (!statuses || statuses.includes(s.status)))
        .reduce((n: number, s: any) => n + s._count._all, 0);
    return {
      planAllows: allowed,
      connected: Boolean(conn),
      template: TEMPLATE_GUIDE,
      connection: conn
        ? {
            id: conn.id,
            phoneNumberId: conn.phoneNumberId,
            businessAccountId: conn.businessAccountId,
            displayPhone: conn.displayPhone,
            verifiedName: conn.verifiedName,
            templateName: conn.templateName,
            templateLanguage: conn.templateLanguage,
            isActive: conn.isActive,
            lastError: conn.lastError,
            lastInboundAt: conn.lastInboundAt,
            webhookUrl: this.webhookUrl(conn.id),
            verifyToken: conn.verifyToken,
          }
        : null,
      last30Days: conn
        ? { sent: count('OUT', ['SENT', 'DELIVERED', 'READ']), failed: count('OUT', ['FAILED']), received: count('IN') }
        : null,
    };
  }

  async connect(tenantId: string, input: ConnectWhatsAppInput) {
    if (!(await this.planAllows(tenantId))) {
      throw new BadRequestException('WhatsApp is not included in your plan. Upgrade to Enterprise or ask Kalpak.');
    }
    const existing = await this.prisma.whatsAppConnection.findUnique({ where: { tenantId } });
    const phoneNumberId = String(input.phoneNumberId ?? '').trim();
    if (!/^\d{5,40}$/.test(phoneNumberId)) throw new BadRequestException('Phone number ID must be the number shown in Meta (digits only).');
    const accessToken = input.accessToken?.trim() || (existing ? decryptSecret(existing.accessTokenEnc, this.key) : '');
    const appSecret = input.appSecret?.trim() || (existing ? decryptSecret(existing.appSecretEnc, this.key) : '');
    if (!accessToken) throw new BadRequestException('Access token is required.');
    if (!appSecret) throw new BadRequestException('App secret is required (it lets Kalpak check that messages really come from Meta).');
    const templateName = (input.templateName?.trim() || existing?.templateName || TEMPLATE_GUIDE.name).toLowerCase();
    if (!/^[a-z0-9_]{1,100}$/.test(templateName)) throw new BadRequestException('Template name: lower-case letters, digits and _ only.');
    const templateLanguage = input.templateLanguage?.trim() || existing?.templateLanguage || 'en';
    if (!/^[a-z]{2,3}(_[A-Z]{2})?$/.test(templateLanguage)) throw new BadRequestException('Template language looks like "en" or "en_US".');

    // Check the number and token with Meta before saving
    let info: any;
    try {
      const res = await fetch(`${GRAPH_URL}/${phoneNumberId}?fields=display_phone_number,verified_name`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        signal: AbortSignal.timeout(15_000),
      });
      info = await res.json().catch(() => ({}));
      if (!res.ok) throw new BadRequestException(`Meta did not accept these details: ${info?.error?.message || `HTTP ${res.status}`}`);
    } catch (err) {
      if (err instanceof BadRequestException) throw err;
      throw new BadRequestException(`Could not reach Meta to check the details: ${(err as Error)?.message ?? err}`);
    }

    const data = {
      phoneNumberId,
      businessAccountId: input.businessAccountId?.trim() || null,
      displayPhone: info?.display_phone_number ?? null,
      verifiedName: info?.verified_name ?? null,
      accessTokenEnc: encryptSecret(accessToken, this.key),
      appSecretEnc: encryptSecret(appSecret, this.key),
      templateName,
      templateLanguage,
      isActive: true,
      lastError: null,
    };
    await this.prisma.whatsAppConnection.upsert({
      where: { tenantId },
      create: { tenantId, verifyToken: randomBytes(24).toString('hex'), ...data },
      update: data,
    });
    this.invalidate(tenantId);
    return this.view(tenantId);
  }

  /** The WhatsApp Business Account the token is allowed to manage (from Meta's token info). */
  private async findBusinessAccountId(token: string): Promise<string | null> {
    try {
      const res = await fetch(`${GRAPH_URL}/debug_token?input_token=${encodeURIComponent(token)}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(15_000),
      });
      const json: any = await res.json().catch(() => ({}));
      const scopes: any[] = json?.data?.granular_scopes ?? [];
      const ids =
        scopes.find((x) => x?.scope === 'whatsapp_business_management')?.target_ids ??
        scopes.find((x) => x?.scope === 'whatsapp_business_messaging')?.target_ids ??
        [];
      const id = ids.map(String).find((v: string) => /^\d{5,40}$/.test(v));
      return id ?? null;
    } catch {
      return null;
    }
  }

  /** Meta's ready-made "hello_world" template (exists on every test account): proves the connection works. */
  private async sendHelloWorld(tenantId: string, to: string): Promise<boolean> {
    const conn = await this.getConnection(tenantId);
    if (!conn) return false;
    try {
      const res = await fetch(`${GRAPH_URL}/${encodeURIComponent(conn.phoneNumberId)}/messages`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${decryptSecret(conn.accessTokenEnc, this.key)}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          messaging_product: 'whatsapp',
          to,
          type: 'template',
          template: { name: 'hello_world', language: { code: 'en_US' } },
        }),
        signal: AbortSignal.timeout(15_000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  /**
   * "Set up template for me": looks up the company's template in Meta with its own token.
   * Approved → fixes the language in Kalpak if needed. Missing → creates it in Meta (Utility,
   * our standard text). Pending / rejected → says so. Needs the WhatsApp Business Account ID.
   */
  async setupTemplate(tenantId: string) {
    const conn = await this.prisma.whatsAppConnection.findUnique({ where: { tenantId } });
    if (!conn) throw new NotFoundException('Connect WhatsApp first.');
    const token = decryptSecret(conn.accessTokenEnc, this.key);
    let waba = String(conn.businessAccountId ?? '').trim();
    if (!/^\d{5,40}$/.test(waba)) {
      // Not filled in (or something else was typed): ask Meta which account this token manages.
      waba = (await this.findBusinessAccountId(token)) ?? '';
      if (!waba) {
        throw new BadRequestException(
          `Kalpak needs your WhatsApp Business Account ID for this: the long number on Meta's "Try it out" page. Add it under "Change number or keys".`,
        );
      }
      await this.prisma.whatsAppConnection.update({ where: { tenantId }, data: { businessAccountId: waba } });
    }
    const graph = async (path: string, init?: { method: string; body: unknown }) => {
      const res = await fetch(`${GRAPH_URL}/${path}`, {
        method: init?.method ?? 'GET',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: init ? JSON.stringify(init.body) : undefined,
        signal: AbortSignal.timeout(15_000),
      }).catch((err) => {
        throw new BadRequestException(`Could not reach Meta: ${(err as Error)?.message ?? err}`);
      });
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok) throw new BadRequestException(`Meta said: ${json?.error?.error_user_msg || json?.error?.message || `HTTP ${res.status}`}`);
      return json;
    };

    const list = await graph(
      `${waba}/message_templates?name=${encodeURIComponent(conn.templateName)}&fields=name,language,status,category,rejected_reason&limit=50`,
    );
    const found: any[] = (list?.data ?? []).filter((t: any) => t?.name === conn.templateName);
    const approved = found.find((t) => t.status === 'APPROVED' && t.language === conn.templateLanguage) ?? found.find((t) => t.status === 'APPROVED');

    const done = async (status: 'READY' | 'PENDING' | 'REJECTED' | 'CREATED', message: string, language?: string) => {
      if (language && language !== conn.templateLanguage) {
        await this.prisma.whatsAppConnection.update({ where: { tenantId }, data: { templateLanguage: language, lastError: null } });
      } else if (status === 'READY') {
        await this.prisma.whatsAppConnection.update({ where: { tenantId }, data: { lastError: null } });
      }
      this.invalidate(tenantId);
      return { status, message, view: await this.view(tenantId) };
    };

    if (approved) {
      return done(
        'READY',
        approved.language === conn.templateLanguage
          ? `Template "${conn.templateName}" is approved. Click Send test.`
          : `Template "${conn.templateName}" is approved in language "${approved.language}". Kalpak now uses that language. Click Send test.`,
        approved.language,
      );
    }
    if (found.length) {
      const t = found[0];
      if (t.status === 'REJECTED') {
        return done(
          'REJECTED',
          `Meta rejected template "${conn.templateName}"${t.rejected_reason && t.rejected_reason !== 'NONE' ? ` (${t.rejected_reason})` : ''}. Change the template name under "Change number or keys" (e.g. ${conn.templateName}_2) and click this button again to create a new one.`,
        );
      }
      return done('PENDING', `Template "${conn.templateName}" is waiting for Meta's approval (${String(t.status).toLowerCase()}). This usually takes a few minutes; try Send test after that.`, t.language);
    }

    const created = await graph(`${waba}/message_templates`, {
      method: 'POST',
      body: {
        name: conn.templateName,
        language: conn.templateLanguage,
        category: 'UTILITY',
        components: [{ type: 'BODY', text: TEMPLATE_GUIDE.body, example: { body_text: [TEMPLATE_GUIDE.example] } }],
      },
    });
    const status = String(created?.status ?? 'PENDING').toUpperCase();
    return done(
      status === 'APPROVED' ? 'READY' : 'CREATED',
      status === 'APPROVED'
        ? `Template "${conn.templateName}" was created and approved. Click Send test.`
        : `Template "${conn.templateName}" was created in Meta and is waiting for approval (usually a few minutes). Then click Send test.`,
    );
  }

  async setActive(tenantId: string, isActive: boolean) {
    const res = await this.prisma.whatsAppConnection.updateMany({ where: { tenantId }, data: { isActive } });
    if (res.count === 0) throw new NotFoundException('WhatsApp is not connected');
    this.invalidate(tenantId);
    return this.view(tenantId);
  }

  async disconnect(tenantId: string) {
    await this.prisma.whatsAppConnection.deleteMany({ where: { tenantId } });
    this.invalidate(tenantId);
    return this.view(tenantId);
  }

  async sendTest(tenantId: string, phone: string) {
    const to = normalizePhone(phone);
    if (!to) throw new BadRequestException('Enter a mobile number with country code, e.g. +91 98765 43210.');
    const attempt = () =>
      this.send(tenantId, {
        to: phone,
        text: 'Test message from your support desk. WhatsApp notifications are working.',
        template: { reference: 'TEST-0001', update: 'WhatsApp notifications are connected', extra: 'This is a test message.' },
        preferText: true,
      });

    let result = await attempt();
    if (result.ok) return { ...result, hint: 'Sent. It should arrive within a minute.' };

    if (/recipient|allowed list|not in allowed/i.test(result.error ?? '')) {
      return {
        ...result,
        hint: 'With a Meta test number you can only message numbers added to the allowed list in Meta (Try it out → To → Manage phone number list).',
      };
    }

    if (/template|132001|translation/i.test(result.error ?? '')) {
      // Repair the template by ourselves: fix the language, or create it in Meta.
      let setup: { status: string; message: string } | null = null;
      let setupError: string | null = null;
      try {
        setup = await this.setupTemplate(tenantId);
      } catch (err: any) {
        setupError = err?.message ?? String(err);
      }
      if (setup?.status === 'READY') {
        result = await attempt();
        if (result.ok) return { ...result, error: undefined, hint: 'Kalpak fixed the template setting. Test sent; it should arrive within a minute.' };
      }
      // The update template is not usable yet: prove the connection itself with Meta's hello_world.
      const helloOk = await this.sendHelloWorld(tenantId, to);
      const why = setup?.message ?? setupError ?? result.error;
      return {
        ...result,
        ok: false,
        connectionWorks: helloOk,
        hint: helloOk
          ? `Your WhatsApp connection works: Meta's "Hello World" test message was sent to your phone. Ticket updates need your own template: ${why}`
          : why,
      };
    }

    return { ...result, hint: undefined };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Webhook (Meta → Kalpak)
  // ─────────────────────────────────────────────────────────────────────────

  /** Meta's one-time "verify" call when the company saves the webhook URL. Returns the challenge. */
  async verifyChallenge(connectionId: string, mode: string, token: string, challenge: string): Promise<string | null> {
    if (mode !== 'subscribe' || !token || !/^[0-9a-f-]{36}$/i.test(connectionId)) return null;
    const conn = await this.prisma.whatsAppConnection.findUnique({ where: { id: connectionId }, select: { verifyToken: true } });
    if (!conn || !safeEqual(conn.verifyToken, token)) return null;
    return challenge;
  }

  /** Checks Meta's X-Hub-Signature-256 with the company's app secret. Returns the connection or null. */
  async verifySignature(connectionId: string, rawBody: Buffer | undefined, signature: string | undefined) {
    if (!rawBody || !signature?.startsWith('sha256=') || !/^[0-9a-f-]{36}$/i.test(connectionId)) return null;
    const conn = await this.prisma.whatsAppConnection.findUnique({ where: { id: connectionId } });
    if (!conn) return null;
    const expected = 'sha256=' + createHmac('sha256', decryptSecret(conn.appSecretEnc, this.key)).update(rawBody).digest('hex');
    return safeEqual(expected, signature) ? conn : null;
  }

  /** Delivery receipts: sent → delivered → read, or failed with Meta's reason. */
  async applyStatuses(tenantId: string, statuses: any[]) {
    const rank: Record<string, number> = { SENT: 1, DELIVERED: 2, READ: 3, FAILED: 4 };
    for (const s of statuses ?? []) {
      const status = String(s?.status ?? '').toUpperCase();
      if (!s?.id || !rank[status]) continue;
      const row = await this.prisma.whatsAppMessage.findFirst({ where: { tenantId, waMessageId: String(s.id) }, select: { id: true, status: true } });
      if (!row || (rank[row.status] ?? 0) >= rank[status]!) continue;
      await this.prisma.whatsAppMessage.update({
        where: { id: row.id },
        data: { status, error: status === 'FAILED' ? String(s?.errors?.[0]?.title ?? s?.errors?.[0]?.message ?? 'Failed').slice(0, 500) : undefined },
      });
    }
  }

  async markInbound(tenantId: string) {
    await this.prisma.whatsAppConnection.updateMany({ where: { tenantId }, data: { lastInboundAt: new Date() } });
    this.invalidate(tenantId);
  }
}

function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}
