/**
 * Pure selection logic for automatic ticket assignment (no database access, fully unit-tested).
 *
 * Modelled on Freshdesk load-balanced/skill-based assignment, Zendesk omnichannel routing and
 * ServiceNow Advanced Work Assignment:
 *   1. only available employees with spare capacity are eligible
 *   2. (skills mode) prefer employees whose skills match the ticket; if nobody matches, use everyone
 *   3. (optional) the technician who last served this machine/customer, if not much busier
 *      than the least busy one (continuity, like Zendesk/ServiceNow "sticky" assignment)
 *   4. fewest open tickets wins
 *   5. tie -> whoever has waited longest since their last assignment (fair rotation)
 */

/** The previous technician is preferred while they have at most this many more open tickets. */
export const PREVIOUS_TECH_SLACK = 2;
export interface AssignmentCandidate {
  userId: string;
  skills: string[];
  /** Per-person cap; null means use the company default. */
  maxOpenTickets: number | null;
  lastAssignedAt: Date | null;
}

export interface AssignmentPickInput {
  candidates: AssignmentCandidate[];
  openTickets: Map<string, number>;
  defaultCapacity: number;
  /** Text describing the ticket (category, product, title) used for skill matching. */
  ticketText: string;
  useSkills: boolean;
  /** Who served this machine/customer before, most recent first */
  previousUserIds?: string[];
}

export interface AssignmentPick {
  userId: string;
  matchedSkill: string | null;
  openTickets: number;
  /** Chosen because they served this machine/customer before */
  previous?: boolean;
}

export interface RankedAssignee extends AssignmentPick {
  /** Plain-language reason, e.g. 'skill "PLC" · 2 open tickets' */
  reason: string;
}

/** Whole-word, case-insensitive match of a skill tag inside the ticket text. */
export function skillMatches(skill: string, ticketText: string): boolean {
  const s = skill.trim().toLowerCase();
  if (s.length < 2) return false;
  const escaped = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(ticketText.toLowerCase());
}

/** Every eligible employee, best first (the first one is who automatic assignment picks). */
export function rankAssignees(input: AssignmentPickInput): RankedAssignee[] {
  const load = (id: string) => input.openTickets.get(id) ?? 0;
  const withSpareCapacity = input.candidates.filter((c) => load(c.userId) < (c.maxOpenTickets ?? input.defaultCapacity));
  if (withSpareCapacity.length === 0) return [];

  let pool = withSpareCapacity.map((c) => ({
    candidate: c,
    matchedSkill: input.useSkills ? c.skills.find((sk) => skillMatches(sk, input.ticketText)) ?? null : null,
  }));
  if (input.useSkills) {
    const skilled = pool.filter((p) => p.matchedSkill);
    if (skilled.length > 0) pool = skilled;
  }

  pool.sort((a, b) => {
    const loadDiff = load(a.candidate.userId) - load(b.candidate.userId);
    if (loadDiff !== 0) return loadDiff;
    const aTime = a.candidate.lastAssignedAt?.getTime() ?? 0; // never assigned = waited longest
    const bTime = b.candidate.lastAssignedAt?.getTime() ?? 0;
    if (aTime !== bTime) return aTime - bTime;
    return a.candidate.userId.localeCompare(b.candidate.userId); // deterministic
  });

  // Continuity: the person who served this machine/customer before goes first, if free enough.
  // They may come from outside the skill-matched pool (they have fixed this very machine).
  let previousId: string | null = null;
  const minLoad = pool.length > 0 ? load(pool[0]!.candidate.userId) : 0;
  for (const id of input.previousUserIds ?? []) {
    const c = withSpareCapacity.find((x) => x.userId === id);
    if (c && load(id) <= minLoad + PREVIOUS_TECH_SLACK) {
      previousId = id;
      if (!pool.some((p) => p.candidate.userId === id)) pool.push({ candidate: c, matchedSkill: null });
      pool.sort((a, b) => (a.candidate.userId === id ? -1 : b.candidate.userId === id ? 1 : 0));
      break;
    }
  }

  return pool.map((p) => {
    const open = load(p.candidate.userId);
    const previous = p.candidate.userId === previousId;
    const parts = [
      previous ? 'served this customer/machine before' : null,
      p.matchedSkill ? `skill "${p.matchedSkill}"` : null,
      `${open} open ticket${open === 1 ? '' : 's'}`,
    ].filter(Boolean);
    return { userId: p.candidate.userId, matchedSkill: p.matchedSkill, openTickets: open, previous, reason: parts.join(' · ') };
  });
}

export function pickAssignee(input: AssignmentPickInput): AssignmentPick | null {
  const best = rankAssignees(input)[0];
  if (!best) return null;
  return { userId: best.userId, matchedSkill: best.matchedSkill, openTickets: best.openTickets, ...(best.previous && { previous: true }) };
}
