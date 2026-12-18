-- Refund ledger (spec §6.8): one row per refund action, with its reason.
-- payments.refundedAmount and orders.refundedAmount stay as running totals.
CREATE TABLE "refunds" (
    "id" TEXT NOT NULL,
    "orderId" TEXT NOT NULL,
    "paymentId" TEXT NOT NULL,
    "refundedByUserId" TEXT,
    "amount" DECIMAL(10,2) NOT NULL,
    "percent" DECIMAL(5,2) NOT NULL,
    "kind" "RefundStatus" NOT NULL,
    "reason" TEXT NOT NULL,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "refunds_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "refunds_orderId_idx" ON "refunds"("orderId");
CREATE INDEX "refunds_paymentId_idx" ON "refunds"("paymentId");
CREATE INDEX "refunds_createdAt_idx" ON "refunds"("createdAt");

ALTER TABLE "refunds" ADD CONSTRAINT "refunds_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_paymentId_fkey" FOREIGN KEY ("paymentId") REFERENCES "payments"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "refunds" ADD CONSTRAINT "refunds_refundedByUserId_fkey" FOREIGN KEY ("refundedByUserId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- Carry over any refund already recorded on a payment, so the ledger and reports include it.
INSERT INTO "refunds" ("id", "orderId", "paymentId", "refundedByUserId", "amount", "percent", "kind", "reason", "createdAt")
SELECT
    gen_random_uuid()::text,
    p."orderId",
    p."id",
    p."refundedByUserId",
    p."refundedAmount",
    LEAST(100, COALESCE(p."refundPercent", ROUND(p."refundedAmount" * 100 / NULLIF(p."amount", 0), 2), 0)),
    CASE WHEN p."refundedAmount" >= p."amount" THEN 'FULL'::"RefundStatus" ELSE 'PARTIAL'::"RefundStatus" END,
    'No reason recorded',
    COALESCE(p."refundedAt", p."updatedAt")
FROM "payments" p
WHERE p."refundedAmount" > 0;
