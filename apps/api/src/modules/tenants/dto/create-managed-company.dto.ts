import { IsDateString, IsEmail, IsInt, IsNotEmpty, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateIf, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/** Limits of a custom company: actual numbers; null = unlimited */
export class CustomLimitsDto {
  @ApiPropertyOptional({ example: 25, nullable: true })
  @ValidateIf((_o, v) => v !== null)
  @IsInt({ message: 'Staff users must be a whole number' })
  @Min(1, { message: 'Allow at least 1 staff user' })
  @Max(9998)
  maxUsers!: number | null;

  @ApiPropertyOptional({ example: 5, nullable: true })
  @ValidateIf((_o, v) => v !== null)
  @IsInt({ message: 'Departments must be a whole number' })
  @Min(1, { message: 'Allow at least 1 department' })
  @Max(9998)
  maxDepartments!: number | null;

  @ApiPropertyOptional({ example: 1000, nullable: true })
  @ValidateIf((_o, v) => v !== null)
  @IsInt({ message: 'Tickets a month must be a whole number' })
  @Min(1, { message: 'Allow at least 1 ticket a month' })
  @Max(999999)
  maxTicketsMonthly!: number | null;

  @ApiPropertyOptional({ example: 500, nullable: true, description: '0 = no AI' })
  @ValidateIf((_o, v) => v !== null)
  @IsInt({ message: 'AI calls a month must be a whole number' })
  @Min(0)
  @Max(999999)
  aiCallsMonthly!: number | null;
}

/** Super Admin adds a custom company: Kalpak chooses its features and limits, no plan or online payment. */
export class CreateManagedCompanyDto {
  @ApiProperty({ example: 'Infosys' })
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  companyName!: string;

  @ApiPropertyOptional({ example: 'infosys', description: 'Web address name; made from the company name when empty' })
  @IsOptional()
  @IsString()
  @Matches(/^([a-z0-9]+(-[a-z0-9]+)*)?$/, { message: 'Web address may use small letters, numbers and single hyphens only' })
  @MaxLength(60)
  slug?: string;

  @ApiPropertyOptional({ example: 'INF', description: '2-6 letters used in ticket numbers' })
  @IsOptional()
  @IsString()
  @Matches(/^([A-Za-z]{2,6})?$/, { message: 'Ticket prefix must be 2 to 6 letters' })
  ticketPrefix?: string;

  @ApiProperty({ example: 'Janhvi Pagare' })
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  adminName!: string;

  @ApiProperty({ example: 'admin@infosys.com' })
  @IsEmail({}, { message: 'A valid Client Admin email address is required' })
  @IsNotEmpty()
  adminEmail!: string;

  @ApiPropertyOptional({ example: '+91 98765 43210' })
  @IsOptional()
  @IsString()
  @MaxLength(30)
  adminPhone?: string;

  @ApiProperty({ example: '2027-12-31', description: 'Last day of access' })
  @IsDateString({}, { message: 'Access until must be a date' })
  accessUntil!: string;

  @ApiProperty({
    example: { autoAssignment: true, whatsappNotifications: false },
    description: 'Every extra feature, ticked (true) or not; basic ticketing is always included',
  })
  @IsObject()
  features!: Record<string, boolean>;

  @ApiProperty({ type: () => CustomLimitsDto })
  @ValidateNested()
  @Type(() => CustomLimitsDto)
  limits!: CustomLimitsDto;
}

/** Super Admin changes a custom company's features and limits */
export class CustomSetupDto {
  @ApiProperty({ example: { autoAssignment: true } })
  @IsObject()
  features!: Record<string, boolean>;

  @ApiProperty({ type: () => CustomLimitsDto })
  @ValidateNested()
  @Type(() => CustomLimitsDto)
  limits!: CustomLimitsDto;
}
