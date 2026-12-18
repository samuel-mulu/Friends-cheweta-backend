export interface DiceProvider {
  /** A uniform die: each face 1/6. */
  roll(): number;
  /**
   * FIRST_ENTRY_V1 entry rolls only (free practice): a six with chance
   * [sixTickets]/600, the other faces equally likely.
   */
  rollEntry(sixTickets: number): number;
}
