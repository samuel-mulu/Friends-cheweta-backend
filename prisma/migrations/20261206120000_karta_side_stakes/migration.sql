-- Karta rooms: side stakes between players (backer vs taker, one round).
ALTER TYPE "WalletTransactionType" ADD VALUE 'SIDE_STAKE_LOCK';
ALTER TYPE "WalletTransactionType" ADD VALUE 'SIDE_STAKE_RELEASE';
ALTER TYPE "WalletTransactionType" ADD VALUE 'SIDE_STAKE_SPEND';
ALTER TYPE "WalletTransactionType" ADD VALUE 'SIDE_STAKE_WIN';

CREATE TYPE "KartaSideStakeStatus" AS ENUM ('OFFERED', 'MATCHED', 'SETTLED', 'RETURNED');

CREATE TABLE "KartaSideStake" (
    "id" TEXT NOT NULL,
    "tableId" TEXT NOT NULL,
    "round" INTEGER NOT NULL,
    "matchId" TEXT,
    "starterId" TEXT NOT NULL,
    "receiverId" TEXT NOT NULL,
    "backerId" TEXT NOT NULL,
    "backedId" TEXT NOT NULL,
    "takerId" TEXT,
    "amountMinor" BIGINT NOT NULL,
    "status" "KartaSideStakeStatus" NOT NULL DEFAULT 'OFFERED',
    "winnerId" TEXT,
    "payoutMinor" BIGINT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,
    "closedAt" TIMESTAMP(3),

    CONSTRAINT "KartaSideStake_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "KartaSideStake_tableId_round_idx" ON "KartaSideStake"("tableId", "round");
CREATE INDEX "KartaSideStake_matchId_idx" ON "KartaSideStake"("matchId");
CREATE INDEX "KartaSideStake_status_createdAt_idx" ON "KartaSideStake"("status", "createdAt");
