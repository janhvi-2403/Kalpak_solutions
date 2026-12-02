import {
  IsString,
  IsOptional,
  IsEnum,
  MaxLength,
  MinLength,
  IsArray,
  ArrayMinSize,
  ArrayMaxSize,
  IsUUID,
  IsBoolean,
  IsIn,
} from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class CreateTicketDto {
  @ApiProperty({ example: 'CNC Machine spindle overheating fault' })
  @IsString()
  @MinLength(5)
  @MaxLength(250)
  title!: string;

  @ApiProperty({ example: 'Machine stops after 30 minutes with E-01 fault code. Customer reports spindle temperature exceeds 85°C.' })
  @IsString()
  @MinLength(10)
  description!: string;

  @ApiPropertyOptional({ example: 'printer', description: 'What kind of issue; matched against employee skills' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  category?: string;

  @ApiPropertyOptional({ enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'], default: 'MEDIUM' })
  @IsOptional()
  @IsEnum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'])
  priority?: string = 'MEDIUM';

  @ApiPropertyOptional({ enum: ['CUSTOMER', 'EMPLOYEE'], default: 'EMPLOYEE' })
  @IsOptional()
  @IsEnum(['CUSTOMER', 'EMPLOYEE'])
  raisedBy?: string = 'EMPLOYEE';

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  raisedForCustomerId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  customerBranchId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  customerContactId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  departmentId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  customerAssetId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  assignedToUserId?: string;

  @ApiPropertyOptional({ example: 'EMAIL', default: 'PORTAL' })
  @IsOptional()
  @IsString()
  source?: string = 'PORTAL';
}

export class UpdateTicketStatusDto {
  @ApiProperty({ enum: ['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'AWAITING_CUSTOMER', 'RESOLVED', 'CLOSED', 'CANCELLED'] })
  @IsEnum(['OPEN', 'ASSIGNED', 'IN_PROGRESS', 'AWAITING_CUSTOMER', 'RESOLVED', 'CLOSED', 'CANCELLED'])
  status!: string;

  /** Required for AWAITING_CUSTOMER (the question, emailed to the customer). */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  note?: string;

  /** Required for RESOLVED: what was done. Stored on the ticket and emailed to the customer. */
  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  resolutionSummary?: string;
}

export class AssignTicketDto {
  @ApiProperty()
  @IsString()
  assignedToUserId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  departmentId?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class AddTicketNoteDto {
  @ApiProperty({ example: 'Visited site. Found coolant pump blocked. Ordered replacement part.' })
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  note!: string;

  /** PUBLIC = reply emailed to the customer; INTERNAL = staff-only note (default). */
  @ApiPropertyOptional({ enum: ['PUBLIC', 'INTERNAL'], default: 'INTERNAL' })
  @IsOptional()
  @IsIn(['PUBLIC', 'INTERNAL'])
  visibility?: 'PUBLIC' | 'INTERNAL';
}

export class UpdateTicketPriorityDto {
  @ApiProperty({ enum: ['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'] })
  @IsEnum(['LOW', 'MEDIUM', 'HIGH', 'CRITICAL'])
  priority!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export class TicketStatsQueryDto {
  @ApiPropertyOptional({ description: 'Filter tickets starting from date (ISO string)' })
  @IsOptional()
  @IsString()
  startDate?: string;

  @ApiPropertyOptional({ description: 'Filter tickets ending at date (ISO string)' })
  @IsOptional()
  @IsString()
  endDate?: string;

  @ApiPropertyOptional({ description: 'Filter tickets by Department ID' })
  @IsOptional()
  @IsString()
  departmentId?: string;

  @ApiPropertyOptional({ description: 'Filter tickets by Assigned Employee / Technician ID' })
  @IsOptional()
  @IsString()
  employeeId?: string;

  @ApiPropertyOptional({ description: 'Filter tickets by Customer ID' })
  @IsOptional()
  @IsString()
  customerId?: string;

  @ApiPropertyOptional({ description: 'Filter tickets by Product ID' })
  @IsOptional()
  @IsString()
  productId?: string;

  @ApiPropertyOptional({ description: 'Filter tickets by Service Catalog ID' })
  @IsOptional()
  @IsString()
  serviceId?: string;

  @ApiPropertyOptional({ description: 'Filter tickets by Status' })
  @IsOptional()
  @IsString()
  status?: string;
}

export class MarkTicketsSpamDto {
  @ApiProperty({ type: [String], description: 'Tickets to remove as spam (max 100 per request)' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @IsUUID('all', { each: true })
  ticketIds!: string[];

  @ApiPropertyOptional({ default: true, description: 'Ignore future emails from these senders' })
  @IsOptional()
  @IsBoolean()
  blockSenders?: boolean;
}

/** Admin / department head fixes where a ticket belongs and what kind of issue it is. */
export class TriageTicketDto {
  @ApiPropertyOptional({ description: 'Move the ticket to this department' })
  @IsOptional()
  @IsUUID()
  departmentId?: string;

  @ApiPropertyOptional({ example: 'printer' })
  @IsOptional()
  @IsString()
  @MaxLength(100)
  category?: string;

  @ApiPropertyOptional({ description: 'Why it is being moved (kept in the ticket history)' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

/** Assignee hands a ticket back to the department queue. */
export class ReleaseTicketDto {
  @ApiProperty({ example: 'Needs a network specialist, not a hardware issue' })
  @IsString()
  @MinLength(5)
  @MaxLength(500)
  reason!: string;
}
