"use strict";
const { runDbTransaction, lockDbAdvisoryXact } = require("./db-transaction-service");
const { randomUUID } = require("node:crypto");


const prisma = require("../prisma");
const { createPlannedJob, updatePlannedJobDemand, publishPlannedJobAvailable, scheduledResetData } = require("./job-planning-repository");

const DIALOG_INTELLIGENCE_JOB_KEY = "dialog_intelligence_scan";
const ACTIVE_RUN_STATUSES = ["QUEUED", "RUNNING", "PAUSED"];
const DIALOG_CONTROL_TRANSACTION_OPTIONS = Object.freeze({ maxWait: 10_000, timeout: 60_000 });
const RECOVERABLE_DISCOVERY_FAILURE_CODES = new Set([
  "DIALOG_DISCOVERY_EMPTY_PAGE_WITH_HAS_MORE",
  // Compatibility with the async-100 build that treated an echoed OF offset as
  // a terminal cursor failure. New Desktop builds own the offset cursor and no
  // longer emit this error, but existing failed runs must resume from their last
  // durable 100-dialog checkpoint instead of forcing a destructive full rescan.
  "DIALOG_DISCOVERY_CURSOR_STALLED",
]);

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function list(value) { return Array.isArray(value) ? value : []; }
function clean(value, max = 500) {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, max) : null;
}
function integer(value, fallback = 0, min = 0, max = 2_000_000_000) {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) ? Math.max(min, Math.min(max, parsed)) : fallback;
}
function dateOrNull(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}
const {
  purchaseIdempotencyKey,
  evaluateIncrementalStop,
} = require("./dialog-intelligence-domain");

async function assertCreator(db, agencyId, creatorId) {
  const creator = await db.creatorAccount.findFirst({
    where: { id: creatorId, agencyId, deletedAt: null },
    select: { id: true, agencyId: true, remoteId: true, status: true },
  });
  if (!creator) {
    const error = new Error("Creator not found");
    error.code = "CREATOR_NOT_FOUND";
    error.status = 404;
    throw error;
  }
  return creator;
}

async function moduleControl(db, agencyId) {
  const row = await db.moduleSetting.findUnique({
    where: { agencyId_moduleKey: { agencyId, moduleKey: "dialog_intelligence" } },
  });
  return {
    enabled: row?.enabled !== false,
    config: object(row?.config),
    status: row?.status || "active",
  };
}

function jobContinuationValue(value) {
  const continuation = object(value);
  if (continuation.driverPhase === "execute") return object(continuation.jobContinuation);
  return continuation;
}

function nonNegativeIntegerOrNull(value) {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

async function finalDialogDiscoveryCommit(db, runId) {
  const cleanRunId = clean(runId, 160);
  if (!cleanRunId || !db?.dialogScanChunkCommit) return null;
  // hasMore has a database default of false, so require the compact result JSON
  // to explicitly carry hasMore=false as well. This prevents an ancient or
  // malformed commit that omitted the field from being mistaken for the tail.
  if (typeof db.dialogScanChunkCommit.findMany === "function") {
    const rows = await db.dialogScanChunkCommit.findMany({
      where: { runId: cleanRunId, mode: "discovery", hasMore: false },
      orderBy: { committedAt: "desc" },
      take: 20,
    });
    return (rows || []).find((row) => object(row?.result).hasMore === false) || null;
  }
  if (typeof db.dialogScanChunkCommit.findFirst === "function") {
    const row = await db.dialogScanChunkCommit.findFirst({
      where: { runId: cleanRunId, mode: "discovery", hasMore: false },
      orderBy: { committedAt: "desc" },
    });
    return object(row?.result).hasMore === false ? row : null;
  }
  return null;
}

/**
 * A discovery page with hasMore=false is the durable terminal boundary. Every
 * dialog row in that page has already been committed in the same transaction,
 * so a lost Desktop completion request must not leave the creator forever in
 * SCHEDULED/QUEUED after the complete list is already frozen.
 *
 * Only an unclaimed scheduled job or an expired claimed lease is repaired. A
 * live worker keeps ownership and finishes through the normal fenced path.
 */
async function finalizeCommittedDialogDiscoveryTx(db, input = {}) {
  const agencyId = clean(input.agencyId, 160);
  const creatorId = clean(input.creatorId, 160);
  if (!agencyId || !creatorId) return { finalized: false, reason: "missing_scope" };

  const run = input.run || await db.dialogScanRun.findFirst({
    where: { agencyId, creatorId, dialogId: "__dialog_discovery__" },
    orderBy: { createdAt: "desc" },
  });
  if (!run) return { finalized: false, reason: "no_discovery_run" };

  const now = dateOrNull(input.now) || new Date();
  const job = run.jobId && typeof db.jobInstance?.findUnique === "function"
    ? await db.jobInstance.findUnique({ where: { id: run.jobId } })
    : null;
  const runStatus = clean(run.status, 40)?.toUpperCase() || null;
  const jobStatus = clean(job?.status, 40)?.toUpperCase() || null;
  if (runStatus === "COMPLETED" && !["SCHEDULED", "CLAIMED"].includes(jobStatus)) {
    return { finalized: false, reason: "already_completed", runId: run.id, jobId: job?.id || null };
  }
  if (!["QUEUED", "RUNNING", "COMPLETED"].includes(runStatus)) {
    return { finalized: false, reason: `run_${String(runStatus || "unknown").toLowerCase()}`, runId: run.id, jobId: job?.id || null };
  }

  const terminalCommit = await finalDialogDiscoveryCommit(db, run.id);
  if (!terminalCommit) return { finalized: false, reason: "terminal_boundary_not_committed", runId: run.id };

  const leaseUntil = dateOrNull(job?.leaseUntil);
  const liveClaim = jobStatus === "CLAIMED" && leaseUntil && leaseUntil.getTime() > now.getTime();
  if (liveClaim) {
    return { finalized: false, reason: "live_worker_finishing", runId: run.id, jobId: job.id };
  }
  if (["CANCELLED", "CANCELED", "FAILED"].includes(jobStatus)) {
    return { finalized: false, reason: `terminal_job_${jobStatus.toLowerCase()}`, runId: run.id, jobId: job.id };
  }

  const commitResult = object(terminalCommit.result);
  const runProgress = object(run.progress);
  const completionResult = {
    ...runProgress,
    ...commitResult,
    runId: run.id,
    mode: "discovery",
    hasMore: false,
    pages: Math.max(integer(run.pagesProcessed, 0), integer(runProgress.pages, 0), integer(commitResult.page, 0)),
    dialogsFound: Math.max(
      integer(run.purchaseSignals, 0),
      integer(runProgress.dialogsFound ?? runProgress.dialogs, 0),
      integer(commitResult.discovered, 0),
    ),
  };

  if (job && ["SCHEDULED", "CLAIMED"].includes(jobStatus)) {
    const where = jobStatus === "SCHEDULED"
      ? { id: job.id, status: "SCHEDULED" }
      : { id: job.id, status: "CLAIMED", OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] };
    const updated = await db.jobInstance.updateMany({
      where,
      data: {
        status: "DONE",
        completedAt: now,
        continuation: null,
        progress: completionResult,
        result: completionResult,
        lastProgressAt: now,
        claimedAt: null,
        claimedByDeviceId: null,
        leaseUntil: null,
        leaseTokenHash: null,
        workId: null,
        lastError: null,
      },
    });
    if (!updated.count) {
      return { finalized: false, reason: "job_ownership_changed", runId: run.id, jobId: job.id };
    }
  }

  if (clean(run.status, 40)?.toUpperCase() !== "COMPLETED") {
    await db.dialogScanRun.update({
      where: { id: run.id },
      data: {
        status: "COMPLETED",
        completedAt: now,
        progress: completionResult,
        lastError: null,
      },
    });
  }
  await db.dialogScanState.updateMany({
    where: { agencyId, creatorId, dialogId: "__dialog_discovery__" },
    data: { status: "READY", activeRunId: null, activeJobId: null, lastError: null },
  });
  return {
    finalized: true,
    reason: "terminal_boundary_finalized",
    runId: run.id,
    jobId: job?.id || null,
    generation: integer(run.generation, 0),
    completionResult,
  };
}

async function durableDialogDiscoveryCheckpoint(db, input) {
  const run = input?.run;
  if (!run?.id || typeof db?.dialogScanChunkCommit?.findMany !== "function") return null;
  const commits = await db.dialogScanChunkCommit.findMany({
    where: { runId: run.id, mode: "discovery" },
    select: { cursorOut: true, page: true },
    take: 10_000,
  });
  let offset = -1;
  let page = 0;
  for (const commit of commits || []) {
    const cursorOut = nonNegativeIntegerOrNull(commit?.cursorOut);
    if (cursorOut == null) continue;
    const nextPage = integer(commit?.page, 0) + 1;
    if (cursorOut > offset) {
      offset = cursorOut;
      page = nextPage;
    } else if (cursorOut === offset) {
      page = page > 0 ? Math.min(page, nextPage) : nextPage;
    }
  }
  if (offset < 0) return null;

  const runProgress = object(run.progress);
  const runContinuation = object(run.continuation);
  let dialogsFound = Math.max(
    integer(runProgress.dialogsFound ?? runProgress.dialogs, 0),
    integer(runContinuation.dialogsFound, 0),
  );
  if (typeof db?.dialogScanState?.count === "function") {
    const generation = integer(input.generation ?? run.generation, run.generation || 0);
    const count = await db.dialogScanState.count({
      where: {
        agencyId: input.agencyId,
        creatorId: input.creatorId,
        dialogId: { not: "__dialog_discovery__" },
        generation,
      },
    });
    dialogsFound = Math.max(dialogsFound, integer(count, 0));
  }
  return { offset, page, dialogsFound };
}

function discoveryResumeContinuation({ resumeContinuation, fallbackResumeContinuation, checkpoint }) {
  const resume = object(resumeContinuation);
  const fallback = object(fallbackResumeContinuation);
  let merged = Object.keys(resume).length ? { ...resume } : { ...fallback };
  for (const key of ["stage", "mode", "dialogId", "offset", "page", "childMode", "dialogsFound", "maxPages"]) {
    if (merged[key] == null && fallback[key] != null) merged[key] = fallback[key];
  }
  if (checkpoint && integer(merged.offset, 0) < checkpoint.offset) {
    merged = {
      ...merged,
      offset: checkpoint.offset,
      page: checkpoint.page,
      dialogsFound: Math.max(integer(merged.dialogsFound, 0), checkpoint.dialogsFound),
      emptyPageAttempts: 0,
      tailProbeBaseOffset: null,
      tailProbeIndex: 0,
    };
  }
  return merged;
}

async function enqueueReconciliationTarget(db, input) {
  const agencyId = clean(input.agencyId, 160);
  const creatorId = clean(input.creatorId, 160);
  const dialogId = clean(input.dialogId, 180);
  const messageId = clean(input.messageId ?? input.targetMessageId, 240);
  if (!agencyId || !creatorId || !dialogId || !messageId) return null;
  const now = new Date();
  return db.dialogReconciliationTarget.upsert({
    where: { creatorId_dialogId_messageId: { creatorId, dialogId, messageId } },
    create: {
      agencyId,
      creatorId,
      dialogId,
      messageId,
      fanId: clean(input.fanId, 160),
      source: clean(input.source, 80) || "targeted_reconciliation",
      status: "PENDING",
      priority: integer(input.priority, 120, 0, 200),
      requestedAt: now,
    },
    update: {
      fanId: clean(input.fanId, 160) || undefined,
      source: clean(input.source, 80) || undefined,
      status: "PENDING",
      priority: integer(input.priority, 120, 0, 200),
      requestedAt: now,
      resolvedAt: null,
      lastError: null,
    },
  });
}

async function nextReconciliationTarget(db, input) {
  return db.dialogReconciliationTarget.findFirst({
    where: {
      agencyId: input.agencyId,
      creatorId: input.creatorId,
      dialogId: input.dialogId,
      status: "PENDING",
      ...(input.excludeMessageId ? { messageId: { not: input.excludeMessageId } } : {}),
    },
    orderBy: [{ priority: "desc" }, { requestedAt: "asc" }, { id: "asc" }],
  });
}

async function touchReconciliationTarget(db, target) {
  if (!target?.id) return null;
  return db.dialogReconciliationTarget.update({
    where: { id: target.id },
    data: { attempts: { increment: 1 }, lastAttemptAt: new Date(), lastError: null },
  });
}

function targetedContinuation(target, resumeState, knownMessageThreshold) {
  return {
    stage: "TARGETED_RECONCILIATION",
    mode: "targeted",
    dialogId: target.dialogId,
    cursor: null,
    offset: 0,
    page: 0,
    targetMessageId: target.messageId,
    targetReceiptId: randomUUID(),
    watermark: clean(object(resumeState).watermark, 240),
    watermarkAt: clean(object(resumeState).watermarkAt, 80),
    watermarkReached: object(resumeState).watermarkReached === true,
    knownUnchangedStreak: 0,
    knownMessageThreshold,
    maxPages: 1,
    resumeState: object(resumeState),
  };
}

function isTargetedMode(mode) { return mode === "targeted" || mode === "reconcile"; }

async function detachTargetFromHistoryState(db, { agencyId, creatorId, dialogId, runId }) {
  const state = await db.dialogScanState.findUnique({ where: { creatorId_dialogId: { creatorId, dialogId } } });
  if (!state || state.activeRunId !== runId) return;
  // Repair only the pointer written by an older targeted-job build. A batch
  // that already owns this dialog must retain its plan, progress and watermark.
  await db.dialogScanState.updateMany({
    where: { agencyId, creatorId, dialogId, activeRunId: runId },
    data: {
      status: state.status === "PAUSED" ? "PAUSED" : state.initialScanComplete && !state.incrementalGapOpen ? "READY" : "PLANNED",
      scanMode: state.initialScanComplete ? "incremental" : "initial",
      activeRunId: null, activeJobId: null, lastError: null,
    },
  });
}

async function scheduleDialogScanTx(db, input) {
  const agencyId = clean(input.agencyId, 160);
  const creatorId = clean(input.creatorId, 160);
  const dialogId = clean(input.dialogId, 180);
  if (!agencyId || !creatorId || !dialogId) throw new Error("agencyId, creatorId and dialogId are required");
  await assertCreator(db, agencyId, creatorId);
  const control = await moduleControl(db, agencyId);
  if (!control.enabled) return { ok: true, created: false, reason: "module_disabled" };

  // Serialize creation for this dialog. Progress/completion only take the job
  // row lock, so they never wait for this scheduling-only advisory lock.
  await lockDbAdvisoryXact({ db, key: `dialog-schedule:${agencyId}:${creatorId}:${dialogId}` });
  const state = await db.dialogScanState.findUnique({ where: { creatorId_dialogId: { creatorId, dialogId } } });
  const requestedMode = clean(input.mode, 40) || (state?.initialScanComplete ? "incremental" : "initial");
  const mode = requestedMode === "full" ? "initial" : requestedMode;
  const now = new Date();
  const requestedPriority = integer(input.priority, mode === "targeted" ? 160 : 70, 0, 200);
  const targetMessageId = clean(input.targetMessageId, 240);
  if (isTargetedMode(mode) && !targetMessageId) throw Object.assign(new Error("Targeted reconciliation requires a message id"), { code: "DIALOG_TARGET_REQUIRED" });
  let active = await db.dialogScanRun.findFirst({
    where: { agencyId, creatorId, dialogId, status: { in: ACTIVE_RUN_STATUSES } },
    orderBy: { createdAt: "desc" },
  });

  // Explicit non-destructive starts may recover a terminal job from its
  // last committed continuation. This is intentionally narrow: explicit full
  // rescans still create a clean generation, while transient/retryable failures
  // (including an OF empty page that still advertises hasMore=true) continue
  // from the durable offset instead of throwing away thousands of list pages.
  if (!active && input.forceChildFull !== true && !isTargetedMode(mode)) {
    const latestRun = await db.dialogScanRun.findFirst({
      where: { agencyId, creatorId, dialogId, mode: { notIn: ["targeted", "reconcile"] } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    // A successful replacement has superseded an older failed episode. Only
    // the current history attempt can stop recovery; targeted reconciliation
    // has its own queue and cannot retire or resurrect that history budget.
    const failedRun = latestRun?.status === "FAILED" ? latestRun : null;
    const failedJob = failedRun?.jobId
      ? await db.jobInstance.findUnique({ where: { id: failedRun.jobId } })
      : null;
    const failure = object(object(failedJob?.result).failure);
    const failureCode = clean(failure.code, 160);
    const checkpointRecoverable = failure.retryable === true
      || RECOVERABLE_DISCOVERY_FAILURE_CODES.has(failureCode);
    const independentEpisode = failedRun && clean(input.source, 80) === "offline_gap_recovery"
      ? await require("./dialog-recovery-episode-authority").independentEpisode(db, {
        agencyId, creatorId, failedRun, now: dateOrNull(input.dialogRecoveryEpisode?.targetAt) || now,
      }) : null;
    if (independentEpisode) input = { ...input, dialogRecoveryEpisode: independentEpisode };
    if (failedRun && !isTargetedMode(mode) && input.allowTerminalRetry !== true && !independentEpisode) {
      return { ok: true, created: false, reason: "recovery_stopped", run: failedRun, job: failedJob };
    }
    if (failedRun && checkpointRecoverable && !independentEpisode) active = failedRun;
  }

  let activeJob = null;
  if (active?.jobId) {
    // Same lock order as progress/completion: job, then reconciliation target.
    // A completion may have won while this scheduler waited for the row.
    await db.$queryRawUnsafe('SELECT "id" FROM "JobInstance" WHERE "id"=$1 FOR UPDATE', active.jobId);
    activeJob = await db.jobInstance.findUnique({ where: { id: active.jobId } });
    active = await db.dialogScanRun.findUnique({ where: { id: active.id } });
    if (active && ![...ACTIVE_RUN_STATUSES, "FAILED"].includes(active.status)) active = null;
    if (active && activeJob?.status === "FAILED" && !isTargetedMode(mode) && input.allowTerminalRetry !== true) {
      return { ok: true, created: false, reason: "recovery_stopped", run: active, job: activeJob };
    }
  }
  const durableTarget = isTargetedMode(mode) && targetMessageId
    ? await enqueueReconciliationTarget(db, { agencyId, creatorId, dialogId,
        messageId: targetMessageId, fanId: input.fanId, source: input.source, priority: requestedPriority })
    : null;

  if (active) {
    if (durableTarget && !isTargetedMode(active.mode) && activeJob?.status === "SCHEDULED") {
      // This legacy full-history job is no longer claimable. Keep its history
      // checkpoint in DialogScanState and use the run for the pending target.
      const continuation = targetedContinuation(durableTarget, {}, integer(input.knownMessageThreshold, 3, 1, 100));
      const params = { ...object(activeJob.params), mode: "targeted", targetMessageId: durableTarget.messageId };
      const changed = await db.jobInstance.updateMany({
        where: { id: activeJob.id, status: "SCHEDULED", leaseRevision: activeJob.leaseRevision },
        data: { params, continuation, priority: requestedPriority, nextRunAt: now, lastError: null },
      });
      if (changed.count !== 1) throw Object.assign(new Error("Dialog target scheduling raced a claim"), { code: "DIALOG_TARGET_SCHEDULE_CONFLICT" });
      active = await db.dialogScanRun.update({ where: { id: active.id }, data: { mode: "targeted", continuation, status: "QUEUED", lastError: null } });
      await detachTargetFromHistoryState(db, { agencyId, creatorId, dialogId, runId: active.id });
      return { ok: true, created: false, reason: "targeted_reconciliation_queued", run: active, job: { ...activeJob, params, continuation } };
    }
    if (isTargetedMode(active.mode)) await detachTargetFromHistoryState(db, { agencyId, creatorId, dialogId, runId: active.id });
    if (activeJob && ["SCHEDULED", "CLAIMED"].includes(activeJob.status)) {
      const params = object(activeJob.params);
      const demand = await updatePlannedJobDemand({
        db,
        publish: false,
        job: activeJob,
        priority: requestedPriority,
        nextRunAt: now,
        params: {
          ...params,
          lastPriorityReason: clean(input.source, 80) || "dialog_open",
          lastPriorityAt: now.toISOString(),
        },
      });
      const updatedJob = demand.job || activeJob;
      await db.dialogScanRun.update({
        where: { id: active.id },
        data: { status: active.status === "PAUSED" ? "QUEUED" : undefined, pausedAt: active.status === "PAUSED" ? null : undefined, lastError: null },
      });
      if (!isTargetedMode(active.mode)) await db.dialogScanState.updateMany({
        where: { creatorId, dialogId },
        data: { status: activeJob.status === "CLAIMED" ? "RUNNING" : "QUEUED", activeRunId: active.id, activeJobId: activeJob.id, lastError: null },
      });
      return {
        ok: true,
        created: false,
        reason: durableTarget ? "targeted_reconciliation_queued" : "active_run_reprioritized",
        run: active,
        job: updatedJob,
      };
    }

    // Resume the same durable run and continuation instead of replacing it.
    const resumeContinuation = object(active.continuation);
    const activeProgress = object(active.progress);
    const activeJobParams = object(activeJob?.params);
    const fallbackResumeContinuation = {
      stage: active.mode === "discovery"
        ? "DIALOG_DISCOVERY"
        : active.mode === "targeted" ? "TARGETED_RECONCILIATION" : "DIALOG_SCAN",
      mode: active.mode,
      dialogId,
      // Chat pagination always starts from the newest page. A saved page cursor
      // is used only to resume an interrupted run; the confirmed watermark is
      // kept separately and must never become the request anchor.
      cursor: active.mode === "initial" ? clean(state?.backwardCursor, 240) : null,
      offset: active.mode === "discovery"
        ? integer(activeProgress.nextOffset ?? object(active.continuation).offset, 0)
        : 0,
      page: integer(active.pagesProcessed ?? activeProgress.pages, 0),
      childMode: active.mode === "discovery"
        ? clean(activeJobParams.childMode ?? input.childMode, 40)
        : null,
      dialogsFound: active.mode === "discovery"
        ? integer(activeProgress.dialogsFound ?? object(active.continuation).dialogsFound, 0)
        : 0,
      watermark: clean(state?.confirmedWatermarkMessageId || state?.forwardCursor || state?.newestMessageId, 240),
      watermarkAt: dateOrNull(state?.confirmedWatermarkAt || state?.newestMessageAt)?.toISOString() || null,
      watermarkReached: false,
      overlapPages: integer(input.overlapPages, 2, 1, 10),
      knownUnchangedStreak: 0,
      knownMessageThreshold: integer(input.knownMessageThreshold, 3, 1, 100),
      maxPages: integer(input.maxPages, active.mode === "initial" ? 5000 : active.mode === "discovery" ? 10000 : 1000, 1, 10000),
    };
    const discoveryCheckpoint = active.mode === "discovery"
      ? await durableDialogDiscoveryCheckpoint(db, {
          agencyId,
          creatorId,
          run: active,
          generation: integer(input.generation, state?.generation || active.generation || 0),
        })
      : null;
    const baseResumeContinuation = active.mode === "discovery"
      ? discoveryResumeContinuation({ resumeContinuation, fallbackResumeContinuation, checkpoint: discoveryCheckpoint })
      : (Object.keys(resumeContinuation).length ? resumeContinuation : fallbackResumeContinuation);
    const scheduledResumeContinuation = durableTarget
      ? targetedContinuation(durableTarget, isTargetedMode(active.mode) ? {} : baseResumeContinuation, fallbackResumeContinuation.knownMessageThreshold)
      : baseResumeContinuation;
    const job = await createPlannedJob({
      db,
      publish: false,
      jobKey: DIALOG_INTELLIGENCE_JOB_KEY,
      scope: "creator",
      creatorId,
      agencyId,
      idempotencyKey: `${DIALOG_INTELLIGENCE_JOB_KEY}:resume:${active.id}:${Date.now()}`,
      params: {
        ...object(activeJob?.params),
        scanRunId: active.id,
        dialogId,
        fanId: clean(input.fanId, 160) || active.fanId || null,
        mode: active.mode,
        ...(active.mode === "discovery" ? { discoveryTraversalVersion: 1 } : {}),
        source: clean(input.source, 80) || "startup_resume",
        pageLimit: integer(input.pageLimit, 50, 1, 100),
        discoveryBatchSize: active.mode === "discovery" ? integer(input.discoveryBatchSize ?? object(activeJob?.params).discoveryBatchSize, 100, 25, 100) : undefined,
        discoveryBatchMaxApiPages: active.mode === "discovery" ? integer(input.discoveryBatchMaxApiPages ?? object(activeJob?.params).discoveryBatchMaxApiPages, 50, 1, 100) : undefined,
        discoveryExecutionTimeBudgetMs: active.mode === "discovery" ? integer(input.discoveryExecutionTimeBudgetMs ?? object(activeJob?.params).discoveryExecutionTimeBudgetMs, 2700000, 60000, 3000000) : undefined,
        overlapPages: integer(input.overlapPages, 2, 0, 10),
        knownMessageThreshold: integer(input.knownMessageThreshold, 3, 1, 100),
        maxPages: integer(input.maxPages, active.mode === "initial" ? 5000 : active.mode === "discovery" ? 10000 : 1000, 1, 10000),
        generation: integer(input.generation, state?.generation || active.generation || 0, 0, 2_000_000_000),
        forceChildFull: input.forceChildFull === true || object(activeJob?.params).forceChildFull === true,
      },
      continuation: scheduledResumeContinuation,
      priority: requestedPriority,
      scheduledAt: now,
      nextRunAt: now,
    });
    const resumedRun = await db.dialogScanRun.update({
      where: { id: active.id },
      data: { jobId: job.id, status: "QUEUED", pausedAt: null, completedAt: null, lastError: null },
    });
    if (!isTargetedMode(active.mode)) await db.dialogScanState.upsert({
      where: { creatorId_dialogId: { creatorId, dialogId } },
      create: {
        agencyId,
        creatorId,
        dialogId,
        fanId: clean(input.fanId, 160),
        status: "QUEUED",
        scanMode: active.mode,
        generation: integer(input.generation, 0),
        activeRunId: active.id,
        activeJobId: job.id,
        incrementalGapOpen: active.mode === "incremental",
      },
      update: {
        fanId: clean(input.fanId, 160) || undefined,
        status: "QUEUED",
        scanMode: active.mode,
        activeRunId: active.id,
        activeJobId: job.id,
        incrementalGapOpen: active.mode === "incremental" ? true : undefined,
        lastError: null,
      },
    });
    return { ok: true, created: false, resumed: true, reason: "durable_run_resumed", run: resumedRun, job };
  }

  const run = await db.dialogScanRun.create({
    data: {
      agencyId, creatorId, dialogId, fanId: clean(input.fanId, 160), mode,
      source: clean(input.source, 80) || "manual", status: "QUEUED",
      generation: integer(input.generation, state?.generation || 0, 0, 2_000_000_000),
      createdByUserId: clean(input.userId, 160),
      progress: { stage: mode === "discovery" ? "DIALOG_DISCOVERY" : mode === "targeted" ? "TARGETED_RECONCILIATION" : "DIALOG_SCAN", pages: 0, messages: 0 },
    },
  });
  const forceFull = requestedMode === "full";
  const initialCursor = clean(input.cursor, 240)
    || (mode === "initial" && !forceFull ? clean(state?.backwardCursor, 240) : null);
  const knownMessageThreshold = integer(input.knownMessageThreshold, 3, 1, 100);
  const maxPages = integer(input.maxPages, mode === "initial" ? 5000 : mode === "discovery" ? 10000 : 1000, 1, 10000);
  const job = await createPlannedJob({
    db,
    publish: false,
    jobKey: DIALOG_INTELLIGENCE_JOB_KEY,
    scope: "creator",
    creatorId,
    agencyId,
    idempotencyKey: `${DIALOG_INTELLIGENCE_JOB_KEY}:${creatorId}:${dialogId}:${run.id}`,
    params: {
      scanRunId: run.id, dialogId, fanId: clean(input.fanId, 160), mode,
      ...(mode === "discovery" ? { discoveryTraversalVersion: 1 } : {}),
      ...(input.dialogRecoveryEpisode ? { dialogRecoveryEpisode: input.dialogRecoveryEpisode } : {}),
      source: clean(input.source, 80) || "manual", pageLimit: integer(input.pageLimit, 50, 1, 100),
      discoveryBatchSize: mode === "discovery" ? integer(input.discoveryBatchSize, 100, 25, 100) : undefined,
      discoveryBatchMaxApiPages: mode === "discovery" ? integer(input.discoveryBatchMaxApiPages, 50, 1, 100) : undefined,
      discoveryExecutionTimeBudgetMs: mode === "discovery" ? integer(input.discoveryExecutionTimeBudgetMs, 2700000, 60000, 3000000) : undefined,
      targetMessageId, childMode: clean(input.childMode, 40) || null,
      forceChildFull: input.forceChildFull === true,
      childPriority: integer(input.childPriority, clean(input.childMode, 40) === "initial" ? 60 : 50, 0, 200),
      overlapPages: integer(input.overlapPages, 2, 0, 10), knownMessageThreshold, maxPages,
      generation: integer(input.generation, state?.generation || 0, 0, 2_000_000_000),
    },
    continuation: {
      stage: mode === "discovery" ? "DIALOG_DISCOVERY" : mode === "targeted" ? "TARGETED_RECONCILIATION" : "DIALOG_SCAN",
      mode, dialogId, cursor: initialCursor, offset: 0, page: 0,
      childMode: clean(input.childMode, 40) || null,
      watermark: clean(state?.confirmedWatermarkMessageId || state?.forwardCursor || state?.newestMessageId, 240),
      watermarkAt: dateOrNull(state?.confirmedWatermarkAt || state?.newestMessageAt)?.toISOString() || null,
      watermarkReached: false,
      overlapPages: integer(input.overlapPages, 2, 1, 10),
      targetMessageId: durableTarget?.messageId || targetMessageId,
      ...(durableTarget ? { targetReceiptId: randomUUID() } : {}),
      knownUnchangedStreak: 0,
      knownMessageThreshold,
      maxPages,
    },
    priority: requestedPriority,
    scheduledAt: now,
    nextRunAt: now,
  });
  const linkedRun = await db.dialogScanRun.update({ where: { id: run.id }, data: { jobId: job.id } });
  if (!isTargetedMode(mode)) await db.dialogScanState.upsert({
    where: { creatorId_dialogId: { creatorId, dialogId } },
    create: {
      agencyId,
      creatorId,
      dialogId,
      fanId: clean(input.fanId, 160),
      status: "QUEUED",
      scanMode: mode,
      generation: integer(input.generation, 0),
      activeRunId: run.id,
      activeJobId: job.id,
      incrementalGapOpen: mode === "incremental",
    },
    update: {
        fanId: clean(input.fanId, 160) || undefined,
        status: "QUEUED",
        scanMode: mode,
        generation: integer(input.generation, state?.generation || 0),
        activeRunId: run.id,
        activeJobId: job.id,
        incrementalGapOpen: mode === "incremental" ? true : undefined,
        lastError: null,
    },
  });
  return { ok: true, created: true, reason: "created", run: linkedRun, job };
}

async function nextCreatorDialogPlanGenerationTx(db, { agencyId, creatorId, requestedGeneration = null }) {
  if (requestedGeneration !== null && requestedGeneration !== undefined) {
    return integer(requestedGeneration, 0, 0, 2_000_000_000);
  }
  // Legacy builds used Unix seconds as the generation, producing values around
  // 1.7 billion. New plans deliberately ignore those legacy timestamp ids and
  // continue a compact monotonic sequence instead.
  const latest = await db.dialogScanRun.findFirst({
    where: { agencyId, creatorId, generation: { lt: 1_000_000_000 } },
    orderBy: [{ generation: "desc" }, { createdAt: "desc" }],
    select: { generation: true },
  });
  return integer(numberOrZero(latest?.generation) + 1, 1, 1, 999_999_999);
}

function numberOrZero(value) {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

async function supersedeCreatorDialogPlanTx(db, { agencyId, creatorId, reason, includeDiscovery = false }) {
  // Never materialize thousands of run/job ids into an interactive transaction.
  // Large creator plans can contain 10k+ rows; the previous `findMany -> IN (...)`
  // path regularly exceeded Prisma's 5s interactive transaction timeout before
  // the replacement discovery run could be created. Set-based updates keep the
  // restart atomic and cover every active row instead of silently truncating at 10k.
  const now = new Date();
  const jobResult = await db.jobInstance.updateMany({
    where: {
      agencyId,
      creatorId,
      jobKey: DIALOG_INTELLIGENCE_JOB_KEY,
      status: { in: ["SCHEDULED", "CLAIMED"] },
    },
    data: {
      status: "CANCELLED",
      completedAt: now,
      lastError: null,
      result: { control: { kind: "superseded", reason, at: now.toISOString() } },
      claimedByDeviceId: null,
      leaseUntil: null,
      leaseTokenHash: null,
      workId: null,
      leaseRevision: { increment: 1 },
    },
  });
  const runResult = await db.dialogScanRun.updateMany({
    where: {
      agencyId,
      creatorId,
      ...(includeDiscovery ? {} : { dialogId: { not: "__dialog_discovery__" } }),
      mode: { in: includeDiscovery ? ["discovery", "initial", "incremental"] : ["initial", "incremental"] },
      status: { in: ACTIVE_RUN_STATUSES },
    },
    data: { status: "CANCELLED", canceledAt: now, completedAt: now, pausedAt: null, lastError: null },
  });
  const stateResult = await db.dialogScanState.updateMany({
    where: {
      agencyId,
      creatorId,
      OR: [
        { status: { in: ACTIVE_RUN_STATUSES } },
        { activeRunId: { not: null } },
        { activeJobId: { not: null } },
      ],
    },
    data: { status: "IDLE", activeRunId: null, activeJobId: null, lastError: null },
  });
  return {
    cancelled: runResult.count,
    cancelledJobs: jobResult.count,
    resetStates: stateResult.count,
  };
}

async function restartCreatorDialogPlanTx(db, input) {
  const agencyId = clean(input.agencyId, 160);
  const creatorId = clean(input.creatorId, 160);
  if (!agencyId || !creatorId) throw new Error("agencyId and creatorId are required");

  await assertCreator(db, agencyId, creatorId);
  const control = await moduleControl(db, agencyId);
  if (!control.enabled) {
    return { ok: true, created: false, reason: "module_disabled", supersededHistoryRuns: 0 };
  }

  const forceChildFull = input.forceChildFull === true;
  if (clean(input.source, 80) === "offline_gap_recovery" && input.allowTerminalRetry !== true) {
    // The automatic gap checker is not an explicit retry command. Check before
    // superseding child state or allocating a new generation, under the same
    // scheduling lock used to create the discovery job.
    await lockDbAdvisoryXact({ db, key: `dialog-schedule:${agencyId}:${creatorId}:__dialog_discovery__` });
    const latest = await db.dialogScanRun.findFirst({
      where: { agencyId, creatorId, dialogId: "__dialog_discovery__" }, orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    if (latest?.status === "FAILED") {
      const next = await require("./dialog-recovery-episode-authority").independentEpisode(db, {
        agencyId, creatorId, failedRun: latest, now: dateOrNull(input.dialogRecoveryEpisode?.targetAt) || new Date(),
      });
      if (!next) return { ok: true, created: false, reason: "recovery_stopped", run: latest, supersededHistoryRuns: 0 };
      input = { ...input, dialogRecoveryEpisode: next };
    }
  }
  const activeDiscovery = await db.dialogScanRun.findFirst({
    where: {
      agencyId,
      creatorId,
      dialogId: "__dialog_discovery__",
      status: { in: ACTIVE_RUN_STATUSES },
    },
    orderBy: { createdAt: "desc" },
  });
  const activeDiscoveryJob = activeDiscovery?.jobId
    ? await db.jobInstance.findUnique({ where: { id: activeDiscovery.jobId } })
    : null;
  const liveFullRescan = forceChildFull
    && activeDiscovery
    && ["QUEUED", "RUNNING"].includes(clean(activeDiscovery.status, 40).toUpperCase())
    && activeDiscoveryJob
    && ["SCHEDULED", "CLAIMED"].includes(clean(activeDiscoveryJob.status, 40).toUpperCase());

  // Full rescan is destructive because it supersedes the current creator plan.
  // A duplicated UI/RPC request, a second Desktop, or a retried POST must never
  // cancel a healthy scan that has already progressed for hours. Operators can
  // still intentionally restart it by pressing Cancel all first; once the live
  // discovery is terminal, a new full generation is created normally.
  if (liveFullRescan) {
    return {
      ok: true,
      created: false,
      reason: "full_rescan_already_active",
      run: activeDiscovery,
      job: activeDiscoveryJob,
      generation: activeDiscovery.generation,
      supersededHistoryRuns: 0,
    };
  }

  const generation = input.generation !== null && input.generation !== undefined
    ? integer(input.generation, 0, 0, 2_000_000_000)
    : (!forceChildFull && activeDiscovery
      ? integer(activeDiscovery.generation, 0, 0, 2_000_000_000)
      : await nextCreatorDialogPlanGenerationTx(db, { agencyId, creatorId }));

  const superseded = forceChildFull
    ? await supersedeCreatorDialogPlanTx(db, {
        agencyId,
        creatorId,
        reason: "superseded by an explicit full dialog rescan",
        includeDiscovery: true,
      })
    : activeDiscovery
      ? { cancelled: 0 }
      : await supersedeCreatorDialogPlanTx(db, {
          agencyId,
          creatorId,
          reason: "superseded by a new complete dialog discovery plan",
          includeDiscovery: false,
        });

  const result = await scheduleDialogScanTx(db, {
    ...input,
    agencyId,
    creatorId,
    dialogId: "__dialog_discovery__",
    mode: "discovery",
    generation,
  });
  return { ...result, generation, supersededHistoryRuns: superseded.cancelled };
}

async function restartCreatorDialogPlan(input) {
  try {
    const result = await runDbTransaction(prisma, (tx) => restartCreatorDialogPlanTx(tx, input), DIALOG_CONTROL_TRANSACTION_OPTIONS);
    if (result?.job?.status === "SCHEDULED") publishPlannedJobAvailable(result.job);
    return result;
  } catch (error) {
    if (error?.code !== "P2002") throw error;
    const active = await prisma.dialogScanRun.findFirst({
      where: {
        agencyId: input.agencyId,
        creatorId: input.creatorId,
        dialogId: "__dialog_discovery__",
        status: { in: ACTIVE_RUN_STATUSES },
      },
      orderBy: { createdAt: "desc" },
    });
    if (!active) throw error;
    const job = active.jobId ? await prisma.jobInstance.findUnique({ where: { id: active.jobId } }) : null;
    return {
      ok: true,
      created: false,
      reason: "concurrent_creator_plan_won",
      run: active,
      job,
      generation: active.generation,
      supersededHistoryRuns: 0,
    };
  }
}

async function scheduleDialogScan(input) {
  try {
    const result = await runDbTransaction(prisma, (tx) => scheduleDialogScanTx(tx, input));
    if (result?.job?.status === "SCHEDULED") publishPlannedJobAvailable(result.job);
    return result;
  } catch (error) {
    if (error?.code !== "P2002") throw error;
    const active = await prisma.dialogScanRun.findFirst({
      where: {
        agencyId: input.agencyId,
        creatorId: input.creatorId,
        dialogId: input.dialogId,
        status: { in: ACTIVE_RUN_STATUSES },
      },
      orderBy: { createdAt: "desc" },
    });
    if (!active) throw error;
    const job = active.jobId ? await prisma.jobInstance.findUnique({ where: { id: active.jobId } }) : null;
    return { ok: true, created: false, reason: "concurrent_scan_won", run: active, job };
  }
}

async function repairRegressedDialogDiscoveryTx(db, input) {
  const agencyId = clean(input.agencyId, 160);
  const creatorId = clean(input.creatorId, 160);
  if (!agencyId || !creatorId) return { ok: true, repaired: false, reason: "missing_scope" };

  const run = await db.dialogScanRun.findFirst({
    where: { agencyId, creatorId, dialogId: "__dialog_discovery__" },
    orderBy: { createdAt: "desc" },
  });
  if (!run?.jobId) return { ok: true, repaired: false, reason: "no_discovery_run" };
  const job = await db.jobInstance.findUnique({ where: { id: run.jobId } });
  if (!job || !["SCHEDULED", "CLAIMED"].includes(clean(job.status, 40).toUpperCase())) {
    return { ok: true, repaired: false, reason: "discovery_not_active" };
  }

  const params = object(job.params);
  const generation = integer(params.generation ?? run.generation, run.generation || 0);
  const jobContinuation = jobContinuationValue(job.continuation);
  const jobProgress = object(job.progress);
  const runContinuation = object(run.continuation);
  const runProgress = object(run.progress);
  // A committed hasMore=false page is terminal, not a regressed cursor. Never
  // turn the tiny completion-handshake gap into a brand-new discovery job.
  if (jobProgress.hasMore === false || runProgress.hasMore === false) {
    const terminalCommit = await finalDialogDiscoveryCommit(db, run.id);
    if (terminalCommit) {
      return {
        ok: true,
        repaired: false,
        reason: "terminal_boundary_already_committed",
        runId: run.id,
        jobId: job.id,
      };
    }
  }
  const currentOffset = nonNegativeIntegerOrNull(jobContinuation.offset)
    ?? nonNegativeIntegerOrNull(jobProgress.nextOffset)
    ?? nonNegativeIntegerOrNull(jobProgress.offset)
    ?? 0;
  const hintedDialogsFound = Math.max(
    integer(jobContinuation.dialogsFound, 0),
    integer(jobProgress.dialogsFound ?? jobProgress.dialogs, 0),
    integer(runContinuation.dialogsFound, 0),
    integer(runProgress.dialogsFound ?? runProgress.dialogs, 0),
  );
  // In a valid offset-based traversal the absolute API offset cannot be lower
  // than the number of unique dialogs already accumulated. Avoid reading the
  // chunk ledger on every status poll unless this monotonicity invariant is
  // actually broken (or a non-empty run somehow returned to offset zero).
  const suspiciousRegression = currentOffset < hintedDialogsFound
    || (currentOffset === 0 && integer(run.pagesProcessed, 0) > 0);
  if (!suspiciousRegression) {
    return { ok: true, repaired: false, reason: "checkpoint_not_suspicious", currentOffset, dialogsFound: hintedDialogsFound };
  }

  const checkpoint = await durableDialogDiscoveryCheckpoint(db, { agencyId, creatorId, run, generation });
  if (!checkpoint || checkpoint.offset <= 0) return { ok: true, repaired: false, reason: "no_durable_checkpoint" };
  if (currentOffset >= checkpoint.offset) {
    return { ok: true, repaired: false, reason: "checkpoint_not_regressed", currentOffset, checkpointOffset: checkpoint.offset };
  }

  const fallback = {
    stage: "DIALOG_DISCOVERY",
    mode: "discovery",
    dialogId: "__dialog_discovery__",
    offset: checkpoint.offset,
    page: checkpoint.page,
    childMode: clean(params.childMode, 40) || clean(runContinuation.childMode, 40) || "initial",
    dialogsFound: checkpoint.dialogsFound,
    maxPages: integer(params.maxPages ?? runContinuation.maxPages, 5000, 1, 10000),
  };
  const repairedContinuation = discoveryResumeContinuation({
    resumeContinuation: { ...runContinuation, ...jobContinuation },
    fallbackResumeContinuation: fallback,
    checkpoint,
  });
  const repairedProgress = {
    ...object(run.progress),
    ...jobProgress,
    stage: "DIALOG_DISCOVERY",
    mode: "discovery",
    pages: checkpoint.page,
    current: checkpoint.page,
    total: Math.max(checkpoint.page, 1),
    dialogs: checkpoint.dialogsFound,
    dialogsFound: checkpoint.dialogsFound,
    dialogsOnPage: 0,
    offset: checkpoint.offset,
    nextOffset: checkpoint.offset,
    hasMore: true,
    message: `Dialog checkpoint restored · page ${checkpoint.page} · offset ${checkpoint.offset}`,
    checkpointRecovered: true,
    checkpointRegressedFrom: currentOffset,
  };
  const now = new Date();
  await db.jobInstance.update({
    where: { id: job.id },
    data: {
      status: "SCHEDULED",
      nextRunAt: now,
      claimedAt: null,
      claimedByDeviceId: null,
      leaseUntil: null,
      leaseTokenHash: null,
      leaseRevision: { increment: 1 },
      workId: null,
      continuation: repairedContinuation,
      progress: repairedProgress,
      lastProgressAt: now,
      completedAt: null,
      lastError: null,
    },
  });
  await db.dialogScanRun.update({
    where: { id: run.id },
    data: {
      status: "QUEUED",
      continuation: repairedContinuation,
      progress: repairedProgress,
      pagesProcessed: checkpoint.page,
      completedAt: null,
      lastError: null,
    },
  });
  await db.dialogScanState.updateMany({
    where: { creatorId, dialogId: "__dialog_discovery__" },
    data: {
      status: "QUEUED",
      activeRunId: run.id,
      activeJobId: job.id,
      lastError: null,
    },
  });
  return {
    ok: true,
    repaired: true,
    reason: "discovery_checkpoint_regression_repaired",
    runId: run.id,
    jobId: job.id,
    fromOffset: currentOffset,
    toOffset: checkpoint.offset,
    page: checkpoint.page,
    dialogsFound: checkpoint.dialogsFound,
  };
}

async function autoRecoverDialogDiscoveryTx(db, input) {
  const agencyId = clean(input.agencyId, 160);
  const creatorId = clean(input.creatorId, 160);
  if (!agencyId || !creatorId) return { ok: true, recovered: false, reason: "missing_scope" };

  const latestRun = await db.dialogScanRun.findFirst({
    where: { agencyId, creatorId, dialogId: "__dialog_discovery__" },
    orderBy: { createdAt: "desc" },
  });
  if (!latestRun || clean(latestRun.status, 40).toUpperCase() !== "FAILED" || !latestRun.jobId) {
    return { ok: true, recovered: false, reason: "no_failed_discovery" };
  }

  // Reading Vault or reconnecting a worker is not authority to replenish an
  // exhausted episode. Only an explicit retry command may resume its saved
  // checkpoint with a new execution budget.
  return { ok: true, recovered: false, reason: "recovery_stopped", runId: latestRun.id, jobId: latestRun.jobId };

}

async function autoRecoverDialogDiscovery(input) {
  return runDbTransaction(prisma, (tx) => autoRecoverDialogDiscoveryTx(tx, input));
}

function dialogHistoryControl(run) {
  const control = object(object(run?.continuation).historyControl);
  return {
    state: clean(control.state, 40)?.toUpperCase() || null,
    reason: clean(control.reason, 500),
    at: clean(control.at, 80),
  };
}

/**
 * A frozen discovery generation may contain legacy IDLE rows after an old
 * cancel/recovery path cleared the execution pointers without returning the
 * dialog to PLANNED. Those rows are neither terminal nor claimable, which used
 * to produce a phantom "pending" count forever. IDLE is valid only when the
 * whole history plan is durably paused/cancelled; otherwise it is repaired back
 * into the frozen batch plan.
 */
async function repairStrandedDialogHistoryStatesTx(db, input = {}) {
  const agencyId = clean(input.agencyId, 160);
  const creatorId = clean(input.creatorId, 160);
  if (!agencyId || !creatorId) return { repaired: 0, reason: "missing_scope", generation: 0 };

  const latestDiscovery = input.latestDiscovery || await db.dialogScanRun.findFirst({
    where: { agencyId, creatorId, dialogId: "__dialog_discovery__" },
    orderBy: { createdAt: "desc" },
  });
  if (!latestDiscovery || clean(latestDiscovery.status, 40)?.toUpperCase() !== "COMPLETED") {
    return { repaired: 0, reason: "discovery_not_complete", generation: integer(latestDiscovery?.generation, 0) };
  }

  const generation = integer(latestDiscovery.generation, 0, 0, 2_000_000_000);
  const control = dialogHistoryControl(latestDiscovery);
  if (["PAUSED", "CANCELLED", "CANCELED"].includes(control.state)) {
    return { repaired: 0, reason: `history_${control.state.toLowerCase()}`, generation, control };
  }

  const result = await db.dialogScanState.updateMany({
    where: {
      agencyId,
      creatorId,
      generation,
      dialogId: { notIn: ["__dialog_discovery__", "__dialog_history_batch__"] },
      status: "IDLE",
      activeRunId: null,
      activeJobId: null,
    },
    data: { status: "PLANNED", lastError: null },
  });
  return {
    repaired: result.count,
    reason: result.count > 0 ? "stranded_idle_replanned" : "no_stranded_idle",
    generation,
    control,
  };
}

/**
 * Discovery freezes a durable PLANNED list. Desktop claims that list in
 * batches and feeds every dialog id to the existing local CRM scanner. Status
 * polling must never materialize a per-dialog JobInstance. It only removes
 * legacy attempts left by older builds so they cannot keep rows RUNNING and
 * block the batch claimant forever.
 */
async function autoRecoverDialogHistoryTx(db, input) {
  const agencyId = clean(input.agencyId, 160);
  const creatorId = clean(input.creatorId, 160);
  if (!agencyId || !creatorId) return { ok: true, recovered: false, reason: "missing_scope" };

  const latestDiscovery = await db.dialogScanRun.findFirst({
    where: { agencyId, creatorId, dialogId: "__dialog_discovery__" },
    orderBy: { createdAt: "desc" },
  });
  if (!latestDiscovery || clean(latestDiscovery.status, 40).toUpperCase() !== "COMPLETED") {
    return { ok: true, recovered: false, reason: "discovery_not_complete" };
  }

  const generation = integer(latestDiscovery.generation, 0, 0, 2_000_000_000);
  const stranded = await repairStrandedDialogHistoryStatesTx(db, {
    agencyId,
    creatorId,
    latestDiscovery,
  });
  let cleanedLegacyRuns = 0;

  // Older releases created one JobInstance per dialog. Cancel every remaining
  // attempt from the current frozen generation and return its dialog to
  // PLANNED. The synthetic batch run is deliberately excluded.
  for (let guard = 0; guard < 1_000; guard += 1) {
    const legacyRun = await db.dialogScanRun.findFirst({
      where: {
        agencyId,
        creatorId,
        dialogId: { notIn: ["__dialog_discovery__", "__dialog_history_batch__"] },
        mode: { notIn: ["targeted", "reconcile"] },
        generation,
        status: { in: ACTIVE_RUN_STATUSES },
      },
      orderBy: { createdAt: "asc" },
    });
    if (!legacyRun || legacyRun.dialogId === "__dialog_history_batch__") break;

    const legacyJob = legacyRun.jobId
      ? await db.jobInstance.findUnique({ where: { id: legacyRun.jobId } })
      : null;
    if (legacyJob && ["SCHEDULED", "CLAIMED"].includes(clean(legacyJob.status, 40).toUpperCase())) {
      const jobData = {
        status: "CANCELLED",
        completedAt: new Date(),
        leaseUntil: null,
        claimedAt: null,
        claimedByDeviceId: null,
        leaseTokenHash: null,
        workId: null,
        lastError: "LEGACY_PER_DIALOG_JOB_REPLACED_BY_BATCH",
      };
      if (typeof db.jobInstance.updateMany === "function") {
        await db.jobInstance.updateMany({ where: { id: legacyJob.id }, data: jobData });
      } else if (typeof db.jobInstance.update === "function") {
        await db.jobInstance.update({ where: { id: legacyJob.id }, data: jobData });
      }
    }

    await db.dialogScanRun.update({
      where: { id: legacyRun.id },
      data: {
        status: "FAILED",
        completedAt: new Date(),
        lastError: "LEGACY_PER_DIALOG_RUN_REPLANNED_FOR_BATCH",
      },
    });
    await db.dialogScanState.updateMany({
      where: { agencyId, creatorId, dialogId: legacyRun.dialogId },
      data: {
        status: "PLANNED",
        activeRunId: null,
        activeJobId: null,
        lastError: null,
      },
    });
    cleanedLegacyRuns += 1;
  }

  const planned = await db.dialogScanState.findFirst({
    where: {
      agencyId,
      creatorId,
      dialogId: { notIn: ["__dialog_discovery__", "__dialog_history_batch__"] },
      generation,
      status: "PLANNED",
    },
    orderBy: [{ updatedAt: "asc" }, { dialogId: "asc" }],
  });
  if (!planned) {
    return {
      ok: true,
      recovered: cleanedLegacyRuns > 0 || stranded.repaired > 0,
      reason: stranded.reason === "history_paused" || stranded.reason === "history_cancelled" || stranded.reason === "history_canceled"
        ? stranded.reason
        : "history_plan_drained",
      cleanedLegacyRuns,
      repairedStrandedStates: stranded.repaired,
      generation,
    };
  }

  return {
    ok: true,
    recovered: cleanedLegacyRuns > 0 || stranded.repaired > 0,
    reason: "history_batch_ready",
    repairedStrandedStates: stranded.repaired,
    runId: null,
    jobId: null,
    dialogId: planned.dialogId,
    generation,
    cleanedLegacyRuns,
  };
}

async function autoRecoverDialogHistory(input) {
  return runDbTransaction(prisma, (tx) => autoRecoverDialogHistoryTx(tx, input));
}

// Raw messages, purchase facts and server Vault projections were retired from
// the current product generation. Current Dialog Intelligence persists only
// orchestration/checkpoint metadata; message and purchase truth stays in the
// Desktop dialog-messages.sqlite authority.

async function scheduleNextPlannedDialogTx(db, input) {
  const agencyId = clean(input.agencyId, 160);
  const creatorId = clean(input.creatorId, 160);
  const generation = integer(input.generation, 0);
  const childMode = clean(input.childMode, 40) || "initial";
  if (!agencyId || !creatorId) return { created: false, reason: "missing_scope" };

  // A creator plan is deliberately sequential: there may be only one live
  // history run for the current generation. Old builds could leave a run in
  // QUEUED/RUNNING after its JobInstance was already cancelled or deleted.
  // Such an orphan must not block the whole plan forever.
  for (let guard = 0; guard < 100; guard += 1) {
    const active = await db.dialogScanRun.findFirst({
      where: {
        agencyId,
        creatorId,
        dialogId: { not: "__dialog_discovery__" },
        generation,
        status: { in: ACTIVE_RUN_STATUSES },
      },
      orderBy: { createdAt: "asc" },
    });
    if (!active) break;
    if (active.status === "PAUSED") {
      return { created: false, reason: "history_plan_paused", run: active };
    }
    const activeJob = active.jobId
      ? await db.jobInstance.findUnique({ where: { id: active.jobId } })
      : null;
    if (activeJob && ["SCHEDULED", "CLAIMED"].includes(activeJob.status)) {
      return { created: false, reason: "history_job_active", run: active, job: activeJob };
    }

    const orphanReason = "orphaned history run recovered: active run has no live job";
    await db.dialogScanRun.update({
      where: { id: active.id },
      data: { status: "FAILED", completedAt: new Date(), lastError: orphanReason },
    });
    // The dead execution attempt is terminal for audit purposes, but the dialog
    // itself is not a failed scan. Put it back into the frozen plan so it is
    // retried by a fresh JobInstance and the final Never Used projection can
    // still become authoritative without a manual full rebuild.
    await db.dialogScanState.updateMany({
      where: { creatorId, dialogId: active.dialogId },
      data: {
        status: "PLANNED",
        activeRunId: null,
        activeJobId: null,
        lastError: null,
      },
    });
  }

  const planned = await db.dialogScanState.findFirst({
    where: {
      agencyId,
      creatorId,
      dialogId: { not: "__dialog_discovery__" },
      generation,
      status: "PLANNED",
      ...(childMode === "initial" ? { initialScanComplete: false } : {}),
    },
    // updatedAt is refreshed while discovery walks the list page-by-page, so
    // this preserves the frozen discovery order much better than the row's
    // original creation date (which may be months old).
    orderBy: [{ updatedAt: "asc" }, { dialogId: "asc" }],
  });
  if (!planned) return { created: false, reason: "history_plan_drained" };

  return scheduleDialogScanTx(db, {
    agencyId,
    creatorId,
    dialogId: planned.dialogId,
    fanId: planned.fanId,
    mode: childMode === "initial" && planned.initialScanComplete ? "incremental" : childMode,
    source: clean(input.source, 80) || "dialog_discovery_plan",
    priority: integer(input.priority, childMode === "initial" ? 60 : 50, 0, 200),
    generation,
    overlapPages: integer(input.overlapPages, 2, 0, 10),
    knownMessageThreshold: integer(input.knownMessageThreshold, 3, 1, 100),
    maxPages: integer(input.maxPages, childMode === "initial" ? 5000 : 1000, 1, 10000),
  });
}

function discoveryMarker(row) {
  return {
    messageId: clean(row.latestMessageId ?? row.lastMessageId, 240),
    messageAt: dateOrNull(row.latestMessageAt ?? row.lastMessageAt),
  };
}

function knownDialogMarker(state) {
  return {
    messageId: clean(state?.confirmedWatermarkMessageId || state?.newestMessageId, 240),
    messageAt: dateOrNull(state?.confirmedWatermarkAt || state?.newestMessageAt),
  };
}

function markerChanged(state, row) {
  const incoming = discoveryMarker(row);
  const known = knownDialogMarker(state);
  const lastSuccessfulScanAt = dateOrNull(state?.lastIncrementalScanAt || state?.lastFullScanAt);
  if (incoming.messageId) {
    if (known.messageId) return incoming.messageId !== known.messageId;
    if (incoming.messageAt && known.messageAt) return incoming.messageAt.getTime() > known.messageAt.getTime();
    // Existing installations completed their first 16k-dialog pass before the
    // backend stored message-id watermarks. If the list marker predates that
    // proven full-scan completion, the local SQLite history already contains it
    // and a one-time 16k-dialog delta sweep would be pure waste. A marker newer
    // than the successful scan still plans a normal incremental read.
    if (incoming.messageAt && lastSuccessfulScanAt) {
      return incoming.messageAt.getTime() > lastSuccessfulScanAt.getTime();
    }
    return true;
  }
  if (incoming.messageAt) {
    if (!known.messageAt) return true;
    return incoming.messageAt.getTime() > known.messageAt.getTime();
  }
  return null;
}

function discoveryPlanDecision(state, row, { childMode, forceChildFull, generation }) {
  if (!state) {
    return { shouldPlan: true, scanMode: 'initial', nextStatus: 'PLANNED', reason: 'new_dialog' };
  }
  const currentStatus = clean(state.status, 40).toUpperCase();
  const initialComplete = state.initialScanComplete === true;
  // Provider closure and an exhausted retry budget belong to one plan.
  // A new discovery may observe a reopened chat with an unchanged head.
  if (state.dialogRetryState?.attempts > 0 && state.dialogRetryState.generation !== generation) {
    return { shouldPlan: true, scanMode: forceChildFull || !initialComplete ? 'initial' : 'incremental',
      nextStatus: 'PLANNED', reason: 'recheck_availability' };
  }
  if (childMode === 'initial') {
    const shouldPlan = forceChildFull || !initialComplete;
    return {
      shouldPlan,
      scanMode: 'initial',
      nextStatus: shouldPlan ? 'PLANNED' : (currentStatus === 'UNAVAILABLE' ? 'UNAVAILABLE' : 'READY'),
      reason: shouldPlan ? (forceChildFull ? 'forced_full' : 'initial_incomplete') : 'initial_already_complete',
    };
  }

  if (!initialComplete) {
    const changed = markerChanged(state, row);
    if (currentStatus === 'UNAVAILABLE' && changed !== true) {
      return { shouldPlan: false, scanMode: 'initial', nextStatus: 'UNAVAILABLE', reason: 'unavailable_unchanged' };
    }
    return { shouldPlan: true, scanMode: 'initial', nextStatus: 'PLANNED', reason: 'initial_incomplete' };
  }

  const changed = markerChanged(state, row);
  if (currentStatus === 'UNAVAILABLE') {
    return changed === true
      ? { shouldPlan: true, scanMode: 'incremental', nextStatus: 'PLANNED', reason: 'unavailable_changed' }
      : { shouldPlan: false, scanMode: 'incremental', nextStatus: 'UNAVAILABLE', reason: changed === false ? 'unavailable_unchanged' : 'unavailable_without_marker' };
  }
  if (changed === false) {
    // Status is not evidence that the OF head changed. Old interrupted plans and
    // legacy IDLE/FAILED rows must collapse back to READY when the chat-list head
    // is identical to the confirmed local SQLite watermark.
    return { shouldPlan: false, scanMode: 'incremental', nextStatus: 'READY', reason: 'watermark_unchanged' };
  }
  if (changed === true) {
    return { shouldPlan: true, scanMode: 'incremental', nextStatus: 'PLANNED', reason: 'watermark_changed' };
  }
  return {
    shouldPlan: true,
    scanMode: 'incremental',
    nextStatus: 'PLANNED',
    reason: state.incrementalGapOpen === true ? 'unfinished_incremental_without_marker' : 'watermark_unknown',
  };
}

async function applyDialogDiscoveryChunk({ db, job, deviceId, chunkResult }) {
  const chunk = object(chunkResult);
  const params = object(job.params);
  const runId = clean(chunk.runId ?? params.scanRunId, 160);
  const chunkKey = clean(chunk.chunkKey, 320);
  const discoveryDialogId = clean(params.dialogId, 180) || "__dialog_discovery__";
  if (!job.agencyId || !job.creatorId || !runId || !chunkKey) throw new Error("Dialog discovery chunk scope is incomplete");
  const existing = await db.dialogScanChunkCommit.findUnique({ where: { runId_chunkKey: { runId, chunkKey } } });
  if (existing) return { ...object(existing.result), duplicate: true, replayedCommit: true, chunkId: existing.id };
  const run = await db.dialogScanRun.findFirst({ where: { id: runId, creatorId: job.creatorId, agencyId: job.agencyId } });
  if (!run) throw new Error("Dialog discovery run not found");
  const sourcePageAdvance = await require("./dialog-discovery-page-authority").commitDiscoveryPages(db, job, run, chunk);
  const childMode = clean(chunk.childMode ?? params.childMode, 40) || "incremental";
  const forceChildFull = chunk.forceChildFull === true || params.forceChildFull === true;
  const generation = integer(params.generation ?? run.generation, run.generation || 0);
  // Desktop queues compact discovery results in asynchronous batches of up to
  // 100 dialogs while its OnlyFans pagination continues without waiting for us.
  // Keep the legacy per-row path only for test doubles / old Prisma adapters;
  // real PostgreSQL uses one findMany + createMany + at most two updateMany calls.
  //
  // FUTURE SERVER MIGRATION FOUNDATION: this function deliberately accepts a
  // transport-neutral discovery plan. Raw conversations are collected through the dedicated Dialogs API;
  // a future server scanner/storage tier can be attached behind this boundary.
  const uniqueDialogs = new Map();
  for (const raw of list(chunk.dialogs).slice(0, 500)) {
    const row = object(raw);
    const dialogId = clean(row.dialogId, 180);
    if (!dialogId || dialogId === discoveryDialogId) continue;
    uniqueDialogs.set(dialogId, {
      dialogId,
      fanId: clean(row.fanId, 160),
      latestMessageId: clean(row.latestMessageId, 240),
      latestMessageAt: dateOrNull(row.latestMessageAt),
    });
  }
  const discoveryRows = [...uniqueDialogs.values()];
  const discovered = discoveryRows.length;
  let planned = 0;
  let unchanged = 0;
  let unavailableUnchanged = 0;
  const supportsBulkPlan = typeof db.dialogScanState.findMany === 'function'
    && typeof db.dialogScanState.createMany === 'function'
    && typeof db.dialogScanState.updateMany === 'function';

  if (supportsBulkPlan && discoveryRows.length > 0) {
    const dialogIds = discoveryRows.map((row) => row.dialogId);
    const existingRows = await db.dialogScanState.findMany({
      where: { creatorId: job.creatorId, dialogId: { in: dialogIds } },
      select: {
        dialogId: true,
        fanId: true,
        status: true,
        scanMode: true,
        initialScanComplete: true,
        dialogRetryState: true,
        newestMessageId: true,
        newestMessageAt: true,
        confirmedWatermarkMessageId: true,
        confirmedWatermarkAt: true,
        lastFullScanAt: true,
        lastIncrementalScanAt: true,
        incrementalGapOpen: true,
      },
    });
    const existingById = new Map(existingRows.map((row) => [row.dialogId, row]));
    const createRows = [];
    const planInitialIds = [];
    const planIncrementalIds = [];
    const readyIds = [];
    const unavailableIds = [];
    const exceptionUpdates = [];

    for (const row of discoveryRows) {
      const existingState = existingById.get(row.dialogId);
      const decision = discoveryPlanDecision(existingState, row, { childMode, forceChildFull, generation });
      const marker = discoveryMarker(row);
      if (decision.shouldPlan) planned += 1;
      else if (decision.nextStatus === 'UNAVAILABLE') unavailableUnchanged += 1;
      else unchanged += 1;

      if (!existingState) {
        createRows.push({
          agencyId: job.agencyId,
          creatorId: job.creatorId,
          dialogId: row.dialogId,
          fanId: row.fanId,
          status: decision.nextStatus,
          scanMode: decision.scanMode,
          generation,
          initialScanComplete: false,
          newestMessageId: marker.messageId || null,
          newestMessageAt: marker.messageAt || null,
          pagesProcessed: 0,
          messagesProcessed: 0,
          mediaProcessed: 0,
          incrementalGapOpen: decision.shouldPlan && decision.scanMode === 'incremental',
        });
        continue;
      }

      if (decision.shouldPlan && decision.scanMode === 'initial') planInitialIds.push(row.dialogId);
      else if (decision.shouldPlan) planIncrementalIds.push(row.dialogId);
      else if (decision.nextStatus === 'UNAVAILABLE') unavailableIds.push(row.dialogId);
      else readyIds.push(row.dialogId);

      const fanIdChanged = Boolean(row.fanId && row.fanId !== clean(existingState.fanId, 160));
      if (fanIdChanged || (existingState.initialScanComplete !== true && (marker.messageId || marker.messageAt))) {
        exceptionUpdates.push({
          dialogId: row.dialogId,
          fanId: fanIdChanged ? row.fanId : null,
          messageId: marker.messageId,
          messageAt: marker.messageAt,
          writeMarker: existingState.initialScanComplete !== true,
        });
      }
    }

    if (createRows.length > 0) await db.dialogScanState.createMany({ data: createRows, skipDuplicates: true });
    if (planInitialIds.length > 0) {
      await db.dialogScanState.updateMany({
        where: { creatorId: job.creatorId, dialogId: { in: planInitialIds } },
        data: {
          status: 'PLANNED', scanMode: 'initial', generation,
          initialScanComplete: forceChildFull ? false : undefined,
          pagesProcessed: 0, messagesProcessed: 0, mediaProcessed: 0,
          backwardCursor: forceChildFull ? null : undefined,
          incrementalGapOpen: false, activeRunId: null, activeJobId: null, lastError: null,
        },
      });
    }
    if (planIncrementalIds.length > 0) {
      await db.dialogScanState.updateMany({
        where: { creatorId: job.creatorId, dialogId: { in: planIncrementalIds } },
        data: {
          status: 'PLANNED', scanMode: 'incremental', generation,
          incrementalGapOpen: true, activeRunId: null, activeJobId: null, lastError: null,
        },
      });
    }
    if (readyIds.length > 0) {
      await db.dialogScanState.updateMany({
        where: { creatorId: job.creatorId, dialogId: { in: readyIds } },
        data: {
          status: 'READY', scanMode: childMode === 'initial' ? 'initial' : 'incremental', generation,
          incrementalGapOpen: false, activeRunId: null, activeJobId: null, lastError: null,
        },
      });
    }
    if (unavailableIds.length > 0) {
      await db.dialogScanState.updateMany({
        where: { creatorId: job.creatorId, dialogId: { in: unavailableIds } },
        data: {
          status: 'UNAVAILABLE', generation, incrementalGapOpen: false, activeRunId: null, activeJobId: null,
        },
      });
    }
    // Only incomplete/unavailable rows need a discovery marker separate from a
    // confirmed local watermark. There are normally only a handful of these,
    // so keep the hot path bulk-only and update this small exceptional set.
    for (const marker of exceptionUpdates) {
      await db.dialogScanState.update({
        where: { creatorId_dialogId: { creatorId: job.creatorId, dialogId: marker.dialogId } },
        data: {
          fanId: marker.fanId || undefined,
          newestMessageId: marker.writeMarker ? marker.messageId || undefined : undefined,
          newestMessageAt: marker.writeMarker ? marker.messageAt || undefined : undefined,
        },
      });
    }
  } else {
    for (const row of discoveryRows) {
      const existingState = await db.dialogScanState.findUnique({
        where: { creatorId_dialogId: { creatorId: job.creatorId, dialogId: row.dialogId } },
      });
      const decision = discoveryPlanDecision(existingState, row, { childMode, forceChildFull, generation });
      const marker = discoveryMarker(row);
      const resetCounters = forceChildFull || decision.scanMode === 'initial';
      await db.dialogScanState.upsert({
        where: { creatorId_dialogId: { creatorId: job.creatorId, dialogId: row.dialogId } },
        create: {
          agencyId: job.agencyId, creatorId: job.creatorId, dialogId: row.dialogId, fanId: row.fanId,
          status: decision.nextStatus, scanMode: decision.scanMode, generation, initialScanComplete: false,
          newestMessageId: marker.messageId || null, newestMessageAt: marker.messageAt || null,
          pagesProcessed: 0, messagesProcessed: 0, mediaProcessed: 0,
          incrementalGapOpen: decision.shouldPlan && decision.scanMode === 'incremental',
        },
        update: {
          fanId: row.fanId || undefined, status: decision.nextStatus, scanMode: decision.scanMode, generation,
          ...(forceChildFull ? { initialScanComplete: false, backwardCursor: null } : {}),
          ...(resetCounters ? { pagesProcessed: 0, messagesProcessed: 0, mediaProcessed: 0 } : {}),
          incrementalGapOpen: decision.shouldPlan && decision.scanMode === 'incremental',
          activeRunId: null, activeJobId: null, lastError: decision.shouldPlan ? null : undefined,
          ...(existingState?.initialScanComplete === true ? {} : {
            newestMessageId: marker.messageId || undefined, newestMessageAt: marker.messageAt || undefined,
          }),
        },
      });
      if (decision.shouldPlan) planned += 1;
      else if (decision.nextStatus === 'UNAVAILABLE') unavailableUnchanged += 1;
      else unchanged += 1;
    }
  }
  const pageStart = integer(chunk.pageStart ?? chunk.page, 0);
  const pageEnd = integer(chunk.pageEnd, pageStart);
  const pagesInBatch = integer(chunk.pagesInBatch, Math.max(0, pageEnd - pageStart), 0, 500);
  const page = pageEnd;
  const hasMore = chunk.hasMore === true;
  const cursorOut = clean(chunk.cursorOut, 240);
  const result = { discovered, planned, unchanged, unavailableUnchanged, scheduled: 0, hasMore, page, pageStart, pageEnd, pagesInBatch, cursorOut, childMode, forceChildFull, generation,
    ...(sourcePageAdvance ? { sourcePageAdvance } : {}),
    // Persist terminal discovery in the same commit as its source page. If the
    // final asynchronous HTTP acknowledgement is lost, renew can complete this
    // exact run without rereading the exhausted provider tail.
    ...(sourcePageAdvance && !hasMore ? { completeAfterCommit: true, completionResult: {
      runId, mode: "discovery", childMode, pages: sourcePageAdvance.toPage,
      dialogsFound: Number(run.purchaseSignals || 0) + discovered, hasMore: false,
    } } : {}),
  };
  const commit = await db.dialogScanChunkCommit.create({
    data: {
      agencyId: job.agencyId, creatorId: job.creatorId, runId, jobId: job.id, dialogId: discoveryDialogId,
      chunkKey, mode: "discovery", cursorIn: clean(chunk.cursorIn, 240), cursorOut, page,
      messageCount: 0, mediaCount: 0, hasMore, result,
    },
  });
  await db.dialogScanRun.update({
    where: { id: runId },
    data: {
      status: "RUNNING", startedAt: run.startedAt || new Date(), lastWorkerDeviceId: clean(deviceId, 200),
      pagesProcessed: { increment: pagesInBatch },
      continuation: { ...object(chunk.continuation), forceChildFull: params.forceChildFull === true }, progress: object(chunk.progress),
      purchaseSignals: { increment: discovered }, lastError: null,
    },
  });
  return { duplicate: false, chunkId: commit.id, ...result };
}

async function applyDialogIntelligenceChunk({ db, job, deviceId, chunkResult }) {
  const chunk = object(chunkResult);
  if (chunk.kind === "dialog_discovery_page") return applyDialogDiscoveryChunk({ db, job, deviceId, chunkResult });
  const isMessageBatch = chunk.kind === "dialog_message_batch";
  if (chunk.kind !== "dialog_message_page" && !isMessageBatch) throw new Error("Unsupported dialog intelligence chunk");
  const params = object(job.params);
  // The lease owns one run and one dialog. A compact local-commit receipt is
  // evidence for that scope; its producer cannot redirect the receipt to a
  // different pending purchase or to another run of the same creator.
  const runId = clean(params.scanRunId, 160);
  const dialogId = clean(params.dialogId, 180);
  const chunkKey = clean(chunk.chunkKey, 320);
  if (!job.agencyId || !job.creatorId || !runId || !dialogId || !chunkKey) throw new Error("Dialog chunk scope is incomplete");
  if ((chunk.runId !== undefined && chunk.runId !== runId)
    || (chunk.dialogId !== undefined && chunk.dialogId !== dialogId)) {
    throw Object.assign(new Error("Dialog chunk does not belong to the leased run and dialog"), { code: "DIALOG_CHUNK_SCOPE_MISMATCH", status: 409, retryable: false });
  }

  const run = await db.dialogScanRun.findFirst({ where: { id: runId, creatorId: job.creatorId, agencyId: job.agencyId } });
  if (!run) throw new Error("Dialog scan run not found");
  if (run.dialogId !== dialogId || run.jobId !== job.id) {
    throw Object.assign(new Error("Dialog run is no longer owned by this job"), { code: "DIALOG_CHUNK_SCOPE_MISMATCH", status: 409, retryable: false });
  }

  const existing = await db.dialogScanChunkCommit.findUnique({ where: { runId_chunkKey: { runId, chunkKey } } });
  if (existing) {
    if (existing.agencyId !== job.agencyId || existing.creatorId !== job.creatorId || existing.dialogId !== dialogId) {
      throw Object.assign(new Error("Dialog receipt does not belong to the leased scope"), { code: "DIALOG_CHUNK_SCOPE_MISMATCH", status: 409, retryable: false });
    }
    // Lost responses remain replayable, but the saved result contains only
    // compact local-commit metadata. Raw conversations never enter PostgreSQL.
    return { duplicate: true, replayedCommit: true, chunkId: existing.id, ...object(existing.result) };
  }

  const observedAt = new Date();

  // Desktop commits complete OF pages to dialog-messages.sqlite before it
  // reports progress. Initial full-history scans may combine several locally
  // durable pages into one compact checkpoint so Render/PostgreSQL is not in the
  // hot path of every page. The backend receives only counts, IDs and observations
  // required for leases, continuation and deterministic incremental stopping.
  //
  // FUTURE SERVER MIGRATION FOUNDATION: dialog_message_batch is transport-neutral.
  // A future server-backed message sink can consume the same page/session boundary
  // without changing OnlyFans pagination or CRM analysis contracts.
  const messageIds = [...new Set(list(chunk.messageIds).map((value) => clean(value, 240)).filter(Boolean))].slice(0, 2000);
  const changedMessageIds = [...new Set(list(chunk.changedMessageIds).map((value) => clean(value, 240)).filter(Boolean))].slice(0, 2000);
  const observations = list(chunk.observations).slice(0, 2000).map((value) => {
    const item = object(value);
    const createdAt = dateOrNull(item.createdAtOf);
    return {
      known: item.known === true,
      changed: item.changed === true,
      messageId: clean(item.messageId, 240),
      createdAtOf: createdAt ? createdAt.toISOString() : null,
    };
  }).filter((item) => item.messageId);
  const pagesInBatch = isMessageBatch ? integer(chunk.pagesInBatch, 1, 1, 100) : 1;
  const messageCount = integer(chunk.messageCount, messageIds.length, 0, 10_000);
  const mediaCount = integer(chunk.mediaCount, 0, 0, 100_000);
  const inserted = integer(chunk.inserted, 0, 0, 10_000);
  const updated = integer(chunk.updated, 0, 0, 10_000);
  const unchanged = integer(chunk.unchanged, Math.max(0, messageCount - inserted - updated), 0, 10_000);

  let newest = null;
  let oldest = null;
  for (const item of observations) {
    const createdAtOf = dateOrNull(item.createdAtOf);
    if (!createdAtOf) continue;
    const candidate = { messageId: item.messageId, createdAtOf };
    if (!newest || createdAtOf > newest.createdAtOf) newest = candidate;
    if (!oldest || createdAtOf < oldest.createdAtOf) oldest = candidate;
  }
  const declaredNewestId = clean(chunk.newestMessageId, 240);
  const declaredOldestId = clean(chunk.oldestMessageId, 240);
  if (declaredNewestId) {
    const observation = observations.find((item) => item.messageId === declaredNewestId);
    newest = { messageId: declaredNewestId, createdAtOf: dateOrNull(observation?.createdAtOf) || newest?.createdAtOf || observedAt };
  }
  if (declaredOldestId) {
    const observation = observations.find((item) => item.messageId === declaredOldestId);
    oldest = { messageId: declaredOldestId, createdAtOf: dateOrNull(observation?.createdAtOf) || oldest?.createdAtOf || observedAt };
  }

  const targetMessageId = clean(chunk.targetMessageId, 240);

  const mode = clean(chunk.mode ?? run.mode, 40) || "initial";
  if (isMessageBatch && mode !== "initial") {
    throw new Error("Dialog message batching is supported only for initial full-history scans");
  }
  const currentContinuation = jobContinuationValue(job.continuation);
  const submittedContinuation = { ...object(chunk.continuation) };
  const isTargeted = mode === "targeted" || mode === "reconcile";
  if (isTargetedMode(run.mode) && !isTargeted) throw Object.assign(new Error("Targeted run cannot publish history coverage"), { code: "DIALOG_TARGET_MODE_MISMATCH" });
  if (isTargeted) {
    const expectedTarget = clean(currentContinuation.targetMessageId ?? params.targetMessageId, 240);
    const expectedReceipt = clean(currentContinuation.targetReceiptId, 80);
    const unavailable = chunk.targetMissing === true && [404, 410].includes(object(chunk.progress).status)
      && !messageIds.includes(targetMessageId);
    const committedTarget = chunk.targetMissing !== true && messageIds.includes(targetMessageId);
    if (!targetMessageId || targetMessageId !== expectedTarget
      || (expectedReceipt && clean(chunk.targetReceiptId, 80) !== expectedReceipt)
      || (!committedTarget && !unavailable)) {
      throw Object.assign(new Error("Target result requires the exact locally committed message or an explicit 404/410"), { code: "DIALOG_TARGET_COMMIT_PROOF_MISSING" });
    }
  }
  const page = integer(chunk.pageStart ?? chunk.page, 0);
  const cursorOut = clean(chunk.cursorOut, 240);

  if (!submittedContinuation.scanNewestMessageId && newest?.messageId) {
    submittedContinuation.scanNewestMessageId = newest.messageId;
    submittedContinuation.scanNewestMessageAt = newest.createdAtOf.toISOString();
  }
  if (!submittedContinuation.watermark) submittedContinuation.watermark = clean(currentContinuation.watermark, 240);
  if (!submittedContinuation.watermarkAt) submittedContinuation.watermarkAt = clean(currentContinuation.watermarkAt, 80);
  submittedContinuation.overlapPages = integer(
    submittedContinuation.overlapPages ?? currentContinuation.overlapPages ?? params.overlapPages,
    2,
    1,
    100,
  );

  const known = mode === "incremental"
    ? evaluateIncrementalStop({
        startingStreak: integer(
          submittedContinuation.knownUnchangedStreak ?? currentContinuation.knownUnchangedStreak,
          0,
        ),
        threshold: integer(
          submittedContinuation.knownMessageThreshold ?? currentContinuation.knownMessageThreshold ?? params.knownMessageThreshold,
          3,
          1,
          100,
        ),
        observations,
        watermarkMessageId: submittedContinuation.watermark,
        watermarkAt: submittedContinuation.watermarkAt,
        watermarkReached: submittedContinuation.watermarkReached === true || currentContinuation.watermarkReached === true,
        pageNumber: integer(submittedContinuation.page, page + 1, 0, 10_000),
        overlapPages: submittedContinuation.overlapPages,
        previousPageOldestAt: currentContinuation.pageOldestAt,
      })
    : {
        streak: 0,
        threshold: integer(params.knownMessageThreshold, 3, 1, 100),
        candidate: false,
        stop: false,
        watermarkReached: false,
        watermarkConfigured: false,
        overlapSatisfied: false,
        pageOrderStable: true,
        pageOldestAt: oldest?.createdAtOf?.toISOString() || null,
      };
  submittedContinuation.knownUnchangedStreak = known.streak;
  submittedContinuation.knownMessageThreshold = known.threshold;
  submittedContinuation.watermarkReached = known.watermarkReached;
  submittedContinuation.pageOldestAt = known.pageOldestAt;

  // A targeted row becomes complete only after Desktop has durably committed
  // the target result locally and this compact checkpoint is accepted.
  if (isTargeted && targetMessageId) {
    await db.dialogReconciliationTarget.updateMany({
      where: {
        agencyId: job.agencyId,
        creatorId: job.creatorId,
        dialogId,
        messageId: targetMessageId,
        status: "PENDING",
      },
      data: {
        status: "RESOLVED",
        resolvedAt: observedAt,
        lastAttemptAt: observedAt,
        lastError: chunk.targetMissing === true ? "target_message_unavailable" : null,
      },
    });
  }

  let continuationOverride = null;
  const resumeState = isTargetedMode(run.mode) ? {} : isTargeted ? object(submittedContinuation.resumeState) : submittedContinuation;
  const nextTarget = await nextReconciliationTarget(db, {
    agencyId: job.agencyId,
    creatorId: job.creatorId,
    dialogId,
    excludeMessageId: isTargeted ? targetMessageId : null,
  });
  if (nextTarget) {
    await touchReconciliationTarget(db, nextTarget);
    continuationOverride = targetedContinuation(nextTarget, resumeState, known.threshold);
  } else if (isTargeted && Object.keys(resumeState).length) {
    continuationOverride = resumeState;
  }

  const rawHasMore = chunk.hasMore === true;
  const stopForKnown = mode === "incremental" && known.stop;
  const hasMore = Boolean(continuationOverride) || (rawHasMore && !stopForKnown);
  const result = {
    messageCount,
    mediaCount,
    pagesInBatch,
    inserted,
    updated,
    unchanged,
    projected: 0,
    localOnly: !process.env.DIALOGS_DATABASE_URL,
    hasMore,
    page,
    pageEnd: integer(chunk.pageEnd, page + pagesInBatch, page + 1, 2_147_483_647),
    cursorOut,
    messageIds,
    changedMessageIds,
    knownUnchangedStreak: known.streak,
    watermarkReached: known.watermarkReached,
    overlapSatisfied: known.overlapSatisfied,
    pageOrderStable: known.pageOrderStable,
    targetMessageId,
    targetResolved: isTargeted && Boolean(targetMessageId),
    stoppedReason: stopForKnown
      ? "known_message_threshold_after_confirmed_watermark"
      : (!rawHasMore && !continuationOverride ? "of_has_more_false" : null),
  };
  const shouldComplete = !hasMore;
  const durableContinuation = continuationOverride || submittedContinuation;
  const responseResult = {
    ...result,
    jobContinuationOverride: continuationOverride || ((mode === "incremental" || stopForKnown) ? submittedContinuation : null),
    completeAfterCommit: shouldComplete,
    completionResult: {
      runId,
      dialogId,
      mode: run.mode,
      pages: integer(run.pagesProcessed, 0) + pagesInBatch,
      stoppedReason: result.stoppedReason,
      scanNewestMessageId: clean(submittedContinuation.scanNewestMessageId, 240),
      scanNewestMessageAt: clean(submittedContinuation.scanNewestMessageAt, 80),
    },
  };

  const commit = await db.dialogScanChunkCommit.create({
    data: {
      agencyId: job.agencyId,
      creatorId: job.creatorId,
      runId,
      jobId: job.id,
      dialogId,
      chunkKey,
      mode,
      cursorIn: clean(chunk.cursorIn, 240),
      cursorOut,
      page,
      messageCount,
      mediaCount,
      hasMore,
      result: responseResult,
    },
  });

  await db.dialogScanRun.update({
    where: { id: runId },
    data: {
      status: "RUNNING",
      startedAt: run.startedAt || observedAt,
      lastWorkerDeviceId: clean(deviceId, 200),
      pagesProcessed: { increment: pagesInBatch },
      messagesProcessed: { increment: messageCount },
      mediaProcessed: { increment: mediaCount },
      continuation: durableContinuation,
      progress: {
        ...object(chunk.progress),
        storage: "local_sqlite",
        knownUnchangedStreak: known.streak,
        watermarkReached: known.watermarkReached,
        inserted,
        updated,
        unchanged,
        pagesInBatch,
        checkpointMode: isMessageBatch ? "history_batch" : "history_page",
      },
      lastError: null,
    },
  });

  if (isTargetedMode(run.mode)) {
    await detachTargetFromHistoryState(db, { agencyId: job.agencyId, creatorId: job.creatorId, dialogId, runId });
    return { duplicate: false, replayedCommit: false, chunkId: commit.id, ...responseResult };
  }

  const state = await db.dialogScanState.findUnique({
    where: { creatorId_dialogId: { creatorId: job.creatorId, dialogId } },
  });
  const stateCreate = {
    agencyId: job.agencyId,
    creatorId: job.creatorId,
    dialogId,
    fanId: clean(params.fanId, 160),
    status: "RUNNING",
    scanMode: run.mode,
    generation: integer(params.generation, 0),
    newestMessageId: newest?.messageId || null,
    newestMessageAt: newest?.createdAtOf || null,
    oldestMessageId: oldest?.messageId || null,
    oldestMessageAt: oldest?.createdAtOf || null,
    forwardCursor: mode === "incremental" ? clean(state?.forwardCursor, 240) : null,
    backwardCursor: mode === "initial" ? cursorOut : null,
    activeRunId: runId,
    activeJobId: job.id,
    pagesProcessed: pagesInBatch,
    messagesProcessed: messageCount,
    mediaProcessed: mediaCount,
    incrementalGapOpen: mode === "incremental",
  };
  const stateUpdate = {
    status: "RUNNING",
    scanMode: run.mode,
    generation: integer(params.generation, state?.generation || 0),
    newestMessageId: newest && (!state?.newestMessageAt || newest.createdAtOf >= state.newestMessageAt) ? newest.messageId : undefined,
    newestMessageAt: newest && (!state?.newestMessageAt || newest.createdAtOf >= state.newestMessageAt) ? newest.createdAtOf : undefined,
    oldestMessageId: oldest && (!state?.oldestMessageAt || oldest.createdAtOf <= state.oldestMessageAt) ? oldest.messageId : undefined,
    oldestMessageAt: oldest && (!state?.oldestMessageAt || oldest.createdAtOf <= state.oldestMessageAt) ? oldest.createdAtOf : undefined,
    forwardCursor: undefined,
    backwardCursor: mode === "initial" ? cursorOut || undefined : undefined,
    activeRunId: runId,
    activeJobId: job.id,
    pagesProcessed: { increment: pagesInBatch },
    messagesProcessed: { increment: messageCount },
    mediaProcessed: { increment: mediaCount },
    incrementalGapOpen: mode === "incremental" ? true : undefined,
    lastError: null,
  };
  await db.dialogScanState.upsert({
    where: { creatorId_dialogId: { creatorId: job.creatorId, dialogId } },
    create: stateCreate,
    update: stateUpdate,
  });

  return { duplicate: false, replayedCommit: false, chunkId: commit.id, ...responseResult };
}
function normalizedSignal(raw, job) {
  const input = object(raw);
  const creatorId = clean(job.creatorId ?? input.creatorId, 160);
  const agencyId = clean(job.agencyId ?? input.agencyId, 160);
  const occurredAt = dateOrNull(input.occurredAt ?? input.purchasedAt) || new Date();
  if (!creatorId || !agencyId) return null;
  const sourceEventId = clean(input.sourceEventId ?? input.notificationId ?? input.purchaseId ?? input.transactionId, 240);
  const sourceMessageId = clean(input.sourceMessageId ?? input.messageId, 240);
  const candidate = {
    agencyId, creatorId, sourceEventId, sourceMessageId,
    dialogId: clean(input.dialogId, 180), buyerId: clean(input.buyerId ?? input.fanId, 160),
    buyerUsername: clean(input.buyerUsername ?? input.username, 160),
    buyerDisplayName: clean(input.buyerDisplayName ?? input.name, 240),
    buyerDeleted: input.buyerDeleted === true || input.deletedUser === true,
    occurredAt, amountCents: integer(input.amountCents ?? input.priceCents, 0),
    currency: require("./usd-money-contract").requireUsdCurrency(input.currency, { allowMissing: true }),
    source: clean(input.source, 80) || "notification", metadata: object(input.metadata),
  };
  return { ...candidate, idempotencyKey: purchaseIdempotencyKey(candidate) };
}

async function applyPurchaseSignalsChunk({ db, job, chunkResult, userId = null }) {
  const chunk = object(chunkResult);
  const agencyId = clean(job.agencyId, 160);
  if (!agencyId) return { accepted: 0, projected: 0, scheduled: 0, disabled: false, localOnly: !process.env.DIALOGS_DATABASE_URL };
  const control = await moduleControl(db, agencyId);
  if (!control.enabled) return { accepted: 0, projected: 0, scheduled: 0, disabled: true, localOnly: !process.env.DIALOGS_DATABASE_URL };
  const raws = chunk.kind === "dialog_purchase_signals" ? list(chunk.signals) : [];
  const signals = raws.map(raw => normalizedSignal(raw, job)).filter(Boolean);
  let accepted = 0;
  let scheduled = 0;
  for (const signal of signals) {
    accepted += 1;
    // Raw message facts belong to the dedicated Dialogs database. This product DB
    // retains only the durable reconciliation target/job needed to resolve a
    // notification's source message on another worker after a restart.
    if (signal.dialogId && signal.sourceMessageId) {
      const result = await scheduleDialogScanTx(db, {
        agencyId: signal.agencyId,
        creatorId: signal.creatorId,
        dialogId: signal.dialogId,
        fanId: signal.buyerId,
        mode: "targeted",
        targetMessageId: signal.sourceMessageId,
        source: "local_purchase_notification",
        priority: 120,
        userId,
      });
      if (result.created || result.reason === "targeted_reconciliation_queued") scheduled += 1;
    }
  }
  return { accepted, projected: 0, scheduled, localOnly: !process.env.DIALOGS_DATABASE_URL };
}

async function completeDialogIntelligenceJob({ db = prisma, job, deviceId, result }) {
  const params = object(job.params);
  const runId = clean(params.scanRunId, 160);
  const dialogId = clean(params.dialogId, 180);
  if (!job.agencyId || !job.creatorId || !runId || !dialogId) throw new Error("Dialog job completion scope is incomplete");
  const now = new Date();
  const run = await db.dialogScanRun.findUnique({ where: { id: runId } });
  if (!run) throw new Error("Dialog scan run not found");
  if (run.mode === "discovery" && params.discoveryTraversalVersion === 1) {
    const terminalPage = await db.dialogScanChunkCommit.findFirst({ where: {
      agencyId: job.agencyId, creatorId: job.creatorId, runId, mode: "discovery_source_page",
      page: run.pagesProcessed, hasMore: false,
    }, select: { id: true } });
    if (!terminalPage) throw Object.assign(new Error("Dialog discovery source has not been exhausted"), {
      code: "DIALOG_DISCOVERY_SOURCE_NOT_EXHAUSTED", status: 409, retryable: false,
    });
  }
  const continuation = object(run.continuation);
  const completion = object(result);
  if (isTargetedMode(run.mode)) {
    // A notification can arrive between the final page commit and completion.
    // Hand that durable demand back to the queue under the same job row lock;
    // never mark a run complete with an unowned pending target.
    const pending = await nextReconciliationTarget(db, { agencyId: job.agencyId, creatorId: job.creatorId, dialogId });
    if (pending) {
      const continuation = targetedContinuation(pending, {}, integer(params.knownMessageThreshold, 3, 1, 100));
      const queuedJob = await db.jobInstance.update({ where: { id: job.id }, data: scheduledResetData({
        params: { ...params, mode: "targeted", targetMessageId: pending.messageId },
        continuation, priority: Math.max(integer(job.priority, 0), pending.priority), nextRunAt: now,
        progress: { stage: "TARGETED_RECONCILIATION", message: "Queued message reconciliation" },
      }) });
      await db.dialogScanRun.update({ where: { id: runId }, data: {
        status: "QUEUED", mode: "targeted", continuation, completedAt: null, lastError: null,
      } });
      await detachTargetFromHistoryState(db, { agencyId: job.agencyId, creatorId: job.creatorId, dialogId, runId });
      publishPlannedJobAvailable(queuedJob);
      return { type: "dialog_intelligence", runId, dialogId, jobStatus: "SCHEDULED", next: {
        created: false, reason: "pending_reconciliation", runId, jobId: job.id,
      } };
    }
  }
  const confirmedMessageId = clean(
    completion.scanNewestMessageId
      ?? continuation.scanNewestMessageId,
    240,
  );
  const confirmedAt = dateOrNull(
    completion.scanNewestMessageAt
      ?? continuation.scanNewestMessageAt,
  );

  await db.dialogScanRun.update({
    where: { id: runId },
    data: {
      status: "COMPLETED",
      completedAt: now,
      lastWorkerDeviceId: clean(deviceId, 200),
      progress: completion,
      lastError: null,
    },
  });
  if (isTargetedMode(run.mode)) {
    await detachTargetFromHistoryState(db, { agencyId: job.agencyId, creatorId: job.creatorId, dialogId, runId });
  } else await db.dialogScanState.update({
    where: { creatorId_dialogId: { creatorId: job.creatorId, dialogId } },
    data: {
      status: "READY",
      initialScanComplete: run.mode === "initial" ? true : undefined,
      lastFullScanAt: run.mode === "initial" ? now : undefined,
      lastIncrementalScanAt: run.mode === "incremental" ? now : undefined,
      lastCatchupAt: run.source === "offline_catchup" ? now : undefined,
      forwardCursor: run.mode === "incremental" && confirmedMessageId ? confirmedMessageId : undefined,
      confirmedWatermarkMessageId: ["initial", "incremental"].includes(run.mode) && confirmedMessageId ? confirmedMessageId : undefined,
      confirmedWatermarkAt: ["initial", "incremental"].includes(run.mode) && confirmedAt ? confirmedAt : undefined,
      incrementalGapOpen: run.mode === "incremental" ? false : undefined,
      activeRunId: null,
      activeJobId: null,
      lastError: null,
    },
  });

  // Discovery freezes PLANNED rows. Desktop claims those rows in batches and
  // runs the existing local CRM scanner. Completing one run must never spawn a
  // second per-dialog worker or serialize the plan through Render.
  const next = run.mode === "discovery"
    ? { created: false, reason: "history_batch_ready" }
    : null;

  return {
    type: "dialog_intelligence",
    runId,
    dialogId,
    completedAt: now.toISOString(),
    next: next ? { created: next.created === true, reason: next.reason || null, runId: next.run?.id || null, jobId: next.job?.id || null } : null,
  };
}

async function recordDialogIntelligenceFailure({ job, error, terminal, db = prisma }) {
  const params = object(job.params);
  const runId = clean(params.scanRunId, 160);
  const dialogId = clean(params.dialogId, 180);
  if (!job.creatorId || !runId || !dialogId) return null;
  const status = terminal ? "FAILED" : "QUEUED";
  let next = null;
  const project = async (tx) => {
    const run = await tx.dialogScanRun.findUnique({ where: { id: runId } });
    await tx.dialogScanRun.updateMany({
      where: { id: runId },
      data: { status, completedAt: terminal ? new Date() : null, lastError: clean(error, 2000) },
    });
    if (isTargetedMode(run?.mode)) {
      await detachTargetFromHistoryState(tx, { agencyId: job.agencyId, creatorId: job.creatorId, dialogId, runId });
    } else await tx.dialogScanState.updateMany({
      where: { creatorId: job.creatorId, dialogId },
      data: { status, lastError: clean(error, 2000), activeRunId: terminal ? null : undefined, activeJobId: terminal ? null : undefined },
    });
    // Failed legacy per-dialog runs are terminal audit rows only. The dialog
    // plan is reclaimed by the batch coordinator; do not spawn another job.
  };
  if (db === prisma) await runDbTransaction(prisma, project); else await project(db);
  return {
    runId,
    status,
    next: next ? { created: next.created === true, reason: next.reason || null, runId: next.run?.id || null, jobId: next.job?.id || null } : null,
  };
}

async function ingestWsMessages({ agencyId, creatorId, dialogId, fanId = null, messages }) {
  // Compatibility endpoint for Desktop builds deployed before the local-ledger
  // rollback. Acknowledge the payload without persisting raw chat content so a
  // rolling backend deploy cannot continue growing DialogMessageLedger.
  return {
    ok: true,
    localOnly: !process.env.DIALOGS_DATABASE_URL,
    ignored: true,
    agencyId: clean(agencyId, 160),
    creatorId: clean(creatorId, 160),
    dialogId: clean(dialogId, 180),
    fanId: clean(fanId, 160),
    messageCount: list(messages).length,
    mediaCount: 0,
    projected: 0,
  };
}

module.exports = {
  DIALOG_INTELLIGENCE_JOB_KEY,
  ACTIVE_RUN_STATUSES,
  DIALOG_CONTROL_TRANSACTION_OPTIONS,
  purchaseIdempotencyKey,
  scheduleDialogScan,
  scheduleDialogScanTx,
  restartCreatorDialogPlan,
  restartCreatorDialogPlanTx,
  supersedeCreatorDialogPlanTx,
  nextCreatorDialogPlanGenerationTx,
  autoRecoverDialogDiscovery,
  autoRecoverDialogDiscoveryTx,
  autoRecoverDialogHistory,
  autoRecoverDialogHistoryTx,
  repairStrandedDialogHistoryStatesTx,
  dialogHistoryControl,
  repairRegressedDialogDiscoveryTx,
  finalizeCommittedDialogDiscoveryTx,
  applyDialogIntelligenceChunk,
  applyPurchaseSignalsChunk,
  completeDialogIntelligenceJob,
  recordDialogIntelligenceFailure,
  ingestWsMessages,
  moduleControl,
};
