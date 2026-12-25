import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../core/database/prisma.service';
import { logger } from '@kalpak/logger';
import { classifyTicket, loadRoutingData } from '../tickets/ticket-classifier';

export interface RoutingResult {
  departmentId?: string;
  departmentCode?: string;
  departmentName?: string;
  priority: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  /** The urgency word that set the priority; undefined = no word matched (use the mailbox default) */
  priorityReason?: string;
  category: string;
  matchedKeywords: string[];
  /** Why this department was picked (written to the ticket as an internal note) */
  reason?: string;
  /** Which check picked the department and how sure it is (0-100) */
  method?: string;
  confidence?: number;
}

/**
 * Sorts an inbound email into a department and priority. Uses the same classifier as every
 * other channel (see tickets/ticket-classifier.ts). When nothing matches, no department is
 * returned and the company's default department applies.
 */
@Injectable()
export class DepartmentRoutingService {
  constructor(private readonly prisma: PrismaService) {}

  async routeInboundEmail(tenantId: string, subject: string, bodyText: string): Promise<RoutingResult> {
    const { departments, products, priorityWords } = await loadRoutingData(this.prisma as any, tenantId);
    const c = classifyTicket({ title: subject ?? '', description: bodyText ?? '' }, departments, products, priorityWords);
    const dept = c.departmentId ? departments.find((d) => d.id === c.departmentId) : undefined;

    logger.info(
      { tenantId, department: dept?.name, priority: c.priority, matched: c.matched },
      '[DepartmentRoutingService] Classified inbound email',
    );

    return {
      departmentId: dept?.id,
      departmentCode: dept?.code,
      departmentName: dept?.name,
      priority: c.priority,
      priorityReason: c.priorityReason ?? undefined,
      category: c.category ?? 'General',
      matchedKeywords: c.matched,
      reason: c.reason ?? undefined,
      method: c.method ?? undefined,
      confidence: c.departmentId ? c.confidence : undefined,
    };
  }
}
