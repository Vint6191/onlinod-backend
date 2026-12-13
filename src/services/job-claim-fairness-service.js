"use strict";

const { createHash } = require("node:crypto");
const MAX_PRIORITY_WAIT_MS = 60_000;
const AGED = [{ nextRunAt: "asc" }, { priority: "desc" }, { id: "asc" }];
const RECENT = [{ priority: "desc" }, { nextRunAt: "asc" }, { id: "asc" }];

// Each seek predicate mirrors its ORDER BY, including the final deterministic tie
// breaker. Deleting a cursor row's job or changing its priority needs no lookup.
function beyond(position, aged) {
  const { nextRunAt, priority, id } = position;
  const tail = { priority, nextRunAt, id: { gt: id } };
  return { OR: aged
    ? [{ nextRunAt: { gt: nextRunAt } }, { nextRunAt, priority: { lt: priority } }, tail]
    : [{ priority: { lt: priority } }, { priority, nextRunAt: { gt: nextRunAt } }, tail] };
}

async function selectClaimCandidate({ db, where, now, position = null, select }) {
  const cutoff = new Date(+now - MAX_PRIORITY_WAIT_MS);
  const inRecent = position && position.nextRunAt > cutoff;
  if (!inRecent) {
    const terms = [where, { nextRunAt: { lte: cutoff } }];
    if (position) terms.push(beyond(position, true));
    const aged = await db.jobInstance.findFirst({ where: { AND: terms }, orderBy: AGED, select });
    if (aged) return aged;
  }
  const terms = [where, { nextRunAt: { gt: cutoff } }];
  if (inRecent) terms.push(beyond(position, false));
  return db.jobInstance.findFirst({ where: { AND: terms }, orderBy: RECENT, select });
}

// Only selection is frozen. Permissions, pause, access, lease, capacity and
// revision are revalidated by claimJob on the current row at mutation time.
async function openClaimScan({ db, agencyId, deviceId, userId, accessEpoch, dialogDiscoveryOnly,
  allowedJobKeys, capabilities, now }) {
  const mode = dialogDiscoveryOnly ? "discovery" : "general";
  const scope = createHash("sha256").update(JSON.stringify([userId, accessEpoch, [...allowedJobKeys].sort(),
    Object.keys(capabilities || {}).filter(k => capabilities[k] === true).sort()])).digest("hex");
  const key = [agencyId, deviceId, mode];
  const sql = typeof db.$queryRawUnsafe === "function" && typeof db.$executeRawUnsafe === "function";
  const [saved] = sql ? await db.$queryRawUnsafe(`
    SELECT "revision", "progress" FROM "JobClaimScanCursor"
    WHERE "agencyId"=$1 AND "deviceId"=$2 AND "mode"=$3`, ...key) : [];
  const page = saved?.progress;
  const boundary = new Date(page?.asOf);
  let resumed = page?.scope === scope && boundary <= now && typeof page?.id === "string"
    && Number.isInteger(page.priority) && Number.isFinite(Date.parse(page.nextRunAt));
  let asOf = resumed ? boundary : now;
  let position = resumed ? { id: page.id, nextRunAt: new Date(page.nextRunAt), priority: page.priority } : null;
  const seen = [];
  const waits = new Map();
  function wait(reason, retryAt) {
    const next = retryAt && new Date(retryAt);
    if (!waits.has(reason)) waits.set(reason, null);
    if (next > now && (!waits.get(reason) || next < waits.get(reason))) waits.set(reason, next);
  }

  function read(where, select) {
    // The device's busy set is a live eligibility filter, never part of the cursor.
    return selectClaimCandidate({ db, where: { ...where, agencyId, createdAt: { lte: asOf },
      nextRunAt: { lte: asOf } }, now: asOf, position, select });
  }
  async function next(where) {
    let row = await read(where);
    if (!row && resumed) {
      // Exhaustion wraps once in the same poll. Recheck earlier, newly eligible
      // and newly created work without re-examining this request's rejected tail.
      resumed = false;
      asOf = now;
      position = null;
      row = await read(where);
    }
    if (row) {
      seen.push(row.id);
      position = { id: row.id, nextRunAt: row.nextRunAt, priority: row.priority };
    }
    return row;
  }
  async function advance(where) {
    if (!sql || !position) return false;
    const hasMore = !!(await read(where, { id: true }));
    // No cursor creation on empty polls, successful claims or short scans.
    // A resumed page ending exactly at the budget must also advance, otherwise
    // the same tail could consume every later request, hiding the new round.
    if (!hasMore && !resumed) return false;
    const progress = JSON.stringify({ scope, asOf, ...position });
    if (saved) {
      await db.$executeRawUnsafe(`
        UPDATE "JobClaimScanCursor" SET "progress" = $4::jsonb, "revision" = "revision"+1
         WHERE "agencyId"=$1 AND "deviceId"=$2 AND "mode"=$3 AND "revision"=$5`,
      ...key, progress, saved.revision);
    } else {
      await db.$executeRawUnsafe(`
        INSERT INTO "JobClaimScanCursor" ("agencyId","deviceId","mode","progress")
        VALUES ($1,$2,$3,$4::jsonb) ON CONFLICT DO NOTHING`, ...key, progress);
    }
    return hasMore;
  }
  async function finish({ remainingWhere, rejectedFinancialClaims, initialStageBlocked }) {
    if (rejectedFinancialClaims) wait("invalid-financial-command");
    if (initialStageBlocked) wait("initial-stage-wait");
    const hasMore = remainingWhere ? await advance(remainingWhere) : false;
    if (!waits.size && hasMore) wait("race-lost");
    const reasons = [...waits.keys()];
    const reason = reasons[0] || "no-work";
    const retryAt = waits.get(reason);
    return { job: null, reason, reasons, hasMore,
      ...(retryAt ? { retryAt: retryAt.toISOString() } : {}),
      ...(rejectedFinancialClaims ? { rejectedFinancialClaims } : {}) };
  }
  return { next, wait, finish, seen };
}

module.exports = { selectClaimCandidate, MAX_PRIORITY_WAIT_MS, openClaimScan };
