-- One bill per visit. Totals are calculated from orders, payments and refunds, never stored.
-- Existing visits keep no bill, so this only adds things.
CREATE SEQUENCE "bill_number_seq";

CREATE TABLE "bills" (
    "id" TEXT NOT NULL,
    "billNumber" TEXT NOT NULL,
    "diningSessionId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "bills_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "bills_billNumber_key" ON "bills"("billNumber");
CREATE UNIQUE INDEX "bills_diningSessionId_key" ON "bills"("diningSessionId");

ALTER TABLE "payments" ADD COLUMN "billId" TEXT;
CREATE INDEX "payments_billId_idx" ON "payments"("billId");

ALTER TABLE "bills" ADD CONSTRAINT "bills_diningSessionId_fkey" FOREIGN KEY ("diningSessionId") REFERENCES "dining_sessions"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "payments" ADD CONSTRAINT "payments_billId_fkey" FOREIGN KEY ("billId") REFERENCES "bills"("id") ON DELETE SET NULL ON UPDATE CASCADE;
