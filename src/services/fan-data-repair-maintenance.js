"use strict";
const { performance } = require("node:perf_hooks");
const { runMaintenanceLane } = require("./maintenance-work-authority");
const { runDbTransaction } = require("./db-transaction-service");
const retention = require("./background-retention-service");

const LIMIT = 100;
const PAGE_BUDGET = 3500;
function datePage({ db, cursor, limit }) {
  return runDbTransaction(db, tx => require("./fan-date-repair").repairFanDatesBatch({ db: tx, cursor, limit }), {
    maxWait: 1000, timeout: 2500, lockTimeoutMs: 500, statementTimeoutMs: 1500, maxAttempts: 1,
  });
}
function retirementPage(args) {
  return require("./fan-refresh-retirement-service").repairRetiredFanRefreshBatch(args);
}

async function repairOnce({ db, runId = process.env.FAN_DATA_REPAIR_RUN || "initial",
    dates = datePage, retired = retirementPage, hasBudget = () => true }) {
  if (!/^[a-zA-Z0-9_-]{1,60}$/.test(runId)) throw new Error("INVALID_FAN_DATA_REPAIR_RUN");
  const key = "fan-data-repair:v1:" + runId;
  // Only this primary-key lookup survives completion. The authoritative claim
  // checks the same completion marker under the normal maintenance fence.
  const marker = await db.maintenanceLaneState.findUnique({ where: { key }, select: { completedAt: true } });
  if (marker?.completedAt) return { skipped: true, reason: "generation_complete" };
  if (!hasBudget()) return { skipped: true, reason: "budget" };
  return runMaintenanceLane({ db, key, generation: key, oneTime: true, leaseMs: 60_000,
    work: async ({ claim }) => {
      if (!hasBudget()) return { skipped: true, reason: "budget" };
      const cursor = { next: "dates", ...claim.cursor };
      const progress = { dates: 0, retired: 0, ...claim.progress };
      const group = cursor.next;
      const other = group === "dates" ? "retired" : "dates";
      const page = await (group === "dates" ? dates : retired)({ db, cursor: cursor[group] ?? null, limit: LIMIT });
      // Commit precedes cursor advancement. Replaying a page after process loss
      // rechecks every predicate and cannot advance a later owner's cursor.
      cursor[group] = page.cursor ?? null;
      cursor[group + "Done"] = page.done;
      cursor.next = cursor[other + "Done"] ? group : other;
      progress[group] += page.repaired ?? page.processed;
      return { cursor, progress, processed: page.processed, complete: !!(cursor.datesDone && cursor.retiredDone) };
    },
  });
}
async function runFanObservationTokenRetention({ db, maxRuntimeMs = 7000 } = {}) {
  const started = performance.now();
  const result = await retention.runFanObservationTokenRetention({ db });
  const hasBudget = () => maxRuntimeMs - (performance.now() - started) >= PAGE_BUDGET;
  if (result.skipped || !hasBudget()) return { ...result, repair: { skipped: true, reason: "budget" } };
  const repair = await repairOnce({ db, hasBudget });
  // Keep local ownership tokens and BigInt fences out of scheduler responses.
  return { ...result, repair: { processed: repair.processed || 0, complete: !!repair.complete, reason: repair.reason } };
}
module.exports = { runFanObservationTokenRetention, repairOnce };
