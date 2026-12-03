import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { Public } from '../../core/auth/public.decorator';
import { RateLimit, RateLimiterGuard } from '../../core/auth/rate-limiter.guard';
import { TicketChatService } from './ticket-chat.service';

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
}
