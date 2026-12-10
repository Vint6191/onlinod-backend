-- Device capture time is diagnostic only. Keep the server receipt time of new
-- accepted snapshots separately; historical rows have no known receipt time.
BEGIN;
ALTER TABLE "CreatorSessionState" ADD COLUMN "receivedAt" TIMESTAMP(3);
COMMIT;
