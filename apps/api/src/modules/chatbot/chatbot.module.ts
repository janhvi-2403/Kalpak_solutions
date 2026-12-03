import { Module } from '@nestjs/common';
import { TicketsModule } from '../tickets/tickets.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { ChatbotAdminController, ChatbotPublicController } from './chatbot.controller';
import { ChatbotService } from './chatbot.service';

@Module({
  imports: [TicketsModule, NotificationsModule],
  controllers: [ChatbotPublicController, ChatbotAdminController],
  providers: [ChatbotService],
})
export class ChatbotModule {}
