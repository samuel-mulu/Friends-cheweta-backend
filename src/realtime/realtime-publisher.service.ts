import { Injectable, Optional } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { Server } from 'socket.io';
import { ChallengeTransition, seatsOf } from '../challenge/challenge.types';
import { LobbyRooms } from '../lobby/lobby-rooms';
import { REALTIME_PROTOCOL_VERSION } from './realtime.types';

export const LUDO_EVENT_NAMES: Record<string, string> = {
  STARTING_ROLL: 'ludo:starting_roll',
  STARTING_ROLL_TIE: 'ludo:starting_roll_tie',
  MATCH_STARTED: 'match:started',
  TURN_STARTED: 'ludo:turn_started',
  DICE_ROLLED: 'ludo:dice_rolled',
  LEGAL_MOVES_READY: 'ludo:legal_moves_ready',
  NO_LEGAL_MOVE: 'ludo:no_legal_move',
  THIRD_SIX_FORFEITED: 'ludo:third_six_forfeited',
  TOKEN_MOVED: 'ludo:token_moved',
  TOKEN_CAPTURED: 'ludo:token_captured',
  TOKEN_FINISHED: 'ludo:token_finished',
  EXTRA_ROLL_GRANTED: 'ludo:extra_roll_granted',
  PLAYER_FINISHED: 'ludo:player_finished',
  PLAYER_RESIGNED: 'ludo:player_resigned',
  CAPTURE_MISSED: 'ludo:capture_missed',
  MATCH_FINISHED: 'match:finished',
};

export const DAMA_EVENT_NAMES: Record<string, string> = {
  PIECE_MOVED: 'dama:piece_moved',
  TURN_STARTED: 'dama:turn_started',
  PIECE_CLAIMED: 'dama:piece_claimed',
  CLAIM_FAILED: 'dama:claim_failed',
  DRAW_OFFERED: 'dama:draw_offered',
  DRAW_DECLINED: 'dama:draw_declined',
  DRAW_ACCEPTED: 'dama:draw_accepted',
  PLAYER_RESIGNED: 'dama:player_resigned',
  MATCH_FINISHED: 'match:finished',
};

/** Admin dashboards receive a read-only copy of every authoritative match event. */
export const ADMIN_OPERATIONS_ROOM = 'admin:operations';
export const PLAYER_COMMUNICATIONS_ROOM = 'players:communications';

@Injectable()
export class RealtimePublisherService {
  private server?: Server;

  constructor(@Optional() private readonly rooms?: LobbyRooms) {}

  attach(server: Server): void {
    this.server = server;
  }

  /** Any turn game: events go out under the definition's socket names. */
  publishTurnGame(
    result: {
      duplicate: boolean;
      commandId?: string;
      events: Array<{ type: string; matchId: string; version: number }>;
    },
    definition: { key: string; eventNames: Record<string, string> },
  ): void {
    this.publishEvents(result, definition.eventNames, `${definition.key}:event`);
  }

  private publishEvents(
    result: {
      duplicate: boolean;
      commandId?: string;
      events: Array<{ type: string; matchId: string; version: number }>;
    },
    names: Record<string, string>,
    fallback: string,
  ): void {
    const server = this.server;
    if (!server || result.duplicate) return;
    // One command can emit several events at the same state version (a roll
    // and its auto-played move, for instance). The batch fields let clients
    // order those and know when the burst is complete.
    const batchId = result.commandId ?? randomUUID();
    const serverTime = new Date().toISOString();
    result.events.forEach((event, batchIndex) => {
      const envelope = {
        protocolVersion: REALTIME_PROTOCOL_VERSION,
        eventId: randomUUID(),
        serverTime,
        matchId: event.matchId,
        version: event.version,
        batchId,
        batchIndex,
        batchSize: result.events.length,
        data: event,
      };
      server.to(this.matchRoom(event.matchId)).emit(names[event.type] ?? fallback, envelope);
      server.to(ADMIN_OPERATIONS_ROOM).emit('admin:match_event', envelope);
    });
  }

  publishUser(userId: string, eventName: string, data: unknown, matchId?: string): void {
    this.publishRoom(this.userRoom(userId), eventName, data, matchId);
  }

  /** A lobby change at a stake: its stake room and its game's room (each socket gets it once). */
  publishLobby(gameModeId: string, eventName: string, data: Record<string, unknown>): void {
    this.publishRoom(this.lobbyRooms(gameModeId), eventName, { gameModeId, ...data });
  }

  /**
   * A change everyone looking at the game should see (e.g. a Karta room any
   * stake can join): its stake's rooms and the game's room, once per socket.
   */
  publishLobbyGame(
    gameId: string,
    gameModeId: string,
    eventName: string,
    data: Record<string, unknown>,
  ): void {
    const rooms = new Set([...this.lobbyRooms(gameModeId), `lobby-game:${gameId}`]);
    // gameId lets apps keep events of rooms whose (hidden) mode they do not list.
    this.publishRoom([...rooms], eventName, { gameId, gameModeId, ...data });
  }

  publishRoom(room: string | string[], eventName: string, data: unknown, matchId?: string): void {
    if (!this.server) return;
    this.server.to(room).emit(eventName, {
      protocolVersion: REALTIME_PROTOCOL_VERSION,
      eventId: randomUUID(),
      serverTime: new Date().toISOString(),
      ...(matchId ? { matchId } : {}),
      data,
    });
  }

  /** Single broadcast path for every challenge outcome (user command, disconnect, sweep). */
  publishChallengeTransition(transition: ChallengeTransition): void {
    const { challenge, event } = transition;
    for (const userId of new Set(seatsOf(challenge))) {
      if (userId) this.publishUser(userId, event, challenge);
    }
    for (const player of transition.restoredPlayers) {
      this.publishLobby(challenge.gameModeId, 'lobby:player_available', { player });
    }
    for (const userId of transition.leftUserIds) {
      this.publishLobby(challenge.gameModeId, 'lobby:player_left', { player: { userId } });
    }
    for (const { userId, match } of transition.matchReady) {
      this.publishUser(userId, 'match:ready', { match }, match.id);
    }
  }

  lobbyRoom(gameModeId: string): string {
    return `lobby:${gameModeId}`;
  }

  /** Every room that shows this stake. */
  lobbyRooms(gameModeId: string): string[] {
    return this.rooms?.roomsFor(gameModeId) ?? [this.lobbyRoom(gameModeId)];
  }

  userRoom(userId: string): string {
    return `user:${userId}`;
  }

  matchRoom(matchId: string): string {
    return `match:${matchId}`;
  }
}
