"use strict";
const { mediaOffset, exactMediaCount, readMediaPage, readMediaSnapshot } = require("./media-read-page");

const prisma = require("../prisma");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { deriveJobPhase } = require("./job-phase");
const { liveCounts } = require("./vault-unsorted-page");
const { publicSnapshot, getVaultUnsortedState } = require("./vault-unsorted-service");
const { currentProof } = require("./vault-catalog-authority");
const { readUsageDelivery, terminalSql, terminalReasons, coverageFields, windowNegative, windowRows } = require("./vault-usage-coverage");
const { createHash } = require("node:crypto");
const {
  DIALOG_INTELLIGENCE_JOB_KEY,
  autoRecoverDialogDiscoveryTx,
  autoRecoverDialogHistoryTx,
  repairRegressedDialogDiscoveryTx,
  finalizeCommittedDialogDiscoveryTx,
} = require("./dialog-intelligence-service");
const { DIALOG_HISTORY_BATCH_DIALOG_ID } = require("./dialog-history-batch-service");
const { isTerminalDialogText } = require("./dialog-terminal-outcome");

const PROJECTION_CHUNK_SIZE = 5000;
const LIST_SCAN_CHUNK_SIZE = 500;
// Freshness is maintained by the backend-owned daily cycle. Renderer status
// polling must never turn a three-hour display threshold into an unsolicited
// heavy rescan.
const DEFAULT_STALE_AFTER_MS = 24 * 60 * 60 * 1000;
const PROJECTION_CACHE_LIMIT = 500;
const MEDIA_TYPES = new Set(["photo", "video", "audio", "gif", "unknown"]);

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function clean(value, max = 240) {
  return String(value ?? "").trim().slice(0, max);
}

function integer(value, fallback = 0, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, Math.floor(parsed))) : fallback;
}

function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function iso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function timestamp(value) {
  if (!value) return NaN;
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

function mostRecent(values) {
  const times = values.map(timestamp).filter(Number.isFinite);
  return times.length ? new Date(Math.max(...times)).toISOString() : null;
}

function oldest(values) {
  const times = values.map(timestamp).filter(Number.isFinite);
  return times.length ? new Date(Math.min(...times)).toISOString() : null;
}

function staleAfterMs(value = (process.env.NOD_NEVER_USED_STALE_AFTER_MS ?? process.env.ONLINOD_NEVER_USED_STALE_AFTER_MS)) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 60_000 ? Math.floor(parsed) : DEFAULT_STALE_AFTER_MS;
}


function normalizeMediaType(value) {
  const type = clean(value, 20).toLowerCase();
  return MEDIA_TYPES.has(type) ? type : "unknown";
}

async function requireCreator(db, agencyId, creatorId) {
  const creator = await db.creatorAccount.findFirst({
    where: { id: creatorId, agencyId, deletedAt: null },
    select: { id: true },
  });
  if (!creator) {
    const error = new Error("Creator not found");
    error.code = "CREATOR_NOT_FOUND";
    throw error;
  }
  return creator;
}

function isTerminalDialogFailureText(value) {
  return isTerminalDialogText(value);
}

async function resolveLegacyTerminalDialogFailures(db, agencyId, creatorId) {
  if (typeof db?.dialogScanState?.findMany !== "function" || typeof db?.dialogScanState?.updateMany !== "function") {
    return 0;
  }
  const failedRows = await db.dialogScanState.findMany({
    where: {
      agencyId,
      creatorId,
      status: "FAILED",
    },
    select: { dialogId: true, lastError: true },
    take: 10_000,
  });
  const dialogIds = failedRows
    .filter((row) => isTerminalDialogFailureText(row.lastError))
    .map((row) => clean(row.dialogId, 180))
    .filter(Boolean);
  if (!dialogIds.length) return 0;
  const result = await db.dialogScanState.updateMany({
    where: {
      agencyId,
      creatorId,
      dialogId: { in: dialogIds },
      status: "FAILED",
    },
    data: {
      status: "UNAVAILABLE",
      // FAILED is terminal, so any ownership pointer left behind is stale.
      // Clear it while repairing the row; otherwise claim/pause/projection can
      // disagree forever about who owns this dialog.
      activeRunId: null,
      activeJobId: null,
    },
  });
  return number(result?.count);
}

async function readDialogPlanStats(db, agencyId, creatorId, selection, generation, startedAt) {
  const [row] = await db.$queryRawUnsafe(`
    WITH plan AS NOT MATERIALIZED (
      SELECT "dialogId", status, ${terminalSql} AS terminal, "initialScanComplete", "pagesProcessed", "messagesProcessed",
        "lastIncrementalScanAt", "lastFullScanAt", "lastError", "updatedAt"
      FROM "DialogScanState"
      WHERE "agencyId"=$1 AND "creatorId"=$2 AND "dialogId" NOT IN ('__dialog_discovery__','__dialog_history_batch__')
        AND ($3::text='all' OR ($3::text='generation' AND generation=$4::integer)
          OR ($3::text='since' AND "updatedAt">=$5::timestamp))
    )
    SELECT COUNT(*) AS discovered,
      COUNT(*) FILTER (WHERE terminal='FAN_DELETED') AS "FAN_DELETED",
      COUNT(*) FILTER (WHERE terminal='FAN_BLOCKED') AS "FAN_BLOCKED",
      COUNT(*) FILTER (WHERE terminal='ACCESS_CLOSED') AS "ACCESS_CLOSED",
      COUNT(*) FILTER (WHERE "initialScanComplete" AND status IN ('READY','COMPLETED')) AS "initialComplete",
      COUNT(*) FILTER (WHERE UPPER(BTRIM(status)) IN ('READY','COMPLETED')) AS completed,
      COUNT(*) FILTER (WHERE status='PAUSED') AS "pausedCount",
      COUNT(*) FILTER (WHERE status='FAILED') AS failed,
      COUNT(*) FILTER (WHERE status='UNAVAILABLE') AS unavailable,
      COUNT(*) FILTER (WHERE status='PLANNED') AS planned,
      COUNT(*) FILTER (WHERE status='QUEUED') AS "queuedStates",
      COUNT(*) FILTER (WHERE status='RUNNING') AS "runningStates",
      COALESCE(SUM("pagesProcessed"),0) AS "pagesCommitted",
      COALESCE(SUM("messagesProcessed"),0) AS "messagesCommitted",
      MAX("updatedAt") AS "lastUpdatedAt",
      MAX(GREATEST("lastIncrementalScanAt","lastFullScanAt"))
        FILTER (WHERE "initialScanComplete") AS "lastSuccessfulScanAt",
      -- Prisma's timestamp columns store UTC. JSON must carry an explicit zone
      -- too, rather than being parsed as the Node host's local wall-clock time.
      (SELECT jsonb_build_object('dialogId',p."dialogId",'lastError',p."lastError",'updatedAt',p."updatedAt" AT TIME ZONE 'UTC')
       FROM plan p WHERE status='FAILED' AND "lastError" IS NOT NULL AND "lastError"<>''
       ORDER BY "updatedAt" DESC,"dialogId" DESC LIMIT 1) AS "failedState"
    FROM plan
  `, agencyId, creatorId, selection, generation, startedAt);
  const result = { ...row };
  for (const key of ["discovered","initialComplete","completed","pausedCount","failed","unavailable",
    "planned","queuedStates","runningStates","pagesCommitted","messagesCommitted"]) result[key] = exactMediaCount(row[key]);
  return result;
}

async function dialogPipelineState(db, agencyId, creatorId, now) {
  return readMediaSnapshot(db, tx => readDialogPipelineState(tx, agencyId, creatorId, now));
}

async function readDialogPipelineState(db, agencyId, creatorId, now) {
  const [discoveryRuns, activeRuns, activeJobs, latestRun] = await Promise.all([
    db.dialogScanRun.findMany({
      where: { agencyId, creatorId, dialogId: "__dialog_discovery__" },
      orderBy: [{createdAt:"desc"}, {id:"desc"}],
      take: 20,
      select: {
        id: true,
        jobId: true,
        mode: true,
        status: true,
        generation: true,
        continuation: true,
        progress: true,
        pagesProcessed: true,
        purchaseSignals: true,
        completedAt: true,
        createdAt: true,
        updatedAt: true,
        lastError: true,
      },
    }),
    db.dialogScanRun.findMany({
      where: {
        agencyId,
        creatorId,
        dialogId: { not: "__dialog_discovery__" },
        status: { in: ["QUEUED", "RUNNING", "PAUSED"] },
      },
      orderBy: { updatedAt: "desc" },
      take: 1000,
      select: {
        id: true,
        jobId: true,
        dialogId: true,
        mode: true,
        status: true,
        generation: true,
        continuation: true,
        progress: true,
        pagesProcessed: true,
        messagesProcessed: true,
        lastError: true,
        lastWorkerDeviceId: true,
        createdAt: true,
        updatedAt: true,
      },
    }),
    db.jobInstance.findMany({
      where: {
        agencyId,
        creatorId,
        jobKey: DIALOG_INTELLIGENCE_JOB_KEY,
        status: { in: ["SCHEDULED", "CLAIMED"] },
      },
      orderBy: [{ priority: "desc" }, { createdAt: "asc" }],
      take: 1000,
      select: {
        id: true,
        status: true,
        params: true,
        progress: true,
        claimedByDeviceId: true,
        leaseUntil: true,
        nextRunAt: true,
        attempts: true,
        lastError: true,
        result: true,
        lastProgressAt: true,
        createdAt: true,
        updatedAt: true,
      },
    }),
    db.dialogScanRun.findFirst({
      where: { agencyId, creatorId },
      orderBy: { updatedAt: "desc" },
      select: { updatedAt: true, completedAt: true, lastError: true },
    }),
  ]);

  const discoveryJobIds = discoveryRuns.map((run) => clean(run.jobId)).filter(Boolean);
  const discoveryJobs = discoveryJobIds.length
    ? await db.jobInstance.findMany({
        where: { id: { in: discoveryJobIds } },
        select: {
          id: true,
          status: true,
          params: true,
          progress: true,
          result: true,
          claimedByDeviceId: true,
          leaseUntil: true,
          nextRunAt: true,
          attempts: true,
          lastError: true,
          lastProgressAt: true,
          createdAt: true,
          updatedAt: true,
        },
        take: discoveryJobIds.length,
      })
    : [];
  const discoveryJobById = new Map(discoveryJobs.map((job) => [job.id, job]));
  const activeDiscoveryJob = activeJobs.find(
    (job) => clean(object(job.params).dialogId) === "__dialog_discovery__",
  ) || null;
  const activeDiscoveryRunId = clean(object(activeDiscoveryJob?.params).scanRunId, 160);
  const activeDiscoveryRun = activeDiscoveryRunId
    ? discoveryRuns.find((run) => run.id === activeDiscoveryRunId) || null
    : null;
  // Follow the newest creator-wide plan, whether it is the first full pass or
  // a later incremental pass. Initial completeness is validated separately by
  // DialogScanState.initialScanComplete.
  const latestInitialDiscoveryRun = activeDiscoveryRun || discoveryRuns[0] || null;
  const discoveryJob = activeDiscoveryJob || (latestInitialDiscoveryRun?.jobId
    ? discoveryJobById.get(latestInitialDiscoveryRun.jobId) || null
    : null);

  const runDiscoveryProgress = object(latestInitialDiscoveryRun?.progress);
  const jobDiscoveryProgress = object(discoveryJob?.progress);
  const discoveryProgress = { ...jobDiscoveryProgress, ...runDiscoveryProgress };
  const discoveryFailureRaw = object(object(discoveryJob?.result).failure);
  const discoveryControlRaw = object(object(discoveryJob?.result).control);
  const historyControlRaw = object(object(latestInitialDiscoveryRun?.continuation).historyControl);
  const historyControlState = clean(historyControlRaw.state, 40).toUpperCase();
  const runDiscoveryStatus = jobStatus(latestInitialDiscoveryRun?.status);
  const observedAt = now || await dbAuthorityNow({ db, fallbackNow: new Date() });
  const expired = job => deriveJobPhase(job, observedAt).leaseExpired;
  const jobDiscoveryStatus = expired(discoveryJob) ? "WAITING" : jobStatus(discoveryJob?.status);
  const terminalDiscoveryStatuses = new Set(["PAUSED", "FAILED", "COMPLETED", "CANCELLED", "CANCELED"]);
  const activeJobMatchesSelectedRun = Boolean(activeDiscoveryJob && latestInitialDiscoveryRun && (
    activeDiscoveryRun?.id === latestInitialDiscoveryRun.id
    || activeDiscoveryJob.id === latestInitialDiscoveryRun.jobId
    || clean(object(activeDiscoveryJob.params).scanRunId, 160) === latestInitialDiscoveryRun.id
  ));
  const discoveryStatusRaw = activeDiscoveryJob && !activeJobMatchesSelectedRun
    ? (jobDiscoveryStatus || runDiscoveryStatus || null)
    : terminalDiscoveryStatuses.has(runDiscoveryStatus)
      ? runDiscoveryStatus
      : (jobDiscoveryStatus || runDiscoveryStatus || null);
  const discoveryStatus = discoveryStatusRaw === "CANCELED" ? "CANCELLED" : discoveryStatusRaw;
  const discoveryPages = Math.max(
    number(latestInitialDiscoveryRun?.pagesProcessed),
    number(discoveryProgress.pages),
  );
  const explicitHasMoreKnown = Object.prototype.hasOwnProperty.call(discoveryProgress, "hasMore");
  // Old completed runs did not always persist hasMore. A non-empty completed
  // run still proves that discovery reached its terminal page; a zero-page run
  // must remain unknown instead of being rendered as hasMore=false.
  const legacyCompletedBoundary = !explicitHasMoreKnown
    && discoveryStatus === "COMPLETED"
    && discoveryPages > 0;
  const discoveryHasMoreKnown = explicitHasMoreKnown || legacyCompletedBoundary;
  const discoveryHasMore = explicitHasMoreKnown
    ? discoveryProgress.hasMore === true
    : legacyCompletedBoundary ? false : null;
  const discoveryCompleted = discoveryStatus === "COMPLETED"
    && discoveryHasMoreKnown
    && discoveryHasMore === false;
  const discoveryFailed = discoveryStatus === "FAILED";
  const discoveryPaused = discoveryStatus === "PAUSED";
  const discoveryCancelled = discoveryStatus === "CANCELLED";
  const discoveryActive = ["SCHEDULED", "CLAIMED", "WAITING"].includes(discoveryStatus);
  const discoveryRunning = discoveryStatus === "CLAIMED";
  const discoveryWaitKind = clean(discoveryProgress.waitKind, 80).toLowerCase();
  const discoveryRetrying = discoveryStatus === "SCHEDULED" && Boolean(discoveryJob?.lastError);
  const discoveryWaitingContext = discoveryStatus === "SCHEDULED" && discoveryWaitKind === "creator_context";
  const discoveryQueued = discoveryStatus === "SCHEDULED" && !discoveryRetrying && !discoveryWaitingContext;

  const planGeneration = number(latestInitialDiscoveryRun?.generation);
  const discoveryStartedAt = timestamp(latestInitialDiscoveryRun?.createdAt);
  // Count the whole selected plan in SQL. A capped array of states can hide
  // a pending tail and falsely authorize the Never Used projection.
  const planSelection = !latestInitialDiscoveryRun ? "empty"
    : discoveryActive ? "all" : planGeneration > 0 ? "generation"
      : Number.isFinite(discoveryStartedAt) ? "since" : "all";
  const stats = await readDialogPlanStats(db, agencyId, creatorId, planSelection,
    planGeneration, Number.isFinite(discoveryStartedAt) ? new Date(discoveryStartedAt) : null);

  const historyActiveJobs = activeJobs.filter((job) => {
    const params = object(job.params);
    if (clean(params.dialogId) === "__dialog_discovery__") return false;
    return planGeneration <= 0 || number(params.generation, -1) === planGeneration;
  });
  const activePlanRuns = activeRuns.filter(
    (run) => planGeneration <= 0 || number(run.generation, -1) === planGeneration,
  );
  const activeBatchRuns = activePlanRuns.filter((run) => (
    run.dialogId === DIALOG_HISTORY_BATCH_DIALOG_ID
      && ["QUEUED", "RUNNING"].includes(jobStatus(run.status))
  ));
  const currentBatchRun = activeBatchRuns[0] || null;
  const currentBatchContinuation = object(currentBatchRun?.continuation);
  const currentBatchProgress = object(currentBatchRun?.progress);
  const currentBatchDialogs = Array.isArray(currentBatchContinuation.dialogs)
    ? currentBatchContinuation.dialogs
    : [];
  const waitKindOf = (job) => clean(object(job?.progress).waitKind, 80).toLowerCase();
  const waitingContextJobs = historyActiveJobs.filter(
    (job) => job.status === "SCHEDULED" && waitKindOf(job) === "creator_context",
  );
  const retryingJobs = historyActiveJobs.filter(
    (job) => job.status === "SCHEDULED" && Boolean(job.lastError),
  );
  const queuedJobs = historyActiveJobs.filter(
    (job) => job.status === "SCHEDULED"
      && !waitingContextJobs.includes(job)
      && !retryingJobs.includes(job),
  );
  const runningJobs = historyActiveJobs.filter((job) => job.status === "CLAIMED" && !expired(job));
  const recoveryJobs = historyActiveJobs.filter(expired);
  const runsById = new Map(activePlanRuns.map((run) => [run.id, run]));
  const historyJob = (jobs) => jobs[0] || null;
  const currentJob = historyJob(runningJobs)
    || historyJob(recoveryJobs)
    || historyJob(waitingContextJobs)
    || historyJob(retryingJobs)
    || historyJob(queuedJobs)
    || null;
  const currentParams = object(currentJob?.params);
  const currentRun = runsById.get(clean(currentParams.scanRunId, 160)) || null;
  // Job progress is the live worker heartbeat; run progress is the last
  // durable checkpoint. The live value must win or the UI appears frozen at
  // page 0 until a ten-page checkpoint is committed.
  const currentProgress = {
    ...object(currentRun?.progress),
    ...object(currentJob?.progress),
  };
  const currentFailure = object(object(currentJob?.result).failure);

  const { discovered, initialComplete, completed, pausedCount, failed, unavailable,
    planned, queuedStates, runningStates, pagesCommitted, messagesCommitted, failedState } = stats;
  const pending = planned + queuedStates + runningStates + pausedCount;
  // Active rows are diagnostic samples. Saturation must never prove that all
  // workers have drained, even if no sampled row matches the selected plan.
  const activitySampleComplete = activeJobs.length < 1000 && activeRuns.length < 1000;

  const structuredFailure = (raw, fallback = {}) => {
    const source = object(raw);
    if (!Object.keys(source).length && !fallback.error) return null;
    return {
      code: clean(source.code, 120) || fallback.code || null,
      status: Number.isFinite(Number(source.status)) ? Number(source.status) : null,
      retryable: source.retryable === true
        || (source.retryable == null && fallback.retryable === true),
      retryAfterMs: Number.isFinite(Number(source.retryAfterMs)) ? Number(source.retryAfterMs) : null,
      phase: clean(source.phase, 80) || fallback.phase || null,
      endpointKey: clean(source.endpointKey, 120) || null,
      detail: clean(source.detail || source.message || fallback.error, 1000) || null,
      dialogId: clean(source.dialogId, 180) || fallback.dialogId || null,
      page: number(source.page),
      offset: number(source.offset),
      nextOffset: number(source.nextOffset),
      cursorType: clean(source.cursorType, 40) || null,
      cursorIn: clean(source.cursorIn, 240) || null,
    };
  };
  const currentRetrying = currentJob?.status === "SCHEDULED" && Boolean(currentJob.lastError);
  const currentError = (currentRetrying || currentFailure.code || currentFailure.detail || currentFailure.message)
    ? structuredFailure(currentFailure, {
        error: currentJob?.lastError || currentRun?.lastError || null,
        retryable: currentRetrying,
        phase: "dialog_history",
        dialogId: clean(currentParams.dialogId, 180) || currentRun?.dialogId || null,
      })
    : null;
  const discoveryError = (discoveryFailed || discoveryRetrying || Object.keys(discoveryFailureRaw).length)
    ? structuredFailure(discoveryFailureRaw, {
        error: discoveryJob?.lastError || latestInitialDiscoveryRun?.lastError || null,
        retryable: discoveryRetrying,
        phase: "dialog_discovery",
      })
    : null;
  const lastFailure = failedState ? {
    dialogId: failedState.dialogId,
    error: failedState.lastError,
    updatedAt: iso(failedState.updatedAt),
  } : null;
  const lastError = discoveryError?.detail
    || currentError?.detail
    || ((historyActiveJobs.length || activeBatchRuns.length) ? null : failedState?.lastError)
    || null;
  const lastUpdatedAt = mostRecent([
    currentBatchRun?.updatedAt,
    discoveryJob?.lastProgressAt,
    discoveryJob?.updatedAt,
    latestInitialDiscoveryRun?.updatedAt,
    currentJob?.lastProgressAt,
    currentJob?.updatedAt,
    currentRun?.updatedAt,
    latestRun?.updatedAt,
    stats.lastUpdatedAt,
  ]);

  return {
    discovered,
    terminalReasons: terminalReasons(stats),
    discoveryCompletedAt: iso(latestInitialDiscoveryRun?.completedAt),
    initialComplete,
    activitySampleComplete,
    hasCurrentWork: activePlanRuns.length>0 || Boolean(activeDiscoveryJob),
    active: historyActiveJobs.length + activeBatchRuns.length + (discoveryActive ? 1 : 0) + pausedCount,
    paused: pausedCount > 0 || discoveryPaused || historyControlState === "PAUSED",
    failed,
    unavailable,
    pending,
    pagesCommitted,
    messagesCommitted,
    discoveryCompleted,
    activeJobStatus: expired(currentJob) ? "WAITING" : currentJob?.status || (currentBatchRun ? "CLAIMED" : null) || discoveryStatus || null,
    claimedByDeviceId: currentJob?.claimedByDeviceId || clean(currentBatchContinuation.claimedByDeviceId, 200) || discoveryJob?.claimedByDeviceId || null,
    leaseUntil: iso(currentJob?.leaseUntil || currentBatchContinuation.leaseUntil || discoveryJob?.leaseUntil),
    nextRunAt: iso(currentJob?.nextRunAt || discoveryJob?.nextRunAt),
    retries: number(currentJob?.attempts ?? discoveryJob?.attempts),
    lastError,
    lastUpdatedAt,
    lastSuccessfulScanAt: mostRecent([
      discoveryCompleted ? latestInitialDiscoveryRun?.completedAt || latestInitialDiscoveryRun?.updatedAt : null,
      stats.lastSuccessfulScanAt,
    ]),
    discoveryActive,
    historyActive: runningJobs.length > 0 || activeBatchRuns.length > 0,
    queue: {
      total: discovered,
      completed,
      pending,
      planned,
      queued: queuedJobs.length + activeBatchRuns.filter((run) => jobStatus(run.status) === "QUEUED").length,
      running: runningJobs.length + activeBatchRuns.filter((run) => jobStatus(run.status) === "RUNNING").length,
      waitingContext: waitingContextJobs.length,
      retrying: retryingJobs.length,
      paused: pausedCount,
      failed,
      unavailable,
    },
    discovery: {
      completed: discoveryCompleted,
      active: discoveryActive,
      running: discoveryRunning,
      queued: discoveryQueued,
      waitingContext: discoveryWaitingContext,
      retrying: discoveryRetrying,
      status: discoveryStatus,
      failed: discoveryFailed,
      paused: discoveryPaused,
      cancelled: discoveryCancelled,
      generation: planGeneration,
      pages: discoveryPages,
      dialogsFound: discovered,
      hasMoreKnown: discoveryHasMoreKnown,
      hasMore: discoveryHasMore,
      offset: number(discoveryProgress.offset),
      nextOffset: number(discoveryProgress.nextOffset),
      nextRunAt: iso(discoveryJob?.nextRunAt),
      retries: number(discoveryJob?.attempts),
      lastError: discoveryError?.detail || null,
      error: discoveryError,
      control: Object.keys(historyControlRaw).length ? {
        kind: historyControlState || null,
        reason: clean(historyControlRaw.reason, 500) || null,
        at: iso(historyControlRaw.at),
      } : Object.keys(discoveryControlRaw).length ? {
        kind: clean(discoveryControlRaw.kind, 80) || null,
        reason: clean(discoveryControlRaw.reason, 500) || null,
        at: iso(discoveryControlRaw.at),
      } : null,
      progress: discoveryProgress,
    },
    current: currentJob ? {
      dialogId: clean(currentParams.dialogId, 180) || currentRun?.dialogId || null,
      mode: clean(currentParams.mode, 40) || currentRun?.mode || null,
      jobStatus: expired(currentJob) ? "WAITING" : currentJob.status,
      runStatus: currentRun?.status || null,
      page: number(currentProgress.pages ?? currentRun?.pagesProcessed),
      rawMessages: number(currentProgress.rawMessages),
      committedMessages: number(currentProgress.messages),
      skippedMessages: number(currentProgress.skippedMessages),
      cursorType: clean(currentProgress.cursorType, 40) || null,
      cursorIn: clean(currentProgress.cursorIn, 240) || null,
      cursorOut: clean(currentProgress.cursor, 240) || null,
      claimedByDeviceId: currentJob.claimedByDeviceId || null,
      leaseUntil: iso(currentJob.leaseUntil),
      nextRunAt: iso(currentJob.nextRunAt),
      retries: number(currentJob.attempts),
      waitKind: expired(currentJob) ? "lease_expired" : waitKindOf(currentJob) || null,
      waitReason: clean(object(currentJob.progress).waitReason, 500) || null,
      lastError: currentError?.detail || null,
      error: currentError,
      lastProgressAt: iso(currentJob.lastProgressAt || currentRun?.updatedAt || currentJob.updatedAt),
    } : currentBatchRun ? {
      dialogId: clean(currentBatchProgress.dialogId, 180) || null,
      fanId: clean(currentBatchProgress.fanId, 180) || null,
      mode: clean(currentBatchContinuation.mode, 40) || currentBatchRun.mode || "initial",
      jobStatus: "CLAIMED",
      runStatus: currentBatchRun.status,
      stage: clean(currentBatchProgress.stage, 40) || "scanning",
      message: clean(currentBatchProgress.message, 500) || null,
      page: number(currentBatchProgress.pages),
      rawMessages: number(currentBatchProgress.received ?? currentBatchProgress.messages),
      committedMessages: number(currentBatchProgress.inserted ?? currentBatchProgress.messages),
      updatedMessages: number(currentBatchProgress.updated),
      duplicateMessages: number(currentBatchProgress.duplicates),
      media: number(currentBatchProgress.media),
      skippedMessages: number(currentBatchProgress.skippedHistory),
      cursorType: null,
      cursorIn: null,
      cursorOut: null,
      claimedByDeviceId: clean(currentBatchContinuation.claimedByDeviceId, 200) || currentBatchRun.lastWorkerDeviceId || null,
      leaseUntil: iso(currentBatchContinuation.leaseUntil),
      nextRunAt: null,
      retries: 0,
      waitKind: null,
      waitReason: null,
      lastError: clean(currentBatchProgress.lastError, 2_000) || currentBatchRun.lastError || null,
      error: null,
      batchId: currentBatchRun.id,
      batchSize: currentBatchDialogs.length,
      batchIndex: number(currentBatchProgress.current),
      batchCompleted: number(currentBatchProgress.completed),
      batchFailed: number(currentBatchProgress.failed),
      batchReplanned: number(currentBatchProgress.replanned),
      batchSkipped: number(currentBatchProgress.skipped),
      lastProgressAt: iso(currentBatchProgress.updatedAt || currentBatchRun.updatedAt),
    } : null,
    lastFailure,
  };
}

function emptyByType() {
  return { all: 0, photo: 0, video: 0, audio: 0, gif: 0, unknown: 0 };
}

async function usedMediaIdsForBatch(db, agencyId, creatorId, ids) {
  if (!ids.length) return { ids: new Set(), updatedAt: null };
  const rows = await db.creatorMediaAsset.findMany({
    where: {
      agencyId,
      creatorId,
      catalogActive: true,
      sentCount: { gt: 0 },
      mediaId: { in: ids },
    },
    select: { mediaId: true, usageUpdatedAt: true, updatedAt: true },
    take: ids.length,
  });
  const used = new Set(rows.map((row) => clean(row.mediaId)).filter(Boolean));
  const freshness = rows
    .flatMap((row) => [row.usageUpdatedAt, row.updatedAt])
    .map(timestamp)
    .filter(Number.isFinite);
  return {
    ids: used,
    updatedAt: freshness.length ? new Date(Math.max(...freshness)).toISOString() : null,
  };
}

async function projectionCounts(db, agencyId, creatorId, generation = null, fromAt = null) {
  const byType = emptyByType();
  const neverUsedByType = emptyByType();
  let catalogMedia = 0;
  let usedCreatorMedia = 0, knownUsed = 0;
  let newestEvidenceAt = Number.NEGATIVE_INFINITY;
  // One database aggregate replaces a full catalog walk across unrelated
  // snapshots. No asset IDs need to leave the database to count media.
  const rows = await db.$queryRawUnsafe(`
    SELECT "mediaType", COUNT(*) AS total,
      COUNT(*) FILTER (WHERE "wasUsed") AS used,
      COUNT(*) FILTER (WHERE "sentCount">0) AS "knownUsed",
      SUM(hashtextextended(ROW("mediaId","sentCount","lastSeenAt","updatedAt","wasUsed")::text,0))::text AS revision,
      MAX("updatedAt") AS "updatedAt", MAX("usageUpdatedAt") AS "usageUpdatedAt"
    FROM (SELECT "mediaType","mediaId","sentCount","lastSeenAt","updatedAt","usageUpdatedAt",
      ${fromAt ? `NOT (${windowNegative})` : '"sentCount" > 0'} AS "wasUsed"
      FROM "CreatorMediaAsset" a
      WHERE "agencyId" = $1 AND "creatorId" = $2 AND "catalogActive" = true
      AND BTRIM("mediaId") <> ''
      ${generation ? 'AND "catalogGeneration" = $3' : ''}
      OFFSET 0
    ) classified GROUP BY "mediaType" ORDER BY "mediaType"
  `, agencyId, creatorId, ...(generation ? [generation] : []), ...(fromAt ? [fromAt] : []));
  for (const row of rows) {
    const type = normalizeMediaType(row.mediaType);
    const total = exactMediaCount(row.total), used = exactMediaCount(row.used);
    catalogMedia = exactMediaCount(catalogMedia + total);
    usedCreatorMedia = exactMediaCount(usedCreatorMedia + used);
    knownUsed = exactMediaCount(knownUsed + exactMediaCount(row.knownUsed ?? row.used));
    byType.all = exactMediaCount(byType.all + total);
    byType[type] = exactMediaCount(byType[type] + total);
    neverUsedByType.all = exactMediaCount(neverUsedByType.all + total - used);
    neverUsedByType[type] = exactMediaCount(neverUsedByType[type] + total - used);
    for (const value of [row.updatedAt, row.usageUpdatedAt]) {
      const at = timestamp(value);
      if (Number.isFinite(at)) newestEvidenceAt = Math.max(newestEvidenceAt, at);
    }
  }

  return {
    catalogMedia,
    eligibleCreatorMedia: catalogMedia,
    usedCreatorMedia,
    knownUsed,
    neverUsed: Math.max(0, catalogMedia - usedCreatorMedia),
    notApplicable: 0,
    unknown: 0,
    byType: neverUsedByType,
    catalogByType: byType,
    rebuiltAt: Number.isFinite(newestEvidenceAt)
      ? new Date(newestEvidenceAt).toISOString()
      : null,
    revision: rows.map(r => r.revision),
    complete: true,
    deferred: false,
  };
}

async function latestSalesUpdatedAt(db, agencyId, creatorId) {
  const row = await db.creatorMediaAsset.findFirst({
    where: { agencyId, creatorId, catalogActive: true, usageUpdatedAt: { not: null } },
    orderBy: { usageUpdatedAt: "desc" },
    select: { usageUpdatedAt: true },
  });
  return iso(row?.usageUpdatedAt);
}


function jobStatus(value) {
  return clean(value, 40).toUpperCase();
}

function stageFrom({ messages, dialogs, authoritative, stale }) {
  const scanStatus = jobStatus(messages?.snapshot?.scan?.status || "IDLE");
  const messagePhase = jobStatus(messages?.activeJob?.status);
  const messagesJob = jobStatus(messages?.activeJob?.rawStatus || messagePhase);
  const messagesWaitKind = clean(object(messages?.activeJob?.progress).waitKind, 80).toLowerCase();
  const dialogJob = jobStatus(dialogs.current?.jobStatus || dialogs.activeJobStatus);
  const dialogWaitKind = clean(dialogs.current?.waitKind, 80).toLowerCase();
  const messagesRetrying = messagesJob === "SCHEDULED" && Boolean(messages?.activeJob?.lastError);
  const messagesWaitingContext = messagesJob === "SCHEDULED" && messagesWaitKind === "creator_context";
  const dialogRetrying = dialogJob === "SCHEDULED" && Boolean(dialogs.current?.lastError);
  const dialogWaitingContext = dialogJob === "SCHEDULED" && dialogWaitKind === "creator_context";
  const historyControl = clean(dialogs.discovery?.control?.kind, 40).toUpperCase();

  if (historyControl === "CANCELLED" || historyControl === "CANCELED") return "CANCELLED";
  if (scanStatus === "PAUSED" || dialogs.paused || dialogs.discovery?.paused || historyControl === "PAUSED") return "PAUSED";
  if (messagePhase === "WAITING" && messagesJob === "CLAIMED") return "WAITING_FOR_WORKER";
  if (messagePhase === "RUNNING" || messagePhase === "PUBLISHING") return "UPDATING_MESSAGES_CATALOG";

  // Discovery is a strict first phase. No dialog-history state may mask it.
  if (!dialogs.discoveryCompleted) {
    if (dialogs.discovery?.cancelled) return "CANCELLED";
    if (dialogs.discovery.status === "WAITING") return "WAITING_FOR_WORKER";
    if (dialogs.discovery.running) return "DISCOVERING_DIALOGS";
    if (dialogs.discovery.waitingContext) return "WAITING_FOR_CREATOR_CONTEXT";
    if (dialogs.discovery.retrying) return "RETRYING";
    if (dialogs.discovery.queued) return "WAITING_FOR_WORKER";
    if (dialogs.discovery.failed) return "FAILED";
    if (["QUEUED", "RUNNING", "SCHEDULED", "CLAIMED"].includes(jobStatus(dialogs.discovery.status))) return "STALLED";
    if (messagesWaitingContext) return "WAITING_FOR_CREATOR_CONTEXT";
    if (messagesRetrying) return "RETRYING";
    if (messagesJob === "SCHEDULED" || scanStatus === "QUEUED") return "WAITING_FOR_WORKER";
    if (scanStatus === "FAILED") return "FAILED";
    if (scanStatus === "CANCELLED") return "CANCELLED";
    return "NOT_SCANNED";
  }

  if (dialogJob === "CLAIMED" || dialogs.queue.running > 0 || dialogs.historyActive) return "SCANNING_DIALOG_HISTORY";
  if (dialogJob === "WAITING") return "WAITING_FOR_WORKER";
  if (messagesWaitingContext || dialogWaitingContext || dialogs.queue.waitingContext > 0) return "WAITING_FOR_CREATOR_CONTEXT";
  if (messagesRetrying || dialogRetrying || dialogs.queue.retrying > 0) return "RETRYING";
  if (messagesJob === "SCHEDULED" || dialogJob === "SCHEDULED" || dialogs.queue.queued > 0 || scanStatus === "QUEUED") return "WAITING_FOR_WORKER";
  if (dialogs.queue.planned > 0 && dialogs.active === 0) return "WAITING_FOR_WORKER";
  if (scanStatus === "FAILED" || (dialogs.failed > 0 && dialogs.pending === 0 && dialogs.active === 0)) return "FAILED";
  if (scanStatus === "CANCELLED") return "CANCELLED";
  if (stale) return "STALE";
  if (authoritative) return "UP_TO_DATE";
  if (dialogs.pending > 0) return "WAITING_FOR_WORKER";
  return "NOT_SCANNED";
}

async function getNeverUsedPipelineState(input) {
  const { db = prisma } = input;
  await recoverBeforeRead({ ...input, db });
  return readMediaSnapshot(db, (tx) => readPipelineInSnapshot({ ...input, db: tx }));
}

// Repairs may take ownership locks and write. They must precede the
// RepeatableRead snapshot, and are never called from an intelligence batch.
async function recoverBeforeRead({ agencyId, creatorId, db, now }) {
  await requireCreator(db, agencyId, creatorId);
  if (!now) now = await dbAuthorityNow({ db });
  await getVaultUnsortedState({ agencyId, creatorId, db });
  // Recoverable OF discovery anomalies are internal continuation states. Status
  // polling revives the preserved durable checkpoint automatically; operators
  // never need to restart or rebuild thousands of already discovered dialogs.
  try {
    await resolveLegacyTerminalDialogFailures(db, agencyId, creatorId);
    // Final hasMore=false discovery chunks are already durable. Repair the
    // narrow lost-completion gap before any cursor-regression recovery can
    // accidentally reschedule the fully collected list from page zero.
    await finalizeCommittedDialogDiscoveryTx(db, { agencyId, creatorId, now });
    await repairRegressedDialogDiscoveryTx(db, { agencyId, creatorId });
    await autoRecoverDialogDiscoveryTx(db, {
      agencyId,
      creatorId,
      source: "never_used_status_auto_recovery",
      priority: 90,
    });
    await autoRecoverDialogHistoryTx(db, {
      agencyId,
      creatorId,
      source: "never_used_status_history_recovery",
      priority: 60,
    });
  } catch {
    // Status remains readable even if best-effort recovery cannot be scheduled.
  }
}

async function readPipelineInSnapshot({ agencyId, creatorId, db, now, staleAfter, coverageVersion = 2 }) {
  await requireCreator(db, agencyId, creatorId);
  now ??= await dbAuthorityNow({ db });
  const [snapshot, job, dialogs, salesAt] = await Promise.all([
    db.vaultUnsortedSnapshot.findUnique({ where: { agencyId_creatorId: { agencyId, creatorId } } }),
    db.jobInstance.findFirst({
      where: { agencyId, creatorId, jobKey: "vault_unsorted_scan", status: { in: ["SCHEDULED", "CLAIMED"] } },
    }),
    readDialogPipelineState(db, agencyId, creatorId, now),
    latestSalesUpdatedAt(db, agencyId, creatorId),
  ]);
  const proof = currentProof(snapshot);
  const view = publicSnapshot(snapshot);
  if (view) Object.assign(view, await liveCounts(db, agencyId, creatorId));
  const messages = { snapshot: view, activeJob: job ? { ...job, ...deriveJobPhase(job, now) } : null };
  const terminalUnavailable = Object.values(dialogs.terminalReasons).reduce((n, v) => n + v, 0);
  const temporaryUnavailable = dialogs.unavailable - terminalUnavailable;
  const dialogsComplete =
    dialogs.discoveryCompleted &&
    dialogs.activitySampleComplete &&
    !dialogs.hasCurrentWork &&
    !dialogs.paused &&
    !dialogs.active &&
    !dialogs.failed &&
    !dialogs.pending &&
    !temporaryUnavailable &&
    !["CANCELLED", "CANCELED", "PAUSED"].includes(dialogs.discovery.control?.kind) &&
    dialogs.initialComplete + terminalUnavailable === dialogs.discovered;
  const delivery = proof && dialogsComplete ? await readUsageDelivery(db, agencyId, creatorId, now) : null;
  const messagesAt = proof?.verifiedAt || null;
  const dialogsAt = delivery?.completedAt || dialogs.discoveryCompletedAt;
  const sourceOldestAt = oldest([messagesAt, dialogsAt]);
  const thresholdMs = Math.min(DEFAULT_STALE_AFTER_MS, staleAfterMs(staleAfter ?? undefined));
  const nowMs = timestamp(now);
  const validTime = (value) => timestamp(value) > 0 && timestamp(value) <= nowMs;
  const staleSources = [];
  if (validTime(messagesAt) && nowMs - timestamp(messagesAt) >= thresholdMs) staleSources.push("Messages catalog");
  if (validTime(dialogsAt) && nowMs - timestamp(dialogsAt) >= thresholdMs) staleSources.push("dialog history");
  const stale = staleSources.length > 0;
  const collectionFromAt = delivery && !delivery.reason ? delivery.fromAt || null : null;
  const boundary = delivery && !delivery.reason ? (collectionFromAt ? "window" : "end") : null;
  const projection = await projectionCounts(db, agencyId, creatorId, proof?.generation, collectionFromAt);
  const messagesComplete = !!proof && proof.count === projection.catalogMedia && !job && validTime(messagesAt);
  const reasons = [];
  let reasonCode = null,
    nextStep = null;
  function block(code, stage, detail) {
    reasonCode ??= code;
    nextStep ??= stage;
    reasons.push(detail);
  }
  if (!messagesComplete) block("CATALOG_INCOMPLETE", "CATALOG", "Не подтверждён полный каталог Messages");
  else if (staleSources.includes("Messages catalog"))
    block("CATALOG_EXPIRED", "CATALOG", "Полная проверка каталога Messages устарела");
  if (dialogs.lastError?.includes("DIALOG_TEMPORARY_EXHAUSTED"))
    block("DIALOG_TEMPORARY_EXHAUSTED", "DIALOGS", "Временная недоступность диалогов. Попытки исчерпаны");
  else if (temporaryUnavailable)
    block("DIALOG_TEMPORARY_UNAVAILABLE", "DIALOGS", "Временная недоступность диалогов. Требуется повторная проверка");
  else if (!dialogsComplete || !validTime(dialogsAt) || delivery?.reason?.startsWith("DIALOG_"))
    block(delivery?.reason || "DIALOG_HISTORY_INCOMPLETE", "DIALOGS", "Не подтверждён полный проход диалогов");
  else if (staleSources.includes("dialog history"))
    block("HISTORY_EXPIRED", "DIALOGS", "Проверка истории диалогов устарела");
  else if (proof && (!delivery || delivery.reason))
    block(
      delivery?.reason || "MEDIA_SOURCE_MISSING",
      "USAGE",
      "Не подтверждена доставка всех фактов отправки и вложений"
    );
  if (coverageVersion !== 2 && (terminalUnavailable || collectionFromAt))
    block("COVERAGE_CLIENT_UPDATE", null, "Для просмотра ограниченной истории обновите Desktop");
  const authoritative = reasons.length === 0;
  let stage = stageFrom({ messages, dialogs, authoritative, stale });
  if (stage === "NOT_SCANNED" && (proof || dialogs.discoveryCompleted) && coverageVersion === 2) stage = "PARTIAL";
  const coverageLabel = !authoritative
    ? "Неизвестно"
    : collectionFromAt
      ? "Не отправлялось с " + collectionFromAt
      : "Never Used";
  const coverageCaveat =
    authoritative && terminalUnavailable > 0
      ? `${coverageLabel} с оговоркой: ${terminalUnavailable} недоступных диалогов не проверены`
      : null;
  const validForMs = authoritative ? thresholdMs - (nowMs - timestamp(sourceOldestAt)) : 0;
  const coverageRevision = createHash("sha256")
    .update(
      JSON.stringify([
        agencyId,
        creatorId,
        proof,
        delivery,
        dialogs.terminalReasons,
        dialogs.lastUpdatedAt,
        projection.revision,
        projection.byType,
        projection.catalogByType,
        reasonCode,
        stage,
      ])
    )
    .digest("hex");
  delete projection.revision;
  projection.catalogComplete = messagesComplete && !staleSources.includes("Messages catalog");
  if (!authoritative) {
    projection.complete = false;
    projection.deferred = true;
    projection.usedCreatorMedia = projection.knownUsed;
    projection.unknown = projection.catalogMedia - projection.knownUsed;
    projection.neverUsed = 0;
    projection.byType = emptyByType();
  }

  let progressPercent = 0;
  let progressIndeterminate = false;
  if (messagesComplete) progressPercent += 35;
  else if (
    ["UPDATING_MESSAGES_CATALOG", "WAITING_FOR_WORKER", "WAITING_FOR_CREATOR_CONTEXT", "RETRYING", "STALLED"].includes(
      stage
    )
  ) {
    progressPercent = 5;
    progressIndeterminate = true;
  }
  if (messagesComplete && dialogs.discoveryCompleted) progressPercent = Math.max(progressPercent, 40);
  if (dialogs.discovered > 0) {
    progressPercent = Math.max(
      progressPercent,
      40 +
        Math.round(
          (Math.min(dialogs.discovered, dialogs.queue.completed + dialogs.queue.unavailable) / dialogs.discovered) * 55
        )
    );
  } else if (
    messagesComplete &&
    ["DISCOVERING_DIALOGS", "WAITING_FOR_WORKER", "WAITING_FOR_CREATOR_CONTEXT", "STALLED"].includes(stage)
  ) {
    progressIndeterminate = true;
  }
  if (authoritative) progressPercent = 100;

  const updatedValues = [messages.snapshot?.updatedAt, dialogs.lastUpdatedAt, projection.rebuiltAt, salesAt]
    .map(timestamp)
    .filter(Number.isFinite);

  return {
    ok: true,
    creatorId,
    pipeline: {
      creatorId,
      stage,
      authoritative,
      coverageVersion: 2,
      coverageRevision,
      boundary,
      collectionFromAt,
      validForMs,
      coverageLabel,
      coverageCaveat,
      terminalUnavailable,
      terminalReasons: dialogs.terminalReasons,
      reasonCode,
      nextStep,
      provisionalReason: authoritative ? null : reasons.join(". "),
      stale,
      staleReason: stale ? `${staleSources.join(", ")} older than ${Math.round(thresholdMs / 3_600_000)}h` : null,
      progressPercent: Math.max(0, Math.min(100, progressPercent)),
      progressIndeterminate,
      messagesCatalog: messages.snapshot,
      unsorted: messages.snapshot,
      dialogs: {
        discovered: dialogs.discovered,
        initialComplete: dialogs.initialComplete,
        active: dialogs.active,
        paused: dialogs.paused,
        failed: dialogs.failed,
        unavailable: dialogs.unavailable,
        temporaryUnavailable,
        pending: dialogs.pending,
        pagesCommitted: dialogs.pagesCommitted,
        messagesCommitted: dialogs.messagesCommitted,
        discoveryCompleted: dialogs.discoveryCompleted,
        activeJobStatus: dialogs.activeJobStatus,
        claimedByDeviceId: dialogs.claimedByDeviceId,
        leaseUntil: dialogs.leaseUntil,
        nextRunAt: dialogs.nextRunAt,
        retries: dialogs.retries,
        lastError: dialogs.lastError,
        lastUpdatedAt: dialogs.lastUpdatedAt,
        lastSuccessfulScanAt: dialogs.lastSuccessfulScanAt,
        queue: dialogs.queue,
        discovery: dialogs.discovery,
        current: dialogs.current,
        lastFailure: dialogs.lastFailure,
      },
      freshness: {
        messagesAt: iso(messagesAt),
        dialogsAt: iso(dialogsAt),
        oldestAt: sourceOldestAt,
        staleAfterMs: thresholdMs,
      },
      projection,
      updatedAt: updatedValues.length ? new Date(Math.max(...updatedValues)).toISOString() : null,
    },
  };
}

function rowToMedia(row) {
  const type = normalizeMediaType(row.mediaType);
  return {
    id: String(row.mediaId),
    type,
    name: `${type === "unknown" ? "media" : type} #${row.mediaId}`,
    createdAt: null,
    duration: integer(row.durationSec, 0, 0, 24 * 60 * 60),
    thumbUrl: row.thumbUrl || "",
    previewUrl: row.previewUrl || row.thumbUrl || "",
    fullUrl: row.fullUrl || row.previewUrl || row.thumbUrl || "",
    folderIds: Array.isArray(row.folderIds) ? row.folderIds : [],
    lastSeenAt: iso(row.lastSeenAt),
  };
}

async function listVaultNeverUsedMedia(input) {
  const db = input.db || prisma;
  await recoverBeforeRead({ ...input, db });
  return readMediaSnapshot(db, (tx) => listInSnapshot({ ...input, db: tx }));
}

async function listInSnapshot({
  agencyId,
  creatorId,
  offset = 0,
  limit = 40,
  type = null,
  db,
  coverageVersion = 2,
  coverageRevision,
}) {
  const { pipeline } = await readPipelineInSnapshot({ agencyId, creatorId, db, coverageVersion });
  const changed = coverageRevision != null && coverageRevision !== pipeline.coverageRevision;
  if (!pipeline.authoritative || changed) {
    return {
      ok: false,
      ...coverageFields(pipeline),
      creatorId,
      media: [],
      total: 0,
      offset: integer(offset),
      nextOffset: integer(offset),
      hasMore: false,
      pipeline,
      code: changed ? "VAULT_COVERAGE_CHANGED" : "VAULT_NEVER_USED_NOT_AUTHORITATIVE",
      error: changed ? "Покрытие изменилось. Обновите список." : pipeline.provisionalReason,
    };
  }

  const safeOffset = mediaOffset(offset);
  const safeLimit = integer(limit, 40, 1, 100);
  const mediaType = type ? normalizeMediaType(type) : null;
  const where = {
    agencyId,
    creatorId,
    catalogActive: true,
    catalogGeneration: pipeline.messagesCatalog.catalogProof.generation,
    sentCount: 0,
    ...(mediaType ? { mediaType } : {}),
  };
  const { rows, count: total } =
    pipeline.boundary === "window"
      ? {
          rows: await windowRows(db, agencyId, creatorId, pipeline, {
            offset: safeOffset,
            limit: safeLimit,
            type: mediaType,
          }),
          count: pipeline.projection.byType[mediaType || "all"],
        }
      : await readMediaPage(db, {
          where,
          orderBy: [{ lastSeenAt: "desc" }, { mediaId: "desc" }],
          offset: safeOffset,
          limit: safeLimit,
        });
  const media = rows.map((row) => ({
    ...rowToMedia(row),
    boundary: pipeline.boundary,
    collectionFromAt: pipeline.collectionFromAt,
    coverageRevision: pipeline.coverageRevision,
    usageState: pipeline.boundary === "window" ? "NOT_SENT_SINCE" : "NEVER_USED",
  }));
  const nextOffset = safeOffset + media.length;
  return {
    ok: true,
    creatorId,
    ...coverageFields(pipeline),
    media,
    total,
    offset: safeOffset,
    nextOffset,
    hasMore: nextOffset < total,
    pipeline,
  };
}

module.exports = {
  PROJECTION_CHUNK_SIZE,
  LIST_SCAN_CHUNK_SIZE,
  DEFAULT_STALE_AFTER_MS,
  PROJECTION_CACHE_LIMIT,
  getNeverUsedPipelineState,
  readPipelineInSnapshot,
  listVaultNeverUsedMedia,
  dialogPipelineState,
  projectionCounts,
  usedMediaIdsForBatch,
  stageFrom,
};
