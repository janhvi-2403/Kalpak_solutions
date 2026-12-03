/**
 * Resolution deadlines (SLA) per ticket priority, like help-desk SLA policies:
 * a Critical ticket must be fixed within hours, a Low one within days.
 */
export type TicketPriorityName = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';

export interface SlaPolicy {
  slaHoursCritical?: number | null;
  slaHoursHigh?: number | null;
  slaHoursMedium?: number | null;
  slaHoursLow?: number | null;
}

export const DEFAULT_SLA_HOURS: Record<TicketPriorityName, number> = {
  CRITICAL: 4,
  HIGH: 24,
  MEDIUM: 72,
  LOW: 120,
};

const HOUR = 60 * 60 * 1000;

export function slaHoursFor(policy: SlaPolicy | null | undefined, priority: string | null | undefined): number {
  const p = (priority ?? 'MEDIUM').toUpperCase() as TicketPriorityName;
  const configured =
    p === 'CRITICAL'
      ? policy?.slaHoursCritical
      : p === 'HIGH'
        ? policy?.slaHoursHigh
        : p === 'LOW'
          ? policy?.slaHoursLow
          : policy?.slaHoursMedium;
  return configured && configured > 0 ? configured : DEFAULT_SLA_HOURS[p] ?? DEFAULT_SLA_HOURS.MEDIUM;
}

export function computeDueAt(start: Date, policy: SlaPolicy | null | undefined, priority: string | null | undefined): Date {
  return new Date(start.getTime() + slaHoursFor(policy, priority) * HOUR);
}

/**
 * How long after the deadline an overdue ticket goes to the department head, then the admins.
 * Scales with the priority: half the SLA window (between 1 hour and 1 day) for the head, twice
 * that for the admins. Critical (4h) escalates after 2h / 4h; Medium (72h) after 1 / 2 days.
 */
export interface EscalationSettings {
  escalationEnabled?: boolean | null;
  escalateHeadAfterHours?: number | null;
  escalateAdminsAfterHours?: number | null;
}

/** Far enough in the future that a step never fires (escalation switched off). */
const NEVER = 100 * 365 * 24 * HOUR;

/**
 * How long after the deadline a ticket goes to the department head, then to admins.
 * Automatic (default): half the priority's deadline, between 1 h and 24 h; admins at twice that.
 * A company can set fixed hours instead, or switch escalation off (only the assignee is reminded).
 */
export function escalationDelaysMs(slaHours: number, settings?: EscalationSettings | null): { head: number; admins: number } {
  if (settings?.escalationEnabled === false) return { head: NEVER, admins: NEVER };
  const autoHead = Math.min(24 * HOUR, Math.max(HOUR, (slaHours * HOUR) / 2));
  const head = settings?.escalateHeadAfterHours ? settings.escalateHeadAfterHours * HOUR : autoHead;
  const admins = settings?.escalateAdminsAfterHours ? settings.escalateAdminsAfterHours * HOUR : head * 2;
  // Admins never hear before the head does
  return { head, admins: Math.max(admins, head) };
}

/** Whole days, for the legacy per-ticket "tolerable open days" field. */
export function slaDays(hours: number): number {
  return Math.max(1, Math.ceil(hours / 24));
}
