import { ChatService } from '../../chat/chat.service';
import { Ack, requireUser } from '../gateways/gateway.util';
import { LudoCommandDto, MatchJoinDto } from '../dto/ludo-command.dto';
import { RealtimePublisherService } from '../realtime-publisher.service';
import { AuthenticatedSocket } from '../realtime.types';
import { toErrorAck } from '../ws-errors';
import { CommandBody, TurnGameCommand, TurnGameEvent, TurnGameState } from './turn-game.definition';
import { TurnGameRuntime } from './turn-game-runtime';
import { TurnGameTimer } from './turn-game-timer';

/**
 * Shared socket handling for a turn game (join, sync, commands). A concrete
 * gateway declares its `@SubscribeMessage` handlers and calls these.
 * Connection, auth, chat and reactions live in `gateways/`; the match
 * room is shared.
 */
export abstract class TurnGameGateway<
  S extends TurnGameState,
  C extends TurnGameCommand,
  E extends TurnGameEvent,
> {
  protected constructor(
    protected readonly runtime: TurnGameRuntime<S, C, E>,
    protected readonly timer: TurnGameTimer<S, C, E>,
    protected readonly publisher: RealtimePublisherService,
    protected readonly chat: ChatService,
  ) {
    // Results whose save finished late were never published: publish them
    // now, in order, so every client catches up (or sees the gap and resyncs).
    this.runtime.onRecovered((_matchId, recovered) => {
      for (const entry of recovered) {
        this.publisher.publishTurnGame(
          { duplicate: false, commandId: entry.commandId, events: entry.events },
          this.runtime.definition,
        );
      }
    });
  }

  /** Called after a player joins (e.g. a practice bot may act first). */
  protected onJoined(_state: S): void {}

  protected async joinMatch(socket: AuthenticatedSocket, dto: MatchJoinDto): Promise<Ack> {
    try {
      const user = requireUser(socket);
      const state = await this.runtime.getSnapshot(dto.matchId, user.id);
      await socket.join(this.publisher.matchRoom(dto.matchId));
      const timing = await this.timer.onMatchJoined(dto.matchId, user.id, state);
      const recentMessages = await this.chat.getMatchHistory(dto.matchId).catch(() => []);
      this.onJoined(state);
      return { ...(await this.snapshot(dto.matchId, state)), timing, recentMessages };
    } catch (error) {
      return toErrorAck(error);
    }
  }

  protected async syncMatch(socket: AuthenticatedSocket, dto: MatchJoinDto): Promise<Ack> {
    try {
      const user = requireUser(socket);
      const state = await this.runtime.getSnapshot(dto.matchId, user.id);
      return {
        ...(await this.snapshot(dto.matchId, state)),
        timing: await this.timer.getTiming(state),
      };
    } catch (error) {
      return toErrorAck(error);
    }
  }

  protected async command(
    socket: AuthenticatedSocket,
    dto: LudoCommandDto,
    body: CommandBody<C>,
  ): Promise<Ack> {
    try {
      const user = requireUser(socket);
      if (!socket.rooms.has(this.publisher.matchRoom(dto.matchId)))
        throw new Error('MATCH_ROOM_NOT_JOINED');
      if (this.runtime.definition.requiresAllJoined?.(body))
        await this.timer.assertAllJoined(dto.matchId);
      const result = await this.runtime.execute({
        ...body,
        matchId: dto.matchId,
        commandId: dto.commandId,
        playerId: user.id,
        expectedVersion: dto.expectedVersion,
      } as unknown as C & { matchId: string });
      this.publisher.publishTurnGame(result, this.runtime.definition);
      if (!result.duplicate) await this.timer.afterCommand(result.state, user.id);
      return {
        ok: true,
        commandId: dto.commandId,
        version: result.state.game.version,
        duplicate: result.duplicate,
      };
    } catch (error) {
      return toErrorAck(error);
    }
  }

  protected async snapshot(matchId: string, state: S) {
    return {
      ok: true as const,
      state: this.runtime.definition.publicState(state),
      version: state.game.version,
      participants: await this.runtime.getParticipantViews(matchId, state),
      ...(this.runtime.definition.snapshotExtras?.(state) ?? {}),
    };
  }
}
