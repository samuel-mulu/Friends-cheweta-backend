export interface DiceProvider {
  /** A uniform die: each face 1/6. */
  roll(): number;
  /**
   * The roll that opens the turn of a player with no token out yet (see
   * ludo.entry-odds.ts): a six with chance [sixTickets]/600, 1-5 equally likely.
   */
  rollEntry(sixTickets: number): number;
}
