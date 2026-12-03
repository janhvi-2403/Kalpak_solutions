import { Module } from '@nestjs/common';
import { NotificationsModule } from '../notifications/notifications.module';
import { PlatformSupportAdminController, PlatformSupportController } from './platform-support.controller';
import { PlatformSupportService } from './platform-support.service';

@Module({
  imports: [NotificationsModule],
  controllers: [PlatformSupportController, PlatformSupportAdminController],
  providers: [PlatformSupportService],
})
export class PlatformSupportModule {}
