import { Global, Module } from '@nestjs/common';
import { CompanyAiController, PlatformAiController } from './platform-ai.controller';
import { PlatformAiService } from './platform-ai.service';

@Global()
@Module({
  controllers: [PlatformAiController, CompanyAiController],
  providers: [PlatformAiService],
  exports: [PlatformAiService],
})
export class PlatformAiModule {}
