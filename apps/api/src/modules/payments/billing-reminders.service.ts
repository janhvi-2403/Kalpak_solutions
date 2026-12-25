/**
 * Billing lifecycle, every hour on one API instance (database lease):
 *
 * 1. Company status follows payment: TRIAL/ACTIVE -> EXPIRED when the trial or plan (plus grace
 *    days) ends unpaid, EXPIRED -> ACTIVE once paid (tenant-lifecycle.ts). Suspended and
 *    deactivated companies are left alone.
 * 2. Reminders to company admins (bell + e-mail): trial 3 days and 1 day before the end and when
 *    it ends; paid plan 7 days and 1 day before, when the grace days start, and when paused.
 *    Sent between 9 am and 8 pm India time. Each is sent once (key kept in
 *    tenant.settings.billingReminders); a missed day is caught up at the next run.
 *    Billing e-mails always come from Kalpak's own mailer and are sent even when the company
 *    switched its e-mail notifications off.
 * 3. One daily summary e-mail to the platform super admins.
 */
import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { hostname } from 'os';
import { randomBytes } from 'crypto';
import { SystemRole } from '@kalpak/types';
import { PrismaService } from '../../core/database/prisma.service';
import { Entitlements, EntitlementsService } from '../../core/entitlements/entitlements.service';
import { NotificationsService } from '../notifications/notifications.service';
import { MailService } from '../../core/mail/mail.service';
import { LONG_UNPAID_DAYS, StatusChange, expiredText, syncTenantStatus } from '../../core/billing/tenant-lifecycle';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LEASE_NAME = 'billing-reminders';
const LEASE_SECONDS = 50 * 60;
const KEEP_KEYS = 30;
const DIGEST_KEY = 'billing-digest';

/** Hour of the day in India (0-23). */
export const istHour = (d: Date) =>
  Number(new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23', timeZone: 'Asia/Kolkata' }).format(d));
const istDay = (d: Date) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(d);
/** Billing e-mails go out in the day only (9 am - 8 pm India time). */
export const inSendingHours = (d: Date) => istHour(d) >= 9 && istHour(d) < 20;

const esc = (v: string) => v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function billingEmailHtml(title: string, message: string, link: string, button: string) {
  return `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#0f172a">
  <h2 style="margin:0 0 12px;font-size:18px">${esc(title)}</h2>
  <p style="font-size:14px;line-height:1.6;margin:0 0 20px">${esc(message)}</p>
  <a href="${esc(link)}" style="display:inline-block;background:#ea580c;color:#fff;text-decoration:none;font-weight:bold;font-size:14px;padding:10px 18px;border-radius:8px">${esc(button)}</a>
  <p style="font-size:12px;color:#64748b;margin-top:24px">Kalpak Solutions &middot; billing notice for your company account</p>
</div>`;
}

export interface BillingReminder {
  key: string;
  title: string;
  message: string;
}

const dateText = (d: Date) => d.toLocaleDateString('en-IN', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Asia/Kolkata' });
const daysLeft = (end: Date, now: Date) => Math.ceil((end.getTime() - now.getTime()) / DAY);

/**
 * The reminder a company should get now, if any. Pure: decided from its plan state.
 * `paidEndsAt`: end of the running (or just-ended) paid plan; `renewed`: a next plan is already paid.
 */
export function billingReminderFor(
  ent: Pick<Entitlements, 'access' | 'source' | 'trialEndsAt' | 'graceEndsAt' | 'trialDenied'> & { custom?: boolean },
  paid: { endsAt: Date | null; renewed: boolean; everPaid: boolean },
  now = new Date(),
): BillingReminder | null {
  const choose = 'Choose a plan under Subscription';

  if (ent.source === 'TRIAL' && ent.trialEndsAt) {
    const end = new Date(ent.trialEndsAt);
    const left = daysLeft(end, now);
    const tag = end.toISOString().slice(0, 10);
    if (left <= 1) {
      return { key: `trial-1:${tag}`, title: 'Your free trial ends tomorrow', message: `Your Kalpak free trial ends on ${dateText(end)}. ${choose} to keep everything working without a break.` };
    }
    if (left <= 3) {
      return { key: `trial-3:${tag}`, title: `Your free trial ends in ${left} days`, message: `Your Kalpak free trial ends on ${dateText(end)}. ${choose} to keep every feature. Your data stays as it is.` };
    }
    return null;
  }

  // Custom company (set up by Kalpak): nothing to buy; Kalpak extends the access
  if (ent.custom && paid.endsAt) {
    const tag = paid.endsAt.toISOString().slice(0, 10);
    const ask = 'Contact Kalpak to extend it.';
    if (ent.source === 'SUBSCRIPTION') {
      const left = daysLeft(paid.endsAt, now);
      if (left <= 1) return { key: `custom-1:${tag}`, title: 'Your Kalpak access ends tomorrow', message: `Your company's Kalpak access ends on ${dateText(paid.endsAt)}. ${ask}` };
      if (left <= 7) return { key: `custom-7:${tag}`, title: `Your Kalpak access ends in ${left} days`, message: `Your company's Kalpak access ends on ${dateText(paid.endsAt)}. ${ask}` };
      return null;
    }
    if (ent.access === 'GRACE' && ent.graceEndsAt) {
      return {
        key: `custom-grace:${tag}`,
        title: 'Your Kalpak access has ended',
        message: `Your company's Kalpak access ended on ${dateText(paid.endsAt)}. Everything keeps working until ${dateText(new Date(ent.graceEndsAt))}; after that the account becomes read-only. ${ask}`,
      };
    }
    if (ent.access === 'BLOCKED') {
      return {
        key: `custom-paused:${tag}`,
        title: 'Your account is paused',
        message: `Your company's Kalpak access has ended. The account is read-only and customers cannot raise new requests. ${ask} All your data is kept.`,
      };
    }
    return null;
  }

  if (ent.source === 'SUBSCRIPTION' && paid.endsAt && !paid.renewed) {
    const left = daysLeft(paid.endsAt, now);
    const tag = paid.endsAt.toISOString().slice(0, 10);
    if (left <= 1) {
      return { key: `renew-1:${tag}`, title: 'Your plan ends tomorrow', message: `Your Kalpak plan ends on ${dateText(paid.endsAt)}. Renew under Subscription to avoid any interruption.` };
    }
    if (left <= 7) {
      return { key: `renew-7:${tag}`, title: `Your plan ends in ${left} days`, message: `Your Kalpak plan ends on ${dateText(paid.endsAt)}. Renew under Subscription to keep working without a break.` };
    }
    return null;
  }

  if (ent.access === 'GRACE' && ent.graceEndsAt && paid.endsAt) {
    const grace = new Date(ent.graceEndsAt);
    return {
      key: `grace:${paid.endsAt.toISOString().slice(0, 10)}`,
      title: 'Your plan has ended — renew to avoid a pause',
      message: `Your Kalpak plan ended on ${dateText(paid.endsAt)}. Everything keeps working until ${dateText(grace)}; after that the account becomes read-only until you renew under Subscription.`,
    };
  }

  if (ent.access === 'BLOCKED') {
    if (ent.trialDenied) return null; // told at sign-up; they have not started
    if (paid.everPaid && paid.endsAt) {
      return {
        key: `paused:${paid.endsAt.toISOString().slice(0, 10)}`,
        title: 'Your account is paused',
        message: 'Your Kalpak plan has ended and the renewal days are over. The account is read-only and customers cannot raise new requests. Renew under Subscription to continue; all your data is kept.',
      };
    }
    if (ent.trialEndsAt) {
      return {
        key: `trial-ended:${ent.trialEndsAt.slice(0, 10)}`,
        title: 'Your free trial has ended',
        message: 'Your Kalpak free trial has ended. The account is read-only and customers cannot raise new requests until you choose a plan under Subscription. All your data is kept.',
      };
    }
  }
  return null;
}

@Injectable()
export class BillingRemindersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(BillingRemindersService.name);
  private readonly holder = `${hostname()}-${process.pid}-${randomBytes(4).toString('hex')}`.slice(0, 100);
  private timer: ReturnType<typeof setInterval> | null = null;
  private first: ReturnType<typeof setTimeout> | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
    @Optional() private readonly entitlements?: EntitlementsService,
    @Optional() private readonly mail?: MailService,
  ) {}

  onModuleInit() {
    if (process.env.NODE_ENV === 'test' || process.env.DISABLE_TICKET_AUTOMATION === 'true') return;
    this.first = setTimeout(() => void this.tick(), 2 * 60_000);
    this.timer = setInterval(() => void this.tick(), HOUR);
    this.first.unref?.();
    this.timer.unref?.();
  }

  onModuleDestroy() {
    if (this.first) clearTimeout(this.first);
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const rows = await this.prisma.$queryRaw<{ holder: string }[]>`
        INSERT INTO scheduler_leases (name, holder, lease_until)
        VALUES (${LEASE_NAME}, ${this.holder}, now() + (${LEASE_SECONDS}::int * interval '1 second'))
        ON CONFLICT (name) DO UPDATE
          SET holder = EXCLUDED.holder, lease_until = EXCLUDED.lease_until
          WHERE scheduler_leases.lease_until < now() OR scheduler_leases.holder = EXCLUDED.holder
        RETURNING holder`;
      if (rows.length === 0) return;
      const r = await this.runOnce();
      if (r.sent > 0 || r.changes.length > 0) {
        this.logger.log(`Billing pass: ${r.changes.length} status change(s), ${r.sent} reminder(s)`);
      }
    } catch (err) {
      this.logger.error(`Billing pass failed: ${err}`);
    } finally {
      this.running = false;
    }
  }

  /** One pass over every company. Public for tests. */
  async runOnce(now = new Date()): Promise<{ sent: number; changes: StatusChange[] }> {
    const changes: StatusChange[] = [];
    if (!this.entitlements) return { sent: 0, changes };
    const daytime = inSendingHours(now);
    const tenants = await this.prisma.tenant.findMany({
      where: { deletedAt: null, status: { in: ['ACTIVE', 'TRIAL', 'EXPIRED'] as any } },
      select: { id: true },
    });
    const endingSoon: { name: string; endsAt: Date }[] = [];
    // Custom companies (set up by Kalpak) whose access ends within 7 days: the super admin extends them
    const customEnding: { name: string; endsAt: Date }[] = [];
    let sent = 0;
    for (const { id } of tenants) {
      try {
        const change = await syncTenantStatus(this.prisma, this.entitlements, id, now);
        if (change) changes.push(change);

        const t = await this.prisma.tenant.findUnique({ where: { id }, select: { name: true, status: true, settings: true } });
        if (!t) continue;
        const ent = await this.entitlements.get(id);
        if (ent.source === 'TRIAL' && ent.trialEndsAt) {
          const end = new Date(ent.trialEndsAt);
          if (end.getTime() - now.getTime() <= DAY) endingSoon.push({ name: t.name, endsAt: end });
        }
        if (ent.custom && ent.source === 'SUBSCRIPTION') {
          const run = await this.prisma.subscription.findFirst({ where: { tenantId: id, status: 'ACTIVE' }, orderBy: { endsAt: 'desc' }, select: { endsAt: true } });
          if (run && run.endsAt.getTime() - now.getTime() <= 7 * DAY) customEnding.push({ name: t.name, endsAt: run.endsAt });
        }
        if (!daytime) continue;

        const lastOf = (status: 'ACTIVE' | 'EXPIRED') =>
          this.prisma.subscription.findFirst({ where: { tenantId: id, status }, orderBy: { endsAt: 'desc' }, select: { endsAt: true } });
        const [active, scheduled, everPaid] = await Promise.all([
          lastOf('ACTIVE'),
          this.prisma.subscription.count({ where: { tenantId: id, status: 'SCHEDULED' } }),
          this.prisma.subscription.count({ where: { tenantId: id, status: { in: ['ACTIVE', 'EXPIRED'] as any } } }),
        ]);
        const latest = active ?? (await lastOf('EXPIRED'));
        const reminder = billingReminderFor(ent, { endsAt: latest?.endsAt ?? null, renewed: scheduled > 0, everPaid: everPaid > 0 }, now);
        if (!reminder) continue;
        const settings = (t.settings ?? {}) as Record<string, unknown>;
        const done = Array.isArray(settings.billingReminders) ? (settings.billingReminders as string[]) : [];
        if (done.includes(reminder.key)) continue;
        // Mark first, so a failure while sending never repeats the reminder every hour.
        await this.prisma.tenant.update({
          where: { id },
          data: { settings: { ...settings, billingReminders: [...done, reminder.key].slice(-KEEP_KEYS) } as any },
        });
        await this.notifyCompany(id, settings, reminder);
        sent++;
      } catch (err) {
        this.logger.warn(`Billing pass failed for ${id}: ${err}`);
      }
    }
    if (daytime) await this.sendDigest(now, endingSoon, customEnding).catch((err) => this.logger.warn(`Billing summary failed: ${err}`));
    return { sent, changes };
  }

  /** Bell for each company admin; one e-mail to the admins and the company's business address. */
  private async notifyCompany(tenantId: string, settings: Record<string, unknown>, r: BillingReminder) {
    const admins = await this.prisma.tenantMembership.findMany({
      where: { tenantId, role: { name: SystemRole.CLIENT_ADMIN } },
      select: { userId: true, user: { select: { email: true, isActive: true } } },
    });
    for (const a of admins) {
      await this.notifications.createNotification({
        tenantId,
        userId: a.userId,
        type: 'SYSTEM_ALERT' as any,
        title: r.title,
        message: r.message,
        link: '/dashboard/subscription',
        metadata: { billingReminder: r.key },
      });
    }
    const to = new Set<string>();
    for (const a of admins) if (a.user?.isActive !== false && a.user?.email) to.add(a.user.email.trim().toLowerCase());
    if (typeof settings.businessEmail === 'string' && settings.businessEmail.includes('@')) to.add(settings.businessEmail.trim().toLowerCase());
    if (!this.mail || to.size === 0) return;
    const link = `${this.notifications.getWebBaseUrl()}/dashboard/subscription`;
    await this.mail
      .sendEmail({
        to: [...to],
        subject: r.title,
        text: r.key.startsWith('custom-') ? `${r.message}\n\nOpen Kalpak: ${link}` : `${r.message}\n\nChoose or renew your plan: ${link}`,
        html: billingEmailHtml(r.title, r.message, link, r.key.startsWith('custom-') ? 'Open Kalpak' : 'Choose a plan'),
      })
      .catch((err) => this.logger.warn(`Billing e-mail failed for ${tenantId}: ${err}`));
  }

  /**
   * Once a day: tells the super admins which trials end within a day, which companies were paused
   * since the last summary, and which have been unpaid for LONG_UNPAID_DAYS (to decide about).
   */
  private async sendDigest(now: Date, endingSoon: { name: string; endsAt: Date }[], customEnding: { name: string; endsAt: Date }[] = []) {
    if (!this.mail) return;
    const today = istDay(now);
    const row = await this.prisma.platformSetting.findUnique({ where: { key: DIGEST_KEY } });
    const last = (row?.value ?? {}) as { day?: string; at?: string };
    if (last.day === today) return;
    const since = last.at ? new Date(last.at) : new Date(now.getTime() - DAY);
    await this.prisma.platformSetting.upsert({
      where: { key: DIGEST_KEY },
      create: { key: DIGEST_KEY, value: { day: today, at: now.toISOString() } },
      update: { value: { day: today, at: now.toISOString() } },
    });

    const expired = await this.prisma.tenant.findMany({
      where: { deletedAt: null, status: 'EXPIRED' as any },
      select: { name: true, settings: true },
    });
    const pausedNow: string[] = [];
    const longUnpaid: string[] = [];
    for (const t of expired) {
      const s = (t.settings ?? {}) as Record<string, unknown>;
      const at = typeof s.expiredAt === 'string' ? new Date(s.expiredAt) : null;
      if (!at) continue;
      if (at > since) pausedNow.push(`${t.name} (${expiredText(s.expiredReason)})`);
      const days = Math.floor((now.getTime() - at.getTime()) / DAY);
      if (days >= LONG_UNPAID_DAYS && days < LONG_UNPAID_DAYS + Math.max(1, Math.ceil((now.getTime() - since.getTime()) / DAY))) {
        longUnpaid.push(`${t.name} (unpaid ${days} days)`);
      }
    }
    if (endingSoon.length === 0 && customEnding.length === 0 && pausedNow.length === 0 && longUnpaid.length === 0) return;

    const admins = await this.prisma.user.findMany({ where: { isSuperAdmin: true, isActive: true }, select: { email: true } });
    const to = admins.map((a) => a.email).filter(Boolean);
    if (to.length === 0) return;
    const section = (title: string, items: string[]) =>
      items.length ? `<h3 style="font-size:14px;margin:16px 0 6px">${esc(title)}</h3><ul style="font-size:13px;margin:0;padding-left:18px">${items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>` : '';
    const trials = endingSoon.map((t) => `${t.name} (ends ${dateText(t.endsAt)})`);
    const customs = customEnding.map((t) => `${t.name} (ends ${dateText(t.endsAt)})`);
    const link = `${this.notifications.getWebBaseUrl()}/super-admin`;
    const html = `<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:24px;color:#0f172a">
  <h2 style="margin:0 0 8px;font-size:18px">Kalpak billing summary, ${esc(dateText(now))}</h2>
  ${section('Free trials ending within a day', trials)}
  ${section('Custom companies whose access ends within 7 days (extend under Tenants)', customs)}
  ${section('Paused since the last summary (trial or plan ended unpaid)', pausedNow)}
  ${section(`Unpaid for ${LONG_UNPAID_DAYS} days: decide whether to deactivate`, longUnpaid)}
  <p style="margin-top:20px"><a href="${esc(link)}" style="color:#ea580c;font-weight:bold">Open Clients in Super admin</a></p>
</div>`;
    const text = [
      trials.length ? `Free trials ending within a day: ${trials.join(', ')}` : '',
      customs.length ? `Custom companies ending within 7 days: ${customs.join(', ')}` : '',
      pausedNow.length ? `Paused: ${pausedNow.join(', ')}` : '',
      longUnpaid.length ? `Unpaid ${LONG_UNPAID_DAYS}+ days: ${longUnpaid.join(', ')}` : '',
    ].filter(Boolean).join('\n');
    await this.mail.sendEmail({ to, subject: `Kalpak billing summary: ${dateText(now)}`, text, html });
  }
}
