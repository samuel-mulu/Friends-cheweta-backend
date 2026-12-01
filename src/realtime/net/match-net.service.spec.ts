import { createTestRedis } from '../../test-utils/redis-test.util';
import { barsFor, MatchNetService } from './match-net.service';

describe('MatchNetService (signal bars per player)', () => {
  let cleanup: () => Promise<void>;
  let net: MatchNetService;
  const online = new Set<string>();
  const published: { room: string; event: string; data: any }[] = [];

  beforeEach(async () => {
    const harness = await createTestRedis();
    cleanup = harness.cleanup;
    online.clear();
    published.length = 0;
    const presence = { isOnline: jest.fn(async (userId: string) => online.has(userId)) };
    const publisher = {
      matchRoom: (matchId: string) => `match:${matchId}`,
      publishRoom: (room: string, event: string, data: unknown) => published.push({ room, event, data }),
    };
    net = new MatchNetService(harness.redis, presence as any, publisher as any);
  });
  afterEach(async () => cleanup());

  it('turns a round trip into 1–4 bars', () => {
    expect([80, 150, 151, 300, 450, 600, 601, 3000].map(barsFor)).toEqual([4, 4, 3, 3, 2, 2, 1, 1]);
  });

  it('tells the match only when a player\'s bars change', async () => {
    await net.report('a', 'm1'); // first ping: nothing measured yet
    expect(published).toHaveLength(0);
    await net.report('a', 'm1', 90);
    await net.report('a', 'm1', 120); // still 4 bars: no news
    await net.report('a', 'm1', 450);
    expect(published.map((p) => [p.room, p.event, p.data.players])).toEqual([
      ['match:m1', 'match:net', [{ userId: 'a', bars: 4, online: true }]],
      ['match:m1', 'match:net', [{ userId: 'a', bars: 2, online: true }]],
    ]);
  });

  it('a dropped player shows offline at once, and back online on their next measured ping', async () => {
    await net.report('a', 'm1', 90);
    published.length = 0;
    await net.offline('a');
    expect(published.at(-1)?.data).toEqual({ matchId: 'm1', players: [{ userId: 'a', bars: 0, online: false }] });
    await net.report('a', 'm1', 90);
    expect(published.at(-1)?.data.players).toEqual([{ userId: 'a', bars: 4, online: true }]);
    // Someone never seen in a match: nothing to tell.
    published.length = 0;
    await net.offline('nobody');
    expect(published).toHaveLength(0);
  });

  it('gives a screen that just opened everyone\'s bars (offline is 0)', async () => {
    online.add('a');
    await net.report('a', 'm1', 200);
    await net.report('b', 'm1', 90);
    const state = await net.state('m1');
    expect(state.sort((x, y) => x.userId.localeCompare(y.userId))).toEqual([
      { userId: 'a', bars: 3, online: true },
      { userId: 'b', bars: 0, online: false },
    ]);
  });
});
