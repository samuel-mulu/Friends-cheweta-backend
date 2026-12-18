import { FirebasePushTransport } from './push-transport';

const config = (values: Record<string, string | undefined>) =>
  ({ get: (key: string) => values[key] }) as any;

describe('FirebasePushTransport', () => {
  it('is off without a service account, and sends nothing', async () => {
    const transport = new FirebasePushTransport(config({}));
    expect(transport.enabled).toBe(false);
    await expect(
      transport.send(['t'], { title: 'a', body: 'b', data: {}, tag: 'x', ttlSeconds: 60 }),
    ).resolves.toEqual({
      sent: 0,
      failed: 0,
      staleTokens: [],
      failureCodes: {},
    });
  });

  it('a broken key turns push off instead of stopping the server', () => {
    const transport = new FirebasePushTransport(
      config({
        FIREBASE_PROJECT_ID: 'demo',
        FIREBASE_CLIENT_EMAIL: 'push@demo.iam.gserviceaccount.com',
        FIREBASE_PRIVATE_KEY: 'not a key',
      }),
    );
    expect(transport.enabled).toBe(false);
  });
});
