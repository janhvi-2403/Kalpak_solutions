import {
  BusinessType,
  PurposeOfUse,
  AssignmentStrategy,
  ClosureAuthority,
  NotificationChannel,
  PlatformAccess,
} from '@kalpak/types';
import { IsEnum, IsOptional, IsBoolean, IsInt, Min, Max, IsDateString, IsUUID } from 'class-validator';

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
