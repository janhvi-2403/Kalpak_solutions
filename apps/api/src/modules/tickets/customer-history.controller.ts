import { Controller, Get, Query, UseGuards } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsString, MaxLength } from 'class-validator';
import { Public } from '../../core/auth/public.decorator';
import { RateLimit, RateLimiterGuard } from '../../core/auth/rate-limiter.guard';
import { CustomerHistoryService } from './customer-history.service';

class HistoryQueryDto {
  @IsString()
  @MaxLength(2000)
  token!: string;
}

/** "My requests" page behind the link in every customer email. No login: signed link. */
@ApiTags('Customer requests (link)')
@Controller('public/my-requests')
@UseGuards(RateLimiterGuard)
export class CustomerHistoryController {
  constructor(private readonly history: CustomerHistoryService) {}

  @Get()
  @Public()
  @RateLimit({ points: 30, durationSeconds: 60 })
  @ApiOperation({ summary: "All of the customer's tickets with their status and chat links" })
  view(@Query() query: HistoryQueryDto) {
    return this.history.view(query.token);
  }
}
