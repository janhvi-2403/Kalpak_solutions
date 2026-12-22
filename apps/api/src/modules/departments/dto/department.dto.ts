import { IsString, IsNotEmpty, IsOptional, IsUUID, Length, Matches, IsBoolean, IsIn, IsEmail, IsArray, ArrayMaxSize, MaxLength } from 'class-validator';

export class CreateDepartmentDto {
  @IsString()
  @IsNotEmpty()
  @Length(2, 100)
  name!: string;

  @IsString()
  @IsNotEmpty()
  @Length(2, 50)
  @Matches(/^[A-Z0-9_-]+$/i, {
    message: 'Code can only contain letters, numbers, hyphens, and underscores',
  })
  code!: string;

  @IsString()
  @IsOptional()
  @Length(0, 500)
  description?: string;

  @IsUUID()
  @IsOptional()
  headUserId?: string | null;

  @IsString()
  @IsOptional()
  @Length(1, 100)
  pocName?: string;

  @IsEmail()
  @IsOptional()
  pocEmail?: string;

  @IsString()
  @IsOptional()
  @Length(3, 30)
  pocPhone?: string;

  @IsUUID()
  @IsOptional()
  pocUserId?: string | null;

  /** Words that send new tickets here automatically, e.g. "vfd", "tripping" */
  @IsArray()
  @IsOptional()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  routingKeywords?: string[];

  @IsBoolean()
  @IsOptional()
  isActive?: boolean;

  /** Skills, services and issue types of the department (each at most 100 entries of 80 characters) */
  @IsArray()
  @IsOptional()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(80, { each: true })
  skills?: string[];

  @IsArray()
  @IsOptional()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(80, { each: true })
  services?: string[];

  @IsArray()
  @IsOptional()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(80, { each: true })
  issueTypes?: string[];

  /** Products handled by this department (ids from the Products page); replaces the current set */
  @IsArray()
  @IsOptional()
  @ArrayMaxSize(500)
  @IsUUID('all', { each: true })
  productIds?: string[];
}

export class UpdateDepartmentDto {
  @IsString()
  @IsOptional()
  @Length(2, 100)
  name?: string;

  @IsString()
  @IsOptional()
  @Length(2, 50)
  @Matches(/^[A-Z0-9_-]+$/i, {
    message: 'Code can only contain letters, numbers, hyphens, and underscores',
  })
  code?: string;

  @IsString()
  @IsOptional()
  @Length(0, 500)
  description?: string;

  @IsUUID()
  @IsOptional()
  headUserId?: string | null;

  @IsString()
  @IsOptional()
  @Length(1, 100)
  pocName?: string | null;

  @IsEmail()
  @IsOptional()
  pocEmail?: string | null;

  @IsString()
  @IsOptional()
  @Length(3, 30)
  pocPhone?: string | null;

  @IsUUID()
  @IsOptional()
  pocUserId?: string | null;

  /** Words that send new tickets here automatically, e.g. "vfd", "tripping" */
  @IsArray()
  @IsOptional()
  @ArrayMaxSize(50)
  @IsString({ each: true })
  @MaxLength(60, { each: true })
  routingKeywords?: string[];

  @IsBoolean()
  @IsOptional()
  isActive?: boolean;

  /** Skills, services and issue types of the department (each at most 100 entries of 80 characters) */
  @IsArray()
  @IsOptional()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(80, { each: true })
  skills?: string[];

  @IsArray()
  @IsOptional()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(80, { each: true })
  services?: string[];

  @IsArray()
  @IsOptional()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @MaxLength(80, { each: true })
  issueTypes?: string[];

  /** Products handled by this department (ids from the Products page); replaces the current set */
  @IsArray()
  @IsOptional()
  @ArrayMaxSize(500)
  @IsUUID('all', { each: true })
  productIds?: string[];
}

export class DepartmentQueryDto {
  @IsString()
  @IsOptional()
  search?: string;

  @IsString()
  @IsOptional()
  @IsIn(['ALL', 'ACTIVE', 'INACTIVE'])
  status?: 'ALL' | 'ACTIVE' | 'INACTIVE';
}

export class ToggleDepartmentStatusDto {
  @IsBoolean()
  @IsNotEmpty()
  isActive!: boolean;
}

