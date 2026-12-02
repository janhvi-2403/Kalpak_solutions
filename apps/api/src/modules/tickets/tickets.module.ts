import { Module } from '@nestjs/common';
import { TicketsService } from './tickets.service';
import { TicketsController } from './tickets.controller';
import { TicketAssignmentService } from './ticket-assignment.service';
import { AuditModule } from '../audit/audit.module';
import { NotificationsModule } from '../notifications/notifications.module';

@Module({
  imports: [AuditModule, NotificationsModule],
  controllers: [TicketsController],
  providers: [TicketsService, TicketAssignmentService],
  exports: [TicketsService, TicketAssignmentService],
})
export class TicketsModule {}
