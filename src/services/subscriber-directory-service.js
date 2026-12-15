"use strict";
const { parseFanDate: dateOrNull } = require("./fan-date");
const { performance } = require("node:perf_hooks");
const { runDbTransaction } = require("./db-transaction-service");
const { readPublishedSubscriberDirectory, subscriberHeadJoins, relationshipJoinSql, hiddenOnlineSql } = require("./published-subscriber-summary");


const crypto = require("node:crypto");
const { writeSubscriberPageSnapshot } = require("./subscriber-page-snapshot-service");
const prisma = require("../prisma");
const { projectFollowBackProjectionChunk, staleFollowBackProjectionFans } = require("./follow-back-service");
const { projectFollowAutomationProjectionChunk, staleFollowAutomationProjectionFans } = require("./follow-automation-service");
const { projectSubscriberDirectoryItems, readFanCurrent } = require("./fan-data-authority-service");
const { exactFanId } = require("./fan-data-input");
const { createPlannedJob, publishPlannedJobAvailable } = require("./job-planning-repository");
const { consumeFanObservationToken } = require("./fan-observation-token-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { lockDbAdvisoryXact } = require("./db-transaction-service");
const { lockAutomationWriteCommitFence, runWithAutomationWriteCommitFence } = require("./automation-write-commit-fence-service");
const {
  SUBSCRIBER_MAINTENANCE_KIND,
  signalSubscriberDirectoryMaintenance,
  ensureSubscriberDirectoryMaintenance,
  lockSubscriberMaintenanceClaimRow,
} = require("./subscriber-directory-maintenance-signal-service");

const SUBSCRIBER_DIRECTORY_JOB_KEY = "subscriber_directory_scan";
const ACTIVE_RUN_STATUSES = ["QUEUED", "RUNNING"];
const DEFAULT_SCAN_EVERY_DAYS = 7;
const DEFAULT_PAGE_LIMIT = 20;
const MAX_PAGE_LIMIT = 20;
const MAX_PAGE_ITEMS = 100;
const MAX_HIDDEN_LIST_LIMIT = 500;
const PUBLICATION_BATCH_SIZE = 500;
const SUBSCRIBER_PUBLICATION_IN_PROGRESS_STATUSES = Object.freeze(["PENDING", "CURRENT", "PREVIOUS", "FINALIZE"]);

function clean(value, max = 500) {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, max) : null;
}
function integer(value, fallback = 0, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(number)));
}
function integerOrNull(value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  if (value === null || value === undefined || value === "" || typeof value === "boolean") return null;
  const number = Number(value);
  return Number.isInteger(number) && number >= min && number <= max ? number : null;
}
function valueAvailability(raw) {
  const explicit = clean(raw.valueAvailability, 40)?.toUpperCase();
  const totalPresent = Object.prototype.hasOwnProperty.call(raw, "totalSpentCents");
  const parsedTotal = totalPresent ? integerOrNull(raw.totalSpentCents, 0, 2_000_000_000) : null;
  // AVAILABLE is a strict canonical claim: it is invalid without an explicit valid total.
  if (explicit === "AVAILABLE") return totalPresent && parsedTotal !== null ? "AVAILABLE" : "MALFORMED";
  if (["NOT_FETCHED", "UNAVAILABLE", "MALFORMED"].includes(explicit)) return explicit;
  if (!totalPresent || raw.totalSpentCents === null || raw.totalSpentCents === "") return "NOT_FETCHED";
  return parsedTotal === null ? "MALFORMED" : "AVAILABLE";
}
function boolOrNull(value) {
  return typeof value === "boolean" ? value : null;
}
function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function asNumber(value) {
  if (typeof value === "bigint") return Number(value);
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}
function hashJson(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function normalizeStatus(value) {
  const status = String(value || "active").toLowerCase();
  return ["active", "ignored", "blocked"].includes(status) ? status : "active";
}
function runSummary(run) {
  if (!run) return null;
  return {
    id: run.id,
    jobId: run.jobId,
    mode: run.mode,
    sourceType: run.sourceType,
    status: run.status,
    pageLimit: run.pageLimit,
    nextOffset: run.nextOffset,
    scannedCount: run.scannedCount,
    pageCount: run.pageCount,
    hiddenCount: run.hiddenCount,
    hasMore: run.hasMore,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    publishedAt: run.publishedAt,
    lastError: run.lastError,
    fanProjectionStatus: run.fanProjectionStatus || "PENDING",
    fanProjectionCursorOffset: Number(run.fanProjectionCursorOffset || 0),
    fanProjectionCount: Number(run.fanProjectionCount || 0),
    fanProjectionCompletedAt: run.fanProjectionCompletedAt || null,
    fanProjectionLastError: run.fanProjectionLastError || null,
    publicationStatus: run.publicationStatus || "PENDING",
    publicationGeneration: Number(run.publicationGeneration || 0),
    publicationCursorId: run.publicationCursorId || null,
    publicationPreviousRunId: run.publicationPreviousRunId || null,
    publicationAddedCount: Number(run.publicationAddedCount || 0),
    publicationChangedCount: Number(run.publicationChangedCount || 0),
    publicationDisappearedCount: Number(run.publicationDisappearedCount || 0),
    publicationStartedAt: run.publicationStartedAt || null,
    publicationCompletedAt: run.publicationCompletedAt || null,
    publicationJobReconciledAt: run.publicationJobReconciledAt || null,
    publicationLastError: run.publicationLastError || null,
    summary: run.summary || {},
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

async function lockSubscriberPublicationCreator(db, agencyId, creatorId) {
  if (!agencyId || !creatorId) return;
  await lockDbAdvisoryXact({ db, key: `subscriber-publication:${agencyId}:${creatorId}` });
}

function subscriberPublicationDebtWhere({ agencyId, creatorId } = {}) {
  return {
    ...(agencyId ? { agencyId } : {}),
    ...(creatorId ? { creatorId } : {}),
    OR: [
      { publicationStatus: "RECOLLECTING" },
      {
        hasMore: false,
        fanProjectionStatus: "COMPLETE",
        publicationStatus: { in: [...SUBSCRIBER_PUBLICATION_IN_PROGRESS_STATUSES] },
      },
      {
        status: { in: ["PUBLISHED", "SUPERSEDED"] },
        publicationStatus: "COMPLETE",
        publicationJobReconciledAt: null,
      },
    ],
  };
}

async function createSubscriberScanUnderLock(tx, {
  agencyId, creatorId, userId = null, manual = false, force = false,
  mode = "full", sourceType = "all", normalizedLimit = DEFAULT_PAGE_LIMIT,
  normalizedEveryDays = DEFAULT_SCAN_EVERY_DAYS, priority = 20,
  reason = "subscriber_directory_refresh", recoveryIntent = null, now, recollectionAttempts = 0,
}) {
  const state = await tx.subscriberDirectoryState.findUnique({
    where: { creatorId },
    select: { publicationGeneration: true, publishedGeneration: true },
  });
  const newestRun = await tx.subscriberScanRun.findFirst({
    where: { creatorId },
    orderBy: [{ publicationGeneration: "desc" }, { createdAt: "desc" }],
    select: { publicationGeneration: true },
  });
  const generation = Math.max(
    Number(state?.publicationGeneration || 0),
    Number(newestRun?.publicationGeneration || 0),
  ) + 1;

  const run = await tx.subscriberScanRun.create({
    data: {
      agencyId,
      creatorId,
      mode: clean(mode, 40) || "full",
      sourceType: clean(sourceType, 40) || "all",
      status: "QUEUED",
      pageLimit: normalizedLimit,
      publicationGeneration: generation,
      createdByUserId: userId,
      summary: {
        manual: manual === true,
        force: force === true,
        reason: clean(reason, 160) || "subscriber_directory_refresh",
        publicationGeneration: generation,
      },
    },
  });
  const job = await createPlannedJob({
    db: tx,
    publish: false,
    jobKey: SUBSCRIBER_DIRECTORY_JOB_KEY,
    scope: "creator",
    creatorId,
    agencyId,
    idempotencyKey: `${SUBSCRIBER_DIRECTORY_JOB_KEY}:${creatorId}:${run.id}`,
    params: {
      ...(recoveryIntent ? require("./creator-live-sync-service").recoveryParams(recoveryIntent) : {}),
      scanRunId: run.id,
      mode: run.mode,
      sourceType: run.sourceType,
      pageLimit: normalizedLimit,
      scanEveryDays: normalizedEveryDays,
      collectionRequestedAt: now.toISOString(),
      reason: clean(reason, 160) || "subscriber_directory_refresh",
      publicationGeneration: generation,
      observationTokenVersion: 1,
      observationReadLeaseVersion: 1,
      subscriberRecollectionAttempts: Math.max(0, Math.floor(Number(recollectionAttempts) || 0)),
    },
    priority: integer(priority, 20, 0, 200),
    scheduledAt: now,
    nextRunAt: now,
  });
  if(recoveryIntent) await require("./creator-live-sync-service").bindRecovery(tx,recoveryIntent,job.id);
  const linkedRun = await tx.subscriberScanRun.update({ where: { id: run.id }, data: { jobId: job.id } });
  await tx.subscriberDirectoryState.upsert({
    where: { creatorId },
    create: {
      agencyId,
      creatorId,
      lastJobId: job.id,
      status: "SCANNING",
      scanEveryDays: normalizedEveryDays,
      publicationGeneration: generation,
      publishedGeneration: 0,
      summary: { activeRunId: run.id, reason: clean(reason, 160) || null, publicationGeneration: generation },
    },
    update: {
      lastJobId: job.id,
      status: "SCANNING",
      scanEveryDays: normalizedEveryDays,
      publicationGeneration: generation,
      lastError: null,
      summary: { activeRunId: run.id, reason: clean(reason, 160) || null, publicationGeneration: generation },
    },
  });
  return { run: linkedRun, job };
}

async function scheduleSubscriberScan({
  db = prisma,
  agencyId,
  creatorId,
  userId = null,
  manual = false,
  force = false,
  mode = "full",
  sourceType = "all",
  pageLimit = DEFAULT_PAGE_LIMIT,
  scanEveryDays = DEFAULT_SCAN_EVERY_DAYS,
  priority = 20,
  reason = "subscriber_directory_refresh",
  recoveryIntent = null,
} = {}) {
  if (!agencyId || !creatorId)
    throw Object.assign(new Error("Creator scope is required"), { code: "CREATOR_SCOPE_REQUIRED" });
  const now = await dbAuthorityNow({ db, fallbackNow: new Date() });
  const normalizedLimit = integer(pageLimit, DEFAULT_PAGE_LIMIT, 20, MAX_PAGE_LIMIT);
  const normalizedEveryDays = integer(scanEveryDays, DEFAULT_SCAN_EVERY_DAYS, 1, 30);

  let result;
  try {
    result = await runDbTransaction(db, async (tx) => {
      // A single creator-local lock serializes generation allocation with
      // publication/recovery.  Job status is deliberately not the publication
      // authority: a terminal JobInstance may still have durable publication
      // debt that must finish before another generation can be scheduled.
      await lockAutomationWriteCommitFence({ db: tx, agencyId, creatorId });
      await lockSubscriberPublicationCreator(tx, agencyId, creatorId);
      const repaired = await repairInvalidSubscriberPublisher(tx, { agencyId, creatorId, now, manual: manual === true || force === true });
      if (repaired.replaced) return { ...repaired, recoveryReplacement: true };
      if (repaired.stopped || repaired.resumed) return repaired;

      const publicationDebt = await tx.subscriberScanRun.findFirst({
        where: subscriberPublicationDebtWhere({ agencyId, creatorId }),
        orderBy: [{ publicationGeneration: "desc" }, { updatedAt: "asc" }, { id: "asc" }],
      });
      if (publicationDebt) {
        await ensureSubscriberDirectoryMaintenance({
          db: tx, agencyId, creatorId, kind: SUBSCRIBER_MAINTENANCE_KIND.RECOVERY,
          reason: "EXISTING_PUBLICATION_DEBT",
        });
        const debtJob = publicationDebt.jobId
          ? await tx.jobInstance.findUnique({ where: { id: publicationDebt.jobId } })
          : null;
        return { existingPublication: publicationDebt, existingJob: debtJob };
      }

      const active = await tx.subscriberScanRun.findFirst({
        where: { agencyId, creatorId, status: { in: ACTIVE_RUN_STATUSES } },
        orderBy: [{ publicationGeneration: "desc" }, { createdAt: "desc" }],
      });
      if (active) {
        const job = active.jobId ? await tx.jobInstance.findUnique({ where: { id: active.jobId } }) : null;
        if (job && ["SCHEDULED", "CLAIMED", "PUBLISHING"].includes(job.status)) {
          return { existingRun: active, existingJob: job };
        }
        await tx.subscriberScanRun.updateMany({
          where: {
            id: active.id,
            status: { in: ACTIVE_RUN_STATUSES },
          },
          data: {
            status: "FAILED",
            completedAt: now,
            lastError: "orphaned scan superseded before scheduling a new run",
          },
        });
      }

      if (!manual && !force) {
        const latest = await tx.subscriberScanRun.findFirst({ where: { agencyId, creatorId },
          orderBy: [{ publicationGeneration: "desc" }, { createdAt: "desc" }] });
        if (latest?.status === "FAILED") {
          const failedJob = latest.jobId ? await tx.jobInstance.findUnique({ where: { id: latest.jobId } }) : null;
          // Retry the existing job/checkpoint within its finite lease budget.
          // A new heartbeat is not permission to reset that budget or history.
          const baseline = recoveryIntent ? await tx.subscriberDirectoryState.findUnique({ where: { creatorId } }) : null;
          const independentCause = baseline?.publishedAt && failedJob && recoveryIntent && await require("./creator-live-sync-service").independentRecoveryAfterStop(tx,
            { creatorId, stream: "subscribers", intentId: recoveryIntent.id, sourceJobId: failedJob.id });
          if ((!failedJob || ["FAILED","CANCELLED"].includes(failedJob.status)) && !independentCause) {
            if (failedJob) await require("./creator-live-sync-service").stopRecovery(tx,failedJob,failedJob.lastError || "SUBSCRIBER_SCAN_STOPPED");
            return { blockedRun: latest, existingJob: failedJob, reason: "failed_terminal" };
          }
        }
      }

      return createSubscriberScanUnderLock(tx, {
        agencyId, creatorId, userId, manual, force, mode, sourceType,
        normalizedLimit, normalizedEveryDays, priority, reason, recoveryIntent, now,
      });
    }, { maxWait: 30_000, timeout: 30_000 });
  } catch (error) {
    // Retain the partial unique active-run index as a second line of defence for
    // older callers, but the creator advisory lock is the generation authority.
    if (error?.code !== "P2002") throw error;
    const concurrentRun = await db.subscriberScanRun.findFirst({
      where: { agencyId, creatorId, status: { in: ACTIVE_RUN_STATUSES } },
      orderBy: [{ publicationGeneration: "desc" }, { createdAt: "desc" }],
    });
    const concurrentJob = concurrentRun?.jobId
      ? await db.jobInstance.findUnique({ where: { id: concurrentRun.jobId } })
      : null;
    if (!concurrentRun) throw error;
    return {
      ok: true,
      created: false,
      reason: "concurrent_scan_won",
      run: runSummary(concurrentRun),
      job: concurrentJob,
    };
  }

  if (result.blockedRun) return { ok: true, created: false, reason: result.reason || "failed_terminal",
    run: runSummary(result.blockedRun), job: result.existingJob || null };
  if (result.existingPublication) {
    return {
      ok: true,
      created: false,
      reason: "publication_recovery_in_progress",
      run: runSummary(result.existingPublication),
      job: result.existingJob || null,
    };
  }
  if (result.existingRun) {
    return { ok: true, created: false, reason: "already_in_flight", run: runSummary(result.existingRun), job: result.existingJob || null };
  }
  publishPlannedJobAvailable(result.job);
  return { ok: true, created: true, reason: result.recoveryReplacement ? "publication_recollection_scheduled" : "created", run: runSummary(result.run), job: result.job };
}

function subscriberRecollectionCause(run, state) {
  if (!run) return "SUBSCRIBER_PUBLICATION_RUN_MISSING";
  if (["PUBLISHED", "SUPERSEDED"].includes(run.status) && run.publicationStatus === "COMPLETE") return null;
  if (run.publicationStatus === "RECOLLECTING") return null;
  if (run.hasMore !== false || run.fanProjectionStatus !== "COMPLETE"
    || Number(run.fanProjectionCursorOffset || 0) < Number(run.nextOffset || 0)
    || Number(run.fanProjectionCount || 0) < Number(run.scannedCount || 0)) return "SUBSCRIBER_PUBLICATION_SOURCE_PROOF_MISSING";
  if (!SUBSCRIBER_PUBLICATION_IN_PROGRESS_STATUSES.includes(run.publicationStatus)) return "SUBSCRIBER_PUBLICATION_PHASE_UNSUPPORTED";
  const generation = Number(run.publicationGeneration);
  if (!Number.isInteger(generation) || generation <= 0) return "SUBSCRIBER_PUBLICATION_GENERATION_MISSING";
  if (Number(state?.publicationGeneration || 0) > generation && Number(state?.publishedGeneration || 0) <= generation) {
    return "SUBSCRIBER_PUBLICATION_GENERATION_STALE";
  }
  return null;
}

async function continueSubscriberRecollection(tx, { agencyId, creatorId, now, manual = false }) {
  const debt = await tx.subscriberScanRun.findFirst({ where: { agencyId, creatorId, publicationStatus: "RECOLLECTING" },
    orderBy: [{ publicationGeneration: "desc" }, { id: "desc" }] });
  if (!debt) return { replaced: false };
  const state = await tx.subscriberDirectoryState.findUnique({ where: { creatorId } });
  if (Number(state?.publishedGeneration || 0) > Number(debt.publicationGeneration || 0)) return { replaced: false };
  const replacement = await tx.subscriberScanRun.findFirst({ where: { agencyId, creatorId },
    orderBy: [{ publicationGeneration: "desc" }, { id: "desc" }] });
  const job = replacement?.jobId ? await tx.jobInstance.findUnique({ where: { id: replacement.jobId } }) : null;
  if (job && (job.agencyId !== agencyId || job.creatorId !== creatorId || job.jobKey !== SUBSCRIBER_DIRECTORY_JOB_KEY
    || job.params?.scanRunId !== replacement.id)) {
    throw Object.assign(new Error("Subscriber recollection job does not own the replacement run"), { code: "SUBSCRIBER_PUBLICATION_JOB_SCOPE_MISMATCH" });
  }
  if (job && ["SCHEDULED", "CLAIMED", "PUBLISHING", "PAUSED"].includes(job.status)) {
    return { replaced: false, waiting: true, retryAt: new Date(+now + 30_000) };
  }
  const sync = require("./creator-live-sync-service");
  const recoveryIntent = await sync.pendingRecovery(tx, creatorId, "subscribers");
  const independentCause = state?.publishedAt && job && recoveryIntent && await sync.independentRecoveryAfterStop(tx,
    { creatorId, stream: "subscribers", intentId: recoveryIntent.id, sourceJobId: job.id });
  if (!manual && !independentCause) {
    if (job) await require("./creator-live-sync-service").stopRecovery(tx,job,job.lastError || "SUBSCRIBER_RECOLLECTION_STOPPED");
    return { replaced: false, stopped: true, blockedRun: replacement || debt, existingJob: job, reason: "failed_terminal" };
  }
  const cause = manual ? "MANUAL_RECOLLECTION_RESTART" : "INDEPENDENT_RECOVERY_EPISODE";
  if (job) {
    const fenced = await tx.jobInstance.updateMany({ where: { id: job.id, agencyId, creatorId,
      status: job.status, leaseRevision: Number(job.leaseRevision || 0) }, data: {
      leaseRevision: { increment: 1 }, claimedAt: null, claimedByDeviceId: null,
      leaseUntil: null, leaseTokenHash: null, workId: null, continuation: null,
    } });
    if (!fenced.count) return { replaced: false, waiting: true, retryAt: new Date(+now + 30_000) };
  }
  // Keep a predecessor fence while the next full, read-only generation is
  // collected. Its history records the failed attempt and replacement identity.
  await tx.subscriberScanRun.update({ where: { id: replacement.id }, data: {
    status: "FAILED", publicationStatus: "RECOLLECTING", publicationLastError: job?.lastError || "MANUAL_RECOLLECTION_RESTART",
  } });
  const next = await createSubscriberScanUnderLock(tx, { agencyId, creatorId, now, recoveryIntent,
    reason: "subscriber_recollection_retry", normalizedEveryDays: integer(state?.scanEveryDays, DEFAULT_SCAN_EVERY_DAYS, 1, 30) });
  await tx.subscriberScanRun.update({ where: { id: replacement.id }, data: {
    summary: { ...object(replacement.summary), recollection: { cause, sourceJobId: job?.id || null,
      replacementRunId: next.run.id, replacementJobId: next.job.id, requestedAt: now.toISOString() } },
  } });
  await signalSubscriberDirectoryMaintenance({ db: tx, agencyId, creatorId,
    kind: SUBSCRIBER_MAINTENANCE_KIND.RECOVERY, dueAt: new Date(+now + 30_000), reason: "RECOLLECTION_RETRY" });
  publishPlannedJobAvailable(next.job);
  return { replaced: true, cause, ...next };
}

async function repairInvalidSubscriberPublisher(tx, { agencyId, creatorId, now, manual = false }) {
  if (typeof tx.jobInstance?.findFirst !== "function") return { replaced: false };
  const job = await tx.jobInstance.findFirst({ where: {
    agencyId, creatorId, jobKey: SUBSCRIBER_DIRECTORY_JOB_KEY, status: "PUBLISHING",
  }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] });
  if (!job) return continueSubscriberRecollection(tx, { agencyId, creatorId, now, manual });
  const runId = clean(job.params?.scanRunId, 180);
  let run = runId ? await tx.subscriberScanRun.findUnique({ where: { id: runId } }) : null;
  if (run && (run.agencyId !== agencyId || run.creatorId !== creatorId || run.jobId !== job.id)) {
    throw Object.assign(new Error("Subscriber publication job does not own its source run"), { code: "SUBSCRIBER_PUBLICATION_JOB_SCOPE_MISMATCH" });
  }
  const state = await tx.subscriberDirectoryState.findUnique({ where: { creatorId } });
  const cause = subscriberRecollectionCause(run, state);
  if (!cause) return { replaced: false };
  const recollectionAttempts = manual ? 0 : Number(job.params?.subscriberRecollectionAttempts || 0);
  if (cause === "SUBSCRIBER_PUBLICATION_SOURCE_PROOF_MISSING" && run?.hasMore === true
    && ["QUEUED","RUNNING"].includes(run.status) && run.publicationStatus === "PENDING") {
    // A publisher handed off before the final page is a resumable traversal,
    // not evidence to throw away hundreds of persisted pages and recollect.
    const previousRepair = object(object(run.summary).publicationSourceResume);
    const repairs = Number(previousRepair.offset) === Number(run.nextOffset)
      ? Number(previousRepair.attempts || 0) + 1 : 1;
    if (repairs > 3 && !manual) {
      await tx.jobInstance.updateMany({ where: { id: job.id, status: "PUBLISHING", leaseRevision: Number(job.leaseRevision || 0) },
        data: { status: "FAILED", completedAt: now, lastError: "SUBSCRIBER_PUBLICATION_NO_PROGRESS" } });
      await tx.subscriberScanRun.update({ where: { id: run.id }, data: { status: "FAILED", completedAt: now,
        lastError: "SUBSCRIBER_PUBLICATION_NO_PROGRESS", publicationLastError: "SUBSCRIBER_PUBLICATION_NO_PROGRESS" } });
      await tx.subscriberDirectoryState.updateMany({ where: { creatorId, lastJobId: job.id },
        data: { status: "FAILED", lastError: "SUBSCRIBER_PUBLICATION_NO_PROGRESS" } });
      await require("./creator-live-sync-service").stopRecovery(tx,job,"SUBSCRIBER_PUBLICATION_NO_PROGRESS",{attempts:repairs,now});
      return { replaced: false, stopped: true, blockedRun: run, existingJob: job, reason: "failed_terminal" };
    }
    const updated = await tx.jobInstance.updateMany({ where: { id: job.id, status: "PUBLISHING", leaseRevision: Number(job.leaseRevision || 0) },
      data: { status: "SCHEDULED", completedAt: null, nextRunAt: now, lastError: null, claimedAt: null, claimedByDeviceId: null,
        leaseUntil: null, leaseTokenHash: null, leaseRevision: { increment: 1 }, workId: null,
        continuation: { driverPhase: "execute", jobContinuation: { offset: Number(run.nextOffset || 0),
          pages: Number(run.pageCount || 0), scanned: Number(run.scannedCount || 0) } } } });
    if (!updated.count) return { replaced: false, waiting: true };
    await tx.subscriberScanRun.update({ where: { id: run.id }, data: { lastError: null, publicationLastError: null,
      summary: { ...object(run.summary), publicationSourceResume: { offset: Number(run.nextOffset || 0), attempts: repairs } } } });
    const resumed = await tx.jobInstance.findUnique({ where: { id: job.id } });
    publishPlannedJobAvailable(resumed);
    return { replaced: false, resumed: true, existingRun: run, existingJob: resumed };
  }
  if (recollectionAttempts >= 3) {
    const failure = `SUBSCRIBER_RECOLLECTION_EXHAUSTED: ${cause}`;
    if (!run) run = await tx.subscriberScanRun.create({ data: {
      id: runId || `subrecollection_${crypto.randomUUID()}`, agencyId, creatorId, jobId: runId ? job.id : null,
      status: "FAILED", publicationStatus: "RECOLLECTING", publicationGeneration: Number(state?.publicationGeneration || 0),
      lastError: failure, publicationLastError: failure, completedAt: now,
    } });
    await tx.jobInstance.updateMany({ where: { id: job.id, status: "PUBLISHING", leaseRevision: Number(job.leaseRevision || 0) },
      data: { status: "FAILED", completedAt: now, lastError: failure, claimedAt: null, claimedByDeviceId: null,
        leaseUntil: null, leaseTokenHash: null, leaseRevision: { increment: 1 }, workId: null, lastProgressAt: now,
        progress: { stage: "STOPPED", message: "Subscriber snapshot repair stopped; explicit retry required", recoveryCause: cause } } });
    if (run) await tx.subscriberScanRun.update({ where: { id: run.id }, data: {
      status: "FAILED", publicationStatus: "RECOLLECTING", completedAt: now, lastError: failure, publicationLastError: failure,
    } });
    await tx.subscriberDirectoryState.updateMany({ where: { creatorId, lastJobId: job.id }, data: { status: "FAILED", lastError: failure } });
    await require("./creator-live-sync-service").stopRecovery(tx, job, failure, { attempts: recollectionAttempts, now });
    return { replaced: false, stopped: true, blockedRun: run, existingJob: job, reason: "failed_terminal" };
  }
  // A newer valid owner must finish first. Never replace a live collector, or
  // recollect an old generation while the replacement is already publishing.
  const other = await tx.subscriberScanRun.findFirst({ where: {
    agencyId, creatorId, ...(run ? { id: { not: run.id } } : {}),
    status: { in: ACTIVE_RUN_STATUSES },
  }, orderBy: [{ publicationGeneration: "desc" }, { createdAt: "desc" }] });
  if (other) {
    const otherJob = other.jobId ? await tx.jobInstance.findUnique({ where: { id: other.jobId } }) : null;
    if (otherJob && (otherJob.agencyId !== agencyId || otherJob.creatorId !== creatorId
      || otherJob.jobKey !== SUBSCRIBER_DIRECTORY_JOB_KEY || otherJob.params?.scanRunId !== other.id)) {
      throw Object.assign(new Error("Subscriber replacement job scope is inconsistent"), { code: "SUBSCRIBER_PUBLICATION_JOB_SCOPE_MISMATCH" });
    }
    if (otherJob && ["SCHEDULED", "CLAIMED", "PUBLISHING", "PAUSED"].includes(otherJob.status)) return { replaced: false, waiting: true };
  }
  const terminal = await tx.jobInstance.updateMany({
    where: { id: job.id, agencyId, creatorId, status: "PUBLISHING", leaseRevision: Number(job.leaseRevision || 0) },
    data: { status: "FAILED", completedAt: now, lastError: cause,
      claimedAt: null, claimedByDeviceId: null, leaseUntil: null, leaseTokenHash: null, workId: null, continuation: null,
      progress: { stage: "RECOVERY", message: "Subscriber snapshot requires a fresh collection", recoveryCause: cause }, lastProgressAt: now },
  });
  if (!terminal.count) return { replaced: false, waiting: true };
  if (!run) run = await tx.subscriberScanRun.create({ data: {
    id: runId || `subrecollection_${crypto.randomUUID()}`, agencyId, creatorId,
    jobId: runId ? job.id : null, status: "FAILED", publicationStatus: "RECOLLECTING",
    publicationGeneration: Number(state?.publicationGeneration || 0),
    lastError: cause, publicationLastError: cause,
    summary: { missingSourceRun: true, sourceJobId: job.id },
  } });
  if (run) await tx.subscriberScanRun.update({ where: { id: run.id }, data: {
    status: "FAILED", publicationStatus: "RECOLLECTING", completedAt: now,
    publicationLastError: cause, lastError: cause,
    summary: { ...object(run.summary), recollection: { cause, sourceJobId: job.id, requestedAt: now.toISOString() } },
  } });
  if (other) await tx.subscriberScanRun.updateMany({ where: { id: other.id, status: { in: ACTIVE_RUN_STATUSES } },
    data: { status: "FAILED", completedAt: now, lastError: "orphaned scan before publication recollection" } });
  if (typeof tx.fanObservationReadLease?.deleteMany === "function") await tx.fanObservationReadLease.deleteMany({ where: { jobId: job.id } });
  const recoveryIntent = await require("./creator-live-sync-service").pendingRecovery(tx, creatorId, "subscribers");
  const replacement = await createSubscriberScanUnderLock(tx, {
    agencyId, creatorId, now, reason: "subscriber_publication_recollection", recoveryIntent,
    recollectionAttempts: recollectionAttempts + 1,
    normalizedEveryDays: integer(state?.scanEveryDays, DEFAULT_SCAN_EVERY_DAYS, 1, 30),
  });
  if (run) await tx.subscriberScanRun.update({ where: { id: run.id }, data: {
    summary: { ...object(run.summary), recollection: { cause, sourceJobId: job.id,
      replacementRunId: replacement.run.id, replacementJobId: replacement.job.id, requestedAt: now.toISOString() } },
  } });
  await signalSubscriberDirectoryMaintenance({ db: tx, agencyId, creatorId,
    kind: SUBSCRIBER_MAINTENANCE_KIND.RECOVERY, dueAt: new Date(+now + 30_000), reason: "RECOLLECTION_STARTED" });
  publishPlannedJobAvailable(replacement.job);
  return { replaced: true, cause, ...replacement };
}

async function ensureSubscriberScanDue({ db = prisma, agencyId, creatorId, priority = 10, now = new Date() } = {}) {
  // This preflight can adopt a terminal job or settle already-published debt.
  // Keep those writes in the UTC owner boundary even for a root-client caller;
  // provider scheduling below retains its separate owner transaction.
  const { state, recoveryIntent } = await runDbTransaction(db, async tx => {
    const state = await tx.subscriberDirectoryState.findUnique({ where: { creatorId } });
    const sync=require("./creator-live-sync-service");
    let recoveryIntent=await sync.pendingRecovery(tx,creatorId,"subscribers");
    if (recoveryIntent && state?.currentRunId && state.publishedAt) {
      const published = await tx.subscriberScanRun.findUnique({ where: { id: state.currentRunId } });
      if (published?.status === "PUBLISHED" && published.publicationStatus === "COMPLETE" && published.hasMore === false
        && published.fanProjectionStatus === "COMPLETE" && published.createdAt
        && +new Date(recoveryIntent.targetAt) <= +new Date(published.createdAt)) {
        await sync.completeRecovery(tx,{id:published.jobId,agencyId,creatorId,jobKey:SUBSCRIBER_DIRECTORY_JOB_KEY,
          params:{collectionMode:"full",collectionRequestedAt:new Date(published.createdAt).toISOString()}},true,{deferPlanningWake:true});
        recoveryIntent=await sync.pendingRecovery(tx,creatorId,"subscribers");
      }
    }
    return { state, recoveryIntent };
  });
  if (state?.publishedAt && !recoveryIntent) {
    // A prior published snapshot does not prove that a later generation has
    // finished publication. Reconnect/recurring planning must also repair a
    // stranded publisher without scheduling a duplicate provider scan.
    const recovering = await runDbTransaction(db, async tx => {
      await lockSubscriberPublicationCreator(tx, agencyId, creatorId);
      const debt = await hasSubscriberPublicationDebt({ db: tx, agencyId, creatorId });
      const publisher = !debt && typeof tx.jobInstance?.findFirst === "function"
        ? await tx.jobInstance.findFirst({ where: { agencyId, creatorId, jobKey: SUBSCRIBER_DIRECTORY_JOB_KEY, status: "PUBLISHING" }, select: { id: true } }) : null;
      if (!debt && !publisher) return false;
      await ensureSubscriberDirectoryMaintenance({
        db: tx, agencyId, creatorId, kind: SUBSCRIBER_MAINTENANCE_KIND.RECOVERY,
        reason: "EXISTING_PUBLICATION_DEBT",
      });
      return true;
    });
    return { ok: true, created: false, reason: recovering ? "publication_recovery_in_progress" : "live_no_recovery_debt" };
  }
  return scheduleSubscriberScan({db,agencyId,creatorId,priority,recoveryIntent,
    scanEveryDays:state?.scanEveryDays || DEFAULT_SCAN_EVERY_DAYS,
    reason:recoveryIntent?.reason || "subscriber_directory_initial"});
}

function normalizeChunkItem(item, {
  runId, agencyId, creatorId, observedAt, producerObservedAt = null,
  observationTimeBasis = "SERVER_SCAN_GENERATION_LEGACY",
}) {
  const raw = object(item);
  require("./usd-money-contract").requireUsdCurrency(raw.currency, { allowMissing: true });
  const fanId = exactFanId(raw.fanId ?? raw.userId ?? raw.id);
  if (!fanId) return null;
  // Missing/malformed provider fields carry no observation. Explicit null keeps
  // its existing FanData semantics (relationship clear, no identity overwrite)
  // and must stay distinct from a value that failed parsing. String(object) must never become
  // a newer canonical name, avatar or subscription type.
  const textField = (value, max) => typeof value === "string" ? clean(value, max) : null;
  const validDateField = value => (typeof value === "string" || value instanceof Date) && dateOrNull(value) !== null;
  const dateField = value => validDateField(value) ? dateOrNull(value) : null;
  const validCentsField = value => typeof value === "number" && integerOrNull(value, 0, 2_000_000_000) !== null;
  const fieldObserved = (field, valid) => Object.prototype.hasOwnProperty.call(raw, field)
    && (raw[field] === null || valid(raw[field]));
  const lastSeenIsNull = raw.lastSeenIsNull === true;
  const relationshipInputToCanonical = {
    canReceiveChatMessage: "canReceiveChatMessage",
    subscriptionType: "fanSubscriptionType",
    fanSubscribesToCreator: "fanSubscribesToCreator",
    fanSubscriptionActive: "fanSubscriptionActive",
    fanSubscriptionExpiresAt: "fanSubscriptionExpiresAt",
    creatorFollowsFan: "creatorFollowsFan",
    creatorFollowExpiresAt: "creatorFollowExpiresAt",
    blocked: "blocked",
    restricted: "restricted",
    performer: "performer",
    subscribePriceCents: "subscribePriceCents",
    lastSeenAt: "lastSeenAt",
  };
  const relationshipFieldValid = {
    subscriptionType: value => typeof value === "string" && value.trim().length <= 100,
    fanSubscriptionExpiresAt: validDateField,
    creatorFollowExpiresAt: validDateField,
    lastSeenAt: validDateField,
    subscribePriceCents: validCentsField,
  };
  const observedRelationshipFields = Object.entries(relationshipInputToCanonical)
    // An older producer sent {lastSeenAt:null,lastSeenIsNull:false} for
    // malformed blank input. It is not an observation of hidden presence.
    .filter(([field]) => field !== "lastSeenAt" || raw.lastSeenAt !== null || raw.lastSeenIsNull !== false)
    .filter(([inputField]) => fieldObserved(inputField, relationshipFieldValid[inputField] || (value => typeof value === "boolean")))
    .map(([, canonicalField]) => canonicalField);
  const observedIdentityFields = [
    ["username", "username"], ["name", "platformDisplayName"], ["avatarUrl", "avatarUrl"], ["headerUrl", "headerUrl"],
  ].filter(([inputField]) => fieldObserved(inputField, value => typeof value === "string")).map(([, canonicalField]) => canonicalField);
  const observedValueFields = [
    "totalSpentCents", "messagesSpentCents", "tipsSpentCents", "subscriptionsSpentCents", "postsSpentCents", "streamsSpentCents",
  ].filter((field) => Object.prototype.hasOwnProperty.call(raw, field));
  const metadata = {
    ...object(raw.metadata),
    fanDataObservedFields: { identity: observedIdentityFields, relationship: observedRelationshipFields, value: observedValueFields },
    fanDataObservationTimeBasis: observationTimeBasis,
    producerObservedAt: producerObservedAt?.toISOString?.() || null,
  };
  const normalized = {
    runId,
    agencyId,
    creatorId,
    fanId,
    dialogId: exactFanId(raw.dialogId ?? raw.withUserId ?? fanId),
    username: textField(raw.username, 160),
    name: textField(raw.name ?? raw.displayName, 240),
    avatarUrl: textField(raw.avatarUrl ?? raw.avatar, 1000),
    totalSpentCents: integerOrNull(raw.totalSpentCents, 0, 2_000_000_000),
    messagesSpentCents: integerOrNull(raw.messagesSpentCents, 0, 2_000_000_000),
    tipsSpentCents: integerOrNull(raw.tipsSpentCents, 0, 2_000_000_000),
    subscriptionsSpentCents: integerOrNull(raw.subscriptionsSpentCents, 0, 2_000_000_000),
    postsSpentCents: integerOrNull(raw.postsSpentCents, 0, 2_000_000_000),
    streamsSpentCents: integerOrNull(raw.streamsSpentCents, 0, 2_000_000_000),
    valueAvailability: valueAvailability(raw),
    lastSeenAt: dateField(raw.lastSeenAt),
    lastSeenIsNull,
    canReceiveChatMessage: boolOrNull(raw.canReceiveChatMessage),
    isActive: boolOrNull(raw.isActive),
    subscribedOn: boolOrNull(raw.subscribedOn),
    subscribedBy: boolOrNull(raw.subscribedBy),
    subscriptionType: relationshipFieldValid.subscriptionType(raw.subscriptionType)
      ? textField(raw.subscriptionType, 100) : null,
    fanSubscribesToCreator: boolOrNull(raw.fanSubscribesToCreator),
    fanSubscriptionActive: boolOrNull(raw.fanSubscriptionActive),
    fanSubscriptionExpiresAt: dateField(raw.fanSubscriptionExpiresAt),
    creatorFollowsFan: boolOrNull(raw.creatorFollowsFan),
    creatorFollowExpiresAt: dateField(raw.creatorFollowExpiresAt),
    blocked: boolOrNull(raw.blocked),
    restricted: boolOrNull(raw.restricted),
    performer: boolOrNull(raw.performer),
    subscribePriceCents: validCentsField(raw.subscribePriceCents) ? raw.subscribePriceCents : null,
    metadata,
    observedAt,
  };
  normalized.contentHash =
    clean(raw.contentHash, 128) ||
    hashJson({
      fanId: normalized.fanId,
      dialogId: normalized.dialogId,
      username: normalized.username,
      name: normalized.name,
      avatarUrl: normalized.avatarUrl,
      totalSpentCents: normalized.totalSpentCents,
      messagesSpentCents: normalized.messagesSpentCents,
      tipsSpentCents: normalized.tipsSpentCents,
      subscriptionsSpentCents: normalized.subscriptionsSpentCents,
      postsSpentCents: normalized.postsSpentCents,
      streamsSpentCents: normalized.streamsSpentCents,
      valueAvailability: normalized.valueAvailability,
      lastSeenAt: normalized.lastSeenAt?.toISOString?.() || null,
      lastSeenIsNull: normalized.lastSeenIsNull,
      canReceiveChatMessage: normalized.canReceiveChatMessage,
      isActive: normalized.isActive,
      subscribedOn: normalized.subscribedOn,
      subscribedBy: normalized.subscribedBy,
      subscriptionType: normalized.subscriptionType,
      fanSubscribesToCreator: normalized.fanSubscribesToCreator,
      fanSubscriptionActive: normalized.fanSubscriptionActive,
      fanSubscriptionExpiresAt: normalized.fanSubscriptionExpiresAt?.toISOString?.() || null,
      creatorFollowsFan: normalized.creatorFollowsFan,
      creatorFollowExpiresAt: normalized.creatorFollowExpiresAt?.toISOString?.() || null,
      blocked: normalized.blocked, restricted: normalized.restricted, performer: normalized.performer,
      subscribePriceCents: normalized.subscribePriceCents,
    });
  return normalized;
}

function assertSubscriberPublicationBarrier(run) {
  const projectionStatus = String(run?.fanProjectionStatus || "PENDING");
  const projectionCursorOffset = Number(run?.fanProjectionCursorOffset || 0);
  const projectionCount = Number(run?.fanProjectionCount || 0);
  const scannedCount = Number(run?.scannedCount || 0);
  const expectedOffset = Number(run?.nextOffset || 0);
  if (projectionStatus !== "COMPLETE" || run?.hasMore !== false || projectionCursorOffset < expectedOffset || projectionCount < scannedCount) {
    const error = new Error("Subscriber canonical FanData projection has not crossed the publish barrier");
    error.code = "SUBSCRIBER_FAN_FACTS_PROJECTION_INCOMPLETE";
    throw error;
  }
}

async function lockSubscriberPublicationRun(db, runId) {
  if (typeof db?.$queryRawUnsafe === "function") {
    const rows = await db.$queryRawUnsafe(`SELECT * FROM "SubscriberScanRun" WHERE "id" = $1 FOR UPDATE`, runId);
    return rows?.[0] || null;
  }
  return db.subscriberScanRun.findUnique({ where: { id: runId } });
}

async function publicationTransaction(db, agencyId, creatorId, work, {
  maxWaitMs = 30_000,
  timeoutMs = 45_000,
  maintenanceSignal = null,
} = {}) {
  const maxWait = Math.max(250, Math.min(30_000, Number(maxWaitMs) || 30_000));
  const timeout = Math.max(250, Math.min(45_000, Number(timeoutMs) || 45_000));
  return runDbTransaction(db, async (tx) => {
    // Canonical Subscriber durable mutation lock order:
    //   1) agency-wide automation write fence
    //   2) creator-local Subscriber advisory lock
    //   3) durable maintenance signal row (when maintenance owns the work)
    // No maintenance path is allowed to invert (3)->(2).
    await lockAutomationWriteCommitFence({ db: tx, agencyId, creatorId });
    await lockSubscriberPublicationCreator(tx, agencyId, creatorId);
    let claim = null;
    if (maintenanceSignal) {
      claim = await lockSubscriberMaintenanceClaimRow({ db: tx, signal: maintenanceSignal });
      if (!claim) {
        const error = new Error("Subscriber maintenance claim is stale or expired before durable mutation");
        error.code = "SUBSCRIBER_MAINTENANCE_CLAIM_STALE";
        throw error;
      }
    }
    return work(tx, claim);
  }, { maxWait, timeout, lockTimeoutMs: Math.min(maxWait, 5_000), statementTimeoutMs: Math.min(timeout, 15_000) });
}

async function projectHiddenOnlineChunk(db, run, itemIds, now) {
  if (!itemIds.length || typeof db?.$executeRawUnsafe !== "function") return;
  await db.$executeRawUnsafe(
    `
    INSERT INTO "HiddenOnlineUser" (
      "id", "agencyId", "creatorId", "fanId", "dialogId", "username", "name",
      "totalSpentCents", "status", "signals", "metadata", "lastSignalAt", "createdAt", "updatedAt"
    )
    SELECT
      'hidden_' || md5(i."creatorId" || ':' || i."fanId"), i."agencyId", i."creatorId", i."fanId",
      i."dialogId", i."username", i."name", i."totalSpentCents", 'active', '["lastSeen:null"]'::jsonb,
      jsonb_build_object(
        'source', 'subscriber_directory', 'scanRunId', i."runId", 'lastSeen', NULL,
        'avatar', i."avatarUrl", 'canReceiveChatMessage', i."canReceiveChatMessage",
        'isActive', i."isActive", 'subscribedOn', i."subscribedOn", 'subscribedBy', i."subscribedBy"
      ), $2, $2, $2
    FROM "SubscriberScanItem" i
    WHERE i."runId" = $1 AND i."id" = ANY($3::text[]) AND i."lastSeenIsNull" = true
    ON CONFLICT ("creatorId", "fanId") DO UPDATE SET
      "dialogId" = EXCLUDED."dialogId", "username" = EXCLUDED."username", "name" = EXCLUDED."name",
      "totalSpentCents" = EXCLUDED."totalSpentCents",
      "status" = CASE WHEN "HiddenOnlineUser"."status" IN ('ignored', 'blocked') THEN "HiddenOnlineUser"."status" ELSE 'active' END,
      "signals" = EXCLUDED."signals",
      "metadata" = (COALESCE("HiddenOnlineUser"."metadata", '{}'::jsonb) - 'removedByScanRunId') || EXCLUDED."metadata",
      "lastSignalAt" = EXCLUDED."lastSignalAt", "updatedAt" = EXCLUDED."updatedAt"
    `,
    run.id, now, itemIds,
  );
  // Membership belongs to the published SubscriberScanItem cohort. The status
  // here belongs to operator overrides (active/ignored/blocked); a scan must
  // never encode source disappearance as a fourth operator status.
  await db.$executeRawUnsafe(
    `
    UPDATE "HiddenOnlineUser" h
    SET "updatedAt" = $4,
        "metadata" = COALESCE(h."metadata", '{}'::jsonb) || jsonb_build_object('removedByScanRunId', $1)
    FROM "SubscriberScanItem" i
    WHERE i."runId" = $1 AND i."id" = ANY($2::text[]) AND i."lastSeenIsNull" = false
      AND h."agencyId" = $3 AND h."creatorId" = $5 AND h."fanId" = i."fanId" AND h."status" = 'active'
    `,
    run.id, itemIds, run.agencyId, now, run.creatorId,
  );
}

async function markHiddenOnlineDisappeared(db, run, fanIds, now) {
  if (!fanIds.length || typeof db?.$executeRawUnsafe !== "function") return;
  await db.$executeRawUnsafe(
    `
    UPDATE "HiddenOnlineUser"
    SET "updatedAt" = $4,
        "metadata" = COALESCE("metadata", '{}'::jsonb) || jsonb_build_object('removedByScanRunId', $1)
    WHERE "agencyId" = $2 AND "creatorId" = $3 AND "fanId" = ANY($5::text[]) AND "status" = 'active'
    `,
    run.id, run.agencyId, run.creatorId, now, fanIds,
  );
}

async function advanceSubscriberPublication(db, { runId, jobId, scanEveryDays }) {
  const run = await lockSubscriberPublicationRun(db, runId);
  if (!run) throw new Error("Subscriber directory scan run is missing during publication");
  if (run.status === "SUPERSEDED" && String(run.publicationStatus || "") === "COMPLETE") return { complete: true, run, summary: run.summary || {} };
  if (run.status === "PUBLISHED" && String(run.publicationStatus || "") === "COMPLETE") {
    return { complete: true, run, summary: run.summary || {} };
  }
  const now = await dbAuthorityNow({ db, fallbackNow: new Date() });
  let phase = String(run.publicationStatus || "PENDING").toUpperCase();
  if (!["PENDING", "CURRENT", "PREVIOUS", "FINALIZE", "COMPLETE", "RECOLLECTING"].includes(phase)) {
    const error = new Error(`Unknown subscriber publication phase ${phase}`);
    error.code = "SUBSCRIBER_PUBLICATION_PHASE_INVALID";
    throw error;
  }

  const generation = Number(run.publicationGeneration || 0);
  const generationState = await db.subscriberDirectoryState.findUnique({
    where: { creatorId: run.creatorId },
    select: { currentRunId: true, publicationGeneration: true, publishedGeneration: true },
  });
  const latestGeneration = Number(generationState?.publicationGeneration || 0);
  const publishedGeneration = Number(generationState?.publishedGeneration || 0);

  // If a newer generation is already published, every remaining phase of this
  // run is obsolete.  It is safe to close it as SUPERSEDED because the newer
  // generation has already replaced all derived state.  If a newer generation
  // is merely allocated but not yet published, fail closed and keep the
  // publication fence active rather than expose mixed generations.
  if (publishedGeneration > generation) {
    const superseded = await db.subscriberScanRun.update({
      where: { id: run.id },
      data: {
        status: "SUPERSEDED",
        publicationStatus: "COMPLETE",
        publicationCursorId: null,
        publicationCompletedAt: run.publicationCompletedAt || now,
        completedAt: run.completedAt || now,
        publicationLastError: null,
      },
    });
    if (phase === "RECOLLECTING") await signalSubscriberDirectoryMaintenance({
      db, agencyId: run.agencyId, creatorId: run.creatorId,
      kind: SUBSCRIBER_MAINTENANCE_KIND.DERIVED_PLANNING, reason: "RECOLLECTION_FENCE_CLOSED",
    });
    return { complete: true, phase: "COMPLETE", run: superseded, summary: superseded.summary || run.summary || {}, supersededByGeneration: publishedGeneration };
  }
  if (!Number.isInteger(generation) || generation <= 0) {
    const error = new Error("Subscriber publication generation is missing");
    error.code = "SUBSCRIBER_PUBLICATION_GENERATION_MISSING";
    throw error;
  }
  assertSubscriberPublicationBarrier(run);
  if (latestGeneration > generation && phase !== "COMPLETE") {
    const error = new Error(`Subscriber publication generation ${generation} is stale behind allocated generation ${latestGeneration}`);
    error.code = "SUBSCRIBER_PUBLICATION_GENERATION_STALE";
    throw error;
  }

  if (phase === "PENDING") {
    const state = generationState || await db.subscriberDirectoryState.findUnique({ where: { creatorId: run.creatorId } });
    const previousRunId = state?.currentRunId && state.currentRunId !== run.id ? state.currentRunId : null;
    const updated = await db.subscriberScanRun.update({
      where: { id: run.id },
      data: {
        publicationStatus: "CURRENT", publicationCursorId: null, publicationPreviousRunId: previousRunId,
        publicationAddedCount: 0, publicationChangedCount: 0, publicationDisappearedCount: 0,
        publicationStartedAt: run.publicationStartedAt || now, publicationCompletedAt: null, publicationLastError: null,
      },
    });
    return { complete: false, phase: "CURRENT", run: updated };
  }

  if (phase === "CURRENT") {
    const cursorId = clean(run.publicationCursorId, 180);
    const items = await db.subscriberScanItem.findMany({
      where: { runId: run.id, ...(cursorId ? { id: { gt: cursorId } } : {}) },
      orderBy: { id: "asc" }, take: PUBLICATION_BATCH_SIZE,
      select: { id: true, fanId: true, contentHash: true, lastSeenIsNull: true },
    });
    if (!items.length) {
      const updated = await db.subscriberScanRun.update({ where: { id: run.id }, data: { publicationStatus: "PREVIOUS", publicationCursorId: null } });
      return { complete: false, phase: "PREVIOUS", run: updated };
    }
    const fanIds = items.map((item) => item.fanId);
    const previousRows = run.publicationPreviousRunId
      ? await db.subscriberScanItem.findMany({
          where: { runId: run.publicationPreviousRunId, fanId: { in: fanIds } },
          select: { fanId: true, contentHash: true },
        })
      : [];
    const previousByFan = new Map(previousRows.map((item) => [String(item.fanId), item]));
    let added = 0;
    let changed = 0;
    for (const item of items) {
      const previous = previousByFan.get(String(item.fanId));
      if (!previous) added += 1;
      else if (String(previous.contentHash || "") !== String(item.contentHash || "")) changed += 1;
    }
    const itemIds = items.map((item) => item.id);
    await projectHiddenOnlineChunk(db, run, itemIds, now);
    await projectFollowBackProjectionChunk({ db, agencyId: run.agencyId, creatorId: run.creatorId, runId: run.id, itemIds, now });
    await projectFollowAutomationProjectionChunk({ db, agencyId: run.agencyId, creatorId: run.creatorId, runId: run.id, itemIds, now });
    const exhausted = items.length < PUBLICATION_BATCH_SIZE;
    const updated = await db.subscriberScanRun.update({
      where: { id: run.id },
      data: {
        publicationStatus: exhausted ? "PREVIOUS" : "CURRENT",
        publicationCursorId: exhausted ? null : items[items.length - 1].id,
        publicationAddedCount: { increment: added }, publicationChangedCount: { increment: changed },
        publicationLastError: null,
      },
    });
    return { complete: false, phase: exhausted ? "PREVIOUS" : "CURRENT", run: updated, processed: items.length };
  }

  if (phase === "PREVIOUS") {
    const previousRunId = clean(run.publicationPreviousRunId, 180);
    if (!previousRunId) {
      const updated = await db.subscriberScanRun.update({ where: { id: run.id }, data: { publicationStatus: "FINALIZE", publicationCursorId: null } });
      return { complete: false, phase: "FINALIZE", run: updated };
    }
    const cursorId = clean(run.publicationCursorId, 180);
    const previousItems = await db.subscriberScanItem.findMany({
      where: { runId: previousRunId, ...(cursorId ? { id: { gt: cursorId } } : {}) },
      orderBy: { id: "asc" }, take: PUBLICATION_BATCH_SIZE, select: { id: true, fanId: true },
    });
    if (!previousItems.length) {
      const updated = await db.subscriberScanRun.update({ where: { id: run.id }, data: { publicationStatus: "FINALIZE", publicationCursorId: null } });
      return { complete: false, phase: "FINALIZE", run: updated };
    }
    const fanIds = previousItems.map((item) => item.fanId);
    const currentItems = await db.subscriberScanItem.findMany({
      where: { runId: run.id, fanId: { in: fanIds } }, select: { fanId: true },
    });
    const current = new Set(currentItems.map((item) => String(item.fanId)));
    const disappeared = fanIds.filter((fanId) => !current.has(String(fanId)));
    await markHiddenOnlineDisappeared(db, run, disappeared, now);
    await staleFollowBackProjectionFans({ db, agencyId: run.agencyId, creatorId: run.creatorId, runId: run.id, fanIds: disappeared, now });
    await staleFollowAutomationProjectionFans({ db, agencyId: run.agencyId, creatorId: run.creatorId, runId: run.id, fanIds: disappeared, now });
    const exhausted = previousItems.length < PUBLICATION_BATCH_SIZE;
    const updated = await db.subscriberScanRun.update({
      where: { id: run.id },
      data: {
        publicationStatus: exhausted ? "FINALIZE" : "PREVIOUS",
        publicationCursorId: exhausted ? null : previousItems[previousItems.length - 1].id,
        publicationDisappearedCount: { increment: disappeared.length }, publicationLastError: null,
      },
    });
    return { complete: false, phase: exhausted ? "FINALIZE" : "PREVIOUS", run: updated, processed: previousItems.length };
  }

  if (phase === "FINALIZE") {
    const totalCount = Number(run.scannedCount || 0);
    const hiddenCount = Number(run.hiddenCount || 0);
    const addedCount = Number(run.publicationAddedCount || 0);
    const changedCount = Number(run.publicationChangedCount || 0);
    const disappearedCount = Number(run.publicationDisappearedCount || 0);
    const previousRunId = clean(run.publicationPreviousRunId, 180);
    const nextScanAt = new Date(now.getTime() + integer(scanEveryDays, DEFAULT_SCAN_EVERY_DAYS, 1, 30) * 24 * 60 * 60 * 1000);
    const summary = {
      totalCount, hiddenCount, addedCount, changedCount, disappearedCount,
      currentRunId: run.id, previousRunId,
      publicationGeneration: generation,
      fanProjectionStatus: String(run.fanProjectionStatus || "PENDING"),
      fanProjectionCursorOffset: Number(run.fanProjectionCursorOffset || 0),
      fanProjectionCount: Number(run.fanProjectionCount || 0),
      publicationTopology: "durable_chunked_generation_v2",
      traversal: object(run.summary).traversal || null,
    };

    // Monotonic generation CAS: only the latest allocated generation may move
    // currentRunId forward, and publishedGeneration can only increase.  The
    // creator advisory lock removes ordinary contention; the CAS is the durable
    // source-level fence against old/new FINALIZE reordering and legacy callers.
    const stateCas = await db.subscriberDirectoryState.updateMany({
      where: {
        creatorId: run.creatorId,
        publicationGeneration: generation,
        publishedGeneration: { lt: generation },
      },
      data: {
        currentRunId: run.id, previousRunId, lastJobId: jobId, status: "READY",
        scanEveryDays: integer(scanEveryDays, DEFAULT_SCAN_EVERY_DAYS, 1, 30),
        nextScanAt, publishedAt: now, totalCount, hiddenCount, addedCount, changedCount, disappearedCount,
        publishedGeneration: generation, summary, lastError: null,
      },
    });

    if (!Number(stateCas?.count || 0)) {
      const currentState = await db.subscriberDirectoryState.findUnique({
        where: { creatorId: run.creatorId },
        select: { currentRunId: true, publicationGeneration: true, publishedGeneration: true },
      });
      const currentPublishedGeneration = Number(currentState?.publishedGeneration || 0);
      const alreadyCommitted = currentState?.currentRunId === run.id && currentPublishedGeneration === generation;
      if (!alreadyCommitted) {
        if (currentPublishedGeneration > generation) {
          const superseded = await db.subscriberScanRun.update({
            where: { id: run.id },
            data: {
              status: "SUPERSEDED", publicationStatus: "COMPLETE", publicationCursorId: null,
              publicationCompletedAt: now, completedAt: now, publicationLastError: null,
            },
          });
          return { complete: true, phase: "COMPLETE", run: superseded, summary: superseded.summary || run.summary || {}, supersededByGeneration: currentPublishedGeneration };
        }
        const error = new Error("Subscriber publication FINALIZE lost the monotonic generation CAS");
        error.code = "SUBSCRIBER_PUBLICATION_GENERATION_CAS_LOST";
        throw error;
      }
    }

    // Durable derived work is part of the same source commit. The recurring
    // executor consumes the current published generation independently of the
    // subscriber lease and its short publication transaction.
    summary.derivedPlanningWake = await publishSubscriberDerivedPlanningWake(db, run);
    const committed = await db.subscriberScanRun.updateMany({
      where: { id: run.id, publicationGeneration: generation, publicationStatus: "FINALIZE" },
      data: {
        status: "PUBLISHED", completedAt: now, publishedAt: now, hasMore: false, summary,
        publicationStatus: "COMPLETE", publicationCursorId: null, publicationCompletedAt: now, publicationLastError: null,
      },
    });
    let updated = null;
    if (Number(committed?.count || 0)) {
      updated = await db.subscriberScanRun.findUnique({ where: { id: run.id } });
    } else {
      updated = await db.subscriberScanRun.findUnique({ where: { id: run.id } });
      if (!(updated?.status === "PUBLISHED" && String(updated?.publicationStatus || "") === "COMPLETE")) {
        const error = new Error("Subscriber publication run generation changed before FINALIZE commit");
        error.code = "SUBSCRIBER_PUBLICATION_RUN_CAS_LOST";
        throw error;
      }
    }
    if (previousRunId) {
      await db.subscriberScanRun.updateMany({
        where: { id: previousRunId, status: "PUBLISHED", publicationGeneration: { lt: generation } },
        data: { status: "SUPERSEDED" },
      });
    }
    return { complete: true, phase: "COMPLETE", run: updated, summary };
  }

  return { complete: true, phase: "COMPLETE", run, summary: run.summary || {} };
}

async function publishRun(db, run, { jobId, scanEveryDays, maxSteps = 8 } = {}) {
  const runId = clean(run?.id, 120);
  if (!runId) throw new Error("Subscriber publication run id is required");
  const stepBudget = Math.max(1, Math.min(32, Number(maxSteps) || 8));
  let lastResult = null;
  // Request/job-completion work is deliberately bounded. Durable phase/cursor
  // state plus the creator-scoped RECOVERY signal own convergence beyond this
  // small synchronous budget.
  for (let step = 0; step < stepBudget; step += 1) {
    const result = await publicationTransaction(
      db,
      run.agencyId,
      run.creatorId,
      (tx) => advanceSubscriberPublication(tx, { runId, jobId, scanEveryDays }),
    );
    lastResult = result;
    if (result?.complete) {
      return {
        complete: true,
        steps: step + 1,
        summary: result.summary || result.run?.summary || {},
        run: result.run || null,
      };
    }
  }
  return {
    complete: false,
    steps: stepBudget,
    reason: "step_budget_exhausted",
    summary: lastResult?.summary || lastResult?.run?.summary || run.summary || {},
    run: lastResult?.run || null,
  };
}

async function applySubscriberScanChunk({
  db, job, deviceId = null, chunkResult, consumeObservationToken = consumeFanObservationToken,
}) {
  if (job.jobKey !== SUBSCRIBER_DIRECTORY_JOB_KEY) return null;
  const chunk = object(chunkResult);
  if (chunk.kind !== "subscriber_directory_page") throw new Error("Unsupported subscriber directory chunk");
  const runId = clean(chunk.scanRunId, 120);
  if (!runId || runId !== clean(job.params?.scanRunId, 120)) throw new Error("Subscriber scan run mismatch");
  let run = null;
  if (typeof db.$queryRawUnsafe === "function") {
    const locked = await db.$queryRawUnsafe(
      `SELECT * FROM "SubscriberScanRun" WHERE "id" = $1 FOR UPDATE`,
      runId
    );
    run = locked?.[0] || null;
  } else {
    run = await db.subscriberScanRun.findUnique({ where: { id: runId } });
  }
  if (!run || run.creatorId !== job.creatorId || run.agencyId !== job.agencyId)
    throw new Error("Subscriber scan run is outside job scope");
  if (["PUBLISHED", "SUPERSEDED"].includes(run.status))
    return { duplicate: true, published: true, summary: run.summary || {} };
  if (run.publicationStatus === "RECOLLECTING") {
    throw Object.assign(new Error("Subscriber scan was replaced by a fresh collection generation"), { code: "SUBSCRIBER_SCAN_RECOLLECTED" });
  }

  const offset = integerOrNull(chunk.offset, 0, 10_000_000);
  if (offset === null) {
    const error = new Error("Subscriber page offset must be a non-negative integer");
    error.code = "SUBSCRIBER_SCAN_OFFSET_INVALID";
    throw error;
  }
  if (typeof chunk.hasMore !== "boolean") throw Object.assign(new Error("Subscriber hasMore must be explicit"), { code: "SUBSCRIBER_SCAN_HAS_MORE_INVALID" });
  const hasMore = chunk.hasMore;
  if (!Array.isArray(chunk.items)) throw Object.assign(new Error("SUBSCRIBER_SCAN_ITEMS_REQUIRED"), { code: "SUBSCRIBER_SCAN_ITEMS_REQUIRED" });
  if (chunk.items.length > MAX_PAGE_ITEMS) {
    const error = new Error(`Subscriber page exceeds ${MAX_PAGE_ITEMS} items`);
    error.code = "SUBSCRIBER_SCAN_PAGE_TOO_LARGE";
    throw error;
  }
  const itemsInput = chunk.items;
  const expectedOffset = Number(run.nextOffset || 0);
  if (offset !== expectedOffset) {
    const existingReplay = await db.subscriberScanPage.findUnique({ where: { runId_offset: { runId, offset } } });
    if (!existingReplay) {
      const error = new Error(`Subscriber page offset ${offset} does not match durable cursor ${expectedOffset}`);
      error.code = offset < expectedOffset ? "SUBSCRIBER_SCAN_REWIND" : "SUBSCRIBER_SCAN_GAP";
      throw error;
    }
  }
  // V2 follows the OF source window (20), before OF filters unavailable users.
  // V1 remains readable during rolling deployment and for lost-ACK replays.
  const pagination = object(chunk.pagination);
  const sourceWindow = pagination.contract === "of_subscribers_offset_v2";
  if (Object.keys(pagination).length && (!sourceWindow || pagination.limit !== 20 || itemsInput.length > 20)) {
    throw Object.assign(new Error("Subscriber pagination contract is invalid"), { code: "SUBSCRIBER_SCAN_PAGINATION_INVALID" });
  }
  const serverDerivedNextOffset = offset + (sourceWindow && hasMore ? 20 : itemsInput.length);
  const nextOffsetSubmitted = chunk.nextOffset !== null && chunk.nextOffset !== undefined && chunk.nextOffset !== "";
  const submittedNextOffset = nextOffsetSubmitted ? integerOrNull(chunk.nextOffset, 0, 10_000_000) : serverDerivedNextOffset;
  if (submittedNextOffset === null || submittedNextOffset !== serverDerivedNextOffset) {
    const error = new Error("Subscriber nextOffset does not match its provider pagination contract");
    error.code = "SUBSCRIBER_SCAN_NEXT_OFFSET_MISMATCH";
    throw error;
  }
  const nextOffset = serverDerivedNextOffset;
  const producerObservedAt = dateOrNull(chunk.observedAt);

  // Lost-response replay must be idempotent even though observation tokens are
  // one-time. Detect an already committed page before attempting token consume.
  const providerPayloadHash = hashJson(itemsInput);
  const existingPage = await db.subscriberScanPage.findUnique({ where: { runId_offset: { runId, offset } } });
  if (existingPage) {
    const replayHash = providerPayloadHash;
    if (existingPage.contentHash && replayHash !== existingPage.contentHash) {
      const error = new Error("Subscriber replay payload conflicts with committed page");
      error.code = "SUBSCRIBER_SCAN_REPLAY_CONFLICT";
      throw error;
    }
    if (Number(existingPage.nextOffset || 0) !== nextOffset || Boolean(existingPage.hasMore) !== hasMore) {
      const error = new Error("Subscriber replay continuation conflicts with committed page");
      error.code = "SUBSCRIBER_SCAN_REPLAY_CONFLICT";
      throw error;
    }
    const projectedThrough = Number(run.fanProjectionCursorOffset || 0);
    if (!["PUBLISHED", "SUPERSEDED"].includes(run.status) && projectedThrough < Number(existingPage.nextOffset || 0)) {
      const error = new Error("Subscriber page exists without a committed canonical FanData projection");
      error.code = "SUBSCRIBER_PAGE_PROJECTION_GAP";
      throw error;
    }
    return { duplicate: true, published: run.status === "PUBLISHED", nextOffset: existingPage.nextOffset, hasMore: existingPage.hasMore };
  }

  if (hasMore && itemsInput.length === 0 && !sourceWindow) {
    const error = new Error("Subscriber non-terminal page cannot stall the provider cursor");
    error.code = "SUBSCRIBER_SCAN_STALLED_CURSOR";
    throw error;
  }
  const uniqueInputs = new Map();
  for (const item of itemsInput) {
    const raw = object(item);
    const fanId = exactFanId(raw.fanId ?? raw.userId ?? raw.id);
    if (!fanId) throw Object.assign(new Error("SUBSCRIBER_SCAN_FAN_ID_REQUIRED"), { code: "SUBSCRIBER_SCAN_FAN_ID_REQUIRED" });
    if (!exactFanId(raw.dialogId ?? raw.withUserId ?? fanId)) {
      throw Object.assign(new Error("SUBSCRIBER_SCAN_DIALOG_ID_INVALID"), { code: "SUBSCRIBER_SCAN_DIALOG_ID_INVALID" });
    }
    // Identical raw duplicates carry cursor distance but only one observation.
    // Conflicting facts in a single response have no provable chronology.
    if (uniqueInputs.has(fanId) && hashJson(uniqueInputs.get(fanId)) !== hashJson(item)) {
      throw Object.assign(new Error("Subscriber page contains conflicting observations for one fan"), { code: "SUBSCRIBER_SCAN_CONFLICTING_FAN_IN_PAGE" });
    }
    uniqueInputs.set(fanId, item);
  }
  const normalizedFanIds = [...uniqueInputs.keys()];
  const prior = normalizedFanIds.length && typeof db.subscriberScanItem?.findMany === "function"
    ? await db.subscriberScanItem.findMany({
        where: { runId, fanId: { in: normalizedFanIds } },
        select: { fanId: true, lastSeenIsNull: true }, take: normalizedFanIds.length,
      }) : [];
  const priorByFan = new Map(prior.map(item => [item.fanId, item]));
  const previousTraversal = object(object(run.summary).traversal);
  const noNewPage = hasMore && normalizedFanIds.length > 0 && prior.length === normalizedFanIds.length;
  const consecutiveNoNewPages = noNewPage ? Number(previousTraversal.consecutiveNoNewPages || 0) + 1 : 0;
  const consecutiveEmptyPages = hasMore && itemsInput.length === 0 ? Number(previousTraversal.consecutiveEmptyPages || 0) + 1 : 0;
  if (consecutiveEmptyPages > 50) {
    throw Object.assign(new Error("Subscriber source returned 50 empty advancing pages; snapshot remains incomplete"), { code: "SUBSCRIBER_SCAN_EMPTY_WINDOW_LIMIT" });
  }
  if (consecutiveNoNewPages > 5) {
    throw Object.assign(new Error("Subscriber source keeps returning only previously seen fans; publication stopped"), { code: "SUBSCRIBER_SCAN_NON_ADVANCING_SOURCE" });
  }

  // INT5.4C-1C: every non-empty provider page receives chronology only after
  // the provider read completed. The token is lease/device/purpose/exact-fan
  // scope bound, so job/run creation order is no longer used as current truth.
  const observationTokenRequired = Number(job?.params?.observationTokenVersion || 0) >= 1;
  let observedAt = null;
  let observationTimeBasis = "SERVER_PROVIDER_READ_TOKEN";
  if (normalizedFanIds.length && observationTokenRequired) {
    if (!clean(chunk.observationToken, 500)) throw new Error("SUBSCRIBER_SCAN_OBSERVATION_TOKEN_REQUIRED");
    const consumed = await consumeObservationToken({
      db,
      job,
      deviceId,
      leaseRevision: job.leaseRevision,
      token: chunk.observationToken,
      purpose: "subscriber_directory_page",
      subjects: normalizedFanIds,
    });
    observedAt = dateOrNull(consumed?.observedAt);
  } else if (normalizedFanIds.length) {
    // Rollout compatibility for subscriber jobs created before the token cutover.
    observedAt = dateOrNull(run.createdAt) || dateOrNull(job.createdAt);
    observationTimeBasis = "SERVER_SCAN_GENERATION_LEGACY";
  } else {
    // Empty terminal pages carry no FanData facts, so no chronology token exists.
    observedAt = dateOrNull(run.createdAt) || dateOrNull(job.createdAt) || new Date();
    observationTimeBasis = observationTokenRequired ? "NO_FAN_FACTS" : "SERVER_SCAN_GENERATION_LEGACY";
  }
  if (!observedAt) throw new Error("SUBSCRIBER_SCAN_CAUSAL_GENERATION_REQUIRED");

  const items = [...uniqueInputs.values()]
    .map((item) => normalizeChunkItem(item, {
      runId,
      agencyId: run.agencyId,
      creatorId: run.creatorId,
      observedAt,
      producerObservedAt,
      observationTimeBasis,
    }))
    .filter(Boolean)
    .map((item) => ({ ...item, pageOffset: offset }));
  const contentHash = providerPayloadHash;
  const authorityNow = await dbAuthorityNow({ db, fallbackNow: new Date() });
  const hiddenCount = items.filter((item) => item.lastSeenIsNull).length;
  await db.subscriberScanPage.create({
    data: { runId, offset, nextOffset, itemCount: itemsInput.length, hiddenCount, hasMore, contentHash },
  });
  const snapshot = await writeSubscriberPageSnapshot(db, {
    items, priorByFan, runId, agencyId: run.agencyId, creatorId: run.creatorId,
  });

  // The page and its canonical FanData facts commit atomically under the job
  // progress transaction. Provider pages are capped at 100 fans, so projection
  // work is bounded; no final O(all subscribers) publish transaction exists.
  const pageProjection = await projectSubscriberDirectoryItems(db, {
    items,
    agencyId: run.agencyId,
    creatorId: run.creatorId,
    runId,
    sourceJobId: job.id,
  });
  if (Number(pageProjection?.projected || 0) !== items.length) {
    const error = new Error("Subscriber page canonical FanData projection count mismatch");
    error.code = "SUBSCRIBER_PAGE_PROJECTION_COUNT_MISMATCH";
    throw error;
  }

  const progressData = {
    status: "RUNNING", startedAt: run.startedAt || authorityNow, nextOffset,
    ...(sourceWindow ? { pageLimit: 20 } : {}),
    scannedCount: { increment: snapshot.addedCount }, pageCount: { increment: 1 }, hiddenCount: { increment: snapshot.hiddenDelta },
    summary: { ...object(run.summary), traversal: {
      providerRows: Number(previousTraversal.providerRows ?? offset) + itemsInput.length,
      providerOffset: nextOffset, paginationContract: sourceWindow ? pagination.contract : "provider_rows_v1",
      filteredPositions: Number(previousTraversal.filteredPositions || 0) + nextOffset - offset - itemsInput.length,
      consecutiveEmptyPages, uniqueFans: Number(run.scannedCount || 0) + snapshot.addedCount,
      duplicateRows: Number(previousTraversal.duplicateRows || 0) + itemsInput.length - snapshot.addedCount,
      overlappingPages: Number(previousTraversal.overlappingPages || 0) + Number(prior.length > 0), consecutiveNoNewPages,
    } },
    hasMore, lastError: null, fanProjectionStatus: hasMore ? "PROJECTING" : "COMPLETE",
    fanProjectionCursorOffset: nextOffset, fanProjectionCount: { increment: items.length },
    fanProjectionCompletedAt: hasMore ? null : authorityNow, fanProjectionLastError: null,
  };
  let updatedRun;
  if (typeof db.subscriberScanRun.updateMany === "function") {
    const advanced = await db.subscriberScanRun.updateMany({
      where: { id: runId, nextOffset: offset, status: { in: ["QUEUED", "RUNNING"] } }, data: progressData,
    });
    if (Number(advanced?.count || 0) !== 1) {
      const error = new Error("Subscriber progress cursor lost concurrent CAS");
      error.code = "SUBSCRIBER_SCAN_CURSOR_CONFLICT";
      throw error;
    }
    updatedRun = await db.subscriberScanRun.findUnique({ where: { id: runId } });
  } else {
    updatedRun = await db.subscriberScanRun.update({ where: { id: runId }, data: progressData });
  }
  if (hasMore)
    return {
      duplicate: false,
      published: false,
      nextOffset,
      hasMore,
      scannedCount: updatedRun.scannedCount,
      pageCount: updatedRun.pageCount,
    };
  // Final-page canonical FanData commit creates durable publication debt. Signal
  // the creator-scoped recovery lane in the SAME transaction so a crash before
  // Job completion cannot strand publication behind a global scan.
  await signalSubscriberDirectoryMaintenance({
    db, agencyId: run.agencyId, creatorId: run.creatorId,
    kind: SUBSCRIBER_MAINTENANCE_KIND.RECOVERY, dueAt: authorityNow, reason: "FINAL_PAGE_READY",
  });
  // Final-page canonical FanData commit must stay bounded. commitFanFacts holds a
  // transaction-scoped Campaign/FanData authority until this progress transaction
  // commits, so never run whole-directory publication work here. The subsequent
  // job-completion transaction crosses the durable fanProjection barrier and
  // publishes without holding Campaign authority across O(all subscribers) work.
  return {
    duplicate: false, published: false, readyToPublish: true, nextOffset, hasMore: false,
    scannedCount: updatedRun.scannedCount, pageCount: updatedRun.pageCount,
  };
}

function subscriberDerivedWakeMarker(run) {
  return { version: 1, runId: run.id, publicationGeneration: Number(run.publicationGeneration) };
}

async function publishSubscriberDerivedPlanningWake(db, run) {
  // Durable outbox: this creator-local signal can be written under the source
  // publication locks. Its worker publishes DWI separately, avoiding the
  // inverse DWI -> subscriber lock order used by recurring planning.
  const wake = await signalSubscriberDirectoryMaintenance({
    db, agencyId: run.agencyId, creatorId: run.creatorId,
    kind: SUBSCRIBER_MAINTENANCE_KIND.DERIVED_PLANNING,
    reason: "SUBSCRIBER_SNAPSHOT_PUBLISHED",
  });
  if (!wake?.signaled) throw Object.assign(new Error("Subscriber derived planning wake was not persisted"), {
    code: "SUBSCRIBER_DERIVED_WAKE_MISSING",
  });
  return subscriberDerivedWakeMarker(run);
}

// Publication and collector completion own the source snapshot. Delivery
// planning receives a separate durable outbox wake; it must not roll back
// source completion after hundreds of unrelated automation SQL round trips.
async function ensureSubscriberDerivedPlanningWake(db, run) {
  if (run?.status !== "PUBLISHED" || run.publicationStatus !== "COMPLETE") return { queued: false, reason: "not_current_publication" };
  const marker = object(run.summary).derivedPlanningWake;
  if (marker?.version === 1 && marker.runId === run.id && Number(marker.publicationGeneration) === Number(run.publicationGeneration)) {
    return { queued: false, reason: "already_published" };
  }
  const state = await db.subscriberDirectoryState.findUnique({ where: { creatorId: run.creatorId },
    select: { currentRunId: true, publishedGeneration: true } });
  if (state?.currentRunId !== run.id || Number(state.publishedGeneration) !== Number(run.publicationGeneration)) {
    return { queued: false, reason: "superseded_publication" };
  }
  const derivedPlanningWake = await publishSubscriberDerivedPlanningWake(db, run);
  await db.subscriberScanRun.update({ where: { id: run.id }, data: {
    summary: { ...object(run.summary), derivedPlanningWake },
  } });
  return { queued: true, marker: derivedPlanningWake };
}

async function applySubscriberScanCompletion({ job, userId = null, result, db = prisma }) {
  const runId = clean(job.params?.scanRunId, 120);
  let run = runId ? await db.subscriberScanRun.findUnique({ where: { id: runId } }) : null;
  if (!run) throw new Error("Subscriber directory scan run is missing before job completion");
  let publishedSummary = run.summary || {};
  if (run.status !== "PUBLISHED") {
    if (String(run.fanProjectionStatus || "") !== "COMPLETE" || run.hasMore === true) {
      throw new Error("Subscriber directory canonical projection is not ready for publication");
    }
    const publication = await publishRun(db, run, {
      jobId: job.id,
      scanEveryDays: job.params?.scanEveryDays,
      maxSteps: 8,
    });
    run = await db.subscriberScanRun.findUnique({ where: { id: runId } });
    if (!publication?.complete || !run || run.status !== "PUBLISHED") {
      await signalSubscriberDirectoryMaintenance({
        db,
        agencyId: run?.agencyId || job.agencyId,
        creatorId: run?.creatorId || job.creatorId,
        kind: SUBSCRIBER_MAINTENANCE_KIND.RECOVERY,
        reason: "COMPLETION_STEP_BUDGET",
      });
      const error = new Error("Subscriber publication deferred to durable maintenance after bounded completion work");
      error.code = "SUBSCRIBER_PUBLICATION_DEFERRED_TO_MAINTENANCE";
      throw error;
    }
    publishedSummary = publication.summary || run.summary || {};
  }

  // FINALIZE publishes the wake atomically. Adopt an older already-published
  // run with the same fenced transaction before generic job completion.
  await publicationTransaction(db, run.agencyId, run.creatorId, async tx => {
    const current = await tx.subscriberScanRun.findUnique({ where: { id: run.id } });
    return ensureSubscriberDerivedPlanningWake(tx, current);
  });
  await signalSubscriberDirectoryMaintenance({
    db, agencyId: run.agencyId, creatorId: run.creatorId,
    kind: SUBSCRIBER_MAINTENANCE_KIND.RETENTION, reason: "PUBLICATION_COMPLETE",
  });

  return {
    type: "subscriber_directory",
    runId: run.id,
    summary: publishedSummary || run.summary || {},
    derivedPlanningDeferred: true,
    result: object(result),
  };
}
async function recordSubscriberScanFailure({ job, error, terminal = true, db = prisma }) {
  const runId = clean(job.params?.scanRunId, 120);
  if (!runId) return null;
  const errorText = clean(error, 2000) || "subscriber scan failed";
  const now = await dbAuthorityNow({ db, fallbackNow: new Date() });
  const existing = await db.subscriberScanRun.findUnique({ where: { id: runId } }).catch(() => null);
  // A final progress request may have committed its bounded canonical page and
  // lost the response before separate durable publication. Never execute the
  // whole publication state machine under the generic failJob transaction: a
  // transaction client has no $transaction(), so that would collapse every
  // publication phase back into one O(all subscribers) transaction.
  if (!existing || ["PUBLISHED", "SUPERSEDED"].includes(existing.status)) return existing;
  if (String(existing.fanProjectionStatus || "") === "COMPLETE" && existing.hasMore === false) {
    await signalSubscriberDirectoryMaintenance({
      db, agencyId: existing.agencyId, creatorId: existing.creatorId,
      kind: SUBSCRIBER_MAINTENANCE_KIND.RECOVERY, dueAt: now, reason: "JOB_FAILURE_AFTER_FINAL_PAGE",
    });
    await db.subscriberScanRun.updateMany({
      where: { id: runId, status: { in: ["QUEUED", "RUNNING"] } },
      data: { publicationLastError: errorText, lastError: errorText },
    });
    return {
      ...existing,
      publicationRecoveryPending: true,
      publicationLastError: errorText,
    };
  }
  const run = await db.subscriberScanRun
    .update({
      where: { id: runId },
      data: terminal
        ? { status: "FAILED", completedAt: now, lastError: errorText, publicationLastError: errorText }
        : { status: "RUNNING", lastError: errorText, publicationLastError: errorText },
    })
    .catch(() => null);
  if (run) {
    await db.subscriberDirectoryState.updateMany({
      where: { creatorId: run.creatorId, OR: [{ lastJobId: null }, { lastJobId: job.id }] },
      data: { status: terminal ? "FAILED" : "SCANNING", lastJobId: job.id, lastError: errorText },
    });
    if (terminal) await signalSubscriberDirectoryMaintenance({
      db, agencyId: run.agencyId, creatorId: run.creatorId,
      kind: SUBSCRIBER_MAINTENANCE_KIND.RETENTION, dueAt: now, reason: "SOURCE_SCAN_STOPPED",
    });
  }
  return run;
}


async function markSubscriberPublicationJobReconciled(db, runId, now) {
  if (!runId || typeof db?.subscriberScanRun?.updateMany !== "function") return false;
  const updated = await db.subscriberScanRun.updateMany({
    where: {
      id: runId,
      publicationStatus: "COMPLETE",
      status: { in: ["PUBLISHED", "SUPERSEDED"] },
      publicationJobReconciledAt: null,
    },
    data: { publicationJobReconciledAt: now, publicationLastError: null },
  });
  return Number(updated?.count || 0) > 0;
}

function subscriberPublicationJobLeaseAuthority(job, now = new Date()) {
  const status = String(job?.status || "");
  const leaseUntil = dateOrNull(job?.leaseUntil);
  const active = status === "CLAIMED" && Boolean(leaseUntil && leaseUntil > now);
  return {
    active,
    leaseUntil,
    // A CLAIMED row is recoverable when the lease is either explicitly expired
    // or absent. Keep the decision predicate and fenced CAS predicate generated
    // from this one authority so NULL can never be classified differently by the
    // read and commit layers again.
    casWhere: status === "CLAIMED"
      ? { OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] }
      : {},
  };
}

async function reconcileRecoveredSubscriberPublicationJob(db, { run, summary = null, now = new Date() } = {}) {
  const runId = clean(run?.id, 180);
  const jobId = clean(run?.jobId, 180);
  if (!runId) return { reconciled: false, reason: "run_missing" };
  const work = async (tx) => {
    const currentRun = await tx.subscriberScanRun.findUnique({ where: { id: runId } });
    const derivedWake = await ensureSubscriberDerivedPlanningWake(tx, currentRun);
    if (!jobId || typeof tx?.jobInstance?.findUnique !== "function") {
      const marked = await markSubscriberPublicationJobReconciled(tx, runId, now);
      return { reconciled: marked, reason: "job_missing" };
    }
    const currentJob = await tx.jobInstance.findUnique({
      where: { id: jobId },
      select: { id: true, agencyId: true, creatorId: true, jobKey: true, params: true, status: true, leaseUntil: true, leaseRevision: true },
    });
    if (!currentJob) {
      const marked = await markSubscriberPublicationJobReconciled(tx, runId, now);
      return { reconciled: marked, reason: "job_missing" };
    }
    if (currentJob.agencyId !== run.agencyId || currentJob.creatorId !== run.creatorId ||
        currentJob.jobKey !== SUBSCRIBER_DIRECTORY_JOB_KEY || currentJob.params?.scanRunId !== runId) {
      throw Object.assign(new Error("Subscriber publication job does not own this run"), { code: "SUBSCRIBER_PUBLICATION_JOB_SCOPE_MISMATCH" });
    }
    if (currentJob.status === "CANCELLED") {
      await markSubscriberPublicationJobReconciled(tx, runId, now);
      return { reconciled: true, reason: "cancelled" };
    }
    if (currentJob.status === "DONE") {
      if (run.status === "PUBLISHED") await require("./creator-live-sync-service").completeRecovery(tx, currentJob, true, { deferPlanningWake: true, coveredThrough: currentRun?.createdAt });
      await markSubscriberPublicationJobReconciled(tx, runId, now);
      return { reconciled: true, reason: "already_done" };
    }
    const leaseAuthority = subscriberPublicationJobLeaseAuthority(currentJob, now);
    if (leaseAuthority.active) {
      return { reconciled: false, reason: "active_claim" };
    }
    const resultPayload = {
      type: "subscriber_directory",
      runId,
      recoveredPublication: true,
      summary: summary || run.summary || {},
      derivedPlanningDeferred: true,
    };
    const where = {
      id: jobId,
      status: currentJob.status,
      leaseRevision: Number(currentJob.leaseRevision || 0),
      ...leaseAuthority.casWhere,
    };
    const updated = await tx.jobInstance.updateMany({
      where,
      data: {
        status: "DONE", completedAt: now, lastError: null, result: resultPayload,
        claimedAt: null, claimedByDeviceId: null, leaseUntil: null, leaseTokenHash: null, workId: null, continuation: null,
        progress: { percent: 100, message: "Subscriber snapshot publication recovered" },
        lastProgressAt: now,
      },
    });
    if (!Number(updated?.count || 0)) return { reconciled: false, reason: "job_raced" };
    if (typeof tx?.fanObservationReadLease?.deleteMany === "function") {
      await tx.fanObservationReadLease.deleteMany({ where: { jobId } });
    }
    if (run.status === "PUBLISHED") await require("./creator-live-sync-service").completeRecovery(tx, currentJob, true, { deferPlanningWake: true, coveredThrough: currentRun?.createdAt });
    await markSubscriberPublicationJobReconciled(tx, runId, now);
    return { reconciled: true, reason: "done", derivedPlanningWake: derivedWake.queued };
  };
  return runDbTransaction(db, work, { maxWait: 10_000, timeout: 30_000 });
}

async function repairSubscriberDirectoryStateGeneration({ db = prisma, agencyId, creatorId } = {}) {
  const agency = clean(agencyId, 180);
  const creator = clean(creatorId, 180);
  if (!agency || !creator || typeof db?.$queryRawUnsafe !== "function") return { repaired: false, reason: "scope_missing" };
  // Bounded index-backed generation authority. Do not aggregate O(all history)
  // under the agency-wide automation fence.
  const rows = await db.$queryRawUnsafe(`
    SELECT
      COALESCE((
        SELECT r."publicationGeneration"
        FROM "SubscriberScanRun" r
        WHERE r."agencyId"=$1 AND r."creatorId"=$2
        ORDER BY r."publicationGeneration" DESC, r."id" DESC
        LIMIT 1
      ),0)::int AS "maxGeneration",
      COALESCE((
        SELECT r."publicationGeneration"
        FROM "SubscriberScanRun" r
        WHERE r."agencyId"=$1 AND r."creatorId"=$2
          AND r."status" IN ('PUBLISHED','SUPERSEDED')
          AND r."publicationStatus"='COMPLETE'
        ORDER BY r."publicationGeneration" DESC, r."id" DESC
        LIMIT 1
      ),0)::int AS "maxPublishedGeneration"
  `, agency, creator);
  const maxGeneration = Number(rows?.[0]?.maxGeneration || 0);
  const maxPublishedGeneration = Number(rows?.[0]?.maxPublishedGeneration || 0);
  if (maxGeneration <= 0) return { repaired: false, reason: "no_runs", maxGeneration: 0, maxPublishedGeneration: 0 };

  const existing = await db.subscriberDirectoryState.findUnique({ where: { creatorId: creator } });
  if (!existing) {
    try {
      await db.subscriberDirectoryState.create({
        data: {
          agencyId: agency,
          creatorId: creator,
          status: maxPublishedGeneration > 0 ? "READY" : "SCANNING",
          publicationGeneration: maxGeneration,
          publishedGeneration: maxPublishedGeneration,
          summary: { repairedBy: "subscriber_maintenance_a26" },
        },
      });
      return { repaired: true, created: true, maxGeneration, maxPublishedGeneration };
    } catch (error) {
      if (error?.code !== "P2002") throw error;
    }
  }
  if (typeof db?.$queryRawUnsafe === "function") {
    const repairedRows = await db.$queryRawUnsafe(`
      UPDATE "SubscriberDirectoryState"
      SET "publicationGeneration" = GREATEST("publicationGeneration", $3),
          "publishedGeneration" = GREATEST("publishedGeneration", $4),
          "updatedAt" = NOW()
      WHERE "agencyId" = $1
        AND "creatorId" = $2
        AND ("publicationGeneration" < $3 OR "publishedGeneration" < $4)
      RETURNING "publicationGeneration", "publishedGeneration"
    `, agency, creator, maxGeneration, maxPublishedGeneration);
    return {
      repaired: Array.isArray(repairedRows) && repairedRows.length > 0,
      created: false,
      maxGeneration,
      maxPublishedGeneration,
      publicationGeneration: Number(repairedRows?.[0]?.publicationGeneration ?? existing?.publicationGeneration ?? 0),
      publishedGeneration: Number(repairedRows?.[0]?.publishedGeneration ?? existing?.publishedGeneration ?? 0),
    };
  }
  const nextPublicationGeneration = Math.max(Number(existing?.publicationGeneration || 0), maxGeneration);
  const nextPublishedGeneration = Math.max(Number(existing?.publishedGeneration || 0), maxPublishedGeneration);
  const updated = await db.subscriberDirectoryState.updateMany({
    where: {
      creatorId: creator,
      OR: [
        { publicationGeneration: { lt: nextPublicationGeneration } },
        { publishedGeneration: { lt: nextPublishedGeneration } },
      ],
    },
    data: {
      publicationGeneration: nextPublicationGeneration,
      publishedGeneration: nextPublishedGeneration,
    },
  });
  return { repaired: Number(updated?.count || 0) > 0, created: false, maxGeneration, maxPublishedGeneration };
}

async function findSubscriberPublicationDebtForCreator(db, { agencyId, creatorId } = {}) {
  const scope = { agencyId: clean(agencyId, 180), creatorId: clean(creatorId, 180) };
  if (!scope.agencyId || !scope.creatorId) return null;
  return db.subscriberScanRun.findFirst({
    where: subscriberPublicationDebtWhere(scope),
    orderBy: [{ publicationGeneration: "desc" }, { updatedAt: "asc" }, { id: "asc" }],
  });
}

async function hasSubscriberPublicationDebt({ db = prisma, agencyId, creatorId } = {}) {
  return Boolean(await findSubscriberPublicationDebtForCreator(db, { agencyId, creatorId }));
}

async function recoverSubscriberPublicationDebt({
  db = prisma,
  agencyId,
  creatorId,
  now = null,
  maxRuns = 4,
  maxStepsPerRun = 4,
  maxRuntimeMs = 5_000,
  maintenanceSignal = null,
  monotonicNow = () => performance.now(),
} = {}) {
  const agency = clean(agencyId, 180);
  const creator = clean(creatorId, 180);
  if (!agency || !creator) {
    const error = new Error("Subscriber publication recovery requires explicit agencyId and creatorId");
    error.code = "SUBSCRIBER_RECOVERY_CREATOR_SCOPE_REQUIRED";
    throw error;
  }
  if (typeof db?.$transaction !== "function" || typeof db?.subscriberScanRun?.findFirst !== "function") {
    return { ok: true, recoveredRuns: 0, advancedSteps: 0, reason: "adapter_unsupported" };
  }
  const authorityNow = await dbAuthorityNow({ db, fallbackNow: now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date() });
  const runLimit = Math.max(1, Math.min(10, Number(maxRuns) || 4));
  const stepLimit = Math.max(1, Math.min(20, Number(maxStepsPerRun) || 4));
  const runtimeBudget = Math.max(500, Math.min(30_000, Number(maxRuntimeMs) || 5_000));
  const started = monotonicNow();
  let advancedSteps = 0;
  let recoveredRuns = 0;
  let reconciledJobs = 0;
  let derivedPlanningWakes = 0;
  let stateRepairs = 0;
  let budgetExhausted = false;
  let lastStep = null;
  // A unit includes its discovery/preparation AND either one publication page
  // or final source reconciliation. Preparation alone is not progress. Admit
  // the first unit even on a slow connection; the soft clock gates later units.
  let completedUnits = 0;

  // The pump's soft time slice controls admission of the next bounded chunk,
  // not the lifetime of a chunk already admitted. Shrinking a transaction to
  // a few hundred milliseconds made normal DB latency expire the client.
  const repair = await publicationTransaction(db, agency, creator, async tx => {
    const generation = await repairSubscriberDirectoryStateGeneration({ db: tx, agencyId: agency, creatorId: creator });
    const replacement = await repairInvalidSubscriberPublisher(tx, { agencyId: agency, creatorId: creator, now: authorityNow });
    return { ...generation, replacement };
  }, { maxWaitMs: 1_000, timeoutMs: 45_000, maintenanceSignal });
  if (repair?.repaired) stateRepairs += 1;
  if (repair?.replacement?.stopped) return {
    ok: true, stopped: true, recoveredRuns: 0, advancedSteps: 0, reconciledJobs: 0, planningRuns: 0, stateRepairs,
    reason: "failed_terminal", sourceJobId: repair.replacement.existingJob?.id || null,
  };
  if (repair?.replacement?.resumed) return {
    ok: true, recoveredRuns: 0, advancedSteps: 0, reconciledJobs: 0, planningRuns: 0, stateRepairs,
    reason: "publication_source_resumed", retryAt: new Date(+authorityNow + 30_000),
  };
  if (repair?.replacement?.waiting) return {
    ok: true, recoveredRuns: 0, advancedSteps: 0, reconciledJobs: 0, planningRuns: 0,
    stateRepairs, retryAt: repair.replacement.retryAt || new Date(+authorityNow + 30_000),
    reason: repair.replacement.reason || "replacement_collection_in_progress",
  };
  if (repair?.replacement?.replaced) return {
    ok: true, recoveredRuns: 0, advancedSteps: 0, reconciledJobs: 0, planningRuns: 0,
    recollectedRuns: 1, replacementJobId: repair.replacement.job.id,
    replacementRunId: repair.replacement.run?.id || null, recoveryCause: repair.replacement.cause || null, stateRepairs,
    reason: "publication_recollection_scheduled",
  };

  for (let runIndex = 0; runIndex < runLimit; runIndex += 1) {
    const elapsed = monotonicNow() - started;
    if (completedUnits > 0 && elapsed >= runtimeBudget) { budgetExhausted = true; break; }
    const candidate = await findSubscriberPublicationDebtForCreator(db, { agencyId: agency, creatorId: creator });
    if (!candidate) break;
    if (candidate.publicationStatus === "RECOLLECTING") {
      const directory = await db.subscriberDirectoryState.findUnique({ where: { creatorId: creator }, select: { publishedGeneration: true } });
      if (Number(directory?.publishedGeneration || 0) <= Number(candidate.publicationGeneration || 0)) break;
    }
    const job = candidate.jobId && typeof db?.jobInstance?.findUnique === "function"
      ? await db.jobInstance.findUnique({
          where: { id: candidate.jobId },
          select: { id: true, params: true, status: true, leaseUntil: true, leaseRevision: true },
        })
      : null;
    const state = typeof db?.subscriberDirectoryState?.findUnique === "function"
      ? await db.subscriberDirectoryState.findUnique({ where: { creatorId: creator }, select: { scanEveryDays: true } })
      : null;
    const scanEveryDays = integer(job?.params?.scanEveryDays ?? state?.scanEveryDays, DEFAULT_SCAN_EVERY_DAYS, 1, 30);
    let completeResult = null;
    if (["PUBLISHED", "SUPERSEDED"].includes(String(candidate.status || "")) && String(candidate.publicationStatus || "") === "COMPLETE") {
      completeResult = { complete: true, run: candidate, summary: candidate.summary || {} };
    } else {
      for (let step = 0; step < stepLimit; step += 1) {
        const remaining = runtimeBudget - (monotonicNow() - started);
        if (completedUnits > 0 && remaining < 300) { budgetExhausted = true; break; }
        const result = await publicationTransaction(db, agency, creator, async (tx) => {
          const advanced = await advanceSubscriberPublication(tx, {
            runId: candidate.id, jobId: candidate.jobId || null, scanEveryDays,
          });
          if (candidate.jobId) {
            const phase = advanced.phase || advanced.run?.publicationStatus;
            await tx.jobInstance.updateMany({
              where: { id: candidate.jobId, agencyId: agency, creatorId: creator,
                jobKey: SUBSCRIBER_DIRECTORY_JOB_KEY, status: "PUBLISHING" },
              data: { lastProgressAt: await dbAuthorityNow({ db: tx }),
                progress: { percent: 99, stage: "PUBLICATION", waitKind: "PUBLICATION",
                  message: `Subscribers collected · publishing snapshot (${String(phase).toLowerCase()})`,
                  publicationPhase: phase, publicationBatchRows: Number(advanced.processed || 0) } },
            });
          }
          return advanced;
        }, { maxWaitMs: 1_000, timeoutMs: 45_000, maintenanceSignal });
        advancedSteps += 1;
        completedUnits += 1;
        lastStep = {
          runId: candidate.id, jobId: candidate.jobId || null,
          phase: result?.phase || result?.run?.publicationStatus || null,
          generation: Number(result?.run?.publicationGeneration || candidate.publicationGeneration || 0),
          cursorId: result?.run?.publicationCursorId || null,
          processedRows: Number(result?.processed || 0),
          completedAt: result?.run?.publicationCompletedAt || null,
        };
        if (result?.complete) {
          recoveredRuns += 1;
          completeResult = result;
          break;
        }
      }
    }
    if (!completeResult?.complete) break;
    if (completedUnits > 0 && monotonicNow() - started >= runtimeBudget) { budgetExhausted = true; break; }
    const freshRun = completeResult.run || await db.subscriberScanRun.findUnique({ where: { id: candidate.id } });
    const publishedRun = freshRun || candidate;
    const reconcile = (tx, claim) => reconcileRecoveredSubscriberPublicationJob(tx, {
      run: publishedRun, summary: completeResult.summary || publishedRun.summary || {},
      now: claim?.authorityNow instanceof Date ? claim.authorityNow : authorityNow,
    });
    const reconciled = maintenanceSignal
      ? await publicationTransaction(db, agency, creator, reconcile, {
          maxWaitMs: 2_000, timeoutMs: 45_000, maintenanceSignal,
        })
      : await publicationTransaction(db, agency, creator, reconcile);
    lastStep = {
      runId: publishedRun.id, jobId: publishedRun.jobId || null,
      phase: publishedRun.publicationStatus || null,
      generation: Number(publishedRun.publicationGeneration || 0),
      reconciliation: reconciled.reason || null,
    };
    if (reconciled.derivedPlanningWake) derivedPlanningWakes += 1;
    completedUnits += 1;
    if (reconciled.reconciled) reconciledJobs += 1;
    if (!reconciled.reconciled && reconciled.reason === "active_claim") break;
  }

  return {
    ok: true,
    creatorId: creator,
    advancedSteps,
    recoveredRuns,
    reconciledJobs,
    planningRuns: 0,
    derivedPlanningWakes,
    stateRepairs,
    budgetExhausted,
    lastStep,
    reason: reconciledJobs ? "reconciled" : (recoveredRuns ? "recovered" : (advancedSteps ? "advanced" : (budgetExhausted ? "budget_exhausted" : "none_due"))),
  };
}

async function cleanupSubscriberScanHistory({ db = prisma, agencyId = null, creatorId, keep = 2, maxRuns = 50, maintenanceSignal = null } = {}) {
  const creator = clean(creatorId, 180);
  if (!creator) return { deletedRuns: 0, reason: "creator_missing" };
  let agency = clean(agencyId, 180);
  if (!agency) {
    const state = await db.subscriberDirectoryState.findUnique({ where: { creatorId: creator }, select: { agencyId: true } });
    agency = clean(state?.agencyId, 180);
  }
  const batch = Math.max(1, Math.min(200, Number(maxRuns) || 50));
  const parsedKeep = Number(keep);
  const retain = Math.max(0, Math.min(20, Number.isFinite(parsedKeep) ? parsedKeep : 2));
  const work = async (tx) => {
    const debt = await tx.subscriberScanRun.findFirst({ where: subscriberPublicationDebtWhere({ agencyId: agency || undefined, creatorId: creator }), select: { id: true } });
    if (debt) return { deletedRuns: 0, blockedByPublicationDebt: true, reason: "publication_debt" };
    const state = await tx.subscriberDirectoryState.findUnique({ where: { creatorId: creator }, select: { currentRunId: true, previousRunId: true, lastJobId: true } });
    const keepIds = new Set([state?.currentRunId, state?.previousRunId].filter(Boolean));
    // A stopped source scan never reaches publication COMPLETE. Its bounded
    // page receipts can age out after replacement just like superseded output.
    // Preserve the latest control job (including its finite failure budget),
    // current/previous published snapshots, and any still executable job. The
    // indexed job probe is inside selection so protected rows cannot starve an
    // older batch or make retention repeatedly select the same live work.
    const old = await tx.$queryRawUnsafe(`
      SELECT r."id" FROM "SubscriberScanRun" r
      WHERE r."creatorId"=$1 AND ($2::text IS NULL OR r."agencyId"=$2)
        AND r."status" IN ('SUPERSEDED','FAILED')
        AND (r."publicationStatus"='COMPLETE'
          OR (r."status"='FAILED' AND r."publicationStatus"='PENDING'
            AND (r."hasMore" IS DISTINCT FROM false OR r."fanProjectionStatus" <> 'COMPLETE')))
        AND NOT (r."id"=ANY($3::text[]))
        AND ($4::text IS NULL OR r."jobId" IS DISTINCT FROM $4)
        AND NOT EXISTS (SELECT 1 FROM "JobInstance" j WHERE j."id"=r."jobId"
          AND (j."status" NOT IN ('DONE','FAILED','CANCELLED')
            OR j."agencyId" IS DISTINCT FROM r."agencyId" OR j."creatorId" IS DISTINCT FROM r."creatorId"
            OR j."jobKey" <> 'subscriber_directory_scan' OR j."params"->>'scanRunId' IS DISTINCT FROM r."id"))
      ORDER BY r."createdAt" DESC,r."id" DESC OFFSET $5 LIMIT $6
    `, creator, agency, [...keepIds], state?.lastJobId || null, retain, batch);
    const eligiblePublication = { OR: [
      { publicationStatus: "COMPLETE" },
      { status: "FAILED", publicationStatus: "PENDING", OR: [
        { hasMore: null }, { hasMore: true }, { fanProjectionStatus: { not: "COMPLETE" } },
      ] },
    ] };
    const deleted = old.length ? await tx.subscriberScanRun.deleteMany({ where: {
      creatorId: creator, ...(agency ? { agencyId: agency } : {}),
      id: { in: old.map((item) => item.id) }, status: { in: ["SUPERSEDED", "FAILED"] }, ...eligiblePublication,
    } }) : { count: 0 };
    return { deletedRuns: deleted.count, hasMore: old.length === batch, blockedByPublicationDebt: false, reason: deleted.count ? "deleted" : "none_due" };
  };
  if (agency) return publicationTransaction(db, agency, creator, work, { maxWaitMs: 2_000, timeoutMs: 5_000, maintenanceSignal });
  return work(db);
}

function readSubscriberJobs(db, agencyId, creatorId) {
  const orderBy = [{ createdAt: "desc" }, { id: "desc" }];
  return Promise.all([
    db.subscriberScanRun.findFirst({where:{agencyId,creatorId,status:{in:ACTIVE_RUN_STATUSES}},orderBy}),
    db.subscriberScanRun.findFirst({where:{agencyId,creatorId},orderBy}),
    db.jobInstance.findFirst({where:{agencyId,creatorId,jobKey:SUBSCRIBER_DIRECTORY_JOB_KEY},orderBy}),
  ]);
}

async function getSubscriberDirectoryStatus({ agencyId, creatorId, db = prisma }) {
  return runDbTransaction(db, async tx => {
    const [directory, [activeRun, latestRun, job]] = await Promise.all([
      readPublishedSubscriberDirectory({ db: tx, agencyId, creatorId }),
      readSubscriberJobs(tx, agencyId, creatorId),
    ]);
    const { state, published, fresh } = directory;
    const run = activeRun || latestRun;
    return {
      ok: true,
      creatorId,
      state: state || null,
      expectedRevision: require("./automation-screen-revision").subscriberScreen(creatorId, state, run, job).revision,
      run: runSummary(run),
      job: job
        ? {
            id: job.id,
            status: job.status,
            progress: job.progress || null,
            attempts: job.attempts,
            nextRunAt: job.nextRunAt,
            claimedAt: job.claimedAt,
            leaseUntil: job.leaseUntil,
            lastError: job.lastError,
            updatedAt: job.updatedAt,
          }
        : null,
      scanning: Boolean(activeRun || ["SCHEDULED", "CLAIMED", "PUBLISHING"].includes(job?.status)),
      published,
      fresh,
    };
  }, { isolationLevel: "RepeatableRead" });
}

async function presentHiddenItems(tx, agencyId, creatorId, state, rawItems, serverNow) {
  const currentRows = await readFanCurrent(tx, {
    agencyId, creatorId, onlyFansUserIds: rawItems.map((item) => item.fanId).filter(Boolean),
  });
  const currentByFan = new Map(currentRows.map((row) => [String(row.onlyFansUserId), row]));
  const { hiddenScreen } = require("./automation-screen-revision");
  const { presentRelationship } = require("./fan-subscription-decision");
  return rawItems.map((item) => {
    const canonical = currentByFan.get(String(item.fanId || ''));
    const current = canonical && { ...canonical, relationship: presentRelationship(canonical.relationship, serverNow) };
    return {
      ...item,
      expectedRevision: hiddenScreen(creatorId, state, item.fanId, item.status, item.statusUpdatedAt).revision,
      platformIdentity: current?.platformIdentity || null,
      relationship: current?.relationship || null,
      value: current?.value || null,
      username: current?.platformIdentity?.username ?? item.username ?? null,
      name: current?.platformIdentity?.platformDisplayName ?? item.name ?? null,
      avatarUrl: current?.platformIdentity?.avatarUrl ?? item.avatarUrl ?? null,
      totalSpentCents: current?.value?.availability === 'AVAILABLE'
        ? current.value.platformReportedTotalSpendCents
        : null,
      platformReportedTotalSpendCents: current?.value?.platformReportedTotalSpendCents ?? null,
      valueAvailability: current?.value?.availability ?? 'NOT_FETCHED',
      // Legacy flat aliases are response-time derivations of canonical current.
      canReceiveChatMessage: current?.relationship?.canReceiveChatMessage ?? null,
      isActive: current?.relationship?.fanSubscriptionActive ?? null,
      subscribedOn: current?.relationship?.fanSubscribesToCreator ?? null,
      subscribedBy: current?.relationship?.creatorFollowsFan ?? null,
      subscriptionType: current?.relationship?.fanSubscriptionType ?? null,
      lastSeenAt: current?.relationship?.lastSeenAt ?? null,
      metadata: object(item.metadata),
    };
  });
}

// Overrides survive scan replacement. This read deliberately has no cohort
// predicate. It cannot be used as the input to a hidden-online send.
async function listHiddenOverrides({ tx, agencyId, creatorId, search, offset, limit, sort }) {
  const { state, published, serverNow } = await readPublishedSubscriberDirectory({ db: tx, agencyId, creatorId });
  const query = (clean(search, 160) || "").replace(/[\\%_]/g, "\\$&");
  const take = integer(limit, 100, 1, MAX_HIDDEN_LIST_LIMIT);
  const skip = integer(offset, 0, 0, 10_000_000);
  const order = sort === "name"
    ? 'COALESCE(f."displayName", h."name", f."username", h."username", h."fanId") ASC, h."fanId" ASC'
    : sort === "recent"
      ? 'h."lastSignalAt" DESC NULLS LAST, h."fanId" ASC'
      : `CASE WHEN v."availability"='AVAILABLE' THEN v."totalNetCents" END DESC NULLS LAST,
         h."lastSignalAt" DESC NULLS LAST, h."fanId" ASC`;
  const from = `FROM "HiddenOnlineUser" h
    JOIN "CreatorAccount" c ON c.id=h."creatorId" AND c."agencyId"=h."agencyId" AND c."deletedAt" IS NULL
    LEFT JOIN "CreatorFan" f ON f."agencyId"=$1 AND f."creatorId"=$2 AND f."onlyFansUserId"=h."fanId"
    LEFT JOIN "CreatorFanValueCurrent" v ON v."agencyId"=$1 AND v."creatorId"=$2 AND v."fanId"=f.id
    WHERE h."agencyId"=$1 AND h."creatorId"=$2 AND h.status IN ('ignored','blocked')
      AND ($3='' OR h."fanId" ILIKE ('%'||$3||'%')
        OR COALESCE(f.username,h.username,'') ILIKE ('%'||$3||'%')
        OR COALESCE(f."displayName",h.name,'') ILIKE ('%'||$3||'%'))`;
  const [rows, totals] = await Promise.all([
    tx.$queryRawUnsafe(`SELECT h."fanId", h."dialogId", h.username, h.name, h.status,
      h."lastSignalAt" AS "observedAt", NULL::boolean AS "lastSeenIsNull", h."updatedAt" AS "statusUpdatedAt"
      ${from} ORDER BY ${order} LIMIT $4 OFFSET $5`, agencyId, creatorId, query, take, skip),
    tx.$queryRawUnsafe(`SELECT COUNT(*) AS count ${from}`, agencyId, creatorId, query),
  ]);
  const items = await presentHiddenItems(tx, agencyId, creatorId, state, rows, serverNow);
  const count = asNumber(totals[0].count);
  return { ok: true, creatorId, published, state, items, count, offset: skip,
    nextOffset: skip + items.length, hasMore: skip + items.length < count };
}

async function listHiddenOnline({
  db = prisma,
  agencyId,
  creatorId,
  status = "active",
  search = "",
  offset = 0,
  limit = 100,
  sort = "spent_desc",
}) {
  return runDbTransaction(db, async tx => {
    if (status === "exclusions") return listHiddenOverrides({ tx, agencyId, creatorId, search, offset, limit, sort });
    const { state, published, serverNow } = await readPublishedSubscriberDirectory({ db: tx, agencyId, creatorId, countOnPage: true });
    if (!published)
      return { ok: true, creatorId, items: [], count: 0, offset: 0, nextOffset: 0, hasMore: false, state, published: false };

    const normalizedStatus = ["active", "ignored", "blocked", "all"].includes(String(status || "active").toLowerCase())
      ? String(status || "active").toLowerCase()
      : "active";
    const query = (clean(search, 160) || "").replace(/[\\%_]/g, "\\$&");
    const take = integer(limit, 100, 1, MAX_HIDDEN_LIST_LIMIT);
    const skip = integer(offset, 0, 0, 10_000_000);
    const orderSql =
      sort === "name"
        ? `COALESCE(f."displayName", i."name", f."username", i."username", i."fanId") ASC, i."fanId" ASC`
        : sort === "recent"
          ? `i."observedAt" DESC, i."fanId" ASC`
          : `(CASE WHEN v."availability" = 'AVAILABLE' THEN v."totalNetCents" ELSE NULL END) DESC NULLS LAST, i."observedAt" DESC, i."fanId" ASC`;

    // Join the compact override table in SQL. Avoid loading every ignored/blocked
    // fan into memory or producing a huge NOT IN list for large creator accounts.
    // Filter/order the canonical fields before LIMIT/OFFSET, matching the current
    // identity and value returned below. The snapshot owns cohort membership only.
    const baseSql = `
      FROM "SubscriberScanItem" i
      ${relationshipJoinSql()}
      LEFT JOIN "CreatorFan" f
        ON f."agencyId" = $2 AND f."creatorId" = $3 AND f."onlyFansUserId" = i."fanId"
      LEFT JOIN "CreatorFanValueCurrent" v
        ON v."agencyId" = $2 AND v."creatorId" = $3 AND v."fanId" = f."id"
      LEFT JOIN "HiddenOnlineUser" h
        ON h."agencyId" = $2 AND h."creatorId" = $3 AND h."fanId" = i."fanId"
      WHERE i."runId" = $1 AND i."agencyId" = $2 AND i."creatorId" = $3
        AND ${hiddenOnlineSql()}`;
    const filterSql = `($4 = 'all' OR (CASE WHEN h."status" IN ('ignored', 'blocked') THEN h."status" ELSE 'active' END) = $4)
        AND (
          $5 = '' OR i."fanId" ILIKE ('%' || $5 || '%')
          OR COALESCE(f."username", i."username", '') ILIKE ('%' || $5 || '%')
          OR COALESCE(f."displayName", i."name", '') ILIKE ('%' || $5 || '%')
        )`;

    const [rows, countRows] = await Promise.all([
      tx.$queryRawUnsafe(
        `
        SELECT
          i."fanId", i."dialogId", i."username", i."name", i."avatarUrl",
          i."totalSpentCents", r."lastSeenAt", TRUE AS "lastSeenIsNull",
          i."canReceiveChatMessage", i."isActive", i."subscribedOn", i."subscribedBy",
          i."subscriptionType", i."observedAt",
          (CASE WHEN h."status" IN ('ignored', 'blocked') THEN h."status" ELSE 'active' END) AS "status",
          (COALESCE(i."metadata", '{}'::jsonb) || COALESCE(h."metadata", '{}'::jsonb)) AS "metadata",
          h."updatedAt" AS "statusUpdatedAt"
        ${baseSql} AND ${filterSql}
        ORDER BY ${orderSql}
        LIMIT $6 OFFSET $7
      `,
        state.currentRunId,
        agencyId,
        creatorId,
        normalizedStatus,
        query,
        take,
        skip
      ),
      tx.$queryRawUnsafe(
        `SELECT COUNT(*) FILTER (WHERE ${filterSql}) AS count, COUNT(*) AS "currentHiddenCount" ${baseSql}`,
        state.currentRunId,
        agencyId,
        creatorId,
        normalizedStatus,
        query
      ),
    ]);

    const count = asNumber(countRows?.[0]?.count);
    const rawItems = Array.isArray(rows) ? rows : [];
    const items = await presentHiddenItems(tx, agencyId, creatorId, state, rawItems, serverNow);
    const { bumpsScreen } = require("./automation-screen-revision");
    return {
      ok: true,
      creatorId,
      bumpsRevision: bumpsScreen(creatorId, state).revision,
      items,
      count,
      offset: skip,
      nextOffset: skip + items.length,
      hasMore: skip + items.length < count,
      state: { ...state, currentHiddenCount: asNumber(countRows[0].currentHiddenCount) },
      published,
    };
  }, { isolationLevel: "RepeatableRead" });
}

async function setHiddenOnlineStatus({ agencyId, creatorId, fanId, status, db = prisma }) {
  if (!["active", "ignored", "blocked"].includes(status)) {
    throw Object.assign(new Error("Invalid hidden status"), { code: "VALIDATION_ERROR", status: 400 });
  }
  const normalizedStatus = normalizeStatus(status);
  return runWithAutomationWriteCommitFence({
    db,
    agencyId, creatorId,
    options: { maxWait: 30_000, timeout: 60_000 },
    work: async (tx) => {
      // Canonical lock order matches Subscriber publication:
      // Agency automation fence -> creator publication lock -> current rows.
      await lockSubscriberPublicationCreator(tx, agencyId, creatorId);
      const previous = await tx.hiddenOnlineUser.findFirst({
        where: { agencyId, creatorId, fanId },
        select: { id: true, status: true, updatedAt: true, metadata: true },
      });
      const now = await dbAuthorityNow({ db: tx });
      const changedAt = now.toISOString();
      // The transport binds the row status and timestamp. Keep that stamp
      // advancing even through an A -> B -> A within a database millisecond.
      const updatedAt = previous && previous.updatedAt >= now ? new Date(previous.updatedAt.getTime() + 1) : now;
      if (normalizedStatus === "active") {
        if (!previous || !["ignored", "blocked"].includes(previous.status)) {
          throw Object.assign(new Error("Hidden online exclusion not found"), { code: "HIDDEN_ONLINE_NOT_FOUND", status: 404 });
        }
        const changed = await tx.hiddenOnlineUser.updateMany({
          where: { id: previous.id, agencyId, creatorId, fanId, status: previous.status, updatedAt: previous.updatedAt },
          data: { status: "active", updatedAt, metadata: { ...object(previous.metadata), statusChangedAt: changedAt } },
        });
        if (changed.count !== 1) throw Object.assign(new Error("Exclusion changed"), { code: "OPERATION_VERSION_CONFLICT", status: 409 });
        return { ok: true, creatorId, fanId, status: "active" };
      }
      const state = await tx.subscriberDirectoryState.findFirst({ where: { agencyId, creatorId } });
      if (!state?.currentRunId) {
        throw Object.assign(new Error("Subscriber snapshot is not ready"), { code: "SUBSCRIBER_SNAPSHOT_NOT_READY" });
      }
      // The selected fan must still belong to the published cohort and
      // have a confirmed hidden status. Keep that fact stable until commit.
      const [item] = await tx.$queryRawUnsafe(`
        SELECT i."dialogId", i."username", i."name", i."totalSpentCents", i."observedAt"
          FROM "CreatorAccount" c ${subscriberHeadJoins()}
          JOIN "SubscriberScanItem" i ON i."runId"=sr.id AND i."agencyId"=c."agencyId" AND i."creatorId"=c.id
          ${relationshipJoinSql()}
         WHERE c."agencyId"=$1 AND c.id=$2 AND c."deletedAt" IS NULL
           AND i."runId"=$3 AND i."fanId"=$4 AND ${hiddenOnlineSql()}
         FOR SHARE OF r`, agencyId, creatorId, state.currentRunId, fanId);
      if (!item) {
        throw Object.assign(new Error("Hidden online candidate not found"), { code: "HIDDEN_ONLINE_NOT_FOUND" });
      }
      const row = await tx.hiddenOnlineUser.upsert({
        where: { creatorId_fanId: { creatorId, fanId }, agencyId },
        create: {
          agencyId,
          creatorId,
          fanId,
          dialogId: item.dialogId,
          username: item.username,
          name: item.name,
          totalSpentCents: item.totalSpentCents,
          status: normalizedStatus, updatedAt,
          signals: ["lastSeen:null"],
          metadata: {
            source: "subscriber_directory",
            scanRunId: state.currentRunId,
            statusChangedAt: changedAt,
          },
          lastSignalAt: item.observedAt,
        },
        update: {
          dialogId: item.dialogId,
          username: item.username,
          name: item.name,
          totalSpentCents: item.totalSpentCents,
          status: normalizedStatus, updatedAt,
          metadata: {
            source: "subscriber_directory",
            scanRunId: state.currentRunId,
            statusChangedAt: changedAt,
          },
          lastSignalAt: item.observedAt,
        },
      });
      return { ok: true, creatorId, fanId, status: row.status, item: row };
    },
  });
}

module.exports = {
  readSubscriberJobs, lockSubscriberPublicationCreator,
  SUBSCRIBER_DIRECTORY_JOB_KEY,
  scheduleSubscriberScan,
  ensureSubscriberScanDue,
  applySubscriberScanChunk,
  applySubscriberScanCompletion,
  recordSubscriberScanFailure,
  recoverSubscriberPublicationDebt,
  repairSubscriberDirectoryStateGeneration,
  hasSubscriberPublicationDebt,
  subscriberPublicationDebtWhere,
  subscriberRecollectionCause,
  cleanupSubscriberScanHistory,
  getSubscriberDirectoryStatus,
  listHiddenOnline,
  setHiddenOnlineStatus,
  _test: { publishRun, advanceSubscriberPublication, assertSubscriberPublicationBarrier, publicationTransaction, ensureSubscriberDerivedPlanningWake },
};
