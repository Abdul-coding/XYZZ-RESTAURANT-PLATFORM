-- Platform-wide customer block + Admin soft-delete (spec 2026-11-29).
ALTER TABLE "customers" ADD COLUMN "isBlocked" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "customers" ADD COLUMN "blockedAt" TIMESTAMP(3);
ALTER TABLE "customers" ADD COLUMN "blockedByUserId" TEXT;
ALTER TABLE "customers" ADD COLUMN "deletedAt" TIMESTAMP(3);
ALTER TABLE "customers" ADD COLUMN "deletedByUserId" TEXT;

CREATE INDEX "customers_deletedAt_createdAt_idx" ON "customers"("deletedAt", "createdAt");
