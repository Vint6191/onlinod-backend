"use strict";
const { isCreatorLifecycleContention } = require("./creator-lifecycle-contention");
const { notificationCommittedPageProof } = require("./notification-page-receipt-service");
const { notificationRepairParams, needsNotificationRepairRotation, notificationProgressIsStale } = require("./notification-repair-service");
const campaignSourceValidation = require("./campaign-source-validation-authority-service");

const { isDeepStrictEqual } = require("node:util");

const crypto = require("node:crypto");
const { Prisma } = require("@prisma/client");
const prisma = require("../prisma");
const { isOwner, normalizeAssignedCreators } = require("./team-access-control");
const { assertExecutionAccessFence, ExecutionAccessFenceError } = require("./execution-access-fence-service");
const { readBillingExecutionAccess, billingJobClaimWhere, assertJobBillingAccess, BillingExecutionAccessError } = require("./billing-execution-access-service");
const { applyJobChunk, applyJobResult, recordJobFailure } = require("./job-result-service");
const { filterClaimableDesktopJobKeys } = require("./job-catalog");
const { completeDialogJobFenced } = require("./dialog-job-completion-fence");
const { completeNotificationSync } = require("./notification-sync-state-service");
const { trustedCollectionTimestamp } = require("./analytics-freshness-policy");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { runRootCommit } = require("./db-commit-kernel");
const { publishNotificationConsequences } = require("./notification-consequence-service");
const liveSync = require("./creator-live-sync-service");
const { loadInitialCollectionAdmission, initialCollectionAdmission, initialCollectionClaimWhere } = require("./initial-collection-readiness-service");
const { lockDbAdvisoryXact } = require("./db-transaction-service");
const {
  FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS,
  FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS_PER_CREATOR,
  fanDataRefreshClaimAvailable,
} = require("./provider-capacity-authority-service");
const { enterCampaignClaimGeneration, enterCampaignBoundedExecution } = require("./campaign-causal-activation-service");
const { capabilityFreshnessWindow, isCapabilityTimestampFresh } = require("./capability-freshness-authority-service");
const { createFanObservationToken } = require("./fan-observation-token-service");
const fairPages = require("./campaign-fair-pages-service");
const campaignTraversal = require("./campaign-traversal-authority-service");
const { acquireCampaignTransactionLock, tryCampaignTransactionLock } = require("./campaign-transaction-lock-service");
const {
  FanObservationReadLeaseError,
  FAN_OBSERVATION_READ_LEASE_TTL_MS,
  acquireFanObservationReadLease: acquireCreatorObservationReadLease,
  completeJobFanObservationReadLease,
  releaseJobFanObservationReadLease,
} = require("./fan-observation-read-lease-service");

const completionAuthority = require("./analytics-completion-authority");
const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const MIN_LEASE_MS = 30 * 1000;
const MAX_LEASE_MS = 15 * 60 * 1000;
const RETRY_BACKOFF_MS = 60 * 1000;
const SUBSCRIBER_RATE_LIMIT_MAX_RETRY_MS = 15 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const CAMPAIGN_DIRECTORY_DISCOVERY_MAX_ACTIVE_CLAIMS = Math.max(1, Math.min(100, Number.parseInt(process.env.CAMPAIGN_DIRECTORY_DISCOVERY_MAX_ACTIVE_CLAIMS || "8", 10) || 8));
const CAMPAIGN_DIRECTORY_DISCOVERY_CLAIM_LOCK_KEY = "campaign-directory-discovery-claim-admission-v1";
const CAMPAIGN_DIRECTORY_DISCOVERY_MAX_NON_RECURRING_ACTIVE_CLAIMS = Math.max(1, Math.min(CAMPAIGN_DIRECTORY_DISCOVERY_MAX_ACTIVE_CLAIMS, Number.parseInt(process.env.CAMPAIGN_DIRECTORY_DISCOVERY_MAX_NON_RECURRING_ACTIVE_CLAIMS || "4", 10) || 4));
const DIALOG_INTELLIGENCE_JOB_KEY = "dialog_intelligence_scan";
const DIALOG_DISCOVERY_DIALOG_ID = "__dialog_discovery__";
const FAN_OBSERVATION_READ_PURPOSE_BY_JOB_KEY = Object.freeze({
  fan_data_point_refresh: Object.freeze(["fan_data_point_refresh"]),
  sfs_target_discovery: Object.freeze(["sfs_target_discovery"]),
  subscriber_directory_scan: Object.freeze(["subscriber_directory_page"]),
  fetch_campaigns: Object.freeze(["campaign_claimers_page", "campaign_fan_values"]),
});
const FAN_OBSERVATION_READ_LEASE_JOB_KEYS = new Set(Object.keys(FAN_OBSERVATION_READ_PURPOSE_BY_JOB_KEY));
const INITIAL_ORDERED_JOB_KEYS = new Set(["fetch_campaigns", "catchup_notifications_scan", "subscriber_directory_scan"]);

class JobLeaseError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.name = "JobLeaseError";
    this.code = code;
    this.status = status;
  }
}
function checkCommittedPublicationDecision(outcome) {
  const decision = outcome?.publicationDecision;
  if (!decision) return;
  const error = new JobLeaseError(decision.code, decision.message, decision.retryAt ? 409 : 422);
  // This particular attempt is over, even when the server scheduled a retry.
  // Only a subsequent grant after the durable deadline may take the next turn.
  error.retryable = false;
  if (decision.retryAt) error.retryAt = decision.retryAt.toISOString();
  throw error;
}

function clean(value, max = 500) {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, max) : null;
}
function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function failedJobRetryDelay(job, result, attempts) {
  const backoff = RETRY_BACKOFF_MS * (2 ** Math.max(0, attempts - 1));
  const failure = object(object(result).failure);
  // Subscriber and notification failures carry provider Retry-After through
  // the worker's durable failure receipt. Preserve that wait at the job owner;
  // using only exponential backoff can immediately repeat a rate-limited read.
  // A malformed hint cannot change scheduling, and a valid hint cannot reset
  // the finite attempt budget or postpone work without a bounded deadline.
  if (!["subscriber_directory_scan", "catchup_notifications_scan"].includes(job.jobKey) || failure.status !== 429
    || !Number.isSafeInteger(failure.retryAfterMs) || failure.retryAfterMs <= 0) return backoff;
  return Math.max(backoff, Math.min(SUBSCRIBER_RATE_LIMIT_MAX_RETRY_MS, failure.retryAfterMs));
}
function campaignDirectoryDiscoveryJob(params) {
  const value = object(params);
  // Every fetch_campaigns job without an exact directory-reuse binding can
  // issue provider /campaigns reads. Classify old pre-A10 queued jobs as
  // discovery too, so rolling deployment cannot bypass the new active cap.
  return !(Number(value.campaignDirectoryReuseVersion || 0) >= 1
    && clean(value.campaignDirectoryReuseGeneration, 120));
}
function campaignDirectoryRecurringDiscoveryJob(params) {
  const value = object(params);
  return String(value.analyticsSyncKind || "") === "catchup"
    && String(value.reason || "") === "creator_analytics_catchup"
    && campaignDirectoryDiscoveryJob(value);
}
async function campaignDirectoryDiscoveryClaimAvailable(db, candidateParams = null, candidate = null) {
  if (typeof db?.$queryRawUnsafe !== "function" || typeof db?.$executeRawUnsafe !== "function") return true;
  await lockDbAdvisoryXact({ db, key: CAMPAIGN_DIRECTORY_DISCOVERY_CLAIM_LOCK_KEY });
  const initial = !campaignDirectoryRecurringDiscoveryJob(candidateParams);
  // Count only the live CLAIMED set under one transaction-scoped advisory lock.
  // A bounded JS sample is not sufficient: provider-free reuse rows could sort
  // ahead of discovery rows and make a saturated fleet look under capacity.
  // Legacy pre-A10 jobs are discovery unless they carry the exact A9 reuse
  // binding, so rolling deployment cannot escape the cap.
  const rows = await db.$queryRawUnsafe(`
    WITH claimed AS (
      SELECT "params","agencyId","leaseUntil",
        NOT (
          CASE
            WHEN COALESCE("params"->>'campaignDirectoryReuseVersion', '') ~ '^[0-9]+$'
              THEN ("params"->>'campaignDirectoryReuseVersion')::integer
            ELSE 0
          END >= 1
          AND NULLIF(BTRIM(COALESCE("params"->>'campaignDirectoryReuseGeneration', '')), '') IS NOT NULL
        ) AS discovery
      FROM "JobInstance" j
      WHERE "jobKey" = 'fetch_campaigns'
        AND "status" = 'CLAIMED'
        AND EXISTS (SELECT 1 FROM "CreatorAccount" c JOIN "Agency" a ON a.id=c."agencyId"
          WHERE c.id=j."creatorId" AND c."agencyId"=j."agencyId" AND c."deletedAt" IS NULL AND a."deletedAt" IS NULL)
        AND "leaseUntil" > (SELECT clock_timestamp() AT TIME ZONE 'UTC')
    ), classified AS (
      SELECT *, NOT (COALESCE("params"->>'analyticsSyncKind', '') = 'catchup'
        AND COALESCE("params"->>'reason', '') = 'creator_analytics_catchup') AS initial
      FROM claimed
    )
    SELECT
      COUNT(*) FILTER (WHERE discovery)::bigint AS "activeDiscovery",
      COUNT(*) FILTER (WHERE discovery AND initial)::bigint AS "activeNonRecurringDiscovery",
      COALESCE(jsonb_agg(jsonb_build_object('agency',"agencyId",'initial',initial))
        FILTER (WHERE discovery),'[]'::jsonb) AS live,
      min("leaseUntil") FILTER (WHERE discovery) AS "firstExpiry",
      EXISTS (SELECT 1 FROM "JobCapacityTurn" WHERE kind=$1::text AND "agencyId"=$2::text
        AND "lastGrantAt" > (clock_timestamp() AT TIME ZONE 'UTC') - interval '60 seconds') AS signaled,
      min("leaseUntil") FILTER (WHERE discovery AND initial) AS "initialExpiry"
    FROM classified
  `, initial ? "initial-wait" : "discovery-wait", candidate?.agencyId || null);
  const row = Array.isArray(rows) ? rows[0] : rows;
  const activeDiscovery = Number(row?.activeDiscovery ?? row?.activediscovery ?? 0);
  const activeNonRecurring = Number(row?.activeNonRecurringDiscovery ?? row?.activenonrecurringdiscovery ?? 0);
  const full = !Number.isFinite(activeDiscovery) || activeDiscovery >= CAMPAIGN_DIRECTORY_DISCOVERY_MAX_ACTIVE_CLAIMS;
  const initialFull = initial && (!Number.isFinite(activeNonRecurring) ||
    activeNonRecurring >= CAMPAIGN_DIRECTORY_DISCOVERY_MAX_NON_RECURRING_ACTIVE_CLAIMS);
  if (!candidate?.agencyId || !Array.isArray(row?.live)) return !full && !initialFull;
  const fair = await require("./job-admission-fairness-service").activeTurn(db, {
    kind: "discovery", candidate, live: row.live, initial, signaled: row.signaled,
    limit: CAMPAIGN_DIRECTORY_DISCOVERY_MAX_ACTIVE_CLAIMS,
    initialLimit: CAMPAIGN_DIRECTORY_DISCOVERY_MAX_NON_RECURRING_ACTIVE_CLAIMS,
  });
  const recheck = initialFull ? row.initialExpiry : full ? row.firstExpiry : null;
  return { available: !full && !initialFull && fair, retryAt: recheck?.toISOString?.() || null };
}

function campaignClaimParams(value) {
  const params = campaignSourceValidation.claimParams(value);
  // Retire the old O(campaign fan history) catch-up hints at the claim fence so
  // already-SCHEDULED pre-cutover jobs cannot leak oversized params to a new
  // Desktop. Missing compact hints only causes a safe provider rescan.
  delete params.knownCampaignFanCounts;
  delete params.knownClaimersByCampaign;
  // Retire the old terminal 10k claimer-page cap from already-queued jobs.
  // campaigns-v10+ keep page/offset in O(1) durable continuation and rely on
  // exact server-side no-progress detection instead of a completeness cap.
  delete params.maxClaimerPages;
  // Current Campaign traversal is order-independent. Historical head hashes
  // remain server-side diagnostics only; never lease them as skip authority.
  delete params.knownClaimerFrontierHashes;
  return params;
}
function campaignDirectoryReuseInitialContinuation(value) {
  const params = object(value);
  if (params.sourceValidationVersion !== campaignSourceValidation.VERSION
      || params.campaignDirectoryReuseSourceValidationVersion !== campaignSourceValidation.VERSION) return null;
  if (Number(params.campaignDirectoryReuseVersion || 0) < 1) return null;
  const directoryGeneration = clean(params.campaignDirectoryReuseGeneration, 120);
  if (!directoryGeneration) return null;
  const generation = clean(params.collectionGeneration, 120);
  const requestedAt = clean(params.collectionRequestedAt, 100);
  const mode = String(params.collectionMode || params.campaignMode || "").toLowerCase();
  const revision = Number(params.campaignDirectoryReuseRevision);
  const campaignCount = Number(params.campaignDirectoryReuseCampaignCount);
  const directoryRequestedAt = clean(params.campaignDirectoryReuseRequestedAt, 100);
  if (!generation || !requestedAt || mode !== "catchup" || !directoryRequestedAt) return null;
  if (!Number.isInteger(revision) || revision < 1 || !Number.isInteger(campaignCount) || campaignCount < 0) return null;
  if (!Number.isFinite(Date.parse(requestedAt)) || !Number.isFinite(Date.parse(directoryRequestedAt))) return null;
  return {
    driverPhase: "execute",
    jobContinuation: {
      sourceValidationVersion: campaignSourceValidation.VERSION,
      ...(Number(params.campaignFairPagesVersion) === 1 ? { fairPagesVersion: 1 } : {}),
      collectorVersion: "campaigns-v13", scanRunId: generation, scanStartedAt: new Date(requestedAt).toISOString(),
      phase: "segment", campaignMode: "catchup", offset: 0, page: 0, campaigns: [],
      segmentCursor: null, segmentRequestCursor: null, segmentHasMore: false, campaignIndex: 0,
      claimerOffset: 0, claimerPage: 0, directorySourceExhausted: true, campaignPagesComplete: true, truncated: false,
      totalCampaignCount: campaignCount, campaignBatchCount: 0, claimerBatchCount: 0, campaignScannerRejected: 0, claimerScannerRejected: 0,
      fanValuesDiscovered: 0, quantumLeaseRevision: 0, quantumStartedAt: new Date(requestedAt).toISOString(), quantumRequests: 0,
    },
  };
}
function campaignServerBoundaryContinuation(value, externalCampaignId, previousValue = null, { forceTruncated = false } = {}) {
  const driver = object(value);
  if (driver.driverPhase !== "execute") return null;
  const current = object(driver.jobContinuation);
  if (current.fairPagesVersion === 1) return { ...current, truncated: forceTruncated === true || object(object(previousValue).jobContinuation).truncated === true };
  if (!["campaigns-v9", "campaigns-v10", "campaigns-v11", "campaigns-v12", "campaigns-v13"].includes(String(current.collectorVersion || ""))) return null;
  const campaignId = clean(externalCampaignId, 220);
  if (!campaignId || !Array.isArray(current.campaigns)) return null;
  const currentIndex = Math.max(0, Math.floor(Number(current.campaignIndex) || 0));
  let matchedIndex = -1;
  for (let index = currentIndex; index < current.campaigns.length; index += 1) {
    const row = object(current.campaigns[index]);
    if (clean(row.id, 220) === campaignId) {
      matchedIndex = index;
      break;
    }
  }
  if (matchedIndex < 0) return null;
  const previousDriver = object(previousValue);
  const previous = previousDriver.driverPhase === "execute" ? object(previousDriver.jobContinuation) : {};
  return {
    ...current,
    phase: "claimers",
    campaignIndex: matchedIndex + 1,
    claimerOffset: 0,
    claimerPage: 0,
    ...(Object.hasOwn(current, "claimerRejected") ? { claimerRejected: 0 } : {}),
    // A proven deep boundary preserves prior truncation. Exact server no-progress
    // detection instead marks this Campaign partial so a buggy provider cannot
    // loop forever after the old page-count cap is removed.
    truncated: forceTruncated === true || previous.truncated === true,
  };
}

function campaignDirectorySegmentContinuation(value, segmentValue) {
  const driver = object(value);
  if (driver.driverPhase !== "execute") return null;
  const current = object(driver.jobContinuation);
  if (
    current.collectorVersion !== "campaigns-v13" ||
    current.phase !== "segment" ||
    current.directorySourceExhausted !== true ||
    current.campaignPagesComplete !== true ||
    (current.truncated === true && current.fairPagesVersion !== 1)
  ) return null;
  const segment = object(segmentValue);
  const requestCursor = clean(segment.requestCursor, 220) || null;
  const currentCursor = clean(current.segmentCursor, 220) || null;
  if (requestCursor !== currentCursor) return null;
  const campaigns = Array.isArray(segment.campaigns)
    ? segment.campaigns.slice(0, 50).map((item) => {
      const row = object(item);
      const id = clean(row.id, 220);
      return id && typeof row.scanClaimers === "boolean" ? { id, scanClaimers: row.scanClaimers, ...(current.fairPagesVersion === 1 ? { page: row.page, offset: row.offset, rejected: row.rejected } : {}) } : null;
    }).filter(Boolean)
    : [];
  const cursor = clean(segment.cursor, 220) || requestCursor;
  const totalCampaignCount = segment.totalCampaignCount != null && Number.isInteger(Number(segment.totalCampaignCount)) && Number(segment.totalCampaignCount) >= 0
    ? Number(segment.totalCampaignCount)
    : Number(current.totalCampaignCount || 0);
  return {
    ...current,
    phase: "claimers",
    campaigns,
    campaignIndex: 0,
    claimerOffset: current.fairPagesVersion === 1 ? campaigns[0]?.offset || 0 : 0,
    claimerPage: current.fairPagesVersion === 1 ? campaigns[0]?.page || 0 : 0,
    ...(Object.hasOwn(current, "claimerRejected") ? { claimerRejected: current.fairPagesVersion === 1 ? campaigns[0]?.rejected || 0 : 0 } : {}),
    segmentRequestCursor: requestCursor,
    segmentCursor: cursor,
    segmentHasMore: segment.hasMore === true,
    totalCampaignCount,
    ...(Number.isInteger(segment.segmentTargetCount) && segment.segmentTargetCount >= 0 && segment.segmentTargetCount <= 200
      ? { segmentTargetCount: segment.segmentTargetCount } : {}),
  };
}

function waitKind(reason) {
  const text = String(reason || "").toLowerCase();
  if (text.includes("creator execution context unavailable")) return "creator_context";
  if (text.includes("worker stopped") || text.includes("worker disabled")) return "worker_shutdown";
  return "worker_release";
}
function clearWaitProgress(value) {
  const progress = { ...object(value) };
  delete progress.waitKind;
  delete progress.waitReason;
  delete progress.waitingSince;
  delete progress.retryAt;
  return Object.keys(progress).length ? progress : null;
}
function hashToken(token) {
  return crypto.createHash("sha256").update(String(token)).digest("hex");
}
function tokenMatches(token, expectedHash) {
  if (!expectedHash) return false;
  const actual = Buffer.from(hashToken(token), "hex");
  const expected = Buffer.from(String(expectedHash), "hex");
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}
function leaseDuration(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_LEASE_MS;
  return Math.max(MIN_LEASE_MS, Math.min(MAX_LEASE_MS, Math.floor(parsed)));
}

async function maybeAdvanceCreatorAnalyticsInitialSync(job, sideEffect) {
  try {
    const { advanceCreatorAnalyticsInitialSyncAfterCompletion } = require("./creator-analytics-sync-orchestrator");
    return await advanceCreatorAnalyticsInitialSyncAfterCompletion({ job, sideEffect });
  } catch (error) {
    console.warn("[creator-analytics-sync] failed to advance initial pipeline:", job?.id || null, error?.message || error);
    return null;
  }
}

function dialogDiscoveryClaimConstraint(enabled, targetedReconciliation = false) {
  if (enabled !== true) return null;
  return {
    OR: [
      // Every non-dialog job requested by this worker remains claimable.
      { jobKey: { not: DIALOG_INTELLIGENCE_JOB_KEY } },
      // The shared dialog job key is claimable only for creator-wide discovery.
      // Per-dialog history is owned exclusively by DialogHistoryBatchRunner.
      {
        jobKey: DIALOG_INTELLIGENCE_JOB_KEY,
        params: { path: ["dialogId"], equals: DIALOG_DISCOVERY_DIALOG_ID },
      },
      // Single-message reconciliation uses a local commit receipt and a Job
      // lease. It never takes ownership of the batch history plan.
      ...(targetedReconciliation ? [{
        jobKey: DIALOG_INTELLIGENCE_JOB_KEY,
        AND: [
          { OR: [
            { params: { path: ["mode"], equals: "targeted" } },
            { params: { path: ["mode"], equals: "reconcile" } },
          ] },
          { params: { path: ["targetMessageId"], not: "" } },
          { NOT: { params: { path: ["dialogId"], equals: DIALOG_DISCOVERY_DIALOG_ID } } },
        ],
      }] : []),
    ],
  };
}

function claimCandidateWhere({ allowedJobKeys, eligibleCreatorIds, now, dialogDiscoveryOnly, targetedReconciliation, excludedJobIds = [], fanRefreshBlockedCreatorIds = [], fanRefreshGlobalBlocked = false, billingConstraint = null, moneyResolutionSupported = true, billingFinancialRecoverySupported = true }) {
  const constraints = [];
  if (allowedJobKeys.some(key => INITIAL_ORDERED_JOB_KEYS.has(key))) constraints.push(initialCollectionClaimWhere(now));
  if (billingConstraint) constraints.push(billingConstraint);
  if(!billingFinancialRecoverySupported&&allowedJobKeys.includes("financial_transactions_scan"))constraints.push({OR:[
    {jobKey:{not:"financial_transactions_scan"}},{params:{path:["billingRecoveryVersion"],not:1}},
    {params:{path:["billingRecoveryVersion"],equals:Prisma.DbNull}},
  ]});
  if (!moneyResolutionSupported && allowedJobKeys.includes("financial_transactions_scan")) constraints.push({ OR: [
    { jobKey: { not: "financial_transactions_scan" } },
    { params: { path: ["moneyResolutionVersion"], not: 1 } },
    { params: { path: ["moneyResolutionVersion"], equals: Prisma.DbNull } },
  ] });
  const discoveryConstraint = dialogDiscoveryClaimConstraint(dialogDiscoveryOnly, targetedReconciliation);
  if (discoveryConstraint) constraints.push(discoveryConstraint);
  if (fanRefreshGlobalBlocked) constraints.push({ jobKey: { not: "fan_data_point_refresh" } });
  if (fanRefreshBlockedCreatorIds.length) {
    constraints.push({ NOT: { jobKey: "fan_data_point_refresh", creatorId: { in: fanRefreshBlockedCreatorIds } } });
  }
  return {
    status: "SCHEDULED",
    nextRunAt: { lte: now },
    attempts: { lt: MAX_ATTEMPTS },
    jobKey: { in: allowedJobKeys },
    creatorId: { in: eligibleCreatorIds },
    ...(excludedJobIds.length ? { id: { notIn: excludedJobIds } } : {}),
    ...(constraints.length ? { AND: constraints } : {}),
  };
}
function safeProgress(value, job = null) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = object(value);
  const out = {};
  const numericFields = [
    "percent", "current", "total", "pages", "rawMessages", "messages",
    "skippedMessages", "media", "offset", "status", "pageStart", "pageEnd",
    "pagesInBatch", "messageCount", "mediaCount", "inserted", "updated",
    "unchanged", "localUncheckpointedMessages", "scanned", "knownStreak",
  ];
  for (const field of numericFields) {
    const parsed = Number(source[field]);
    if (!Number.isFinite(parsed)) continue;
    out[field] = field === "percent"
      ? Math.max(0, Math.min(completionAuthority.matches(job) ? 99 : 100, parsed))
      : Math.max(0, parsed);
  }
  const stringLimits = {
    message: 500,
    stage: 80,
    mode: 40,
    dialogId: 200,
    cursorType: 40,
    cursorIn: 300,
    cursor: 300,
    endpointKey: 160,
    storage: 80,
    checkpointMode: 80,
  };
  for (const [field, max] of Object.entries(stringLimits)) {
    const normalized = clean(source[field], max);
    if (normalized) out[field] = normalized;
  }
  if (source.live === true) out.live = true;
  return Object.keys(out).length ? out : null;
}

/**
 * JobInstance.continuation historically existed in two shapes: a plain
 * domain continuation and the Desktop driver envelope. Older Desktop builds
 * could repeatedly wrap an already-enveloped value after a restart:
 * execute -> execute -> execute -> domain state. Prisma/PostgreSQL eventually
 * rejects that deeply nested JSON with "recursion limit exceeded".
 *
 * Normalize iteratively (never recursively) so an existing poisoned job is
 * healed by its next progress/renewal request. The domain payload itself stays
 * transport-neutral; this boundary is also the future server-worker handoff.
 */
function normalizeLeaseContinuation(value) {
  let current = value;
  for (let depth = 0; depth < 10000; depth += 1) {
    if (!current || typeof current !== "object" || Array.isArray(current)) return current ?? null;
    const phase = current.driverPhase;
    if (phase === "complete") {
      return {
        driverPhase: "complete",
        result: current.result ?? null,
        progress: safeProgress(current.progress) ?? current.progress ?? null,
      };
    }
    if (phase !== "execute") return current;
    const nested = current.jobContinuation ?? null;
    if (nested && typeof nested === "object" && !Array.isArray(nested)
      && (nested.driverPhase === "execute" || nested.driverPhase === "complete")) {
      current = nested;
      continue;
    }
    return { driverPhase: "execute", jobContinuation: nested };
  }
  throw new JobLeaseError("JOB_CONTINUATION_TOO_DEEP", "Job continuation nesting is invalid", 409);
}
function leaseDriverContinuation(value) {
  const normalized = normalizeLeaseContinuation(value);
  return normalized?.driverPhase === "execute" || normalized?.driverPhase === "complete"
    ? normalized : { driverPhase: "execute", jobContinuation: normalized };
}

function acceptedCompletionResult(job, supplied) {
  const accepted = leaseDriverContinuation(job.continuation);
  if (accepted.driverPhase !== "complete") return supplied;
  if (supplied !== undefined && !isDeepStrictEqual(supplied, accepted.result)) {
    throw new JobLeaseError("JOB_COMPLETION_RESULT_CONFLICT", "Completion result differs from the server-accepted descriptor", 409);
  }
  return accepted.result;
}
function committedCollectorSourceAdvance(job, chunk, effect) {
  if (!chunk || !effect || effect.replay === true || effect.replayed === true || effect.duplicate === true
    || effect.superseded === true || effect.staleProgress === true || effect.serverNoProgressDetected === true) return false;
  if (job.jobKey === "financial_transactions_scan") {
    // This continuation is returned only after the receipt owner validates and
    // commits a new provider page/marker. Chart receipts are a separate phase.
    return require("./financial-receipt-authority").enabled(job)
      && chunk.kind === "financial_transactions_page" && effect.type === "financial_transactions_page"
      && Boolean(effect.financialContinuation)
      && !isDeepStrictEqual(leaseDriverContinuation(job.continuation), leaseDriverContinuation(effect.financialContinuation));
  }
  if (job.jobKey === "fetch_campaigns") {
    if (chunk.kind === "campaigns_page" && chunk.sourceHasMore === true && effect.directorySourceProgress === 0) return false;
    return campaignTraversal.enabled(job) && ["campaigns_page", "campaign_claimers_page"].includes(chunk.kind)
      && effect.replay === false && Boolean(effect.batchId) && typeof chunk.sourceHasMore === "boolean"
      && (chunk.sourceHasMore === false || Number.isSafeInteger(chunk.sourceRowCount) && chunk.sourceRowCount > 0);
  }
  if (job.jobKey === "subscriber_directory_scan") {
    return chunk.kind === "subscriber_directory_page" && effect.duplicate === false
      && Number.isSafeInteger(effect.pageCount) && effect.pageCount > 0 && Number.isSafeInteger(effect.nextOffset)
      && (effect.hasMore === false || effect.hasMore === true && Number.isSafeInteger(chunk.offset) && effect.nextOffset > chunk.offset);
  }
  if (job.jobKey === "dialog_intelligence_scan") {
    const advance = effect.sourcePageAdvance;
    return job.params?.discoveryTraversalVersion === 1 && chunk.kind === "dialog_discovery_page"
      && effect.duplicate === false && Boolean(effect.chunkId) && advance?.pages > 0
      && Number.isSafeInteger(advance.fromPage) && Number.isSafeInteger(advance.toPage)
      && advance.toPage > advance.fromPage && advance.toPage === chunk.pageEnd;
  }
  if (job.jobKey === "catchup_notifications_scan") {
    if (chunk.kind !== "notification_facts_page_all" || chunk.schemaVersion !== 6
      || effect.type !== "notification_source_page" || effect.replayed !== false || !effect.batchId
      || !["COMMITTED", "PARTIAL"].includes(effect.status)) return false;
    const prior = object(leaseDriverContinuation(job.continuation).jobContinuation);
    if (!Number.isSafeInteger(chunk.page) || chunk.page <= Number(prior.page || 0)) return false;
    if (require("./notification-frontier-authority").enabled(job)) {
      return effect.notificationFrontier?.generation === job.params.collectionGeneration
        && effect.notificationFrontier.page === chunk.page;
    }
    // Initial typed/ALL traversal also commits immutable source receipts. An
    // unchanged cursor, progress-only message or a new receipt label alone is
    // not evidence that the provider segment advanced.
    return chunk.sourceHasMore === false || chunk.sourceHasMore === true
      && typeof chunk.cursorEnd === "string" && chunk.cursorEnd !== chunk.cursorStart
      && Array.isArray(chunk.observations) && chunk.observations.length > 0
      && chunk.observations.at(-1)?.notificationId === chunk.cursorEnd;
  }
  return false;
}
async function requireOwnedDevice({ userId, deviceId, db = prisma }) {
  const device = await db.workerDevice.findUnique({ where: { id: deviceId } });
  if (!device || device.userId !== userId) throw new JobLeaseError("NOT_YOUR_DEVICE", "Invalid device", 403);
  const member = await db.agencyMember.findFirst({
    where: { agencyId: device.agencyId, userId, deletedAt: null, deactivatedAt: null, agency: { deletedAt: null } },
  });
  if (!member) throw new JobLeaseError("DEVICE_AGENCY_ACCESS_REVOKED", "Device agency access was revoked", 403);
  return { device, member };
}
async function scopedCreatorIds({ device, member, now }) {
  if (!member) return [];
  const scope = normalizeAssignedCreators(member.assignedCreators);
  const broad = isOwner(member) || scope.mode === "all";
  const creators = await prisma.creatorAccount.findMany({
    where: {
      agencyId: device.agencyId,
      deletedAt: null,
      status: "READY",
      ...(!broad ? { id: { in: scope.creatorIds } } : {}),
    },
    select: { id: true },
    take: 10000,
  });
  const visibleIds = creators.map((item) => item.id);
  if (!visibleIds.length) return [];
  const authorityNow = now instanceof Date && Number.isFinite(now.getTime())
    ? now
    : await dbAuthorityNow({ db: prisma, fallbackNow: new Date() });
  const freshnessWindow = capabilityFreshnessWindow(authorityNow, 2 * 60 * 1000);
  const bindings = await prisma.deviceCreatorBinding.findMany({
    where: {
      agencyId: device.agencyId,
      deviceId: device.id,
      status: "ACTIVE",
      sessionReadReady: true,
      lastSeenAt: freshnessWindow,
      creatorId: { in: visibleIds },
    },
    select: { creatorId: true },
    take: 10000,
  });
  // A device may claim read jobs only for creators with fresh SESSION_READ
  // capability telemetry. Current member access is checked independently above.
  return bindings.map((item) => item.creatorId);
}
function notificationJobMode(params) {
  // Keep backend lease semantics identical to Desktop's scanMode(): legacy
  // notification rows without an explicit mode are FULL, never catch-up.
  return object(params).notificationMode === "catchup" ? "catchup" : "full";
}
function boundedNotificationCatchupCompletion(job, result) {
  return job?.jobKey === "catchup_notifications_scan"
    && notificationJobMode(job.params) === "catchup"
    && Number(result?.schemaVersion || 0) >= 4
    && result?.sourceExhausted === true;
}
function notificationScannerSuccessful(job, result) {
  const params = object(job?.params);
  const requested = Array.isArray(params.types)
    ? [...new Set(params.types.map((value) => String(value || "").trim().toLowerCase()).filter(Boolean))]
    : ["purchases", "tips", "subscriptions", "likes", "comments"];
  const coverage = object(result?.coverage);
  return result?.sourceExhausted === true && requested.length > 0 && requested.every((type) => {
    const row = object(coverage[type]);
    return row.status === "complete" && Number(row.rejected || 0) === 0;
  });
}
async function notificationFullIsRedundant(job, db = prisma, now = new Date()) {
  if (job?.jobKey !== "catchup_notifications_scan") return false;
  const params = object(job.params);
  if (notificationJobMode(params) !== "full" || params.forceNotificationFullRebuild === true) return false;
  if (!db?.creatorNotificationSyncState?.findUnique) return false;
  const state = await db.creatorNotificationSyncState.findUnique({
    where: { creatorId: job.creatorId },
    select: { fullBackfillVerifiedAt: true, normalizerVersion: true },
  });
  return Boolean(state?.normalizerVersion === "notification-source-v3" && trustedCollectionTimestamp(state?.fullBackfillVerifiedAt, now));
}
async function cancelRedundantNotificationFull(job, now = new Date(), db = prisma) {
  if (!(await notificationFullIsRedundant(job, db, now))) return false;
  const cancelled = await db.jobInstance.updateMany({
    where: { id: job.id, status: { in: ["SCHEDULED", "CLAIMED", "PAUSED"] } },
    data: {
      status: "CANCELLED",
      completedAt: now,
      lastError: "superseded_by_existing_notification_history",
      claimedAt: null,
      claimedByDeviceId: null,
      leaseUntil: null,
      leaseTokenHash: null,
      leaseRevision: { increment: 1 },
      workId: null,
    },
  });
  return Number(cancelled?.count || 0) > 0;
}

async function sweepExpiredLeases(now = null, { agencyId = null, limit = 25 } = {}) {
  const scanNow = now instanceof Date && Number.isFinite(now.getTime())
    ? now : await dbAuthorityNow({ db: prisma, fallbackNow: new Date() });
  const rows = await prisma.jobInstance.findMany({
    where: { status: "CLAIMED", OR: [{ leaseUntil: { lte: scanNow } }, { leaseUntil: null }], ...(agencyId ? { agencyId } : {}) },
    orderBy: [{ leaseUntil: "asc" }, { id: "asc" }], take: Math.max(1, Math.min(25, Number(limit) || 25)),
  });
  let changed = 0;
  for (const candidate of rows) {
    try {
      if (await expireObservedLease(prisma, candidate)) changed += 1;
    } catch (error) {
      if (candidate.jobKey !== "vault_unsorted_scan") throw error;
      // The entire failed root is rolled back. Keep this row eligible for
      // maintenance, without aborting a claim for an unrelated collector.
      require("./runtime-diagnostic-log").emitRuntimeDiagnostic("vault expiry deferred", candidate.id, {
        agencyId: candidate.agencyId, creatorId: candidate.creatorId, jobId: candidate.id,
        errorCode: "VAULT_EXPIRY_ROLLED_BACK",
      });
    }
  }
  return changed;
}

// A failed background row yields to the next dispatch instead of monopolising
// the sequential maintenance pump. The job and its effects retain one root.
const EXPIRY_JOB_BUDGET = Object.freeze({ maxWait: 1500, timeout: 5000, deadlineMs: 7000,
  lockTimeoutMs: 1000, statementTimeoutMs: 3000, maxAttempts: 1 });

const vaultOwner = require("./vault-catalog-authority");

// Caller holds the catalog lock followed by the job lock. Ambiguous legacy
// groups stay intact for an explicit operator cancellation. A superseded
// job must never project failure or erase the current owner's staging.
async function retireForeignVaultJob(db, job, now) {
  const identity = await vaultOwner.catalogIdentity(db, job);
  const ambiguous = identity.status === "AMBIGUOUS";
  if (ambiguous && job.status !== "CLAIMED") return false;
  const result = await db.jobInstance.updateMany({
    where: { id: job.id, agencyId: job.agencyId, creatorId: job.creatorId, jobKey: job.jobKey,
      status: job.status, leaseRevision: job.leaseRevision },
    data: {
      ...(ambiguous ? { status: "SCHEDULED", nextRunAt: now, lastError: "VAULT_CATALOG_OWNER_CONFLICT" }
        : { status: "CANCELLED", completedAt: now, lastError: "VAULT_CATALOG_SUPERSEDED" }),
      claimedAt: null, claimedByDeviceId: null, leaseTokenHash: null, workId: null, leaseUntil: null,
      leaseRevision: { increment: 1 },
    },
  });
  return result.count === 1;
}

function ownsCampaignWork(job) {
  return job.jobKey === "fan_data_point_refresh" || job.jobKey === "fetch_campaigns";
}

function campaignOwnerChanged(before, locked) {
  return (ownsCampaignWork(before) || ownsCampaignWork(locked)) &&
    (before.creatorId !== locked.creatorId || before.agencyId !== locked.agencyId || before.jobKey !== locked.jobKey);
}

async function expireObservedLease(db, candidate, { background = false } = {}) {
  return runRootCommit(db, async ({ tx }) => {
    if (ownsCampaignWork(candidate) && !await tryCampaignTransactionLock(tx, candidate.creatorId)) return false;
    if (candidate.jobKey === "vault_unsorted_scan") await vaultOwner.lockCatalog(tx, candidate);
    await require("./sfs-mutation-authority-service").lockSfsJobMutation(tx,candidate);
    const locked = typeof tx.$queryRawUnsafe === "function"
      ? (await tx.$queryRawUnsafe('SELECT * FROM "JobInstance" WHERE "id"=$1 FOR UPDATE SKIP LOCKED', candidate.id))?.[0]
      : await tx.jobInstance.findUnique({ where: { id: candidate.id } });
    const currentNow = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
    if (!locked || campaignOwnerChanged(candidate, locked)
        || locked.status !== "CLAIMED" || locked.leaseRevision !== candidate.leaseRevision
        || (locked.leaseUntil && new Date(locked.leaseUntil) > currentNow)) return false;
    const job = locked;
    if (job.jobKey === "vault_unsorted_scan" && !await vaultOwner.ownsCatalog(tx, job))
      return retireForeignVaultJob(tx, job, currentNow);
    if (job.jobKey === "vault_unsorted_scan" && !verifiedVaultTraversal(job)) {
      await require("./vault-page-authority").failStaging(tx, job, currentNow);
      return true;
    }
    if (job.jobKey === "fetch_campaigns") await enterCampaignBoundedExecution({ db: tx });
    const completionAccepted = leaseDriverContinuation(job.continuation).driverPhase === "complete";
    // Accepted work no longer consumes provider execution attempts. Its next
    // lease only publishes the durable descriptor; it must survive even the
    // last provider attempt losing its completion acknowledgement.
    const attempts = completionAccepted ? Math.min(Number(job.attempts || 0), MAX_ATTEMPTS - 1) : Number(job.attempts || 0) + 1;
    const interrupted = !completionAccepted && job.params?.relationshipRecheckVersion === 1
      && await require("./fan-relationship-recheck").interruptRelationshipRead(tx, job, currentNow);
    const terminal = interrupted || (!completionAccepted && attempts >= MAX_ATTEMPTS);
    const retryAt = terminal ? null : new Date(currentNow.getTime() + RETRY_BACKOFF_MS);
    const updated = await tx.jobInstance.updateMany({
      where: { id: job.id, status: "CLAIMED", leaseRevision: job.leaseRevision, leaseUntil: job.leaseUntil ? { lte: currentNow } : null },
      data: { status: terminal ? "FAILED" : "SCHEDULED", attempts,
        ...(terminal ? { completedAt: currentNow } : { nextRunAt: retryAt }), lastError: completionAccepted ? "completion_pending:lease_expired" : "lease expired",
        claimedAt: null, claimedByDeviceId: null, leaseUntil: null, leaseTokenHash: null, workId: null },
    });
    if (!updated.count) return false;
    if (typeof tx.fanObservationReadLease?.deleteMany === "function") {
      await tx.fanObservationReadLease.deleteMany({ where: { jobId: job.id, leaseRevision: job.leaseRevision } });
    }
    if (!completionAccepted) await recordJobFailure({ db: tx, job, error: "lease expired", terminal, retryAfterAt: retryAt });
    return true;
  }, { profile: "JOB_COMPLETION", ...(background || candidate.jobKey === "vault_unsorted_scan" ? EXPIRY_JOB_BUDGET : {}),
    authority: { kind: "JOB_LEASE_EXPIRY", agencyId: candidate.agencyId, creatorId: candidate.creatorId } });
}

async function claimJob({ userId, deviceId, leaseMs, jobKeys, excludedCreatorIds = [], dialogDiscoveryOnly = false, capabilities = {} }) {
  const { device, member } = await requireOwnedDevice({ userId, deviceId });
  const now = await dbAuthorityNow({ db: prisma, fallbackNow: new Date() });
  await sweepExpiredLeases(now, { agencyId: device.agencyId });
  if (!isCapabilityTimestampFresh(device.lastSeenAt, now, 5 * 60 * 1000)) return { job: null, reason: "device-stale" };
  const creatorIds = await scopedCreatorIds({ device, member, now });
  if (!creatorIds.length) return { job: null, reason: "no-creators-visible" };
  let allowedJobKeys = filterClaimableDesktopJobKeys(jobKeys);
  if (capabilities?.vaultTraversalAuthorityV2 !== true)
    allowedJobKeys = allowedJobKeys.filter(key => key !== "vault_unsorted_scan");
  // Campaign causal-v1 is an explicit wire capability. A Desktop that does not
  // advertise it must never receive fetch_campaigns from a bridge-capable Backend.
  // Unknown claim fields are stripped by old Backends, so new Desktop -> old Backend
  // remains rolling-compatible until the durable activation barrier is executed.
  if (
    capabilities?.campaignCausalObservationV1 !== true ||
    capabilities?.campaignServerFanRefreshV1 !== true ||
    capabilities?.campaignResumablePaginationV1 !== true ||
    capabilities?.campaignFreshnessCoverageV1 !== true ||
    capabilities?.campaignOrderIndependentTraversalV1 !== true ||
    capabilities?.campaignSegmentedFairTraversalV1 !== true ||
    capabilities?.campaignFrontierSchedulingV1 !== true ||
    capabilities?.campaignDirectoryReuseV1 !== true ||
    capabilities?.campaignBoundedTraversalV1 !== true ||
    capabilities?.campaignTraversalAuthorityV1 !== true ||
    capabilities?.campaignFairPagesV1 !== true ||
    capabilities?.campaignSourceValidationV1 !== true
  ) {
    allowedJobKeys = allowedJobKeys.filter((jobKey) => jobKey !== "fetch_campaigns");
  }
  if (capabilities?.creatorEventDrivenSyncV2 !== true) allowedJobKeys = allowedJobKeys.filter(key => !liveSync.JOB_STREAM[key]);
  if (capabilities?.financialWindowReceiptsV1 !== true || capabilities?.financialTraversalV2 !== true) allowedJobKeys = allowedJobKeys.filter(key => key !== "financial_transactions_scan");
  if (!allowedJobKeys.length) return { job: null, reason: "no-capabilities" };
  const explicitlyExcluded = new Set(
    (Array.isArray(excludedCreatorIds) ? excludedCreatorIds : [])
      .map((value) => String(value || "").trim())
      .filter(Boolean),
  );
  // Do not globally lock a creator at the durable-job layer. Different devices
  // may prepare independent workflows (for example dialog history and the
  // Messages catalog), while writes use their own delivery worker. Physical OF
  // All request kinds share the creator's 700ms gate across devices and replicas.
  // A Desktop still sends excludedCreatorIds for lanes it cannot execute locally,
  // preventing parked leases without blocking useful work on another device.
  const eligibleCreatorIds = creatorIds.filter((creatorId) => !explicitlyExcluded.has(creatorId));
  if (!eligibleCreatorIds.length) return { job: null, reason: "creators-busy" };
  const billingAccess = await readBillingExecutionAccess({ db: prisma, agencyId: device.agencyId, creatorIds: eligibleCreatorIds });
  const billingConstraint = billingJobClaimWhere({
    access: billingAccess,
    recoveryCapable: capabilities?.billingRecoveryLeaseV1 === true,
    financialRecoveryCapable: capabilities?.billingFinancialRecoveryV1 === true,
  });
  const scan = await require("./job-claim-fairness-service").openClaimScan({
    db: prisma, agencyId: device.agencyId, deviceId, userId, accessEpoch: member.accessEpoch,
    dialogDiscoveryOnly, allowedJobKeys, capabilities, now,
  });
  const pausedAutomationJobs = [];
  const fanRefreshBlockedCreatorIds = [];
  let fanRefreshGlobalBlocked = false;
  let rejectedFinancialClaims = 0;
  let initialStageBlocked = false;
  // Load a bounded pending page once. Rejected initial stages must not turn a
  // claim poll into one collection-state query per historical job or creator.
  let initialAdmission = new Map();
  if (allowedJobKeys.some(key => INITIAL_ORDERED_JOB_KEYS.has(key))) {
    const pending = await prisma.jobInstance.findMany({ where: {
      agencyId: device.agencyId, creatorId: { in: eligibleCreatorIds }, status: "SCHEDULED", nextRunAt: { lte: now },
      jobKey: { in: allowedJobKeys.filter(key => INITIAL_ORDERED_JOB_KEYS.has(key)) },
    }, select: { creatorId: true, jobKey: true, params: true }, orderBy: [{ nextRunAt: "asc" }, { id: "asc" }], take: 200 });
    initialAdmission = await loadInitialCollectionAdmission({ db: prisma, creatorIds: pending.map(row => row.creatorId), now });
    initialStageBlocked = pending.some(job => !initialCollectionAdmission(job, initialAdmission.get(job.creatorId)).admitted);
  }
  function candidates(creators = eligibleCreatorIds, billing = billingConstraint) {
    const candidateWhere = claimCandidateWhere({
      allowedJobKeys,
      eligibleCreatorIds: creators,
      now,
      dialogDiscoveryOnly,
      targetedReconciliation: capabilities?.dialogTargetedReconciliationV1 === true,
      excludedJobIds: scan.seen,
      fanRefreshBlockedCreatorIds,
      fanRefreshGlobalBlocked,
      billingConstraint: billing,
      moneyResolutionSupported: capabilities?.financialMoneyResolutionV1 === true,
      billingFinancialRecoverySupported: capabilities?.billingFinancialRecoveryV1 === true,
    });
    // Skip the whole disabled creator/job pair for this poll, so a large
    // paused prefix cannot starve unrelated jobs on the same device.
    if (pausedAutomationJobs.length) candidateWhere.NOT = pausedAutomationJobs;
    return candidateWhere;
  }
  for (let race = 0; race < 20; race += 1) {
    const candidate = await scan.next(candidates());
    if (!candidate) {
      // The SQL eligibility fence can hide all due jobs before claimWork runs.
      // Only a denied creator with a visible due row warrants a wait reason.
      const denied = eligibleCreatorIds.filter(id => billingAccess.get(id)?.allowed === false);
      if (denied.length && await prisma.jobInstance.findFirst({
        where: { ...candidates(denied, null), agencyId: device.agencyId }, select: { id: true },
      })) scan.wait("billing-wait");
      return scan.finish({ rejectedFinancialClaims, initialStageBlocked });
    }
    if (INITIAL_ORDERED_JOB_KEYS.has(candidate.jobKey)) {
      if (!initialAdmission.has(candidate.creatorId)) {
        const extra = await loadInitialCollectionAdmission({ db: prisma, creatorIds: [candidate.creatorId], now });
        initialAdmission.set(candidate.creatorId, extra.get(candidate.creatorId));
      }
      if (!initialCollectionAdmission(candidate, initialAdmission.get(candidate.creatorId)).admitted) {
        initialStageBlocked = true;
        continue;
      }
    }
    if (!liveSync.admitsJob(candidate)) {
      await prisma.jobInstance.updateMany({where:{id:candidate.id,status:"SCHEDULED"},data:{status:"CANCELLED",completedAt:now,lastError:"superseded_by_event_driven_policy"}});
      continue;
    }
    // Last-chance fence: an old FULL can remain queued while another run has
    // already established the historical baseline. Re-check at claim time so
    // a stale row can never wake up hours later and replay the whole history.
    if (await cancelRedundantNotificationFull(candidate, now)) continue;
    const leaseToken = crypto.randomBytes(32).toString("base64url");
    const until = new Date(now.getTime() + leaseDuration(leaseMs));
    const campaignRotation = campaignSourceValidation.needsRotation(candidate);
    const campaignParams = String(candidate.jobKey || "") === "fetch_campaigns" ? campaignClaimParams(candidate.params) : null;
    const fairCampaign = String(candidate.jobKey || "") === "fetch_campaigns"
      && (campaignRotation || fairPages.enabled(candidate) || (candidate.continuation == null && candidate.startedAt == null));
    const reuseContinuation = String(candidate.jobKey || "") === "fetch_campaigns" && !campaignRotation && candidate.continuation == null
      ? campaignDirectoryReuseInitialContinuation({ ...campaignParams, ...(fairCampaign ? { campaignFairPagesVersion: 1 } : {}) })
      : null;
    const claimData = {
      status: "CLAIMED", claimedAt: now, claimedByDeviceId: device.id, leaseUntil: until,
      leaseTokenHash: hashToken(leaseToken), leaseRevision: { increment: 1 }, leaseMemberId: member.id, leaseAccessEpoch: Number(member.accessEpoch || 1), startedAt: candidate.startedAt || now, lastError: null,
      progress: clearWaitProgress(candidate.progress),
      ...(FAN_OBSERVATION_READ_LEASE_JOB_KEYS.has(String(candidate.jobKey || "")) ? {
        params: {
          ...(campaignParams || object(candidate.params)),
          observationTokenVersion: 1,
          observationReadLeaseVersion: 1,
          ...(String(candidate.jobKey || "") === "fetch_campaigns" ? { campaignBoundedTraversalVersion: 1, campaignTraversalAuthorityVersion: 1, ...(fairCampaign ? { campaignFairPagesVersion: 1 } : {}) } : {}),
          ...(String(candidate.jobKey || "") === "fetch_campaigns" ? { campaignResumablePaginationVersion: 1, campaignFreshnessCoverageVersion: 1, campaignOrderIndependentTraversalVersion: 1, campaignSegmentedFairTraversalVersion: 1, campaignFrontierSchedulingVersion: 1, campaignDirectoryReuseVersion: 1 } : {}),
        },
      } : {}),
      ...(reuseContinuation ? { continuation: reuseContinuation } : {}),
    };
    const claimWork = async (db) => {
      if (!await require("./automation-control-transition-service").admitAutomationJob(db,candidate)) {
        return { __automationPaused: true };
      }
      await assertExecutionAccessFence({ db, userId, agencyId: device.agencyId, memberId: member.id,
        accessEpoch: Number(member.accessEpoch || 1), creatorId: candidate.creatorId, lock: true });
      await assertJobBillingAccess({ db, job: candidate, recoveryCapable: capabilities?.billingRecoveryLeaseV1 === true, financialRecoveryCapable: capabilities?.billingFinancialRecoveryV1 === true });
      if (String(candidate.jobKey || "") === "fetch_campaigns") {
        await enterCampaignClaimGeneration({ db });
        const discoveryParams = campaignRotation ? { ...campaignParams, campaignDirectoryReuseGeneration: null } : campaignParams;
        if (campaignDirectoryDiscoveryJob(discoveryParams)) {
          const admission = await campaignDirectoryDiscoveryClaimAvailable(db, discoveryParams, candidate);
          if (admission === false || admission?.available === false) {
            return { __campaignDirectoryCapacityBlocked: true, retryAt: admission?.retryAt };
          }
        }
      }
      if (String(candidate.jobKey || "") === "fan_data_point_refresh") {
        const admission = await fanDataRefreshClaimAvailable(db, candidate.creatorId, candidate);
        if (!admission.available) return { __fanDataRefreshCapacityBlocked: true, ...admission };
      }
      if (candidate.jobKey === "vault_unsorted_scan") await vaultOwner.lockCatalog(db, candidate);
      if (typeof db.$queryRawUnsafe === "function") {
        const locked = (await db.$queryRawUnsafe('SELECT * FROM "JobInstance" WHERE "id"=$1 FOR UPDATE', candidate.id))?.[0];
        // Admission and claim data were derived from the observed candidate.
        // If a planner/previous owner changed it while locks were pending,
        // start discovery again, including the appropriate capacity checks.
        const observedFields = ["agencyId", "creatorId", "jobKey", "leaseRevision", "params", "progress", "continuation", "startedAt"];
        if (!locked || observedFields.some(key => !isDeepStrictEqual(locked[key], candidate[key]))) return null;
      }
      // Capacity/job locks can outlive the time read during request admission.
      // Recheck paid access and telemetry and construct a full lease only now.
      const billing = await assertJobBillingAccess({ db, job: candidate, recoveryCapable: capabilities?.billingRecoveryLeaseV1 === true, financialRecoveryCapable: capabilities?.billingFinancialRecoveryV1 === true });
      const claimNow = billing.now;
      if (candidate.jobKey === "vault_unsorted_scan" && !await vaultOwner.ownsCatalog(db, candidate)) {
        await retireForeignVaultJob(db, candidate, claimNow);
        return { __vaultOwnerConflict: true };
      }
      // Never promote staged v1 data by stamping a version at claim time.
      if (candidate.jobKey === "vault_unsorted_scan" && !verifiedVaultTraversal(candidate)) {
        await require("./vault-page-authority").failStaging(db, candidate, claimNow);
        return { __vaultStagingIncomplete: true };
      }
      if (INITIAL_ORDERED_JOB_KEYS.has(candidate.jobKey)) {
        const fresh = await loadInitialCollectionAdmission({ db, creatorIds: [candidate.creatorId], now: claimNow });
        initialAdmission.set(candidate.creatorId, fresh.get(candidate.creatorId));
        const admission = initialCollectionAdmission(candidate, fresh.get(candidate.creatorId));
        if (!admission.admitted) return { __initialStageBlocked: true, reason: admission.reason };
      }
      const currentDevice = await db.workerDevice.findUnique({ where: { id: deviceId } });
      if (!currentDevice || currentDevice.userId !== userId || currentDevice.agencyId !== device.agencyId
          || !isCapabilityTimestampFresh(currentDevice.lastSeenAt, claimNow, 5 * 60 * 1000)) return null;
      const readyBindings = await db.deviceCreatorBinding.findMany({
        where: { agencyId: device.agencyId, deviceId, creatorId: candidate.creatorId, status: "ACTIVE", sessionReadReady: true,
          lastSeenAt: capabilityFreshnessWindow(claimNow, 2 * 60 * 1000) }, select: { creatorId: true }, take: 1,
      });
      if (!readyBindings.length) return null;
      const attemptClaimData = { ...claimData, claimedAt: claimNow,
        leaseUntil: new Date(claimNow.getTime() + leaseDuration(leaseMs)), startedAt: candidate.startedAt || claimNow };
      // Recheck the exact remaining subjects under the same locks as claim.
      // A legacy batch may overlap already admitted work on another PC.
      if (require("./discovery-coverage").isDiscovery(candidate) && !await require("./discovery-coverage").admitDiscovery(db, candidate, attemptClaimData, claimNow)) return null;
      const collectionObservation = require('./analytics-observation-time').stampUnstartedCollectionObservation(candidate, claimNow);
      if (collectionObservation) attemptClaimData.params = { ...object(attemptClaimData.params || candidate.params), ...collectionObservation };
      if (candidate.jobKey === "fetch_earnings" && !candidate.continuation) {
        // Freshness starts at actual collection, not while a job waits behind
        // history. Keep authorityRequestedAt unchanged for stale-result fencing.
        attemptClaimData.params = { ...object(candidate.params), analyticsObservationStartedAt: claimNow.toISOString() };
      }
      if (needsNotificationRepairRotation(candidate)) {
        attemptClaimData.params = notificationRepairParams(candidate, claimNow);
        attemptClaimData.continuation = null;
        attemptClaimData.progress = { percent: 0, message: "Notification repair: new collection generation" };
      }
      if (campaignRotation) {
        attemptClaimData.params = campaignSourceValidation.repairParams({ ...candidate, params: attemptClaimData.params }, claimNow);
        attemptClaimData.continuation = null;
        attemptClaimData.progress = { percent: 0, message: "Campaign source validation: new collection generation" };
      }
      if (candidate.jobKey === DIALOG_INTELLIGENCE_JOB_KEY && candidate.params?.dialogId === DIALOG_DISCOVERY_DIALOG_ID) {
        attemptClaimData.params = { ...object(attemptClaimData.params || candidate.params), discoveryTraversalVersion: 1 };
      }
      if (candidate.jobKey === "financial_transactions_scan") {
        const authority = require("./financial-receipt-authority");
        await authority.enter(db);
        try {
          attemptClaimData.params = await authority.claimParams(db, { ...candidate, params: attemptClaimData.params || candidate.params });
          attemptClaimData.continuation = await authority.restoreContinuation(db, { ...candidate, params: attemptClaimData.params });
        } catch (error) {
          // Only deterministic command/window validation is isolated. A database
          // or ownership error must still abort the transaction. The exact job
          // is locked and authorized above; no receipt, window or money fact is
          // rewritten to make invalid work appear successful.
          if (!authority.invalidClaim(error)) throw error;
          const rejected = await db.jobInstance.updateMany({
            where: { id: candidate.id, agencyId: candidate.agencyId, creatorId: candidate.creatorId,
              status: "SCHEDULED", leaseRevision: candidate.leaseRevision },
            data: { status: "FAILED", completedAt: claimNow, lastError: error.code,
              result: { ...object(candidate.result), failure: { code: error.code, phase: "CLAIM_ADMISSION", retryable: false } },
              claimedAt: null, claimedByDeviceId: null, leaseUntil: null, leaseTokenHash: null, workId: null,
              leaseRevision: { increment: 1 } },
          });
          if (!rejected.count) return null;
          await recordJobFailure({ db, job: candidate, error: error.code, terminal: true });
          return { __invalidFinancialClaim: true, code: error.code };
        }
      }
      const updated = await db.jobInstance.updateMany({
        where: {
          ...claimCandidateWhere({
            allowedJobKeys,
            eligibleCreatorIds,
            now: claimNow,
            dialogDiscoveryOnly,
            targetedReconciliation: capabilities?.dialogTargetedReconciliationV1 === true,
            excludedJobIds: scan.seen,
            fanRefreshBlockedCreatorIds,
            fanRefreshGlobalBlocked,
            billingConstraint,
            moneyResolutionSupported: capabilities?.financialMoneyResolutionV1 === true,
            billingFinancialRecoverySupported: capabilities?.billingFinancialRecoveryV1 === true,
          }),
          // excludedJobIds may supply an id filter. Keep the exact observed
          // owner and revision last so that filter cannot widen this CAS.
          id: candidate.id, leaseRevision: candidate.leaseRevision, agencyId: candidate.agencyId,
          jobKey: { in: allowedJobKeys, equals: candidate.jobKey },
          creatorId: { in: eligibleCreatorIds, equals: candidate.creatorId },
        },
        data: attemptClaimData,
      });
      if (!updated.count) return null;
      await require("./job-admission-fairness-service").recordCapacityTurn(db, candidate, attemptClaimData);
      return db.jobInstance.findUnique({
        where: { id: candidate.id },
        include: { creator: { select: { id: true, remoteId: true, username: true, displayName: true } } },
      });
    };
    let claimed = null;
    try {
      claimed = await runRootCommit(prisma, ({ tx }) => claimWork(tx), {
        profile: "JOB_CHUNK", authority: { kind: "JOB_CLAIM", agencyId: device.agencyId, creatorId: candidate.creatorId, userId },
        conflictCode: "JOB_LEASE_CONFLICT",
      });
    } catch (error) {
      if (error?.code === "JOB_LEASE_CONFLICT") throw new JobLeaseError(error.code, error.message, 409);
      if (error instanceof BillingExecutionAccessError) {
        if (error.status >= 500) throw error;
        scan.wait("billing-wait");
        continue;
      }
      if (String(candidate.jobKey || "") === "fetch_campaigns"
          && /CAMPAIGN_CLAIM_GENERATION_RETIRED/.test(String(error?.message || ""))) {
        scan.wait("campaign-generation-wait");
        continue;
      }
      throw error;
    }
    if (claimed?.__vaultStagingIncomplete) {
      scan.wait("vault-catalog-staging-incomplete");
      continue;
    }
    if (claimed?.__vaultOwnerConflict) {
      scan.wait("vault-catalog-owner-conflict");
      continue;
    }
    if (claimed?.__automationPaused) {
      scan.wait("automation-paused");
      pausedAutomationJobs.push({ creatorId: candidate.creatorId, jobKey: candidate.jobKey });
      continue;
    }
    if (claimed?.__invalidFinancialClaim === true) {
      require("./runtime-diagnostic-log").emitRuntimeDiagnostic("readonly claim candidate rejected", candidate.id + ":" + claimed.code, {
        agencyId: candidate.agencyId, creatorId: candidate.creatorId, jobId: candidate.id, jobKey: candidate.jobKey,
        errorCode: claimed.code, action: "failed_invalid_candidate", moneyResolution: candidate.params?.moneyResolutionVersion === 1,
        sourceFromAt: require("./financial-receipt-authority").date(candidate.params?.startDate)?.toISOString() || null,
        sourceToAt: require("./financial-receipt-authority").date(candidate.params?.endDate)?.toISOString() || null,
        startedAt: candidate.startedAt?.toISOString() || null,
      });
      rejectedFinancialClaims++;
      continue;
    }
    if (claimed?.__campaignDirectoryCapacityBlocked === true) {
      scan.wait("campaign-directory-capacity", claimed.retryAt);
      continue;
    }
    if (claimed?.__initialStageBlocked === true) {
      initialStageBlocked = true;
      continue;
    }
    if (claimed?.__fanDataRefreshCapacityBlocked === true) {
      scan.wait("fan-data-refresh-capacity", claimed.retryAt);
      if (claimed.globalFull || claimed.agencyFull) fanRefreshGlobalBlocked = true;
      else if (!fanRefreshBlockedCreatorIds.includes(String(candidate.creatorId))) fanRefreshBlockedCreatorIds.push(String(candidate.creatorId));
      continue;
    }
    if (!claimed) { scan.wait("race-lost"); continue; }
    return {
      job: {
        id: claimed.id, jobKey: claimed.jobKey, scope: claimed.scope, creatorId: claimed.creatorId, agencyId: claimed.agencyId,
        idempotencyKey: claimed.idempotencyKey, params: claimed.params || {}, priority: claimed.priority, creator: claimed.creator || null,
        attempt: claimed.attempts + 1, leaseUntil: claimed.leaseUntil, leaseToken, leaseRevision: claimed.leaseRevision,
        leaseAccessEpoch: claimed.leaseAccessEpoch,
        workId: claimed.workId, continuation: normalizeLeaseContinuation(claimed.continuation), progress: claimed.progress,
      },
      reason: "claimed",
    };
  }
  return scan.finish({ remainingWhere: candidates(), rejectedFinancialClaims, initialStageBlocked });
}
async function requireLease({ jobId, userId, deviceId, leaseToken, leaseRevision, allowExpired = false, db = prisma, lock = false, nowait = false, extending = false }) {
  const { device } = await requireOwnedDevice({ userId, deviceId, db });
  let job = await db.jobInstance.findUnique({ where: { id: jobId } });
  if (!job) throw new JobLeaseError("JOB_NOT_FOUND", "Job not found", 404);
  if (job.agencyId && job.agencyId !== device.agencyId) throw new JobLeaseError("JOB_DEVICE_AGENCY_MISMATCH", "Job belongs to a different device agency", 403);
  // A terminal/partial write can acquire Campaign even without value facts
  // (failure, quarantine or a late release). Always enter before the job.
  // The SKIP LOCKED keepalive writes only its lease and never joins the queue.
  if (lock && !nowait && ownsCampaignWork(job)) await acquireCampaignTransactionLock(db, job.creatorId);
  if (lock) await require("./sfs-mutation-authority-service").lockSfsJobMutation(db,job);
  try {
    await assertExecutionAccessFence({ db, userId, agencyId: device.agencyId,
      memberId: job.leaseMemberId, accessEpoch: job.leaseAccessEpoch, creatorId: job.creatorId, lock });
  } catch (error) {
    if (error instanceof ExecutionAccessFenceError) throw new JobLeaseError(error.code, error.message, error.status);
    throw error;
  }
  // A renewal may cross its old deadline before COMMIT. A new grant must
  // observe its committed extension or win before the deadline recheck below.
  // Shared holders do not serialize renewals with one another.
  if (extending && lock && typeof db.$executeRawUnsafe === "function") {
    const key = job.jobKey === "fan_data_point_refresh"
      ? require("./provider-capacity-authority-service").FAN_DATA_REFRESH_CLAIM_LOCK_KEY
      : job.jobKey === "fetch_campaigns" && campaignDirectoryDiscoveryJob(job.params)
        ? CAMPAIGN_DIRECTORY_DISCOVERY_CLAIM_LOCK_KEY : null;
    if (key) await lockDbAdvisoryXact({ db, key, mode: "shared" });
  }
  if (lock && job.jobKey === "vault_unsorted_scan") await vaultOwner.lockCatalog(db, job);
  // Authority/member lock precedes the JobInstance lock. Reading time before
  // either wait would allow an already-expired lease to pass the mutation CAS.
  if (lock && typeof db.$queryRawUnsafe === "function") {
    // A busy keepalive is an expected scheduling outcome. SKIP LOCKED avoids
    // aborting PostgreSQL (and emitting a Prisma error) just to discover it.
    const rows = await db.$queryRawUnsafe('SELECT * FROM "JobInstance" WHERE "id"=$1 FOR UPDATE' + (nowait ? ' SKIP LOCKED' : ''), jobId);
    const locked = rows?.[0];
    if (locked && campaignOwnerChanged(job, locked))
      throw new JobLeaseError("JOB_LEASE_STALE", "Job owner changed before lease mutation");
    job = locked;
    if (!job && nowait && await db.jobInstance.findUnique({ where: { id: jobId }, select: { id: true } })) {
      throw Object.assign(new JobLeaseError("JOB_LEASE_BUSY", "Job update is busy; retry the same lease mutation", 503),
        { retryable: true, retryAfterMs: 1000 });
    }
    if (!job) throw new JobLeaseError("JOB_NOT_FOUND", "Job not found", 404);
  }
  const now = await dbAuthorityNow({ db, fallbackNow: new Date() });
  if (job.status !== "CLAIMED") throw new JobLeaseError("JOB_NOT_CLAIMED", `Job status is ${job.status}`);
  if (job.claimedByDeviceId !== deviceId) throw new JobLeaseError("JOB_CLAIMED_BY_OTHER", "Job is claimed by a different device");
  if (!tokenMatches(leaseToken, job.leaseTokenHash)) throw new JobLeaseError("JOB_LEASE_STALE", "Job lease token is stale");
  if (!Number.isInteger(leaseRevision) || job.leaseRevision !== leaseRevision) throw new JobLeaseError("JOB_LEASE_REVISION_STALE", "Job lease revision is stale");
  if (!allowExpired && (!job.leaseUntil || job.leaseUntil.getTime() <= now.getTime())) throw new JobLeaseError("JOB_LEASE_EXPIRED", "Job lease expired");
  if (lock && job.jobKey === "vault_unsorted_scan" && !await vaultOwner.ownsCatalog(db, job))
    throw new JobLeaseError("JOB_LEASE_STALE", "Vault catalog owner changed");
  // Normalize in memory before any lease/result service consumes this job. This
  // protects side effects from legacy execute->execute nesting even before the
  // next durable checkpoint rewrites the database row in canonical form.
  job.continuation = normalizeLeaseContinuation(job.continuation);
  return job;
}

async function rotateCampaignSourceLease(tx, job, now) {
  if (!campaignSourceValidation.needsRotation(job)) return false;
  await enterCampaignBoundedExecution({ db: tx });
  const rotated = await tx.jobInstance.updateMany({ where: { id: job.id, status: "CLAIMED", leaseRevision: job.leaseRevision,
    leaseTokenHash: job.leaseTokenHash, claimedByDeviceId: job.claimedByDeviceId }, data: {
    status: "SCHEDULED", params: campaignSourceValidation.repairParams(job, now), nextRunAt: now,
    continuation: null, progress: { percent: 0, message: "Campaign source validation: new collection generation" },
    claimedAt: null, claimedByDeviceId: null, leaseUntil: null, leaseTokenHash: null,
    leaseRevision: { increment: 1 }, workId: null, completedAt: null, lastError: null,
  } });
  if (!rotated.count) throw new JobLeaseError("JOB_LEASE_STALE", "Campaign source-validation lease changed before rotation");
  await tx.fanObservationReadLease.deleteMany({ where: { jobId: job.id, leaseRevision: job.leaseRevision } });
  return true;
}

async function leaseCommit(input, work, { profile = "JOB_CHUNK", allowExpired = false, nowait = false, extending = false } = {}) {
  try {
    const outcome = await runRootCommit(prisma, async ({ tx }) => {
      const job = await requireLease({ ...input, db: tx, lock: true, allowExpired, nowait, extending });
      if (job.jobKey === "fetch_campaigns") await enterCampaignBoundedExecution({ db: tx });
      if (job.jobKey === "financial_transactions_scan") await require("./financial-receipt-authority").enter(tx);
      const now = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
      if (await rotateCampaignSourceLease(tx, job, now)) return { campaignSourceValidationRotated: true };
      if (needsNotificationRepairRotation(job)) {
        const rotated = await tx.jobInstance.updateMany({ where: { id: job.id, status: "CLAIMED", leaseRevision: job.leaseRevision,
          leaseTokenHash: job.leaseTokenHash, claimedByDeviceId: job.claimedByDeviceId }, data: {
          status: "SCHEDULED", params: notificationRepairParams(job, now), nextRunAt: now,
          continuation: null, progress: { percent: 0, message: "Notification repair: new collection generation" },
          claimedAt: null, claimedByDeviceId: null, leaseUntil: null, leaseTokenHash: null,
          leaseRevision: { increment: 1 }, workId: null, completedAt: null, lastError: null,
        } });
        if (!rotated.count) throw new JobLeaseError("JOB_LEASE_STALE", "Notification repair lease changed before rotation");
        return { notificationRepairRotated: true };
      }
      return work(tx, { job, now });
    }, { profile, authority: { kind: "JOB_LEASE", userId: input.userId }, conflictCode: "JOB_LEASE_CONFLICT" });
    checkCommittedPublicationDecision(outcome);
    // Throw only after the rotation commits; throwing inside would roll it back.
    if (outcome?.notificationRepairRotated) throw new JobLeaseError("JOB_LEASE_STALE", "Notification repair moved to a new collection generation", 409);
    if (outcome?.campaignSourceValidationRotated) throw new JobLeaseError("JOB_LEASE_STALE", "Campaign source validation moved to a new collection generation", 409);
    return outcome;
  } catch (error) {
    // The root has rolled back. Lock contention is temporary unavailability,
    // not loss of lease ownership and not an ambiguous commit to replay blindly.
    if (error?.code === "JOB_LEASE_CONFLICT" || (!isCreatorLifecycleContention(error)
      && (error?.code === "55P03" || (error?.code === "P2010" && error?.meta?.code === "55P03")))) {
      throw Object.assign(new JobLeaseError("JOB_LEASE_BUSY", "Job update is busy; retry the same lease mutation", 503),
        { retryable: true, retryAfterMs: 1000 });
    }
    throw error;
  }
}
function observationReadPurpose(job, requestedPurpose) {
  const allowed = FAN_OBSERVATION_READ_PURPOSE_BY_JOB_KEY[String(job?.jobKey || "")] || null;
  const requested = clean(requestedPurpose, 120);
  if (!Array.isArray(allowed) || !requested || !allowed.includes(requested)) {
    throw new JobLeaseError("FAN_OBSERVATION_READ_LEASE_PURPOSE_FORBIDDEN", "Job is not allowed to acquire this observation read lease", 403);
  }
  return requested;
}

function readLeaseError(error) {
  if (error instanceof FanObservationReadLeaseError) {
    const wrapped = new JobLeaseError(error.code, error.message, error.status);
    if (Number.isFinite(Number(error.retryAfterMs))) wrapped.retryAfterMs = Number(error.retryAfterMs);
    return wrapped;
  }
  return error;
}

async function acquireJobFanObservationReadLease({ jobId, userId, deviceId, leaseToken, leaseRevision, purpose, requestId, campaignPage, fanDataBatch }) {
  return leaseCommit({ jobId, userId, deviceId, leaseToken, leaseRevision }, async (tx, { job, now }) => {
  if (Number(job?.params?.observationReadLeaseVersion || 0) < 1) {
    throw new JobLeaseError("FAN_OBSERVATION_READ_LEASE_NOT_REQUIRED", "Job does not use the cross-device observation read lease", 409);
  }
  const normalizedPurpose = observationReadPurpose(job, purpose);
    try {
      await assertExecutionAccessFence({
        db: tx, userId, agencyId: job.agencyId, memberId: job.leaseMemberId,
        accessEpoch: job.leaseAccessEpoch, creatorId: job.creatorId, lock: true,
      });
      const current = await tx.jobInstance.findFirst({
        where: {
          id: job.id, status: "CLAIMED", claimedByDeviceId: deviceId, leaseTokenHash: hashToken(leaseToken),
          leaseRevision, leaseUntil: { gt: now },
        },
        select: { id: true },
      });
      if (!current) throw new JobLeaseError("JOB_LEASE_STALE", "Job lease changed before observation read acquisition", 409);
      if (normalizedPurpose === "campaign_claimers_page" && campaignTraversal.enabled(job)) {
        campaignTraversal.assertPage(job, campaignPage);
        // requireLease has acquired lifecycle -> Campaign -> job.
        // No provider request runs while these transaction locks are held.
        await enterCampaignBoundedExecution({ db: tx });
        await acquireCampaignTransactionLock(tx, job.creatorId);
      }
      const recheckedBatch = fanDataBatch == null ? null
        : await require("./fan-data-batch-authority").recheckFanDataBatchDemand({ db: tx, job, batch: fanDataBatch, now });
      const acquired = await acquireCreatorObservationReadLease({
        db: tx, jobId: job.id, agencyId: job.agencyId, creatorId: job.creatorId, deviceId, leaseRevision,
        purpose: normalizedPurpose, requestId,
      });
      if (acquired.acquired && job.params?.audienceBudgetVersion === 1
          && !await require("./fan-audience-budget").authorize(tx, job, recheckedBatch, acquired)) {
        throw new JobLeaseError("FAN_AUDIENCE_READ_ALREADY_GRANTED", "Audience clarification was already granted", 409);
      }
      if (acquired.acquired && job.params?.relationshipRecheckVersion === 1
          && !await require("./fan-relationship-recheck").authorizeRelationshipRead(tx, job, acquired)) {
        throw new JobLeaseError("FAN_RELATIONSHIP_READ_ALREADY_GRANTED", "This effect read was already granted", 409);
      }
      if (acquired.acquired && normalizedPurpose === "campaign_claimers_page") {
        await campaignTraversal.beginRead({ db: tx, job, campaignPage, acquiredAt: acquired.acquiredAt });
      }
      await requireLease({ jobId, userId, deviceId, leaseToken, leaseRevision, db: tx, lock: true });
      return recheckedBatch ? { ...acquired, fanDataBatch: recheckedBatch } : acquired;
    } catch (error) {
      if (error instanceof ExecutionAccessFenceError) throw new JobLeaseError(error.code, error.message, error.status);
      throw readLeaseError(error);
    }
  }).catch(error => {
    // The failed PostgreSQL transaction has already rolled back. No read lease
    // was granted, so the caller waits without reading OF or failing the job.
    if (isCreatorLifecycleContention(error)) return { acquired: false, retryAfterMs: 1000, reason: "creator_lifecycle_contended" };
    throw error;
  });
}

async function releaseJobObservationReadLease({ jobId, userId, deviceId, leaseToken, leaseRevision, readLeaseToken }) {
  return leaseCommit({ jobId, userId, deviceId, leaseToken, leaseRevision }, async (tx, { job }) => {
    try { return await releaseJobFanObservationReadLease({ db: tx, job, deviceId, leaseRevision, readLeaseToken }); }
    catch (error) { throw readLeaseError(error); }
  }, { allowExpired: true });
}

async function issueFanObservationToken({ jobId, userId, deviceId, leaseToken, leaseRevision, purpose, subjects, readLeaseToken = null }) {
  return leaseCommit({ jobId, userId, deviceId, leaseToken, leaseRevision }, async (tx, { job, now }) => {
    try {
      await assertExecutionAccessFence({
        db: tx, userId, agencyId: job.agencyId, memberId: job.leaseMemberId,
        accessEpoch: job.leaseAccessEpoch, creatorId: job.creatorId, lock: true,
      });
    } catch (error) {
      if (error instanceof ExecutionAccessFenceError) throw new JobLeaseError(error.code, error.message, error.status);
      throw error;
    }
    const readLeaseRequired = Number(job?.params?.observationReadLeaseVersion || 0) >= 1;
    if (readLeaseRequired) {
      const current = await tx.jobInstance.findFirst({
        where: {
          id: job.id, status: "CLAIMED", claimedByDeviceId: deviceId, leaseTokenHash: hashToken(leaseToken),
          leaseRevision, leaseUntil: { gt: now },
        },
        select: { id: true },
      });
      if (!current) throw new JobLeaseError("JOB_LEASE_STALE", "Job lease changed before observation read completion", 409);
    }
    if (readLeaseRequired) {
      const normalizedPurpose = observationReadPurpose(job, purpose);
      if (!clean(readLeaseToken, 500)) {
        throw new JobLeaseError("FAN_OBSERVATION_READ_LEASE_REQUIRED", "Observation token requires the active cross-device read lease", 409);
      }
      try {
        const issued = await completeJobFanObservationReadLease({
          db: tx, job, deviceId, leaseRevision, readLeaseToken, purpose: normalizedPurpose, subjects,
        });
        await requireLease({ jobId, userId, deviceId, leaseToken, leaseRevision, db: tx, lock: true });
        return issued;
      } catch (error) { throw readLeaseError(error); }
    }
    const issued = await createFanObservationToken({ db: tx, job, deviceId, leaseRevision, purpose, subjects });
    await requireLease({ jobId, userId, deviceId, leaseToken, leaseRevision, db: tx, lock: true });
    return issued;
  });
}

function verifiedVaultTraversal(job) {
  const params = job.params;
  return params?.vaultTraversalAuthorityVersion === 2 && Boolean(params.catalogGeneration)
    && typeof params.deletionRevision === "string" && /^(0|[1-9][0-9]*)$/.test(params.deletionRevision);
}

async function renewLease({ jobId, userId, deviceId, leaseToken, leaseRevision, leaseMs, workId, progress, continuation, vaultTraversalAuthorityV2 }) {
  const outcome = await leaseCommit({ jobId, userId, deviceId, leaseToken, leaseRevision }, async (tx, { job, now }) => {
  if (job.jobKey === "fetch_campaigns") await enterCampaignBoundedExecution({ db: tx });
  const completionAccepted = leaseDriverContinuation(job.continuation).driverPhase === "complete";
  if (!completionAccepted && require("./discovery-coverage").isDiscovery(job) && continuation !== undefined
    && !isDeepStrictEqual(leaseDriverContinuation(job.continuation), leaseDriverContinuation(continuation))) {
    await require("./discovery-coverage").assertDiscoveryRenew(job, continuation);
  }
  if (!completionAccepted && campaignTraversal.enabled(job) && continuation !== undefined
    && !campaignTraversal.expectedMatches(job, continuation)) {
    throw new JobLeaseError("CAMPAIGN_PROGRESS_ENDPOINT_REQUIRED", "Campaign continuation advances only through progress", 409);
  }
  if (!completionAccepted && require("./financial-receipt-authority").enabled(job) && continuation !== undefined
    && !require("./financial-receipt-authority").expectedMatches(job, continuation)) throw new JobLeaseError("FINANCIAL_PROGRESS_ENDPOINT_REQUIRED", "Financial cursor advances only with a receipt", 409);
  if (!completionAccepted && job.jobKey === "catchup_notifications_scan" && continuation !== undefined
    && !isDeepStrictEqual(leaseDriverContinuation(job.continuation), leaseDriverContinuation(continuation))) {
    // A delayed keepalive may still carry the cursor preceding a committed
    // page. Only progress can advance it together with its source receipt;
    // renew must neither rewind that page nor invent a new continuation.
    const frontier = require("./notification-frontier-authority");
    const requested = leaseDriverContinuation(continuation);
    if (frontier.enabled(job) && requested.driverPhase === "complete") {
      // The current Desktop finishes an exhausted FULL on a no-source turn
      // through renew. Admit only the metadata for an already proven traversal.
      await frontier.assertCompletionContinuation(tx, job, requested.result);
    } else {
      throw new JobLeaseError("NOTIFICATION_PROGRESS_ENDPOINT_REQUIRED", "Notification cursor advances only with a source receipt", 409);
    }
  }
  const tokenHash = hashToken(leaseToken);
  const data = {
    leaseUntil: new Date(now.getTime() + leaseDuration(leaseMs)),
  };
  if (workId !== undefined) data.workId = clean(workId, 200) || job.workId;
  // A keepalive has no page evidence. Even a delayed legacy heartbeat
  // carrying an obsolete position can only extend this lease.
  if (job.jobKey === "vault_unsorted_scan") {
    progress = undefined;
    continuation = undefined;
    if (!verifiedVaultTraversal(job)) return require("./vault-page-authority").failStaging(tx, job, now);
    if (vaultTraversalAuthorityV2 !== true) {
      const released = await tx.jobInstance.updateMany({
        where: { id: job.id, status: "CLAIMED", claimedByDeviceId: deviceId, leaseTokenHash: tokenHash, leaseRevision },
        data: { status: "SCHEDULED", nextRunAt: now, claimedAt: null, claimedByDeviceId: null, leaseUntil: null,
          leaseTokenHash: null, leaseRevision: { increment: 1 }, workId: null },
      });
      if (!released.count) throw new JobLeaseError("JOB_LEASE_STALE", "Vault lease already changed");
      return { vaultUpgradeRequired: true };
    }
    const source = leaseDriverContinuation(job.continuation);
    const cursor = source.driverPhase === "complete" ? source.result : source.jobContinuation;
    if (job.params?.mode === "full" && cursor && cursor.stagedCount === undefined) {
      const pages = require("./vault-page-authority");
      const proof = await pages.verifyStaging(tx, job);
      if (!proof.valid) return pages.failStaging(tx, job, now);
      // Only the server may adopt an unambiguous legacy source position.
      if (source.driverPhase === "execute") data.continuation = {
        ...source, jobContinuation: { ...cursor, stagedCount: proof.count },
      };
    }
  }
  const normalizedProgress = safeProgress(progress, job);
  if (normalizedProgress && !completionAccepted) data.progress = normalizedProgress;
  // Once accepted, the completion descriptor belongs to the server. A legacy
  // keepalive cannot rewind it after its progress response was lost.
  if (continuation !== undefined && !completionAccepted) data.continuation = normalizeLeaseContinuation(continuation);
  if (completionAuthority.matches(job) && data.continuation?.driverPhase === "complete") {
    const result = data.continuation.result;
    const invalid = await completionAuthority.check(tx, job, result, now);
    if (invalid) return invalid;
    data.continuation = completionAuthority.descriptor(result, normalizedProgress);
    data.progress = data.continuation.progress;
  }
  if (normalizedProgress || continuation !== undefined) data.lastProgressAt = now;

    // Also fence a FULL that became redundant *after* it was claimed. The
    // access fence and redundant-cancel mutation must share this transaction;
    // otherwise a revoke could land between the continuation check and write.
    if (await cancelRedundantNotificationFull(job, now, tx)) return { superseded: true };
    // A pure keepalive updates only leaseUntil. Rewriting unchanged poisoned
    // legacy JSON on every heartbeat was intentionally removed earlier.
    const result = await tx.jobInstance.updateMany({
      where: { id: job.id, status: "CLAIMED", claimedByDeviceId: deviceId, leaseTokenHash: tokenHash, leaseRevision, leaseUntil: { gt: now } },
      data,
    });
    if (!result.count) throw new JobLeaseError("JOB_LEASE_STALE", "Job lease changed before renewal");
    // A causal read can legitimately outlive one OF request because the creator
    // request gate and safe-read retries are bounded independently. The normal
    // 60s job keepalive extends the durable creator fence while this exact job
    // lease/revision remains alive, preventing TTL expiry from reopening a
    // cross-device causal race mid-read.
    if (typeof tx.fanObservationReadLease?.updateMany === "function") {
      await tx.fanObservationReadLease.updateMany({
        where: { jobId: job.id, deviceId, leaseRevision },
        data: { expiresAt: new Date(now.getTime() + FAN_OBSERVATION_READ_LEASE_TTL_MS) },
      });
    }
    const updated = await tx.jobInstance.findUnique({ where: { id: job.id } });
    return { superseded: false, updated, now };
  }, { nowait: true, extending: true });

  if (outcome.vaultUpgradeRequired) throw new JobLeaseError("JOB_LEASE_STALE", "Vault worker upgrade required");
  if (outcome.vaultStagingFailure) require("./vault-page-authority").assertPublishedState(outcome);
  if (outcome.superseded) throw new JobLeaseError("JOB_SUPERSEDED", "Notification full scan was superseded by existing history", 409);
  const updated = outcome.updated;
  return {
    ...(updated.jobKey === "vault_unsorted_scan" ? {
      vaultTraversalAuthorityVersion: 2,
      retryAfterMs: require("./vault-page-authority").remaining(updated.continuation, outcome.now),
    } : {}),
    id: updated.id,
    status: updated.status,
    serverNow: outcome.now,
    leaseUntil: updated.leaseUntil,
    leaseRevision: updated.leaseRevision,
    progress: updated.progress,
    continuation: normalizeLeaseContinuation(updated.continuation),
  };
}
async function progressJob({ jobId, userId, deviceId, leaseToken, leaseRevision, leaseMs, workId, progress, continuation, chunkResult, expectedContinuation }) {
  const leaseInput = { jobId, userId, deviceId, leaseToken, leaseRevision };
  let attemptedJob = null;
  try {
  return await leaseCommit(leaseInput, async (tx, { job, now }) => {
  attemptedJob = job;
  if (job.jobKey === "fetch_campaigns") await enterCampaignBoundedExecution({ db: tx });
  const tokenHash = hashToken(leaseToken);
  const nextLeaseUntil = new Date(now.getTime() + leaseDuration(leaseMs));
  const normalizedProgress = safeProgress(progress, job) ?? job.progress;
  const requestedContinuation = continuation === undefined
    ? job.continuation
    : normalizeLeaseContinuation(continuation);

    if (leaseDriverContinuation(job.continuation).driverPhase === "complete") {
      return { id: job.id, status: job.status, leaseUntil: job.leaseUntil, leaseRevision: job.leaseRevision,
        progress: job.progress, continuation: job.continuation, sideEffect: { staleProgress: true, completionAccepted: true } };
    }

    if (job.jobKey === "vault_unsorted_scan") {
      if (!verifiedVaultTraversal(job)) throw new JobLeaseError("VAULT_V2_REQUIRED", "Restart the catalog scan", 409);
      if (expectedContinuation === undefined)
        throw new JobLeaseError("VAULT_CHECKPOINT_REQUIRED", "Vault progress requires the source position", 409);
      const delay = require("./vault-page-authority").remaining(job.continuation, now);
      if (delay || !isDeepStrictEqual(leaseDriverContinuation(job.continuation), leaseDriverContinuation(expectedContinuation))) {
        return { id: job.id, status: job.status, leaseUntil: job.leaseUntil, leaseRevision: job.leaseRevision,
          progress: job.progress, continuation: job.continuation, sideEffect: { staleProgress: true, runAfterMs: delay } };
      }
      if (chunkResult == null) throw new JobLeaseError("VAULT_SOURCE_PAGE_REQUIRED", "Missing Vault source page", 409);
      // requireLease holds both the owner and the job row until commit. If
      // the fenced write fails, the page and every projection roll back too.
      const effect = await applyJobChunk({ db: tx, job: { ...job, vaultPageNow: now }, deviceId, userId, chunkResult });
      const checkpoint = effect.completeAfterCommit
        ? { driverPhase: "complete", result: effect.completionResult, progress: effect.progress }
        : { driverPhase: "execute", jobContinuation: effect.jobContinuationOverride };
      let saved;
      try {
        saved = await tx.jobInstance.update({
          where: { id: job.id, status: "CLAIMED", claimedByDeviceId: deviceId,
            leaseTokenHash: tokenHash, leaseRevision, leaseUntil: { gt: now } },
          data: { leaseUntil: nextLeaseUntil, workId: clean(workId, 200) || job.workId,
            progress: effect.progress, continuation: checkpoint, lastProgressAt: now },
        });
      } catch (error) {
        if (error?.code === "P2025") throw new JobLeaseError("JOB_LEASE_STALE", "Vault lease changed before checkpoint", 409);
        throw error;
      }
      return { id: saved.id, status: saved.status, leaseUntil: saved.leaseUntil, leaseRevision: saved.leaseRevision,
        progress: saved.progress, continuation: saved.continuation,
        sideEffect: { kind: effect.kind, runAfterMs: effect.runAfterMs ?? 0 } };
    }

    if (job.jobKey === "catchup_notifications_scan" && notificationProgressIsStale(job, chunkResult, expectedContinuation)) {
      return { id: job.id, status: job.status, leaseUntil: job.leaseUntil, leaseRevision: job.leaseRevision,
        progress: job.progress, continuation: job.continuation, sideEffect: { staleProgress: true } };
    }

    // The fan observation token is consumed in the same transaction as this
    // checkpoint. A lost ACK must return the committed checkpoint before trying
    // to consume that token again. Old clients omit the CAS field; retain their
    // token-validated path during rollout, while current Desktop always sends it.
    if ((require("./discovery-coverage").isDiscovery(job) || ["fan_data_point_refresh", "subscriber_directory_scan", "catchup_notifications_scan"].includes(job.jobKey)) && expectedContinuation !== undefined
      && !isDeepStrictEqual(leaseDriverContinuation(job.continuation), leaseDriverContinuation(expectedContinuation))) {
      return { id: job.id, status: job.status, leaseUntil: job.leaseUntil, leaseRevision: job.leaseRevision,
        progress: job.progress, continuation: job.continuation, sideEffect: { staleProgress: true } };
    }

    if (job.jobKey === "catchup_notifications_scan") {
      const notificationFrontier = require("./notification-frontier-authority");
      if (notificationFrontier.enabled(job)) {
        const requested = leaseDriverContinuation(requestedContinuation);
        if (requested.driverPhase === "complete") notificationFrontier.assertCompletionResult(job, requested.result);
        if (chunkResult == null && requested.driverPhase === "complete") {
          // FULL and server-bounded catch-up need a final no-source turn. Its
          // descriptor may finish only the traversal already proved in SQL.
          await notificationFrontier.assertCompletionContinuation(tx, job, requested.result);
        } else if (chunkResult != null && chunkResult.kind !== "notification_facts_page_all"
          || chunkResult == null && !isDeepStrictEqual(requested, leaseDriverContinuation(job.continuation))) {
          throw new notificationFrontier.NotificationFrontierError("NOTIFICATION_PAGE_RECEIPT_REQUIRED");
        }
      }
    }

    if (campaignTraversal.enabled(job)) {
      if (!campaignTraversal.expectedMatches(job, expectedContinuation)) {
        // Another request already advanced this lease. Return its durable state
        // without consuming tokens, re-applying facts or overwriting progress.
        return { id: job.id, status: job.status, leaseUntil: job.leaseUntil,
          leaseRevision: job.leaseRevision, progress: job.progress, continuation: job.continuation,
          sideEffect: { staleProgress: true } };
      }
      campaignTraversal.assertProgress(job, chunkResult, requestedContinuation);
    }

    const financialAuthority = require("./financial-receipt-authority");
    if (financialAuthority.enabled(job) && !financialAuthority.expectedMatches(job, expectedContinuation)) {
      return { id: job.id, status: job.status, leaseUntil: job.leaseUntil, leaseRevision: job.leaseRevision,
        progress: job.progress, continuation: job.continuation, sideEffect: { staleProgress: true } };
    }
    if (financialAuthority.enabled(job) && !["financial_transactions_page", "financial_chart_total"].includes(chunkResult?.kind))
      throw new JobLeaseError("FINANCIAL_PAGE_RECEIPT_REQUIRED", "Financial progress requires a source receipt", 409);
    if (require("./discovery-coverage").isDiscovery(job)) await require("./discovery-coverage").assertDiscoveryProgress(job, chunkResult, requestedContinuation);
    if (job.jobKey === "fan_data_point_refresh") require("./fan-data-batch-authority").assertFanDataBatchProgress({ job, chunkResult, continuation: requestedContinuation });
    if (job.jobKey === "fetch_earnings" && chunkResult?.kind === "earnings_daily_page"
      && require("./creator-analytics-ledger-service").earningsRejectedCount(chunkResult.scannerRejected) === null) {
      return completionAuthority.reject(tx, job, chunkResult, now, { code: "EARNINGS_COMPLETION_COUNTERS_INVALID" });
    }
    const updatedFence = await tx.jobInstance.updateMany({
      where: {
        id: job.id,
        status: "CLAIMED",
        claimedByDeviceId: deviceId,
        leaseTokenHash: tokenHash,
        leaseRevision,
        leaseUntil: { gt: now },
      },
      data: {
        leaseUntil: nextLeaseUntil,
        workId: clean(workId, 200) || job.workId,
        progress: normalizedProgress,
        continuation: requestedContinuation,
        lastProgressAt: now,
      },
    });
    if (!updatedFence.count) throw new JobLeaseError("JOB_LEASE_STALE", "Job lease changed before progress");

    const sideEffect = await applyJobChunk({ db: tx, job, deviceId, userId, chunkResult });
    const campaignDirectoryOverride = job.jobKey === "fetch_campaigns"
      ? campaignTraversal.directoryProgress(job, chunkResult, requestedContinuation, sideEffect) : null;
    if (chunkResult != null) await publishNotificationConsequences({ db: tx, job });
    if (!liveSync.admitsJob(job)) {
      const cancelled = await tx.jobInstance.update({where:{id:job.id},data:{status:"CANCELLED",completedAt:now,
        lastError:"superseded_by_event_driven_policy",leaseUntil:null,leaseTokenHash:null,claimedByDeviceId:null,leaseRevision:{increment:1}}});
      return {id:job.id,status:cancelled.status,policySuperseded:true,sideEffect};
    }
    const campaignBoundaryOverride = sideEffect?.serverDeepBoundaryReached === true
      ? campaignServerBoundaryContinuation(requestedContinuation, sideEffect.externalCampaignId, job.continuation)
      : sideEffect?.serverNoProgressDetected === true
        ? campaignServerBoundaryContinuation(requestedContinuation, sideEffect.externalCampaignId, job.continuation, { forceTruncated: true })
        : null;
    const campaignSegmentOverride = sideEffect?.campaignDirectorySegment
      ? campaignDirectorySegmentContinuation(requestedContinuation, sideEffect.campaignDirectorySegment)
      : null;
    if (sideEffect?.campaignDirectorySegment && !campaignSegmentOverride) {
      throw new JobLeaseError("CAMPAIGN_SEGMENT_CONTINUATION_INVALID", "Campaign directory segment could not be bound to requested continuation", 409);
    }
    let updated = null;
    if (job.jobKey === "subscriber_directory_scan" && chunkResult?.kind === "subscriber_directory_page") {
      if (sideEffect?.duplicate === true) {
        // An old immutable page receipt never authorizes a cursor rewind.
        updated = await tx.jobInstance.update({ where: { id: job.id }, data: {
          continuation: job.continuation, progress: job.progress,
        } });
      } else {
        const state = { offset: sideEffect.nextOffset, pages: sideEffect.pageCount, scanned: sideEffect.scannedCount };
        if (![state.offset, state.pages, state.scanned].every(value => Number.isSafeInteger(value) && value >= 0)
          || typeof sideEffect.hasMore !== "boolean") throw new JobLeaseError("SUBSCRIBER_SCAN_CHECKPOINT_INVALID", "Subscriber page did not produce a durable checkpoint", 422);
        const serverProgress = {
          current: state.scanned,
          percent: sideEffect.hasMore ? 0 : 99,
          message: sideEffect.hasMore ? `Subscribers: ${state.scanned} unique fans · page ${state.pages}`
            : `Subscribers: ${state.scanned} unique fans · publishing snapshot`,
        };
        const serverContinuation = sideEffect.hasMore
          ? { driverPhase: "execute", jobContinuation: state }
          : { driverPhase: "complete", result: { scanRunId: job.params.scanRunId, scanned: state.scanned,
              pages: state.pages, sourceType: job.params.sourceType || "all", completedAt: now.toISOString() }, progress: serverProgress };
        updated = await tx.jobInstance.update({ where: { id: job.id }, data: { continuation: serverContinuation, progress: serverProgress } });
      }
    } else if (job.jobKey === "catchup_notifications_scan") {
      const serverContinuation = sideEffect?.replayed === true ? job.continuation
        : require("./notification-frontier-authority").attachContinuation(job, requestedContinuation, sideEffect) ?? requestedContinuation;
      updated = await tx.jobInstance.update({ where: { id: job.id }, data: {
        continuation: serverContinuation,
        ...(sideEffect?.replayed === true ? { progress: job.progress } : {}),
      } });
    } else if (financialAuthority.enabled(job) && sideEffect?.financialContinuation) {
      updated = await tx.jobInstance.update({ where: { id: job.id }, data: { continuation: sideEffect.financialContinuation } });
    } else if (job.jobKey === "fetch_campaigns" && sideEffect?.replay === true) {
      // Receipts prove data was already ingested; they do not authorize an old
      // continuation to replace a newer cursor. Also protects legacy leases.
      updated = await tx.jobInstance.update({ where: { id: job.id }, data: {
        continuation: job.continuation, progress: job.progress,
      } });
    } else if (campaignDirectoryOverride) {
      updated = await tx.jobInstance.update({ where: { id: job.id }, data: { continuation: campaignDirectoryOverride } });
    } else if (job.jobKey === "dialog_intelligence_scan" && sideEffect?.replayedCommit === true) {
      // A saved receipt acknowledges the old commit, not permission to rewind
      // a newer target/discovery cursor when its HTTP response is retried.
      updated = await tx.jobInstance.update({ where: { id: job.id }, data: {
        continuation: job.continuation, progress: job.progress,
      } });
    } else if (sideEffect?.completeAfterCommit === true) {
      updated = await tx.jobInstance.update({
        where: { id: job.id },
        data: {
          continuation: {
            driverPhase: "complete",
            result: sideEffect.completionResult || {},
            progress: normalizedProgress,
          },
        },
      });
    } else if (campaignBoundaryOverride || campaignSegmentOverride || sideEffect?.jobContinuationOverride) {
      updated = await tx.jobInstance.update({
        where: { id: job.id },
        data: {
          continuation: {
            driverPhase: "execute",
            jobContinuation: campaignBoundaryOverride || campaignSegmentOverride || sideEffect.jobContinuationOverride,
          },
        },
      });
    }

    // Validate the actual final checkpoint (including server overrides), under
    // the same transaction as the final page. A rejected value never becomes
    // a durable completion and cannot be resurrected by a delayed keepalive.
    const finalCursor = updated ? updated.continuation : requestedContinuation;
    if (finalCursor?.driverPhase === "complete" && completionAuthority.matches(job)) {
      const invalid = await completionAuthority.check(tx, { ...job, continuation: finalCursor }, finalCursor.result, now);
      if (invalid) return invalid;
      const verified = completionAuthority.descriptor(finalCursor.result, normalizedProgress);
      updated = await tx.jobInstance.update({ where: { id: job.id }, data: {
        continuation: verified, progress: verified.progress,
      } });
    }

    // Retries belong to the current stalled provider segment, not the lifetime
    // of a long scan. Reset only beside its newly committed source checkpoint.
    // A lost ACK/replay, chart read, segment load, keepalive or cooperative yield
    // must preserve the budget across restarts and machine handoffs.
    if (Number(job.attempts) > 0 && committedCollectorSourceAdvance(job, chunkResult, sideEffect)) {
      updated = await tx.jobInstance.update({ where: { id: job.id }, data: { attempts: 0 } });
    }

    // update() already returns the row. Avoid a final findUnique round-trip on
    // every checkpoint; hosted Postgres latency made that redundant read part
    // of the 5-second Prisma transaction timeout failure.
    if (!updated) {
      updated = {
        id: job.id,
        status: job.status,
        leaseUntil: nextLeaseUntil,
        leaseRevision: job.leaseRevision,
        progress: normalizedProgress,
        continuation: requestedContinuation,
      };
    }
    return {
      id: updated.id,
      status: updated.status,
      leaseUntil: updated.leaseUntil,
      leaseRevision: updated.leaseRevision,
      progress: updated.progress,
      continuation: updated.continuation,
      sideEffect,
    };
  }, { extending: true });
  } catch (error) {
    if (attemptedJob?.jobKey === "subscriber_directory_scan" && /^SUBSCRIBER_SCAN_/.test(String(error?.code || ""))) {
      throw new JobLeaseError(error.code, error.message, 422);
    }

    if (!["ANALYTICS_INGEST_IDEMPOTENCY_CONFLICT", "NOTIFICATION_SOURCE_RECEIPT_GAP"].includes(error?.code)
      || attemptedJob?.jobKey !== "catchup_notifications_scan"
      || !["notification_facts_page_all", "notification_facts_page"].includes(chunkResult?.kind)
      || chunkResult.scanRunId !== attemptedJob.params?.collectionGeneration) throw error;

    // The failed page transaction must roll back first: it may have written a
    // cursor and earlier typed batches. Repair in a fresh transaction, rechecking
    // ownership, access epoch, token, revision, expiry and the locked job state.
    // Old immutable receipts and canonical facts are never edited or deleted.
    const repaired = await leaseCommit(leaseInput, async (tx, { job, now }) => {
      if (!isDeepStrictEqual(job.params, attemptedJob.params)) {
        throw new JobLeaseError("JOB_LEASE_STALE", "Notification command changed before receipt recovery");
      }
      if (!isDeepStrictEqual(job.continuation, attemptedJob.continuation)) {
        // Another valid page won after rollback. Its progress outranks repair.
        return { id: job.id, status: job.status, leaseUntil: job.leaseUntil, leaseRevision: job.leaseRevision,
          progress: job.progress, continuation: job.continuation, sideEffect: { staleProgress: true } };
      }
      const repairAttempts = Number(job.params?.notificationReceiptRepairAttempts || 0) + 1;
      const attempts = Math.max(Number(job.attempts || 0) + 1, repairAttempts);
      const terminal = attempts >= MAX_ATTEMPTS;
      const rotated = await tx.jobInstance.updateMany({ where: {
        id: job.id, status: "CLAIMED", leaseRevision, leaseTokenHash: hashToken(leaseToken),
        claimedByDeviceId: deviceId, leaseUntil: { gt: now },
      }, data: {
        status: terminal ? "FAILED" : "SCHEDULED", attempts,
        params: { ...(terminal ? object(job.params) : notificationRepairParams(job, now, null)),
          notificationReceiptRepairAttempts: repairAttempts, notificationRepairReason: "ingest_idempotency_conflict" },
        ...(!terminal ? { nextRunAt: now } : {}),
        continuation: null, progress: { percent: 0, message: terminal
          ? "Notification receipt recovery exhausted" : "Notification receipt recovery: new collection generation" },
        claimedAt: null, claimedByDeviceId: null, leaseUntil: null, leaseTokenHash: null,
        leaseRevision: { increment: 1 }, workId: null, completedAt: terminal ? now : null,
        lastError: "notification_ingest_idempotency_conflict",
      } });
      if (!rotated.count) throw new JobLeaseError("JOB_LEASE_STALE", "Notification lease changed before receipt recovery");
      if (terminal) await recordJobFailure({ db: tx, job, error: "notification_ingest_idempotency_conflict", terminal: true });
      return { receiptRecoveryCommitted: true };
    });
    // Outside the transaction: a 409 retires this Desktop work item and lets it
    // claim the new server-owned generation instead of retrying the poisoned key.
    if (repaired.receiptRecoveryCommitted) {
      throw new JobLeaseError("JOB_LEASE_STALE", "Notification receipt recovery retired this collection lease");
    }
    return repaired;
  }
}

async function completeJob({ jobId, userId, deviceId, leaseToken, leaseRevision, workId, result, progress }) {
  const publication = require("./analytics-publication-service");
  const observedJob = await prisma.jobInstance.findUnique({ where: { id: jobId } });
  if (publication.isAnalyticsPublicationJob(observedJob)) {
    let handedOff = false;
    // An exception might be a lost commit acknowledgement. First check the
    // existing receipt under the original locks and identity. No receipt plus
    // the exact live lease is the only evidence allowing a failure to count.
    const attempt = (failure = null) => runRootCommit(prisma, async ({ tx }) => {
      handedOff = false;
      const lifecycle = await require("./agency-lifecycle-barrier-service").lockAgencyLifecycleBarrier({ db: tx, agencyId: observedJob.agencyId });
      if (!lifecycle.row || lifecycle.row.deletedAt) throw new JobLeaseError("EXECUTION_ACCESS_REVOKED", "Agency is retired", 403);
      if (ownsCampaignWork(observedJob)) await acquireCampaignTransactionLock(tx, observedJob.creatorId);
      const users = await tx.$queryRawUnsafe('SELECT "id" FROM "User" WHERE "id"=$1 AND "disabledAt" IS NULL FOR SHARE', userId);
      if (!users.length) throw new JobLeaseError("EXECUTION_ACCESS_REVOKED", "User is disabled", 403);
      const { device } = await requireOwnedDevice({ userId, deviceId, db: tx });
      if (device.agencyId !== observedJob.agencyId) throw new JobLeaseError("JOB_DEVICE_AGENCY_MISMATCH", "Job belongs to another agency", 403);
      await assertExecutionAccessFence({ db: tx, userId, agencyId: observedJob.agencyId,
        memberId: observedJob.leaseMemberId, accessEpoch: observedJob.leaseAccessEpoch,
        creatorId: observedJob.creatorId, lock: true });
      const creators = await tx.$queryRawUnsafe(`SELECT "id" FROM "CreatorAccount" WHERE "id"=$1 AND "agencyId"=$2 AND "deletedAt" IS NULL AND "status"='READY' FOR SHARE`, observedJob.creatorId, observedJob.agencyId);
      if (!creators.length) throw new JobLeaseError("EXECUTION_CREATOR_NOT_READY", "Creator is retired or unavailable", 409);
      const locked = (await tx.$queryRawUnsafe('SELECT * FROM "JobInstance" WHERE "id"=$1 FOR UPDATE', jobId))?.[0];
      if (!locked) throw new JobLeaseError("JOB_NOT_FOUND", "Job not found", 404);
      if (campaignOwnerChanged(observedJob, locked)) throw new JobLeaseError("JOB_LEASE_STALE", "Campaign owner changed");
      const receipt = await tx.analyticsPublication.findUnique({ where: { jobId_leaseRevision: { jobId, leaseRevision } } });
      if (receipt) return publication.assertReplay(receipt, { userId, deviceId, leaseToken, leaseRevision, result });
      const current = await requireLease({ jobId, userId, deviceId, leaseToken, leaseRevision, db: tx });
      const acceptedAt = await dbAuthorityNow({ db: tx });
      if (await rotateCampaignSourceLease(tx, current, acceptedAt)) return { campaignSourceValidationRotated: true };
      const acceptedResult = acceptedCompletionResult(current, result);
      const saved = current.continuation?.driverPhase === "complete";
      if (saved && locked.continuation?.validationVersion !== completionAuthority.VALIDATION_VERSION) {
        // The background lane owns adoption. Never rescan old rows from an
        // HTTP request, and don't leave an old worker renewing until it runs.
        const retryAt = new Date(+acceptedAt + RETRY_BACKOFF_MS);
        const message = "JOB_PUBLICATION_DEFERRED: COMPLETION_RECHECK_PENDING";
        await tx.jobInstance.update({ where: { id: current.id }, data: {
          status: "SCHEDULED", nextRunAt: retryAt, lastError: message, claimedAt: null, claimedByDeviceId: null,
          leaseUntil: null, leaseTokenHash: null, workId: null, progress: completionAuthority.pendingProgress(current.progress, message),
        } });
        await tx.fanObservationReadLease.deleteMany({ where: { jobId, leaseRevision } });
        return { publicationDecision: { code: "JOB_PUBLICATION_DEFERRED", message, retryAt } };
      }
      if (failure) {
        if (failure.completionInvalid) return completionAuthority.reject(tx, current, acceptedResult, acceptedAt, failure);
        if (!saved) {
          // A direct /complete can lose its connection before its first
          // validator runs. Never mark a body trusted merely due to a retry.
          const invalid = await completionAuthority.check(tx, current, acceptedResult, acceptedAt);
          if (invalid) return invalid;
        }
        return completionAuthority.handoffFailure(tx, current, acceptedResult, acceptedAt, failure);
      }
      // Legacy campaign and financial clients can probe /complete before
      // proving traversal. A premature request cannot retire the live scan.
      handedOff = saved || current.jobKey === "fetch_earnings";
      return publication.acceptAnalyticsPublication({ db: tx, job: current, userId, deviceId,
        leaseToken, leaseRevision, result: acceptedResult, now: acceptedAt });
    }, { profile: "JOB_CHUNK", authority: { kind: "ANALYTICS_PUBLICATION_ACCEPT", userId, agencyId: observedJob.agencyId, creatorId: observedJob.creatorId } });
    let outcome;
    try { outcome = await attempt(); }
    catch (error) {
      if (!handedOff || error instanceof JobLeaseError
          || /^(JOB_LEASE_|ANALYTICS_PUBLICATION_(IDENTITY_MISMATCH|PAYLOAD_CONFLICT))/.test(error?.code || "")) throw error;
      outcome = await attempt(error);
    }
    checkCommittedPublicationDecision(outcome);
    if (outcome?.campaignSourceValidationRotated) throw new JobLeaseError("JOB_LEASE_STALE", "Campaign source validation moved to a new collection generation", 409);
    return outcome;
  }
  let now = await dbAuthorityNow({ db: prisma, fallbackNow: new Date() });
  let job = await requireLease({ jobId, userId, deviceId, leaseToken, leaseRevision, now });
  result = acceptedCompletionResult(job, result);
  let fenceWhere = {
    id: job.id,
    status: "CLAIMED",
    claimedByDeviceId: deviceId,
    leaseTokenHash: hashToken(leaseToken),
    leaseRevision,
    leaseUntil: { gt: now },
  };
  let completionData = {
    status: "DONE",
    completedAt: now,
    leaseUntil: null,
    leaseTokenHash: null,
    workId: clean(workId, 200) || job.workId,
    continuation: null,
    progress: safeProgress(progress) || { percent: 100, message: "completed" },
    lastProgressAt: now,
    result: result || null,
    lastError: null,
  };

  // Each durable phase re-reads authority and locks the exact current tuple.
  // Large domain publication stays outside these short retryable commits.
  const phaseCommit = (work, { reserved = false, profile = "JOB_COMPLETION" } = {}) => leaseCommit({
    jobId, userId, deviceId, leaseToken, leaseRevision: reserved ? leaseRevision + 1 : leaseRevision,
  }, async (tx, current) => {
    job = current.job;
    now = current.now;
    result = acceptedCompletionResult(job, result);
    if (job.jobKey === "catchup_notifications_scan")
      require("./notification-frontier-authority").assertCompletionResult(job, result);
    fenceWhere = { id: job.id, status: "CLAIMED", claimedByDeviceId: deviceId,
      leaseTokenHash: hashToken(leaseToken), leaseRevision, leaseUntil: { gt: now } };
    completionData = { ...completionData, completedAt: now, lastProgressAt: now, result: result || null };
    return work(tx);
  }, { profile });

  // Jobs whose completion mutates durable projections must fence the lease
  // before applying those mutations. Otherwise a reclaimed worker could write
  // a stale snapshot after another device has already taken ownership.
  if (job.jobKey === "dialog_intelligence_scan") {
    return phaseCommit(async (tx) => {
      const { sideEffect } = await completeDialogJobFenced({
        tx,
        fenceWhere,
        completionData,
        staleError: () => new JobLeaseError("JOB_LEASE_STALE", "Job lease changed before completion"),
        applySideEffect: (db) => applyJobResult({ db, job, deviceId, userId, result: result || {} }),
      });
      return { job: { id: job.id, status: sideEffect?.jobStatus === "SCHEDULED" ? "SCHEDULED" : "DONE" }, sideEffect };
    }, { reserved: false, profile: "JOB_COMPLETION" });
  }

  if (job.jobKey === "subscriber_directory_scan") {
    // Subscriber publication is a durable multi-transaction state machine.
    // Reserve completion ownership in a short fenced transaction, then run the
    // publication on the root Prisma client so every 500-row phase commits
    // independently. Crash/retry resumes from SubscriberScanRun publication
    // phase+cursor instead of replaying one O(all subscribers) transaction.
    const completionLeaseRevision = leaseRevision + 1;
    await phaseCommit(async (tx) => {
      try {
        await assertExecutionAccessFence({
          db: tx, userId, agencyId: job.agencyId, memberId: job.leaseMemberId,
          accessEpoch: job.leaseAccessEpoch, creatorId: job.creatorId, lock: true,
        });
      } catch (error) {
        if (error instanceof ExecutionAccessFenceError) throw new JobLeaseError(error.code, error.message, error.status);
        throw error;
      }
      const reserved = await tx.jobInstance.updateMany({
        where: fenceWhere,
        data: { leaseRevision: { increment: 1 }, leaseUntil: new Date(now.getTime() + MAX_LEASE_MS), lastProgressAt: now },
      });
      if (!reserved.count) throw new JobLeaseError("JOB_LEASE_STALE", "Job lease changed before subscriber completion reservation");
    }, { reserved: false, profile: "JOB_CHUNK" });

    let sideEffect;
    try {
      sideEffect = await applyJobResult({ db: prisma, job, deviceId, userId, result: result || {} });
    } catch (error) {
      if (error?.code === "SUBSCRIBER_PUBLICATION_DEFERRED_TO_MAINTENANCE") {
        // Exhausting a bounded publication quantum is successful handoff, not
        // a failed scan. Release the reserved collector lease atomically with
        // the recovery signal. Maintenance owns the remaining work; collectors
        // must not claim this already collected scan again.
        const pending = { type: "subscriber_directory", runId: clean(job.params?.scanRunId, 120), publicationPending: true };
        try {
          return await phaseCommit(async (tx) => {
            const waitingProgress = { ...object(job.progress), percent: 99,
              message: "Subscribers collected · publishing snapshot", stage: "PUBLICATION",
              waitKind: "PUBLICATION", waitReason: "Finishing subscriber snapshot publication" };
            const updated = await tx.jobInstance.updateMany({
              where: { id: job.id, status: "CLAIMED", claimedByDeviceId: deviceId,
                leaseTokenHash: hashToken(leaseToken), leaseRevision: completionLeaseRevision },
              data: { status: "PUBLISHING",
                claimedAt: null, claimedByDeviceId: null, leaseUntil: null, leaseTokenHash: null, workId: null,
                completedAt: null, lastError: null, lastProgressAt: now, progress: waitingProgress,
                continuation: { driverPhase: "complete", result: result || {}, progress: waitingProgress },
                result: { ...(result || {}), completionSideEffect: pending } },
            });
            if (!updated.count) throw new JobLeaseError("JOB_LEASE_STALE", "Subscriber publication handoff fence was lost");
            await require("./subscriber-directory-maintenance-signal-service").signalSubscriberDirectoryMaintenance({
              db: tx, agencyId: job.agencyId, creatorId: job.creatorId, kind: "RECOVERY", reason: "COMPLETION_HANDOFF",
            });
            if (typeof tx.fanObservationReadLease?.deleteMany === "function") {
              await tx.fanObservationReadLease.deleteMany({ where: { jobId: job.id, deviceId, leaseRevision } });
            }
            return { job: { id: job.id, status: "PUBLISHING" }, sideEffect: pending, progress: waitingProgress };
          }, { reserved: true, profile: "JOB_CHUNK" });
        } catch (handoffError) {
          // A rejected handoff is still a real failure. Keep the successful
          // publication pages, but shorten only this exact reserved lease.
          error = handoffError;
        }
      }
      // Keep the reserved job reclaimable. Publication progress itself is
      // durable; shortening the lease avoids pinning a failed request for the
      // full 15-minute reservation window while still fencing this attempt.
      await phaseCommit(async (tx) => tx.jobInstance.updateMany({
        where: {
          id: job.id, status: "CLAIMED", claimedByDeviceId: deviceId, leaseTokenHash: hashToken(leaseToken),
          leaseRevision: completionLeaseRevision,
        },
        data: { leaseUntil: new Date(now.getTime() + MIN_LEASE_MS), lastError: clean(error?.message || error, 2000) || "subscriber_publication_failed" },
      }), { reserved: true }).catch(() => null);
      throw error;
    }

    const completionFence = {
      id: job.id, status: "CLAIMED", claimedByDeviceId: deviceId, leaseTokenHash: hashToken(leaseToken),
      leaseRevision: completionLeaseRevision,
    };
    const completed = await phaseCommit(async (tx) => {
      const updated = await tx.jobInstance.updateMany({ where: completionFence, data: completionData });
      if (!updated.count) throw new JobLeaseError("JOB_LEASE_STALE", "Subscriber completion reservation was lost");
      if (typeof tx.fanObservationReadLease?.deleteMany === "function") {
        await tx.fanObservationReadLease.deleteMany({
          where: { jobId: job.id, deviceId, leaseRevision },
        });
      }
      const scanRunId = clean(job.params?.scanRunId, 120);
      if (!scanRunId) throw new JobLeaseError("SUBSCRIBER_SCAN_RUN_MISSING", "Subscriber completion is missing scanRunId");
      const reconciledRun = await tx.subscriberScanRun.updateMany({
        where: {
          id: scanRunId,
          publicationStatus: "COMPLETE",
          status: { in: ["PUBLISHED", "SUPERSEDED"] },
        },
        data: { publicationJobReconciledAt: now, publicationLastError: null },
      });
      if (!reconciledRun.count) throw new JobLeaseError("SUBSCRIBER_PUBLICATION_RECONCILE_MISSING", "Published Subscriber run was not available for atomic job reconciliation");
      // Coverage and terminal job state share the same lease-fenced commit.
      await require("./creator-live-sync-service").completeRecovery(tx, job, true, { deferPlanningWake: true });
      return updated;
    }, { reserved: true, profile: "JOB_CHUNK" });
    if (!completed.count) throw new JobLeaseError("JOB_LEASE_STALE", "Subscriber completion fence was lost");
    return { job: { id: job.id, status: "DONE" }, sideEffect };
  }

  if (job.jobKey === "catchup_notifications_scan") {
    // Bounded HEAD catch-up pages are already atomically committed by /progress.
    // Do not keep the JobInstance CLAIMED while legacy compatibility/read-cache
    // projection runs: if that long response is lost, an expired lease can make
    // the same HEAD page appear to restart. First commit the durable terminal job
    // state + catch-up frontier in one short transaction, then project compatibility
    // through durable paged work after the job is DONE. Atomic notification facts remain
    // the source of truth; compatibility/cache work must never hold the scan lease.
    if (boundedNotificationCatchupCompletion(job, result)) {
      const fast = await phaseCommit(async (tx) => {
        // Page receipts and the job tuple share this commit boundary. A parallel
        // progress request cannot change the proof between verification and DONE.
        const frontierProof = await require("./notification-frontier-authority").completionProof(tx, job, result);
        const pageProof = frontierProof.verified && notificationScannerSuccessful(job, result)
          ? await notificationCommittedPageProof(tx, job, result)
          : { verified: false, reason: frontierProof.verified ? "scanner_report_partial" : frontierProof.reason };
        const successful = pageProof.verified === true;
        const attempts = Number(job.attempts || 0) + (successful ? 0 : 1);
        // Provider traversal has already ended. Re-reading every page cannot
        // repair an invalid captured fact or a missing receipt. Preserve this
        // finite partial result; a separate explicit repair is a new command.
        const terminal = !successful;
        const retryAt = null;
        const status = successful ? "DONE" : "FAILED";
        const failureData = {
          status, attempts, completedAt: now,
          progress: { percent: 100, message: "Notification catch-up partial: saved facts retained; explicit retry required" },
          claimedAt: null, claimedByDeviceId: null, leaseUntil: null, leaseTokenHash: null, continuation: null, workId: null,
          result: { ...(result || {}), completionSideEffect: { verified: false, sourceTraversalComplete: frontierProof.verified } },
          lastError: "notification_scan_partial",
        };
        const updated = await tx.jobInstance.updateMany({ where: fenceWhere, data: successful ? completionData : failureData });
        if (!updated.count) throw new JobLeaseError("JOB_LEASE_STALE", "Job lease changed before bounded notification completion");
        const syncState = await completeNotificationSync({ db: tx, job, deviceId, result: result || {}, successful });
        if (!successful) await recordJobFailure({ db: tx, job, error: "notification_scan_partial", terminal, retryAfterAt: retryAt });
        await publishNotificationConsequences({ db: tx, job });
        return { status, retryAt, sideEffect: {
          type: "catchup_notifications", ok: successful, verified: successful, sourceTraversalComplete: frontierProof.verified,
          compatibilityDeferred: successful, pageProof, frontierProof, syncStateId: syncState?.id || null,
        } };
      });
      return { job: { id: job.id, status: fast.status, retryAt: fast.retryAt }, sideEffect: fast.sideEffect };
    }

    // Full scans share the durable consequence lane. Final canonical proof,
    // SyncState, retry/manual outcome and intent commit atomically; no full
    // receipt history traversal or automation execution inside this command.
    const completed = await phaseCommit(async (tx) => {
      const sideEffect = await applyJobResult({ db: tx, job, deviceId, userId, result: result || {} });
      const successful = sideEffect?.ok === true;
      const manualPartial = !successful && job.params?.manualNotificationScan === true
        && sideEffect?.sourceTraversalComplete === true;
      const attempts = Number(job.attempts || 0) + (successful || manualPartial ? 0 : 1);
      const terminal = !successful && !manualPartial;
      const retryAt = null;
      const status = successful || manualPartial ? "DONE" : "FAILED";
      const repairParams = object(job.params);
      const data = successful ? completionData : {
        status, attempts, params: repairParams, completedAt: now,
        claimedAt: null, claimedByDeviceId: null, leaseUntil: null, leaseTokenHash: null,
        continuation: null, workId: null,
        progress: sideEffect?.sourceTraversalComplete
          ? { percent: 100, message: "Notification history partial: rejected facts retained; explicit retry required" }
          : { ...object(job.progress), message: "Notification history incomplete: completion proof rejected; explicit retry required" },
        lastError: "notification_scan_partial",
      };
      data.result = { ...(result || {}), completionSideEffect: sideEffect };
      const updated = await tx.jobInstance.updateMany({ where: fenceWhere, data });
      if (!updated.count) throw new JobLeaseError("JOB_LEASE_STALE", "Notification completion fence was lost");
      if (!successful && !manualPartial) await recordJobFailure({ db: tx, job,
        error: "notification_scan_partial", terminal, retryAfterAt: retryAt });
      return { job: { id: job.id, status, retryAt }, sideEffect };
    });
    if (completed.sideEffect?.ok) await maybeAdvanceCreatorAnalyticsInitialSync(job, completed.sideEffect);
    return completed;
  }

  if (job.jobKey === "vault_unsorted_scan") {
    const completed = await phaseCommit(async (tx) => {
      if (!verifiedVaultTraversal(job)) return require("./vault-page-authority").failStaging(tx, job, now);
      const descriptor = leaseDriverContinuation(job.continuation);
      if (descriptor.driverPhase !== "complete" || !descriptor.result)
        throw new JobLeaseError("VAULT_COMPLETION_REQUIRED", "Vault must reach the final committed page first", 409);
      if (job.params?.mode === "full") {
        const pages = require("./vault-page-authority");
        const proof = await pages.verifyStaging(tx, job, descriptor.result);
        if (!proof.valid) return pages.failStaging(tx, job, now);
        job = { ...job, vaultStageProof: proof };
      }
      completionData.progress = job.progress;
      const updated = await tx.jobInstance.updateMany({ where: fenceWhere, data: completionData });
      if (!updated.count) throw new JobLeaseError("JOB_LEASE_STALE", "Job lease changed before completion");
      const sideEffect = await applyJobResult({ db: tx, job, deviceId, userId, result: result || {} });
      return { job: { id: job.id, status: "DONE" }, sideEffect };
    }, { reserved: false, profile: "JOB_COMPLETION" });
    // Dialog history is realtime-first. Completing the daily media catalog must
    // not automatically start a creator-wide dialog discovery anymore. A dialog
    // recovery plan is scheduled only by the long-offline coverage detector or
    // by an explicit operator action.
    require("./vault-page-authority").assertPublishedState(completed);
    return completed;
  }

  const completed = await phaseCommit(async (tx) => {
    try {
      await assertExecutionAccessFence({
        db: tx, userId, agencyId: job.agencyId, memberId: job.leaseMemberId,
        accessEpoch: job.leaseAccessEpoch, creatorId: job.creatorId, lock: true,
      });
    } catch (error) {
      if (error instanceof ExecutionAccessFenceError) throw new JobLeaseError(error.code, error.message, error.status);
      throw error;
    }
    const reserved = await tx.jobInstance.updateMany({
      where: fenceWhere,
      data: { leaseRevision: { increment: 1 }, leaseUntil: new Date(now.getTime() + MAX_LEASE_MS), lastProgressAt: now },
    });
    if (!reserved.count) throw new JobLeaseError("JOB_LEASE_STALE", "Job lease changed before completion reservation");
    const sideEffect = await applyJobResult({ db: tx, job, deviceId, userId, result: result || {} });
    // Acknowledging a traversal and proving its coverage are separate decisions.
    // Only projections derived here, under this lease, may decide its outcome.
    if (require("./discovery-coverage").isDiscovery(job)) {
      Object.assign(completionData, require("./discovery-coverage").completionFields(result, sideEffect.discoveryOutcome));
    } else if (job.jobKey === "fan_data_point_refresh") {
      const { jobStatus, jobError, pointResult, pointCompletedAt } = sideEffect;
      const c = pointResult.coverage;
      const message = [`Fan data ${c.status}: ${c.confirmed}/${c.requested} confirmed`,
        `${c.unavailable} unavailable`, `${c.failed} failed`, ...(c.retryAt ? [`retry ${c.retryAt}`] : [])].join(", ");
      Object.assign(completionData, {
        status: jobStatus, result: pointResult, lastError: jobError || null,
        lastProgressAt: pointCompletedAt || now, completedAt: pointCompletedAt || now,
        progress: { percent: jobStatus === "DONE" ? 100 : 99, message },
      });
    }
    const updated = await tx.jobInstance.updateMany({
      where: {
        id: job.id, status: "CLAIMED", claimedByDeviceId: deviceId, leaseTokenHash: hashToken(leaseToken),
        leaseRevision: leaseRevision + 1,
      },
      data: completionData,
    });
    if (!updated.count) throw new JobLeaseError("JOB_LEASE_STALE", "Job completion reservation was lost");
    return sideEffect;
  }, { reserved: false, profile: "JOB_COMPLETION" });
  await maybeAdvanceCreatorAnalyticsInitialSync(job, completed);
  return { job: { id: job.id, status: completionData.status }, sideEffect: completed };
}
async function failJob({ jobId, userId, deviceId, leaseToken, leaseRevision, workId, error, result, retryable = true, expectedContinuation }) {
  const outcome = await leaseCommit({ jobId, userId, deviceId, leaseToken, leaseRevision }, async (tx, { job, now }) => {
  if (leaseDriverContinuation(job.continuation).driverPhase === "complete") {
    // Provider work is already durably accepted. A late provider/network error
    // may not discard that result or spend its collection retry budget.
    return { staleFailure: true, completionRequired: true, id: job.id, status: job.status,
      continuation: job.continuation, progress: job.progress };
  }
  if ((job.jobKey === "vault_unsorted_scan" && job.params?.vaultTraversalAuthorityVersion === 2 && expectedContinuation === undefined)
      || (expectedContinuation !== undefined && !isDeepStrictEqual(leaseDriverContinuation(job.continuation), leaseDriverContinuation(expectedContinuation)))) {
    return { staleFailure: true, id: job.id, status: job.status, continuation: job.continuation };
  }
  const errorText = clean(error, 2000) || "unknown error";
  const attempts = job.attempts + 1;
  const interrupted = job.params?.relationshipRecheckVersion === 1
    && await require("./fan-relationship-recheck").interruptRelationshipRead(tx, job, now);
  const terminal = interrupted || retryable === false || attempts >= MAX_ATTEMPTS;
  const data = terminal ? {
    status: "FAILED", attempts, lastError: errorText, result: result || null, completedAt: now, claimedAt: null,
    claimedByDeviceId: null, leaseUntil: null, leaseTokenHash: null, workId: clean(workId, 200) || job.workId,
  } : {
    status: "SCHEDULED", attempts, lastError: errorText, result: result || null,
    nextRunAt: new Date(now.getTime() + failedJobRetryDelay(job, result, attempts)), claimedAt: null,
    claimedByDeviceId: null, leaseUntil: null, leaseTokenHash: null, workId: null,
  };
    const updated = await tx.jobInstance.updateMany({
      where: { id: job.id, status: "CLAIMED", claimedByDeviceId: deviceId, leaseTokenHash: hashToken(leaseToken), leaseRevision },
      data,
    });
    if (!updated.count) throw new JobLeaseError("JOB_LEASE_STALE", "Job lease changed before failure report");
    if (typeof tx.fanObservationReadLease?.deleteMany === "function") {
      await tx.fanObservationReadLease.deleteMany({
        where: { jobId: job.id, deviceId, leaseRevision },
      });
    }
    const failureSideEffect = await recordJobFailure({ db: tx, job, error: errorText, terminal, retryAfterAt: terminal ? null : data.nextRunAt });
    return { job, terminal, data, errorText, failureSideEffect };
  }, { allowExpired: true, profile: "JOB_COMPLETION" });
  if (outcome.staleFailure === true) return outcome;
  const { job, terminal, data, errorText, failureSideEffect } = outcome;

  // The bounded final subscriber page may be fully committed even when the
  // worker reports failure (for example a lost final response). The transaction
  // above records only a recovery marker; perform durable publication on the
  // root client so its phases cannot collapse into the failJob transaction.
  if (job.jobKey === "subscriber_directory_scan" && failureSideEffect?.publicationRecoveryPending === true) {
    await recordJobFailure({ db: prisma, job, error: errorText, terminal, retryAfterAt: terminal ? null : data.nextRunAt });
  }
  return { id: job.id, status: terminal ? "FAILED" : "SCHEDULED", terminal, retryAt: terminal ? null : data.nextRunAt };
}

async function releaseJob({ jobId, userId, deviceId, leaseToken, leaseRevision, workId, reason, runAfterMs = 30_000 }) {
  return leaseCommit({ jobId, userId, deviceId, leaseToken, leaseRevision }, async (tx, { job, now }) => {
  const delay = Math.max(1_000, Math.min(15 * 60_000, Math.floor(Number(runAfterMs) || 30_000)));
    // A release before the read grant keeps this job's reservation. After
    // grant the next provider read needs a fresh, backoff-limited job.
    const interrupted = job.params?.relationshipRecheckVersion === 1
      && leaseDriverContinuation(job.continuation).driverPhase !== "complete"
      && await require("./fan-relationship-recheck").interruptRelationshipRead(tx, job, now);
    const updated = await tx.jobInstance.updateMany({
      where: {
        id: job.id,
        status: "CLAIMED",
        claimedByDeviceId: deviceId,
        leaseTokenHash: hashToken(leaseToken),
        leaseRevision,
      },
      data: {
        ...(interrupted ? {
          status: "FAILED", completedAt: now, lastError: "FAN_RELATIONSHIP_READ_INTERRUPTED",
        } : {
          status: "SCHEDULED",
          nextRunAt: new Date(now.getTime() + delay),
          // A cooperative lease release is not a failed attempt. Keep the reason
          // in bounded progress diagnostics, never as a fake retry failure.
          lastError: null,
          progress: {
            ...object(job.progress),
            waitKind: waitKind(reason),
            waitReason: clean(reason, 500) || "worker released lease",
            waitingSince: now.toISOString(),
            retryAt: new Date(now.getTime() + delay).toISOString(),
          },
        }),
        claimedAt: null,
        claimedByDeviceId: null,
        leaseUntil: null,
        leaseTokenHash: null,
        workId: clean(workId, 200) || job.workId,
      },
    });
    if (!updated.count) throw new JobLeaseError("JOB_LEASE_STALE", "Job lease changed before release");
    if (typeof tx.fanObservationReadLease?.deleteMany === "function") {
      await tx.fanObservationReadLease.deleteMany({
        where: { jobId: job.id, deviceId, leaseRevision },
      });
    }
    if (interrupted) {
      await recordJobFailure({ db: tx, job, error: "FAN_RELATIONSHIP_READ_INTERRUPTED", terminal: true, retryAfterAt: null });
      return { id: job.id, status: "FAILED", retryAt: null, attempts: job.attempts };
    }
  return { id: job.id, status: "SCHEDULED", retryAt: new Date(now.getTime() + delay), attempts: job.attempts };
  }, { allowExpired: true, profile: "JOB_COMPLETION" });
}
module.exports = {
  JobLeaseError,
  claimJob,
  renewLease,
  acquireJobFanObservationReadLease,
  releaseJobObservationReadLease,
  issueFanObservationToken,
  progressJob,
  completeJob,
  failJob,
  releaseJob,
  campaignDirectoryDiscoveryJob,
  CAMPAIGN_DIRECTORY_DISCOVERY_MAX_ACTIVE_CLAIMS,
  CAMPAIGN_DIRECTORY_DISCOVERY_MAX_NON_RECURRING_ACTIVE_CLAIMS,
  FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS,
  FAN_DATA_REFRESH_MAX_ACTIVE_CLAIMS_PER_CREATOR,
  fanDataRefreshClaimAvailable,
  sweepExpiredLeases,
  expireObservedLease,
  normalizeLeaseContinuation,
  dialogDiscoveryClaimConstraint,
  claimCandidateWhere,
};
