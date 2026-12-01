import { IsEmail, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength, ValidateIf } from 'class-validator';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

export class ConnectImapMailboxDto {
  @ApiProperty({ example: 'support@infosys-demo.com' })
  @IsEmail()
  @MaxLength(255)
  emailAddress!: string;

  @ApiProperty({ description: 'Mailbox App Password (Gmail: 16 characters from Google Account → Security → App passwords)' })
  @IsString()
  @MinLength(4)
  @MaxLength(200)
  appPassword!: string;

  @ApiProperty({ enum: ['GMAIL', 'ZOHO', 'YAHOO', 'CUSTOM'], default: 'GMAIL' })
  @IsIn(['GMAIL', 'ZOHO', 'YAHOO', 'CUSTOM'])
  preset!: 'GMAIL' | 'ZOHO' | 'YAHOO' | 'CUSTOM';

  @ApiPropertyOptional({ example: 'imap.example.com' })
  @ValidateIf((o) => o.preset === 'CUSTOM')
  @IsString()
  @MaxLength(255)
  imapHost?: string;

  @ApiPropertyOptional({ example: 993 })
  @ValidateIf((o) => o.preset === 'CUSTOM')
  @IsInt()
  @Min(1)
  @Max(65535)
  imapPort?: number;

  @ApiPropertyOptional({ example: 'smtp.example.com' })
  @ValidateIf((o) => o.preset === 'CUSTOM')
  @IsString()
  @MaxLength(255)
  smtpHost?: string;

  @ApiPropertyOptional({ example: 465 })
  @ValidateIf((o) => o.preset === 'CUSTOM')
  @IsInt()
  @Min(1)
  @Max(65535)
  smtpPort?: number;

  @ApiPropertyOptional({ description: 'Login username if different from the email address' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  username?: string;
}
