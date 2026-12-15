"use strict";

const { runDbTransaction } = require("./db-transaction-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { deriveJobPhase } = require("./job-phase");
const ACTIVE_STATUSES = ["SCHEDULED", "PUBLISHING", "CLAIMED", "PAUSED"];

// Trigger provenance does not create a separate collector. START, STOP and the
// operational reader must select the same job, including an automatic run that
// a manual START adopted. Trigger provenance must not hide that run when its
// lease ends: the operational reader also exposes the latest terminal result.
async function activeCollectorJob(db, creatorId, jobKey, now) {
  // The literal status set lets PostgreSQL prove the partial-index predicate
  // even when a prepared statement switches to a generic plan.
  const campaign = jobKey === "fetch_campaigns" && typeof db.$queryRawUnsafe === "function";
  const rows = campaign ? await db.$queryRawUnsafe(`SELECT * FROM "JobInstance"
    WHERE "creatorId"=$1 AND "jobKey"=$2 AND status IN ('CLAIMED','SCHEDULED','PUBLISHING','PAUSED')
    ORDER BY priority DESC,"createdAt",id LIMIT 1`, creatorId, jobKey) : await db.jobInstance.findMany({
    where: { creatorId, jobKey, status: { in: ACTIVE_STATUSES } },
    orderBy: [{ priority: "desc" }, { createdAt: "asc" }, { id: "asc" }],
    take: 1,
  });
  const first = rows.find(row => ACTIVE_STATUSES.includes(row.status)) || null;
  if (!first || !deriveJobPhase(first, now).leaseExpired) return first;
  // A stale high-priority row cannot hide another collector's live phase.
  // If there is no live owner, keep the original row for normal recovery.
  const live = campaign ? await db.$queryRawUnsafe(`SELECT * FROM "JobInstance"
    WHERE "creatorId"=$1 AND "jobKey"=$2 AND status IN ('CLAIMED','SCHEDULED','PUBLISHING','PAUSED')
      AND (status='PUBLISHING' OR (status='CLAIMED' AND "leaseUntil" > $3))
    ORDER BY priority DESC,"createdAt",id LIMIT 1`, creatorId, jobKey, now) : await db.jobInstance.findMany({
    where: { creatorId, jobKey, OR: [{ status: "PUBLISHING" }, { status: "CLAIMED", leaseUntil: { gt: now } }] },
    orderBy: [{ priority: "desc" }, { createdAt: "asc" }, { id: "asc" }],
    take: 1,
  });
  return live.find(row => deriveJobPhase(row, now).active) || first;
}

async function currentCollectorJob(db, creatorId, jobKey, now) {
  const active = await activeCollectorJob(db, creatorId, jobKey, now);
  if (active) return active;
  const rows = await db.jobInstance.findMany({
    where: { creatorId, jobKey },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: 1,
  });
  return rows[0] || null;
}

async function pauseCollectorJob({ db, creatorId, jobKey, collectorType, now = new Date() }) {
  // STOP mutates only the leased job and its observation lease. It neither
  // plans nor publishes collector state. Taking the collector lock here made
  // STOP wait for Job while a progress/publication transaction held Job and
  // waited for Collector. The job status+revision CAS is the STOP authority.
  return runDbTransaction(db, async tx => {
    const authorityNow = await dbAuthorityNow({ db: tx, fallbackNow: now });
    const active = await activeCollectorJob(tx, creatorId, jobKey, authorityNow);
    if (!active) return { job: null, action: "idle" };
    if (active.status === "PUBLISHING") return { job: active, action: "publishing" };
    if (active.status === "PAUSED") return { job: active, action: "already_paused" };
    const result = await tx.jobInstance.updateMany({
      where: { id: active.id, status: { in: ["SCHEDULED", "CLAIMED"] }, leaseRevision: active.leaseRevision },
      data: {
        status: "PAUSED", claimedAt: null, claimedByDeviceId: null, leaseUntil: null,
        leaseTokenHash: null, leaseRevision: { increment: 1 }, workId: null,
        completedAt: null, lastError: null, lastProgressAt: active.lastProgressAt || authorityNow,
      },
    });
    if (result.count && active.status === "CLAIMED" && active.claimedByDeviceId
      && typeof tx.fanObservationReadLease?.deleteMany === "function") {
      await tx.fanObservationReadLease.deleteMany({ where: {
        creatorId, jobId: active.id, deviceId: active.claimedByDeviceId, leaseRevision: active.leaseRevision,
      } });
    }
    const current = await tx.jobInstance.findUnique({ where: { id: active.id } });
    return { job: current, action: result.count ? "paused" : current?.status === "PAUSED" ? "already_paused" : "changed" };
  });
}

module.exports = { activeCollectorJob, currentCollectorJob, pauseCollectorJob };
