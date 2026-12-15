"use strict";
const { operationReference, isDiscovery } = require("./automation-operation-results");
const { digest } = require("./team-command-contract");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { canUsePermission } = require("./team-access-control");
const { permissions } = require("./operational-command-contract");
const fail = (code, message, status = 409) => Object.assign(new Error(message), { code, status });
const stateId = (agencyId, creatorId, family) => "operation_" + digest([agencyId, creatorId, family]);
const candidateModels = {
  follow_back: "followBackCandidate",
  follow: "followAutomationCandidate",
  likes: "automationContentCandidate",
  sfs: "sfsTargetCandidate",
};
async function candidate(db, agencyId, creatorId, p) {
  return db[candidateModels[p.input.module]].findFirst({
    where: {
      agencyId,
      creatorId,
      ...(["follow_back", "follow"].includes(p.input.module)
        ? { fanId: p.input.candidateId }
        : { id: p.input.candidateId }),
    },
  });
}
function operationViewRevision(family, creatorId, identity) {
  return digest([family, creatorId, 0, identity]);
}
function versionConflict(family, observed) {
  // Return only public coordinates. The normal read route refreshes the full
  // authorized view. Never reflect parameters, continuation, tokens or payloads.
  const coordinates = row => Object.fromEntries(
    ["id", "jobId", "runId", "currentRunId", "generation", "decisionRevision", "leaseRevision",
      "status", "state", "latestRunId", "latestRunStatus", "jobStatus", "latestDeliveryId", "writeCommitRevision", "enabled"].filter(k =>
        ["string", "boolean", "number"].includes(typeof row?.[k])).map(k => [k, row[k]]));
  const rows = Array.isArray(observed.native) ? observed.native : [observed.native];
  return Object.assign(fail("OPERATION_VERSION_CONFLICT", "Данные изменились. Проверьте обновлённое состояние и повторите действие."), {
    currentState: { family, revision: observed.revision, rows: rows.filter(Boolean).map(coordinates) },
  });
}

function campaignRepair(p) {
  return p.family === "campaign" && p.operation === "start" && p.input.intent === "repair";
}

// Restrict the decision to the displayed coordinates. Current eligibility
// is rechecked per row under lock. A new failure is outside this decision.
function repairPageRevision(agencyId, creatorId, targets) {
  return digest(["campaign.repair.v1", agencyId, creatorId, targets.map(t => [t.requirementId, t.revision])]);
}

async function campaignView(db, agencyId, creatorId, sourceRevision, pin = false) {
  const { readRepairSnapshot } = require("./campaign-refresh-status-service");
  const page = await readRepairSnapshot(db, agencyId, creatorId, pin);
  const repairRevision = repairPageRevision(agencyId, creatorId, page.repairTargets);
  // Old clients echo only operationRevision. A page from before deployment
  // lacks this binding and cannot release quarantine even at equal counts.
  const operationRevision = digest(["campaign.view.v1", sourceRevision, repairRevision, page.repairCompositionRevision]);
  return { ...page, sourceRevision, repairRevision, operationRevision };
}

// Bind a response to the same control state on both sides of the read.
// Under repeatable read these observations see the caller's single snapshot.
async function withOperationView(db, agencyId, creatorId, family, read) {
  const families = Array.isArray(family) ? family : [family];
  const revisions = () => Promise.all(families.map(name =>
    observeOperation(db, agencyId, creatorId, { family: name, input: {} })));
  let before = await revisions();
  for (let attempt = 0; ; attempt++) {
    const data = await read();
    const after = await revisions();
    const changed = after.findIndex((item, i) => item.revision !== before[i].revision);
    if (changed < 0 && family === "campaign")
      return { ...data, ...await campaignView(db, agencyId, creatorId, before[0].revision) };
    if (changed < 0) return { ...data, ...Object.fromEntries(families.map((name, i) => [
      Array.isArray(family) ? name + "OperationRevision" : "operationRevision", before[i].revision,
    ])) };
    if (attempt) throw versionConflict(families[changed], after[changed]);
    before = after;
  }
}
async function observeOperation(db, agencyId, creatorId, p, userId, options = {}) {
  if (p.family === "campaign" && options.lock) {
    await require("./campaign-transaction-lock-service").acquireCampaignTransactionLock(db, creatorId);
    if (campaignRepair(p) && p.input.repairTargets) {
      const repairTargets = p.input.repairTargets;
      return { revision: repairPageRevision(agencyId, creatorId, repairTargets), repairTargets };
    }
  }
  if (p.family === "vault") {
    const { lockCatalog, catalogIdentity } = require("./vault-catalog-authority");
    if (options.lock) await lockCatalog(db, { agencyId, creatorId });
    const native = await catalogIdentity(db, { agencyId, creatorId });
    return { revision: operationViewRevision(p.family, creatorId, native), native };
  }
  if (["automation_candidate","automation_delivery","automation_plan","subscriber","hidden"].includes(p.family)) {
    const screen = await require("./automation-screen-revision").observeAutomationScreen(
      db, agencyId, creatorId, p, userId, options);
    if (screen) return screen;
  }
  const state = await db.operationalControlState.findUnique({ where: { id: stateId(agencyId, creatorId, p.family) } });
  let native = null, window = null;
  if (p.family === "dialog_module") {
    native = await db.moduleSetting.findUnique({
      where: { agencyId_moduleKey: { agencyId, moduleKey: "dialog_intelligence" } },
      select: { updatedAt: true, enabled: true },
    });
    if (native) native = { ...native, updatedAt: native.updatedAt?.toISOString() };
  } else if (p.family === "dialog") {
    const plan = await db.dialogScanRun.findFirst({
      where: { agencyId, creatorId, dialogId: "__dialog_discovery__" },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    native = plan
      ? {
          id: plan.id,
          generation: plan.generation,
          status: plan.status,
          control: plan.continuation?.historyControl || null,
        }
      : null;
  } else if (p.family === "dialog_single") {
    native = await db.dialogScanRun.findFirst({
      where: { agencyId, creatorId, dialogId: p.input.dialogId },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, status: true, generation: true },
    });
  } else if (["notification", "financial", "campaign", "traffic_refresh", "analytics_refresh"].includes(p.family)) {
    const latest = jobKey => db.jobInstance.findFirst({
      where: { agencyId, creatorId, jobKey },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { id: true, status: true, leaseRevision: true },
    });
    const keys = { notification: "catchup_notifications_scan", financial: "financial_transactions_scan",
      campaign: "fetch_campaigns", traffic_refresh: "fetch_campaigns" };
    if (p.family === "analytics_refresh") {
      native = await Promise.all([latest(keys.notification), latest(keys.financial), latest(keys.campaign),
        db.subscriberDirectoryState.findFirst({ where: { agencyId, creatorId }, select: { currentRunId: true } })]);
    } else native = await latest(keys[p.family]);
  }
  const revision = digest([p.family, creatorId, state?.revision || 0, native, ...(p.input.cursor ? [p.input.cursor] : [])]);
  if (p.family === "campaign" && options.lock && (campaignRepair(p) || revision !== p.expectedRevision)) {
    const legacy = await campaignView(db, agencyId, creatorId, revision, campaignRepair(p));
    // Source controls accept the legacy screen on an exact match. On
    // mismatch return the actual source version expected by START/STOP.
    if (!campaignRepair(p) && legacy.operationRevision !== p.expectedRevision)
      return { revision, native, window };
    if (campaignRepair(p) && !legacy.repairTargets.length)
      throw versionConflict(p.family, { revision: legacy.operationRevision, native });
    return { revision: legacy.operationRevision, native, repairTargets: campaignRepair(p) ? legacy.repairTargets : undefined };
  }
  return { revision, native, window };
}

async function snapshot(db, agencyId, creatorId, p, userId) {
  if (campaignRepair(p)) throw versionConflict(p.family, { revision: null });
  return (await observeOperation(db, agencyId, creatorId, p, userId)).revision;
}
async function authorizeExtra(db, member, p) {
  for (const key of permissions(p))
    if (!(await canUsePermission({ db, member, key })))
      throw fail("MANAGEMENT_PERMISSION_REVOKED", "Current permission is required", 403);
}
function compact(value, depth = 0, discovery = false) {
  if (value === null || typeof value === "boolean" || typeof value === "number") return value;
  if (typeof value === "string") return value.length <= 180 ? value : undefined;
  if (!value || typeof value !== "object" || depth > 2) return undefined;
  const allowed = new Set([
    "id",
    "jobId",
    "runId",
    "created",
    "reason",
    "action",
    "status",
    "generation",
    "resumed",
    "paused",
    "canceled",
    "cancelled",
    "pausedRuns",
    "pausedJobs",
    "pausedStates",
    "resumedStates",
    "canceledJobs",
    "resetStates",
    "normalized",
    "requested",
    "retried",
    "resolved",
    "skipped",
    "fan_daily_limit",
    "daily_limit",
    "duplicate",
    "requiresQueueRetry",
    "deliveryId",
    "forceChildFull",
    "summary",
    "createdCount",
    "queued",
    "existing",
    "eligible",
    "total",
    "run",
    "job",
    "jobs",
    "results",
    "deferred",
    "planned",
    "notReady",
    "blocked",
    "skippedCount",
    "count",
    "dueDays",
    "windows",
    "reused",
    "rangeKey",
    "subscriberJobId",
    "fanId",
  ]);
  const result = {};
  if (discovery && depth === 0 && (typeof value.retryAt === "string" || value.retryAt instanceof Date)) {
    const retryAt = new Date(value.retryAt);
    if (Number.isFinite(retryAt.getTime())) result.retryAt = retryAt.toISOString();
  }
  for (const [k, v] of Object.entries(value))
    if (allowed.has(k)) {
      const clean = compact(v, depth + 1);
      if (clean !== undefined) result[k] = clean;
    }
  return result;
}
function repairReceipt(value, size) {
  const { examined, accepted, rejected, alreadyInProgress, remaining, hasMore, reasons, examples } = value;
  const counts = [examined, accepted, rejected, alreadyInProgress, remaining, ...Object.values(reasons)];
  const allowed = ["stale", "not_failed", "in_progress"];
  if (counts.some(n => !Number.isSafeInteger(n) || n < 0)
      || examined !== size || examined !== accepted + rejected + alreadyInProgress
      || hasMore !== (remaining > 0) || Object.keys(reasons).some(k => !allowed.includes(k))
      || (reasons.in_progress ?? 0) < alreadyInProgress
      || Object.values(reasons).reduce((sum, n) => sum + n, 0) !== rejected + alreadyInProgress
      || !Array.isArray(examples) || examples.length > 5 || examples.some(x => !allowed.includes(x.reason) || !reasons[x.reason]))
    throw new Error("CAMPAIGN_REPAIR_RECEIPT_INVALID");
  return { examined, accepted, rejected, alreadyInProgress, remaining, hasMore, reasons,
    examples: examples.map(({ requirementId, reason }) => ({ requirementId, reason })) };
}
async function apply(db, agencyId, creatorId, userId, member, p, commandId) {
  await authorizeExtra(db, member, p);
  if (p.family === "automation_delivery" && p.operation !== "retry_safe") {
    await db.$queryRawUnsafe(
      'SELECT id FROM "AutomationDelivery" WHERE "agencyId"=$1 AND "creatorId"=$2 AND id=$3 FOR UPDATE',
      agencyId, creatorId, p.input.deliveryId,
    );
  }
  let observed;
  try {
    observed = await observeOperation(db, agencyId, creatorId, p, userId, { lock: true });
    return await applyObserved(db, agencyId, creatorId, userId, p, commandId, observed);
  } catch (error) {
    if (error?.code !== "OPERATION_VERSION_CONFLICT" || error.currentState?.family) throw error;
    // A spent cursor has no valid successor. Never substitute the first page,
    // nor leak internal receipt fields through an error response.
    if (error.currentState) throw versionConflict(p.family, { revision: null, native: error.currentState });
    if (observed) throw versionConflict(p.family, observed);
    throw versionConflict(p.family, { revision: null, native: { status: p.input.cursor ? "CURSOR_INVALID" : "REFRESH_REQUIRED" } });
  }
}
async function applyObserved(db, agencyId, creatorId, userId, p, commandId, observed) {
  if (observed.revision !== p.expectedRevision)
    throw versionConflict(p.family, observed);
  const now = await dbAuthorityNow({ db }),
    common = { db, agencyId, creatorId, userId },
    input = p.input;
  let value;
  if (p.family === "dialog_module")
    value = await require("./dialog-module-control-service").configure({ db, agencyId, ...input });
  else if (p.family === "traffic_refresh")
    value = await require("./traffic-service").scheduleTrafficRefresh({ ...common, ...input });
  else if (p.family === "dialog_single") {
    if (p.operation === "start") {
      value = await require("./dialog-intelligence-service").scheduleDialogScanTx(db, {
        agencyId,
        creatorId,
        userId,
        ...input,
        allowTerminalRetry: true,
      });
      if (value.job) require("./job-planning-repository").publishPlannedJobAvailable(value.job);
    } else value = await require("./dialog-scan-control-service").cancelDialogRun({ ...common, ...input });
  } else if (["notification", "financial", "campaign"].includes(p.family)) {
    const spec = {
      notification: ["notification", "Notification"],
      financial: ["financial-transaction", "FinancialTransaction"],
      campaign: ["campaign", "Campaign"],
    }[p.family];
    const owner = require(`./${spec[0]}-scan-control-service`);
    const creator = await db.creatorAccount.findUnique({ where: { id: creatorId } });
    value = await owner[`${p.operation === "start" ? "start" : "stop"}Manual${spec[1]}Scan`]({
      db,
      creator,
      creatorId,
      requestedByUserId: userId,
      now,
      ...input,
      ...(campaignRepair(p) ? { repairTargets: observed.repairTargets } : {}),
    });
  } else if (p.family === "vault") {
    const owner = require("./vault-unsorted-service");
    const methods = {
      start: "scheduleVaultUnsortedScan",
      pause: "pauseVaultUnsortedScan",
      resume: "resumeVaultUnsortedScan",
      cancel: "cancelVaultUnsortedScan",
    };
    value = await owner[methods[p.operation]]({ ...common, ...input });
  } else if (p.family === "dialog") {
    const owner = require("./dialog-intelligence-service"),
      controls = require("./dialog-scan-control-service");
    if (["start", "resume"].includes(p.operation) && !(await owner.moduleControl(db, agencyId)).enabled)
      throw fail("DIALOG_MODULE_DISABLED", "Enable Dialog Intelligence before starting scans");
    if (p.operation === "start") {
      const childMode = input.mode === "full" ? "initial" : input.mode || "incremental";
      value = await owner.restartCreatorDialogPlanTx(db, {
        agencyId,
        creatorId,
        userId,
        ...input,
        allowTerminalRetry: true,
        childMode,
        forceChildFull: input.mode === "full",
        source: input.source || "manual_creator_scan",
        generation: null,
        pageLimit: input.pageLimit || 50,
        overlapPages: input.overlapPages ?? 2,
        maxPages: input.maxPages ?? (childMode === "initial" ? 5000 : 1000),
        priority: input.priority ?? 70,
      });
      if (value.job) require("./job-planning-repository").publishPlannedJobAvailable(value.job);
    } else
      value = await controls[
        { pause: "pauseCreatorRuns", resume: "resumeCreatorRuns", cancel: "cancelCreatorRuns" }[p.operation]
      ]({ ...common, reason: input.reason || "changed by user" });
  } else if (p.family === "subscriber")
    value = await require("./subscriber-directory-service").scheduleSubscriberScan({
      ...common,
      ...input,
      manual: input.manual !== false,
      priority: 80,
    });
  else if (p.family === "hidden")
    value = await require("./subscriber-directory-service").setHiddenOnlineStatus({ ...common, ...input });
  else if (p.family === "automation_candidate") {
    const row = await candidate(db, agencyId, creatorId, p);
    if (!row) throw fail("candidate_not_found", "Candidate not found", 404);
    if ((input.expectedGeneration != null && input.expectedGeneration !== row.generation) ||
        (input.expectedDeliveryId && input.expectedDeliveryId !== row.latestDeliveryId)) throw versionConflict(p.family, observed);
    const i = {
      ...common,
      actorUserId: userId,
      fanId: input.candidateId,
      candidateId: input.candidateId,
      action: input.action,
      priority: 100,
      manual: true,
      source: "manual_candidate",
    };
    if (input.action === "retry" && !row.latestDeliveryId)
      throw fail("DELIVERY_NOT_FOUND", "Candidate has no delivery to retry", 404);
    if (input.action === "retry" && row.latestDeliveryId)
      value = await require("./automation-action-delivery-service").retryActionDelivery({
        ...i,
        deliveryId: row.latestDeliveryId,
      });
    else if (input.module === "follow_back")
      value =
        await require("./follow-back-service")[input.action === "follow" ? "planFollowBack" : "setCandidateState"](i);
    else if (input.module === "follow")
      value =
        await require("./follow-automation-service")[
          input.action === "refollow" ? "planFollowAutomation" : "setFollowAutomationCandidateState"
        ](i);
    else if (input.module === "likes")
      value = await require("./likes-service")[input.action === "like" ? "planLikes" : "setLikeCandidateState"]({
        ...i,
        candidateIds: [row.id],
      });
    else value = await require("./sfs-service").setSfsCandidateState(i);
  } else if (p.family === "automation_delivery") {
    const owner = require("./automation-action-delivery-service");
    if (p.operation === "retry_safe") {
      // Apply the exact page covered by the version above. Never fill a hole
      // with a different delivery, even when both have a retryable failure.
      value = await require("./automation-retry-batch").executeRetryBatch({
        db, agencyId, creatorId, actorUserId: userId, rows: observed.native, input: observed.window.input,
      });
    } else {
      const row = await db.automationDelivery.findFirst({
        where: { agencyId, creatorId, id: input.deliveryId, originKind: "AUTOMATION" },
      });
      if (!row) throw fail("DELIVERY_NOT_FOUND", "Delivery not found", 404);
      const terminalCancel = p.operation === "cancel" && !require("./unfollow-relationship-recovery").mayClose(row) && ["COMPLETED","SKIPPED","FAILED","CANCELED"].includes(row.status);
      if (!terminalCancel && ((input.expectedLeaseRevision != null && row.leaseRevision !== input.expectedLeaseRevision) ||
          (input.expectedGeneration != null && row.generation !== input.expectedGeneration))) throw versionConflict(p.family, observed);
      value = await owner[
        { retry: "retryActionDelivery", cancel: "cancelActionDelivery", release: "releaseClaimByAdmin" }[p.operation]
      ]({ ...common, actorUserId: userId, ...input });
    }
  } else if (p.family === "automation_plan") {
    const map = {
      follow_back: ["follow-back-service", "planFollowBack"],
      follow: ["follow-automation-service", "planFollowAutomation"],
      bumps: ["bump-service", "planBumps"],
      bumps_auto: ["bump-service", "planConfiguredBumpsNow"],
      bump_replies: ["bump-service", "triggerPendingReplyScan"],
      likes: ["likes-service", "planLikes"],
      likes_discover: ["likes-service", "scheduleLikesDiscovery"],
      sfs: ["sfs-service", "planSfsTargets"],
      sfs_discover: ["sfs-service", "scheduleSfsDiscovery"],
    };
    const [file, method] = map[p.operation];
    // Current-fan refresh is part of the same durable transaction, not a post-commit gap.
    const scheduleFanRefresh = (arg) =>
      require("./fan-data-authority-service").scheduleFanDataPointRefresh({ ...arg, db });
    value = await require("./" + file)[method]({
      ...common,
      ...input,
      scheduleFanRefresh,
      priority: 100,
      manual: true,
    });
  } else if (p.family === "analytics_refresh") {
    const { earnings, subscribers } = await require("./creator-analytics-sync-orchestrator").refreshCreatorAnalytics({
      db, agencyId, creatorId, requestedByUserId: userId, rangeKey: input.rangeKey, now,
    });
    value = { rangeKey: earnings.rangeKey, subscriberJobId: subscribers.job?.id || subscribers.run?.jobId || null };
  }
  if (value?.ok === false) {
    const reason = p.family === "automation_candidate" && typeof value.reason === "string" &&
      /^[a-z][a-z0-9_]{0,39}$/.test(value.reason) ? value.reason : "OPERATION_REJECTED";
    throw fail(value.code || reason, value.error || "Operation could not be applied");
  }
  // A repair is not a collector start. Preserve the source control revision.
  const controlFamily = campaignRepair(p) ? "campaign_repair" : p.family;
  const state = await db.operationalControlState.upsert({
    where: { id: stateId(agencyId, creatorId, controlFamily) },
    create: {
      id: stateId(agencyId, creatorId, controlFamily),
      agencyId,
      creatorId,
      family: controlFamily,
      lastOperation: p.operation,
      revision: 1,
    },
    update: { lastOperation: p.operation, revision: { increment: 1 } },
  });
  const outcome = {
    ok: true,
    creatorId,
    family: p.family,
    operation: p.operation,
    committedControlRevision: state.revision,
  };
  if (p.family === "automation_delivery" || p.family === "automation_candidate" || isDiscovery(p)) {
    return operationReference({ db, agencyId, creatorId, userId, commandId, p, value, base: outcome, window: observed.window });
  }
  Object.assign(outcome, compact(value || {}));
  if (campaignRepair(p)) outcome.repaired = repairReceipt(value.repaired, observed.repairTargets.length);
  if (["notification","financial","campaign"].includes(p.family) && p.operation === "start" && value?.status && value.job?.id) {
    outcome.job = { id:value.job.id, status:value.status };
    outcome.retryAt = value.retryAt || null;
  }
  if (Buffer.byteLength(JSON.stringify(outcome)) > 6000)
    throw fail("OPERATION_RECEIPT_LIMIT", "Operation summary exceeds limit", 413);
  return { humanReference: { outcome } };
}
module.exports = { snapshot, authorizeExtra, apply, withOperationView, operationViewRevision };
