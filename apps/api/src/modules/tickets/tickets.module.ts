import { Module } from '@nestjs/common';
import { TicketsService } from './tickets.service';
import { TicketsController } from './tickets.controller';
import { TicketAssignmentService } from './ticket-assignment.service';
import { TicketFeedbackService } from './ticket-feedback.service';
import { TicketFeedbackController } from './ticket-feedback.controller';
import { TicketChatService } from './ticket-chat.service';
import { TicketChatController } from './ticket-chat.controller';
import { TicketAutomationService } from './ticket-automation.service';
import { TicketRatingService } from './ticket-rating.service';
import { TicketRatingController } from './ticket-rating.controller';
import { TicketAttachmentsService } from './ticket-attachments.service';
import { AuditModule } from '../audit/audit.module';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [AuditModule, NotificationsModule],
  controllers: [TicketsController, TicketFeedbackController, TicketChatController, TicketRatingController],
  providers: [TicketsService, TicketAssignmentService, TicketFeedbackService, TicketChatService, TicketAutomationService, TicketRatingService, TicketAttachmentsService],
  exports: [TicketsService, TicketAssignmentService, TicketAttachmentsService],
})
export class TicketsModule {}
