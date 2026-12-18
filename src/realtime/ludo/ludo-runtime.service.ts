import { Injectable, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AppEnv } from '../../config/env';
import { GameEntryService } from '../../game-entry/game-entry.service';
import {
  LudoMatchRuntimeState,
  LudoRuntimeCommand,
  LudoRuntimeEvent,
} from '../../games/ludo/runtime';
import { MatchHistoryService } from '../../match-history/match-history.service';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { SettlementService } from '../../settlement/settlement.service';
import { MatchJoinTracker } from '../match-join-tracker';
import { RealtimePublisherService } from '../realtime-publisher.service';
import { RuntimeStore } from '../runtime-store';
import { RulesetSource, TurnGameExecution, TurnGameRuntime } from '../turn-game/turn-game-runtime';
import { TurnGameTimer } from '../turn-game/turn-game-timer';
import { LUDO_GAME } from './ludo.definition';
import { FIRST_ENTRY_V1, isLudoRuleset } from '../../games/ludo/domain/ludo.ruleset';
import { PRACTICE_SOURCE } from '../../practice/practice.constants';

export type LudoExecution = TurnGameExecution<LudoMatchRuntimeState, LudoRuntimeEvent>;

/** Live Ludo matches in Redis (keys `runtime:ludo:*`, lock `lock:ludo-match:*`). */
@Injectable()
export class LudoRuntimeRepository extends RuntimeStore<LudoMatchRuntimeState> {
  constructor(redis: RedisService, config: ConfigService<AppEnv, true>) {
    super(
      redis,
      'ludo',
      config.get('REDIS_RUNTIME_TTL_SECONDS', { infer: true }),
      config.get('REDIS_COMMAND_TTL_SECONDS', { infer: true }),
    );
  }
}

/** Authoritative Ludo matches (shared turn-game runtime). */
@Injectable()
export class LudoRuntimeService extends TurnGameRuntime<
  LudoMatchRuntimeState,
  LudoRuntimeCommand,
  LudoRuntimeEvent
> {
  constructor(
    prisma: PrismaService,
    redis: RedisService,
    store: LudoRuntimeRepository,
    gameEntry: GameEntryService,
    settlement: SettlementService,
    history: MatchHistoryService,
  ) {
    super(LUDO_GAME, prisma, redis, store, gameEntry, settlement, history);
  }

  /**
   * The rule set stored on the match when it was created (see
   * ludo-ruleset.config.ts); LEGACY for older matches (no stored value).
   * FIRST_ENTRY_V1 is refused outside free practice, whatever created the match.
   */
  protected override rulesetFor(match: RulesetSource): string {
    if (
      match.ruleset === FIRST_ENTRY_V1 &&
      (match.source !== PRACTICE_SOURCE || match.stakeAmountMinor !== 0n)
    ) {
      throw new ServiceUnavailableException({
        code: 'LUDO_RULESET_NOT_ALLOWED',
        message: 'This rule set is only for free practice.',
      });
    }
    return isLudoRuleset(match.ruleset) ? match.ruleset : 'LEGACY';
  }
}

/** Ludo's per-turn clock: auto-roll / auto-move + strikes, forfeit at the limit. */
@Injectable()
export class LudoTurnTimerService extends TurnGameTimer<
  LudoMatchRuntimeState,
  LudoRuntimeCommand,
  LudoRuntimeEvent
> {
  constructor(
    runtime: LudoRuntimeService,
    redis: RedisService,
    prisma: PrismaService,
    publisher: RealtimePublisherService,
    joins: MatchJoinTracker,
    config: ConfigService<AppEnv, true>,
  ) {
    super(
      runtime,
      redis,
      prisma,
      publisher,
      joins,
      config.get('GAME_MAX_CONSECUTIVE_TIMEOUTS', { infer: true }),
    );
  }
}
