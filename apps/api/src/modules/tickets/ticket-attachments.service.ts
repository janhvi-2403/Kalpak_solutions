import { BadRequestException, Injectable, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../../core/database/prisma.service';

/** The parts of an uploaded file we use (shape of a multer memory-storage file). */
export interface UploadedFileLike {
  originalname: string;
  mimetype: string;
  size: number;
  buffer: Buffer;
}

export interface AttachmentInfo {
  id: string;
  fileName: string;
  mimeType: string;
  sizeBytes: number;
  isImage: boolean;
}

/** Per-file and per-ticket limits (the files live in the database). */
export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_TICKET_ATTACHMENT_BYTES = 25 * 1024 * 1024;

type Kind = { mime: string; exts: string[]; matches: (b: Buffer) => boolean };

const startsWith = (b: Buffer, bytes: number[], offset = 0) => bytes.every((v, i) => b[offset + i] === v);
const isZip = (b: Buffer) => startsWith(b, [0x50, 0x4b, 0x03, 0x04]);
const isOle = (b: Buffer) => startsWith(b, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
/** Plain text (any common encoding): no NUL bytes and almost no control characters in the first 8 KB. */
const isText = (b: Buffer) => {
  const head = b.subarray(0, 8192);
  if (head.includes(0)) return false;
  let control = 0;
  for (const byte of head) {
    if (byte < 0x09 || (byte > 0x0d && byte < 0x20 && byte !== 0x1b)) control++;
  }
  return control <= head.length * 0.01;
};

/**
 * Allowed file types, recognised by their content (magic bytes), never by the browser's claim.
 * Deliberately excluded: SVG/HTML (can run scripts), archives and executables.
 */
const KINDS: Kind[] = [
  { mime: 'image/jpeg', exts: ['jpg', 'jpeg'], matches: (b) => startsWith(b, [0xff, 0xd8, 0xff]) },
  { mime: 'image/png', exts: ['png'], matches: (b) => startsWith(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { mime: 'image/gif', exts: ['gif'], matches: (b) => startsWith(b, [0x47, 0x49, 0x46, 0x38]) },
  { mime: 'image/webp', exts: ['webp'], matches: (b) => startsWith(b, [0x52, 0x49, 0x46, 0x46]) && startsWith(b, [0x57, 0x45, 0x42, 0x50], 8) },
  { mime: 'application/pdf', exts: ['pdf'], matches: (b) => startsWith(b, [0x25, 0x50, 0x44, 0x46, 0x2d]) },
  { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', exts: ['docx'], matches: isZip },
  { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', exts: ['xlsx'], matches: isZip },
  { mime: 'application/msword', exts: ['doc'], matches: isOle },
  { mime: 'application/vnd.ms-excel', exts: ['xls'], matches: isOle },
  { mime: 'text/plain', exts: ['txt', 'log'], matches: isText },
  { mime: 'text/csv', exts: ['csv'], matches: isText },
];

export const ALLOWED_EXTENSIONS = KINDS.flatMap((k) => k.exts);

/** Keeps a safe display name: no path, no control characters, sensible length. */
export function sanitizeFileName(name: string): string {
  const base = (name || 'file').split(/[\\/]/).pop() ?? 'file';
  const clean = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '').replace(/\s+/g, ' ').trim() || 'file';
  if (clean.length <= 120) return clean;
  const dot = clean.lastIndexOf('.');
  const ext = dot > 0 ? clean.slice(dot) : '';
  return clean.slice(0, 120 - ext.length) + ext;
}

/** Checks an upload and returns its real type, or explains why it is refused. */
export function inspectUpload(file: UploadedFileLike | undefined): { fileName: string; mimeType: string } {
  if (!file?.buffer || file.size === 0) throw new BadRequestException('Choose a file to attach');
  if (file.size > MAX_ATTACHMENT_BYTES || file.buffer.length > MAX_ATTACHMENT_BYTES) {
    throw new PayloadTooLargeException(`Files can be at most ${MAX_ATTACHMENT_BYTES / 1024 / 1024} MB`);
  }
  const fileName = sanitizeFileName(file.originalname);
  const ext = fileName.includes('.') ? fileName.split('.').pop()!.toLowerCase() : '';
  const kind = KINDS.find((k) => k.exts.includes(ext));
  if (!kind) {
    throw new BadRequestException(`This file type is not allowed. Allowed: ${ALLOWED_EXTENSIONS.join(', ')}`);
  }
  if (!kind.matches(file.buffer)) {
    throw new BadRequestException(`"${fileName}" does not look like a real .${ext} file`);
  }
  return { fileName, mimeType: kind.mime };
}

export function isInlineImage(mimeType: string): boolean {
  return ['image/jpeg', 'image/png', 'image/gif', 'image/webp'].includes(mimeType);
}

/**
 * Stores and serves files attached to ticket messages. Customers only ever get PUBLIC
 * attachments of their own ticket; staff access is checked by the controller (ticket scope).
 */
@Injectable()
export class TicketAttachmentsService {
  constructor(private readonly prisma: PrismaService) {}

  /** Validates the file and the ticket's storage allowance BEFORE any message is written. */
  async precheck(tenantId: string, ticketId: string, file: UploadedFileLike | undefined) {
    const info = inspectUpload(file);
    const used = await this.prisma.ticketAttachment.aggregate({
      where: { tenantId, ticketId },
      _sum: { sizeBytes: true },
    });
    if ((used._sum.sizeBytes ?? 0) + file!.size > MAX_TICKET_ATTACHMENT_BYTES) {
      throw new PayloadTooLargeException(
        `This ticket already has ${MAX_TICKET_ATTACHMENT_BYTES / 1024 / 1024} MB of files. Remove old files or share a link instead.`,
      );
    }
    return info;
  }

  async store(
    tenantId: string,
    ticketId: string,
    file: UploadedFileLike,
    info: { fileName: string; mimeType: string },
    meta: { timelineId: string | null; visibility: 'PUBLIC' | 'INTERNAL'; uploadedByUserId: string | null; uploadedByCustomer: boolean },
  ): Promise<AttachmentInfo> {
    const row = await this.prisma.ticketAttachment.create({
      data: {
        tenantId,
        ticketId,
        timelineId: meta.timelineId,
        fileName: info.fileName,
        mimeType: info.mimeType,
        sizeBytes: file.buffer.length,
        sha256: createHash('sha256').update(file.buffer).digest('hex'),
        data: new Uint8Array(file.buffer),
        visibility: meta.visibility,
        uploadedByUserId: meta.uploadedByUserId,
        uploadedByCustomer: meta.uploadedByCustomer,
      },
      select: { id: true, fileName: true, mimeType: true, sizeBytes: true },
    });
    return { ...row, isImage: isInlineImage(row.mimeType) };
  }

  /** File metadata grouped by the message it belongs to (never loads file contents). */
  async listByTimeline(tenantId: string, timelineIds: string[], customerView: boolean): Promise<Map<string, AttachmentInfo[]>> {
    const map = new Map<string, AttachmentInfo[]>();
    if (timelineIds.length === 0) return map;
    const rows = await this.prisma.ticketAttachment.findMany({
      where: { tenantId, timelineId: { in: timelineIds }, ...(customerView && { visibility: 'PUBLIC' }) },
      select: { id: true, timelineId: true, fileName: true, mimeType: true, sizeBytes: true },
      orderBy: { createdAt: 'asc' },
    });
    for (const r of rows) {
      const list = map.get(r.timelineId!) ?? [];
      list.push({ id: r.id, fileName: r.fileName, mimeType: r.mimeType, sizeBytes: r.sizeBytes, isImage: isInlineImage(r.mimeType) });
      map.set(r.timelineId!, list);
    }
    return map;
  }

  /** Files on a ticket that are not tied to a message (e.g. sent with a follow-up ticket). */
  async listLoose(tenantId: string, ticketId: string, customerView: boolean): Promise<AttachmentInfo[]> {
    const rows = await this.prisma.ticketAttachment.findMany({
      where: { tenantId, ticketId, timelineId: null, ...(customerView && { visibility: 'PUBLIC' }) },
      select: { id: true, fileName: true, mimeType: true, sizeBytes: true },
      orderBy: { createdAt: 'asc' },
    });
    return rows.map((r) => ({ ...r, isImage: isInlineImage(r.mimeType) }));
  }

  async getFile(tenantId: string, ticketId: string, attachmentId: string, customerView: boolean) {
    const row = await this.prisma.ticketAttachment.findFirst({
      where: { id: attachmentId, tenantId, ticketId, ...(customerView && { visibility: 'PUBLIC' }) },
      select: { fileName: true, mimeType: true, data: true, sizeBytes: true },
    });
    if (!row) throw new NotFoundException('File not found');
    return row;
  }
}

/**
 * Sends a stored file safely: images inline, everything else as a download; the browser may not
 * guess another type or run anything from it.
 */
export function sendAttachment(
  res: { setHeader: (name: string, value: string | number) => unknown; end: (body: Buffer) => unknown },
  file: { fileName: string; mimeType: string; data: Uint8Array },
) {
  const body = Buffer.from(file.data);
  const asciiName = file.fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  const disposition = isInlineImage(file.mimeType) ? 'inline' : 'attachment';
  res.setHeader('Content-Type', file.mimeType);
  res.setHeader('Content-Length', body.length);
  res.setHeader('Content-Disposition', `${disposition}; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(file.fileName)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox");
  res.setHeader('Cache-Control', 'private, max-age=300');
  // The web app lives on another domain and shows chat images with <img src>
  res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
  res.end(body);
}
