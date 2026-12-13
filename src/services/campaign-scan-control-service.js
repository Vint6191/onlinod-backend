"use strict";
const { readCampaignRefreshDebt } = require("./campaign-refresh-debt-service");
const { evaluateCampaignCollectionState } = require("./campaign-freshness-service");
const { readCampaignRefreshFailureStatus } = require("./campaign-refresh-status-service");
const { countsExact } = require("./campaign-bounded-frontier-service");


const crypto = require("node:crypto");
const { deriveJobPhase, collectorStartDecision } = require("./job-phase");
const { activeCollectorJob, pauseCollectorJob } = require("./analytics-scan-job-authority");
const prisma = require("../prisma");
const { scheduleJobNow } = require("./job-scheduler");
const { reschedulePlannedJob } = require("./job-planning-repository");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { capabilityFreshnessWindow } = require("./capability-freshness-authority-service");
const { readCampaignsWithRevenue } = require("./creator-analytics-ledger-service");
const { campaignDirectoryDiscoveryCapacityState } = require("./provider-capacity-sla-service");
const { repairFailedCampaignFanRefreshDemands, CAMPAIGN_FAN_REFRESH_MAX_RETRIES } = require("./campaign-fan-refresh-queue-service");
const { deriveCampaignPresentationStatus, deriveManualCampaignStartDebtAction } = require("./campaign-scan-status-authority");
const {
  buildCollectionCommand, buildCollectionPlanningDedupeParams, withCollectorStateLock, COLLECTOR_TYPES,
} = require("./analytics-collector-control-service");

const JOB_KEY = "fetch_campaigns";
const MANUAL_REASON = "manual_creator_analytics_campaign_scan";
const MANUAL_VERSION = 1;

function object(value) { return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
function clean(value, max = 220) {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text ? text.slice(0, max) : null;
}
function integer(value, fallback = 0, max = 100_000_000) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) return fallback;
  return Math.min(max, parsed);
}
function iso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
function isManualJob(job) {
  const params = object(job?.params);
  return params.manualCampaignScan === true && params.manualCampaignScanVersion === MANUAL_VERSION;
}
function jobStatus(job, now) {
  if (!job) return "IDLE";
  if (job.status === "DONE") {
    const result = object(job.result);
    // Collector status proves provider traversal only. FanData freshness is a
    // delegated server-side coverage lifecycle and must be evaluated from the
    // live CreatorCampaignCollectionState, not frozen job.result booleans.
    const complete = result.campaignPagesComplete === true && result.claimersComplete === true && result.truncated !== true
      && integer(result.campaignScannerRejected, 0) === 0 && integer(result.claimerScannerRejected, 0) === 0;
    return complete ? "COMPLETE" : "PARTIAL";
  }
  return deriveJobPhase(job, now).status;
}
async function recentJobs(db, creatorId, statuses = null, take = 40) {
  const rows = await db.jobInstance.findMany({
    where: { creatorId, jobKey: JOB_KEY, ...(statuses ? { status: { in: statuses } } : {}) },
    orderBy: [{ createdAt: "desc" }],
    take,
  });
  return rows.filter(isManualJob);
}
async function countOnlineBindings(db, creator, authorityNow) {
  const freshnessWindow = capabilityFreshnessWindow(authorityNow, 2 * 60 * 1000);
  return db.deviceCreatorBinding.count({
    where: {
      creatorId: creator.id,
      agencyId: creator.agencyId,
      status: "ACTIVE",
      sessionReadReady: true,
      lastSeenAt: freshnessWindow,
      device: { lastSeenAt: freshnessWindow },
    },
  });
}

async function startManualCampaignScan({ db = prisma, creator, requestedByUserId = null, intent = "legacy", now = new Date() }) {
  if (!creator?.id || !creator?.agencyId) throw new Error("Creator scope is required");
  if (!["source", "repair", "legacy"].includes(intent)) throw new Error("CAMPAIGN_SCAN_INTENT_INVALID");
  return withCollectorStateLock({ db, type: COLLECTOR_TYPES.CAMPAIGNS, creatorId: creator.id, work: async (tx) => {
    const authorityNow = await dbAuthorityNow({ db: tx, fallbackNow: now });
    // The durable management receipt fixes intent before retries. Repair never
    // falls through into provider traversal, even after another replica heals it.
    if (intent === "repair") {
      const repaired = await repairFailedCampaignFanRefreshDemands({ db: tx, creatorId: creator.id, now: authorityNow, maxDemands: 500 });
      return { job: null, action: repaired.recovered > 0 || repaired.promotedJobs > 0 ? "refresh_repair_queued" : "refresh_repair_noop", repaired };
    }
    const active = await activeCollectorJob(tx, creator.id, JOB_KEY, authorityNow);
    const selected = deriveJobPhase(active, authorityNow);
    if (selected.leaseExpired || selected.status === "PUBLISHING" || selected.reason === "completion_pending")
      return collectorStartDecision(active, authorityNow);
    const activeParams = object(active?.params);
    const activeUsesDirectoryReuse = Number(activeParams.campaignDirectoryReuseVersion || 0) >= 1
      && Boolean(clean(activeParams.campaignDirectoryReuseGeneration, 120));
    // An explicit manual FULL is a directory-discovery demand. If provider-free
    // reuse is already queued/running/paused, invalidate that reuse authority
    // immediately before returning it. Its next progress preflight will fail
    // closed against the raised discovery revision, and recurring planning can
    // then schedule the required source-exhaustive discovery.
    if (activeUsesDirectoryReuse && typeof tx.creatorCampaignCollectionState?.findUnique === "function"
      && typeof tx.creatorCampaignCollectionState?.update === "function") {
      const activeState = await tx.creatorCampaignCollectionState.findUnique({ where: { creatorId: creator.id } });
      if (activeState) {
        const requestedRevision = Math.max(0, Number(activeState.campaignDirectoryDiscoveryRequestedRevision || 0)) + 1;
        await tx.creatorCampaignCollectionState.update({
          where: { creatorId: creator.id },
          data: {
            campaignDirectoryDiscoveryRequestedRevision: requestedRevision,
            campaignDirectoryDiscoveryRequestedAt: authorityNow,
            campaignDirectoryDiscoveryDueAt: authorityNow,
          },
        });
      }
    }
    if (active?.status === "PAUSED") {
      const planned = await reschedulePlannedJob({
        db: tx, job: active, params: active.params || {}, priority: active.priority || 0,
        scheduledAt: authorityNow, nextRunAt: authorityNow, continuation: active.continuation || null, progress: active.progress || null,
        lastProgressAt: active.lastProgressAt || null, startedAt: active.startedAt || null, resetAttempts: false,
        protectedStatuses: [],
      });
      return collectorStartDecision(planned.job, authorityNow, planned.rescheduled ? "resumed" : null);
    }
    if (active) return collectorStartDecision(active, authorityNow);

    // If the provider collector already finished but delegated FanData debt is
    // still open, START is a recovery/status action, never permission to replay
    // the Campaign directory/claimer traversal. This is deliberately fail-closed
    // across lost HTTP responses: once FAILED debt is requeued, a repeated START
    // sees QUEUED debt and returns refresh_pending instead of launching a full scan.
    if (intent === "legacy" && typeof tx.creatorFanRefreshDemand?.findFirst === "function") {
      const [failedDebt, queuedDebtBeforeRepair] = await Promise.all([
        tx.creatorFanRefreshDemand.findFirst({ where: { creatorId: creator.id, status: "FAILED" }, select: { id: true } }),
        tx.creatorFanRefreshDemand.findFirst({ where: { creatorId: creator.id, status: "QUEUED" }, select: { id: true } }),
      ]);
      const debtAction = deriveManualCampaignStartDebtAction({ failedDebt: Boolean(failedDebt), queuedDebt: Boolean(queuedDebtBeforeRepair) });
      if (debtAction === "repair") {
        const repaired = await repairFailedCampaignFanRefreshDemands({ db: tx, creatorId: creator.id, now: authorityNow, maxDemands: 500 });
        // Even if another replica won the SKIP LOCKED race and repaired the rows
        // first, the observed FAILED debt proves this request belongs to the
        // delegated refresh recovery lifecycle. Never fall through to FULL scan.
        return { job: null, action: repaired.recovered > 0 || repaired.promotedJobs > 0 ? "refresh_repair_queued" : "refresh_pending", repaired };
      }
      if (debtAction === "refresh_pending") return { job: null, action: "refresh_pending", repaired: null };
    }

    let state = typeof tx.creatorCampaignCollectionState?.findUnique === "function"
      ? await tx.creatorCampaignCollectionState.findUnique({ where: { creatorId: creator.id } })
      : null;
    if (state && typeof tx.creatorCampaignCollectionState?.update === "function") {
      const requestedRevision = Math.max(0, Number(state.campaignDirectoryDiscoveryRequestedRevision || 0)) + 1;
      state = await tx.creatorCampaignCollectionState.update({
        where: { creatorId: creator.id },
        data: {
          campaignDirectoryDiscoveryRequestedRevision: requestedRevision,
          campaignDirectoryDiscoveryRequestedAt: authorityNow,
          campaignDirectoryDiscoveryDueAt: authorityNow,
        },
      });
    }
    const params = {
      manualCampaignScan: true,
      manualCampaignScanVersion: MANUAL_VERSION,
      manualRunToken: crypto.randomUUID(),
      requestedByUserId: clean(requestedByUserId, 220),
      reason: MANUAL_REASON,
      ...buildCollectionCommand({ collectorType: COLLECTOR_TYPES.CAMPAIGNS, collectionMode: "full", reason: MANUAL_REASON, now: authorityNow }),
      pageSize: 50,
      maxPages: 40,
      claimerPageSize: 50,
      fanValueBatchSize: 20,
      observationTokenVersion: 1,
      observationReadLeaseVersion: 1,
      campaignResumablePaginationVersion: 1,
      campaignFreshnessCoverageVersion: 1,
      campaignDirectoryDiscoveryVersion: 1,
    };
    const scheduled = await scheduleJobNow({
      db: tx, jobKey: JOB_KEY, creatorId: creator.id, agencyId: creator.agencyId, params, priority: 100, now: authorityNow, bucketMs: 1,
      dedupeParams: buildCollectionPlanningDedupeParams({
        collectorType: COLLECTOR_TYPES.CAMPAIGNS, collectionMode: "full", state, now: authorityNow,
      }),
    });
    return collectorStartDecision(scheduled.job, authorityNow, scheduled.created === false ? null : "created");
  }});
}

async function stopManualCampaignScan({ db = prisma, creatorId, now = new Date() }) {
  return pauseCollectorJob({ db, creatorId, jobKey: JOB_KEY, collectorType: COLLECTOR_TYPES.CAMPAIGNS, now });
}

async function readManualCampaignScan({ db = prisma, creator, limit = 50, offset = 0, cursor = null, generationReadAttempt = 0 }) {
  if (!creator?.id || !creator?.agencyId) throw new Error("Creator scope is required");
  const jobs = await recentJobs(db, creator.id, null, 60);
  const manualJob = jobs[0] || null;
  const observedAt = await dbAuthorityNow({ db, fallbackNow: new Date() });
  const active = await activeCollectorJob(db, creator.id, JOB_KEY, observedAt);
  const job = active || manualJob;
  const manualCollectorStatus = jobStatus(manualJob, observedAt);
  const safeLimit = Math.max(1, Math.min(200, integer(limit, 100, 200)));
  const safeOffset = Math.max(0, Math.min(1_000_000, integer(offset, 0, 1_000_000)));
  const progress = object(job?.progress);
  const result = object(job?.result);
  const continuationEnvelope = object(job?.continuation);
  const continuation = continuationEnvelope.driverPhase === "execute" ? object(continuationEnvelope.jobContinuation) : continuationEnvelope;
  const page = await readCampaignsWithRevenue({ db, creatorId: creator.id, limit: safeLimit, offset: safeOffset, cursor });
  const onlineWorkers = await countOnlineBindings(db, creator, observedAt);
  const collectionState = await db.creatorCampaignCollectionState?.findUnique?.({ where: { creatorId: creator.id } }) || null;
  const capacityNow = observedAt;
  const directoryDiscovery = campaignDirectoryDiscoveryCapacityState(collectionState, capacityNow);
  const campaignRefs = Array.isArray(continuation.campaigns) ? continuation.campaigns : [];
  const manualEnvelope = object(manualJob?.continuation);
  const manualContinuation = manualEnvelope.driverPhase === "execute" ? object(manualEnvelope.jobContinuation) : manualEnvelope;
  const resultScanRunId = clean(object(manualJob?.result).scanRunId ?? manualContinuation.scanRunId, 120);
  const currentCoverageScanRunId = clean(collectionState?.fanValueCoverageScanRunId, 120);
  const coverageMatches = Boolean(resultScanRunId && currentCoverageScanRunId === resultScanRunId);
  const canonicalCoveragePresent = Boolean(currentCoverageScanRunId);
  const manualGenerationSuperseded = Boolean(resultScanRunId && currentCoverageScanRunId && resultScanRunId !== currentCoverageScanRunId);
  const currentCoverageSourceJobId = clean(collectionState?.fanValueCoverageSourceJobId ?? collectionState?.sourceJobId, 220);
  const currentCoverageOwnerKind = clean(collectionState?.fanValueCoverageOwnerKind, 32);
  const currentCoverageCollectorVersion = clean(collectionState?.fanValueCoverageCollectorVersion, 80);
  const currentCoverageDelegated = canonicalCoveragePresent && collectionState?.fanValueCoverageDelegated === true;
  let currentCoverageJob = null;
  if (currentCoverageSourceJobId && typeof db.jobInstance?.findUnique === "function") {
    currentCoverageJob = await db.jobInstance.findUnique({ where: { id: currentCoverageSourceJobId } });
  }
  const currentCoverageCollectorStatus = currentCoverageJob ? jobStatus(currentCoverageJob, observedAt) : null;
  const currentCoverageOwnsPresentation = canonicalCoveragePresent && (!coverageMatches || !job);
  const collectorStatus = active ? jobStatus(active, observedAt) : currentCoverageOwnsPresentation
    ? (currentCoverageCollectorStatus || manualCollectorStatus)
    : manualCollectorStatus;
  // The endpoint presents two independent authorities: the selected manual job
  // remains the provider traversal history, while FanData counters always come
  // from the creator's current canonical coverage generation when one exists.
  const fanValuesExpected = canonicalCoveragePresent ? integer(collectionState.fanValueExpected, 0, 100_000_000) : integer(result.fanValuesTotal ?? continuation.fanValuesDiscovered, 0, 100_000_000);
  const fanValuesAlreadyFresh = canonicalCoveragePresent ? integer(collectionState.fanValueAlreadyFresh, 0, 100_000_000) : 0;
  const fanValuesQueued = canonicalCoveragePresent ? integer(collectionState.fanValueQueued, 0, 100_000_000) : integer(result.fanValuesRequested ?? continuation.fanValuesRequested, 0, 100_000_000);
  const fanValuesSucceeded = canonicalCoveragePresent ? integer(collectionState.fanValueSucceeded, 0, 100_000_000) : integer(result.fanValuesFetched ?? continuation.fanValuesFetched, 0, 100_000_000);
  const fanValuesUnavailable = canonicalCoveragePresent ? integer(collectionState.fanValueUnavailable, 0, 100_000_000) : integer(result.fanValuesUnavailable ?? continuation.fanValuesUnavailable, 0, 100_000_000);
  const fanValuesFailed = canonicalCoveragePresent ? integer(collectionState.fanValueFailed, 0, 100_000_000) : 0;
  const fanValuesOutstanding = canonicalCoveragePresent ? integer(collectionState.fanValueOutstanding, 0, 100_000_000) : Math.max(0, fanValuesQueued - fanValuesSucceeded - fanValuesUnavailable);
  const fanValueFreshnessStatus = canonicalCoveragePresent ? clean(collectionState.fanValueFreshnessStatus, 40) || "MISSING" : "MISSING";
  const campaignFrontierFreshnessStatus = clean(collectionState?.campaignFrontierFreshnessStatus, 40) || "MISSING";
  const campaignFrontierDue = integer(collectionState?.campaignFrontierDueCount, 0, 100_000_000);
  const campaignFrontierTarget = integer(collectionState?.campaignFrontierTargetCount, 0, 100_000_000);
  const campaignFrontierCompleted = integer(collectionState?.campaignFrontierCompletedCount, 0, 100_000_000);
  const campaignFrontierDeferred = integer(collectionState?.campaignFrontierDeferredCount, 0, 100_000_000);
  const manualFanRefreshDelegated = result.fanRefreshDelegated === true || ["campaigns-v9", "campaigns-v10", "campaigns-v11", "campaigns-v12", "campaigns-v13"].includes(continuation.collectorVersion);
  const fanRefreshDelegated = canonicalCoveragePresent ? currentCoverageDelegated : manualFanRefreshDelegated;
  const membershipCoverageStatus = clean(collectionState?.membershipCoverageStatus, 40) || "MISSING";
  const fanValuesComplete = canonicalCoveragePresent
    ? fanValueFreshnessStatus === "COMPLETE" && campaignFrontierFreshnessStatus === "COMPLETE"
    : fanRefreshDelegated ? false : result.fanValuesComplete === true;
  const [failures, refreshDebt] = await Promise.all([
    readCampaignRefreshFailureStatus({ db, creatorId: creator.id }),
    readCampaignRefreshDebt({ db, creatorId: creator.id }),
  ]);
  const failedRefreshDemands = failures.failed;
  const quarantinedRefreshDemands = failures.quarantined;
  const failedRefreshDemandsExact = failures.failedExact;
  const quarantinedRefreshDemandsExact = failures.quarantinedExact;
  const refreshNextRetryAt = iso(failures.nextRetryAt);
  const refreshLastFailureFanId = clean(failures.onlyFansUserId, 180);
  const refreshLastFailureMessage = clean(failures.lastError, 1000);
  const refreshLastFailureAt = iso(failures.lastFailedAt);
  const refreshLastFailureAttempts = integer(failures.retryAttempts, 0, CAMPAIGN_FAN_REFRESH_MAX_RETRIES);
  const refreshLastFailureQuarantined = Boolean(failures.quarantinedAt);
  const presentation = deriveCampaignPresentationStatus({
    collectorStatus, fanRefreshDelegated, creatorRefreshQueued: refreshDebt.queued, creatorRefreshFailed: refreshDebt.failed, membershipCoverageStatus, campaignFrontierFreshnessStatus,
    fanValuesComplete, fanValuesOutstanding, fanValueFreshnessStatus, retryableFailedDemands: failedRefreshDemands,
    currentCoverageAuthoritative: canonicalCoveragePresent,
  });
  const { status, coverageStatus, refreshPending } = presentation;
  const refreshRecoveryAvailable = failedRefreshDemands > 0 || quarantinedRefreshDemands > 0;
  const stateErrorCode = clean(collectionState?.lastErrorCode, 120);
  const stateErrorMessage = clean(collectionState?.lastErrorMessage, 1000);
  if (canonicalCoveragePresent && typeof db.creatorCampaignCollectionState?.findUnique === "function") {
    const endState = await db.creatorCampaignCollectionState.findUnique({
      where: { creatorId: creator.id },
      select: { fanValueCoverageScanRunId: true },
    });
    const endCoverageScanRunId = clean(endState?.fanValueCoverageScanRunId, 120);
    if (endCoverageScanRunId !== currentCoverageScanRunId) {
      if (generationReadAttempt < 2) {
        return readManualCampaignScan({ db, creator, limit, offset, cursor, generationReadAttempt: generationReadAttempt + 1 });
      }
      const error = new Error("CAMPAIGN_COVERAGE_READ_GENERATION_UNSTABLE");
      error.code = "CAMPAIGN_COVERAGE_READ_GENERATION_UNSTABLE";
      throw error;
    }
  }
  return {
    ok: true,
    creatorId: creator.id,
    ...deriveJobPhase(!active && currentCoverageOwnsPresentation && currentCoverageJob ? currentCoverageJob : job, observedAt),
    jobId: job?.id || null,
    status,
    collectorStatus,
    coverageStatus,
    refreshPending,
    manual: isManualJob(job),
    manualCollectorStatus,
    currentCoverageCollectorStatus,
    currentCoverageOwnerKind,
    currentCoverageCollectorVersion,
    currentCoverageSourceJobId,
    currentCoverageDelegated,
    phase: clean(continuation.phase, 40) || (["COMPLETE", "PARTIAL", "REFRESH_PENDING"].includes(status) ? "complete" : "campaigns"),
    campaignPagesScanned: integer(continuation.page ?? result.campaignBatchCount, 0, 10_000),
    campaignIndex: integer(continuation.campaignIndex ?? result.campaignCount, 0, 10_000),
    claimerPage: integer(continuation.claimerPage ?? result.claimerBatchCount, 0, 2_147_483_647),
    discoveredCampaigns: integer(campaignRefs.length || result.campaignCount, 0, 10_000),
    sourceBoundaryReached: result.campaignPagesComplete === true && result.claimersComplete === true && result.truncated !== true,
    truncated: result.truncated === true || continuation.truncated === true,
    campaignScannerRejected: integer(result.campaignScannerRejected ?? continuation.campaignScannerRejected, 0, 100_000_000),
    claimerScannerRejected: integer(result.claimerScannerRejected ?? continuation.claimerScannerRejected, 0, 100_000_000),
    fanValuesTotal: fanValuesExpected,
    fanValuesRequested: fanValuesQueued,
    fanValuesFetched: fanValuesSucceeded,
    fanValuesUnavailable,
    fanValuesAlreadyFresh,
    fanValuesFailed,
    fanValuesOutstanding,
    fanValueFreshnessStatus,
    fanValueFreshnessCutoffAt: canonicalCoveragePresent ? iso(collectionState.fanValueFreshnessCutoffAt) : null,
    manualScanRunId: resultScanRunId,
    currentCoverageScanRunId,
    coverageMatchesManualGeneration: coverageMatches,
    manualGenerationSuperseded,
    campaignFrontierFreshnessStatus,
    campaignFrontierDue,
    campaignFrontierTarget,
    campaignFrontierCompleted,
    campaignFrontierDeferred,
    campaignFrontierCountsExact: countsExact(collectionState),
    campaignFrontierOldestDueAt: iso(collectionState?.campaignFrontierOldestDueAt),
    campaignFrontierNextDueAt: iso(collectionState?.campaignFrontierNextDueAt),
    campaignFrontierNextEligibleAt: iso(collectionState?.campaignFrontierNextEligibleAt),
    currentSourceFreshness: evaluateCampaignCollectionState(collectionState, capacityNow, refreshDebt),
    creatorRefreshQueued: refreshDebt.queued,
    campaignMembershipCoverageStatus: membershipCoverageStatus,
    campaignDirectoryDiscoveryStatus: directoryDiscovery.status,
    campaignDirectoryDiscoveryDueAt: iso(directoryDiscovery.dueAt),
    campaignDirectoryVerifiedAt: iso(directoryDiscovery.verifiedAt),
    campaignDirectoryDiscoveryOverdueByMs: directoryDiscovery.overdueByMs,
    campaignDirectoryDiscoveryPending: directoryDiscovery.pendingDemand,
    campaignDirectoryDiscoveryEstimatedProviderCalls: directoryDiscovery.estimatedProviderCalls,
    campaignDirectoryDiscoveryTargetMs: directoryDiscovery.targetMs,
    fanValuesComplete,
    fanRefreshDelegated,
    failedRefreshDemands,
    failedRefreshDemandsExact,
    quarantinedRefreshDemands,
    quarantinedRefreshDemandsExact,
    refreshNextRetryAt,
    refreshRetryMaxAttempts: CAMPAIGN_FAN_REFRESH_MAX_RETRIES,
    refreshRecoveryAvailable,
    refreshLastFailureFanId,
    refreshLastFailureMessage,
    refreshLastFailureAt,
    refreshLastFailureAttempts,
    refreshLastFailureQuarantined,
    startedAt: iso(job?.startedAt || job?.scheduledAt),
    completedAt: iso(job?.completedAt),
    lastProgressAt: iso(job?.lastProgressAt),
    lastErrorCode: status === "FAILED" ? "CAMPAIGN_SCAN_FAILED" : (status === "PARTIAL" ? stateErrorCode : null),
    lastErrorMessage: status === "FAILED" ? clean(job?.lastError, 1000) : (status === "PARTIAL" ? stateErrorMessage : null),
    currentMessage: status === "WAITING" ? null : clean(progress.message, 500),
    onlineWorkers,
    campaignPage: page,

  };
}

module.exports = {
  JOB_KEY,
  MANUAL_REASON,
  isManualJob,
  startManualCampaignScan,
  stopManualCampaignScan,
  readManualCampaignScan,
  _test: { jobStatus },
};
