import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { PermissionCode, TenantContext } from '@kalpak/types';
import { PrismaService } from '../../core/database/prisma.service';

export type CannedVisibility = 'PERSONAL' | 'SHARED';

export interface CannedReplyInput {
  title: string;
  body: string;
  visibility?: CannedVisibility;
}

/** Placeholders staff can use; the app fills them in from the ticket when the reply is inserted. */
export const CANNED_PLACEHOLDERS = ['customer_name', 'ticket_number', 'ticket_title', 'agent_name', 'company_name'] as const;

const MAX_PER_TENANT = 500;

/**
 * Saved replies. Everyone on the team sees SHARED ones plus their own PERSONAL ones.
 * Only people who can change company settings may create or edit SHARED replies.
 */
@Injectable()
export class CannedRepliesService {
  constructor(private readonly prisma: PrismaService) {}

  canManageShared(ctx: TenantContext): boolean {
    return ctx.isSuperAdmin || ctx.permissions.includes(PermissionCode.TENANT_SETTINGS);
  }

  /** Most used first, so the common answers are at the top. */
  async list(ctx: TenantContext, search?: string) {
    const q = search?.trim();
    const rows = await this.prisma.cannedReply.findMany({
      where: {
        tenantId: ctx.tenantId,
        OR: [{ visibility: 'SHARED' }, { visibility: 'PERSONAL', ownerUserId: ctx.userId }],
        ...(q && {
          AND: [{ OR: [{ title: { contains: q, mode: 'insensitive' } }, { body: { contains: q, mode: 'insensitive' } }] }],
        }),
      },
      orderBy: [{ usageCount: 'desc' }, { title: 'asc' }],
      take: 200,
      select: { id: true, title: true, body: true, visibility: true, ownerUserId: true, usageCount: true, updatedAt: true },
    });
    const manageShared = this.canManageShared(ctx);
    return {
      canManageShared: manageShared,
      replies: rows.map((r) => ({
        ...r,
        canEdit: r.visibility === 'SHARED' ? manageShared : r.ownerUserId === ctx.userId,
      })),
    };
  }

  async create(ctx: TenantContext, input: CannedReplyInput) {
    const data = this.clean(input);
    if (data.visibility === 'SHARED' && !this.canManageShared(ctx)) {
      throw new ForbiddenException('Only admins can create replies for the whole team. Save it as personal instead.');
    }
    const count = await this.prisma.cannedReply.count({ where: { tenantId: ctx.tenantId } });
    if (count >= MAX_PER_TENANT) throw new BadRequestException(`You can keep up to ${MAX_PER_TENANT} saved replies`);
    return this.prisma.cannedReply.create({
      data: { ...data, tenantId: ctx.tenantId, ownerUserId: ctx.userId },
      select: { id: true, title: true, body: true, visibility: true },
    });
  }

  async update(ctx: TenantContext, id: string, input: CannedReplyInput) {
    const existing = await this.editable(ctx, id);
    const data = this.clean({ ...input, visibility: input.visibility ?? (existing.visibility as CannedVisibility) });
    if (data.visibility === 'SHARED' && !this.canManageShared(ctx)) {
      throw new ForbiddenException('Only admins can share replies with the whole team');
    }
    return this.prisma.cannedReply.update({
      where: { id },
      data,
      select: { id: true, title: true, body: true, visibility: true },
    });
  }

  async remove(ctx: TenantContext, id: string) {
    await this.editable(ctx, id);
    await this.prisma.cannedReply.delete({ where: { id } });
    return { deleted: true };
  }

  /** Counts a use so popular replies rise to the top. */
  async markUsed(ctx: TenantContext, id: string) {
    await this.prisma.cannedReply.updateMany({
      where: {
        id,
        tenantId: ctx.tenantId,
        OR: [{ visibility: 'SHARED' }, { ownerUserId: ctx.userId }],
      },
      data: { usageCount: { increment: 1 }, lastUsedAt: new Date() },
    });
    return { ok: true };
  }

  private async editable(ctx: TenantContext, id: string) {
    const row = await this.prisma.cannedReply.findFirst({ where: { id, tenantId: ctx.tenantId } });
    if (!row || (row.visibility === 'PERSONAL' && row.ownerUserId !== ctx.userId)) {
      throw new NotFoundException('Saved reply not found');
    }
    if (row.visibility === 'SHARED' && !this.canManageShared(ctx)) {
      throw new ForbiddenException('Only admins can change team replies');
    }
    return row;
  }

  private clean(input: CannedReplyInput) {
    const title = (input.title ?? '').trim();
    const body = (input.body ?? '').replace(/\r\n/g, '\n').trim();
    if (!title) throw new BadRequestException('Give the reply a short name');
    if (!body) throw new BadRequestException('The reply text cannot be empty');
    return { title, body, visibility: input.visibility === 'SHARED' ? 'SHARED' : 'PERSONAL' };
  }
}
