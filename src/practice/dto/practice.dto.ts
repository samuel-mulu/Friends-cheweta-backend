import { IsIn, IsInt, IsOptional, IsUUID, Matches, Max, Min } from 'class-validator';
import { LUDO_COLORS } from '../../games/ludo/domain/ludo.colors';
import { FIRST_ENTRY_V1 } from '../../games/ludo/domain/ludo.ruleset';
import { LudoColor } from '../../games/ludo/domain/ludo.types';
import {
  PRACTICE_GAMES,
  PRACTICE_LEVELS,
  PracticeGame,
  PracticeLevel,
} from '../practice.constants';

export class PracticeStartDto {
  @IsUUID()
  commandId!: string;

  @IsIn(PRACTICE_LEVELS)
  level!: PracticeLevel;

  /** "First to N home" (1-4). Default 4 = classic. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(4)
  tokensToWin?: number;

  /** Which game to practise. Default LUDO. */
  @IsOptional()
  @IsIn(PRACTICE_GAMES)
  game?: PracticeGame;

  /**
   * The game type (rules version), e.g. Dama `DAMA_ET_FORWARD_V1` or Ludo
   * `LUDO_NO_CAPTURE_V1`. One of another game is ignored (default rules).
   */
  @IsOptional()
  @Matches(/^[A-Z0-9_]{2,40}$/)
  rulesVersion?: string;

  /** Ludo and Karta: players at the table, me included (2–4). Default 2. */
  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(4)
  players?: number;

  /** Ludo colour wanted (RED, GREEN, YELLOW, BLUE); absent = drawn at random. */
  @IsOptional()
  @IsIn(LUDO_COLORS)
  color?: LudoColor;

  /** Ludo experiment the player opted into (test builds); refused unless the server allows it. */
  @IsOptional()
  @IsIn([FIRST_ENTRY_V1])
  ruleset?: typeof FIRST_ENTRY_V1;
}
