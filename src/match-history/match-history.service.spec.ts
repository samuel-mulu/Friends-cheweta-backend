import { MatchSource, MatchStatus, UserRole } from '../generated/prisma/enums';
import { MatchHistoryService } from './match-history.service';

const DAY_MS = 24 * 60 * 60 * 1000;

describe('MatchHistoryService.pruneEvents', () => {
  function harness(batches: string[][]) {
    const findMany = jest.fn(async (_args: any) => (batches.shift() ?? []).map((id) => ({ id })));
    const deleteMany = jest.fn(async ({ where }: any) => ({ count: where.matchId.in.length * 5 }));
    const service = new MatchHistoryService({
      match: { findMany },
      matchEvent: { deleteMany },
    } as any);
    return { service, findMany, deleteMany };
  }

  it('deletes events only for closed matches: older than 30 days, or 1 day for practice', async () => {
    const now = Date.UTC(2026, 10, 17);
    const { service, findMany, deleteMany } = harness([['old-1', 'old-2'], ['practice-1']]);

    expect(await service.pruneEvents(now)).toBe(15);

    const closed = { in: [MatchStatus.FINISHED, MatchStatus.CANCELLED, MatchStatus.ABORTED] };
    expect(findMany.mock.calls[0][0].where).toEqual({
      updatedAt: { lt: new Date(now - 30 * DAY_MS) },
      status: closed,
      events: { some: {} },
    });
    expect(findMany.mock.calls[1][0].where).toEqual({
      source: MatchSource.PRACTICE,
      updatedAt: { lt: new Date(now - DAY_MS) },
      status: closed,
      events: { some: {} },
    });
    expect(deleteMany).toHaveBeenCalledWith({ where: { matchId: { in: ['old-1', 'old-2'] } } });
    expect(deleteMany).toHaveBeenCalledWith({ where: { matchId: { in: ['practice-1'] } } });
  });

  it('does nothing when no closed match still has events', async () => {
    const { service, deleteMany } = harness([]);
    expect(await service.pruneEvents()).toBe(0);
    expect(deleteMany).not.toHaveBeenCalled();
  });

  it('works through a backlog in bounded batches', async () => {
    const full = (n: number) => Array.from({ length: 200 }, (_, i) => `m-${n}-${i}`);
    // More full batches are waiting than one run takes: 10 per rule, the rest next hour.
    const { service, findMany, deleteMany } = harness(
      Array.from({ length: 25 }, (_, n) => full(n)),
    );
    await service.pruneEvents();
    expect(findMany).toHaveBeenCalledTimes(20);
    expect(deleteMany).toHaveBeenCalledTimes(20);
  });
});

function replayHarness(status: MatchStatus) {
  const state = { game: { version: 7 }, secret: { seed: 'deck-order' } };
  return new MatchHistoryService({
    match: {
      findUnique: jest.fn(async () => ({
        id: 'm',
        status,
        stakeAmountMinor: 0n,
        settlement: null,
      })),
    },
    matchParticipant: { findUnique: jest.fn(async () => ({ id: 'p' })) },
    matchEvent: {
      findMany: jest.fn(async () => [
        {
          id: 'e',
          commandId: 'c',
          sequence: 7000,
          version: 7,
          type: 'CARD_FLIPPED',
          createdAt: new Date(0),
          payload: { type: 'CARD_FLIPPED', matchId: 'm', version: 7, card: '10H', legalMoves: [] },
        },
      ]),
    },
    matchCheckpoint: {
      findUnique: jest.fn(async () => ({ version: 7, state, updatedAt: new Date(0) })),
    },
  } as any);
}

describe('MatchHistoryService.replay', () => {
  const player = { id: 'a', role: UserRole.PLAYER };

  it.each([MatchStatus.READY, MatchStatus.PLAYING, MatchStatus.FINISHING])(
    'refuses a player while the match is %s',
    async (status) => {
      await expect(replayHarness(status).replay('m', player)).rejects.toMatchObject({
        response: { code: 'MATCH_NOT_FINISHED' },
      });
    },
  );

  it.each([
    [MatchStatus.FINISHED, player],
    [MatchStatus.PLAYING, { id: 'admin', role: UserRole.ADMIN }],
  ])('never includes the deck secret (%s)', async (status, requester) => {
    const replay = await replayHarness(status).replay('m', requester);
    expect(replay.checkpoint?.state).toEqual({ game: { version: 7 } });
    expect(JSON.stringify(replay)).not.toContain('deck-order');
  });
});

describe('MatchHistoryService.replay download', () => {
  it('sends a player only what playback needs', async () => {
    // Same harness data as above, asked for by a player after the match.
    const events = (
      await replayHarness(MatchStatus.FINISHED).replay('m', { id: 'a', role: UserRole.PLAYER })
    ).events;
    expect(events).toEqual([
      {
        sequence: 7000,
        version: 7,
        type: 'CARD_FLIPPED',
        createdAt: new Date(0),
        payload: { card: '10H' },
      },
    ]);
  });
});

describe('MatchHistoryService.listMine', () => {
  async function whereFor(filters?: any) {
    const findMany = jest.fn(async (_args: any) => []);
    await new MatchHistoryService({ match: { findMany } } as any).listMine(
      'me',
      20,
      undefined,
      filters,
    );
    return findMany.mock.calls[0][0].where;
  }

  it('shows every match without filters (older apps)', async () => {
    expect(await whereFor()).toEqual({ participants: { some: { userId: 'me' } } });
  });

  it('combines game, result and players', async () => {
    expect(await whereFor({ game: 'LUDO', result: 'won', players: 'practice' })).toEqual({
      participants: { some: { userId: 'me', resultPosition: 1 } },
      status: MatchStatus.FINISHED,
      isDraw: false,
      game: { code: 'LUDO' },
      source: MatchSource.PRACTICE,
    });
  });

  it('counts an unplaced player as lost, and keeps old matches without a source', async () => {
    expect(await whereFor({ result: 'lost', players: 'human' })).toEqual({
      participants: {
        some: { userId: 'me', OR: [{ resultPosition: null }, { resultPosition: { gt: 1 } }] },
      },
      status: MatchStatus.FINISHED,
      isDraw: false,
      OR: [{ source: null }, { source: { not: MatchSource.PRACTICE } }],
    });
  });
});

describe('MatchHistoryService.persistExecution', () => {
  function harness(version: number) {
    let state = { game: { version } };
    let events: Array<{
      sequence: number;
      commandId: string;
      payload: unknown;
      commandFingerprint: string | null;
    }> = [];
    const db = {
      $transaction: async (work: (tx: unknown) => Promise<boolean>) => {
        let next = state;
        const batch = [...events];
        const result = await work({
          matchCheckpoint: {
            updateMany: async ({
              where,
              data,
            }: {
              where: { version: number };
              data: { state: typeof state };
            }) => {
              if (state.game.version !== where.version) return { count: 0 };
              next = data.state;
              return { count: 1 };
            },
          },
          matchEvent: {
            findMany: async ({ where }: { where: { commandId: string } }) =>
              batch.filter((event) => event.commandId === where.commandId),
            createMany: async ({ data }: { data: typeof events }) => {
              const inserted = data.filter(
                (row) =>
                  !batch.some(
                    (old) =>
                      old.sequence === row.sequence ||
                      (old.commandId === row.commandId &&
                        old.commandFingerprint &&
                        row.commandFingerprint),
                  ),
              );
              batch.push(...inserted);
              return { count: inserted.length };
            },
          },
        });
        state = next;
        events = batch;
        return result;
      },
    };
    return { service: new MatchHistoryService(db as never), read: () => ({ state, events }) };
  }

  const transition = (commandId: string, previousVersion: number, diceValue = 6) => {
    const version = previousVersion + 1;
    return {
      matchId: 'm',
      commandId,
      previousVersion,
      fingerprint: commandId + ':' + previousVersion,
      state: { game: { version } },
      events: [{ type: 'DICE_ROLLED', version, diceValue }],
    };
  };

  it('accepts an exact retry even after the checkpoint advances', async () => {
    const { service, read } = harness(0);
    const first = transition('c1', 0);
    expect(await service.persistExecution(first)).toBe(true);
    expect(await service.persistExecution(transition('c2', 1))).toBe(true);
    expect(await service.persistExecution(first)).toBe(false);
    expect(read().state.game.version).toBe(2);
    expect(read().events).toHaveLength(2);
  });

  it('rolls back a checkpoint update when the command ID is already bound', async () => {
    const { service, read } = harness(0);
    await service.persistExecution(transition('c1', 0));
    await expect(service.persistExecution(transition('c1', 1))).rejects.toThrow(
      'STALE_RUNTIME_STATE',
    );
    expect(read().state.game.version).toBe(1);
    expect(read().events).toHaveLength(1);
  });

  it('rejects an incomplete or conflicting batch and a skipped prior version', async () => {
    const { service, read } = harness(0);
    await service.persistExecution(transition('c1', 0));
    const wrong = transition('c1', 0, 2);
    await expect(service.persistExecution(wrong)).rejects.toThrow('STALE_RUNTIME_STATE');
    await expect(service.persistExecution(transition('c3', 2))).rejects.toThrow(
      'STALE_RUNTIME_STATE',
    );
    await expect(service.persistExecution({ ...transition('c2', 1), events: [] })).rejects.toThrow(
      'STALE_RUNTIME_STATE',
    );
    expect(read().state.game.version).toBe(1);
    expect(read().events).toHaveLength(1);
  });
});
