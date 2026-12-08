"use strict";
const RETENTION_DAYS = 180;
async function cleanupBumpPotentialEffects({ db, limit=500 }) {
  const batch=Math.max(1,Math.min(500,Math.trunc(Number(limit)||500)));
  // Historical snapshots on the parent survive index-row cleanup. Active holds
  // and resolved rows within retention cannot be removed by this job.
  const rows=await db.$queryRawUnsafe(`DELETE FROM "AutomationBumpPotentialEffect" WHERE ("deliveryId","writeCommitRevision") IN (
    SELECT "deliveryId","writeCommitRevision" FROM "AutomationBumpPotentialEffect"
    WHERE GREATEST("holdUntil","templateHoldUntil",COALESCE("resolvedAt","anchorAt")) < (clock_timestamp() AT TIME ZONE 'UTC') - INTERVAL '180 days'
    ORDER BY GREATEST("holdUntil","templateHoldUntil",COALESCE("resolvedAt","anchorAt")) LIMIT $1
    FOR UPDATE SKIP LOCKED) RETURNING "deliveryId","writeCommitRevision"`,batch);
  return {deleted:rows.length,retentionDays:RETENTION_DAYS};
}
module.exports = { RETENTION_DAYS, cleanupBumpPotentialEffects };
