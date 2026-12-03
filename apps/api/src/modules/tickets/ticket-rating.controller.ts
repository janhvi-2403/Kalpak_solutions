import { Body, Controller, Get, HttpCode, HttpStatus, Post, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { Public } from '../../core/auth/public.decorator';
import { RateLimit, RateLimiterGuard } from '../../core/auth/rate-limiter.guard';
import { TicketRatingService } from './ticket-rating.service';

class SubmitRatingDto {
  @IsString()
  @MaxLength(2000)
  token!: string;

  @IsInt()
  @Min(1)
  @Max(5)
  score!: number;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  comment?: string;
}

/** Public endpoints behind the "How did we do?" buttons in the ticket-closed email. */
@ApiTags('Ticket rating (email links)')
@Controller('public/ticket-rating')
@UseGuards(RateLimiterGuard)
export class TicketRatingController {
  constructor(private readonly ratingService: TicketRatingService) {}

  @Get()
  @Public()
  @RateLimit({ points: 30, durationSeconds: 60 })
  @ApiOperation({ summary: 'Ticket behind a rating link (read-only)' })
  async describe(@Query('token') token: string) {
    return this.ratingService.describe(token);
  }

  @Post()
  @Public()
  @HttpCode(HttpStatus.OK)
  @RateLimit({ points: 10, durationSeconds: 60 })
  @ApiOperation({ summary: 'Customer rates the support they received (1-5)' })
  async submit(@Body() dto: SubmitRatingDto) {
    return this.ratingService.submit(dto.token, dto.score, dto.comment);
  }
}
