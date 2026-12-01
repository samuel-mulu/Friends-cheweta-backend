import { ForbiddenException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { AppEnv } from '../../config/env';
import { MatchSource, MatchStatus } from '../../generated/prisma/enums';
import { playersPerMatch } from '../../gaming/player-counts';
import { resolveVoice, voiceAllowed } from '../../gaming/voice-settings';
import { PrismaService } from '../../prisma/prisma.service';

/** What the app needs to join a match's voice room. */
export type VoiceTicket = {
  url: string;
  token: string;
  room: string;
  /** False for someone watching (a Karta table queue): they listen only. */
  canSpeak: boolean;
};

const TICKET_TTL = '3h';
const LIVE: MatchStatus[] = [MatchStatus.READY, MatchStatus.PLAYING];

/**
 * Live voice runs on LiveKit (our own VPS); this only hands out tickets: a
 * LiveKit access token (a JWT signed with the LiveKit API secret) for the
 * match's room. Players of the match may speak; a Karta table watcher only
 * listens. Practice matches (bots) and games the admin turned voice off for
 * get none. Without the LIVEKIT_* settings voice is simply off.
 */
@Injectable()
export class VoiceService {
  private readonly jwt = new JwtService();
  private readonly url?: string;
  private readonly apiKey?: string;
  private readonly apiSecret?: string;

  constructor(
    private readonly prisma: PrismaService,
    config: ConfigService<AppEnv, true>,
  ) {
    this.url = config.get('LIVEKIT_URL', { infer: true }) || undefined;
    this.apiKey = config.get('LIVEKIT_API_KEY', { infer: true }) || undefined;
    this.apiSecret = config.get('LIVEKIT_API_SECRET', { infer: true }) || undefined;
  }

  get configured(): boolean {
    return Boolean(this.url && this.apiKey && this.apiSecret);
  }

  /** A ticket to [matchId]'s voice room for [user]. [watching]: their socket joined the match room. */
  async ticket(user: { id: string; fullName: string }, matchId: string, watching = true): Promise<VoiceTicket> {
    if (!this.configured) {
      throw new ServiceUnavailableException({ code: 'VOICE_NOT_CONFIGURED', message: 'Voice chat is not set up.' });
    }
    const match = await this.prisma.match.findUnique({
      where: { id: matchId },
      select: {
        status: true,
        source: true,
        game: { select: { settings: true } },
        gameMode: { select: { playerCount: true, rulesVersion: true } },
        participants: { select: { userId: true } },
      },
    });
    if (!match) throw new NotFoundException({ code: 'MATCH_NOT_FOUND', message: 'Match not found.' });
    if (match.source === MatchSource.PRACTICE || !LIVE.includes(match.status)) {
      throw new ForbiddenException({ code: 'VOICE_OFF', message: 'Voice chat is off for this match.' });
    }
    const settings = (match.game.settings ?? {}) as Record<string, unknown>;
    if (!voiceAllowed(resolveVoice(settings.voice), playersPerMatch(match.gameMode))) {
      throw new ForbiddenException({ code: 'VOICE_OFF', message: 'Voice chat is off for this match.' });
    }

    const canSpeak = match.participants.some((p) => p.userId === user.id);
    if (!canSpeak && !watching) {
      throw new ForbiddenException({ code: 'PLAYER_NOT_IN_MATCH', message: 'Join the match first.' });
    }
    const room = `match-${matchId}`;
    const token = this.jwt.sign(
      {
        name: user.fullName,
        video: { room, roomJoin: true, canSubscribe: true, canPublish: canSpeak, canPublishData: false },
      },
      { secret: this.apiSecret!, issuer: this.apiKey!, subject: user.id, expiresIn: TICKET_TTL, algorithm: 'HS256' },
    );
    return { url: this.url!, token, room, canSpeak };
  }
}
