"use strict";

const { performance } = require("node:perf_hooks");
const { runMaintenanceLane } = require("./maintenance-work-authority");
const { runProviderWaiterRetention } = require("./background-retention-service");
const KEY = "job_lease_expiry_v1";
const PAGE_SIZE = 25;
const BATCH_MS = 5000;
const select = { id: true, agencyId: true, creatorId: true, jobKey: true, leaseRevision: true, leaseUntil: true };
const orderBy = [{ leaseUntil: { sort: "asc", nulls: "first" } }, { id: "asc" }];

function expiredAfter(cutoff, afterId, afterTime) {
  const valid = { leaseUntil: { lte: cutoff } };
  if (!afterId) return { status: "CLAIMED", OR: [valid, { leaseUntil: null }] };
  if (!afterTime) return { status: "CLAIMED", OR: [valid, { leaseUntil: null, id: { gt: afterId } }] };
  return { status: "CLAIMED", OR: [
    { leaseUntil: { gt: afterTime, lte: cutoff } },
    { leaseUntil: afterTime, id: { gt: afterId } },
  ] };
}

async function expiryBatch(db, claim) {
  const { expireObservedLease } = require("./job-lease-service");
  const start = performance.now();
  const cursor = claim.cursor || {};
  let cutoff = cursor.cutoff ? new Date(cursor.cutoff) : claim.authorityNow;
  const where = expiredAfter(cutoff, cursor.afterId, cursor.afterTime && new Date(cursor.afterTime));
  // Keep one opportunity for another agency behind a large single-owner
  // prefix. A look-ahead row must never advance the main keyset cursor.
  let rows = await db.jobInstance.findMany({ where, select, orderBy, take: PAGE_SIZE - 1 });
  // Exactly full final pages leave a cursor behind while the queue is empty.
  // At wake-up, wrap once as part of this dispatch, still examining <=25 jobs.
  if (cursor.afterId && !rows.length) {
    cutoff = claim.authorityNow;
    rows = await db.jobInstance.findMany({ where: expiredAfter(cutoff), select, orderBy, take: PAGE_SIZE - 1 });
  }
  let ahead = null;
  if (rows.length === PAGE_SIZE - 1) {
    const tail = rows.at(-1);
    const remaining = expiredAfter(cutoff, tail.id, tail.leaseUntil);
    const agency = rows[0].agencyId;
    if (agency && rows.every(r => r.agencyId === agency)) {
      ahead = await db.jobInstance.findFirst({ where: { ...remaining, agencyId: { not: agency } }, select, orderBy });
    }
    if (ahead) rows.splice(1, 0, ahead);
    else {
      const next = await db.jobInstance.findFirst({ where: remaining, select, orderBy });
      if (next) rows.push(next);
    }
  }

  let last = null;
  const progress = { scanned: 0, changed: 0, errors: 0 };
  for (const row of rows) {
    if (last && performance.now() - start >= BATCH_MS) break;
    try {
      if (await expireObservedLease(db, row, { background: true })) progress.changed++;
    } catch {
      // Tenant data and raw provider/DB errors do not belong in health.
      // The transaction rolled back. Revisit this row in the next round.
      progress.errors++;
    }
    progress.scanned++;
    if (row !== ahead) last = row;
  }
  const more = progress.scanned < rows.length || rows.length === PAGE_SIZE;
  return {
    ok: progress.errors === 0,
    outcome: progress.errors ? "PARTIAL" : "BATCH_COMPLETE",
    cursor: more && last ? { cutoff: cutoff.toISOString(), afterId: last.id,
      afterTime: last.leaseUntil?.toISOString() || null } : {},
    progress,
  };
}

async function recoverExpiredJobs(db) {
  // Empty turns cost a single read, without a claim or cursor write.
  const [check] = await db.$queryRawUnsafe(`SELECT EXISTS (
    SELECT 1 FROM "JobInstance" WHERE status='CLAIMED'
      AND ("leaseUntil" IS NULL OR "leaseUntil" <= statement_timestamp() AT TIME ZONE 'UTC')
  ) AS pending`);
  if (!check.pending) return { ok: true, scanned: 0, changed: 0, errors: 0 };
  const result = await runMaintenanceLane({
    db, key: KEY, generation: KEY, leaseMs: 60_000,
    work: ({ claim }) => expiryBatch(db, claim),
  });
  if (!result.acquired) return { ok: true, skipped: true, reason: result.reason };
  return { ok: result.ok, ...result.progress };
}

// Share an existing dispatch slot. Independent roots keep failures in either
// operation from suppressing the other, even on a single-connection pool.
async function runProviderWaiterAndJobExpiry({ db } = {}) {
  let retention, jobLeaseExpiry;
  try { retention = await runProviderWaiterRetention({ db }); }
  catch (error) { retention = { ok: false, reason: error.code || "PROVIDER_WAITER_RETENTION_FAILED" }; }
  try { jobLeaseExpiry = await recoverExpiredJobs(db); }
  catch (error) { jobLeaseExpiry = { ok: false, reason: error.code || "JOB_LEASE_SWEEP_FAILED", errors: 1 }; }
  let completionRecheck;
  try { completionRecheck = await require("./analytics-completion-maintenance").recoverUnverifiedCompletions(db); }
  catch { completionRecheck = { ok: false, errors: 1 }; }
  const result = { ...retention, jobLeaseExpiry, completionRecheck };
  if (retention.ok && jobLeaseExpiry.ok && completionRecheck.ok) return result;
  return { ...result, ok: false, errors: (retention.ok ? 0 : 1) + (jobLeaseExpiry.errors || 0) + (completionRecheck.errors || 0),
    reason: !retention.ok ? retention.reason : !jobLeaseExpiry.ok ? jobLeaseExpiry.reason || "JOB_LEASE_EXPIRY_PARTIAL"
      : "ANALYTICS_COMPLETION_RECHECK_PARTIAL" };
}

module.exports = { runProviderWaiterAndJobExpiry };
