import { PushTransport } from './push-transport';
import { PushService } from './push.service';
import { PushBatchResult, PushContent } from './push.types';

type Device = { id: string; userId: string; token: string; language: string };

class FakeTransport extends PushTransport {
  enabled = true;
  calls: Array<{ tokens: string[]; content: PushContent }> = [];
  stale = new Set<string>();
  failNext = false;

  async send(tokens: string[], content: PushContent): Promise<PushBatchResult> {
    if (this.failNext) {
      this.failNext = false;
      throw new Error('firebase down');
    }
    this.calls.push({ tokens, content });
    const staleTokens = tokens.filter((token) => this.stale.has(token));
    return {
      sent: tokens.length - staleTokens.length,
      failed: staleTokens.length,
      staleTokens,
      failureCodes: staleTokens.length
        ? { 'messaging/registration-token-not-registered': staleTokens.length }
        : {},
    };
  }
}

function harness(devices: Device[], concurrency = 4) {
  const transport = new FakeTransport();
  const keys = new Set<string>();
  const prisma = {
    pushDevice: {
      findMany: jest.fn(async ({ where, take }: any) => {
        let rows = [...devices].sort((a, b) => a.id.localeCompare(b.id));
        if (where?.userId) rows = rows.filter((row) => row.userId === where.userId);
        if (where?.id?.gt) rows = rows.filter((row) => row.id > where.id.gt);
        return take ? rows.slice(0, take) : rows;
      }),
      deleteMany: jest.fn(async ({ where }: any) => {
        const gone = new Set<string>(where.token.in);
        devices.splice(0, devices.length, ...devices.filter((row) => !gone.has(row.token)));
        return { count: gone.size };
      }),
    },
  };
  const redis = {
    key: (...parts: string[]) => parts.join(':'),
    raw: () => ({
      set: async (key: string) => (keys.has(key) ? null : (keys.add(key), 'OK')),
    }),
  };
  const config = { get: () => concurrency };
  const push = new PushService(prisma as any, redis as any, transport, config as any);
  return { push, transport, prisma, devices };
}

const device = (n: number, userId = 'u1', language = 'am'): Device => ({
  id: `d${String(n).padStart(5, '0')}`,
  userId,
  token: `token-${n}`,
  language,
});

describe('PushService', () => {
  it('sends to all of one player’s phones, each in its own language', async () => {
    const { push, transport } = harness([
      device(1, 'u1', 'am'),
      device(2, 'u1', 'en'),
      device(3, 'u2'),
    ]);
    push.toUser('u1', { kind: 'DEPOSIT_APPROVED', entityId: 'd1' });
    await push.settled();

    expect(transport.calls).toHaveLength(2);
    const byTitle = Object.fromEntries(
      transport.calls.map((call) => [call.content.title, call.tokens]),
    );
    expect(byTitle['ገቢዎ ጸድቋል']).toEqual(['token-1']);
    expect(byTitle['Deposit approved']).toEqual(['token-2']);
  });

  it('returns at once: the caller never waits on Firebase', () => {
    const { push, prisma } = harness([device(1)]);
    const result = push.toUser('u1', { kind: 'SUPPORT_REPLY', feedbackId: 'f' });
    expect(result).toBeUndefined();
    expect(prisma.pushDevice.findMany).toHaveBeenCalledTimes(1); // started, not awaited
  });

  it('everyone: 500 phones per Firebase call, page after page', async () => {
    const many = Array.from({ length: 1201 }, (_, i) => device(i, `u${i}`));
    const { push, transport, prisma } = harness(many);
    push.toEveryone({ kind: 'BROADCAST', broadcastId: 'b', title: 'Hi', body: 'All' });
    await push.settled();

    expect(transport.calls.map((call) => call.tokens.length)).toEqual([500, 500, 201]);
    expect(prisma.pushDevice.findMany).toHaveBeenCalledTimes(3);
    expect(new Set(transport.calls.flatMap((call) => call.tokens)).size).toBe(1201);
  });

  it('deletes tokens Firebase says are gone', async () => {
    const { push, transport, devices } = harness([device(1), device(2)]);
    transport.stale.add('token-2');
    push.toUser('u1', { kind: 'WITHDRAWAL_PAID', entityId: 'w' });
    await push.settled();
    expect(devices.map((row) => row.token)).toEqual(['token-1']);
  });

  it('a chat burst makes one push per conversation in the window', async () => {
    const { push, transport } = harness([device(1)]);
    const chat = { kind: 'CHAT_MESSAGE' as const, senderId: 's', senderName: 'Abel', text: 'hi' };
    push.toUser('u1', chat, { key: 'chat:s:u1', seconds: 30 });
    push.toUser('u1', { ...chat, text: 'are you there?' }, { key: 'chat:s:u1', seconds: 30 });
    push.toUser('u1', { ...chat, senderId: 'other' }, { key: 'chat:other:u1', seconds: 30 });
    await push.settled();
    expect(transport.calls.map((call) => call.content.body)).toEqual(['hi', 'hi']);
  });

  it('a failed push is logged, and the next ones still go', async () => {
    const { push, transport } = harness([device(1)]);
    transport.failNext = true;
    push.toUser('u1', { kind: 'SUPPORT_REPLY', feedbackId: 'a' });
    push.toUser('u1', { kind: 'SUPPORT_REPLY', feedbackId: 'b' });
    await push.settled();
    expect(transport.calls.map((call) => call.content.data.feedbackId)).toEqual(['b']);
  });

  it('runs at most PUSH_CONCURRENCY jobs at once', async () => {
    const { push, prisma } = harness([device(1)], 2);
    let inFlight = 0;
    let peak = 0;
    prisma.pushDevice.findMany.mockImplementation(async () => {
      inFlight++;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return [];
    });
    for (let i = 0; i < 10; i++) push.toUser('u1', { kind: 'SUPPORT_REPLY', feedbackId: `${i}` });
    await push.settled();
    expect(prisma.pushDevice.findMany).toHaveBeenCalledTimes(10);
    expect(peak).toBe(2);
  });

  it('push off (no service account): no database or Firebase work at all', async () => {
    const { push, transport, prisma } = harness([device(1)]);
    transport.enabled = false;
    push.toUser('u1', { kind: 'SUPPORT_REPLY', feedbackId: 'a' });
    push.toEveryone({ kind: 'BROADCAST', broadcastId: 'b', title: 't', body: 'b' });
    await push.settled();
    expect(prisma.pushDevice.findMany).not.toHaveBeenCalled();
    expect(transport.calls).toHaveLength(0);
  });
});
