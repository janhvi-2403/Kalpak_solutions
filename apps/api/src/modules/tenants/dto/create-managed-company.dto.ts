import { IsDateString, IsEmail, IsIn, IsNotEmpty, IsObject, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

/** Super Admin adds a company by hand: access is given by Kalpak, no online payment. */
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

  @ApiProperty({ example: 'PROFESSIONAL', description: 'Any plan code the Super Admin created' })
  @IsString()
  @IsNotEmpty()
  @MaxLength(50)
  plan!: string;

  @ApiProperty({ example: '2027-12-31', description: 'Last day of access' })
  @IsDateString({}, { message: 'Access until must be a date' })
  accessUntil!: string;

  @ApiPropertyOptional({ enum: ['MONTHLY', 'ANNUAL'] })
  @IsOptional()
  @IsIn(['MONTHLY', 'ANNUAL'])
  billingCycle?: 'MONTHLY' | 'ANNUAL';

  @ApiPropertyOptional({
    example: { whatsappNotifications: true, chatbot: false },
    description: 'Features switched on or off for this company only; features not listed follow the plan',
  })
  @IsOptional()
  @IsObject()
  featureOverrides?: Record<string, boolean>;

  @ApiPropertyOptional({
    example: { maxUsers: 10, maxDepartments: 'UNLIMITED' },
    description: "Change to the plan's limits for this company: number added (negative takes away) or UNLIMITED",
  })
  @IsOptional()
  @IsObject()
  limitAdjustments?: Record<string, number | 'UNLIMITED'>;
}
