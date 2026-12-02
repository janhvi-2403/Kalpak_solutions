import { IsEmail, IsIn, IsNotEmpty, IsOptional, IsString, IsUUID, MaxLength, MinLength } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { SystemRole } from '@kalpak/types';

export const INVITABLE_ROLES = [SystemRole.CLIENT_ADMIN, SystemRole.DEPARTMENT_ADMIN, SystemRole.SUPPORT_EMPLOYEE];

export class CreateInvitationDto {
  @ApiProperty({ example: 'technician@acme.com', description: 'Employee work email address to invite' })
  @IsEmail({}, { message: 'A valid employee email address is required' })
  @IsNotEmpty()
  email!: string;

  @ApiProperty({
    enum: SystemRole,
    example: SystemRole.SUPPORT_EMPLOYEE,
    description: 'System role to grant upon acceptance',
  })
  // Only company roles can be invited. SUPER_ADMIN (platform) and CUSTOMER (portal) are never
  // granted through a company invitation.
  @IsIn(INVITABLE_ROLES, { message: 'Role must be CLIENT_ADMIN, DEPARTMENT_ADMIN or SUPPORT_EMPLOYEE' })
  role!: SystemRole;

  @ApiPropertyOptional({ example: 'Field Support', description: 'Department or unit within the company' })
  @IsString()
  @IsOptional()
  @MaxLength(100)
  department?: string;

  @ApiPropertyOptional({ example: 'Rahul Sharma', description: 'Full name of the invited employee / department head' })
  @IsString()
  @IsOptional()
  @MaxLength(150)
  fullName?: string;

  @ApiPropertyOptional({ example: '+91 98765 43210', description: 'Phone number of the invited member' })
  @IsString()
  @IsOptional()
  @MaxLength(30)
  phone?: string;

  @ApiPropertyOptional({ example: 'Head of Maintenance', description: 'Designation / job title' })
  @IsString()
  @IsOptional()
  @MaxLength(100)
  designation?: string;
}

/** A department head (or client admin) inviting a support employee into a department. */
export class CreateTeamInvitationDto {
  @ApiProperty({ example: 'technician@acme.com' })
  @IsEmail({}, { message: 'A valid employee email address is required' })
  email!: string;

  @ApiProperty({ example: 'Rahul Sharma' })
  @IsString()
  @MinLength(2)
  @MaxLength(150)
  fullName!: string;

  @ApiProperty({ description: 'Department the employee joins (must be one you head)' })
  @IsUUID()
  departmentId!: string;

  @ApiPropertyOptional({ example: '+91 98765 43210' })
  @IsString()
  @IsOptional()
  @MaxLength(30)
  phone?: string;

  @ApiPropertyOptional({ example: 'Field Technician' })
  @IsString()
  @IsOptional()
  @MaxLength(100)
  designation?: string;
}
