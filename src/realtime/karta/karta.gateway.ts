import { UseFilters, UsePipes, ValidationPipe } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import { IsBoolean, IsIn, IsInt, IsString, Max, Min, MinLength } from 'class-validator';
import { ChatService } from '../../chat/chat.service';
import {
  KARTA_RANKS,
  KartaMatchRuntimeState,
  KartaRank,
  KartaRuntimeCommand,
  KartaRuntimeEvent,
} from '../../games/karta';
import { LudoCommandDto, MatchJoinDto } from '../dto/ludo-command.dto';
import { Ack, requireUser } from '../gateways/gateway.util';
import { RealtimePublisherService } from '../realtime-publisher.service';
import { AuthenticatedSocket } from '../realtime.types';
import { TurnGameGateway } from '../turn-game/turn-game-gateway';
import { WsAckExceptionFilter } from '../ws-ack-exception.filter';
import { toErrorAck } from '../ws-errors';
import { ConflictException } from '@nestjs/common';
import { KartaRuntimeService, KartaTurnTimerService } from './karta.game';
import { KartaBotDriverService } from '../../practice/karta-bot-driver.service';
import { KartaTableService } from './karta-table.service';

export class KartaCallDto extends LudoCommandDto {
  @IsIn(KARTA_RANKS)
  rank!: KartaRank;
}

export class KartaTableJoinDto {
  @IsString()
  @MinLength(1)
  tableId!: string;
}

export class KartaTableRaiseDto {
  @IsInt()
  @Min(1)
  @Max(100_000_000)
  amountMinor!: number;
}

export class KartaTableAnswerDto {
  @IsBoolean()
  accept!: boolean;
}

export class KartaCallAnswerDto {
  @IsIn(['IN', 'OUT'])
  answer!: 'IN' | 'OUT';
}

export class KartaTableCreateDto {
  @IsInt()
  @Min(1)
  @Max(100_000_000)
  stakeMinor!: number;

  @IsInt()
  @Min(2)
  @Max(4)
  maxSeats!: number;
}

export class KartaSideStakeOfferDto {
  @IsString()
  @MinLength(1)
  backedId!: string;

  @IsInt()
  @Min(1)
  @Max(100_000_000)
  amountMinor!: number;
}

export class KartaSideStakeIdDto {
  @IsString()
  @MinLength(1)
  stakeId!: string;
}

/** Handshake feature of apps that know player-made rooms and side stakes. */
export const KARTA_ROOMS_FEATURE = 'karta-rooms';

/** Karta Lat Lat commands on the shared `/game` namespace. */
@WebSocketGateway({ namespace: '/game' })
@UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }))
@UseFilters(new WsAckExceptionFilter())
export class KartaGateway extends TurnGameGateway<
  KartaMatchRuntimeState,
  KartaRuntimeCommand,
  KartaRuntimeEvent
> {
  constructor(
    runtime: KartaRuntimeService,
    timer: KartaTurnTimerService,
    publisher: RealtimePublisherService,
    chat: ChatService,
    private readonly tables: KartaTableService,
    private readonly bots: KartaBotDriverService,
  ) {
    super(runtime, timer, publisher, chat);
  }

  protected override onJoined(state: KartaMatchRuntimeState): void {
    void this.bots.consider(state); // practice: the bot may choose or deal first
  }

  /** Players join their match; others seated at its table watch it (read-only). */
  @SubscribeMessage('karta:join')
  async join(@ConnectedSocket() socket: AuthenticatedSocket, @MessageBody() dto: MatchJoinDto) {
    return (await this.watching(socket, dto.matchId))
      ? this.watch(socket, dto, true)
      : this.joinMatch(socket, dto);
  }

  @SubscribeMessage('karta:sync')
  async sync(@ConnectedSocket() socket: AuthenticatedSocket, @MessageBody() dto: MatchJoinDto) {
    return (await this.watching(socket, dto.matchId))
      ? this.watch(socket, dto, false)
      : this.syncMatch(socket, dto);
  }

  /** The table I sit at (null when none). */
  @SubscribeMessage('karta:table:mine')
  async tableMine(@ConnectedSocket() socket: AuthenticatedSocket): Promise<Ack> {
    try {
      return { ok: true, data: await this.tables.mine(requireUser(socket).id) };
    } catch (error) {
      return toErrorAck(error);
    }
  }

  /** Join the back of a table's queue while a seat is free. */
  @SubscribeMessage('karta:table:join')
  async tableJoin(
    @ConnectedSocket() socket: AuthenticatedSocket,
    @MessageBody() dto: KartaTableJoinDto,
  ): Promise<Ack> {
    try {
      return { ok: true, data: await this.tables.join(requireUser(socket).id, dto.tableId) };
    } catch (error) {
      return toErrorAck(error);
    }
  }

  @SubscribeMessage('karta:table:leave')
  async tableLeave(@ConnectedSocket() socket: AuthenticatedSocket): Promise<Ack> {
    try {
      await this.tables.leave(requireUser(socket).id);
      return { ok: true };
    } catch (error) {
      return toErrorAck(error);
    }
  }

  @SubscribeMessage('karta:table:raise')
  async tableRaise(
    @ConnectedSocket() socket: AuthenticatedSocket,
    @MessageBody() dto: KartaTableRaiseDto,
  ): Promise<Ack> {
    try {
      return {
        ok: true,
        data: await this.tables.proposeRaise(requireUser(socket).id, dto.amountMinor),
      };
    } catch (error) {
      return toErrorAck(error);
    }
  }

  @SubscribeMessage('karta:table:raise_answer')
  async tableRaiseAnswer(
    @ConnectedSocket() socket: AuthenticatedSocket,
    @MessageBody() dto: KartaTableAnswerDto,
  ): Promise<Ack> {
    try {
      return { ok: true, data: await this.tables.answerRaise(requireUser(socket).id, dto.accept) };
    } catch (error) {
      return toErrorAck(error);
    }
  }

  /** Make a room: I host it, set its stake and seats, and start it when others join. */
  @SubscribeMessage('karta:table:create')
  tableCreate(
    @ConnectedSocket() socket: AuthenticatedSocket,
    @MessageBody() dto: KartaTableCreateDto,
  ) {
    return this.rooms(socket, (userId) => this.tables.create(userId, dto));
  }

  /** The host starts the room (it also starts by itself when full). */
  @SubscribeMessage('karta:table:start')
  tableStart(@ConnectedSocket() socket: AuthenticatedSocket) {
    return this.rooms(socket, (userId) => this.tables.start(userId));
  }

  /** A new stake (up or down) from the next round; the other player answers. */
  @SubscribeMessage('karta:table:stake')
  tableStake(
    @ConnectedSocket() socket: AuthenticatedSocket,
    @MessageBody() dto: KartaTableRaiseDto,
  ) {
    return this.rooms(socket, (userId) => this.tables.proposeStake(userId, dto.amountMinor));
  }

  /** "Who's in at this stake?": anyone in the line calls; everyone else answers. */
  @SubscribeMessage('karta:table:call')
  tableCall(
    @ConnectedSocket() socket: AuthenticatedSocket,
    @MessageBody() dto: KartaTableRaiseDto,
  ) {
    return this.rooms(socket, (userId) => this.tables.callStake(userId, dto.amountMinor));
  }

  @SubscribeMessage('karta:table:call_answer')
  tableCallAnswer(
    @ConnectedSocket() socket: AuthenticatedSocket,
    @MessageBody() dto: KartaCallAnswerDto,
  ) {
    return this.rooms(socket, (userId) => this.tables.answerCall(userId, dto.answer));
  }

  /** Keep the seat, leave the line (free). */
  @SubscribeMessage('karta:table:sit_out')
  tableSitOut(@ConnectedSocket() socket: AuthenticatedSocket) {
    return this.rooms(socket, (userId) => this.tables.sitOut(userId));
  }

  /** Back in the line at the current stake. */
  @SubscribeMessage('karta:table:sit_in')
  tableSitIn(@ConnectedSocket() socket: AuthenticatedSocket) {
    return this.rooms(socket, (userId) => this.tables.sitIn(userId));
  }

  @SubscribeMessage('karta:table:stake_answer')
  tableStakeAnswer(
    @ConnectedSocket() socket: AuthenticatedSocket,
    @MessageBody() dto: KartaTableAnswerDto,
  ) {
    return this.rooms(socket, (userId) => this.tables.answerStake(userId, dto.accept));
  }

  /** The side stakes of the next round (or of the round in play). */
  @SubscribeMessage('karta:table:stakes')
  tableStakes(@ConnectedSocket() socket: AuthenticatedSocket) {
    return this.rooms(socket, (userId) => this.tables.stakes(userId));
  }

  /** Back a player of the next round; someone backing the other player matches it. */
  @SubscribeMessage('karta:table:bet')
  tableBet(
    @ConnectedSocket() socket: AuthenticatedSocket,
    @MessageBody() dto: KartaSideStakeOfferDto,
  ) {
    return this.rooms(socket, async (userId) => {
      await this.tables.offerSideStake(userId, dto.backedId, dto.amountMinor);
      return this.tables.stakes(userId);
    });
  }

  @SubscribeMessage('karta:table:bet_take')
  tableBetTake(
    @ConnectedSocket() socket: AuthenticatedSocket,
    @MessageBody() dto: KartaSideStakeIdDto,
  ) {
    return this.rooms(socket, async (userId) => {
      await this.tables.takeSideStake(userId, dto.stakeId);
      return this.tables.stakes(userId);
    });
  }

  @SubscribeMessage('karta:table:bet_withdraw')
  tableBetWithdraw(
    @ConnectedSocket() socket: AuthenticatedSocket,
    @MessageBody() dto: KartaSideStakeIdDto,
  ) {
    return this.rooms(socket, async (userId) => {
      await this.tables.withdrawSideStake(userId, dto.stakeId);
      return this.tables.stakes(userId);
    });
  }

  /** Room commands need an app that shows rooms and side stakes. */
  private async rooms(
    socket: AuthenticatedSocket,
    action: (userId: string) => Promise<unknown>,
  ): Promise<Ack> {
    try {
      const userId = requireUser(socket).id;
      const features: unknown = socket.handshake?.auth?.features;
      if (!Array.isArray(features) || !features.includes(KARTA_ROOMS_FEATURE))
        throw new ConflictException({
          code: 'APP_UPDATE_REQUIRED',
          message: 'Update the app to play in Karta rooms.',
        });
      return { ok: true, data: await action(userId) };
    } catch (error) {
      return toErrorAck(error);
    }
  }

  /** Seated at this match's table but not one of its two players. */
  private async watching(socket: AuthenticatedSocket, matchId: string): Promise<boolean> {
    const state = await this.runtime.getStoredSnapshot(matchId).catch(() => null);
    const userId = socket.data.user?.id;
    if (!userId || !state || state.game.players.some((p) => p.userId === userId)) return false;
    return this.tables.canWatch(matchId, userId);
  }

  /** A watcher gets the live round (no turn clock, no commands). */
  private async watch(
    socket: AuthenticatedSocket,
    dto: MatchJoinDto,
    joinRoom: boolean,
  ): Promise<Ack> {
    try {
      const state = await this.runtime.getStoredSnapshot(dto.matchId);
      if (!state) throw new Error('MATCH_NOT_FOUND');
      if (joinRoom) await socket.join(this.publisher.matchRoom(dto.matchId));
      return {
        ...(await this.snapshot(dto.matchId, state)),
        timing: await this.timer.getTiming(state),
        watching: true,
      };
    } catch (error) {
      return toErrorAck(error);
    }
  }

  @SubscribeMessage('karta:call')
  call(@ConnectedSocket() socket: AuthenticatedSocket, @MessageBody() dto: KartaCallDto) {
    return this.command(socket, dto, { type: 'CALL', rank: dto.rank });
  }

  @SubscribeMessage('karta:flip')
  flip(@ConnectedSocket() socket: AuthenticatedSocket, @MessageBody() dto: LudoCommandDto) {
    return this.command(socket, dto, { type: 'FLIP' });
  }

  @SubscribeMessage('karta:resign')
  resign(@ConnectedSocket() socket: AuthenticatedSocket, @MessageBody() dto: LudoCommandDto) {
    return this.command(socket, dto, { type: 'RESIGN' });
  }
}
