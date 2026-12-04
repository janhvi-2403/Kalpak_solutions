import { Global, Module } from '@nestjs/common';
import { PlatformAiController } from './platform-ai.controller';
import { PlatformAiService } from './platform-ai.service';

@Global()
@Module({
  controllers: [PlatformAiController],
  providers: [PlatformAiService],
  exports: [PlatformAiService],
})
export class PlatformAiModule {}
