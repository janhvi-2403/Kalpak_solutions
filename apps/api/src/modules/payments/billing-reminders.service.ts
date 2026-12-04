/**
 * Tells company admins (bell + e-mail) before and when their free trial or paid plan ends, the
 * way SaaS products do: trial 3 days and 1 day before the end and on the day it ends; paid plan
 * 7 days and 1 day before, when the grace days start, and when the account is paused.
 *
 * Runs every hour on one API instance (database lease). Each reminder is sent once: its key is
 * stored on the company (tenant.settings.billingReminders).
 */
import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { hostname } from 'os';
import { randomBytes } from 'crypto';
import { SystemRole } from '@kalpak/types';
import { PrismaService } from '../../core/database/prisma.service';
import { Entitlements, EntitlementsService } from '../../core/entitlements/entitlements.service';
import { NotificationsService } from '../notifications/notifications.service';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LEASE_NAME = 'billing-reminders';
const LEASE_SECONDS = 50 * 60;
const KEEP_KEYS = 30;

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
  ent: Pick<Entitlements, 'access' | 'source' | 'trialEndsAt' | 'graceEndsAt' | 'trialDenied'>,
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
      const sent = await this.runOnce();
      if (sent > 0) this.logger.log(`Billing reminders sent: ${sent}`);
    } catch (err) {
      this.logger.error(`Billing reminders pass failed: ${err}`);
    } finally {
      this.running = false;
    }
  }

  /** One pass over every company. Returns how many reminders were sent. Public for tests. */
  async runOnce(now = new Date()): Promise<number> {
    if (!this.entitlements) return 0;
    const tenants = await this.prisma.tenant.findMany({
      where: { deletedAt: null, status: { in: ['ACTIVE', 'TRIAL'] as any } },
      select: { id: true, settings: true },
    });
    let sent = 0;
    for (const t of tenants) {
      try {
        const ent = await this.entitlements.get(t.id);
        const lastOf = (status: 'ACTIVE' | 'EXPIRED') =>
          this.prisma.subscription.findFirst({ where: { tenantId: t.id, status }, orderBy: { endsAt: 'desc' }, select: { endsAt: true } });
        const [active, scheduled, everPaid] = await Promise.all([
          lastOf('ACTIVE'),
          this.prisma.subscription.count({ where: { tenantId: t.id, status: 'SCHEDULED' } }),
          this.prisma.subscription.count({ where: { tenantId: t.id, status: { in: ['ACTIVE', 'EXPIRED'] as any } } }),
        ]);
        const latest = active ?? (await lastOf('EXPIRED'));
        const reminder = billingReminderFor(ent, { endsAt: latest?.endsAt ?? null, renewed: scheduled > 0, everPaid: everPaid > 0 }, now);
        if (!reminder) continue;
        const settings = (t.settings ?? {}) as Record<string, unknown>;
        const done = Array.isArray(settings.billingReminders) ? (settings.billingReminders as string[]) : [];
        if (done.includes(reminder.key)) continue;
        // Mark first, so a failure while sending never repeats the reminder every hour.
        await this.prisma.tenant.update({
          where: { id: t.id },
          data: { settings: { ...settings, billingReminders: [...done, reminder.key].slice(-KEEP_KEYS) } as any },
        });
        await this.notifyAdmins(t.id, reminder);
        sent++;
      } catch (err) {
        this.logger.warn(`Billing reminder failed for ${t.id}: ${err}`);
      }
    }
    return sent;
  }

  private async notifyAdmins(tenantId: string, r: BillingReminder) {
    const admins = await this.prisma.tenantMembership.findMany({
      where: { tenantId, role: { name: SystemRole.CLIENT_ADMIN } },
      select: { userId: true },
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
      await this.notifications
        .emailStaff({ tenantId, userId: a.userId, subject: r.title, message: r.message })
        .catch((err) => this.logger.warn(`Billing reminder e-mail failed for ${tenantId}: ${err}`));
    }
  }
}
