import {
  IsString,
  IsOptional,
  Length,
  IsUUID,
  IsBoolean,
  IsArray,
  ArrayMaxSize,
  IsInt,
  Min,
  Max,
} from 'class-validator';

export class UpdateEmployeeProfileDto {
  @IsUUID()
  @IsOptional()
  departmentId?: string | null;

  @IsString()
  @IsOptional()
  @Length(0, 100)
  designation?: string;

  @IsArray()
  @ArrayMaxSize(30)
  @IsString({ each: true })
  @Length(1, 50, { each: true })
  @IsOptional()
  skills?: string[];

  @IsString()
  @IsOptional()
  @Length(0, 30)
  phone?: string;

  @IsBoolean()
  @IsOptional()
  isAvailable?: boolean;

  /** Per-person cap on open tickets; null means use the company default. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  maxOpenTickets?: number | null;
}

export class UpdateMyAvailabilityDto {
  @IsBoolean()
  isAvailable!: boolean;
}
