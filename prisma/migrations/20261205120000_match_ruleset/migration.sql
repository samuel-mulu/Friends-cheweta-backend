-- The rule set a match is played with, fixed when it is created (Ludo:
-- LEGACY / TRADITIONAL). Null: the game's original rules (every older match).
ALTER TABLE "Match" ADD COLUMN "ruleset" TEXT;
