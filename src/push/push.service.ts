import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppEnv } from '../config/env';
import { PrismaService } from '../prisma/prisma.service';
import { RedisService } from '../redis/redis.service';
import { pushContent, pushLanguage } from './push-texts';
import { MULTICAST_LIMIT, PushTransport } from './push-transport';
import { PushLanguage, PushNotice } from './push.types';

/** Jobs waiting beyond this are dropped (with a warning), never piled up. */
const MAX_QUEUED_JOBS = 5000;

type Device = { token: string; language: string };

/**
 * Push notifications, kept off the request path: callers hand over a notice
 * and return at once. Jobs run in this server, a few Firebase calls at a
 * time (PUSH_CONCURRENCY); each call reaches up to 500 phones. Tokens
 * Firebase reports gone are deleted. A failed push is logged, never thrown.
 */
@Injectable()
export class PushService {
  private readonly logger = new Logger(PushService.name);
  private readonly concurrency: number;
  private readonly queue: Array<() => Promise<void>> = [];
  private running = 0;
  private idleWaiters: Array<() => void> = [];

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly transport: PushTransport,
    config: ConfigService<AppEnv, true>,
  ) {
    this.concurrency = config.get('PUSH_CONCURRENCY', { infer: true });
  }

  /**
   * To one player's phones. With `throttle`, at most one push per key in
   * that many seconds (a burst of chat messages makes one push).
   */
  toUser(userId: string, notice: PushNotice, throttle?: { key: string; seconds: number }): void {
    if (!this.transport.enabled) return;
    this.enqueue(notice.kind, async () => {
      if (throttle && !(await this.claim(throttle.key, throttle.seconds))) return;
      const devices = await this.prisma.pushDevice.findMany({
        where: { userId },
        select: { token: true, language: true },
      });
      await this.deliver(devices, notice);
    });
  }

  /** To every registered phone, 500 at a time, one page after another. */
  toEveryone(notice: PushNotice): void {
    if (!this.transport.enabled) return;
    this.enqueue(notice.kind, async () => {
      let after: string | undefined;
      for (;;) {
        const page = await this.prisma.pushDevice.findMany({
          where: after ? { id: { gt: after } } : undefined,
          orderBy: { id: 'asc' },
          take: MULTICAST_LIMIT,
          select: { id: true, token: true, language: true },
        });
        if (page.length === 0) return;
        await this.deliver(page, notice);
        if (page.length < MULTICAST_LIMIT) return;
        after = page[page.length - 1].id;
      }
    });
  }

  /** Resolves once every queued push has run (tests, shutdown). */
  settled(): Promise<void> {
    if (this.running === 0 && this.queue.length === 0) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  /** Each language its own text; up to 500 phones per Firebase call. */
  private async deliver(devices: Device[], notice: PushNotice): Promise<void> {
    if (devices.length === 0) return;
    const byLanguage = new Map<PushLanguage, string[]>();
    for (const device of devices) {
      const language = pushLanguage(device.language);
      const tokens = byLanguage.get(language) ?? [];
      tokens.push(device.token);
      byLanguage.set(language, tokens);
    }

    let sent = 0;
    let failed = 0;
    const stale: string[] = [];
    const codes: Record<string, number> = {};
    for (const [language, tokens] of byLanguage) {
      const content = pushContent(notice, language);
      for (let start = 0; start < tokens.length; start += MULTICAST_LIMIT) {
        const result = await this.transport.send(
          tokens.slice(start, start + MULTICAST_LIMIT),
          content,
        );
        sent += result.sent;
        failed += result.failed;
        stale.push(...result.staleTokens);
        for (const [code, count] of Object.entries(result.failureCodes))
          codes[code] = (codes[code] ?? 0) + count;
      }
    }
    if (stale.length > 0)
      await this.prisma.pushDevice.deleteMany({ where: { token: { in: stale } } });

    const failures = Object.entries(codes)
      .map(([code, count]) => `${code}:${count}`)
      .join(',');
    this.logger.log(
      `push_sent kind=${notice.kind} devices=${devices.length} sent=${sent} failed=${failed} stale_removed=${stale.length}${failures ? ` failures=${failures}` : ''}`,
    );
  }

  /** True for the first caller in the window (one Redis SET NX). */
  private async claim(key: string, seconds: number): Promise<boolean> {
    const result = await this.redis
      .raw()
      .set(this.redis.key('push', 'throttle', key), '1', { NX: true, EX: seconds });
    return result === 'OK';
  }

  private enqueue(label: string, job: () => Promise<void>): void {
    if (this.queue.length >= MAX_QUEUED_JOBS) {
      this.logger.warn(`push_dropped kind=${label} reason=queue_full queued=${this.queue.length}`);
      return;
    }
    this.queue.push(async () => {
      try {
        await job();
      } catch (error) {
        this.logger.warn(`push_failed kind=${label} error=${(error as Error).message}`);
      }
    });
    this.drain();
  }

  private drain(): void {
    while (this.running < this.concurrency && this.queue.length > 0) {
      const job = this.queue.shift()!;
      this.running++;
      void job().finally(() => {
        this.running--;
        this.drain();
        if (this.running === 0 && this.queue.length === 0) {
          const waiters = this.idleWaiters;
          this.idleWaiters = [];
          waiters.forEach((resolve) => resolve());
        }
      });
    }
  }
}
