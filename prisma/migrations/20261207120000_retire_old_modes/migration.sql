-- Only the current ways to play stay open:
-- * Karta 2–4 players is played in rooms players make (their hidden KARTA_ROOM
--   mode is custom); the admin queue-table stakes (KARTA_TABLE4_*) close.
-- * Ludo V1/V2 (the 52-square lap) are gone from the engine; their modes close.
-- Rows stay: past matches and their history point at them.
UPDATE "GameMode"
SET "enabled" = false, "updatedAt" = NOW()
WHERE ("rulesVersion" = 'KARTA_TABLE_V1' AND "custom" = false)
   OR "rulesVersion" IN ('LUDO_CLASSIC_V1', 'LUDO_CLASSIC_V2');
