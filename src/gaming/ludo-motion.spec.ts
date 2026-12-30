import { GamingService } from './gaming.service';
import { LUDO_MOTION_DEFAULTS, resolveLudoMotion } from './ludo-motion';

describe('Ludo motion settings (admin-tunable animation timings)', () => {
  let settings: unknown = null;
  const prisma = {
    game: {
      findUnique: jest.fn(async () => ({ id: 'g-ludo', settings })),
      update: jest.fn(async ({ data }: any) => {
        settings = data.settings;
        return { id: 'g-ludo', settings };
      }),
    },
  };
  const service = new GamingService(prisma as any);

  beforeEach(() => {
    settings = null;
  });

  it('plays the recommended timings until the admin sets any', async () => {
    expect(await service.playSettings('LUDO')).toEqual({ motion: LUDO_MOTION_DEFAULTS });
    expect(LUDO_MOTION_DEFAULTS).toMatchObject({ stepSeconds: 0.13, captureFlightSeconds: 0.65, noticeSeconds: 1.4 });
    expect(await service.playSettings('DAMA')).toEqual({});
  });

  it('saves some timings and keeps the rest; other settings of the game stay', async () => {
    settings = { other: true };
    const saved = await service.updateLudoMotion({ stepSeconds: 0.25, captureFlightSeconds: 1 });
    expect(saved.values).toMatchObject({ stepSeconds: 0.25, captureFlightSeconds: 1, noticeSeconds: 1.4 });
    expect(settings).toMatchObject({ other: true, ludoMotion: { stepSeconds: 0.25 } });
    expect((await service.playSettings('LUDO')).motion).toMatchObject({ stepSeconds: 0.25 });
  });

  it('refuses unknown keys and values out of range', async () => {
    await expect(service.updateLudoMotion({ stepSeconds: 5 })).rejects.toMatchObject({
      response: { code: 'LUDO_MOTION_INVALID' },
    });
    await expect(service.updateLudoMotion({ nope: 1 })).rejects.toMatchObject({
      response: { code: 'LUDO_MOTION_INVALID' },
    });
    expect(prisma.game.update).not.toHaveBeenCalledWith(expect.objectContaining({ data: { settings: { ludoMotion: { stepSeconds: 5 } } } }));
  });

  it('a bad stored value falls back to the recommended one', () => {
    expect(resolveLudoMotion({ stepSeconds: 99, settleSeconds: 'x', diceSeconds: 1 })).toMatchObject({
      stepSeconds: 0.13,
      settleSeconds: 0.08,
      diceSeconds: 1,
    });
  });
});
