import { Global, Module } from '@nestjs/common';
import { PushDevicesController } from './push-devices.controller';
import { PushDevicesService } from './push-devices.service';
import { FirebasePushTransport, PushTransport } from './push-transport';
import { PushService } from './push.service';

/** Push notifications: phones register here; any module can send. */
@Global()
@Module({
  controllers: [PushDevicesController],
  providers: [
    PushService,
    PushDevicesService,
    { provide: PushTransport, useClass: FirebasePushTransport },
  ],
  exports: [PushService],
})
export class PushModule {}
