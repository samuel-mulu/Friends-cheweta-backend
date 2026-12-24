import { createHash } from 'node:crypto';
import { ENTRY_TICKETS, entryFace } from '../domain/ludo.entry-odds';
import { DiceProvider } from './dice-provider';

const UINT32_SPACE = 0x1_0000_0000;

/** A uniform integer 0..[range]-1 (rejection sampling: no modulo bias). */
function uniformFromDigests(range: number, makeDigest: (attempt: number) => Buffer): number {
  const acceptLimit = Math.floor(UINT32_SPACE / range) * range;
  for (let attempt = 0; ; attempt += 1) {
    const digest = makeDigest(attempt);
    for (let offset = 0; offset + 4 <= digest.length; offset += 4) {
      const value = digest.readUInt32BE(offset);
      if (value < acceptLimit) return value % range;
    }
  }
}

/** Deterministic provider for simulations and reproducible tests. Not a public fairness protocol. */
export class SeededDiceProvider implements DiceProvider {
  private rollIndex = 0;

  constructor(private readonly seed: string) {
    if (!seed) throw new Error('Seed is required.');
  }

  roll(): number {
    return this.next(6) + 1;
  }

  rollEntry(sixTickets: number): number {
    return entryFace(this.next(ENTRY_TICKETS), sixTickets);
  }

  private next(range: number): number {
    const index = this.rollIndex;
    this.rollIndex += 1;
    return uniformFromDigests(range, (attempt) =>
      createHash('sha256').update(`${this.seed}:${index}:${attempt}`).digest(),
    );
  }

  getRollIndex(): number {
    return this.rollIndex;
  }
}
