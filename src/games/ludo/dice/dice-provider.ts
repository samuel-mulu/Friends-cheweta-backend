export interface DiceProvider {
  /** A uniform die: each face 1/6. */
  roll(): number;
  /**
   * A roll that opens a turn (see ludo.entry-odds.ts): a six with chance [sixTickets]/600, 1-5 equally likely.
   */
  rollEntry(sixTickets: number): number;
}
