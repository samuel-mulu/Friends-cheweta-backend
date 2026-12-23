-- Ludo: platform fee per goal ("first to 1-4 home"). Empty = platformFeeBps for every goal.
ALTER TABLE "GameMode" ADD COLUMN "goalFeeBps" INTEGER[] DEFAULT ARRAY[]::INTEGER[];
