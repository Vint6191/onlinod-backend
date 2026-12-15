BEGIN;
SET LOCAL lock_timeout = '3s';

-- No write or validation pass over historical fans or ingestion batches.
-- One diagnostic register per affected fan and one receipt per relevant batch.
CREATE TABLE "FanFieldDiagnostics" (
  "fanId" TEXT PRIMARY KEY REFERENCES "CreatorFan"(id) ON DELETE CASCADE,
  state JSONB NOT NULL
);
CREATE TABLE "FanFieldReceipt" (
  "batchId" TEXT PRIMARY KEY REFERENCES "AnalyticsIngestBatch"(id) ON DELETE CASCADE,
  receipt JSONB NOT NULL
);
COMMIT;
