import { ConflictException } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { MatchEntryStatus, MatchStatus } from '../generated/prisma/enums';
import { generateSessionCode } from '../match-creation/match-creation.service';
import { PrismaService } from '../prisma/prisma.service';
import { PRACTICE_SOURCE } from './practice.constants';

export type PracticeMatchInput = {
  /** Seat order: seat 0 first. */
  playerIds: string[];
  mode: { id: string; gameId: string };
  rulesVersion: string;
  tokensToWin: number;
  colors?: string[];
  ruleset?: string | null;
  /** Makes creation idempotent (e.g. one match per practice-table round). */
  matchmakingKey?: string;
};

/**
 * A free practice match: an ordinary match (same runtime, timers, recovery)
 * with stake 0, source PRACTICE and zero-amount entries, so settlement's
 * invariants stay identical to paid games.
 */
export async function createPracticeMatch(
  prisma: PrismaService,
  input: PracticeMatchInput,
): Promise<{ id: string; sessionCode: string | null }> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      return await prisma.match.create({
        data: {
          gameId: input.mode.gameId,
          gameModeId: input.mode.id,
          status: MatchStatus.READY,
          rulesVersion: input.rulesVersion,
          tokensToWin: input.tokensToWin,
          ruleset: input.ruleset ?? null,
          stakeAmountMinor: 0n,
          platformFeeBps: 0,
          sessionCode: generateSessionCode(),
          source: PRACTICE_SOURCE,
          entrySecuredAt: new Date(),
          ...(input.matchmakingKey ? { matchmakingKey: input.matchmakingKey } : {}),
          participants: {
            create: input.playerIds.map((id, seat) => ({
              userId: id,
              seat,
              color: input.colors?.[seat],
            })),
          },
          entries: {
            create: input.playerIds.map((id) => ({
              userId: id,
              amountMinor: 0n,
              status: MatchEntryStatus.LOCKED,
            })),
          },
        },
        select: { id: true, sessionCode: true },
      });
    } catch (error) {
      const target =
        error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002'
          ? JSON.stringify(error.meta?.target ?? '')
          : null;
      if (target?.includes('matchmakingKey') && input.matchmakingKey) {
        const existing = await prisma.match.findUnique({
          where: { matchmakingKey: input.matchmakingKey },
          select: { id: true, sessionCode: true },
        });
        if (existing) return existing;
      }
      if (!target?.includes('sessionCode') || attempt === 2) throw error;
    }
  }
  throw new ConflictException({
    code: 'PRACTICE_START_FAILED',
    message: 'Could not start practice. Try again.',
  });
}
