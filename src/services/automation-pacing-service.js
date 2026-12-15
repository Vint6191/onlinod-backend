"use strict";

const prisma = require("../prisma");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { SFS_ACTION_TYPES } = require("./sfs-constants");

const ACTIVE_WRITE_STATUSES = ["QUEUED", "RETRY_SCHEDULED", "CLAIMED", "RUNNING", "COMMITTING", "RECONCILE_REQUIRED"];
const IN_PROGRESS = new Set(["CLAIMED", "RUNNING", "COMMITTING", "RECONCILE_REQUIRED"]);
function ms(value) {
  return Number.isFinite(Number(value)) ? Math.max(0, Math.floor(Number(value))) : 0;
}
function timestamp(value) {
  if (value instanceof Date) return ms(value.getTime());
  return typeof value === "string" ? ms(Date.parse(value)) : 0;
}
function interval(settings, minimum, maximum, sampled, planning) {
  const low = ms(settings?.[minimum]);
  // A tighter control can add a wait. A retry, a read or a restart must not
  // draw again or shorten a delay that was already promised.
  if (!planning) return Math.max(low, ms(sampled));
  const high = Math.max(low, ms(settings?.[maximum]));
  if (settings?.randomJitter !== true || low === high) return low;
  return low + Math.floor(Math.random() * (high - low + 1));
}
function intervals(workspace, action, sampled, planning) {
  return {
    workspaceMs: interval(workspace, "globalWriteMinIntervalMs", "globalWriteMaxIntervalMs", sampled?.workspaceMs, planning),
    actionMs: interval(action, "minimumIntervalMs", "maximumIntervalMs", sampled?.actionMs, planning),
  };
}
function earliest(lower, globalBase, actionBase, gaps) {
  return Math.max(lower, globalBase ? globalBase + gaps.workspaceMs : 0, actionBase ? actionBase + gaps.actionMs : 0);
}
function preservePlannedWriteFloor(delivery, requested) {
  const payload = delivery?.payload;
  return new Date(Math.max(timestamp(requested), timestamp(payload?.templateNotBefore), timestamp(payload?.pacing?.notBefore)));
}
function lane(actionType) {
  // Comments and comment likes are consecutive writes in a single SFS stream.
  if (SFS_ACTION_TYPES.includes(actionType)) return { actionType: { in: SFS_ACTION_TYPES } };
  return actionType ? { actionType } : {};
}

async function latestCommittedWrite({ agencyId, creatorId, actionType = null, db = prisma }) {
  // Include the current delivery: a retry still owes the interval after its
  // previous physical attempt, even after failure or a lost response.
  return db.automationDelivery.findFirst({
    where: { agencyId, creatorId, originKind: "AUTOMATION", writeCommitAt: { not: null }, ...lane(actionType) },
    orderBy: { writeCommitAt: "desc" }, select: { writeCommitAt: true },
  });
}

async function latestPlanned({ db, scope, now, deferred, recovery }) {
  const query = {
    where: {
      ...scope, status: { in: ACTIVE_WRITE_STATUSES },
      OR: [{ actionType: { not: "DELETE_MESSAGE" } }, { notBefore: { lte: now } }],
      AND: [
        { OR: [{ actionType: { not: "SFS_UNFOLLOW_TARGET" } }, { notBefore: { lte: now } }] },
        // A pending profile read has no write slot. On re-entry the action is
        // checked against actual prior writes at both claim and commit.
        { OR: [{ status:{not:"RETRY_SCHEDULED"} },{ failureCode:null },
          { failureCode:{notIn:["FOLLOW_RELATIONSHIP_REFRESH_PENDING","FOLLOW_RELATIONSHIP_UNKNOWN"]} }] },
      ],
    },
    orderBy: [{ notBefore: "desc" }, { createdAt: "desc" }, { id: "desc" }],
    select: { id: true, actionType: true, status: true, notBefore: true, claimedAt: true, payload: true },
  };
  // Ordinary queued rows preserve FIFO spacing. A future template delay
  // reserves its own neighbourhood, not all of the time leading up to it.
  let rows = [await db.automationDelivery.findFirst(query)];
  while (rows.length) {
    for (const row of rows) {
      if (!row) return 0;
      const at = timestamp(row.notBefore);
      if (IN_PROGRESS.has(row.status)) return Math.max(at, timestamp(row.claimedAt), +now);
      const templateAt = timestamp(row.payload?.templateNotBefore);
      if (at > +now && (recovery || (templateAt > +now && templateAt > timestamp(row.payload?.plannedAt)))) {
        deferred.push({ id: row.id, at, pacing: row.payload?.pacing });
      } else return Math.max(at, timestamp(row.claimedAt));
    }
    rows = await db.automationDelivery.findMany({
      ...query, cursor: { id: rows.at(-1).id }, skip: 1, take: 64,
    });
  }
  return 0;
}

function completedWrite({ db, agencyId, creatorId, actionType, excludeId }) {
  return db.automationDelivery.findFirst({
    where: { agencyId, creatorId, originKind: "AUTOMATION", ...lane(actionType), status: "COMPLETED", finishedAt: { not: null },
      ...(excludeId ? { id: { not: excludeId } } : {}) },
    orderBy: { finishedAt: "desc" }, select: { finishedAt: true },
  });
}
async function writeState({ db, agencyId, creatorId, actionType, now, deferred, recovery }) {
  const scope = { agencyId, creatorId, originKind: "AUTOMATION", ...lane(actionType) };
  const [planned, completed, committed] = await Promise.all([
    latestPlanned({ db, scope, now, deferred, recovery }),
    completedWrite({ db, agencyId, creatorId, actionType }),
    latestCommittedWrite({ agencyId, creatorId, actionType, db }),
  ]);
  return Math.max(planned, timestamp(completed?.finishedAt), timestamp(committed?.writeCommitAt));
}

// Read each lane once per batch. Advance only after a successful INSERT.
// One-action calls use exactly the same path with an empty local batch.
async function createAutomationWriteTimeline({
  agencyId, creatorId, actionType, workspaceSettings, actionSettings, now, db = prisma, recovery = false,
}) {
  now ??= await dbAuthorityNow({ db, fallbackNow: new Date() });
  const globalDeferred = [], actionDeferred = [];
  const options = { db, agencyId, creatorId, now, recovery };
  let [globalBase, actionBase] = await Promise.all([
    writeState({ ...options, deferred: globalDeferred }),
    writeState({ ...options, actionType, deferred: actionDeferred }),
  ]);
  const reserved = new Map();
  for (const row of globalDeferred) reserved.set(row.id, row);
  for (const row of actionDeferred) reserved.set(row.id, { ...row, sameLane: true });
  const delayed = [...reserved.values()].sort((a, b) => a.at - b.at);

  function next({ pacing = {}, minAt = now, after = null } = {}) {
    const gaps = intervals(workspaceSettings, actionSettings, null, true);
    const anchor = timestamp(after);
    let at = earliest(Math.max(+now, timestamp(minAt)), Math.max(globalBase, anchor), Math.max(actionBase, anchor), gaps);
    for (const row of delayed) {
      const nextGaps = intervals(workspaceSettings, row.sameLane ? actionSettings : null, row.pacing, false);
      const beforeGap = Math.max(nextGaps.workspaceMs, row.sameLane ? nextGaps.actionMs : 0);
      if (at + beforeGap > row.at) at = earliest(at, row.at, row.sameLane ? row.at : 0, gaps);
    }
    const notBefore = new Date(at);
    Object.assign(pacing, gaps, { notBefore: notBefore.toISOString() });
    return notBefore;
  }
  function reserve(at, { templateAt, pacing } = {}) {
    if (timestamp(templateAt) > +now) {
      // Usually append. A shorter delay can fill an earlier free gap.
      let low = 0, high = delayed.length;
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (delayed[mid].at < +at) low = mid + 1;
        else high = mid;
      }
      delayed.splice(low, 0, { at: +at, sameLane: true, pacing });
    } else {
      globalBase = actionBase = +at;
    }
  }
  return { next, reserve };
}

async function nextAutomationWriteSlot(input) {
  const timeline = await createAutomationWriteTimeline(input);
  return timeline.next(input);
}

async function claimPacingRetryAt({ delivery, workspaceSettings, actionSettings, now, db = prisma }) {
  now ??= await dbAuthorityNow({ db, fallbackNow: new Date() });
  const options = { db, agencyId: delivery.agencyId, creatorId: delivery.creatorId, excludeId: delivery.id };
  const action = { ...options, actionType: delivery.actionType };
  const [completed, actionCompleted, committed, actionCommitted] = await Promise.all([
    completedWrite(options), completedWrite(action),
    latestCommittedWrite(options), latestCommittedWrite(action),
  ]);
  const globalBase = Math.max(timestamp(completed?.finishedAt), timestamp(committed?.writeCommitAt));
  const actionBase = Math.max(timestamp(actionCompleted?.finishedAt), timestamp(actionCommitted?.writeCommitAt));
  const gaps = intervals(workspaceSettings, actionSettings, delivery.payload?.pacing, false);
  const retryAt = earliest(+preservePlannedWriteFloor(delivery, now), globalBase, actionBase, gaps);
  return retryAt > +now ? new Date(retryAt) : null;
}

module.exports = {
  ACTIVE_WRITE_STATUSES,
  nextAutomationWriteSlot,
  createAutomationWriteTimeline,
  preservePlannedWriteFloor,
  claimPacingRetryAt,
  latestCommittedWrite,
};
