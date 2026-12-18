import { validateEnv } from './env';

const BASE = {
  DATABASE_URL: 'postgresql://u:p@localhost:5432/db',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  JWT_REFRESH_SECRET: 'b'.repeat(32),
};

const FIREBASE = {
  FIREBASE_PROJECT_ID: 'demo',
  FIREBASE_CLIENT_EMAIL: 'push@demo.iam.gserviceaccount.com',
  FIREBASE_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n',
};

describe('push settings', () => {
  it('push is off by default (all three empty), 4 Firebase calls at once', () => {
    const env = validateEnv({
      ...BASE,
      FIREBASE_PROJECT_ID: '',
      FIREBASE_CLIENT_EMAIL: '',
      FIREBASE_PRIVATE_KEY: '',
    });
    expect(env.FIREBASE_PROJECT_ID).toBeUndefined();
    expect(env.PUSH_CONCURRENCY).toBe(4);
  });

  it('accepts the whole service account', () => {
    expect(validateEnv({ ...BASE, ...FIREBASE }).FIREBASE_PROJECT_ID).toBe('demo');
  });

  it('refuses part of it, so a half-set server does not silently stay off', () => {
    expect(() => validateEnv({ ...BASE, ...FIREBASE, FIREBASE_PRIVATE_KEY: '' })).toThrow(
      /FIREBASE_PROJECT_ID/,
    );
    expect(() => validateEnv({ ...BASE, FIREBASE_PROJECT_ID: 'demo' })).toThrow(/together/);
  });
});
