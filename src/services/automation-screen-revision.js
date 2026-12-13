"use strict";

// A click is scoped to its read, not to the most recent command issued for
// another row in the same family. Hash scalar values, never Date objects.
const { digest } = require("./team-command-contract");
const { safeRetryPage, retryConflict } = require("./automation-safe-retry");
const { retryWindow } = require("./automation-operation-results");
const { lockAutomationWriteCommitFence } = require("./automation-write-commit-fence-service");
const { SFS_DISCOVERY_JOB_KEY } = require("./sfs-constants");
const { LIKES_DISCOVERY_JOB_KEY } = require("./likes-constants");
const stamp = value => value == null ? null : new Date(value).toISOString();
const observed = (family, creatorId, native) => ({
  revision: digest([family, creatorId, native]), native, window: null,
});

const deliveryFields = {
  id: true, status: true, leaseRevision: true, generation: true,
  writeCommitRevision: true, updatedAt: true,
};
function deliveryNative(row) {
  return row && {
    id: row.id, status: row.status, leaseRevision: row.leaseRevision, generation: row.generation,
    writeCommitRevision: row.writeCommitRevision, updatedAt: stamp(row.updatedAt),
  };
}
function deliveryScreen(creatorId, row) {
  return observed("automation_delivery", creatorId, row ? [deliveryNative(row)] : []);
}
const candidates = {
  follow_back: ["FollowBackCandidate", "fanId"],
  follow: ["FollowAutomationCandidate", "fanId"],
  likes: ["AutomationContentCandidate", "id"],
  sfs: ["SfsTargetCandidate", "id"],
};
function candidateScreen(creatorId, moduleKey, row, owner) {
  const likes = moduleKey === "likes";
  return observed("automation_candidate", creatorId, row ? {
    moduleKey, id: row.id, updatedAt: stamp(row.updatedAt),
    state: (likes && require("./like-decision").manualLikeDecision(row)) || row.state,
    generation: row.generation, latestDeliveryId: row.latestDeliveryId,
    owner: deliveryNative(owner) || null,
    ...(likes ? { decisionRevision: row.decisionRevision ?? 0, manualDecision: row.manualDecision ?? null } : {}),
  } : null);
}

async function retryScreen(db, agencyId, creatorId, input, userId) {
  // Keep NOD_258's exact page, including unmodified rejected rows, exclusions
  // and the committed family version. A preview cannot advance this cursor.
  const family = "automation_delivery";
  const id = "operation_" + digest([agencyId, creatorId, family]);
  const state = await db.operationalControlState.findUnique({ where: { id } });
  const window = await retryWindow(db, agencyId, creatorId, input, userId);
  const native = await safeRetryPage(db, agencyId, creatorId, window.input);
  return { revision: digest([family, creatorId, state?.revision || 0, native, ...(input.cursor ? [input.cursor] : [])]), native, window };
}
async function readRetryPage(db, agencyId, creatorId, moduleKey, cursor, userId) {
  try {
    const page = await retryScreen(db, agencyId, creatorId, { moduleKey, cursor, limit:100 }, userId);
    return { revision: page.revision, count: page.native.length, cursor: cursor || null };
  } catch (e) {
    // Do not make the queue unreadable if this continuation was already used.
    // Never silently restart the series or allow a stale cursor to branch.
    if (cursor && e?.code === "OPERATION_VERSION_CONFLICT")
      return { cursor, code: e.code, revision: null, count: 0 };
    throw e;
  }
}

const discoveryCount = value => Number.isSafeInteger(value) && value >= 0 ? value : 0;
function confirmedDiscovery(job) {
  const raw = job?.result?.coverage;
  if (!raw || !["PARTIAL", "DONE", "FAILED"].includes(job.status)) return null;
  return {
    total: discoveryCount(raw.total), confirmed: discoveryCount(raw.confirmed),
    partial: discoveryCount(raw.partial), failed: discoveryCount(raw.failed),
    retryAt: raw.retryAt && Number.isFinite(Date.parse(raw.retryAt)) ? stamp(raw.retryAt) : null,
    reason: /^[a-zA-Z_0-9]{1,80}$/.test(raw.reason || "") ? raw.reason : null,
  };
}

async function discoveryJob(db, agencyId, creatorId, operation) {
  // A target scan belongs to a running SFS episode, never to the directory
  // search. One cannot mask the other's failed coverage or authorize its retry.
  const sfs = operation === "sfs_discover";
  const where = { agencyId, creatorId, jobKey: sfs ? SFS_DISCOVERY_JOB_KEY : LIKES_DISCOVERY_JOB_KEY };
  const latest = await db.jobInstance.findFirst({
    where, orderBy: [{ createdAt:"desc" }, {id:"desc"}],
    select: { id:true, jobKey:true, status:true, progress:true, lastError:true, createdAt:true, completedAt:true,
      updatedAt:true, params:true, result:true },
  });
  if (!latest) return null;
  const { params, result, ...view } = latest;
  const runId = params?.discoveryRunId;
  const coverage = confirmedDiscovery(latest);
  // Keep the displayed part's execution status intact. Do not lose the
  // incomplete outcome of another part in this exact search. Never use the
  // number of jobs as proof of the number of fetched targets.
  let otherIncomplete = null;
  if (!sfs && runId && params.batchCount > 1) {
    const jobs = await db.jobInstance.findMany({
      where: { ...where, params: { path: ["discoveryRunId"], equals: runId },
        status: {in:["PARTIAL","FAILED"]}, id:{not:latest.id} },
      select: { id:true, result:true, status:true, updatedAt:true },
      orderBy: {id:"asc"}, take:Math.min(500,params.batchCount),
    });
    const parts = jobs.filter(j => j.id !== latest.id).map(j => ({id:j.id, status:j.status, updatedAt:stamp(j.updatedAt), coverage:confirmedDiscovery(j)}));
    if (parts.length) {
      const sum = key => parts.reduce((n,part) => n + (part.coverage?.[key] || 0), 0);
      const deadlines = parts.map(part => part.coverage?.retryAt).filter(Boolean).sort();
      otherIncomplete = { confirmed:sum("confirmed"), total:sum("total"), failed:sum("failed"),
        partial:sum("partial"), retryAt:deadlines[0] || null, revision:digest(parts) };
    }
  }
  return { ...view, coverage, otherIncomplete };
}
function discoveryScreen(creatorId, operation, job) {
  return observed("automation_plan", creatorId, {
    operation, jobId: job?.id ?? null, status: job?.status ?? null, updatedAt: stamp(job?.updatedAt),
    ...(job?.coverage ? { coverage: digest(job.coverage) } : {}),
    ...(job?.otherIncomplete ? { incomplete:job.otherIncomplete.revision } : {}),
  });
}
function publication(state) {
  return { runId: state?.currentRunId || null, generation: state?.publishedGeneration ?? 0 };
}
function subscriberScreen(creatorId, state, run, job) {
  return observed("subscriber", creatorId, {
    ...publication(state), status: state?.status || null, publicationGeneration: state?.publicationGeneration || 0,
    latestRunId: run?.id || null, latestRunStatus: run?.status || null, runUpdatedAt: stamp(run?.updatedAt),
    jobId: job?.id || null, jobStatus: job?.status || null, jobUpdatedAt: stamp(job?.updatedAt),
  });
}
function hiddenScreen(creatorId, state, fanId, status, updatedAt) {
  return observed("hidden", creatorId, { ...publication(state), fanId,
    status: ["ignored","blocked"].includes(status) ? status : "active", updatedAt: stamp(updatedAt) });
}
function bumpsScreen(creatorId, state) {
  return observed("automation_plan", creatorId, { operation:"bumps", ...publication(state) });
}

async function observeAutomationScreen(db, agencyId, creatorId, p, userId, {lock=false}={}) {
  const {family, operation, input} = p;
  if (family === "automation_delivery") {
    if (operation === "retry_safe") return retryScreen(db, agencyId, creatorId, input, userId);
    // apply() already holds this row FOR UPDATE.
    const rows = await db.automationDelivery.findMany({
      where:{agencyId, creatorId, originKind:"AUTOMATION", id:input.deliveryId}, take:1, select:deliveryFields,
    });
    return deliveryScreen(creatorId, rows[0]);
  }
  if (family === "automation_candidate") {
    const [table, key] = candidates[input.module];
    if (lock) {
      await lockAutomationWriteCommitFence({db, agencyId, creatorId});
      // Identifier pair is selected only from the fixed registry above.
      await db.$queryRawUnsafe(
        `SELECT id FROM "${table}" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "${key}"=$3 FOR UPDATE`,
        agencyId, creatorId, input.candidateId,
      );
    }
    const model = table[0].toLowerCase()+table.slice(1);
    const row = await db[model].findFirst({ where:{agencyId,creatorId,[key]:input.candidateId} });
    const owner = row?.latestDeliveryId && await db.automationDelivery.findFirst({
      where:{agencyId, creatorId, originKind:"AUTOMATION", moduleKey:input.module, id:row.latestDeliveryId}, select:deliveryFields,
    });
    return candidateScreen(creatorId, input.module, row, owner);
  }
  if (family === "automation_plan" && ["likes_discover","sfs_discover"].includes(operation)) {
    if (lock) await lockAutomationWriteCommitFence({db, agencyId, creatorId});
    return discoveryScreen(creatorId, operation, await discoveryJob(db, agencyId, creatorId, operation));
  }
  const bumps = family === "automation_plan" && operation === "bumps" && input.source === "hidden_online";
  if (family !== "subscriber" && family !== "hidden" && !bumps) return null;
  const subscriber = require("./subscriber-directory-service");
  if (lock) {
    await lockAutomationWriteCommitFence({db, agencyId, creatorId});
    await subscriber.lockSubscriberPublicationCreator(db, agencyId, creatorId);
  }
  const state = await db.subscriberDirectoryState.findFirst({ where:{agencyId,creatorId} });
  if (family === "subscriber") {
    const [active, latest, job] = await subscriber.readSubscriberJobs(db, agencyId, creatorId);
    return subscriberScreen(creatorId, state, active || latest, job);
  }
  if (family === "hidden") {
    const row = await db.hiddenOnlineUser.findUnique({ where:{creatorId_fanId:{creatorId,fanId:input.fanId}},
      select:{status:true,updatedAt:true} });
    return hiddenScreen(creatorId, state, input.fanId, row?.status, row?.updatedAt);
  }
  // The publication alone cannot detect overrides inside the same run.
  // Bind each selected fan to the row fetched by this operator, in input order.
  const ids = input.fanIds || [];
  const expected = input.expectedHidden;
  if (!ids.length || new Set(ids).size !== ids.length || expected?.length !== ids.length) throw retryConflict();
  const overrides = await db.hiddenOnlineUser.findMany({ where:{agencyId,creatorId,fanId:{in:ids}},
    select:{fanId:true,status:true,updatedAt:true} });
  const byFan = new Map(overrides.map(row=>[row.fanId,row]));
  for (const [i,fanId] of ids.entries()) {
    const row = byFan.get(fanId);
    const current = hiddenScreen(creatorId, state, fanId, row?.status, row?.updatedAt);
    if (expected[i]?.fanId !== fanId || expected[i].revision !== current.revision) {
      throw Object.assign(retryConflict(), { currentState:current.native });
    }
  }
  return bumpsScreen(creatorId, state);
}

module.exports = {
  observeAutomationScreen, deliveryScreen, candidateScreen, readRetryPage,
  discoveryScreen, discoveryJob, subscriberScreen, hiddenScreen, bumpsScreen,
};
