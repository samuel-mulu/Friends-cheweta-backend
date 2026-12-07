ALTER TABLE "MatchEvent" ADD COLUMN "commandFingerprint" TEXT;

CREATE INDEX "MatchEvent_matchId_commandId_sequence_idx"
ON "MatchEvent" ("matchId", "commandId", "sequence");

-- There is one admission per command. Later events keep the fingerprint null.
CREATE UNIQUE INDEX "MatchEvent_command_admission_key"
ON "MatchEvent" ("matchId", "commandId")
WHERE "commandFingerprint" IS NOT NULL;
