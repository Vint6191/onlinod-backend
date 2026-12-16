"use strict";

const express = require("express");
const { z } = require("zod");
const prisma = require("../prisma");
const { requireAuthDevice } = require("../middleware/auth");
const { CampaignTraversalError } = require("../services/campaign-traversal-authority-service");
const {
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
} = require("../services/job-lease-service");

const { FinancialReceiptError } = require("../services/financial-receipt-authority");
const { FanDataObservationBoundaryError } = require("../services/fan-data-authority-service");
const { emitRuntimeDiagnostic, diagnosticError } = require("../services/runtime-diagnostic-log");
const router = express.Router();

const JOB_SERVER_CAPABILITIES = Object.freeze({
  vaultTraversalAuthorityV2: true,
  creatorEventDrivenSyncV2: true,
  campaignCausalObservationV1: true,
  campaignServerFanRefreshV1: true,
  campaignResumablePaginationV1: true,
  campaignFreshnessCoverageV1: true,
  campaignOrderIndependentTraversalV1: true,
  campaignSegmentedFairTraversalV1: true,
  campaignFrontierSchedulingV1: true,
  campaignDirectoryReuseV1: true,
  campaignBoundedTraversalV1: true,
  campaignTraversalAuthorityV1: true,
  campaignFairPagesV1: true,
  campaignSourceValidationV1: true,
  financialWindowReceiptsV1: true,
  financialMoneyResolutionV1: true,
  financialTraversalV2: true,
  billingFinancialRecoveryV1: true,
});

router.use((req, res, next) => {
  const suppliedDeviceId = req.body && typeof req.body === "object" ? req.body.deviceId : null;
  if (suppliedDeviceId === undefined || suppliedDeviceId === null) return next();
  try {
    requireAuthDevice(req, suppliedDeviceId, {
      requiredCode: "JOB_DEVICE_BOUND_TOKEN_REQUIRED",
      mismatchCode: "JOB_DEVICE_IDENTITY_MISMATCH",
    });
    return next();
  } catch (error) {
    return res.status(Number(error.status) || 403).json({ ok: false, code: error.code || "JOB_DEVICE_FORBIDDEN", error: error.message || "Job device identity mismatch" });
  }
});

function actorUserId(req) {
  return req.auth?.userId || req.user?.id || null;
}

function actorAgencyId(req) {
  return req.auth?.agencyId || req.user?.activeAgencyId || req.query?.agencyId || null;
}

function validationError(res, error) {
  return res.status(400).json({
    ok: false,
    code: "VALIDATION_ERROR",
    error: error.issues?.[0]?.message || "Validation error",
  });
}

function observeLeaseRejection(res, error) {
  const req = res.req;
  const operation = req?.route?.path || "job-operation";
  const deviceId = req?.auth?.deviceId || req?.body?.deviceId || null;
  const jobId = req?.params?.id || null;
  emitRuntimeDiagnostic("readonly request rejected", `${operation}:${jobId || deviceId}:${error.code}`, {
    operation, jobId, deviceId, agencyId: req?.auth?.agencyId || null,
    traceId: req?.traceId || null, startupTraceId: req?.startupTraceId || null,
    status: error.status || 409, error: diagnosticError(error), retryable: error.retryable === true,
  });
}

function leaseError(res, error) {
  // A rejected canonical observation is a typed client/domain failure, never an
  // opaque retryable 500. Do not expose profile values or authority digests.
  if (error instanceof FanDataObservationBoundaryError) {
    observeLeaseRejection(res, error);
    return res.status(error.status).json({ ok: false, code: error.code, error: error.message, retryable: false });
  }
  if (error instanceof JobLeaseError || error instanceof CampaignTraversalError || error instanceof FinancialReceiptError || (error?.status===409 && /^(NOTIFICATION_FRONTIER_|VAULT_)/.test(String(error?.code || "")))) {
    observeLeaseRejection(res, error);
    if (error.retryAfterMs) res.set("Retry-After", String(Math.max(1, Math.ceil(error.retryAfterMs / 1000))));
    return res.status(error.status || 409).json({
      ok: false,
      code: error.code,
      error: error.message,
      ...(error.retryAfterMs ? { retryAfterMs: error.retryAfterMs } : {}),
      ...(error.code === "JOB_PUBLICATION_DEFERRED" && error.retryAt ? { retryAt: error.retryAt } : {}),
      // Domain retry policy is independent of whether a retry delay was supplied.
      ...(typeof error.retryable === "boolean" || error.retryAfterMs ? { retryable: error.retryable === true } : {}),
    });
  }
  throw error;
}


const deviceSchema = z.string().min(1).max(200);
const tokenSchema = z.string().min(20).max(500);
const workIdSchema = z.string().min(1).max(200).optional().nullable();
const leaseRevisionSchema = z.number().int().positive();
const progressSchema = z.object({
  percent: z.number().finite().min(0).max(100).optional(),
  current: z.number().finite().min(0).optional(),
  total: z.number().finite().min(0).optional(),
  message: z.string().max(500).optional(),
}).passthrough().optional().nullable();

const claimSchema = z.object({
  deviceId: deviceSchema,
  leaseMs: z.number().int().min(30_000).max(15 * 60_000).optional(),
  jobKeys: z.array(z.string().min(1).max(120)).min(1).max(100),
  excludedCreatorIds: z.array(z.string().min(1).max(200)).max(1_000).optional(),
  // The generic read worker also executes creator-wide dialog discovery, while
  // per-dialog history is leased by DialogHistoryBatchRunner. This flag lets a
  // Desktop request the shared job key without accidentally claiming legacy
  // per-dialog jobs that belong to the batch pipeline.
  dialogDiscoveryOnly: z.boolean().optional(),
  capabilities: z.object({
    vaultTraversalAuthorityV1: z.boolean().optional().default(false),
    vaultTraversalAuthorityV2: z.boolean().optional().default(false),
    dialogTargetedReconciliationV1: z.boolean().optional().default(false),
    legacyStorageRetirementV1: z.boolean().optional().default(false),
    campaignCausalObservationV1: z.boolean().optional().default(false),
    campaignServerFanRefreshV1: z.boolean().optional().default(false),
    campaignResumablePaginationV1: z.boolean().optional().default(false),
    campaignFreshnessCoverageV1: z.boolean().optional().default(false),
    campaignOrderIndependentTraversalV1: z.boolean().optional().default(false),
    campaignSegmentedFairTraversalV1: z.boolean().optional().default(false),
    campaignFrontierSchedulingV1: z.boolean().optional().default(false),
    campaignDirectoryReuseV1: z.boolean().optional().default(false),
    campaignBoundedTraversalV1: z.boolean().optional().default(false),
    campaignTraversalAuthorityV1: z.boolean().optional().default(false),
    campaignFairPagesV1: z.boolean().optional().default(false),
    campaignSourceValidationV1: z.boolean().optional().default(false),
    financialWindowReceiptsV1: z.boolean().optional().default(false),
    financialMoneyResolutionV1: z.boolean().optional().default(false),
    financialTraversalV2: z.boolean().optional().default(false),
    billingFinancialRecoveryV1: z.boolean().optional().default(false),
  }).passthrough().optional().default({}),
});

const leaseMutationSchema = z.object({
  vaultTraversalAuthorityV1: z.boolean().optional(),
  vaultTraversalAuthorityV2: z.boolean().optional(),
  deviceId: deviceSchema,
  leaseToken: tokenSchema,
  leaseRevision: leaseRevisionSchema,
  leaseMs: z.number().int().min(30_000).max(15 * 60_000).optional(),
  workId: workIdSchema,
  progress: progressSchema,
  continuation: z.unknown().optional(),
  chunkResult: z.unknown().optional(),
  expectedContinuation: z.unknown().optional(),
  subscriptionOutcomeVersion: z.literal(1).optional(),
});


const observationTokenSchema = z.object({
  deviceId: deviceSchema,
  leaseToken: tokenSchema,
  leaseRevision: leaseRevisionSchema,
  purpose: z.string().min(1).max(120),
  subjects: z.array(z.string().min(1).max(180)).min(1).max(500),
  readLeaseToken: tokenSchema.optional().nullable(),
});

const observationReadLeaseAcquireSchema = z.object({
  deviceId: deviceSchema,
  leaseToken: tokenSchema,
  leaseRevision: leaseRevisionSchema,
  purpose: z.string().min(1).max(120),
  requestId: z.string().min(16).max(200),
  fanDataBatch: z.object({ startIndex: z.number().int().min(0).max(500), fanIds: z.array(z.string().min(1).max(180)).min(1).max(20) }).optional(),
  campaignPage: z.object({ externalCampaignId: z.string().min(1).max(220),
    pageNumber: z.number().int().min(1).max(2147483647), sourceOffset: z.number().int().min(0).max(2147483647) }).optional(),
});

const observationReadLeaseReleaseSchema = z.object({
  deviceId: deviceSchema,
  leaseToken: tokenSchema,
  leaseRevision: leaseRevisionSchema,
  readLeaseToken: tokenSchema,
});

const completeSchema = z.object({
  deviceId: deviceSchema,
  leaseToken: tokenSchema,
  leaseRevision: leaseRevisionSchema,
  workId: workIdSchema,
  progress: progressSchema,
  result: z.unknown().optional(),
});


const releaseSchema = z.object({
  deviceId: deviceSchema,
  leaseToken: tokenSchema,
  leaseRevision: leaseRevisionSchema,
  workId: workIdSchema,
  reason: z.string().min(1).max(2000),
  runAfterMs: z.number().int().min(1_000).max(15 * 60_000).optional(),
});

const failSchema = z.object({
  deviceId: deviceSchema,
  leaseToken: tokenSchema,
  leaseRevision: leaseRevisionSchema,
  workId: workIdSchema,
  error: z.string().min(1).max(2000),
  result: z.unknown().optional(),
  expectedContinuation: z.unknown().optional(),
  retryable: z.boolean().optional(),
});

router.post("/claim", async (req, res, next) => {
  try {
    const input = claimSchema.parse(req.body);
    if (!input.capabilities?.legacyStorageRetirementV1) return res.status(426).json({ok:false,code:"DESKTOP_PHASE7_UPDATE_REQUIRED"});
    const claimed = await claimJob({
      userId: actorUserId(req),
      deviceId: input.deviceId,
      leaseMs: input.leaseMs,
      jobKeys: input.jobKeys,
      excludedCreatorIds: input.excludedCreatorIds,
      dialogDiscoveryOnly: input.dialogDiscoveryOnly === true,
      capabilities: input.capabilities,
    });
    emitRuntimeDiagnostic("readonly claim result", `${input.deviceId}:${claimed.reason || "unknown"}`, {
      deviceId: input.deviceId, traceId: req.traceId, startupTraceId: req.startupTraceId,
      reason: claimed.reason || null, jobId: claimed.job?.id || null, jobKey: claimed.job?.jobKey || null,
      creatorId: claimed.job?.creatorId || null, agencyId: claimed.job?.agencyId || req.auth?.agencyId || null,
      leaseUntil: claimed.job?.leaseUntil || null, requestedJobKeys: input.jobKeys.length,
      excludedCreators: input.excludedCreatorIds?.length || 0,
    }, { level: "info" });
    return res.json({ ok: true, ...claimed, serverCapabilities: { ...JOB_SERVER_CAPABILITIES, legacyStorageRetirementV1: true } });
  } catch (error) {
    if (error instanceof z.ZodError) return validationError(res, error);
    try { return leaseError(res, error); } catch (unhandled) { return next(unhandled); }
  }
});

router.post("/:id/lease/renew", async (req, res, next) => {
  try {
    const input = leaseMutationSchema.parse(req.body);
    const lease = await renewLease({
      vaultTraversalAuthorityV1: input.vaultTraversalAuthorityV1,
      vaultTraversalAuthorityV2: input.vaultTraversalAuthorityV2,
      jobId: req.params.id,
      userId: actorUserId(req),
      deviceId: input.deviceId,
      leaseToken: input.leaseToken,
      leaseRevision: input.leaseRevision,
      leaseMs: input.leaseMs,
      workId: input.workId,
      progress: input.progress,
      continuation: input.continuation,
    });
    return res.json({ ok: true, lease });
  } catch (error) {
    if (error instanceof z.ZodError) return validationError(res, error);
    try { return leaseError(res, error); } catch (unhandled) { return next(unhandled); }
  }
});


router.post("/:id/observation-read-lease/acquire", async (req, res, next) => {
  try {
    const input = observationReadLeaseAcquireSchema.parse(req.body);
    const lease = await acquireJobFanObservationReadLease({
      jobId: req.params.id,
      userId: actorUserId(req),
      deviceId: input.deviceId,
      leaseToken: input.leaseToken,
      leaseRevision: input.leaseRevision,
      purpose: input.purpose,
      requestId: input.requestId,
      campaignPage: input.campaignPage,
      fanDataBatch: input.fanDataBatch,
    });
    return res.json({ ok: true, ...lease });
  } catch (error) {
    if (error instanceof z.ZodError) return validationError(res, error);
    try { return leaseError(res, error); } catch (unhandled) { return next(unhandled); }
  }
});

router.post("/:id/observation-read-lease/release", async (req, res, next) => {
  try {
    const input = observationReadLeaseReleaseSchema.parse(req.body);
    const released = await releaseJobObservationReadLease({
      jobId: req.params.id,
      userId: actorUserId(req),
      deviceId: input.deviceId,
      leaseToken: input.leaseToken,
      leaseRevision: input.leaseRevision,
      readLeaseToken: input.readLeaseToken,
    });
    return res.json({ ok: true, ...released });
  } catch (error) {
    if (error instanceof z.ZodError) return validationError(res, error);
    try { return leaseError(res, error); } catch (unhandled) { return next(unhandled); }
  }
});

router.post("/:id/observation-token", async (req, res, next) => {
  try {
    const input = observationTokenSchema.parse(req.body);
    const issued = await issueFanObservationToken({
      jobId: req.params.id,
      userId: actorUserId(req),
      deviceId: input.deviceId,
      leaseToken: input.leaseToken,
      leaseRevision: input.leaseRevision,
      purpose: input.purpose,
      subjects: input.subjects,
      readLeaseToken: input.readLeaseToken || null,
    });
    return res.json({ ok: true, token: issued.token, observedAt: issued.observedAt });
  } catch (error) {
    if (error instanceof z.ZodError) return validationError(res, error);
    try { return leaseError(res, error); } catch (unhandled) { return next(unhandled); }
  }
});

let handleJobProgress;
router.post("/:id/progress", handleJobProgress = async (req, res, next) => {
  try {
    const input = leaseMutationSchema.parse(req.body);
    if (req.route?.path === "/:id/progress-subscriptions-v1" && (input.subscriptionOutcomeVersion !== 1
      || input.chunkResult?.subscriptionOutcomeVersion !== 1
      || input.chunkResult?.kind !== "notification_facts_page_all")) {
      return res.status(426).json({ ok: false, code: "SUBSCRIPTION_OUTCOME_PROTOCOL_REQUIRED" });
    }
    const lease = await progressJob({
      jobId: req.params.id,
      userId: actorUserId(req),
      deviceId: input.deviceId,
      leaseToken: input.leaseToken,
      leaseRevision: input.leaseRevision,
      leaseMs: input.leaseMs,
      workId: input.workId,
      progress: input.progress,
      continuation: input.continuation,
      chunkResult: input.chunkResult,
      expectedContinuation: input.expectedContinuation,
    });
    return res.json({ ok: true, lease });
  } catch (error) {
    if (error instanceof z.ZodError) return validationError(res, error);
    try { return leaseError(res, error); } catch (unhandled) { return next(unhandled); }
  }
});

router.post("/:id/progress-subscriptions-v1", handleJobProgress);

router.post("/:id/complete", async (req, res, next) => {
  try {
    const input = completeSchema.parse(req.body);
    const completed = await completeJob({
      jobId: req.params.id,
      userId: actorUserId(req),
      deviceId: input.deviceId,
      leaseToken: input.leaseToken,
      leaseRevision: input.leaseRevision,
      workId: input.workId,
      result: input.result,
      progress: input.progress,
    });
    return res.json({ ok: true, ...completed });
  } catch (error) {
    if (error instanceof z.ZodError) return validationError(res, error);
    try { return leaseError(res, error); } catch (unhandled) { return next(unhandled); }
  }
});

router.post("/:id/release", async (req, res, next) => {
  try {
    const input = releaseSchema.parse(req.body);
    const released = await releaseJob({
      jobId: req.params.id,
      userId: actorUserId(req),
      ...input,
    });
    return res.json({ ok: true, job: released });
  } catch (error) {
    if (error instanceof z.ZodError) return validationError(res, error);
    try { return leaseError(res, error); } catch (unhandled) { return next(unhandled); }
  }
});

router.post("/:id/fail", async (req, res, next) => {
  try {
    const input = failSchema.parse(req.body);
    const failed = await failJob({
      jobId: req.params.id,
      userId: actorUserId(req),
      deviceId: input.deviceId,
      leaseToken: input.leaseToken,
      leaseRevision: input.leaseRevision,
      workId: input.workId,
      error: input.error,
      result: input.result,
      retryable: input.retryable,
      expectedContinuation: input.expectedContinuation,
    });
    return res.json({ ok: true, job: failed });
  } catch (error) {
    if (error instanceof z.ZodError) return validationError(res, error);
    try { return leaseError(res, error); } catch (unhandled) { return next(unhandled); }
  }
});

// Compatibility endpoint for clients transitioning from the old report route.
// It is intentionally fenced: deviceId alone is no longer sufficient.
router.post("/:id/report", async (req, res, next) => {
  try {
    const body = req.body || {};
    if (body.ok === false) {
      const input = failSchema.parse({
        deviceId: body.deviceId,
        leaseToken: body.leaseToken,
        leaseRevision: body.leaseRevision,
        workId: body.workId,
        error: body.error || "unknown error",
        result: body.result,
        retryable: body.retryable,
      });
      const failed = await failJob({
        jobId: req.params.id,
        userId: actorUserId(req),
        ...input,
      });
      return res.json({ ok: true, job: failed, compatibility: true });
    }

    const input = completeSchema.parse({
      deviceId: body.deviceId,
      leaseToken: body.leaseToken,
      leaseRevision: body.leaseRevision,
      workId: body.workId,
      progress: body.progress,
      result: body.result,
    });
    const completed = await completeJob({
      jobId: req.params.id,
      userId: actorUserId(req),
      ...input,
    });
    return res.json({ ok: true, ...completed, compatibility: true });
  } catch (error) {
    if (error instanceof z.ZodError) return validationError(res, error);
    try { return leaseError(res, error); } catch (unhandled) { return next(unhandled); }
  }
});

router.get("/pending", async (req, res, next) => {
  try {
    const agencyId = actorAgencyId(req);
    if (!agencyId) {
      return res.status(400).json({ ok: false, code: "AGENCY_REQUIRED", error: "Agency is required" });
    }

    const status = String(req.query.status || "").trim().toUpperCase();
    const allowedStatuses = new Set(["SCHEDULED", "PUBLISHING", "CLAIMED", "DONE", "FAILED", "CANCELLED"]);
    const limit = Math.max(1, Math.min(500, Number(req.query.limit) || 100));
    const jobs = await prisma.jobInstance.findMany({
      where: {
        agencyId,
        ...(allowedStatuses.has(status) ? { status } : { status: { in: ["SCHEDULED", "PUBLISHING", "CLAIMED", "FAILED"] } }),
      },
      orderBy: [{ status: "asc" }, { priority: "desc" }, { nextRunAt: "asc" }],
      take: limit,
      select: {
        id: true,
        idempotencyKey: true,
        jobKey: true,
        scope: true,
        creatorId: true,
        agencyId: true,
        status: true,
        priority: true,
        attempts: true,
        params: true,
        workId: true,
        continuation: true,
        progress: true,
        lastProgressAt: true,
        claimedAt: true,
        claimedByDeviceId: true,
        leaseUntil: true,
        leaseRevision: true,
        nextRunAt: true,
        startedAt: true,
        completedAt: true,
        lastError: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    return res.json({ ok: true, jobs });
  } catch (error) {
    return next(error);
  }
});

module.exports = router;
