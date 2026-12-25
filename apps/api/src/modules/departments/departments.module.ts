import { Module } from '@nestjs/common';
import { DepartmentsService } from './departments.service';
import { DepartmentsController } from './departments.controller';
import { AuditModule } from '../audit/audit.module';
import { DepartmentAnnouncementsController } from './department-announcements.controller';
import { DepartmentAnnouncementsService } from './department-announcements.service';

@Module({
  imports: [AuditModule],
  controllers: [DepartmentsController, DepartmentAnnouncementsController],
  providers: [DepartmentsService, DepartmentAnnouncementsService],
  exports: [DepartmentsService],
})
export class DepartmentsModule {}
