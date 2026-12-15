"use strict";

// Pre-action clarification uses the same per-fan receipt, planning admission,
// claim and read lease as R2. No independent dispatcher or unbounded job loop.
const { BACKOFF, MAX_READS } = require("./fan-relationship-recheck");
const consumers = new Set(["follow_back","likes","bumps","follow_automation","bumps_runtime"]);
const fields = new Set(["fanSubscriptionType","fanSubscriptionActive","fanSubscribesToCreator",
  "fanSubscriptionExpiresAt","lastSeenAt"]);
function applies(params, target) {
  return consumers.has(params.consumer) && !params.sourceDeliveryId && !params.campaignRefreshQueueVersion
    && target.refreshFields.some(field => fields.has(field));
}
function retryAt(at, attempt) {
  return attempt >= MAX_READS ? null : new Date(+at + BACKOFF[attempt - 1]);
}
function failure(row, now) {
  const n = row.audienceAttempt;
  if (!n) return null;
  const failed = row.outcome === "FAILED";
  const ended = ["FAILED","PARTIAL","DONE","CANCELLED"].includes(row.status);
  if (!failed && !(ended && row.outcome === "PENDING")) return null;
  const deadline = failed ? row.retryAt : retryAt(row.completedAt || row.updatedAt, n);
  if (n >= MAX_READS) return { fanId:row.fanId, jobId:row.id, reason:"clarification_exhausted",
    coverage:"FAILED", code:"FAN_AUDIENCE_READS_EXHAUSTED", refreshScheduled:false, retryAt:null };
  if (deadline && +deadline > +now) return { fanId:row.fanId, jobId:row.id, reason:"retry_delayed",
    coverage:"FAILED", code:row.code || "FAN_AUDIENCE_INTERRUPTED", refreshScheduled:false,
    retryAt:deadline.toISOString(), audienceAttempt:n };
  return { next:n + 1 };
}

// Run under the job transaction, after acquiring the ordinary observation
// lease. A replay is the original grant. Changing PCs/lease cannot issue it
// again. A failed check rolls the lease back together with its row updates.
async function authorize(tx, job, batch, acquired) {
  if (job.params?.audienceBudgetVersion !== 1) return true;
  if (!batch || !Array.isArray(batch.readFanIds)) return false;
  if (!batch.readFanIds.length) return true;
  const rows = await tx.$queryRawUnsafe(`
    SELECT "fanId","audienceAttempt","audienceGrantedAt" FROM "FanPointReceipt"
    WHERE "jobId"=$1 AND "agencyId"=$2 AND "creatorId"=$3
      AND "fanId"=ANY($4::text[]) AND outcome='PENDING'
    ORDER BY "fanId" FOR UPDATE`, job.id,job.agencyId,job.creatorId,batch.readFanIds);
  if (rows.length !== batch.readFanIds.length) return false;
  const guarded = rows.filter(row => row.audienceAttempt != null);
  if (!guarded.length) return true;
  if (guarded.some(row => row.audienceAttempt < 1 || row.audienceAttempt > MAX_READS
     || Boolean(row.audienceGrantedAt) !== Boolean(acquired.replay))) return false;
  if (acquired.replay) return true;
  const updated = await tx.$executeRawUnsafe(`
    UPDATE "FanPointReceipt" SET "audienceGrantedAt"=clock_timestamp()
    WHERE "jobId"=$1 AND "fanId"=ANY($2::text[]) AND "audienceGrantedAt" IS NULL`,
    job.id,guarded.map(row => row.fanId));
  return updated === guarded.length;
}
module.exports={ applies, retryAt, failure, authorize };
