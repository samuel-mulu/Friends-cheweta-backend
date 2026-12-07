import { GamingService } from './gaming.service';
import { ALL_STAKE_RULES } from './player-counts';

describe('GamingService stake rules', () => {
  const game = (code: string, name: string) => ({ id: 'g', code, name, enabled: true });
  const prisma = {
    game: { findUnique: jest.fn(async () => game('LUDO', 'Ludo')) },
    gameMode: {
      findMany: jest.fn(async () => []),
      findUnique: jest.fn(async () => null),
      create: jest.fn(async ({ data }: any) => ({ id: 'm', ...data })),
    },
  };
  const service = new GamingService(prisma as any);
  const mode = (gameCode: string, rulesVersion: string, playerCount = 2) =>
    service.createMode({
      gameCode,
      code: `${gameCode}_X_10`,
      name: 'X',
      playerCount,
      stakeAmountMinor: 1000,
      platformFeeBps: 0,
      turnDurationSeconds: 30,
      rulesVersion,
    } as any);

  beforeEach(() => jest.clearAllMocks());

  it('refuses removed or foreign rules (old Ludo, Karta queue tables)', async () => {
    await expect(mode('LUDO', 'LUDO_CLASSIC_V2')).rejects.toMatchObject({
      response: { code: 'GAME_MODE_RULES_UNSUPPORTED' },
    });
    await expect(mode('LUDO', 'DAMA_ET_V1')).rejects.toMatchObject({
      response: { code: 'GAME_MODE_RULES_UNSUPPORTED' },
    });
    prisma.game.findUnique.mockResolvedValueOnce(game('KARTA', 'Karta'));
    await expect(mode('KARTA', 'KARTA_TABLE_V1', 4)).rejects.toMatchObject({
      response: { code: 'GAME_MODE_RULES_UNSUPPORTED' },
    });
    expect(prisma.gameMode.create).not.toHaveBeenCalled();
  });

  it('Karta stakes are 1v1 (bigger games are rooms)', async () => {
    prisma.game.findUnique.mockResolvedValueOnce(game('KARTA', 'Karta'));
    await expect(mode('KARTA', 'KARTA_LATLAT_V1', 4)).rejects.toMatchObject({
      response: { code: 'GAME_MODE_PLAYER_COUNT_NOT_SUPPORTED' },
    });
    prisma.game.findUnique.mockResolvedValueOnce(game('KARTA', 'Karta'));
    await expect(mode('KARTA', 'KARTA_LATLAT_V1')).resolves.toBeTruthy();
  });

  it('the app catalog lists only the current rules', async () => {
    await service.listModes('LUDO');
    expect(prisma.gameMode.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ rulesVersion: { in: [...ALL_STAKE_RULES] } }),
      }),
    );
  });
});
