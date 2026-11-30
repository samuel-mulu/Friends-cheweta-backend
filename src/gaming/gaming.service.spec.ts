import { GamingService } from './gaming.service';

describe('GamingService retired rules', () => {
  const prisma = {
    game: { findUnique: jest.fn(async () => ({ id: 'g', code: 'LUDO', name: 'Ludo', enabled: true })) },
    gameMode: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null), create: jest.fn() },
  };
  const service = new GamingService(prisma as any);

  it('refuses to create a mode on retired Ludo rules', async () => {
    await expect(
      service.createMode({
        gameCode: 'LUDO',
        code: 'LUDO_OLD_10',
        name: 'Old',
        playerCount: 2,
        stakeAmountMinor: 1000,
        platformFeeBps: 0,
        turnDurationSeconds: 30,
        rulesVersion: 'LUDO_CLASSIC_V2',
      } as any),
    ).rejects.toMatchObject({ response: { code: 'GAME_MODE_RULES_RETIRED' } });
    expect(prisma.gameMode.create).not.toHaveBeenCalled();
  });

  it('the app catalog leaves retired rules out', async () => {
    await service.listModes('LUDO');
    expect(prisma.gameMode.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ rulesVersion: { notIn: ['LUDO_CLASSIC_V1', 'LUDO_CLASSIC_V2'] } }),
      }),
    );
  });
});
