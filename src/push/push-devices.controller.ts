import { Body, Controller, Delete, HttpCode, Post, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import { RegisterPushDeviceDto, RemovePushDeviceDto } from './push-devices.dto';
import { PushDevicesService } from './push-devices.service';

/** The signed-in player's phones for push notifications. */
@UseGuards(JwtAuthGuard)
@Controller('notifications/devices')
export class PushDevicesController {
  constructor(private readonly devices: PushDevicesService) {}

  @Post()
  @HttpCode(200)
  register(@CurrentUser() user: AuthenticatedUser, @Body() dto: RegisterPushDeviceDto) {
    return this.devices.register(user.id, dto);
  }

  @Delete()
  remove(@CurrentUser() user: AuthenticatedUser, @Body() dto: RemovePushDeviceDto) {
    return this.devices.remove(user.id, dto.token);
  }
}
