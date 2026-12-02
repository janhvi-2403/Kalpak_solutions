/**
 * Pure selection logic for automatic ticket assignment (no database access, fully unit-tested).
 *
 * Modelled on Freshdesk load-balanced/skill-based assignment, Zendesk omnichannel routing and
 * ServiceNow Advanced Work Assignment:
 *   1. only available employees with spare capacity are eligible
 *   2. (skills mode) prefer employees whose skills match the ticket; if nobody matches, use everyone
 *   3. fewest open tickets wins
 *   4. tie -> whoever has waited longest since their last assignment (fair rotation)
 */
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
}

export interface AssignmentPick {
  userId: string;
  matchedSkill: string | null;
  openTickets: number;
}

/** Whole-word, case-insensitive match of a skill tag inside the ticket text. */
export function skillMatches(skill: string, ticketText: string): boolean {
  const s = skill.trim().toLowerCase();
  if (s.length < 2) return false;
  const escaped = s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(^|[^a-z0-9])${escaped}([^a-z0-9]|$)`, 'i').test(ticketText.toLowerCase());
}

export function pickAssignee(input: AssignmentPickInput): AssignmentPick | null {
  const withSpareCapacity = input.candidates.filter((c) => {
    const cap = c.maxOpenTickets ?? input.defaultCapacity;
    return (input.openTickets.get(c.userId) ?? 0) < cap;
  });
  if (withSpareCapacity.length === 0) return null;

  let pool = withSpareCapacity.map((c) => ({
    candidate: c,
    matchedSkill: input.useSkills ? c.skills.find((sk) => skillMatches(sk, input.ticketText)) ?? null : null,
  }));
  if (input.useSkills) {
    const skilled = pool.filter((p) => p.matchedSkill);
    if (skilled.length > 0) pool = skilled;
  }

  pool.sort((a, b) => {
    const loadDiff =
      (input.openTickets.get(a.candidate.userId) ?? 0) - (input.openTickets.get(b.candidate.userId) ?? 0);
    if (loadDiff !== 0) return loadDiff;
    const aTime = a.candidate.lastAssignedAt?.getTime() ?? 0; // never assigned = waited longest
    const bTime = b.candidate.lastAssignedAt?.getTime() ?? 0;
    if (aTime !== bTime) return aTime - bTime;
    return a.candidate.userId.localeCompare(b.candidate.userId); // deterministic
  });

  const best = pool[0]!;
  return {
    userId: best.candidate.userId,
    matchedSkill: best.matchedSkill,
    openTickets: input.openTickets.get(best.candidate.userId) ?? 0,
  };
}
