import { Prisma } from '../generated/prisma/client';
import { MatchCreationService } from './match-creation.service';

const prismaError = (code: string, target?: string) =>
  new Prisma.PrismaClientKnownRequestError('db error', {
    code,
    clientVersion: 'test',
    meta: target ? { target: [target] } : undefined,
  });

describe('MatchCreationService retries', () => {
  function createHarness() {
    const existingByChallenge = new Map<string, any>();
    const prisma = {
      match: {
        findUnique: jest.fn(
          async ({ where }: any) => existingByChallenge.get(where.challengeId) ?? null,
        ),
      },
      $transaction: jest.fn(),
    };
    const service = new MatchCreationService(prisma as any, {} as any);
    return { service, prisma, existingByChallenge };
  }
  const input = {
    gameModeId: 'm',
    playerIds: ['A', 'B'] as [string, string],
    challengeId: 'c1',
    source: 'CHALLENGE' as const,
  };
  const created = {
    id: 'match-1',
    stakeAmountMinor: 0n,
    gameMode: { stakeAmountMinor: 0n },
    entries: [],
  };

  it('retries a serialization failure (P2034) and succeeds', async () => {
    const { service, prisma } = createHarness();
    prisma.$transaction.mockRejectedValueOnce(prismaError('P2034')).mockResolvedValueOnce(created);

    await expect(service.createSecuredMatch(input)).resolves.toBe(created);
    expect(prisma.$transaction).toHaveBeenCalledTimes(2);
  });

  it('returns the existing match when a concurrent create won the challengeId unique constraint', async () => {
    const { service, prisma, existingByChallenge } = createHarness();
    prisma.$transaction.mockImplementationOnce(async () => {
      existingByChallenge.set('c1', created);
      throw prismaError('P2002', 'challengeId');
    });

    const result = await service.createSecuredMatch(input);
    expect(result.id).toBe('match-1');
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
  });

  it('gives up after repeated serialization failures', async () => {
    const { service, prisma } = createHarness();
    prisma.$transaction.mockRejectedValue(prismaError('P2034'));
    await expect(service.createSecuredMatch(input)).rejects.toBeDefined();
    expect(prisma.$transaction).toHaveBeenCalledTimes(5);
  });

  it('gives the transaction more than the 5s Prisma default (remote databases)', async () => {
    const { service, prisma } = createHarness();
    prisma.$transaction.mockResolvedValueOnce(created);
    await service.createSecuredMatch(input);
    const options = prisma.$transaction.mock.calls[0][1];
    expect(options.timeout).toBeGreaterThanOrEqual(15000);
    expect(options.isolationLevel).toBe('Serializable');
  });
});

describe('MatchCreationService: the rule set of a match for money', () => {
  it('never the practice experiment, whatever its switch says', async () => {
    for (const LUDO_RULESET of ['LEGACY', 'TRADITIONAL']) {
      const env: Record<string, unknown> = {
        LUDO_RULESET,
        LUDO_RULESET_SINCE: new Date('2026-01-01'),
        LUDO_FIRST_ENTRY_PRACTICE: true,
      };
      const stop = new Error('created');
      const create = jest.fn((_args: { data: { ruleset: string; stakeAmountMinor: bigint } }) => {
        throw stop;
      });
      const tx = {
        gameMode: {
          findUnique: async () => ({
            id: 'm',
            gameId: 'ludo',
            enabled: true,
            playerCount: 2,
            rulesVersion: 'LUDO_CLASSIC_V3',
            stakeAmountMinor: 1000n,
            platformFeeBps: 500,
            game: { code: 'LUDO', enabled: true },
          }),
        },
        match: { create },
      };
      const service = new MatchCreationService(
        {
          match: { findUnique: async () => null },
          $transaction: async (work: (client: unknown) => unknown) => work(tx),
        } as any,
        {} as any,
        { get: (key: string) => env[key] } as any,
      );
      // Who may play is covered elsewhere; here only what is written counts.
      jest.spyOn(service as any, 'assertPlayersEligible').mockResolvedValue(undefined);
      jest.spyOn(service as any, 'assertNoActiveMatch').mockResolvedValue(undefined);
      await expect(
        service.createSecuredMatch({
          gameModeId: 'm',
          playerIds: ['A', 'B'],
          challengeId: 'c1',
          source: 'CHALLENGE',
        }),
      ).rejects.toBe(stop);
      expect(create.mock.calls[0][0].data).toMatchObject({
        ruleset: LUDO_RULESET,
        stakeAmountMinor: 1000n,
      });
    }
  });
});
