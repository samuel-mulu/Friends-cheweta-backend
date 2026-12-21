export interface DiceProvider {
  /** A uniform die: each face 1/6. */
  roll(): number;
}
