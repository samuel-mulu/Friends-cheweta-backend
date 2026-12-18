import { ConfigService } from '@nestjs/config';
import { AppEnv } from '../../config/env';
import { LudoLiveRulesetId, LudoRulesetId } from '../../games/ludo/domain/ludo.ruleset';
import { LUDO_YARD_TRIES } from '../../games/ludo/domain/ludo.state';

/**
 * The rule set of a Ludo match created at [createdAt]: LUDO_RULESET for
 * matches created at or after LUDO_RULESET_SINCE, LEGACY otherwise (and
 * whenever either is unset). One place, so the runtime and the lobby agree.
 */
export function ludoRulesetFor(
  config: ConfigService<AppEnv, true> | undefined,
  createdAt: Date,
): LudoLiveRulesetId {
  const ruleset = config?.get('LUDO_RULESET', { infer: true }) ?? 'LEGACY';
  const since = config?.get('LUDO_RULESET_SINCE', { infer: true });
  if (ruleset === 'LEGACY' || !since) return 'LEGACY';
  return createdAt.getTime() >= since.getTime() ? ruleset : 'LEGACY';
}

/** Rolls per turn while every token is in the yard under [ruleset]. */
export function ludoYardTriesOf(ruleset: LudoRulesetId): number {
  return ruleset === 'LEGACY' ? LUDO_YARD_TRIES : 1;
}
