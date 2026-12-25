import {
  BusinessType,
  PurposeOfUse,
  AssignmentStrategy,
  ClosureAuthority,
  NotificationChannel,
  PlatformAccess,
} from '@kalpak/types';
import { IsEnum, IsOptional, IsBoolean, IsInt, Min, Max, IsDateString, IsUUID, IsIn, IsArray, ArrayMaxSize, IsString, MaxLength, Matches } from 'class-validator';

export class UpdateTenantPolicyDto {
  @IsOptional()
  @IsEnum(BusinessType)
  businessType?: BusinessType;

  @IsOptional()
  @IsEnum(PurposeOfUse)
  purposeOfUse?: PurposeOfUse;

  @IsOptional()
  @IsBoolean()
  allowCustomerToRaise?: boolean;

  @IsOptional()
  @IsBoolean()
  allowEmployeeOnBehalf?: boolean;

  @IsOptional()
  @IsEnum(AssignmentStrategy)
  assignmentStrategy?: AssignmentStrategy;

  @IsOptional()
  @IsEnum(ClosureAuthority)
  closureAuthority?: ClosureAuthority;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(90)
  tolerableOpenDays?: number;

  /** Resolution deadline in hours for critical priority tickets */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2160)
  slaHoursCritical?: number;

  /** Resolution deadline in hours for high priority tickets */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2160)
  slaHoursHigh?: number;

  /** Resolution deadline in hours for medium priority tickets */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2160)
  slaHoursMedium?: number;

  /** Resolution deadline in hours for low priority tickets */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(2160)
  slaHoursLow?: number;

  /** Automatic ticket flow: sort new tickets into a department and set priority from their text */
  @IsOptional()
  @IsBoolean()
  autoRouting?: boolean;

  /** Hybrid assignment: auto-assign only when routing confidence (0-100) is at least this */
  @IsOptional()
  @IsInt()
  @Min(10)
  @Max(100)
  hybridMinConfidence?: number;

  /** Hybrid, Critical tickets: AUTO, AUTO_NOTIFY_HEAD (auto + tell the head) or HEAD (head decides) */
  @IsOptional()
  @IsIn(['AUTO', 'AUTO_NOTIFY_HEAD', 'HEAD'])
  hybridCriticalMode?: string;

  /** Hybrid: tickets under a service contract go to the head */
  @IsOptional()
  @IsBoolean()
  hybridHoldContract?: boolean;

  /** Hybrid: tickets reopened twice or more go to the head */
  @IsOptional()
  @IsBoolean()
  hybridHoldReopened?: boolean;

  /** Prefer the technician who last served the same machine/customer */
  @IsOptional()
  @IsBoolean()
  preferPreviousTechnician?: boolean;

  /** AI fallback for routing when the rules are unsure (uses the chatbot's AI key) */
  @IsOptional()
  @IsBoolean()
  aiRoutingEnabled?: boolean;

  /** Ticket number prefix, 2-6 letters (e.g. "INF" -> INF-2026-0001); empty = from the company name */
  @IsOptional()
  @IsString()
  @Matches(/^([A-Za-z]{2,6})?$/, { message: 'Ticket prefix must be 2 to 6 letters' })
  ticketPrefix?: string | null;

  /** Company's own Critical words, checked before the built-in ones, e.g. "line 3 down" */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  priorityWordsCritical?: string[];

  /** Company's own High words, checked before the built-in ones, e.g. "customer waiting" */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  priorityWordsHigh?: string[];

  /** Company's own Low words, checked before the built-in ones, e.g. "quotation" */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  priorityWordsLow?: string[];

  /** Let a very confident AI answer auto-assign in hybrid mode (otherwise suggestion only) */
  @IsOptional()
  @IsBoolean()
  aiRoutingTrust?: boolean;

  /** Off = overdue tickets only remind the assignee (no department head / admin escalation) */
  @IsOptional()
  @IsBoolean()
  escalationEnabled?: boolean;

  /** Hours after the deadline before the department head is alerted; null = automatic */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(720)
  escalateHeadAfterHours?: number | null;

  /** Hours after the deadline before admins are alerted; null = automatic (twice the head step) */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1440)
  escalateAdminsAfterHours?: number | null;

  @IsOptional()
  @IsEnum(NotificationChannel)
  notificationChannels?: NotificationChannel;

  @IsOptional()
  @IsEnum(PlatformAccess)
  platformAccess?: PlatformAccess;

  @IsOptional()
  @IsBoolean()
  pushNotifications?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(1000)
  maxUsersQuota?: number;

  @IsOptional()
  @IsDateString()
  subscriptionEndsAt?: string | null;

  // ── Ticket assignment workflow ──────────────────────────────────────────
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  maxOpenTicketsPerAgent?: number;

  @IsOptional()
  @IsInt()
  @Min(15)
  @Max(1440)
  acceptTimeoutMinutes?: number;

  @IsOptional()
  @IsBoolean()
  allowSelfAssign?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  autoCloseResolvedDays?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(60)
  reopenWindowDays?: number;

  /** Department that receives tickets routing could not place. null clears it. */
  @IsOptional()
  @IsUUID()
  defaultDepartmentId?: string | null;
}
