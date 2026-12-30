import { Type } from 'class-transformer';
import { IsIn, IsInt, IsOptional, IsString, Matches } from 'class-validator';

/** `GET /matches/me`: every filter is optional; none of them = every match. */
export class MyMatchesQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  limit?: number;

  @IsOptional()
  @IsString()
  cursor?: string;

  /** Game code, e.g. LUDO. */
  @IsOptional()
  @Matches(/^[A-Z_]{2,20}$/)
  game?: string;

  /** Draws and refunded matches are neither. */
  @IsOptional()
  @IsIn(['won', 'lost'])
  result?: 'won' | 'lost';

  /** Against people, or free practice against the computer. */
  @IsOptional()
  @IsIn(['human', 'practice'])
  players?: 'human' | 'practice';
}
