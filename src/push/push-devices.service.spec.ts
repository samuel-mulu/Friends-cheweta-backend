import { MAX_DEVICES_PER_USER, PushDevicesService } from './push-devices.service';

type Row = {
  id: string;
  userId: string;
  token: string;
  platform: string;
  language: string;
  lastSeenAt: Date;
};

function harness() {
  const rows: Row[] = [];
  let clock = 0;
  const prisma = {
    pushDevice: {
      upsert: jest.fn(async ({ where, create, update }: any) => {
        const existing = rows.find((row) => row.token === where.token);
        const lastSeenAt = new Date(++clock * 1000);
        if (existing) Object.assign(existing, update, { lastSeenAt });
        else rows.push({ id: `d${rows.length + 1}`, ...create, lastSeenAt });
      }),
      findMany: jest.fn(async ({ where, skip }: any) =>
        rows
          .filter((row) => row.userId === where.userId)
          .sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime())
          .slice(skip)
          .map((row) => ({ id: row.id })),
      ),
      deleteMany: jest.fn(async ({ where }: any) => {
        const before = rows.length;
        const keep = rows.filter((row) =>
          where.id
            ? !where.id.in.includes(row.id)
            : !(row.userId === where.userId && row.token === where.token),
        );
        rows.splice(0, rows.length, ...keep);
        return { count: before - rows.length };
      }),
    },
  };
  return { service: new PushDevicesService(prisma as any), rows };
}

describe('PushDevicesService', () => {
  it('saves a phone, and the same token again only refreshes it', async () => {
    const { service, rows } = harness();
    await service.register('u1', { token: 't1', platform: 'android', language: 'am' });
    await service.register('u1', { token: 't1', platform: 'android', language: 'en' });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ userId: 'u1', language: 'en' });
  });

  it('a phone moves to whoever signed in on it last', async () => {
    const { service, rows } = harness();
    await service.register('u1', { token: 't1', platform: 'android', language: 'am' });
    await service.register('u2', { token: 't1', platform: 'android', language: 'om' });
    expect(rows).toHaveLength(1);
    expect(rows[0].userId).toBe('u2');
  });

  it(`keeps a player's ${MAX_DEVICES_PER_USER} most recent phones`, async () => {
    const { service, rows } = harness();
    for (let i = 1; i <= MAX_DEVICES_PER_USER + 2; i++)
      await service.register('u1', { token: `t${i}`, platform: 'android', language: 'am' });
    expect(rows.map((row) => row.token)).toEqual(['t3', 't4', 't5', 't6', 't7']);
  });

  it('signing out removes only that player’s phone', async () => {
    const { service, rows } = harness();
    await service.register('u1', { token: 't1', platform: 'android', language: 'am' });
    expect(await service.remove('u2', 't1')).toEqual({ removed: false });
    expect(await service.remove('u1', 't1')).toEqual({ removed: true });
    expect(rows).toHaveLength(0);
  });
});
