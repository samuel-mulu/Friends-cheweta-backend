import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { GameMode } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { CreateGameModeDto } from './dto/create-game-mode.dto';
import { UpdateGameModeDto } from './dto/update-game-mode.dto';
import { ALL_STAKE_RULES, isStakeRules, STAKE_PLAYER_COUNTS, STAKE_RULES } from './player-counts';
import { resolveVoice, VoiceSettings } from './voice-settings';
import {
  LUDO_MOTION_FIELDS,
  LudoMotionValues,
  ludoMotionProblems,
  resolveLudoMotion,
} from './ludo-motion';

@Injectable()
export class GamingService {
  constructor(private readonly prisma: PrismaService) {}

  async listGames() {
    const games = await this.prisma.game.findMany({
      where: { enabled: true },
      orderBy: { name: 'asc' },
    });
    return games;
  }

  /** Voice chat per game, for the admin page (Ludo also has the 3–4 player rooms switch). */
  async voiceSettings() {
    const games = await this.prisma.game.findMany({
      orderBy: { name: 'asc' },
      select: { code: true, name: true, settings: true },
    });
    return games.map((game) => ({
      code: game.code,
      name: game.name,
      ...resolveVoice(this.settingsOf(game.settings).voice),
      hasRooms: game.code === 'LUDO',
    }));
  }

  async updateVoice(gameCode: string, update: Record<string, unknown>) {
    const extra = Object.keys(update).filter((key) => key !== 'enabled' && key !== 'rooms');
    const bad = Object.values(update).some((value) => typeof value !== 'boolean');
    if (extra.length > 0 || bad) {
      throw new BadRequestException({
        code: 'VOICE_SETTINGS_INVALID',
        message: 'Send enabled and/or rooms as true or false.',
      });
    }
    const game = await this.prisma.game.findUnique({
      where: { code: gameCode.toUpperCase() },
      select: { id: true, settings: true },
    });
    if (!game) throw new NotFoundException({ code: 'GAME_NOT_FOUND', message: 'Game not found.' });
    const settings = this.settingsOf(game.settings);
    const voice = { ...resolveVoice(settings.voice), ...(update as Partial<VoiceSettings>) };
    await this.prisma.game.update({
      where: { id: game.id },
      data: { settings: { ...settings, voice } },
    });
    return this.voiceSettings();
  }

  /** What the app needs to play a game (Ludo: its animation timings). */
  async playSettings(gameCode: string): Promise<{ motion?: LudoMotionValues }> {
    if (gameCode.toUpperCase() !== 'LUDO') return {};
    return { motion: await this.ludoMotion() };
  }

  /** Ludo animation timings: the admin's values on top of the recommended ones. */
  async ludoMotion(): Promise<LudoMotionValues> {
    const game = await this.prisma.game.findUnique({
      where: { code: 'LUDO' },
      select: { settings: true },
    });
    return resolveLudoMotion(this.settingsOf(game?.settings).ludoMotion);
  }

  /** The admin page: every timing with its label, range and recommended value. */
  async adminLudoMotion() {
    return { fields: LUDO_MOTION_FIELDS, values: await this.ludoMotion() };
  }

  /** Save some Ludo timings (seconds); the rest keep their values. */
  async updateLudoMotion(update: Record<string, unknown>) {
    const problems = ludoMotionProblems(update);
    if (problems.length > 0) {
      throw new BadRequestException({ code: 'LUDO_MOTION_INVALID', message: problems.join(' ') });
    }
    const game = await this.prisma.game.findUnique({
      where: { code: 'LUDO' },
      select: { id: true, settings: true },
    });
    if (!game) throw new NotFoundException({ code: 'GAME_NOT_FOUND', message: 'Game not found.' });
    const settings = this.settingsOf(game.settings);
    const ludoMotion = {
      ...resolveLudoMotion(settings.ludoMotion),
      ...(update as LudoMotionValues),
    };
    await this.prisma.game.update({
      where: { id: game.id },
      data: { settings: { ...settings, ludoMotion } },
    });
    return { fields: LUDO_MOTION_FIELDS, values: ludoMotion };
  }

  private settingsOf(raw: unknown): Record<string, unknown> {
    return raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  }

  async listAdminGames() {
    return this.prisma.game.findMany({
      orderBy: { name: 'asc' },
      include: { _count: { select: { modes: true, matches: true } } },
    });
  }

  async listAdminModes(gameCode: string) {
    const game = await this.prisma.game.findUnique({ where: { code: gameCode.toUpperCase() } });
    if (!game) {
      throw new NotFoundException({ code: 'GAME_NOT_FOUND', message: 'Game not found.' });
    }

    const modes = await this.prisma.gameMode.findMany({
      where: { gameId: game.id },
      orderBy: [{ stakeAmountMinor: 'asc' }, { playerCount: 'asc' }],
    });
    return modes.map((mode) => this.serializeMode(mode));
  }

  async listModes(gameCode: string) {
    const game = await this.prisma.game.findUnique({ where: { code: gameCode.toUpperCase() } });
    if (!game || !game.enabled) {
      throw new NotFoundException({ code: 'GAME_NOT_FOUND', message: 'Game not found.' });
    }

    const modes = await this.prisma.gameMode.findMany({
      where: {
        gameId: game.id,
        enabled: true,
        custom: false,
        rulesVersion: { in: [...ALL_STAKE_RULES] },
      },
      orderBy: [{ stakeAmountMinor: 'asc' }, { playerCount: 'asc' }],
    });
    return modes.map((mode) => this.serializeMode(mode));
  }

  async createMode(dto: CreateGameModeDto) {
    const game = await this.prisma.game.findUnique({ where: { code: dto.gameCode.toUpperCase() } });
    if (!game) throw new NotFoundException({ code: 'GAME_NOT_FOUND', message: 'Game not found.' });
    if (!isStakeRules(game.code, dto.rulesVersion.trim())) {
      throw new ConflictException({
        code: 'GAME_MODE_RULES_UNSUPPORTED',
        message: `Pick one of ${game.name}'s types: ${(STAKE_RULES[game.code] ?? []).join(', ')}.`,
      });
    }
    if (!(STAKE_PLAYER_COUNTS[game.code] ?? [2]).includes(dto.playerCount)) {
      throw new ConflictException({
        code: 'GAME_MODE_PLAYER_COUNT_NOT_SUPPORTED',
        message: `${game.name} stakes are for ${(STAKE_PLAYER_COUNTS[game.code] ?? [2]).join(', ')} players.`,
      });
    }

    const existing = await this.prisma.gameMode.findUnique({
      where: { code: dto.code.toUpperCase() },
    });
    if (existing) {
      throw new ConflictException({
        code: 'GAME_MODE_CODE_EXISTS',
        message: 'Game mode code already exists.',
      });
    }

    const mode = await this.prisma.gameMode.create({
      data: {
        gameId: game.id,
        code: dto.code.toUpperCase(),
        name: dto.name.trim(),
        playerCount: dto.playerCount,
        stakeAmountMinor: BigInt(dto.stakeAmountMinor),
        platformFeeBps: dto.platformFeeBps,
        goalFeeBps: this.goalFees(game.code, dto.goalFeeBps),
        turnDurationSeconds: dto.turnDurationSeconds,
        rulesVersion: dto.rulesVersion.trim(),
        enabled: dto.enabled ?? true,
      },
    });
    return this.serializeMode(mode);
  }

  async updateMode(id: string, dto: UpdateGameModeDto) {
    const existing = await this.prisma.gameMode.findUnique({
      where: { id },
      include: { game: { select: { code: true } } },
    });
    if (!existing)
      throw new NotFoundException({ code: 'GAME_MODE_NOT_FOUND', message: 'Game mode not found.' });

    const mode = await this.prisma.gameMode.update({
      where: { id },
      data: {
        ...(dto.name !== undefined ? { name: dto.name.trim() } : {}),
        ...(dto.stakeAmountMinor !== undefined
          ? { stakeAmountMinor: BigInt(dto.stakeAmountMinor) }
          : {}),
        ...(dto.platformFeeBps !== undefined ? { platformFeeBps: dto.platformFeeBps } : {}),
        ...(dto.goalFeeBps !== undefined
          ? { goalFeeBps: this.goalFees(existing.game.code, dto.goalFeeBps) }
          : {}),
        ...(dto.turnDurationSeconds !== undefined
          ? { turnDurationSeconds: dto.turnDurationSeconds }
          : {}),
        ...(dto.enabled !== undefined ? { enabled: dto.enabled } : {}),
      },
    });
    return this.serializeMode(mode);
  }

  /** Ludo's fee per goal: four values (goals 1-4) or none (the stake's fee for every goal). */
  private goalFees(gameCode: string, fees: number[] | undefined): number[] {
    if (!fees?.length) return [];
    if (gameCode !== 'LUDO' || fees.length !== 4) {
      throw new BadRequestException({
        code: 'GAME_MODE_GOAL_FEES_INVALID',
        message: 'A fee per goal is for Ludo only: give four values (1, 2, 3 and 4 home) or none.',
      });
    }
    return fees;
  }

  private serializeMode(mode: GameMode) {
    return { ...mode, stakeAmountMinor: mode.stakeAmountMinor.toString() };
  }
}
