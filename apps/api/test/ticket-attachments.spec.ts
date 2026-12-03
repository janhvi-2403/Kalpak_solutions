import { BadRequestException, NotFoundException, PayloadTooLargeException } from '@nestjs/common';
import {
  inspectUpload,
  MAX_ATTACHMENT_BYTES,
  sanitizeFileName,
  sendAttachment,
  TicketAttachmentsService,
} from '../src/modules/tickets/ticket-attachments.service';
import { TicketChatService, withFileLine } from '../src/modules/tickets/ticket-chat.service';
import { createChatToken } from '../src/modules/tickets/ticket-chat-token';

process.env.SESSION_SECRET = 'test_session_secret_32_characters_long_min_!';

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]);
const PDF = Buffer.from('%PDF-1.7\n...');
const file = (originalname: string, buffer: Buffer, mimetype = 'application/octet-stream') => ({
  originalname,
  mimetype,
  size: buffer.length,
  buffer,
});

describe('Attachment checks', () => {
  it('accepts real images, PDFs and text, and uses the detected type (not the browser claim)', () => {
    expect(inspectUpload(file('error.png', PNG, 'text/html'))).toEqual({ fileName: 'error.png', mimeType: 'image/png' });
    expect(inspectUpload(file('photo.JPG', JPG)).mimeType).toBe('image/jpeg');
    expect(inspectUpload(file('invoice.pdf', PDF)).mimeType).toBe('application/pdf');
    expect(inspectUpload(file('printer.log', Buffer.from('Error 0x50 paper jam\r\n'))).mimeType).toBe('text/plain');
  });

  it('refuses scriptable and unknown types', () => {
    expect(() => inspectUpload(file('logo.svg', Buffer.from('<svg onload=alert(1)>')))).toThrow(BadRequestException);
    expect(() => inspectUpload(file('page.html', Buffer.from('<script>')))).toThrow(BadRequestException);
    expect(() => inspectUpload(file('setup.exe', Buffer.from('MZ...')))).toThrow(BadRequestException);
  });

  it('refuses files whose content does not match the extension', () => {
    expect(() => inspectUpload(file('photo.jpg', Buffer.from('<html><script>alert(1)</script>')))).toThrow(BadRequestException);
    expect(() => inspectUpload(file('notes.txt', Buffer.from([0x4d, 0x5a, 0x00, 0x00])))).toThrow(BadRequestException);
  });

  it('refuses empty and oversized files', () => {
    expect(() => inspectUpload(file('a.png', Buffer.alloc(0)))).toThrow(BadRequestException);
    const big = Buffer.concat([PNG, Buffer.alloc(MAX_ATTACHMENT_BYTES)]);
    expect(() => inspectUpload(file('big.png', big))).toThrow(PayloadTooLargeException);
    expect(() => inspectUpload(undefined)).toThrow(BadRequestException);
  });

  it('cleans file names (no paths or control characters)', () => {
    expect(sanitizeFileName('C:\\Users\\x\\..\\error.png')).toBe('error.png');
    expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFileName('bad\u0000"name<>.pdf')).toBe('badname.pdf');
    expect(sanitizeFileName('a'.repeat(300) + '.pdf')).toHaveLength(120);
  });

  it('serves images inline and everything else as a download, never sniffed or scripted', () => {
    const headers: Record<string, string | number> = {};
    const res = { setHeader: (k: string, v: string | number) => (headers[k] = v), end: jest.fn() };
    sendAttachment(res, { fileName: 'invoice ₹.pdf', mimeType: 'application/pdf', data: new Uint8Array(PDF) });
    expect(String(headers['Content-Disposition'])).toMatch(/^attachment; filename="invoice _\.pdf"; filename\*=UTF-8''invoice%20%E2%82%B9\.pdf$/);
    expect(headers['X-Content-Type-Options']).toBe('nosniff');
    expect(String(headers['Content-Security-Policy'])).toContain('sandbox');
    sendAttachment(res, { fileName: 'e.png', mimeType: 'image/png', data: new Uint8Array(PNG) });
    expect(String(headers['Content-Disposition'])).toMatch(/^inline;/);
  });
});

describe('TicketAttachmentsService', () => {
  function build(usedBytes = 0) {
    const prisma: any = {
      ticketAttachment: {
        aggregate: jest.fn().mockResolvedValue({ _sum: { sizeBytes: usedBytes } }),
        create: jest.fn().mockImplementation(({ data }: any) => Promise.resolve({ id: 'a1', fileName: data.fileName, mimeType: data.mimeType, sizeBytes: data.sizeBytes })),
        findFirst: jest.fn().mockResolvedValue(null),
      },
    };
    return { svc: new TicketAttachmentsService(prisma), prisma };
  }

  it('stops a ticket from growing past its storage allowance', async () => {
    const { svc } = build(25 * 1024 * 1024);
    await expect(svc.precheck('t1', 'tk', file('e.png', PNG))).rejects.toBeInstanceOf(PayloadTooLargeException);
  });

  it('customers can only download public files of their own ticket', async () => {
    const { svc, prisma } = build();
    await expect(svc.getFile('t1', 'tk', 'a1', true)).rejects.toBeInstanceOf(NotFoundException);
    expect(prisma.ticketAttachment.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'a1', tenantId: 't1', ticketId: 'tk', visibility: 'PUBLIC' } }),
    );
  });
});

describe('Sending files in the chat', () => {
  function build() {
    const prisma: any = {
      serviceTicket: {
        findFirst: jest.fn().mockResolvedValue({ id: 'tk', raisedForCustomerId: 'c1' }),
        updateMany: jest.fn(),
      },
      customer: { findFirst: jest.fn().mockResolvedValue({ email: 'janhvi@vit.edu' }) },
    };
    const tickets: any = {
      handleCustomerReply: jest.fn().mockResolvedValue({ ticketId: 'tk', action: 'NOTED', messageId: 'msg1' }),
      addNote: jest.fn().mockResolvedValue({ id: 'note1' }),
    };
    const attachments: any = {
      precheck: jest.fn().mockResolvedValue({ fileName: 'error.png', mimeType: 'image/png' }),
      store: jest.fn().mockResolvedValue({ id: 'a1' }),
      getFile: jest.fn().mockResolvedValue({}),
    };
    return { svc: new TicketChatService(prisma, tickets, attachments), tickets, attachments };
  }
  const token = createChatToken({ tn: 't1', t: 'tk', c: 'c1', exp: Date.now() + 60_000 });

  it('a customer photo becomes a chat message with the file attached to it', async () => {
    const { svc, tickets, attachments } = build();
    await svc.customerSendFile(token, file('error.png', PNG), 'This is the error');
    expect(tickets.handleCustomerReply).toHaveBeenCalledWith('t1', 'tk', expect.objectContaining({ body: 'This is the error\n\n📎 error.png', source: 'CHAT' }));
    expect(attachments.store).toHaveBeenCalledWith('t1', 'tk', expect.anything(), expect.anything(), expect.objectContaining({ timelineId: 'msg1', visibility: 'PUBLIC', uploadedByCustomer: true }));
  });

  it('the file is checked before any message is written', async () => {
    const { svc, tickets, attachments } = build();
    attachments.precheck.mockRejectedValue(new BadRequestException('not allowed'));
    await expect(svc.customerSendFile(token, file('x.svg', Buffer.from('<svg>')))).rejects.toBeInstanceOf(BadRequestException);
    expect(tickets.handleCustomerReply).not.toHaveBeenCalled();
  });

  it('staff can attach internal files that never reach the customer', async () => {
    const { svc, tickets, attachments } = build();
    await svc.staffSendFile('t1', 'tk', 'u1', file('wiring.pdf', PDF), 'For the team', 'INTERNAL');
    expect(tickets.addNote).toHaveBeenCalledWith('t1', 'tk', 'u1', { note: expect.any(String), visibility: 'INTERNAL' }, {});
    expect(attachments.store).toHaveBeenCalledWith('t1', 'tk', expect.anything(), expect.anything(), expect.objectContaining({ visibility: 'INTERNAL', timelineId: 'note1' }));
  });

  it('customer downloads go through the signed link and only see public files', async () => {
    const { svc, attachments } = build();
    await svc.customerFile(token, 'a1');
    expect(attachments.getFile).toHaveBeenCalledWith('t1', 'tk', 'a1', true);
    await expect(svc.customerFile('forged.token', 'a1')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('message text mentions the file so emails make sense', () => {
    expect(withFileLine('', 'a.png')).toBe('📎 a.png');
    expect(withFileLine(' hi ', 'a.png')).toBe('hi\n\n📎 a.png');
  });
});
