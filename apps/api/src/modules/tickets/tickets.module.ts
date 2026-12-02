import { Module } from '@nestjs/common';
import { TicketsService } from './tickets.service';
import { TicketsController } from './tickets.controller';
import { TicketAssignmentService } from './ticket-assignment.service';
import { TicketFeedbackService } from './ticket-feedback.service';
import { TicketFeedbackController } from './ticket-feedback.controller';
import { AuditModule } from '../audit/audit.module';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [AuditModule, NotificationsModule],
  controllers: [TicketsController, TicketFeedbackController],
  providers: [TicketsService, TicketAssignmentService, TicketFeedbackService],
  exports: [TicketsService, TicketAssignmentService],
})
export class TicketsModule {}
