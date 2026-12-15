"use strict";

const { performance } = require("node:perf_hooks");
const { runRootCommit } = require("./db-commit-kernel");
const { runMaintenanceLane } = require("./maintenance-work-authority");
const { lockAgencyLifecycleBarrier } = require("./agency-lifecycle-barrier-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const completion = require("./analytics-completion-authority");
const KEY = "analytics_completion_validation_v1";
const PAGE = 25;
const BUDGET_MS = 5000;
// Matches the partial index. Do not scan unrelated history or touch an
// execution that has passed to the publication owner.
const pending = `status IN ('CLAIMED','SCHEDULED')
  AND "jobKey" IN ('fetch_earnings','fetch_campaigns','financial_transactions_scan')
  AND "continuation"->>'driverPhase' = 'complete'
  AND ("continuation"->>'validationVersion') IS DISTINCT FROM '1'`;

function verifyOne(db, observed) {
  const { id, agencyId, creatorId, jobKey, leaseRevision } = observed;
  return runRootCommit(db, async ({ tx }) => {
    const lifecycle = await lockAgencyLifecycleBarrier({ db: tx, agencyId });
    if (!lifecycle.row || lifecycle.row.deletedAt) return false;
    const [creator] = await tx.$queryRawUnsafe('SELECT "id" FROM "CreatorAccount" WHERE "id"=$1 AND "agencyId"=$2 AND "deletedAt" IS NULL FOR SHARE', creatorId, agencyId);
    if (!creator) return false;
    if (jobKey === "fetch_campaigns" &&
        !await require("./campaign-transaction-lock-service").tryCampaignTransactionLock(tx, creatorId)) return false;
    const [job] = await tx.$queryRawUnsafe(`SELECT * FROM "JobInstance" WHERE "id"=$1 AND ${pending} FOR UPDATE SKIP LOCKED`, id);
    if (!job || job.agencyId !== agencyId || job.creatorId !== creatorId || job.jobKey !== jobKey
        || job.leaseRevision !== leaseRevision || job.status !== observed.status) return false;
    if (await tx.analyticsPublication.findUnique({ where: { jobId_leaseRevision: { jobId: id, leaseRevision } }, select: { id: true } })) return false;
    const now = await dbAuthorityNow({ db: tx });
    const result = job.continuation.result;
    if (await completion.check(tx, job, result, now)) return true;
    const continuation = completion.descriptor(result, job.progress);
    await tx.jobInstance.update({ where: { id }, data: {
      continuation, progress: continuation.progress,
      ...(job.lastError === "JOB_PUBLICATION_DEFERRED: COMPLETION_RECHECK_PENDING"
        ? { lastError: null, nextRunAt: now } : {}),
    } });
    return true;
  }, { profile: "JOB_COMPLETION", authority: { kind: "ANALYTICS_COMPLETION_RECHECK", agencyId, creatorId },
    maxWait: 1500, timeout: 5000, deadlineMs: 7000, lockTimeoutMs: 1000, statementTimeoutMs: 3000, maxAttempts: 1 });
}

async function recoverUnverifiedCompletions(db) {
  const [check] = await db.$queryRawUnsafe(`SELECT EXISTS (SELECT 1 FROM "JobInstance" WHERE ${pending}) AS pending`);
  if (!check.pending) return { ok: true, scanned: 0, changed: 0, errors: 0 };
  const result = await runMaintenanceLane({ db, key: KEY, generation: KEY, leaseMs: 60_000, work: async ({ claim }) => {
    const start = performance.now();
    const select = afterId => db.$queryRawUnsafe(`SELECT "id","agencyId","creatorId","jobKey","leaseRevision",status
        FROM "JobInstance" WHERE ${pending} AND "id">$1 ORDER BY "id" LIMIT ${PAGE}`, afterId);
    const afterId = claim.cursor?.afterId || "";
    let rows = await select(afterId);
    if (afterId && !rows.length) rows = await select("");
    const progress = { scanned: 0, changed: 0, errors: 0 };
    let last = null;
    for (const observed of rows) {
      if (last && performance.now() - start >= BUDGET_MS) break;
      // A locked job or an unavailable tenant must not pin the cursor.
      // Only committed validation or closure removes a row from the index.
      try { if (await verifyOne(db, observed)) progress.changed++; }
      catch { progress.errors++; }
      progress.scanned++;
      last = observed.id;
    }
    const more = rows.length === PAGE || progress.scanned < rows.length;
    return { ok: !progress.errors, outcome: progress.errors ? "PARTIAL" : "BATCH_COMPLETE",
      cursor: more && last ? { afterId: last } : {}, progress };
  } });
  if (!result.acquired) return { ok: true, skipped: true, reason: result.reason };
  return { ok: result.ok, ...result.progress };
}

module.exports = { recoverUnverifiedCompletions };
