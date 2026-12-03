import { Injectable, Optional } from '@nestjs/common';
import { normalizePhone, WhatsAppService, WhatsAppSendResult } from '../../../core/whatsapp/whatsapp.service';

export interface WhatsAppDispatchPayload {
  tenantId: string;
  toPhone: string;
  ticketId?: string | null;
  /** Normal message (sent as-is inside the 24 h customer window) */
  bodyText: string;
  /** Template parts, used outside the 24 h window */
  reference: string;
  update: string;
  extra?: string | null;
}

/**
 * Sends through the company's own WhatsApp Business number. When the company has not connected
 * WhatsApp (or it is not in the plan), isConfigured() is false and email is used instead.
 */
@Injectable()
export class WhatsAppNotificationAdapter {
  constructor(@Optional() private readonly whatsapp?: WhatsAppService) {}

  async isConfigured(tenantId: string): Promise<boolean> {
    return this.whatsapp ? this.whatsapp.isConnected(tenantId) : false;
  }

  /** Customer wrote on WhatsApp in the last 24 h: they expect the answer there. */
  async windowOpen(tenantId: string, phone: string | null | undefined): Promise<boolean> {
    const p = normalizePhone(phone);
    return Boolean(this.whatsapp && p && (await this.whatsapp.windowOpen(tenantId, p)));
  }

  async send(payload: WhatsAppDispatchPayload): Promise<WhatsAppSendResult> {
    if (!this.whatsapp) return { ok: false, error: 'WhatsApp is not connected' };
    return this.whatsapp.send(payload.tenantId, {
      to: payload.toPhone,
      ticketId: payload.ticketId,
      text: payload.bodyText,
      template: { reference: payload.reference, update: payload.update, extra: payload.extra },
    });
  }
}
