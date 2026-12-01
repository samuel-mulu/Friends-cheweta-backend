import { UseFilters, UsePipes, ValidationPipe } from '@nestjs/common';
import { ConnectedSocket, MessageBody, SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import { Type } from 'class-transformer';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { Ack, requireUser } from '../gateways/gateway.util';
import { RealtimePublisherService } from '../realtime-publisher.service';
import { AuthenticatedSocket } from '../realtime.types';
import { WsAckExceptionFilter } from '../ws-ack-exception.filter';
import { toErrorAck } from '../ws-errors';
import { MatchNetService } from './match-net.service';

export class NetPingDto {
  @IsOptional()
  @IsString()
  @MaxLength(64)
  matchId?: string;

  /** The round trip this player measured on their previous ping (ms). */
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(60_000)
  rttMs?: number;
}

export class NetStateDto {
  @IsString()
  @MaxLength(64)
  matchId!: string;
}

/**
 * Connection quality in a match: `net:ping` answers at once (the client times
 * it) and records what the player measured; `net:state` gives everyone's bars.
 * Only sockets that joined the match room (players, Karta table watchers) count,
 * so no database lookup is needed per ping.
 */
@WebSocketGateway({ namespace: '/game' })
@UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }))
@UseFilters(new WsAckExceptionFilter())
export class MatchNetGateway {
  constructor(
    private readonly net: MatchNetService,
    private readonly publisher: RealtimePublisherService,
  ) {}

  @SubscribeMessage('net:ping')
  async ping(@ConnectedSocket() socket: AuthenticatedSocket, @MessageBody() dto: NetPingDto): Promise<Ack> {
    try {
      const user = requireUser(socket);
      if (dto.matchId && socket.rooms.has(this.publisher.matchRoom(dto.matchId))) {
        await this.net.report(user.id, dto.matchId, dto.rttMs);
      }
      return { ok: true, data: { serverTime: Date.now() } };
    } catch (error) {
      return toErrorAck(error);
    }
  }

  @SubscribeMessage('net:state')
  async state(@ConnectedSocket() socket: AuthenticatedSocket, @MessageBody() dto: NetStateDto): Promise<Ack> {
    try {
      requireUser(socket);
      if (!socket.rooms.has(this.publisher.matchRoom(dto.matchId))) {
        return { ok: true, data: { matchId: dto.matchId, players: [] } };
      }
      return { ok: true, data: { matchId: dto.matchId, players: await this.net.state(dto.matchId) } };
    } catch (error) {
      return toErrorAck(error);
    }
  }
}
