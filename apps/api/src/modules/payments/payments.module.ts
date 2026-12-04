import { Module } from '@nestjs/common';
import { PaymentsController } from './payments.controller';
import { WebhooksController } from './webhooks.controller';
import { PaymentsService } from './payments.service';
import { DatabaseModule } from '../../core/database/database.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { BillingRemindersService } from './billing-reminders.service';

@Module({
  imports: [DatabaseModule, NotificationsModule],
  controllers: [PaymentsController, WebhooksController],
  providers: [PaymentsService, BillingRemindersService],
  exports: [PaymentsService],
})
export class PaymentsModule {}
