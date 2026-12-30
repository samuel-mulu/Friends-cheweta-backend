import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { MatchSource, MatchStatus, UserRole } from '../generated/prisma/enums';
import { LudoMatchRuntimeState } from '../games/ludo/runtime';
import { PrismaService } from '../prisma/prisma.service';

/** Any game's runtime state: history only needs the authoritative version. */
export type VersionedState = { game: { version: number } };
export type RecordedEvent = { type: string; version: number };
export type DurableCommand = { fingerprint: string | null; resultingVersion: number };
export type CommandAdmission = { checkpointMatches: boolean; command: DurableCommand | null };

/** What a player's own history shows; an absent filter shows everything. */
export type MatchFilters = {
  /** Game code, e.g. LUDO. */
  game?: string;
  result?: 'won' | 'lost';
  players?: 'human' | 'practice';
};

const EVENTS_PER_VERSION = 1_000;

/** The money fields of a match row, whatever else was selected with it. */
type MatchRow = {
  stakeAmountMinor: bigint;
  gameMode?: object;
  entries?: Array<{ amountMinor: bigint }>;
  settlement: {
    potAmountMinor: bigint;
    platformFeeMinor: bigint;
    payoutAmountMinor: bigint;
  } | null;
};

const DAY_MS = 24 * 60 * 60 * 1000;
/** Matches that will never receive another event. */
const CLOSED_STATUSES: MatchStatus[] = [
  MatchStatus.FINISHED,
  MatchStatus.CANCELLED,
  MatchStatus.ABORTED,
];
const PRUNE_BATCH_MATCHES = 200;
const PRUNE_MAX_BATCHES = 10;

/**
 * The live state being saved is not a continuation of what PostgreSQL holds
 * (e.g. Redis came back from an older save and a command was played on it):
 * PostgreSQL has a different prior checkpoint or conflicting events.
 * Nothing was written.
 */
export class StaleRuntimeStateError extends Error {
  constructor(readonly matchId: string) {
    super('STALE_RUNTIME_STATE');
  }
}

/** JSON with object keys sorted (jsonb does not keep key order). */
function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : item,
  );
}

/** A stored runtime state without its server-only part. */
function withoutSecret(state: Prisma.JsonValue): Prisma.JsonValue {
  if (!state || typeof state !== 'object' || Array.isArray(state)) return state;
  const visible = { ...state };
  delete visible.secret;
  return visible;
}

/**
 * An event as the app plays it back: without the choices a player had
 * (`legalMoves`) and what the row already says, so a long match stays a small
 * download on mobile data. Admins get the full record.
 */
function playbackEvent(event: {
  sequence: number;
  version: number;
  type: string;
  payload: Prisma.JsonValue;
  createdAt: Date;
}) {
  const { sequence, version, type, createdAt } = event;
  const payload = { ...(event.payload as Prisma.JsonObject) };
  for (const key of ['matchId', 'version', 'type', 'legalMoves']) delete payload[key];
  return { sequence, version, type, createdAt, payload };
}

@Injectable()
export class MatchHistoryService {
  constructor(private readonly prisma: PrismaService) {}

  async persistExecution(input: {
    matchId: string;
    commandId: string;
    fingerprint: string | null;
    previousVersion: number;
    state: VersionedState;
    events: RecordedEvent[];
    terminal?: { winnerOrder: string[]; isDraw: boolean };
  }): Promise<boolean> {
    const { matchId, commandId, fingerprint, previousVersion, state, events } = input;
    const version = state.game.version;
    if (
      version <= previousVersion ||
      events.length === 0 ||
      events.length > EVENTS_PER_VERSION ||
      events[0].version !== previousVersion + 1 ||
      events.at(-1)?.version !== version
    ) {
      throw new StaleRuntimeStateError(matchId);
    }
    // All events of this command share its resulting version as their sequence base.
    const batch = events.map((event, index) => ({
      matchId,
      commandId,
      sequence: version * EVENTS_PER_VERSION + index,
      version: event.version,
      commandFingerprint: index === 0 ? fingerprint : null,
      type: event.type,
      payload: this.toJson(event),
    }));

    return this.prisma.$transaction(async (tx) => {
      // This row also serializes competing saves if a Redis lease expired.
      const updated = await tx.matchCheckpoint.updateMany({
        where: { matchId, version: previousVersion },
        data: { version, state: this.toJson(state) },
      });
      if (updated.count === 1) {
        const inserted = await tx.matchEvent.createMany({ data: batch, skipDuplicates: true });
        // A command binding or event position already exists. Roll back the checkpoint too.
        if (inserted.count !== batch.length) throw new StaleRuntimeStateError(matchId);
        if (input.terminal) {
          // Make the existing FINISHING reconciler able to find the result even
          // if the process and Redis are lost immediately after this transaction.
          const updatedMatch = await tx.$executeRaw`
            UPDATE "Match"
            SET "status" = 'FINISHING',
                "winnerOrder" = ${JSON.stringify(input.terminal.winnerOrder)}::jsonb,
                "isDraw" = ${input.terminal.isDraw},
                "resultVersion" = ${version},
                "startedAt" = coalesce("startedAt", now()),
                "updatedAt" = now()
            WHERE "id" = ${matchId} AND "status" IN ('READY', 'PLAYING')
              AND "entrySecuredAt" IS NOT NULL
          `;
          if (updatedMatch !== 1) throw new StaleRuntimeStateError(matchId);
        }
        return true;
      }

      // A prior attempt might have committed before the connection died or Redis cleared pending.
      // Accept only the exact saved batch, and leave the checkpoint alone.
      const durable = await tx.matchEvent.findMany({
        where: { matchId, commandId },
        orderBy: { sequence: 'asc' },
        select: { sequence: true, commandFingerprint: true, payload: true },
      });
      if (
        durable.length !== batch.length ||
        batch.some((event, index) => {
          const saved = durable[index];
          return (
            saved.sequence !== event.sequence ||
            saved.commandFingerprint !== event.commandFingerprint ||
            canonicalJson(saved.payload) !== canonicalJson(event.payload)
          );
        })
      ) {
        throw new StaleRuntimeStateError(matchId);
      }
      return false;
    });
  }

  /** Only match creation can write a checkpoint without events. */
  async saveInitialCheckpoint<S extends VersionedState>(matchId: string, state: S): Promise<S> {
    if (state.game.version !== 0) throw new StaleRuntimeStateError(matchId);
    const created = await this.prisma.matchCheckpoint.createMany({
      data: [{ matchId, version: 0, state: this.toJson(state) }],
      skipDuplicates: true,
    });
    if (created.count === 1) return state;
    const existing = await this.getCheckpoint<S>(matchId);
    if (!existing) throw new StaleRuntimeStateError(matchId);
    return existing;
  }

  /** The durable checkpoint's version only (cheap; null when none). */
  async getCheckpointVersion(matchId: string): Promise<number | null> {
    const row = await this.prisma.matchCheckpoint.findUnique({
      where: { matchId },
      select: { version: true },
    });
    return row?.version ?? null;
  }

  /** Check the durable version and the first event for this ID in one indexed read. */
  async getCommandAdmission(
    matchId: string,
    commandId: string,
    snapshotVersion: number,
  ): Promise<CommandAdmission | null> {
    const [row] = await this.prisma.$queryRaw<
      Array<{
        checkpointMatches: boolean;
        sequence: number | null;
        commandFingerprint: string | null;
      }>
    >`
      SELECT checkpoint."version" = ${snapshotVersion} AS "checkpointMatches",
             receipt."sequence", receipt."commandFingerprint"
      FROM "MatchCheckpoint" AS checkpoint
      LEFT JOIN LATERAL (
        SELECT "sequence", "commandFingerprint"
        FROM "MatchEvent"
        WHERE "matchId" = checkpoint."matchId" AND "commandId" = ${commandId}
        ORDER BY "sequence"
        LIMIT 1
      ) AS receipt ON true
      WHERE checkpoint."matchId" = ${matchId}
    `;
    if (!row) return null;
    return {
      checkpointMatches: row.checkpointMatches,
      command:
        row.sequence === null
          ? null
          : {
              fingerprint: row.commandFingerprint,
              resultingVersion: Math.floor(row.sequence / EVENTS_PER_VERSION),
            },
    };
  }

  async getCheckpoint<TState = LudoMatchRuntimeState>(matchId: string): Promise<TState | null> {
    const row = await this.prisma.matchCheckpoint.findUnique({ where: { matchId } });
    return row ? (row.state as unknown as TState) : null;
  }

  async listMine(userId: string, limit = 20, cursor?: string, filters: MatchFilters = {}) {
    const rows = await this.prisma.match.findMany({
      where: this.mineWhere(userId, filters),
      include: {
        game: { select: { code: true, name: true } },
        gameMode: { select: { code: true, name: true } },
        participants: {
          orderBy: { seat: 'asc' },
          select: {
            userId: true,
            seat: true,
            resultPosition: true,
            user: { select: { fullName: true } },
          },
        },
        settlement: true,
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: Math.min(Math.max(limit, 1), 50) + 1,
      ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
    });
    const hasMore = rows.length > Math.min(Math.max(limit, 1), 50);
    if (hasMore) rows.pop();
    return {
      items: rows.map((row) => this.serializeMatch(row)),
      nextCursor: hasMore ? (rows.at(-1)?.id ?? null) : null,
    };
  }

  private mineWhere(userId: string, filters: MatchFilters): Prisma.MatchWhereInput {
    const { game, result, players } = filters;
    // Won/lost follow the settled position: draws and refunds are neither.
    const mine: Prisma.MatchParticipantWhereInput = {
      userId,
      ...(result === 'won' ? { resultPosition: 1 } : {}),
      ...(result === 'lost'
        ? { OR: [{ resultPosition: null }, { resultPosition: { gt: 1 } }] }
        : {}),
    };
    return {
      participants: { some: mine },
      ...(result ? { status: MatchStatus.FINISHED, isDraw: false } : {}),
      ...(game ? { game: { code: game } } : {}),
      ...(players === 'practice' ? { source: MatchSource.PRACTICE } : {}),
      // Old matches have no source; SQL's `<>` alone would drop them.
      ...(players === 'human'
        ? { OR: [{ source: null }, { source: { not: MatchSource.PRACTICE } }] }
        : {}),
    };
  }

  async getMatch(matchId: string, requester: { id: string; role: UserRole }) {
    await this.assertCanRead(matchId, requester);
    const match = await this.prisma.match.findUnique({
      where: { id: matchId },
      include: {
        game: true,
        gameMode: true,
        participants: {
          orderBy: { seat: 'asc' },
          include: { user: { select: { id: true, fullName: true } } },
        },
        entries: true,
        settlement: true,
      },
    });
    if (!match)
      throw new NotFoundException({ code: 'MATCH_NOT_FOUND', message: 'Match not found.' });
    return this.serializeMatch(match);
  }

  /**
   * Every move of a match, to play it back. Players only get it once the match
   * is over, and nobody gets the runtime's `secret` (Karta's deck seed): with
   * it a player could know the next cards.
   */
  async replay(matchId: string, requester: { id: string; role: UserRole }) {
    const status = await this.assertCanRead(matchId, requester);
    if (requester.role !== UserRole.ADMIN && !CLOSED_STATUSES.includes(status)) {
      throw new ConflictException({
        code: 'MATCH_NOT_FINISHED',
        message: 'The replay is ready when the match is over.',
      });
    }
    const [match, events, checkpoint] = await Promise.all([
      this.prisma.match.findUnique({
        where: { id: matchId },
        include: {
          game: { select: { code: true, name: true } },
          gameMode: { select: { code: true, name: true } },
          participants: {
            orderBy: { seat: 'asc' },
            include: { user: { select: { id: true, fullName: true } } },
          },
          settlement: true,
        },
      }),
      this.prisma.matchEvent.findMany({
        where: { matchId },
        orderBy: { sequence: 'asc' },
        omit: { commandFingerprint: true },
      }),
      this.prisma.matchCheckpoint.findUnique({ where: { matchId } }),
    ]);
    if (!match)
      throw new NotFoundException({ code: 'MATCH_NOT_FOUND', message: 'Match not found.' });
    return {
      match: this.serializeMatch(match),
      events: requester.role === UserRole.ADMIN ? events : events.map(playbackEvent),
      checkpoint: checkpoint
        ? {
            version: checkpoint.version,
            state: withoutSecret(checkpoint.state),
            updatedAt: checkpoint.updatedAt,
          }
        : null,
    };
  }

  async listAdmin(limit = 50, status?: string) {
    if (status && !(status in MatchStatus)) {
      throw new BadRequestException({
        code: 'INVALID_MATCH_STATUS',
        message: 'Unknown match status.',
      });
    }
    const rows = await this.prisma.match.findMany({
      where: status ? { status: status as MatchStatus } : undefined,
      include: {
        game: { select: { code: true, name: true } },
        gameMode: { select: { code: true, name: true } },
        participants: {
          orderBy: { seat: 'asc' },
          include: { user: { select: { id: true, fullName: true, phoneNumber: true } } },
        },
        settlement: true,
      },
      orderBy: { createdAt: 'desc' },
      take: Math.min(Math.max(limit, 1), 100),
    });
    return rows.map((row) => this.serializeMatch(row));
  }

  /** Returns the match status, for callers that also depend on it. */
  private async assertCanRead(
    matchId: string,
    requester: { id: string; role: UserRole },
  ): Promise<MatchStatus> {
    const match = await this.prisma.match.findUnique({
      where: { id: matchId },
      select: { status: true },
    });
    if (!match)
      throw new NotFoundException({ code: 'MATCH_NOT_FOUND', message: 'Match not found.' });
    if (requester.role === UserRole.ADMIN) return match.status;
    const participant = await this.prisma.matchParticipant.findUnique({
      where: { matchId_userId: { matchId, userId: requester.id } },
      select: { id: true },
    });
    if (!participant)
      throw new ForbiddenException({
        code: 'MATCH_ACCESS_DENIED',
        message: 'You are not part of this match.',
      });
    return match.status;
  }

  /**
   * Move-by-move events are kept for replay and disputes, then deleted: 30
   * days after a match closes, 1 day for practice. The match row, its result,
   * settlement and final checkpoint stay. Returns the number of rows deleted.
   */
  async pruneEvents(now = Date.now()): Promise<number> {
    const paid = await this.pruneEventsWhere({ updatedAt: { lt: new Date(now - 30 * DAY_MS) } });
    const practice = await this.pruneEventsWhere({
      source: MatchSource.PRACTICE,
      updatedAt: { lt: new Date(now - DAY_MS) },
    });
    return paid + practice;
  }

  private async pruneEventsWhere(where: Prisma.MatchWhereInput): Promise<number> {
    let deleted = 0;
    for (let batch = 0; batch < PRUNE_MAX_BATCHES; batch += 1) {
      const matches = await this.prisma.match.findMany({
        where: { ...where, status: { in: CLOSED_STATUSES }, events: { some: {} } },
        select: { id: true },
        take: PRUNE_BATCH_MATCHES,
      });
      if (matches.length === 0) break;
      const result = await this.prisma.matchEvent.deleteMany({
        where: { matchId: { in: matches.map((match) => match.id) } },
      });
      deleted += result.count;
      if (matches.length < PRUNE_BATCH_MATCHES) break;
    }
    return deleted;
  }

  private serializeMatch<T extends MatchRow>(row: T) {
    const gameMode = row.gameMode as { stakeAmountMinor?: bigint } | undefined;
    return {
      ...row,
      stakeAmountMinor: row.stakeAmountMinor.toString(),
      gameMode: gameMode
        ? { ...gameMode, stakeAmountMinor: gameMode.stakeAmountMinor?.toString() }
        : gameMode,
      entries: row.entries?.map((entry) => ({
        ...entry,
        amountMinor: entry.amountMinor.toString(),
      })),
      settlement: row.settlement
        ? {
            ...row.settlement,
            potAmountMinor: row.settlement.potAmountMinor.toString(),
            platformFeeMinor: row.settlement.platformFeeMinor.toString(),
            payoutAmountMinor: row.settlement.payoutAmountMinor.toString(),
          }
        : null,
    };
  }

  private toJson(value: unknown): Prisma.InputJsonValue {
    return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
  }
}
