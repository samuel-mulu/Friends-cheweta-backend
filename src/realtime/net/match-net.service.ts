import { Injectable } from '@nestjs/common';
import { RedisService } from '../../redis/redis.service';
import { PresenceService } from '../presence.service';
import { RealtimePublisherService } from '../realtime-publisher.service';

/** Signal bars (1–4) from a measured round trip; 0 is offline. */
export function barsFor(rttMs: number): number {
  if (rttMs <= 150) return 4;
  if (rttMs <= 300) return 3;
  if (rttMs <= 600) return 2;
  return 1;
}

/** One player's connection as everyone in the match sees it. */
export type NetView = { userId: string; bars: number; online: boolean };

type Stored = { bars: number; at: number };

/** A reading older than this is stale (the player stopped pinging). */
const STALE_MS = 15_000;
const MATCH_TTL_SECONDS = 6 * 60 * 60;
const USER_TTL_SECONDS = 120;

/**
 * Each player's connection in a match, for the signal bars next to every name
 * (Ludo, Dama, Karta). Players ping every few seconds and send the round trip
 * they measured last time; everyone in the match hears about a change of bars
 * (`match:net`), and that a player went offline when their last socket drops.
 * Kept in Redis so every server instance agrees.
 */
@Injectable()
export class MatchNetService {
  constructor(
    private readonly redis: RedisService,
    private readonly presence: PresenceService,
    private readonly publisher: RealtimePublisherService,
  ) {}

  /** A ping from a player of [matchId], with the round trip they measured last ([rttMs]). */
  async report(userId: string, matchId: string, rttMs?: number): Promise<void> {
    const raw = this.redis.raw();
    await raw.set(this.userKey(userId), matchId, { EX: USER_TTL_SECONDS });
    if (rttMs === undefined) return;
    const bars = barsFor(rttMs);
    const previous = this.parse(await raw.hGet(this.matchKey(matchId), userId));
    await raw
      .multi()
      .hSet(this.matchKey(matchId), userId, JSON.stringify({ bars, at: Date.now() } satisfies Stored))
      .expire(this.matchKey(matchId), MATCH_TTL_SECONDS)
      .exec();
    if (previous?.bars !== bars) this.publish(matchId, [{ userId, bars, online: true }]);
  }

  /** The player's last socket dropped: their match sees them offline at once. */
  async offline(userId: string): Promise<void> {
    const raw = this.redis.raw();
    const matchId = await raw.get(this.userKey(userId));
    if (!matchId) return;
    await raw.hSet(this.matchKey(matchId), userId, JSON.stringify({ bars: 0, at: Date.now() } satisfies Stored));
    this.publish(matchId, [{ userId, bars: 0, online: false }]);
  }

  /** Everyone's connection in [matchId] (for a screen that just opened). */
  async state(matchId: string): Promise<NetView[]> {
    const all = await this.redis.raw().hGetAll(this.matchKey(matchId));
    const now = Date.now();
    return Promise.all(
      Object.entries(all).map(async ([userId, raw]) => {
        const stored = this.parse(raw);
        const online = await this.presence.isOnline(userId);
        const fresh = stored !== null && now - stored.at < STALE_MS;
        // Online but silent: connected, quality unknown, so one bar.
        return { userId, online, bars: !online ? 0 : fresh ? Math.max(stored.bars, 1) : 1 };
      }),
    );
  }

  private publish(matchId: string, players: NetView[]): void {
    this.publisher.publishRoom(this.publisher.matchRoom(matchId), 'match:net', { matchId, players }, matchId);
  }

  private parse(raw: string | null | undefined): Stored | null {
    if (!raw) return null;
    try {
      return JSON.parse(raw) as Stored;
    } catch {
      return null;
    }
  }

  private matchKey(matchId: string): string {
    return this.redis.key('net', 'match', matchId);
  }

  private userKey(userId: string): string {
    return this.redis.key('net', 'user', userId);
  }
}
