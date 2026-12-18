import { LUDO_RULESETS } from '../games/ludo/domain/ludo.ruleset';
import { z } from 'zod';

/** `NAME=` (empty) in .env means the setting is not set. */
const emptyAsUnset = (value: unknown) => (value === '' ? undefined : value);

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(5000),
  DATABASE_URL: z.string().min(1),
  // DB7: explicit connection pool ceiling instead of relying on node-postgres's
  // implicit default (10). 15 is a deliberate, modest starting point - not an
  // automatic jump to 50/100 "just in case".
  DATABASE_POOL_MAX: z.coerce.number().int().min(2).max(30).default(15),
  JWT_ACCESS_SECRET: z.string().min(32),
  JWT_REFRESH_SECRET: z.string().min(32),
  JWT_ACCESS_TTL: z.string().default('15m'),
  JWT_REFRESH_TTL: z.string().default('30d'),
  CORS_ORIGINS: z.string().default('http://localhost:3000'),
  /**
   * Reverse proxies in front of the API (nginx, Render…) whose X-Forwarded-For
   * is trusted for the client IP. 0 when clients connect directly. Unset: 1
   * in production, 0 otherwise.
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(5).optional(),

  REDIS_URL: z.string().min(1).default('redis://localhost:6379'),
  REDIS_KEY_PREFIX: z.string().min(1).default('friends-game'),
  REDIS_RUNTIME_TTL_SECONDS: z.coerce.number().int().positive().default(86400),
  REDIS_COMMAND_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
  REDIS_PRESENCE_TTL_SECONDS: z.coerce.number().int().positive().default(90),
  REDIS_LOCK_TTL_MS: z.coerce.number().int().min(1000).max(30000).default(5000),

  // Turn-game clocks (every game: Ludo, Dama, Karta).
  GAME_MAX_CONSECUTIVE_TIMEOUTS: z.coerce.number().int().min(1).max(10).default(3),
  GAME_DISCONNECT_GRACE_SECONDS: z.coerce.number().int().min(15).max(600).default(90),
  GAME_READY_NO_SHOW_SECONDS: z.coerce.number().int().min(30).max(1800).default(180),
  /**
   * Ludo rule set for NEW matches (stored per match; running matches keep theirs).
   * LEGACY = three yard rolls per turn (today). TRADITIONAL = classic Ludo,
   * one roll per turn. Keep LEGACY until the backend and the app are verified
   * together.
   */
  LUDO_RULESET: z.enum(LUDO_RULESETS).default('LEGACY'),
  /**
   * Required with LUDO_RULESET=TRADITIONAL: only matches CREATED at or after
   * this time (ISO 8601) get it, so a match's rules follow from when it was
   * created, the same on every server and at any later time.
   */
  LUDO_RULESET_SINCE: z.preprocess(emptyAsUnset, z.coerce.date().optional()),
  /**
   * Experiment, off by default: lets free practice matches that ask for it use
   * the FIRST_ENTRY_V1 rule set (docs/LUDO-FIRST-ENTRY-V1.md). Never affects
   * matches for money. Turning it off only stops new ones.
   */
  LUDO_FIRST_ENTRY_PRACTICE: z
    .preprocess(emptyAsUnset, z.enum(['true', 'false']).default('false'))
    .transform((value) => value === 'true'),
  /** Abandoned CREATED/WAITING matches older than matchmaking queue TTL are cancelled/refunded. */
  PREMATCH_ORPHAN_TIMEOUT_SECONDS: z.coerce.number().int().min(60).max(3600).default(600),

  /**
   * Live voice in matches (LiveKit on our VPS, see deploy/livekit/README.md).
   * All three unset: voice is off and the app hides it.
   */
  LIVEKIT_URL: z.preprocess(emptyAsUnset, z.string().url().optional()),
  LIVEKIT_API_KEY: z.preprocess(emptyAsUnset, z.string().min(1).optional()),
  LIVEKIT_API_SECRET: z.preprocess(emptyAsUnset, z.string().min(1).optional()),

  /**
   * Push notifications (Firebase Cloud Messaging), from the project's service
   * account. All three unset: push is off and phones are still registered.
   * The key may keep its line breaks as \\n (one line in .env).
   */
  FIREBASE_PROJECT_ID: z.preprocess(emptyAsUnset, z.string().min(1).optional()),
  FIREBASE_CLIENT_EMAIL: z.preprocess(emptyAsUnset, z.string().email().optional()),
  FIREBASE_PRIVATE_KEY: z.preprocess(emptyAsUnset, z.string().min(1).optional()),
  /** Firebase calls in flight at once, per server: pushes queue behind them. */
  PUSH_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(4),
});

export type AppEnv = z.infer<typeof envSchema> & { TRUST_PROXY_HOPS: number };

/** Old variable names still accepted (the clocks used to be Ludo-only). */
const LEGACY_ENV_ALIASES: Record<string, string> = {
  GAME_MAX_CONSECUTIVE_TIMEOUTS: 'LUDO_MAX_CONSECUTIVE_TIMEOUTS',
  GAME_DISCONNECT_GRACE_SECONDS: 'LUDO_DISCONNECT_GRACE_SECONDS',
  GAME_READY_NO_SHOW_SECONDS: 'LUDO_READY_NO_SHOW_SECONDS',
};

export function validateEnv(config: Record<string, unknown>): AppEnv {
  const merged: Record<string, unknown> = { ...config };
  for (const [name, legacy] of Object.entries(LEGACY_ENV_ALIASES)) {
    if (merged[name] === undefined && merged[legacy] !== undefined) merged[name] = merged[legacy];
  }
  const parsed = envSchema
    .superRefine((env, ctx) => {
      if (env.LUDO_RULESET !== 'LEGACY' && !env.LUDO_RULESET_SINCE) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['LUDO_RULESET_SINCE'],
          message: `is required when LUDO_RULESET=${env.LUDO_RULESET} (the time from which new matches use it)`,
        });
      }
      // Push: the service account is all three keys, or none (push off).
      const firebase = [
        env.FIREBASE_PROJECT_ID,
        env.FIREBASE_CLIENT_EMAIL,
        env.FIREBASE_PRIVATE_KEY,
      ];
      if (firebase.some(Boolean) && !firebase.every(Boolean)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['FIREBASE_PROJECT_ID'],
          message:
            'set FIREBASE_PROJECT_ID, FIREBASE_CLIENT_EMAIL and FIREBASE_PRIVATE_KEY together (or none: push off)',
        });
      }
    })
    .safeParse(merged);
  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid environment configuration: ${message}`);
  }
  return {
    ...parsed.data,
    TRUST_PROXY_HOPS:
      parsed.data.TRUST_PROXY_HOPS ?? (parsed.data.NODE_ENV === 'production' ? 1 : 0),
  };
}
