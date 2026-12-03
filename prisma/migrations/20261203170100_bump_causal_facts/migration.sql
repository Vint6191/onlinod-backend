-- Historical facts are independent of the current fan episode. This small
-- append-only ledger is written atomically with the fact's counters/projection.
-- It is retained with its source delivery (including protected SEND receipts).
CREATE TABLE "AutomationBumpFinalizationFact" (
  "deliveryId" TEXT NOT NULL,
  "kind" TEXT NOT NULL CHECK ("kind" IN ('sent', 'replied', 'canceled', 'failed')),
  "agencyId" TEXT NOT NULL,
  "creatorId" TEXT NOT NULL,
  "fanId" TEXT NOT NULL,
  "occurredAt" TIMESTAMP(3) NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "AutomationBumpFinalizationFact_pkey" PRIMARY KEY ("deliveryId", "kind"),
  CONSTRAINT "AutomationBumpFinalizationFact_deliveryId_fkey" FOREIGN KEY ("deliveryId") REFERENCES "AutomationDelivery"("id") ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX "AutomationBumpFinalizationFact_creatorId_fanId_idx" ON "AutomationBumpFinalizationFact"("creatorId", "fanId");
