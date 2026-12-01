import { UseFilters, UsePipes, ValidationPipe } from '@nestjs/common';
import { ConnectedSocket, MessageBody, SubscribeMessage, WebSocketGateway } from '@nestjs/websockets';
import { IsString, MaxLength } from 'class-validator';
import { Ack, requireUser } from '../gateways/gateway.util';
import { RealtimePublisherService } from '../realtime-publisher.service';
import { AuthenticatedSocket } from '../realtime.types';
import { WsAckExceptionFilter } from '../ws-ack-exception.filter';
import { toErrorAck } from '../ws-errors';
import { VoiceService } from './voice.service';

export class VoiceTicketDto {
  @IsString()
  @MaxLength(64)
  matchId!: string;
}

/**
 * `voice:ticket {matchId}` → `{ url, token, room, canSpeak }` for LiveKit.
 * Players of the match get one; anyone else only while watching it (a Karta
 * table queue, joined to the match room).
 */
@WebSocketGateway({ namespace: '/game' })
@UsePipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }))
@UseFilters(new WsAckExceptionFilter())
export class VoiceGateway {
  constructor(
    private readonly voice: VoiceService,
    private readonly publisher: RealtimePublisherService,
  ) {}

  @SubscribeMessage('voice:ticket')
  async ticket(@ConnectedSocket() socket: AuthenticatedSocket, @MessageBody() dto: VoiceTicketDto): Promise<Ack> {
    try {
      const user = requireUser(socket);
      // A player gets a ticket even if this arrives before their match:join
      // finished; someone else must be watching (joined the match room).
      const watching = socket.rooms.has(this.publisher.matchRoom(dto.matchId));
      return { ok: true, data: await this.voice.ticket(user, dto.matchId, watching) };
    } catch (error) {
      return toErrorAck(error);
    }
  }
}
