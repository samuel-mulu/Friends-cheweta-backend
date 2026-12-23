/**
 * The platform fee (basis points of the pot) a new match of [mode] is created
 * with. Ludo stakes may set one per goal ([goalFeeBps]: goals 1-4 home, in
 * order); otherwise, and for every other game, the stake's [platformFeeBps].
 * The match keeps its fee for good (settlement reads Match.platformFeeBps).
 */
export function feeBpsFor(
  mode: { platformFeeBps: number; goalFeeBps?: number[] | null },
  tokensToWin?: number | null,
): number {
  const goal = tokensToWin ?? 4;
  const byGoal = mode.goalFeeBps ?? [];
  return byGoal.length === 4 && goal >= 1 && goal <= 4 ? byGoal[goal - 1] : mode.platformFeeBps;
}
