import { Body, Controller, Get, HttpCode, HttpStatus, Param, ParseUUIDPipe, Post, Query, Res, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Public } from '../../core/auth/public.decorator';
import { RateLimit, RateLimiterGuard } from '../../core/auth/rate-limiter.guard';
import { TicketChatService } from './ticket-chat.service';
import { MAX_ATTACHMENT_BYTES, sendAttachment, UploadedFileLike } from './ticket-attachments.service';

export class SendChatMessageDto {
  @IsString()
  @MinLength(1)
  @MaxLength(4000)
  message!: string;
}

class CustomerChatMessageDto extends SendChatMessageDto {
  @IsString()
  @MaxLength(2000)
  token!: string;
}

class CustomerFileDto {
  @IsString()
  @MaxLength(2000)
  token!: string;

  @IsOptional()
  @IsString()
  @MaxLength(3800)
  message?: string;
}

class TokenQueryDto {
  @IsString()
  @MaxLength(2000)
  token!: string;
}

/** Uploads are kept in memory, one file, capped before they reach our code. */
export const UPLOAD_OPTIONS = { limits: { fileSize: MAX_ATTACHMENT_BYTES, files: 1, fields: 10 } };

class CustomerChatQueryDto {
  @IsString()
  @MaxLength(2000)
  token!: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  after?: string;
}

/**
 * Customer side of the ticket chat, opened from the "Chat with our support team" button in
 * every ticket email. No login: the signed token names the company, ticket and customer.
 */
@ApiTags('Ticket chat (customer link)')
@Controller('public/ticket-chat')
@UseGuards(RateLimiterGuard)
export class TicketChatController {
  constructor(private readonly chatService: TicketChatService) {}

  @Get()
  @Public()
  @RateLimit({ points: 60, durationSeconds: 60 })
  @ApiOperation({ summary: 'Conversation for the ticket behind a chat link (also marks the customer as online)' })
  async view(@Query() query: CustomerChatQueryDto) {
    return this.chatService.customerView(query.token, query.after);
  }

  @Post('messages')
  @Public()
  @HttpCode(HttpStatus.OK)
  @RateLimit({ points: 20, durationSeconds: 60 })
  @ApiOperation({ summary: 'Customer sends a chat message' })
  async send(@Body() dto: CustomerChatMessageDto) {
    return this.chatService.customerSend(dto.token, dto.message);
  }

  @Post('typing')
  @Public()
  @HttpCode(HttpStatus.OK)
  @RateLimit({ points: 40, durationSeconds: 60 })
  @ApiOperation({ summary: 'Customer is typing (shown to the engineer for a few seconds)' })
  async typing(@Body() dto: TokenQueryDto) {
    return this.chatService.customerTyping(dto.token);
  }

  @Post('attachments')
  @Public()
  @HttpCode(HttpStatus.OK)
  @RateLimit({ points: 10, durationSeconds: 60 })
  @UseInterceptors(FileInterceptor('file', UPLOAD_OPTIONS))
  @ApiOperation({ summary: 'Customer sends a file (photo, PDF...) in the chat' })
  async sendFile(@Body() dto: CustomerFileDto, @UploadedFile() file?: UploadedFileLike) {
    return this.chatService.customerSendFile(dto.token, file, dto.message);
  }

  @Get('attachments/:attachmentId')
  @Public()
  @RateLimit({ points: 120, durationSeconds: 60 })
  @ApiOperation({ summary: 'Download a file from the customer conversation' })
  async getFile(
    @Param('attachmentId', ParseUUIDPipe) attachmentId: string,
    @Query() query: TokenQueryDto,
    @Res() res: Response,
  ) {
    sendAttachment(res, await this.chatService.customerFile(query.token, attachmentId));
  }
}
