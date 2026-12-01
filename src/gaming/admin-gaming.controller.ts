import { Body, Controller, Get, Param, Patch, Post, Put, UseGuards } from '@nestjs/common';
import { AuditService } from '../audit/audit.service';
import { CurrentUser } from '../common/decorators/current-user.decorator';
import { AuthenticatedUser } from '../common/interfaces/authenticated-user.interface';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { Roles } from '../common/decorators/roles.decorator';
import { RolesGuard } from '../common/guards/roles.guard';
import { UserRole } from '../generated/prisma/enums';
import { CreateGameModeDto } from './dto/create-game-mode.dto';
import { UpdateGameModeDto } from './dto/update-game-mode.dto';
import { GamingService } from './gaming.service';

@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN)
@Controller('admin/games')
export class AdminGamingController {
  constructor(
    private readonly gamingService: GamingService,
    private readonly audit: AuditService,
  ) {}

  @Get()
  listGames() {
    return this.gamingService.listAdminGames();
  }

  /** Ludo animation timings: labels, ranges, recommended and current values. */
  @Get('ludo/motion')
  ludoMotion() {
    return this.gamingService.adminLudoMotion();
  }

  @Put('ludo/motion')
  async updateLudoMotion(@CurrentUser() admin: AuthenticatedUser, @Body() body: Record<string, unknown>) {
    const result = await this.gamingService.updateLudoMotion(body ?? {});
    await this.audit.write({
      actorUserId: admin.id,
      action: 'LUDO_MOTION_UPDATED',
      entityType: 'GAME',
      entityId: 'LUDO',
      metadata: body,
    });
    return result;
  }

  /** Voice chat on/off per game (and Ludo's 3–4 player rooms). */
  @Get('voice')
  voice() {
    return this.gamingService.voiceSettings();
  }

  @Put(':code/voice')
  async updateVoice(
    @CurrentUser() admin: AuthenticatedUser,
    @Param('code') code: string,
    @Body() body: Record<string, unknown>,
  ) {
    const result = await this.gamingService.updateVoice(code, body ?? {});
    await this.audit.write({
      actorUserId: admin.id,
      action: 'VOICE_SETTINGS_UPDATED',
      entityType: 'GAME',
      entityId: code.toUpperCase(),
      metadata: body,
    });
    return result;
  }

  @Get(':code/modes')
  listModes(@Param('code') code: string) {
    return this.gamingService.listAdminModes(code);
  }

  @Post('modes')
  createMode(@Body() dto: CreateGameModeDto) {
    return this.gamingService.createMode(dto);
  }

  @Patch('modes/:id')
  updateMode(@Param('id') id: string, @Body() dto: UpdateGameModeDto) {
    return this.gamingService.updateMode(id, dto);
  }
}
