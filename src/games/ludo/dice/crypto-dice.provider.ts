import { randomInt } from 'node:crypto';
import { ENTRY_TICKETS, entryFace } from '../domain/ludo.entry-odds';
import { DiceProvider } from './dice-provider';

export class CryptoDiceProvider implements DiceProvider {
  roll(): number {
    return randomInt(1, 7);
  }

  rollEntry(sixTickets: number): number {
    return entryFace(randomInt(ENTRY_TICKETS), sixTickets);
  }
}
