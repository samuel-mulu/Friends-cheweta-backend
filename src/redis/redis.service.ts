import {
  Injectable,
  Logger,
  OnApplicationShutdown,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomUUID } from 'node:crypto';
import { createClient } from 'redis';
import {
  assertProductionRedisUrl,
  buildRedisClientOptions,
  redisHostForLogs,
} from '../config/redis-client.util';
import { AppEnv } from '../config/env';

type RedisClient = ReturnType<typeof createClient>;

/** How often a waiting caller retries a held lock. */
const LOCK_POLL_MS = 25;

/** A held lock: pass it to writes that must only happen while it is still held. */
export type RedisLock = { key: string; token: string };

@Injectable()
export class RedisService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RedisService.name);
  private readonly client: RedisClient;
  private readonly prefix: string;
  private readonly lockTtlMs: number;

  constructor(private readonly config: ConfigService<AppEnv, true>) {
    this.prefix = config.get('REDIS_KEY_PREFIX', { infer: true });
    this.lockTtlMs = config.get('REDIS_LOCK_TTL_MS', { infer: true });

    const nodeEnv = config.get('NODE_ENV', { infer: true });
    const redisUrl = config.get('REDIS_URL', { infer: true });
    assertProductionRedisUrl(redisUrl, nodeEnv);
    this.logger.log(`Connecting to Redis host ${redisHostForLogs(redisUrl)} (${nodeEnv})`);

    this.client = createClient(buildRedisClientOptions(redisUrl));
    this.client.on('error', (error: Error) => this.logger.error(`Redis error: ${error.message}`));
  }

  async onModuleInit(): Promise<void> {
    await this.connect();
  }

  async connect(): Promise<void> {
    if (!this.client.isOpen) await this.client.connect();
  }

  async onApplicationShutdown(): Promise<void> {
    if (this.client.isOpen) await this.client.quit();
  }

  raw(): RedisClient {
    return this.client;
  }

  key(...parts: Array<string | number>): string {
    return [this.prefix, ...parts.map(String)].join(':');
  }

  async createConnectedDuplicate(): Promise<RedisClient> {
    const duplicate = this.client.duplicate();
    duplicate.on('error', (error: Error) =>
      this.logger.error(`Redis duplicate error: ${error.message}`),
    );
    await duplicate.connect();
    return duplicate;
  }

  async getJson<T>(key: string): Promise<T | null> {
    const value = await this.client.get(key);
    return value === null ? null : (JSON.parse(value) as T);
  }

  async setJson(key: string, value: unknown, ttlSeconds: number): Promise<void> {
    await this.client.set(key, JSON.stringify(value), { EX: ttlSeconds });
  }

  /**
   * Run [action] while holding [key]. The action gets the lock's key and
   * token so a write can be fenced: commit only while the lock is still ours
   * (it may expire if the action is slower than [ttlMs]).
   */
  async withLock<T>(
    key: string,
    action: (lock: RedisLock) => Promise<T>,
    ttlMs = this.lockTtlMs,
    waitMs = 0,
  ): Promise<T> {
    const token = randomUUID();
    const deadline = Date.now() + waitMs;
    let acquired = await this.client.set(key, token, { NX: true, PX: ttlMs });

    while (acquired !== 'OK' && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, LOCK_POLL_MS));
      acquired = await this.client.set(key, token, { NX: true, PX: ttlMs });
    }

    if (acquired !== 'OK') {
      throw new ServiceUnavailableException({
        code: 'RESOURCE_BUSY',
        message: 'The resource is being updated. Retry the command.',
      });
    }

    try {
      return await action({ key, token });
    } finally {
      await this.client
        .eval(
          `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`,
          { keys: [key], arguments: [token] },
        )
        .catch((error: Error) =>
          this.logger.warn(`Could not release lock ${key}: ${error.message}`),
        );
    }
  }
}
