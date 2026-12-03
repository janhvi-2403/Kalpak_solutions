import { Module } from '@nestjs/common';
import { TicketsModule } from '../tickets/tickets.module';
import { WhatsAppSettingsController, WhatsAppWebhookController } from './whatsapp.controller';
import { WhatsAppInboundService } from './whatsapp-inbound.service';

@Module({
  imports: [TicketsModule],
  controllers: [WhatsAppSettingsController, WhatsAppWebhookController],
  providers: [WhatsAppInboundService],
})
export class WhatsAppModule {}
