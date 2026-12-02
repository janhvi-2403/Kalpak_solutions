import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { Public } from '../../core/auth/public.decorator';
import { RateLimit, RateLimiterGuard } from '../../core/auth/rate-limiter.guard';
import { TicketFeedbackService, FeedbackAnswer } from './ticket-feedback.service';

class SubmitTicketFeedbackDto {
  @IsString()
  @MaxLength(2000)
  token!: string;

  @IsIn(['FIXED', 'NOT_FIXED'])
  answer!: FeedbackAnswer;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  message?: string;
}

/**
 * Public endpoints behind the "Is your issue fixed?" email buttons. No login: the signed token
 * identifies the company, ticket, customer and resolution. GET never changes anything (email
 * security scanners open links automatically); the answer is only applied on POST.
 */
@ApiTags('Ticket feedback (email links)')
@Controller('public/ticket-feedback')
@UseGuards(RateLimiterGuard)
export class TicketFeedbackController {
  constructor(private readonly feedbackService: TicketFeedbackService) {}

  @Get()
  @Public()
  @RateLimit({ points: 30, durationSeconds: 60 })
  @ApiOperation({ summary: 'Describe the ticket behind a feedback link (read-only)' })
  async describe(@Query('token') token: string) {
    return this.feedbackService.describe(token);
  }

  @Post()
  @Public()
  @HttpCode(HttpStatus.OK)
  @RateLimit({ points: 10, durationSeconds: 60 })
  @ApiOperation({ summary: 'Customer answers "Is your issue fixed?" from the resolution email' })
  async submit(@Body() dto: SubmitTicketFeedbackDto) {
    return this.feedbackService.submit(dto.token, dto.answer, dto.message);
  }
}
