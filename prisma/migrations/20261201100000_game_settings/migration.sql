-- Operator settings per game (e.g. Ludo animation timings). Nullable: no backfill.
ALTER TABLE "Game" ADD COLUMN "settings" JSONB;
