/**
 * Hybrid assignment: the system assigns by itself only when it is sure, otherwise the ticket waits
 * in the department queue for the head, with the reason. Pure function, no database access.
 *
 * Modelled on how ServiceNow Predictive Intelligence and Salesforce Einstein apply automatic
 * routing only above a confidence threshold, and Zendesk/Freshdesk let admins keep sensitive
 * tickets (VIP, contract, escalated) for a person.
 */
import { ROUTING_METHOD_LABEL, RoutingMethod } from './ticket-classifier';

export type CriticalMode = 'AUTO' | 'AUTO_NOTIFY_HEAD' | 'HEAD';

export interface HybridPolicy {
  hybridMinConfidence?: number | null;
  hybridCriticalMode?: string | null;
  hybridHoldContract?: boolean | null;
  hybridHoldReopened?: boolean | null;
}

export interface HybridTicketFacts {
  routingConfidence: number | null;
  routingMethod: string | null;
  priority: string;
  contractId: string | null;
  reopenCount: number;
}

export interface HybridDecision {
  /** true = assign automatically now */
  auto: boolean;
  /** Why the head must decide (empty when auto) */
  holdReasons: string[];
  /** Auto-assign, but also tell the department head (Critical tickets) */
  notifyHead: boolean;
}

export const DEFAULT_HYBRID_MIN_CONFIDENCE = 70;
export const DEFAULT_CRITICAL_MODE: CriticalMode = 'AUTO_NOTIFY_HEAD';

export function criticalModeOf(policy: HybridPolicy | null | undefined): CriticalMode {
  const m = policy?.hybridCriticalMode;
  return m === 'AUTO' || m === 'HEAD' || m === 'AUTO_NOTIFY_HEAD' ? m : DEFAULT_CRITICAL_MODE;
}

export function decideHybrid(ticket: HybridTicketFacts, policy: HybridPolicy | null | undefined): HybridDecision {
  const holdReasons: string[] = [];
  const threshold = policy?.hybridMinConfidence ?? DEFAULT_HYBRID_MIN_CONFIDENCE;

  // Unknown confidence (tickets from before confidence was recorded) is not held for it
  if (ticket.routingConfidence !== null && ticket.routingConfidence < threshold) {
    const how = ROUTING_METHOD_LABEL[ticket.routingMethod as RoutingMethod] ?? 'weak match';
    holdReasons.push(`department is uncertain (${ticket.routingConfidence}% — ${how}; needs ${threshold}%)`);
  }

  const critical = ticket.priority === 'CRITICAL';
  const criticalMode = criticalModeOf(policy);
  if (critical && criticalMode === 'HEAD') holdReasons.push('Critical tickets are assigned by the head');
  if (policy?.hybridHoldContract && ticket.contractId) holdReasons.push('customer has a service contract');
  if ((policy?.hybridHoldReopened ?? true) && ticket.reopenCount >= 2) {
    holdReasons.push(`reopened ${ticket.reopenCount} times`);
  }

  const auto = holdReasons.length === 0;
  return { auto, holdReasons, notifyHead: auto && critical && criticalMode === 'AUTO_NOTIFY_HEAD' };
}

/** Strategies that pick a person automatically (always, or when hybrid allows). */
export const usesSkills = (strategy: string | null | undefined) => strategy === 'AUTO_SKILLS' || strategy === 'HYBRID';
