"use strict";
const relation = require("./unfollow-relationship-recovery");
const { safeRetryGuard, retryConflict } = require("./automation-safe-retry");
const followBackTarget = require("./follow-back-target-service");
const { likeProjectionWhere, likeSnapshotWhere } = require("./like-decision");
const { observeCandidateClaim, lockPreviousOwner, claimIdentityWhere, CandidateClaimConflict } = require("./automation-candidate-claim");
const { followCandidateOwnerWhere } = require("./follow-automation-ownership");
const { preserveBumpPotentialEffect, ensureBumpPotentialEffect, resolveBumpPotentialEffect, projectBumpPotentialEffects, cleanupBumpPotentialEffects } = require("./bump-potential-effect-service");
const { lockSfsDeliveryMutation, lockSfsScope } = require("./sfs-mutation-authority-service");
async function lockCleanupMutation(db, delivery) {
  if (delivery?.moduleKey === "bumps") return lockSfsScope(db, delivery);
  return lockSfsDeliveryMutation(db, delivery);
}

const crypto = require("node:crypto");
const { runDbTransaction } = require("./db-transaction-service");
const { readBillingExecutionAccess } = require("./billing-execution-access-service");
const { lockBillingWriteAdmission, assertBillingWriteAdmission, billingActionClaimWhere, isBillingAdmissionError } = require("./billing-write-admission-service");
const prisma = require("../prisma");
const { canUsePermission, isOwner, normalizeAssignedCreators } = require("./team-access-control");
const { requireCreatorAccess, allowedCreatorScope } = require("../middleware/automation-permissions");
const { assertExecutionAccessFence, ExecutionAccessFenceError } = require("./execution-access-fence-service");
const automationControlService = require("./automation-control-service");
const { assertAutomationEnabled, getAutomationControlSnapshot } = automationControlService;
const normalizeFollowBackSettings = automationControlService.normalizeFollowBackSettings || ((value) => value || {});
const { lockAutomationWriteCommitFence } = require("./automation-write-commit-fence-service");
const { buildAutomationEffectTimeEvidence, sanitizeAutomationSettlementResult } = require("./automation-effect-time-service");
const { validateFollowBackDeliveryCurrent, assertFanCurrentFieldFence } = require("./fan-current-consumer-service");
const { scheduleFanDataPointRefresh } = require("./fan-data-authority-service");
const { createActionFanObservationToken } = require("./fan-observation-token-service");
const {
  FanObservationReadLeaseError,
  FAN_OBSERVATION_READ_LEASE_TTL_MS,
  acquireFanObservationReadLease,
  completeDeliveryFanObservationReadLease,
  releaseDeliveryFanObservationReadLease,
} = require("./fan-observation-read-lease-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { isOnlineBumpSend, commitOnlineBumpWrite } = require("./bump-write-window-service");
const { isMessageDelivery, preserveMessageSettlement, mintActionMessageSettlement } = require("./automation-message-settlement-service");
const { isCommentDelivery, preserveCommentSettlement, mintActionCommentSettlement } = require("./automation-comment-settlement-service");
const { CREATOR_WRITE_LANE_STATUSES } = require("./automation-delivery-statuses");
const { MAX_RECONCILIATION_WAIT_MS, reconciliationStartedAt, reconciliationWindowExpired, deliveryRequiresReconciliation, unresolvedDeliveryWhere, deliveryOutcomeSnapshotWhere } = require("./automation-outcome-contract");
const { claimPacingRetryAt, preservePlannedWriteFloor } = require("./automation-pacing-service");
const { DAILY_QUOTA_PROTOCOL, followBudgetWait, readDailyQuota, reserveDailyQuota, releaseUnusedDailyQuota,
  findProvablyUnusedDailyQuotaGrants } = require("./automation-daily-quota-service");
const {
  FAILURE_CATEGORIES, SAFE_RETRY_CATEGORIES, normalizeFailureCategory, classifyAutomationFailure, automationActionWriteSemantics,
} = require("./automation-failure-taxonomy");
const {
  validateBumpDelivery,
  finalizeBumpSend,
  finalizeBumpDelete,
  finalizeBumpFailure,
  finalizeBumpTerminal,
  prepareBumpRetry,
} = require("./bump-service");
const {
  checkLikeDailyAdmission, validateLikeDelivery,
  likeContentTooOld,
  finalizeLikeSuccess,
  finalizeLikeFailure,
  finalizeLikeTerminal,
  prepareLikeRetry,
} = require("./likes-service");
const {
  validateFollowAutomationDelivery,
  finalizeFollowAutomationSuccess,
  finalizeFollowAutomationFailure,
  finalizeFollowAutomationTerminal,
  prepareFollowAutomationRetry,
} = require("./follow-automation-service");
const {
  validateSfsDelivery,
  finalizeSfsSuccess,
  finalizeSfsFailure,
  finalizeSfsTerminal,
  prepareSfsRetry,
} = require("./sfs-service");
const {
  SFS_MODULE_KEY,
  isSfsCleanupDelivery,
} = require("./sfs-constants");
const {
  FOLLOW_AUTOMATION_MODULE_KEY,
  UNFOLLOW_FAN_ACTION_TYPE,
  FOLLOW_FAN_ACTION_TYPE,
  isFollowRecoveryDelivery,
  mustPreserveRefollowSaga,
} = require("./follow-automation-constants");

const NORMAL_CLAIMABLE_STATUSES = ["QUEUED", "RETRY_SCHEDULED"];
const CLAIMABLE_STATUSES = [...NORMAL_CLAIMABLE_STATUSES, "RECONCILE_REQUIRED"];
const PRECOMMIT_EXECUTABLE_STATUSES = [...NORMAL_CLAIMABLE_STATUSES, "CLAIMED", "RUNNING"];
const LEASED_STATUSES = ["CLAIMED", "RUNNING", "COMMITTING"];
const TERMINAL_STATUSES = ["COMPLETED", "FAILED", "SKIPPED", "CANCELED"];
const DEFAULT_LEASE_MS = 3 * 60_000;
const MIN_LEASE_MS = 30_000;
const MAX_LEASE_MS = 10 * 60_000;

const ACTION_PROFILE_OBSERVATION_PURPOSE = "action_user_profile";
const PROFILE_OBSERVATION_ACTION_TYPES = new Set([
  "FOLLOW_BACK",
  UNFOLLOW_FAN_ACTION_TYPE,
  FOLLOW_FAN_ACTION_TYPE,
  "SFS_FOLLOW_TARGET",
  "SFS_UNFOLLOW_TARGET",
]);

class ActionDeliveryError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.name = "ActionDeliveryError";
    this.code = code;
    this.status = status;
  }
}

function object(value) { return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }

async function scheduleValidationFanRefresh(delivery, validation, trigger = "validation", db = prisma) {
  if (!delivery || validation?.refreshRequired !== true) return null;
  const fanIds = [...new Set((validation.refreshFanIds || [delivery.fanId || delivery.targetId])
    .map((value) => clean(value, 160)).filter(Boolean))].slice(0, 500);
  if (!fanIds.length) return null;
  try {
    return await scheduleFanDataPointRefresh({
      db,
      agencyId: delivery.agencyId,
      creatorId: delivery.creatorId,
      onlyFansUserIds: fanIds,
      reason: `${delivery.moduleKey || "fan"}_current_refresh_required`,
      priority: 90,
      params: {
        // Match planner coordinates. Likes and Bumps use the subscriber
        // snapshot, not the generation of an individual post or message.
        consumer: delivery.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY ? "follow_automation" : delivery.moduleKey || "automation",
        generation: ["likes", "bumps"].includes(delivery.moduleKey) ? null : delivery.generation,
        snapshotRunId: validation.snapshotRunId || delivery.payload?.snapshotRunId || null,
        trigger,
        ...(Array.isArray(validation.refreshFields) && validation.refreshFields.length
          ? { refreshFields: [...new Set(validation.refreshFields.map((value) => clean(value, 80)).filter(Boolean))] }
          : {}),
      },
    });
  } catch {
    // Admission remains fail-closed even if scheduling itself is temporarily unavailable.
    return null;
  }
}

function validationActionError(delivery, validation, fallbackCode, fallbackMessage) {
  const error = new ActionDeliveryError(validation?.code || fallbackCode, validation?.code || fallbackMessage);
  if (validation?.refreshRequired === true) error.fanRefresh = { delivery, validation };
  if (validation?.terminal === false) {
    error.retryable = true;
    error.retryAt = validation?.retryAt || null;
  }
  return error;
}

function clean(value, max = 1000) { const text = String(value ?? "").trim(); return text ? text.slice(0, max) : null; }
function hashToken(token) { return crypto.createHash("sha256").update(String(token)).digest("hex"); }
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
function retryDelayMs(attempt, failureCode, retryAfterMs) {
  const explicit = Number(retryAfterMs);
  if (Number.isFinite(explicit) && explicit > 0) return Math.max(5_000, Math.min(24 * 60 * 60_000, Math.floor(explicit)));
  if (failureCode === "rate_limited") return Math.min(60 * 60_000, 60_000 * Math.max(1, attempt) ** 2);
  return Math.min(30 * 60_000, 30_000 * Math.max(1, attempt));
}
function validDate(value, fallback = null) {
  if (value === null || value === undefined || value === "") return fallback;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed : fallback;
}

function deliveryPacingSettings(delivery, control) {
  return control.modules[delivery.moduleKey]?.settings || {
    minimumIntervalMs: control.workspace.settings.globalWriteMinIntervalMs,
    maximumIntervalMs: control.workspace.settings.globalWriteMaxIntervalMs,
    randomJitter: control.workspace.settings.randomJitter,
  };
}


async function assertDeliveryControl(delivery, { allowRunningUnfollow = false, db = prisma } = {}) {
  if (!delivery) throw new ActionDeliveryError("DELIVERY_NOT_FOUND", "Delivery not found", 404);
  const recovery = isFollowRecoveryDelivery(delivery);
  const sfsCleanup = isSfsCleanupDelivery(delivery);
  const runningUnfollow = allowRunningUnfollow
    && delivery.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY
    && delivery.actionType === UNFOLLOW_FAN_ACTION_TYPE
    && delivery.status === "RUNNING";
  if (await require("./automation-control-transition-service").pausePending(db, delivery, recovery || sfsCleanup || runningUnfollow)) {
    throw new ActionDeliveryError("AUTOMATION_PAUSING", "Automation is stopping", 409);
  }
  if (!recovery && !sfsCleanup && !runningUnfollow) {
    return assertAutomationEnabled({
      agencyId: delivery.agencyId,
      creatorId: delivery.creatorId,
      moduleKey: delivery.moduleKey,
      db,
    });
  }
  const snapshot = await getAutomationControlSnapshot({
    agencyId: delivery.agencyId,
    creatorId: delivery.creatorId,
    db,
  });
  if (!snapshot.effective.workspaceEnabled) {
    throw new ActionDeliveryError("workspace_disabled", "Automation workspace is disabled");
  }
  if (!snapshot.effective.creatorEnabled) {
    throw new ActionDeliveryError("creator_disabled", "Creator automation is disabled");
  }
  return snapshot;
}

async function requireLiveAutomationManagementActor({ db = prisma, agencyId, actorUserId, creatorId = null }) {
  const userId = clean(actorUserId, 180);
  if (!userId) throw new ActionDeliveryError("AUTOMATION_ACTOR_REQUIRED", "Authenticated automation actor is required", 401);
  const member = await db.agencyMember.findFirst({
    where: { agencyId, userId, deletedAt: null, deactivatedAt: null, agency: { deletedAt: null } },
  });
  if (!member) throw new ActionDeliveryError("AUTOMATION_MEMBER_INACTIVE", "Agency membership is no longer active", 403);
  if (!(await canUsePermission({ member, key: "automation.manage", db }))) {
    throw new ActionDeliveryError("WRITE_AUTOMATION_FORBIDDEN", "automation.manage permission is required", 403);
  }
  if (creatorId) {
    await requireCreatorAccess({ agencyId, member, creatorId, db });
  }
  return { member };
}

async function requireOwnedSeniorDevice({ userId, deviceId, db = prisma }) {
  const device = await db.workerDevice.findUnique({ where: { id: deviceId } });
  if (!device || device.userId !== userId) throw new ActionDeliveryError("NOT_YOUR_DEVICE", "Invalid device", 403);
  const member = await db.agencyMember.findFirst({
    where: { agencyId: device.agencyId, userId, deletedAt: null, deactivatedAt: null, agency: { deletedAt: null } },
  });
  if (!member) throw new ActionDeliveryError("DEVICE_AGENCY_ACCESS_REVOKED", "Device agency access was revoked", 403);
  if (!(await canUsePermission({ member, key: "automation.manage", db }))) throw new ActionDeliveryError("WRITE_AUTOMATION_FORBIDDEN", "automation.manage permission is required", 403);
  return { device, member };
}

async function scopedReadyCreatorIds({ device, member }) {
  if (!member) return [];
  const scope = normalizeAssignedCreators(member.assignedCreators);
  const broad = isOwner(member) || scope.mode === "all";
  const visible = await prisma.creatorAccount.findMany({
    where: {
      agencyId: device.agencyId,
      deletedAt: null,
      status: "READY",
      ...(!broad ? { id: { in: scope.creatorIds.length ? scope.creatorIds : ["__none__"] } } : {}),
    },
    select: { id: true },
  });
  const ids = visible.map((item) => item.id);
  if (!ids.length) return [];
  const freshAfter = new Date(Date.now() - 2 * 60_000);
  const bindings = await prisma.deviceCreatorBinding.findMany({
    where: {
      agencyId: device.agencyId,
      deviceId: device.id,
      status: "ACTIVE",
      sessionWriteReady: true,
      lastSeenAt: { gte: freshAfter },
      creatorId: { in: ids },
    },
    select: { creatorId: true },
  });
  return bindings.map((item) => item.creatorId);
}

async function sweepExpiredAutomationLeases(input = new Date()) {
  const options = input instanceof Date ? { now: input } : (input || {});
  const client = options.db || prisma;
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const agencyId = clean(options.agencyId, 180);
  const creatorIds = Array.isArray(options.creatorIds) ? [...new Set(options.creatorIds.map(String).filter(Boolean))] : null;
  const unusedQuotaRecovery = await recoverUnusedDailyQuotaWrites({ db: client, agencyId, creatorIds });
  const scopeWhere = {
    originKind: "AUTOMATION",
    ...(agencyId ? { agencyId } : {}),
    ...(creatorIds ? { creatorId: { in: creatorIds.length ? creatorIds : ["__none__"] } } : {}),
  };
  // Repair old pause/cancel transitions without issuing another external write.
  // The original identity and proof remain; claiming this row grants only the
  // existing reconciliation path. CAS makes the bounded repair restart-safe.
  const strandedControls = options.leaseMaintenance ? [] : await client.automationDelivery.findMany({
    where: { ...scopeWhere, status: { in: ["PAUSED", "CANCELED", "FAILED"] }, ...unresolvedDeliveryWhere(),
      AND:[{OR:[{failureCode:null},{failureCode:{not:followBackTarget.WAIT}},
        {moduleKey:{not:"follow_back"}},{status:{not:"PAUSED"}}]}] },
    orderBy: { id: "asc" }, take: 100,
  });
  let changed = unusedQuotaRecovery.recovered;
  for (const row of strandedControls) {
    if (!deliveryRequiresReconciliation(row)) continue;
    const repaired = await runDbTransaction(client, async (tx) => {
      await lockCleanupMutation(tx, row);
      if (followBackTarget.isFollowBack(row)) {
        await lockAutomationWriteCommitFence({ db:tx,agencyId:row.agencyId,creatorId:row.creatorId });
        if (await tx.automationDelivery.findFirst({where:{ agencyId:row.agencyId,creatorId:row.creatorId,
          status:{in:["CLAIMED","RUNNING","COMMITTING","RECONCILE_REQUIRED"]} },select:{id:true}})) return false;
      }
      const applied = await tx.automationDelivery.updateMany({
        where: { id: row.id, status: row.status, leaseRevision: row.leaseRevision, ...unresolvedDeliveryWhere() },
        data: { status: "RECONCILE_REQUIRED", failureCategory: FAILURE_CATEGORIES.OUTCOME_UNKNOWN_RECONCILE,
          failureCode: "control_outcome_recovery", finishedAt: null, notBefore: now,
          claimedByDeviceId: null, claimedAt: null, claimUntil: null, leaseTokenHash: null,
          leaseRevision: { increment: 1 }, lastCheckedAt: now,
          result: { ...object(row.result), outcomeState: "RECONCILE_REQUIRED", controlRecoveryVersion: 1,
            controlRecoveryFrom: row.status, controlRecoveredAt: now.toISOString(),
            stopAfterReconciliation: row.status === "CANCELED" || object(row.result).stopAfterReconciliation === true,
            reconciliationStartedAt: reconciliationStartedAt(row, now).toISOString() } },
      });
      if (!applied.count) return false;
      if (typeof tx.fanObservationReadLease?.deleteMany === "function") {
        await tx.fanObservationReadLease.deleteMany({ where: { deliveryId: row.id, leaseRevision: row.leaseRevision } });
      }
      const current = await tx.automationDelivery.findUnique({ where: { id: row.id } });
      await ensureBumpPotentialEffect({ db: tx, delivery: current });
      await updateModuleCandidateProgress(current, "RECONCILE_REQUIRED", "control_outcome_recovery", tx);
      return true;
    });
    if (repaired) changed += 1;
  }
  const rows = await client.automationDelivery.findMany({
    where: { ...scopeWhere, status: { in: LEASED_STATUSES }, OR: [{claimUntil:null}, {claimUntil:{lte:now}}] },
    select: {
      id: true, agencyId: true, creatorId: true, moduleKey: true, actionType: true, fanId: true, targetId: true,
      payload: true, contentCollectionId: true, status: true, failureCode: true, failureCategory: true, writeCommitAt: true, writeCommitRevision: true, updatedAt: true,
      attempts: true, maxAttempts: true, result: true, leaseRevision: true, generation: true, notBefore: true,
    }, orderBy: [{ claimUntil: "asc" }, { id: "asc" }], take: 100,
  });
  const terminalizeUnresolved = async (row, where) => {
    const failureCode = "outcome_unresolved_do_not_retry";
    const result = { ...object(row.result), outcomeState: "UNRESOLVED_DO_NOT_RETRY", unresolvedClosedAt: now.toISOString(), unresolvedCloseReason: "MAINTENANCE_RECONCILIATION_WINDOW_EXPIRED" };
    const updated = await runDbTransaction(client, async (tx) => {
      await lockCleanupMutation(tx,row);
      if (followBackTarget.isFollowBack(row)) await lockAutomationWriteCommitFence({ db:tx,agencyId:row.agencyId,creatorId:row.creatorId });
      const changedRow = await tx.automationDelivery.updateMany({ where, data: {
        status: "FAILED", failureCode, failureCategory: FAILURE_CATEGORIES.TERMINAL,
        lastError: "Reconciliation evidence remained insufficient beyond the bounded verification window; logical commit closed permanently without retry",
        finishedAt: now, claimedByDeviceId: null, claimedAt: null, claimUntil: null, leaseTokenHash: null, leaseRevision: { increment: 1 }, lastCheckedAt: now, result,
      } });
      if (!changedRow.count) return null;
      if (typeof tx.fanObservationReadLease?.deleteMany === "function") {
        await tx.fanObservationReadLease.deleteMany({
          where: { deliveryId: row.id, leaseRevision: row.leaseRevision },
        });
      }
      const current = await tx.automationDelivery.findUnique({ where: { id: row.id } });
      await updateModuleCandidateProgress(current, "FAILED", failureCode, tx);
      await updateCandidateFromTerminal(current, "FAILED", failureCode, tx);
      await followBackTarget.settleWaiting(tx,current,"FAILED",failureCode,true);
      if (current?.moduleKey === "bumps") await finalizeBumpFailure({ delivery: current, failureCode, retryable: false, db: tx });
      if (current?.moduleKey === "likes") await finalizeLikeFailure({ delivery: current, failureCode, retryable: false, result, db: tx });
      if (current?.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY) await finalizeFollowAutomationFailure({ delivery: current, failureCode, retryable: false, db: tx });
      if (current?.moduleKey === SFS_MODULE_KEY) await finalizeSfsFailure({ delivery: current, failureCode, retryable: false, db: tx });
      return current;
    }, { timeout: 30_000 });
    if (updated) changed += 1;
    return Boolean(updated);
  };
  for (const row of rows) {
    const committing = row.status === "COMMITTING";
    const reconciliationLease = !committing && deliveryRequiresReconciliation(row);
    const mustReconcile = committing || reconciliationLease;
    if (mustReconcile && reconciliationWindowExpired(row, now)) {
      if (await terminalizeUnresolved(row, { id: row.id, status: row.status, leaseRevision: row.leaseRevision, OR: [{claimUntil:null}, {claimUntil:{lte:now}}] })) continue;
    }
    const exhaustedCleanup = !mustReconcile && isSfsCleanupDelivery(row) && row.attempts >= row.maxAttempts;
    const failureCode = exhaustedCleanup ? relation.EXHAUSTED : committing ? "write_outcome_unknown" : (reconciliationLease ? "reconciliation_lease_lost" : "lease_lost");
    const failureCategory = exhaustedCleanup ? FAILURE_CATEGORIES.TERMINAL : mustReconcile ? FAILURE_CATEGORIES.OUTCOME_UNKNOWN_RECONCILE : classifyAutomationFailure({ failureCode, deliveryStatus: row.status, provenNoEffect: true, endpointSemantics: automationActionWriteSemantics(row.actionType) });
    const safetySaga = mustPreserveRefollowSaga(row, failureCode) || isSfsCleanupDelivery(row);
    const terminal = exhaustedCleanup || (!mustReconcile && !safetySaga && row.attempts >= row.maxAttempts);
    const retryAt = new Date(now.getTime() + retryDelayMs(row.attempts || 1, failureCode));
    const nextStatus = mustReconcile ? "RECONCILE_REQUIRED" : (terminal ? "FAILED" : "RETRY_SCHEDULED");
    const nextResult = {
      ...object(row.result), failureCode, failureCategory,
      ...(exhaustedCleanup ? {relationshipRecovery:{phase:"EXHAUSTED",lastCause:"lease_lost"}} : {}),
      outcomeState: mustReconcile ? "RECONCILE_REQUIRED" : "PROVEN_NO_EFFECT", leaseExpiredAt: now.toISOString(),
      ...(mustReconcile ? { reconciliationStartedAt: object(row.result).reconciliationStartedAt || row.writeCommitAt?.toISOString?.() || now.toISOString() } : {}),
      ...(row.actionType === "SEND_MESSAGE" && mustReconcile ? { phase: "send" } : {}),
    };
    const latest = await runDbTransaction(client, async (tx) => {
      await lockCleanupMutation(tx,row);
      // Once OFF owns this lease, expiry cannot convert it into a spent
      // attempt before its page is processed. Ambiguous running unfollows
      // still use their existing bounded recovery path.
      if (!mustReconcile && !require("./automation-control-transition-service").ambiguousRunningUnfollow(row)) {
        await lockAutomationWriteCommitFence({db:tx,agencyId:row.agencyId,creatorId:row.creatorId});
        if (await require("./automation-control-transition-service").pausePending(
          tx, row, isFollowRecoveryDelivery(row) || isSfsCleanupDelivery(row))) return null;
      }
      const updated = await tx.automationDelivery.updateMany({
        where: { id: row.id, status: row.status, leaseRevision: row.leaseRevision, OR: [{claimUntil:null}, {claimUntil:{lte:now}}] },
        data: { status: nextStatus, failureCode, failureCategory, lastError: mustReconcile ? "Action outcome must be reconciled after lost commit/reconciliation lease" : "Action lease expired", notBefore: terminal ? row.notBefore : retryAt, finishedAt: terminal ? now : null, claimedByDeviceId: null, claimedAt: null, claimUntil: null, leaseTokenHash: null, leaseRevision: { increment: 1 }, result: nextResult },
      });
      if (!updated.count) return null;
      if (typeof tx.fanObservationReadLease?.deleteMany === "function") {
        await tx.fanObservationReadLease.deleteMany({
          where: { deliveryId: row.id, leaseRevision: row.leaseRevision },
        });
      }
      const current = await tx.automationDelivery.findUnique({ where: { id: row.id } });
      if (mustReconcile) await ensureBumpPotentialEffect({ db: tx, delivery: current });
      await updateModuleCandidateProgress(current, nextStatus, failureCode, tx);
      if (!mustReconcile) {
        if (current?.moduleKey === "bumps" && terminal) await finalizeBumpFailure({ delivery: current, failureCode, retryable: false, db: tx });
        if (current?.moduleKey === "likes") await finalizeLikeFailure({ delivery: current, failureCode, retryable: !terminal, result: nextResult, db: tx });
        if (current?.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY) await finalizeFollowAutomationFailure({ delivery: current, failureCode, retryable: !terminal, db: tx });
        if (current?.moduleKey === SFS_MODULE_KEY) await finalizeSfsFailure({ delivery: current, failureCode, retryable: !terminal, db: tx });
      }
      return current;
    }, { timeout: 30_000 });
    if (latest) changed += 1;
  }
  // Stranded reconciliation rows have no lease timestamp, so they need an
  // explicit bounded sweep or they would hold the global creator lane forever.
  const stranded = await client.automationDelivery.findMany({
    where: { ...scopeWhere, status: "RECONCILE_REQUIRED", claimUntil: null,
      OR: [{ writeCommitAt: { lte: new Date(now.getTime() - MAX_RECONCILIATION_WAIT_MS) } }, { writeCommitAt: null, updatedAt: { lte: new Date(now.getTime() - MAX_RECONCILIATION_WAIT_MS) } }] },
    select: { id: true, agencyId: true, creatorId: true, moduleKey: true, actionType: true, fanId: true, targetId: true, payload: true, status: true, result: true, failureCode: true, writeCommitAt: true, updatedAt: true, leaseRevision: true, generation: true, attempts: true, maxAttempts: true },
    orderBy: [{ writeCommitAt: "asc" }, { id: "asc" }], take: 100,
  });
  for (const row of stranded) {
    if (reconciliationWindowExpired(row, now)) await terminalizeUnresolved(row, { id: row.id, status: "RECONCILE_REQUIRED", leaseRevision: row.leaseRevision, claimUntil: null });
  }
  if (!options.leaseMaintenance) await cleanupBumpPotentialEffects({ db: client });
  return changed;
}

async function sweepExpiredActionLeases(input = new Date()) {
  const options = input instanceof Date ? { now: input } : (input || {});
  const now = options.now instanceof Date ? options.now : new Date(options.now || Date.now());
  const { sweepExpiredProgrammaticWriteLeases } = require("./programmatic-of-write-authority-service");
  const [automationChanged, programmaticChanged] = await Promise.all([
    sweepExpiredAutomationLeases({ now, agencyId: options.agencyId, creatorIds: options.creatorIds }),
    sweepExpiredProgrammaticWriteLeases({ now, agencyId: options.agencyId, creatorIds: options.creatorIds }),
  ]);
  return automationChanged + programmaticChanged;
}

// Prisma binds a JS Date as timestamptz; persisted delivery dates are UTC
// timestamp-without-time-zone. Cast the bound value explicitly, preserving the
// indexed column and keeping admission independent of the session TimeZone.
const ACTION_FAIR_CANDIDATES_SQL = `/* phase4_action_fairness */
    SELECT candidate.* FROM unnest($2::text[]) AS scope(id)
    CROSS JOIN LATERAL (
      SELECT d.* FROM "AutomationDelivery" d
      WHERE d."agencyId"=$1 AND d."creatorId"=scope.id AND d."originKind"='AUTOMATION'
        AND d."status" IN ('QUEUED','RETRY_SCHEDULED','RECONCILE_REQUIRED')
        AND d."failureCode" IS DISTINCT FROM 'FOLLOW_RELATIONSHIP_REFRESH_PENDING'
        AND d."actionType"=ANY($3::text[]) AND d."notBefore"<=($4::timestamptz AT TIME ZONE 'UTC') AND d."claimUntil" IS NULL
        AND NOT EXISTS (SELECT 1 FROM "AutomationDelivery" busy WHERE busy."agencyId"=d."agencyId" AND busy."creatorId"=d."creatorId"
          AND busy."id"<>d."id" AND busy."status" IN ('CLAIMED','RUNNING','COMMITTING','RECONCILE_REQUIRED'))
        AND (d."creatorId"=ANY($5::text[]) OR d."status"='RECONCILE_REQUIRED'
          OR COALESCE(d."failureCategory",'')='OUTCOME_UNKNOWN_RECONCILE' OR d."result"->>'outcomeState'='RECONCILE_REQUIRED')
        -- A disabled ordinary action must not occupy the single slot
        -- ahead of a mandatory completion or a different enabled module.
        AND (d."status"='RECONCILE_REQUIRED' OR d."failureCategory"='OUTCOME_UNKNOWN_RECONCILE'
          OR d.result->>'outcomeState'='RECONCILE_REQUIRED'
          OR (d."moduleKey"='follow' AND d."actionType"='FOLLOW_FAN' AND d.payload->'recovery'='true'::jsonb)
          OR (d."moduleKey"='sfs' AND d."actionType"='SFS_UNFOLLOW_TARGET')
          OR EXISTS (SELECT 1 FROM "AutomationControlState" m
            WHERE m."agencyId"=d."agencyId" AND m."scopeKey"='creator:'||d."creatorId"||':module:'||d."moduleKey"
              AND m.enabled AND m.settings->'enabled'='true'::jsonb))
        AND (d."attempts"<d."maxAttempts" OR d."status"='RECONCILE_REQUIRED'
          OR COALESCE(d."failureCategory",'')='OUTCOME_UNKNOWN_RECONCILE' OR d."result"->>'outcomeState'='RECONCILE_REQUIRED'
          OR (d."moduleKey"='follow' AND (d."actionType"='FOLLOW_FAN' AND d."payload"->>'recovery'='true'
            OR d."actionType"='UNFOLLOW_FAN' AND (d."result" ? 'attemptStartedAt'
              OR d."failureCode" IN ('network_error','timeout','temporary_of_error','of_temporary_error','backend_unavailable','lease_lost'))))
          OR d."moduleKey"='sfs' AND d."actionType"='SFS_UNFOLLOW_TARGET')
      ORDER BY (d."status"='RECONCILE_REQUIRED' OR COALESCE(d."failureCategory",'')='OUTCOME_UNKNOWN_RECONCILE' OR COALESCE(d."result"->>'outcomeState','')='RECONCILE_REQUIRED') DESC,
        d."priority" DESC,d."notBefore",d."createdAt",d."id" LIMIT 1
    ) candidate
    LEFT JOIN LATERAL (SELECT d."claimedAt" FROM "AutomationDelivery" d
      WHERE d."agencyId"=$1 AND d."creatorId"=scope.id AND d."originKind"='AUTOMATION' AND d."claimedAt" IS NOT NULL
      ORDER BY d."claimedAt" DESC LIMIT 1) claim ON true
    LEFT JOIN LATERAL (SELECT d."finishedAt" FROM "AutomationDelivery" d
      WHERE d."agencyId"=$1 AND d."creatorId"=scope.id AND d."originKind"='AUTOMATION' AND d."status"='COMPLETED' AND d."finishedAt" IS NOT NULL
      ORDER BY d."finishedAt" DESC LIMIT 1) finish ON true
    ORDER BY (candidate."status"='RECONCILE_REQUIRED' OR COALESCE(candidate."failureCategory",'')='OUTCOME_UNKNOWN_RECONCILE' OR COALESCE(candidate."result"->>'outcomeState','')='RECONCILE_REQUIRED') DESC,
      candidate."priority" DESC,GREATEST(claim."claimedAt",finish."finishedAt") ASC NULLS FIRST,
      candidate."notBefore",candidate."createdAt",candidate."id" LIMIT 100`;

async function fairCandidates({ agencyId, creatorIds, actionTypes, now, billingWhere }) {
  const paidIds = billingWhere.OR[0].creatorId.in;
  // One candidate per creator before the global page, so a busy/blocked
  // creator cannot hide all other creators behind its queue prefix.
  // Two ordered index probes replace the historical COMPLETED groupBy.
  return prisma.$queryRawUnsafe(ACTION_FAIR_CANDIDATES_SQL, agencyId, creatorIds, actionTypes, now, paidIds);
}

async function updateCandidateProgress(delivery, status, failureCode = null, db = prisma, claim = null) {
  if (!delivery || delivery.moduleKey !== "follow_back" || !(delivery.targetId || delivery.fanId)) return;
  const changed = await db.followBackCandidate.updateMany({
    where: {
      agencyId: delivery.agencyId, creatorId: delivery.creatorId, fanId: delivery.targetId || delivery.fanId,
      generation: delivery.generation,
      ...(claim ? { id: claim.candidate.id, latestDeliveryId: claim.candidate.latestDeliveryId, blocked: false, ignored: false }
        : { OR: [{ latestDeliveryId: null }, { latestDeliveryId: delivery.id }] }),
    },
    data: { state: status, latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: status, latestError: failureCode },
  });
  if (claim && changed.count !== 1) throw new CandidateClaimConflict();
}

async function updateLikeCandidateProgress(delivery, status, failureCode = null, db = prisma, claim = null) {
  if (!delivery || delivery.moduleKey !== "likes") return;
  const contentId = delivery.targetId || clean(object(delivery.payload).postId, 160);
  if (!contentId) return;
  const changed = await db.automationContentCandidate.updateMany({
    where: claim ? { AND: [
      likeProjectionWhere(delivery, { claimOwnerId: claim.candidate.latestDeliveryId }),
      likeSnapshotWhere(claim.candidate),
    ] } : likeProjectionWhere(delivery),
    data: { state: status, latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: status, latestError: failureCode },
  });
  if (claim && changed.count !== 1) throw new CandidateClaimConflict();
}

async function updateFollowAutomationCandidateProgress(delivery, status, failureCode = null, db = prisma) {
  if (!delivery || delivery.moduleKey !== FOLLOW_AUTOMATION_MODULE_KEY) return;
  const fanId = delivery.targetId || delivery.fanId;
  if (!fanId) return;
  const phase = delivery.actionType === FOLLOW_FAN_ACTION_TYPE ? (status === "FAILED" ? "RECOVERY" : "FOLLOW") : "UNFOLLOW";
  const state = delivery.actionType === FOLLOW_FAN_ACTION_TYPE
    ? (status === "RUNNING" ? "FOLLOWING" : "QUEUED_FOLLOW")
    : (status === "RUNNING" ? "UNFOLLOWING" : "QUEUED_UNFOLLOW");
  await db.followAutomationCandidate.updateMany({
    where: followCandidateOwnerWhere(delivery),
    data: { state, phase, latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: status, latestError: failureCode },
  });
}

async function updateSfsCandidateProgress(delivery, status, failureCode = null, db = prisma) {
  if (!delivery || delivery.moduleKey !== SFS_MODULE_KEY) return;
  const candidateId = clean(object(delivery.payload).candidateId, 160);
  if (!candidateId) return;
  const authority = await require('./sfs-mutation-authority-service').readSfsProjectionAuthority(db, delivery);
  if (!authority) return;
  await db.sfsTargetCandidate.updateMany({
    where: authority.where,
    data: {
      metadata: authority.metadata,
      phase: isSfsCleanupDelivery(delivery) ? "UNFOLLOW" : delivery.actionType === "SFS_FOLLOW_TARGET" ? "FOLLOW" : "ACTIONS",
      state: isSfsCleanupDelivery(delivery) ? (status === "RUNNING" ? "UNFOLLOWING" : "UNFOLLOW_DUE")
        : delivery.actionType === "SFS_FOLLOW_TARGET" ? (status === "RUNNING" ? "FOLLOWING" : "QUEUED")
          : (status === "RUNNING" ? "ACTING" : status),
      latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: status, latestError: failureCode,
    },
  });
}

async function updateModuleCandidateProgress(delivery, status, failureCode = null, db = prisma, claim = null) {
  await updateCandidateProgress(delivery, status, failureCode, db, claim);
  await updateLikeCandidateProgress(delivery, status, failureCode, db, claim);
  await updateFollowAutomationCandidateProgress(delivery, status, failureCode, db);
  await updateSfsCandidateProgress(delivery, status, failureCode, db);
}

const directoryClaimFields = { id: true, status: true, currentRunId: true, publishedGeneration: true };
const followBackClaimFields = {
  id: true, generation: true, snapshotRunId: true, latestDeliveryId: true, state: true, blocked: true, ignored: true,
};

async function observeFollowBackClaim(delivery) {
  const where = { agencyId: delivery.agencyId, creatorId: delivery.creatorId };
  const directory = await prisma.subscriberDirectoryState.findFirst({ where, select: directoryClaimFields });
  const candidate = await prisma.followBackCandidate.findFirst({
    where: { ...where, fanId: delivery.targetId || delivery.fanId },
  });
  return { directory, ...await observeCandidateClaim(prisma, delivery, candidate) };
}

function sameClaimFields(before, current, fields) {
  if (!before || !current) return !before && !current;
  return Object.keys(fields).every(key => before[key] === current[key]);
}

// The decision read before the transaction is a hint. Keep both publication
// and candidate fixed from the comparison through the delivery CAS/projection.
async function lockFollowBackObservation(tx, delivery, observed) {
  const { agencyId, creatorId } = delivery;
  const [directory] = await tx.$queryRawUnsafe(
    'SELECT "id","status","currentRunId","publishedGeneration" FROM "SubscriberDirectoryState" WHERE "agencyId"=$1 AND "creatorId"=$2 FOR SHARE',
    agencyId, creatorId,
  );
  if (!sameClaimFields(observed.directory, directory, directoryClaimFields)) return false;
  if (!await lockPreviousOwner(tx, delivery, observed)) return false;
  const [candidate] = await tx.$queryRawUnsafe(
    'SELECT "id","generation","snapshotRunId","latestDeliveryId","state","blocked","ignored" FROM "FollowBackCandidate" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "fanId"=$3 FOR UPDATE',
    agencyId, creatorId, delivery.targetId || delivery.fanId,
  );
  return sameClaimFields(observed.candidate, candidate, followBackClaimFields);
}

async function lockLikeObservation(tx, delivery, observed) {
  const { agencyId, creatorId } = delivery;
  if (observed.snapshotRunId !== undefined) {
    const [directory] = await tx.$queryRawUnsafe(
      'SELECT "status","currentRunId" FROM "SubscriberDirectoryState" WHERE "agencyId"=$1 AND "creatorId"=$2 FOR SHARE',
      agencyId, creatorId,
    );
    const currentRunId = directory?.status === "READY" ? directory.currentRunId : null;
    if (currentRunId !== observed.snapshotRunId) return false;
  }
  if (!await lockPreviousOwner(tx, delivery, observed)) return false;
  const [current] = await tx.$queryRawUnsafe(
    `SELECT "id","generation","snapshotRunId","latestDeliveryId","state","latestStatus","ownerFanId","decisionRevision",
            "manualDecision","latestError","skipReason","isFavorite","canToggleFavorite","canViewMedia","cooldownUntil","publishedAt"
       FROM "AutomationContentCandidate"
      WHERE "agencyId"=$1 AND "creatorId"=$2 AND "contentType"='post' AND "contentId"=$3 FOR UPDATE`,
    agencyId, creatorId, delivery.targetId || clean(object(delivery.payload).postId, 160),
  );
  const before = observed.candidate;
  if (!current || !before) return !current && !before;
  return Object.keys(current).every(key => key === "cooldownUntil" || key === "publishedAt"
    ? current[key]?.getTime() === before[key]?.getTime() : current[key] === before[key]);
}

function followBackBudgetWait(db, delivery, control) {
  return followBudgetWait({ db, delivery, settings: control.modules.follow_back.settings });
}

async function deferOrSkipFollowBackClaim(delivery, control, now, observed) {
  const { directory, candidate } = observed;
  const owner = observed.permitted;
  let code = null;
  let status = "SKIPPED";
  if (!candidate) code = "invalid_target";
  else if (!owner) code = "stale_candidate";
  else if (candidate.blocked) { code = "blocked"; status = "CANCELED"; }
  else if (candidate.ignored) { code = "ignored"; status = "CANCELED"; }
  else if (directory?.status !== "READY" || !directory.currentRunId || candidate.snapshotRunId !== directory.currentRunId || candidate.state === "STALE") code = "stale_candidate";

  const dailyLimit = control.modules.follow_back.settings.dailyLimit;
  if (!code) {
    if (!await followBackBudgetWait(prisma, delivery, control)) return false;
    code = "daily_limit";
    status = "RETRY_SCHEDULED";
  }
  return runDbTransaction(prisma, async (tx) => {
    const { agencyId, creatorId } = delivery;
    await lockAutomationWriteCommitFence({db:tx, agencyId, creatorId});
    if (await require("./automation-control-transition-service").pausePending(tx, delivery)) return true;
    const current = await getAutomationControlSnapshot({db:tx, agencyId, creatorId});
    if (!current.effective.followBackEnabled || !await lockFollowBackObservation(tx, delivery, observed)) return true;
    const defer = status === "RETRY_SCHEDULED";
    const budget = defer ? await followBackBudgetWait(tx, delivery, current) : null;
    if (defer && (current.modules.follow_back.settings.dailyLimit !== dailyLimit || !budget)) return true;

    const changed = await tx.automationDelivery.updateMany({
      where: {
        id: delivery.id, ...claimIdentityWhere(delivery),
        status: delivery.status, generation: delivery.generation, leaseRevision: delivery.leaseRevision,
        writeCommitRevision: delivery.writeCommitRevision, claimUntil: null, notBefore: delivery.notBefore,
      },
      data: {
        status, failureCode: code, leaseRevision: { increment: 1 },
        ...(defer ? { lastError: "Follow Back daily limit reached", notBefore: budget.retryAt }
          : { lastError: code, finishedAt: now, claimUntil: null, leaseTokenHash: null }),
      },
    });
    if (!changed.count || !owner) return true;
    if (defer) await updateCandidateProgress(delivery, status, code, tx);
    else await updateCandidateFromTerminal(delivery, status, code, tx);
    return true;
  });
}

async function applyBumpValidationTransition(delivery, validation, now = new Date(), executionAccess = null, db = prisma) {
  if (!delivery || delivery.moduleKey !== "bumps" || validation?.ok !== false) return false;
  const terminal = validation.terminal === true;
  const status = terminal ? (validation.status || "SKIPPED") : "RETRY_SCHEDULED";
  return runDbTransaction(db, async (tx) => {
    if (executionAccess?.userId) await lockDeliveryExecutionAccess({ db: tx, delivery, userId: executionAccess.userId });
    const changed = await tx.automationDelivery.updateMany({
      where: {
        id: delivery.id,
        status: { in: PRECOMMIT_EXECUTABLE_STATUSES },
        leaseRevision: delivery.leaseRevision,
      },
      data: {
        status,
        failureCode: validation.code || "bump_validation_failed",
        lastError: validation.code || "bump_validation_failed",
        notBefore: terminal ? delivery.notBefore : (validation.retryAt || new Date(now.getTime() + 30_000)),
        finishedAt: terminal ? now : null,
        claimedByDeviceId: null,
        claimedAt: null,
        claimUntil: null,
        leaseTokenHash: null,
        leaseRevision: { increment: 1 },
        lastCheckedAt: now,
      },
    });
    if (!changed.count) return false;
    if (terminal) {
      const latest = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
      await finalizeBumpTerminal({
        delivery: latest,
        status,
        failureCode: validation.code || "bump_validation_failed",
        db: tx,
      });
    }
    return true;
  });
}

function isLimitWait(result) {
  return result?.ok === false && !result.terminal && ["fan_daily_limit","daily_limit"].includes(result.code);
}

async function applyLikeValidationTransition(delivery, validation, now = new Date(), executionAccess = null, db = prisma) {
  if (!delivery || delivery.moduleKey !== "likes" || validation?.ok !== false) return false;
  const terminal = validation.terminal === true;
  const status = terminal ? (validation.status || "SKIPPED") : "RETRY_SCHEDULED";
  return runDbTransaction(db, async (tx) => {
    if (executionAccess?.userId) await lockDeliveryExecutionAccess({ db: tx, delivery, userId: executionAccess.userId });
    const observed = validation.claimObservation;
    if (observed && !await lockLikeObservation(tx, delivery, observed)) return false;
    if (isLimitWait(validation) && ["CLAIMED","RUNNING"].includes(delivery.status)) {
      await lockAutomationWriteCommitFence({db:tx,agencyId:delivery.agencyId,creatorId:delivery.creatorId});
      const control = await assertDeliveryControl(delivery,{db:tx});
      const live = delivery.moduleKey === "likes"
        ? await checkLikeDailyAdmission({db:tx,delivery,settings:control.modules.likes.settings})
        : await followBudgetWait({db:tx,delivery,settings:control.modules.follow.settings});
      if (!isLimitWait(live)) return false;
      return deferDailyQuotaDelivery({db:tx,delivery,admission:{serverNow:now,...live}});
    }
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, status: { in: PRECOMMIT_EXECUTABLE_STATUSES }, leaseRevision: delivery.leaseRevision,
        ...(observed ? { ...claimIdentityWhere(delivery), generation: delivery.generation,
          writeCommitRevision: delivery.writeCommitRevision, status: delivery.status } : {}) },
      data: {
        status,
        failureCode: validation.code || "like_validation_failed",
        lastError: validation.code || "like_validation_failed",
        notBefore: terminal ? delivery.notBefore : (validation.retryAt || new Date(now.getTime() + 30_000)),
        finishedAt: terminal ? now : null,
        claimedByDeviceId: null,
        claimedAt: null,
        claimUntil: null,
        leaseTokenHash: null,
        leaseRevision: { increment: 1 },
        lastCheckedAt: now,
        result: { ...object(delivery.result), validationCode: validation.code || "like_validation_failed" },
      },
    });
    if (!changed.count) return false;
    if (observed && !observed.permitted) return true;
    const latest = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    if (terminal) await finalizeLikeTerminal({ delivery: latest, status, failureCode: validation.code || "like_validation_failed", result: latest?.result || {}, db: tx });
    else await tx.automationContentCandidate.updateMany({
      where: likeProjectionWhere(delivery),
      data: { state: status, latestStatus: status, latestError: validation.code || "like_validation_failed" },
    });
    return true;
  });
}

async function applyFollowAutomationValidationTransition(delivery, validation, now = new Date(), executionAccess = null) {
  if (!delivery || delivery.moduleKey !== FOLLOW_AUTOMATION_MODULE_KEY || validation?.ok !== false) return false;
  const terminal = validation.terminal === true;
  const status = terminal ? (validation.status || "SKIPPED") : "RETRY_SCHEDULED";
  return runDbTransaction(prisma, async (tx) => {
    if (executionAccess?.userId) await lockDeliveryExecutionAccess({ db: tx, delivery, userId: executionAccess.userId });
    if (isLimitWait(validation) && ["CLAIMED","RUNNING"].includes(delivery.status)) {
      await lockAutomationWriteCommitFence({db:tx,agencyId:delivery.agencyId,creatorId:delivery.creatorId});
      const control = await assertDeliveryControl(delivery,{db:tx});
      const live = delivery.moduleKey === "likes"
        ? await checkLikeDailyAdmission({db:tx,delivery,settings:control.modules.likes.settings})
        : await followBudgetWait({db:tx,delivery,settings:control.modules.follow.settings});
      if (!isLimitWait(live)) return false;
      return deferDailyQuotaDelivery({db:tx,delivery,admission:{serverNow:now,...live}});
    }
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, status: { in: PRECOMMIT_EXECUTABLE_STATUSES }, leaseRevision: delivery.leaseRevision },
      data: {
        status,
        failureCode: validation.code || "follow_validation_failed",
        lastError: validation.code || "follow_validation_failed",
        notBefore: terminal ? delivery.notBefore : (validation.retryAt || new Date(now.getTime() + 30_000)),
        finishedAt: terminal ? now : null,
        claimedByDeviceId: null,
        claimedAt: null,
        claimUntil: null,
        leaseTokenHash: null,
        leaseRevision: { increment: 1 },
        lastCheckedAt: now,
        result: { ...object(delivery.result), validationCode: validation.code || "follow_validation_failed" },
      },
    });
    if (!changed.count) return false;
    const latest = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    if (terminal) {
      await finalizeFollowAutomationTerminal({
        delivery: latest,
        status,
        failureCode: validation.code || "follow_validation_failed",
        db: tx,
      });
    } else {
      await tx.followAutomationCandidate.updateMany({
        where: followCandidateOwnerWhere(delivery),
        data: { latestStatus: status, latestError: validation.code || "follow_validation_failed" },
      });
    }
    return true;
  });
}

async function applySfsValidationTransition(delivery, validation, now = new Date(), executionAccess = null) {
  return runDbTransaction(prisma, async (tx) => {
    await lockCleanupMutation(tx,delivery);
    // The supplied validation is only a pre-lock hint. Control, candidate and
    // ownership may have changed while this transaction waited for admission.
    const current = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    if (!current || current.leaseRevision !== delivery.leaseRevision
      || current.agencyId !== delivery.agencyId || current.creatorId !== delivery.creatorId
      || current.moduleKey !== delivery.moduleKey || current.originKind !== delivery.originKind
      || !PRECOMMIT_EXECUTABLE_STATUSES.includes(current.status)) return false;
    delivery = current;
    const control = await getAutomationControlSnapshot({ agencyId: delivery.agencyId, creatorId: delivery.creatorId, db: tx });
    validation = await validateSfsDelivery({ delivery, control, now, db: tx });
    if (validation.ok !== false) return false;
    const status = validation.terminal === true ? "SKIPPED" : "RETRY_SCHEDULED";
    const retryAt = validation.retryAt || new Date(now.getTime() + 30_000);
    if (executionAccess?.userId) await lockDeliveryExecutionAccess({ db: tx, delivery, userId: executionAccess.userId });
    if (validation.code === "template_predecessor_pending" && ["CLAIMED","RUNNING"].includes(current.status)) {
      return deferDailyQuotaDelivery({db:tx, delivery:current, admission:{serverNow:now,...validation}});
    }
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, status: { in: PRECOMMIT_EXECUTABLE_STATUSES }, leaseRevision: delivery.leaseRevision },
      data: {
        status,
        notBefore: status === "RETRY_SCHEDULED" ? retryAt : delivery.notBefore,
        failureCode: validation.code || "sfs_validation_failed",
        lastError: validation.code || "SFS validation failed",
        finishedAt: ["COMPLETED", "SKIPPED"].includes(status) ? now : null,
        claimedByDeviceId: null,
        claimedAt: null,
        claimUntil: null,
        leaseTokenHash: null,
        leaseRevision: { increment: 1 },
      },
    });
    if (!changed.count) return false;
    const latest = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    if (status === "SKIPPED") {
      await finalizeSfsTerminal({ delivery: latest, status, failureCode: validation.code, db: tx });
    }
    return true;
  }, { timeout: 30_000 });
}

async function claimActionDelivery({ userId, deviceId, leaseMs, actionTypes = ["FOLLOW_BACK", "SEND_MESSAGE", "DELETE_MESSAGE", "LIKE_POST", "UNFOLLOW_FAN", "FOLLOW_FAN", "SFS_FOLLOW_TARGET", "SFS_COMMENT_POST", "SFS_LIKE_COMMENT", "SFS_UNFOLLOW_TARGET"] }) {
  const { device, member } = await requireOwnedSeniorDevice({ userId, deviceId });
  if (!device.lastSeenAt || device.lastSeenAt < new Date(Date.now() - 5 * 60_000)) return { delivery: null, reason: "device_stale" };
  const creatorIds = await scopedReadyCreatorIds({ device, member });
  if (creatorIds.length) await sweepExpiredActionLeases({ now: new Date(), agencyId: device.agencyId, creatorIds });
  if (!creatorIds.length) return { delivery: null, reason: "no_ready_creator" };
  const allowedActionTypes = [...new Set((Array.isArray(actionTypes) ? actionTypes : []).map((item) => clean(item, 80)).filter(Boolean))];
  if (!allowedActionTypes.length) return { delivery: null, reason: "no_capabilities" };
  // claimedAt is a fallback causal generation for action profile observations.
  // Keep it on the same PostgreSQL clock authority as attemptStartedAt.
  const now = await dbAuthorityNow({ db: prisma, fallbackNow: new Date() });
  const billingAccess = await readBillingExecutionAccess({ db: prisma, agencyId: device.agencyId, creatorIds });
  const candidates = await fairCandidates({ agencyId: device.agencyId, creatorIds, actionTypes: allowedActionTypes, now, billingWhere: billingActionClaimWhere(billingAccess) });
  for (const candidate of candidates) {
    const reconciliationClaim = deliveryRequiresReconciliation(candidate);
    let control = null;
    let followBackObservation = null;
    let likeObservation = null;
    if (!reconciliationClaim) {
      try {
        control = await assertDeliveryControl(candidate);
      } catch {
        continue;
      }
      if (isSfsCleanupDelivery(candidate) && candidate.attempts >= candidate.maxAttempts) {
        // Old builds left over-budget cleanups in the ready queue. Select
        // those rows to close them, never to grant an unbounded new lease.
        await relation.stopLegacyCleanup(prisma,candidate,now);
        continue;
      }
      if (candidate.actionType === "FOLLOW_BACK") {
        followBackObservation = await observeFollowBackClaim(candidate);
        if (await deferOrSkipFollowBackClaim(candidate, control, now, followBackObservation)) continue;
      }
      const actionSettings = deliveryPacingSettings(candidate, control);
      const pacingRetryAt = await claimPacingRetryAt({
        delivery: candidate,
        workspaceSettings: control.workspace.settings,
        actionSettings,
        now,
      });
      if (pacingRetryAt) {
        await prisma.automationDelivery.updateMany({
          where: {
            id: candidate.id, status: candidate.status, notBefore: { lt: pacingRetryAt },
            leaseRevision: candidate.leaseRevision, generation: candidate.generation,
            writeCommitRevision: candidate.writeCommitRevision,
          },
          data: { status: "RETRY_SCHEDULED", notBefore: pacingRetryAt, failureCode: "write_pacing", lastError: null },
        });
        continue;
      }
      if (candidate.moduleKey === "bumps") {
        const validation = await validateBumpDelivery({ delivery: candidate, control, now });
        if (validation.ok === false) {
          if (validation.refreshRequired === true) await scheduleValidationFanRefresh(candidate, validation, "claim");
          await applyBumpValidationTransition(candidate, validation, now);
          continue;
        }
      }
      if (candidate.moduleKey === "likes") {
        const validation = await validateLikeDelivery({ delivery: candidate, control, now, forClaim: true });
        likeObservation = validation.claimObservation;
        // A negative policy hint can also become stale. Only ownership
        // failures are settled here, under the NOD_257 observation check.
        if (validation.ok === false && !likeObservation?.permitted) {
          if (validation.refreshRequired === true) await scheduleValidationFanRefresh(candidate, validation, "claim");
          await applyLikeValidationTransition(candidate, validation, now);
          continue;
        }
      }
      if (candidate.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY) {
        const validation = await validateFollowAutomationDelivery({ delivery: candidate, control, now });
        if (validation.ok === false) {
          if (validation.refreshRequired === true) await scheduleValidationFanRefresh(candidate, validation, "claim");
          await applyFollowAutomationValidationTransition(candidate, validation, now);
          continue;
        }
      }
      if (candidate.moduleKey === SFS_MODULE_KEY) {
        const validation = await validateSfsDelivery({ delivery: candidate, control, now });
        if (validation.ok === false) {
          if (validation.refreshRequired === true) await scheduleValidationFanRefresh(candidate, validation, "claim");
          await applySfsValidationTransition(candidate, validation, now);
          continue;
        }
      }
    }

    let refreshAfterClaim;
    const leaseToken = crypto.randomBytes(32).toString("base64url");
    const claimUntil = new Date(now.getTime() + leaseDuration(leaseMs));
    try {
      const claimed = await runDbTransaction(prisma, async (tx) => {
        await lockCleanupMutation(tx,candidate);
        if (candidate.moduleKey !== SFS_MODULE_KEY) await lockBillingWriteAdmission({ db: tx, agencyId: candidate.agencyId });
        let liveControl;
        let claimFence;
        if (!reconciliationClaim) {
          await lockAutomationWriteCommitFence({db:tx,agencyId:candidate.agencyId,creatorId:candidate.creatorId});
          try { liveControl = await assertDeliveryControl(candidate, { db: tx }); }
          catch (error) {
            if (["AUTOMATION_PAUSING","module_disabled","workspace_disabled","creator_disabled"].includes(error.code)) return null;
            throw error;
          }
          if (candidate.moduleKey === SFS_MODULE_KEY || candidate.moduleKey === "bumps") {
            const validate = candidate.moduleKey === SFS_MODULE_KEY ? validateSfsDelivery : validateBumpDelivery;
            const liveValidation = await validate({ delivery: candidate, control: liveControl, now, db: tx });
            if (liveValidation.ok === false) {
              if (liveValidation.refreshRequired) refreshAfterClaim = liveValidation;
              return null;
            }
            claimFence = liveValidation.fanCurrentFence;
          }
        }
        // Reconciliation reads an existing effect. It may never adopt a different owner.
        const observation = followBackObservation || likeObservation;
        if (!reconciliationClaim && ["follow_back", "likes"].includes(candidate.moduleKey) && !observation?.permitted) return null;
        if (followBackObservation && !await lockFollowBackObservation(tx, candidate, followBackObservation)) return null;
        if (likeObservation && !await lockLikeObservation(tx, candidate, likeObservation)) return null;
        await assertExecutionAccessFence({ db: tx, userId, agencyId: candidate.agencyId, memberId: member.id, accessEpoch: Number(member.accessEpoch || 1), creatorId: candidate.creatorId, lock: true });
        if (!reconciliationClaim) {
          const { now: claimAt } = await assertBillingWriteAdmission({ db: tx, agencyId: candidate.agencyId, creatorId: candidate.creatorId });
          if (candidate.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY && candidate.actionType === "UNFOLLOW_FAN") {
            const live = await validateFollowAutomationDelivery({ delivery: candidate, control: liveControl, now: claimAt, db: tx });
            if (!live.ok) {
              if (live.refreshRequired) refreshAfterClaim = live;
              return null;
            }
            claimFence = live.fanCurrentFence;
          }
          if (likeObservation) {
            // A control write may have won after the initial scan. Keep both
            // the candidate (including publishedAt) and its owner locked.
            const live = await validateLikeDelivery({ delivery: candidate, control: liveControl, now: claimAt, db: tx, forClaim: true });
            if (live.ok === false) {
              await applyLikeValidationTransition(candidate, live, claimAt, null, tx);
              if (live.refreshRequired) refreshAfterClaim = live;
              return null;
            }
            claimFence = live.fanCurrentFence;
          }
          if (followBackObservation) {
            const settings = liveControl.modules.follow_back.settings;
            const wait = await followBackBudgetWait(tx, candidate, liveControl);
            const decision = wait || await validateFollowBackDeliveryCurrent({
              db: tx, delivery: candidate, settings, now: claimAt, forClaim: true,
            });
            if (decision?.ok === false) {
              const status = decision.terminal ? "SKIPPED" : "RETRY_SCHEDULED";
              const changed = await tx.automationDelivery.updateMany({
                where: { id: candidate.id, ...claimIdentityWhere(candidate), status: candidate.status,
                  leaseRevision: candidate.leaseRevision, generation: candidate.generation, claimUntil: null,
                  writeCommitRevision: candidate.writeCommitRevision, notBefore: candidate.notBefore },
                data: { status, leaseRevision: { increment: 1 }, failureCode: decision.code, lastError: decision.code,
                  ...(decision.terminal ? { finishedAt: claimAt } : { notBefore: decision.retryAt }) },
              });
              if (changed.count) {
                await updateCandidateProgress(candidate, status, decision.code, tx);
                if (decision.refreshRequired) refreshAfterClaim = decision;
              }
              return null;
            }
            claimFence = decision.fanCurrentFence;
          }
        }
        // Legacy Audit13 rows may still be RETRY_SCHEDULED while carrying the
        // durable OUTCOME_UNKNOWN_RECONCILE category. They must block unrelated
        // writes just like RECONCILE_REQUIRED until they are reconciled.
        if (!reconciliationClaim) {
          const unresolved = await tx.automationDelivery.findFirst({
            where: {
              agencyId: candidate.agencyId,
              creatorId: candidate.creatorId,
              id: { not: candidate.id },
              ...unresolvedDeliveryWhere(),
            },
            select: { id: true },
          });
          if (unresolved) return null;
        }

        if (followBackTarget.isFollowBack(candidate)) {
          if (reconciliationClaim) await followBackTarget.admitReconciliation(tx,candidate);
          else if (await followBackTarget.otherTarget(tx,candidate,false)) return null;
        }
        if (claimFence?.subscriptionVersions) {
          const same = await assertFanCurrentFieldFence({ db: tx, agencyId: candidate.agencyId, fence: claimFence });
          if (!same.ok) return null;
        }
        const updated = await tx.automationDelivery.updateMany({
          where: {
            id: candidate.id, status: candidate.status, notBefore: { lte: now }, claimUntil: null,
            ...(observation ? claimIdentityWhere(candidate) : {}),
            leaseRevision: candidate.leaseRevision, generation: candidate.generation,
            writeCommitRevision: candidate.writeCommitRevision,
          },
          data: {
            status: "CLAIMED", claimedByDeviceId: device.id, claimedAt: now, claimUntil,
            leaseTokenHash: hashToken(leaseToken), leaseRevision: { increment: 1 },
            leaseMemberId: member.id, leaseAccessEpoch: Number(member.accessEpoch || 1),
            ...(reconciliationClaim ? {} : { attempts: { increment: 1 } }), lastError: null,
            ...(reconciliationClaim ? { result: { ...object(candidate.result), reconciliationClaimedAt: now.toISOString(), outcomeState: "RECONCILE_REQUIRED", reconciliationStartedAt: object(candidate.result).reconciliationStartedAt || candidate.writeCommitAt?.toISOString?.() || now.toISOString() } } : {}),
          },
        });
        if (!updated.count && reconciliationClaim && followBackTarget.isFollowBack(candidate)) throw new CandidateClaimConflict();
        if (!updated.count) return null;
        const current = await tx.automationDelivery.findUnique({ where: { id: candidate.id } });
        if (!current) throw new CandidateClaimConflict();
        await updateModuleCandidateProgress(current, reconciliationClaim ? "RECONCILE_REQUIRED" : "CLAIMED", null, tx, observation);
        return current;
      }, { timeout: 30_000 });
      if (refreshAfterClaim) await scheduleValidationFanRefresh(candidate, refreshAfterClaim, "claim");
      if (!claimed) continue;
      return {
        reason: "claimed",
        delivery: {
          id: claimed.id, agencyId: claimed.agencyId, creatorId: claimed.creatorId, moduleKey: claimed.moduleKey,
          actionType: claimed.actionType, targetId: claimed.targetId || claimed.fanId, fanId: claimed.fanId, dialogId: claimed.dialogId,
          idempotencyKey: claimed.idempotencyKey, generation: claimed.generation, priority: claimed.priority,
          payload: object(claimed.payload), result: object(claimed.result), createdAt: claimed.createdAt, scheduledAt: claimed.scheduledAt,
          messageId: claimed.messageId, sentAt: claimed.sentAt, cancelAt: claimed.cancelAt, contentCollectionId: claimed.contentCollectionId,
          trigger: claimed.trigger, attempt: claimed.attempts, maxAttempts: claimed.maxAttempts, notBefore: claimed.notBefore,
          leaseUntil: claimed.claimUntil, leaseToken, leaseRevision: claimed.leaseRevision, leaseAccessEpoch: claimed.leaseAccessEpoch,
          failureCode: claimed.failureCode || null, failureCategory: claimed.failureCategory || null,
          writeCommitRevision: Number(claimed.writeCommitRevision || 0), reconciliationRequired: reconciliationClaim,
        },
      };
    } catch (error) {
      // A zero-row projection must roll back both the lease and its attempt.
      if (error instanceof CandidateClaimConflict || isBillingAdmissionError(error)) continue;
      if (error?.code === "P2002" || String(error?.message || "").includes("creator_write_lease_unique")) continue;
      throw error;
    }
  }
  return { delivery: null, reason: "no_work" };
}

async function requireLease({ deliveryId, userId, deviceId, leaseToken, leaseRevision, allowTerminal = false, allowExpired = false, allowCommittedSettlement = false, lockAccess = false, billingAdmission = false, db = prisma }) {
  const { device, member } = await requireOwnedSeniorDevice({ userId, deviceId, db });
  let delivery = await db.automationDelivery.findUnique({ where: { id: deliveryId } });
  if (!delivery) throw new ActionDeliveryError("DELIVERY_NOT_FOUND", "Delivery not found", 404);
  if (delivery.originKind !== "AUTOMATION") {
    throw new ActionDeliveryError("DELIVERY_WRONG_AUTHORITY", "Programmatic write deliveries must use ProgrammaticOfWriteAuthority", 403);
  }
  if (delivery.agencyId !== device.agencyId) throw new ActionDeliveryError("DELIVERY_DEVICE_AGENCY_MISMATCH", "Delivery belongs to another agency", 403);
  if (billingAdmission && lockAccess && delivery.moduleKey !== SFS_MODULE_KEY) await lockBillingWriteAdmission({ db, agencyId: delivery.agencyId, creatorId: delivery.creatorId });
  if (lockAccess) await lockCleanupMutation(db,delivery);
  if (lockAccess && delivery.moduleKey === SFS_MODULE_KEY) {
    const current = await db.automationDelivery.findUnique({ where: { id: deliveryId } });
    if (!current || current.agencyId !== delivery.agencyId || current.creatorId !== delivery.creatorId
      || current.moduleKey !== delivery.moduleKey || current.originKind !== delivery.originKind) {
      throw new ActionDeliveryError("DELIVERY_LEASE_STALE", "Delivery scope changed before admission");
    }
    delivery = current;
  }
  const terminal = TERMINAL_STATUSES.includes(delivery.status);
  if (!(LEASED_STATUSES.includes(delivery.status) || (allowTerminal && terminal))) {
    throw new ActionDeliveryError("DELIVERY_NOT_CLAIMED", `Delivery status is ${delivery.status}`);
  }
  if (delivery.claimedByDeviceId !== deviceId) throw new ActionDeliveryError("DELIVERY_CLAIMED_BY_OTHER", "Delivery is claimed by another device");
  if (!tokenMatches(leaseToken, delivery.leaseTokenHash)) throw new ActionDeliveryError("DELIVERY_LEASE_STALE", "Delivery lease token is stale");
  if (!Number.isInteger(leaseRevision) || delivery.leaseRevision !== leaseRevision) throw new ActionDeliveryError("DELIVERY_LEASE_REVISION_STALE", "Delivery lease revision is stale");
  const committedSettlement = allowCommittedSettlement && delivery.status === "COMMITTING" && delivery.writeCommitAt;
  if (!allowExpired && !terminal && !committedSettlement && (!delivery.claimUntil || delivery.claimUntil.getTime() <= Date.now())) {
    throw new ActionDeliveryError("DELIVERY_LEASE_EXPIRED", "Delivery lease expired");
  }
  try {
    if (!committedSettlement) {
      await assertExecutionAccessFence({
        userId, agencyId: device.agencyId, memberId: delivery.leaseMemberId,
        accessEpoch: delivery.leaseAccessEpoch, creatorId: delivery.creatorId, db, lock: lockAccess === true,
      });
    }
  } catch (error) {
    if (error instanceof ExecutionAccessFenceError) throw new ActionDeliveryError(error.code, error.message, error.status);
    throw error;
  }
  if (billingAdmission && delivery.status !== "COMMITTING" && !deliveryRequiresReconciliation(delivery)) {
    await assertBillingWriteAdmission({ db, agencyId: delivery.agencyId, creatorId: delivery.creatorId });
  }
  return delivery;
}

async function lockDeliveryExecutionAccess({ db, delivery, userId }) {
  if (delivery.status === "COMMITTING" && delivery.writeCommitAt) return;
  try {
    await assertExecutionAccessFence({
      db, userId, agencyId: delivery.agencyId, memberId: delivery.leaseMemberId,
      accessEpoch: delivery.leaseAccessEpoch, creatorId: delivery.creatorId, lock: true,
    });
  } catch (error) {
    if (error instanceof ExecutionAccessFenceError) throw new ActionDeliveryError(error.code, error.message, error.status);
    throw error;
  }
}

function actionReadLeaseError(error) {
  if (error instanceof FanObservationReadLeaseError) {
    const wrapped = new ActionDeliveryError(error.code, error.message, error.status);
    if (Number.isFinite(Number(error.retryAfterMs))) wrapped.retryAfterMs = Number(error.retryAfterMs);
    return wrapped;
  }
  return error;
}

async function lockCurrentActionProfileLease({ db, delivery, deviceId, leaseToken, leaseRevision, now }) {
  const rows = await db.$queryRawUnsafe(`
    SELECT "id" FROM "AutomationDelivery"
    WHERE "id" = $1
      AND "status" = 'RUNNING'
      AND "claimedByDeviceId" = $2
      AND "leaseTokenHash" = $3
      AND "leaseRevision" = $4
      AND "claimUntil" > $5
    FOR UPDATE
  `, delivery.id, deviceId, hashToken(leaseToken), Number(leaseRevision), now);
  if (!rows?.[0]) throw new ActionDeliveryError("DELIVERY_LEASE_STALE", "Delivery changed before profile observation read boundary", 409);
}

async function acquireActionProfileObservationReadLease({ deliveryId, userId, deviceId, leaseToken, leaseRevision, db = prisma }) {
  const now = await dbAuthorityNow({ db, fallbackNow: new Date() });
  return runDbTransaction(db, async (tx) => {
    const delivery = await requireLease({ deliveryId, userId, deviceId, leaseToken, leaseRevision, db: tx, lockAccess: true });
    if (delivery.status !== "RUNNING") throw new ActionDeliveryError("FAN_DATA_OBSERVATION_DELIVERY_NOT_RUNNING", "Profile observation read lease requires a RUNNING delivery", 409);
    if (!PROFILE_OBSERVATION_ACTION_TYPES.has(String(delivery.actionType || ""))) {
      throw new ActionDeliveryError("FAN_DATA_OBSERVATION_ACTION_SCOPE_FORBIDDEN", "Delivery action is not allowed to observe USER_PROFILE", 403);
    }
    if (Number(object(delivery.result).profileObservationReadLeaseVersion || 0) < 1) {
      throw new ActionDeliveryError("FAN_OBSERVATION_READ_LEASE_NOT_REQUIRED", "Delivery does not use the cross-device profile observation read lease", 409);
    }
    await lockCurrentActionProfileLease({ db: tx, delivery, deviceId, leaseToken, leaseRevision, now });
    const requestId = `obs-read-action:${delivery.id}:${delivery.leaseRevision}:${ACTION_PROFILE_OBSERVATION_PURPOSE}`;
    try {
      return await acquireFanObservationReadLease({
        db: tx, deliveryId: delivery.id, agencyId: delivery.agencyId, creatorId: delivery.creatorId, deviceId,
        leaseRevision, purpose: ACTION_PROFILE_OBSERVATION_PURPOSE, requestId,
      });
    } catch (error) { throw actionReadLeaseError(error); }
  }, { timeout: 30_000 });
}

async function releaseActionProfileObservationReadLease({ deliveryId, userId, deviceId, leaseToken, leaseRevision, readLeaseToken, db = prisma }) {
  // Release is deliberately allowed after the delivery itself changed/expired:
  // the read-lease token + delivery/device/revision tuple is the cleanup authority.
  // This prevents admin release / lease expiry racing an in-flight OF read from
  // parking the entire creator observation lane until TTL.
  const { device } = await requireOwnedSeniorDevice({ userId, deviceId, db });
  const delivery = await db.automationDelivery.findUnique({ where: { id: deliveryId } });
  if (!delivery) return { released: false };
  if (delivery.agencyId !== device.agencyId) throw new ActionDeliveryError("DELIVERY_DEVICE_AGENCY_MISMATCH", "Delivery belongs to another agency", 403);
  try {
    return await releaseDeliveryFanObservationReadLease({ db, delivery, deviceId, leaseRevision, readLeaseToken });
  } catch (error) { throw actionReadLeaseError(error); }
}

async function authorizeActionProfileObservation({
  deliveryId,
  userId,
  deviceId,
  leaseToken,
  leaseRevision,
  creatorId,
  onlyFansUserIds = [],
  db = prisma,
}) {
  const delivery = await requireLease({
    deliveryId,
    userId,
    deviceId,
    leaseToken,
    leaseRevision,
    db,
    lockAccess: true,
  });
  if (delivery.creatorId !== creatorId) {
    throw new ActionDeliveryError("FAN_DATA_OBSERVATION_CREATOR_SCOPE_MISMATCH", "Profile observation creator does not match the active delivery", 403);
  }
  if (!PROFILE_OBSERVATION_ACTION_TYPES.has(String(delivery.actionType || ""))) {
    throw new ActionDeliveryError("FAN_DATA_OBSERVATION_ACTION_SCOPE_FORBIDDEN", "Delivery action is not allowed to publish a USER_PROFILE observation", 403);
  }
  const targetId = clean(delivery.targetId || delivery.fanId, 180);
  const fanIds = [...new Set((Array.isArray(onlyFansUserIds) ? onlyFansUserIds : []).map((value) => clean(value, 180)).filter(Boolean))];
  if (!targetId || fanIds.length !== 1 || fanIds[0] !== targetId) {
    throw new ActionDeliveryError("FAN_DATA_OBSERVATION_TARGET_SCOPE_MISMATCH", "Profile observation fan does not match the active delivery target", 403);
  }
  const attemptStartedAt = validDate(object(delivery.result).attemptStartedAt, validDate(delivery.claimedAt, validDate(delivery.createdAt, null)));
  if (!attemptStartedAt) {
    throw new ActionDeliveryError("FAN_DATA_OBSERVATION_CAUSAL_GENERATION_MISSING", "Active delivery is missing its server-owned observation generation", 409);
  }
  return { delivery, targetId, causalObservedAt: attemptStartedAt };
}

async function issueActionProfileObservationToken({
  deliveryId,
  userId,
  deviceId,
  leaseToken,
  leaseRevision,
  readLeaseToken = null,
  db = prisma,
}) {
  const now = await dbAuthorityNow({ db, fallbackNow: new Date() });
  return runDbTransaction(db, async (tx) => {
    const delivery = await requireLease({
      deliveryId, userId, deviceId, leaseToken, leaseRevision, lockAccess: true, db: tx,
    });
    if (delivery.status !== "RUNNING") {
      throw new ActionDeliveryError("FAN_DATA_OBSERVATION_DELIVERY_NOT_RUNNING", "Profile observation token requires a RUNNING delivery", 409);
    }
    if (!PROFILE_OBSERVATION_ACTION_TYPES.has(String(delivery.actionType || ""))) {
      throw new ActionDeliveryError("FAN_DATA_OBSERVATION_ACTION_SCOPE_FORBIDDEN", "Delivery action is not allowed to observe USER_PROFILE", 403);
    }
    const targetId = clean(delivery.targetId || delivery.fanId, 180);
    if (!targetId) {
      throw new ActionDeliveryError("FAN_DATA_OBSERVATION_TARGET_SCOPE_MISSING", "Profile observation delivery is missing its target fan", 409);
    }
    const readLeaseRequired = Number(object(delivery.result).profileObservationReadLeaseVersion || 0) >= 1;
    if (readLeaseRequired) {
      if (!clean(readLeaseToken, 500)) {
        throw new ActionDeliveryError("FAN_OBSERVATION_READ_LEASE_REQUIRED", "Profile observation token requires the active cross-device read lease", 409);
      }
      await lockCurrentActionProfileLease({ db: tx, delivery, deviceId, leaseToken, leaseRevision, now });
      try {
        const issued = await completeDeliveryFanObservationReadLease({
          db: tx, delivery, deviceId, leaseRevision, readLeaseToken,
          purpose: ACTION_PROFILE_OBSERVATION_PURPOSE, subjects: [targetId],
        });
        return { ok: true, token: issued.token, observedAt: issued.observedAt, targetId };
      } catch (error) { throw actionReadLeaseError(error); }
    }
    const issued = await createActionFanObservationToken({
      db: tx, delivery, deviceId, leaseRevision, purpose: ACTION_PROFILE_OBSERVATION_PURPOSE, subjects: [targetId],
    });
    return { ok: true, token: issued.token, observedAt: issued.observedAt, targetId };
  }, { timeout: 30_000 });
}

async function renewActionLease(input) {
  return runDbTransaction(prisma, async (tx) => {
    const delivery = await requireLease({ ...input, db: tx, lockAccess: true });
    if (delivery.status !== "COMMITTING" && !deliveryRequiresReconciliation(delivery)) await assertDeliveryControl(delivery, { allowRunningUnfollow: true, db: tx });
    const now = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
    const nextLeaseUntil = new Date(now.getTime() + leaseDuration(input.leaseMs));
    const result = await tx.automationDelivery.updateMany({
      where: {
        id: delivery.id,
        status: { in: LEASED_STATUSES },
        claimedByDeviceId: input.deviceId,
        leaseTokenHash: hashToken(input.leaseToken),
        leaseRevision: input.leaseRevision,
        claimUntil: { gt: now },
      },
      data: { claimUntil: nextLeaseUntil, lastCheckedAt: now },
    });
    if (!result.count) throw new ActionDeliveryError("DELIVERY_LEASE_STALE", "Delivery lease changed before renewal");
    if (typeof tx.fanObservationReadLease?.updateMany === "function") {
      await tx.fanObservationReadLease.updateMany({
        where: { deliveryId: delivery.id, deviceId: input.deviceId, leaseRevision: input.leaseRevision },
        data: { expiresAt: new Date(now.getTime() + FAN_OBSERVATION_READ_LEASE_TTL_MS) },
      });
    }
    return { ok: true, id: delivery.id, leaseRevision: delivery.leaseRevision, leaseUntil: nextLeaseUntil };
  }, { timeout: 30_000 });
}

async function startActionDelivery(input) {
  const running = await runDbTransaction(prisma, async (tx) => {
    // attemptStartedAt remains rollout compatibility only for deliveries that
    // were already RUNNING before this server cutover. For every newly-started
    // profile-reading action the Backend itself marks post-provider-read tokens
    // mandatory; client capability input is informational, never chronology authority.
    const now = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
    const delivery = await requireLease({ ...input, db: tx, lockAccess: true, billingAdmission: true });
    const reconciliationLease = deliveryRequiresReconciliation(delivery);
    if (!reconciliationLease) await assertDeliveryControl(delivery, { db: tx });
    if (delivery.notBefore.getTime() > now.getTime()) throw new ActionDeliveryError("DELIVERY_NOT_DUE", "Delivery is not due yet");
    if (delivery.status === "RUNNING") return delivery;
    if (delivery.status === "COMMITTING") throw new ActionDeliveryError("DELIVERY_ALREADY_COMMITTING", "Delivery already crossed the write commit boundary");
    const updated = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, status: "CLAIMED", leaseRevision: input.leaseRevision, claimedByDeviceId: input.deviceId },
      data: { status: "RUNNING", lastCheckedAt: now, result: { ...object(delivery.result), ...(reconciliationLease ? { outcomeState: "RECONCILE_REQUIRED", reconciliationStartedAt: object(delivery.result).reconciliationStartedAt || delivery.writeCommitAt?.toISOString?.() || now.toISOString() } : { attemptStartedAt: now.toISOString() }), ...(PROFILE_OBSERVATION_ACTION_TYPES.has(String(delivery.actionType || "")) ? { profileObservationTokenVersion: 1, profileObservationReadLeaseVersion: 1 } : {}), attemptLeaseRevision: delivery.leaseRevision } },
    });
    if (!updated.count) throw new ActionDeliveryError("DELIVERY_LEASE_STALE", "Delivery changed before start");
    const current = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    await updateModuleCandidateProgress(current, reconciliationLease ? "RECONCILE_REQUIRED" : "RUNNING", null, tx);
    return current;
  }, { timeout: 30_000 });
  return { ok: true, delivery: running };
}

async function validateActionDelivery(input) {
  const delivery = await requireLease(input);
  if (deliveryRequiresReconciliation(delivery)) return { ok: true, id: delivery.id, status: delivery.status, leaseRevision: delivery.leaseRevision, reconciliationRequired: true };
  const control = await assertDeliveryControl(delivery);
  const checkedAt = await dbAuthorityNow({db: prisma, fallbackNow: new Date()});
  if (delivery.moduleKey === "follow_back") {
    const validation = await validateFollowBackDeliveryCurrent({
      db: prisma,
      delivery,
      settings: normalizeFollowBackSettings(control.modules.follow_back.settings),
      now: checkedAt,
    });
    if (validation.ok && ["CLAIMED","RUNNING"].includes(delivery.status)) {
      const wait = await followBackBudgetWait(prisma, delivery, control);
      if (wait) {
        const deferred = await runDbTransaction(prisma, async tx => {
          await lockAutomationWriteCommitFence({ db: tx, agencyId: delivery.agencyId, creatorId: delivery.creatorId });
          const current = await requireLease({ ...input, db: tx, lockAccess: true });
          if (!["CLAIMED", "RUNNING"].includes(current.status) || deliveryRequiresReconciliation(current)) return null;
          const liveControl = await assertDeliveryControl(current, { db: tx });
          const serverNow = await dbAuthorityNow({ db: tx });
          const liveWait = await followBackBudgetWait(tx, current, liveControl);
          if (!liveWait) return null;
          await deferDailyQuotaDelivery({ db: tx, delivery: current, admission: { ...liveWait, serverNow } });
          return liveWait;
        });
        if (deferred) throw validationActionError(delivery, deferred, "FOLLOW_BACK_VALIDATION_FAILED", "Follow Back daily limit reached");
      }
    }
    if (validation.ok === false) {
      if (validation.refreshRequired === true) await scheduleValidationFanRefresh(delivery, validation, "validate");
      throw validationActionError(delivery, validation, "FOLLOW_BACK_VALIDATION_FAILED", "Follow Back delivery validation failed");
    }
  }
  if (delivery.moduleKey === "bumps") {
    const now = await dbAuthorityNow({ db: prisma, fallbackNow: new Date() });
    const validation = await validateBumpDelivery({ delivery, control, now });
    if (validation.ok === false) {
      if (validation.refreshRequired === true) await scheduleValidationFanRefresh(delivery, validation, "validate");
      await applyBumpValidationTransition(delivery, validation, now, { userId: input.userId });
      throw validationActionError(delivery, validation, "BUMP_VALIDATION_FAILED", "Bump delivery validation failed");
    }
  }
  if (delivery.moduleKey === "likes") {
    const validation = await validateLikeDelivery({ delivery, control, now: checkedAt });
    if (validation.ok === false) {
      if (validation.refreshRequired === true) await scheduleValidationFanRefresh(delivery, validation, "validate");
      await applyLikeValidationTransition(delivery, validation, checkedAt, { userId: input.userId });
      throw validationActionError(delivery, validation, "LIKE_VALIDATION_FAILED", "Like delivery validation failed");
    }
  }
  if (delivery.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY) {
    const validation = await validateFollowAutomationDelivery({ delivery, control, now: checkedAt });
    if (validation.ok === false) {
      if (validation.refreshRequired === true) await scheduleValidationFanRefresh(delivery, validation, "validate");
      await applyFollowAutomationValidationTransition(delivery, validation, checkedAt, { userId: input.userId });
      throw validationActionError(delivery, validation, "FOLLOW_AUTOMATION_VALIDATION_FAILED", "Follow Automation delivery validation failed");
    }
  }
  if (delivery.moduleKey === SFS_MODULE_KEY) {
    const validation = await validateSfsDelivery({ delivery, control, now: checkedAt });
    if (validation.ok === false) {
      if (validation.refreshRequired === true) await scheduleValidationFanRefresh(delivery, validation, "validate");
      await applySfsValidationTransition(delivery, validation, checkedAt, { userId: input.userId });
      throw validationActionError(delivery, validation, "SFS_VALIDATION_FAILED", "SFS delivery validation failed");
    }
  }
  return { ok: true, id: delivery.id, status: delivery.status, leaseRevision: delivery.leaseRevision, control: control.effective };
}

function dailyQuotaKind(delivery) {
  if (delivery?.originKind !== "AUTOMATION") return null;
  if (delivery.moduleKey === "bumps" && delivery.actionType === "SEND_MESSAGE") return "BUMPS_SEND";
  if (delivery.moduleKey !== SFS_MODULE_KEY) return null;
  return ({ SFS_FOLLOW_TARGET: "SFS_FOLLOW", SFS_LIKE_COMMENT: "SFS_COMMENT_LIKE",
    SFS_COMMENT_POST: "SFS_COMMENT_TEMPLATE" })[delivery.actionType] || null;
}

async function dailyQuotaDefinition({ db, delivery, control }) {
  const quotaKind = dailyQuotaKind(delivery);
  if (!quotaKind) return null;
  if (quotaKind === "BUMPS_SEND") return { quotaKind, limit: control.modules.bumps.settings.dailyLimit };
  const settings = control.modules.sfs.settings;
  if (quotaKind === "SFS_FOLLOW") return { quotaKind, limit: settings.dailyLimit };
  if (quotaKind === "SFS_COMMENT_LIKE") return { quotaKind, limit: settings.commentLikesDailyCap,
    unlimited: settings.commentLikesDailyCap === 0 };
  const templateId = clean(object(delivery.payload).templateId, 160);
  const tasks = templateId ? await db.$queryRawUnsafe(`SELECT "id","rules" FROM "AutomationTask"
    WHERE "id"=$1 AND "agencyId"=$2 AND "creatorId"=$3 AND "type"='sfs_comment' FOR SHARE`,
  templateId, delivery.agencyId, delivery.creatorId) : [];
  if (!tasks.length) throw new ActionDeliveryError("DAILY_QUOTA_TEMPLATE_REQUIRED", "The queued SFS comment has no authoritative template quota");
  const value = Number(object(tasks[0].rules).dailyUseLimit);
  const rule = require("./automation-settings-contract").AUTOMATION_RULES.sfsTemplate.dailyUseLimit;
  const limit = Number.isFinite(value) ? Math.max(rule.min, Math.min(rule.max, Math.floor(value))) : rule.default;
  return { quotaKind, quotaKey: templateId, limit };
}

async function deferDailyQuotaDelivery({ db, delivery, admission }) {
  const code = admission.code || "daily_limit";
  const now = new Date(admission.quota?.serverNow ?? admission.serverNow);
  const retryAt = new Date(admission.retryAt || admission.quota.nextResetAt);
  const changed = await db.automationDelivery.updateMany({
    where: { id: delivery.id, status: delivery.status, leaseRevision: delivery.leaseRevision,
      writeCommitRevision: delivery.writeCommitRevision, claimedByDeviceId: delivery.claimedByDeviceId,
      leaseTokenHash: delivery.leaseTokenHash },
    data: { status: "RETRY_SCHEDULED", notBefore: retryAt, lastCheckedAt: now, finishedAt: null,
      failureCode: code, failureCategory: null, reportedFailureCategory: null, lastError: null,
      claimedByDeviceId: null, claimedAt: null, claimUntil: null, leaseTokenHash: null,
      leaseRevision: { increment: 1 }, attempts: Math.max(0, delivery.attempts - 1),
      result: { ...object(delivery.result), ...(admission.quota ? { dailyQuota: admission.quota } : {}),
        quotaWait: { code, retryAt: retryAt.toISOString() } } },
  });
  if (!changed.count) throw new ActionDeliveryError("DELIVERY_LEASE_STALE", "Delivery changed before its daily quota deferral");
  if (typeof db.fanObservationReadLease?.deleteMany === "function") await db.fanObservationReadLease.deleteMany({ where: { deliveryId: delivery.id } });
  const current = await db.automationDelivery.findUnique({ where: { id: delivery.id } });
  await updateModuleCandidateProgress(current, "RETRY_SCHEDULED", code, db);
  return { ok: true, decision: "WAITING", code,
    id: delivery.id, deliveryStatus: "RETRY_SCHEDULED", retryAt,
    ...(admission.quota ? { protocol: DAILY_QUOTA_PROTOCOL, quota: admission.quota } : {}) };
}

async function releaseUnusedWriteInTransaction({ db, input, system = false }) {
  const initial = await db.automationDelivery.findUnique({ where: { id: input.deliveryId } });
  if (!initial || !dailyQuotaKind(initial)) throw new ActionDeliveryError("DELIVERY_NOT_FOUND", "Quota delivery not found", 404);
  if (!system) {
    const { device, member } = await requireOwnedSeniorDevice({ userId: input.userId, deviceId: input.deviceId, db });
    if (device.agencyId !== initial.agencyId) throw new ActionDeliveryError("DELIVERY_DEVICE_AGENCY_MISMATCH", "Delivery belongs to another agency", 403);
    await requireCreatorAccess({ agencyId: initial.agencyId, member, creatorId: initial.creatorId, db });
  }
  await lockCleanupMutation(db, initial);
  await lockAutomationWriteCommitFence({ db, agencyId: initial.agencyId, creatorId: initial.creatorId });
  await db.$queryRawUnsafe('SELECT "id" FROM "AutomationDelivery" WHERE "id"=$1 FOR UPDATE', initial.id);
  const delivery = await db.automationDelivery.findUnique({ where: { id: initial.id } });
  const released = await releaseUnusedDailyQuota({ db, agencyId: delivery.agencyId, creatorId: delivery.creatorId,
    deliveryId: delivery.id, writeCommitRevision: input.writeCommitRevision,
    grantId: input.quotaGrantId, gatePermitId: input.gatePermitId, userId: input.userId, deviceId: input.deviceId });
  if (released.duplicate) return { ok: true, protocol: DAILY_QUOTA_PROTOCOL, decision: "WAITING",
    code: "quota_grant_unused", duplicate: true, deliveryStatus: delivery.status,
    willRetry: delivery.status === "RETRY_SCHEDULED",
    id: delivery.id, quotaGrantId: input.quotaGrantId, gatePermitId: input.gatePermitId,
    writeCommitRevision: input.writeCommitRevision,
    ...(released.quota ? { quota: released.quota } : {}) };
  if (delivery.status === "COMPLETED") throw new ActionDeliveryError("DAILY_QUOTA_ALREADY_COMPLETED", "A completed write cannot be released as unused");
  const now = await dbAuthorityNow({ db, fallbackNow: new Date() });
  const prior = object(delivery.result);
  const { messageSettlement: _message, commentSettlement: _comment, reconciliationStartedAt: _reconciliation,
    quotaWait: _wait, ...rest } = prior;
  const stopped = delivery.status === "CANCELED" || delivery.status === "PAUSED" || prior.stopAfterReconciliation === true;
  const closedUnknown = delivery.status === "FAILED" && (delivery.failureCode === "outcome_unresolved_do_not_retry"
    || prior.outcomeState === "UNRESOLVED_DO_NOT_RETRY");
  const fanEpisode = delivery.moduleKey === "bumps" && delivery.actionType === "SEND_MESSAGE"
    ? await db.automationBumpFanState.findUnique({ where: { creatorId_fanId: { creatorId: delivery.creatorId, fanId: delivery.fanId } } }) : null;
  const supersededBump = fanEpisode && (Number(fanEpisode.sendGeneration) > Number(delivery.generation)
    || (fanEpisode.pendingDeliveryId && fanEpisode.pendingDeliveryId !== delivery.id));
  const retry = !stopped && !supersededBump && (["COMMITTING", "RECONCILE_REQUIRED", "RUNNING"].includes(delivery.status) || closedUnknown);
  const status = retry ? "RETRY_SCHEDULED" : delivery.status;
  const changed = await db.automationDelivery.updateMany({
    where: { id: delivery.id, status: delivery.status, writeCommitRevision: input.writeCommitRevision,
      leaseRevision: delivery.leaseRevision },
    data: { status, writeCommitAt: null, failureCode: retry || supersededBump ? "quota_grant_unused" : delivery.failureCode,
      failureCategory: null, reportedFailureCategory: null, lastError: retry || supersededBump ? null : delivery.lastError,
      notBefore: retry ? now : delivery.notBefore, finishedAt: retry ? null : delivery.finishedAt,
      claimedByDeviceId: null, claimedAt: null, claimUntil: null, leaseTokenHash: null,
      leaseRevision: { increment: 1 }, attempts: Math.max(0, delivery.attempts - 1), lastCheckedAt: now,
      result: { ...rest, outcomeState: "PROVEN_NO_EFFECT", writeReachedWire: false, provenNoEffect: true,
        quotaNoStart: { grantId: input.quotaGrantId, gatePermitId: input.gatePermitId,
          writeCommitRevision: input.writeCommitRevision, releasedAt: now.toISOString() },
        ...(released.quota ? { dailyQuota: released.quota } : {}) } },
  });
  if (!changed.count) throw new ActionDeliveryError("DELIVERY_LEASE_STALE", "Delivery changed before unused write recovery");
  if (typeof db.fanObservationReadLease?.deleteMany === "function") await db.fanObservationReadLease.deleteMany({ where: { deliveryId: delivery.id } });
  const current = await db.automationDelivery.findUnique({ where: { id: delivery.id } });
  await resolveBumpPotentialEffect({ db, delivery: current, resolution: "PROVEN_NO_EFFECT" });
  if (retry) await updateModuleCandidateProgress(current, "RETRY_SCHEDULED", "quota_grant_unused", db);
  return { ok: true, protocol: DAILY_QUOTA_PROTOCOL, decision: "WAITING", code: "quota_grant_unused",
    duplicate: false, deliveryStatus: status, willRetry: status === "RETRY_SCHEDULED", retryAt: retry ? now : null,
    id: delivery.id, quotaGrantId: input.quotaGrantId, gatePermitId: input.gatePermitId,
    writeCommitRevision: input.writeCommitRevision,
    ...(released.quota ? { quota: released.quota } : {}) };
}

async function releaseUnusedWriteActionDelivery(input) {
  if (input.quotaProtocol !== DAILY_QUOTA_PROTOCOL) throw new ActionDeliveryError("DAILY_QUOTA_VERSION_REQUIRED", "Update Desktop to use execution-day quota admission", 426);
  return runDbTransaction(prisma, db => releaseUnusedWriteInTransaction({ db, input }), { timeout: 30_000 });
}

async function recoverUnusedDailyQuotaWrites({ db = prisma, agencyId = null, creatorIds = null } = {}) {
  const rows = await findProvablyUnusedDailyQuotaGrants({ db, agencyId, creatorIds, limit: 100 });
  let recovered = 0;
  for (const row of rows) {
    try {
      const result = await runDbTransaction(db, tx => releaseUnusedWriteInTransaction({ db: tx, system: true,
        input: { deliveryId: row.deliveryId, writeCommitRevision: row.writeCommitRevision,
          quotaGrantId: row.grantId, gatePermitId: row.gatePermitId, userId: row.userId, deviceId: row.deviceId } }), { timeout: 30_000 });
      if (!result.duplicate) recovered += 1;
    } catch (error) {
      // A concurrent settlement/recovery may win after the bounded discovery.
      if (!["DELIVERY_NOT_FOUND", "DELIVERY_LEASE_STALE", "AUTOMATION_QUOTA_DELIVERY_STALE", "DAILY_QUOTA_ALREADY_COMPLETED"].includes(error?.code)) throw error;
    }
  }
  return { recovered };
}

async function prepareWriteActionDelivery(input) {
  try {
    const outcome = await runDbTransaction(prisma, async (tx) => {
    let delivery = await requireLease({ ...input, db: tx, lockAccess: true, billingAdmission: true });
    await lockAutomationWriteCommitFence({ db: tx, agencyId: delivery.agencyId, creatorId: delivery.creatorId });
    // The control writer holds the same transaction-scoped fence. Re-read the
    // lease after acquiring it so a queued control/revoke transition cannot
    // race a stale pre-lock delivery snapshot into COMMITTING.
    delivery = await requireLease({ ...input, db: tx, lockAccess: true });
    const quotaKind = dailyQuotaKind(delivery);
    if (quotaKind && input.quotaProtocol !== DAILY_QUOTA_PROTOCOL) {
      throw new ActionDeliveryError("DAILY_QUOTA_VERSION_REQUIRED", "Update Desktop before issuing an execution-day write permit", 426);
    }
    if (quotaKind && !clean(input.gatePermitId, 200)) throw new ActionDeliveryError("DAILY_QUOTA_GATE_PERMIT_REQUIRED", "Execution-day admission requires an unused provider gate permit", 400);
    if (input.messageSettlementVersion === 1 && !isMessageDelivery(delivery)) {
      throw new ActionDeliveryError("ACTION_MESSAGE_SETTLEMENT_SCOPE_INVALID", "Message receipt protocol requires a Bump send", 400);
    }
    if (input.commentSettlementVersion === 1 && !isCommentDelivery(delivery)) {
      throw new ActionDeliveryError("ACTION_COMMENT_SETTLEMENT_SCOPE_INVALID", "Comment receipt protocol requires an SFS comment send", 400);
    }
    if (isCommentDelivery(delivery) && input.commentSettlementVersion !== 1) {
      throw new ActionDeliveryError("ACTION_COMMENT_SETTLEMENT_VERSION_REQUIRED", "Update Desktop before issuing another SFS comment: durable exact receipts are required", 409);
    }
    if (delivery.status === "COMMITTING" && delivery.writeCommitAt) {
      if (quotaKind || input.messageSettlementVersion === 1 || input.commentSettlementVersion === 1) throw new ActionDeliveryError("DELIVERY_ALREADY_COMMITTING", "Send already crossed the write commit boundary");
      return { ok: true, duplicate: true, id: delivery.id, status: delivery.status, leaseRevision: delivery.leaseRevision, writeCommitRevision: delivery.writeCommitRevision, writeCommitAt: delivery.writeCommitAt };
    }
    if (deliveryRequiresReconciliation(delivery)) throw new ActionDeliveryError("DELIVERY_RECONCILIATION_REQUIRED", "Delivery must prove the previous external write outcome before another write permit");
    if (delivery.status !== "RUNNING") throw new ActionDeliveryError("DELIVERY_NOT_RUNNING", `Delivery status is ${delivery.status}`);
    const control = await assertDeliveryControl(delivery, { db: tx });
    let now = (await assertBillingWriteAdmission({ db: tx, agencyId: delivery.agencyId, creatorId: delivery.creatorId })).now;
    let fanCurrentFence = null;
    let likeCandidate;
    if (delivery.moduleKey === "follow_back") {
      const validation = await validateFollowBackDeliveryCurrent({
        db: tx,
        delivery,
        settings: normalizeFollowBackSettings(control.modules.follow_back.settings),
        now,
      });
      if (validation.ok === false) throw validationActionError(delivery, validation, "FOLLOW_BACK_VALIDATION_FAILED", "Follow Back delivery validation failed");
      fanCurrentFence = validation.fanCurrentFence || fanCurrentFence;
    }
    if (delivery.moduleKey === "bumps") {
      const validation = await validateBumpDelivery({ delivery, control, now, db: tx });
      if (validation.ok === false) {
        await applyBumpValidationTransition(delivery, validation, now, null, tx);
        return { bumpDenied: validation, delivery };
      }
      fanCurrentFence = validation.fanCurrentFence || fanCurrentFence;
    }
    if (delivery.moduleKey === "likes") {
      const validation = await validateLikeDelivery({ delivery, control, now, db: tx, lockCandidate: true });
      if (isLimitWait(validation)) return deferDailyQuotaDelivery({db:tx, delivery, admission:{serverNow:now, ...validation}});
      if (validation.code === "content_too_old") {
        await applyLikeValidationTransition(delivery, validation, now, null, tx);
        return { likeDenied: validation, delivery };
      }
      if (validation.ok === false) throw validationActionError(delivery, validation, "LIKE_VALIDATION_FAILED", "Like delivery validation failed");
      likeCandidate = validation.candidate;
      fanCurrentFence = validation.fanCurrentFence || fanCurrentFence;
    }
    if (delivery.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY) {
      const validation = await validateFollowAutomationDelivery({ delivery, control, now, db: tx });
      if (isLimitWait(validation)) return deferDailyQuotaDelivery({db:tx, delivery, admission:{serverNow:now, ...validation}});
      if (validation.ok === false) throw validationActionError(delivery, validation, "FOLLOW_AUTOMATION_VALIDATION_FAILED", "Follow Automation delivery validation failed");
      fanCurrentFence = validation.fanCurrentFence || fanCurrentFence;
    }
    if (delivery.moduleKey === SFS_MODULE_KEY) {
      const validation = await validateSfsDelivery({ delivery, control, now, db: tx });
      if (validation.ok === false) {
        const error = validationActionError(delivery, validation, "SFS_VALIDATION_FAILED", "SFS delivery validation failed");
        if (["already_followed", "sfs_comments_disabled", "sfs_comment_likes_disabled", "template_disabled", "template_unavailable",
          "template_repeat_forbidden", "template_predecessor_pending"].includes(validation.code)) error.sfsTerminal = { delivery, validation };
        throw error;
      }
      fanCurrentFence = validation.fanCurrentFence || fanCurrentFence;
    }
    if (fanCurrentFence) {
      const currentFence = await assertFanCurrentFieldFence({ db: tx, agencyId: delivery.agencyId, fence: fanCurrentFence });
      if (currentFence.ok === false) {
        const error = new ActionDeliveryError("FAN_CURRENT_COMMIT_FENCE_STALE", "Required fan current fields changed before write commit permit");
        error.fanCurrentChangedFields = currentFence.changedFields || [];
        throw error;
      }
    }
    const quotaDefinition = await dailyQuotaDefinition({ db: tx, delivery, control });
    // Re-read the DB clock after potentially slow consumer validation. The Agency
    // share lock acquired before membership prevents a concurrent hold/refund.
    now = (await assertBillingWriteAdmission({ db: tx, agencyId: delivery.agencyId, creatorId: delivery.creatorId })).now;
    if (delivery.moduleKey === "follow_back") {
      const wait = await followBackBudgetWait(tx, delivery, control);
      if (wait) return deferDailyQuotaDelivery({ db: tx, delivery, admission: { ...wait, serverNow: now } });
    }
    if (delivery.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY) {
      const wait = await followBudgetWait({db:tx,delivery,settings:control.modules.follow.settings});
      if (wait) return deferDailyQuotaDelivery({db:tx,delivery,admission:wait});
    }
    if (likeCandidate && likeContentTooOld(likeCandidate, control.modules.likes.settings, now)) {
      const validation = { ok: false, terminal: true, status: "SKIPPED", code: "content_too_old" };
      await applyLikeValidationTransition(delivery, validation, now, null, tx);
      return { likeDenied: validation, delivery };
    }
    // Claim-time pacing is discovery only. A different admitted attempt or a
    // changed interval must be rechecked under the shared physical-write fence.
    const retryAt = await claimPacingRetryAt({ delivery, workspaceSettings: control.workspace.settings,
      actionSettings: deliveryPacingSettings(delivery, control), now, db: tx });
    if (retryAt) {
      // A WAITING reply must match the desktop's quota protocol even though
      // the timing fence, not the daily budget, caused this deferral.
      const quota = quotaDefinition ? await readDailyQuota({db:tx,agencyId:delivery.agencyId,
        creatorId:delivery.creatorId, ...quotaDefinition}) : null;
      return deferDailyQuotaDelivery({db:tx, delivery, admission:{code:"write_pacing", retryAt, serverNow:now, quota}});
    }
    // Transaction-local proof for the DB release fence. Set only after current
    // consumer/access/field validation; old replicas cannot mint a new permit.
    await tx.$executeRawUnsafe(
      "SELECT set_config('onlinod.phase3_fan_consumer_generation',$1,true)",
      "phase3_fan_consumer_v1_current_bounded",
    );

    // Online TTL/CAS reads the DB clock after its row locks. The quota clock is
    // sampled afterwards; a denied budget rolls this private transition back.
    if (quotaDefinition) await tx.$executeRawUnsafe("SAVEPOINT automation_daily_quota_prepare");
    let committing;
    if (isOnlineBumpSend(delivery)) {
      committing = await commitOnlineBumpWrite({ db: tx, delivery,
        deviceId: input.deviceId, leaseToken: input.leaseToken, leaseRevision: input.leaseRevision,
        ttlMs: control.modules.bumps.settings.onlineObservationTtlMs });
      if (!committing) throw new ActionDeliveryError("DELIVERY_COMMIT_PERMIT_STALE", "Delivery changed before write commit permit");
      if (committing.status === "SKIPPED") {
        if (quotaDefinition) await tx.$executeRawUnsafe("RELEASE SAVEPOINT automation_daily_quota_prepare");
        await finalizeBumpTerminal({ delivery: committing, status: "SKIPPED", failureCode: "stale_candidate", db: tx });
        return { bumpDenied: { ok: false, terminal: true, status: "SKIPPED", code: "stale_candidate" }, delivery };
      }
    } else {
      const changed = await tx.automationDelivery.updateMany({
        where: { id: delivery.id, status: "RUNNING", claimedByDeviceId: input.deviceId, leaseTokenHash: hashToken(input.leaseToken), leaseRevision: input.leaseRevision, claimUntil: { gt: now } },
        data: { status: "COMMITTING", writeCommitRevision: { increment: 1 }, writeCommitAt: now, lastCheckedAt: now,
          result: { ...object(delivery.result), writeCommitGrantedAt: now.toISOString(), writeCommitLeaseRevision: delivery.leaseRevision } },
      });
      if (!changed.count) throw new ActionDeliveryError("DELIVERY_COMMIT_PERMIT_STALE", "Delivery changed before write commit permit");
      committing = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    }
    let admission = null;
    if (quotaDefinition) {
      admission = await reserveDailyQuota({ db: tx, agencyId: delivery.agencyId, creatorId: delivery.creatorId,
        deliveryId: delivery.id, writeCommitRevision: committing.writeCommitRevision,
        gatePermitId: input.gatePermitId, userId: input.userId, deviceId: input.deviceId, ...quotaDefinition });
      if (!admission.ok) {
        await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT automation_daily_quota_prepare");
        await tx.$executeRawUnsafe("RELEASE SAVEPOINT automation_daily_quota_prepare");
        if (admission.terminal && admission.code === "stale_candidate") {
          const validation = { ok: false, terminal: true, status: "SKIPPED", code: "stale_candidate" };
          await applyBumpValidationTransition(delivery, validation, new Date(admission.quota.serverNow), null, tx);
          return { bumpDenied: validation, delivery };
        }
        if (admission.waiting || admission.code === "daily_limit") return deferDailyQuotaDelivery({ db: tx, delivery, admission });
        throw new ActionDeliveryError(admission.code || "DAILY_QUOTA_ADMISSION_FAILED", "Execution-day quota admission was not granted");
      }
      await tx.$executeRawUnsafe("RELEASE SAVEPOINT automation_daily_quota_prepare");
    }
    // The locked field versions cannot change. A deadline can still pass while
    // quota or pacing waits for a lock. Roll back the private permit and debit.
    if (fanCurrentFence?.validUntil && await dbAuthorityNow({db:tx}) >= fanCurrentFence.validUntil) {
      const error = new ActionDeliveryError("FAN_CURRENT_COMMIT_FENCE_STALE", "Subscription expired before write commit permit");
      error.fanCurrentChangedFields = ["fanSubscriptionExpiresAt"];
      throw error;
    }
    return { ok: true, duplicate: false, id: committing.id, status: committing.status,
      leaseRevision: committing.leaseRevision, writeCommitRevision: committing.writeCommitRevision, writeCommitAt: committing.writeCommitAt,
      ...(admission ? { protocol: DAILY_QUOTA_PROTOCOL, decision: "GRANTED", grant: admission.grant, quota: admission.quota } : {}),
      ...(input.messageSettlementVersion === 1 ? await mintActionMessageSettlement({ db: tx, delivery: committing, deviceId: input.deviceId }) : {}),
      ...(input.commentSettlementVersion === 1 ? await mintActionCommentSettlement({ db: tx, delivery: committing, deviceId: input.deviceId }) : {}) };
    }, { timeout: 30_000 });
    // Denial is returned through COMMIT so the terminal/retry transition and fan
    // reservation cleanup survive; the HTTP error is emitted only afterwards.
    if (outcome.likeDenied) throw validationActionError(outcome.delivery, outcome.likeDenied, "LIKE_VALIDATION_FAILED", "Like delivery validation failed");
    if (outcome.bumpDenied) throw validationActionError(outcome.delivery, outcome.bumpDenied, "BUMP_VALIDATION_FAILED", "Bump delivery validation failed");
    return outcome;
  } catch (error) {
    if (error?.sfsTerminal?.delivery && error?.sfsTerminal?.validation) {
      await applySfsValidationTransition(error.sfsTerminal.delivery, error.sfsTerminal.validation, new Date(), { userId: input.userId });
    }
    if (error?.fanRefresh?.delivery && error?.fanRefresh?.validation) {
      await scheduleValidationFanRefresh(error.fanRefresh.delivery, error.fanRefresh.validation, "prepare_write");
    }
    throw error;
  }
}

function relationshipEffectRefreshTarget(delivery) {
  if (!delivery?.creatorId || !(delivery.targetId || delivery.fanId)) return null;
  const result = object(delivery.result);
  if (result.fanDataReconcileRequired !== true) return null;
  const action = String(delivery.actionType || "");
  const code = String(result.code || delivery.failureCode || "").trim().toLowerCase();
  // SFS compensation ownership is stricter than desired-state observation.
  // An ambiguous/already-followed completion may prove current provider state via
  // USER_PROFILE feedback, but it must never masquerade as a known owned write.
  if (action === "SFS_FOLLOW_TARGET" && code !== "followed") return null;
  if (!["FOLLOW_BACK", "FOLLOW_FAN", "SFS_FOLLOW_TARGET", "UNFOLLOW_FAN", "SFS_UNFOLLOW_TARGET"].includes(action)) return null;
  return {
    agencyId: delivery.agencyId,
    creatorId: delivery.creatorId,
    onlyFansUserId: delivery.targetId || delivery.fanId,
    deliveryId: delivery.id,
    generation: delivery.generation,
    effectCausalLowerAt: clean(result.effectCausalLowerAt, 120),
    effectCausalUpperAt: clean(result.effectCausalUpperAt, 120),
  };
}

function relationshipEffectRefreshRequest(delivery) {
  const target = relationshipEffectRefreshTarget(delivery);
  if (!target) return null;
  return {
    agencyId: target.agencyId,
    creatorId: target.creatorId,
    onlyFansUserIds: [target.onlyFansUserId],
    reason: "automation_relationship_effect_reconcile",
    priority: 110,
    params: {
      causalBarrierKey: `automation-effect:${target.deliveryId}`,
      sourceDeliveryId: target.deliveryId,
      generation: target.generation,
      relationshipRecheckVersion: 1,
      fanDataProfileMaxAttempts: 1,
      refreshFields: ["creatorFollowsFan"],
      effectCausalLowerAt: target.effectCausalLowerAt,
      effectCausalUpperAt: target.effectCausalUpperAt,
    },
  };
}

async function ensureRelationshipEffectFanRefresh(delivery) {
  const target = relationshipEffectRefreshTarget(delivery);
  if (!target) return null;
  // The durable request committed with the effect. Losing this immediate
  // dispatch is safe: bounded maintenance also processes READY rows.
  try {
    return await require("./fan-relationship-recheck").maintainRelationshipRechecks({
      db: prisma, deliveryId: target.deliveryId, limit: 1,
    });
  } catch {
    return null;
  }
}

async function updateCandidateFromTerminal(delivery, status, failureCode, db = prisma) {
  if (delivery.moduleKey !== "follow_back" || !delivery.targetId) return;
  const candidateState = status === "COMPLETED"
    ? "FOLLOWED"
    : status === "SKIPPED"
      ? (failureCode === "already_followed" ? "FOLLOWED" : "SKIPPED")
      : status;
  await db.followBackCandidate.updateMany({
    where: { agencyId: delivery.agencyId, creatorId: delivery.creatorId, fanId: delivery.targetId,
      generation: delivery.generation, OR: [{ latestDeliveryId: null }, { latestDeliveryId: delivery.id }] },
    data: {
      state: candidateState,
      creatorFollowsFan: status === "COMPLETED" || failureCode === "already_followed" ? true : undefined,
      latestDeliveryId: delivery.id,
      latestActionType: delivery.actionType,
      latestStatus: status,
      latestError: status === "COMPLETED" || failureCode === "already_followed" ? null : failureCode || null,
      eligibilityReason: status === "COMPLETED" || failureCode === "already_followed" ? "already_followed" : undefined,
    },
  });
}

async function completeActionDelivery(input) {
  const delivery = await requireLease({ ...input, allowTerminal: true, allowCommittedSettlement: true });
  if (TERMINAL_STATUSES.includes(delivery.status)) {
    await ensureRelationshipEffectFanRefresh(delivery);
    return { ok: true, duplicate: true, delivery };
  }
  const now = await dbAuthorityNow({db: prisma, fallbackNow: new Date()});
  const clientResult = preserveBumpPotentialEffect(delivery, relation.untrustedResult(object(input.result)));
  const effectTime = buildAutomationEffectTimeEvidence(delivery, clientResult, now);
  const result = preserveCommentSettlement(delivery, preserveMessageSettlement(delivery, sanitizeAutomationSettlementResult(clientResult, effectTime)));
  const outcomeCode = clean(input.outcomeCode, 120) || clean(result.code, 120) || null;
  const preflightReceipt = relation.mandatory(delivery) && input.status !== "SKIPPED" &&
    (String(outcomeCode).toLowerCase() === "already_unfollowed" || String(result.code).toLowerCase() === "already_unfollowed");
  if (preflightReceipt) {
    const proof = relation.evidence(delivery,result);
    if (!proof) return failActionDelivery({ ...input, failureCode:relation.UNKNOWN,
      result:{phase:"unfollow_preflight"}, error:relation.UNKNOWN });
    result.relationshipProof = proof;
  }
  // Preserve the accepted SFS outcome in the durable receipt used by cleanup
  // handoff and retirement, including clients that send outcomeCode separately.
  if(delivery.moduleKey===SFS_MODULE_KEY&&outcomeCode)result.code=outcomeCode.trim().toLowerCase();
  // Older clients may pass the pre-existing reaction only as outcomeCode.
  if (delivery.moduleKey === "likes" && delivery.actionType === "LIKE_POST" && outcomeCode) {
    result.code = outcomeCode.trim().toLowerCase();
  }
  if (isCommentDelivery(delivery)) {
    const preflightSkip = input.status === "SKIPPED" && !delivery.writeCommitAt
      && outcomeCode === "already_commented" && result.preflight === true;
    const ownership = object(result.commentOwnership);
    const expectedPostId = clean(object(delivery.payload).postId || delivery.targetId, 180);
    const operationId = delivery.idempotencyKey || delivery.id;
    const ownershipMatches = result.commentOwnership === undefined || (ownership.kind === "PROVIDER_COMMENT_ACK"
      && ownership.operationId === operationId && ownership.commentId === result.commentId
      && (ownership.postId === undefined || ownership.postId === expectedPostId));
    const exactLegacyAck = delivery.status === "COMMITTING" && delivery.writeCommitAt
      && !object(delivery.result).commentSettlement
      && input.status !== "SKIPPED" && outcomeCode === "commented"
      && Number.isInteger(Number(result.status)) && Number(result.status) >= 200 && Number(result.status) < 300
      && expectedPostId && expectedPostId === clean(delivery.targetId, 180)
      && clean(result.commentId, 180) && clean(result.postId, 180) === expectedPostId
      && result.endpointKey === "posts.comments.create" && result.recoveredByVerification === false
      && (result.operationId === undefined || result.operationId === operationId) && ownershipMatches;
    if (!preflightSkip && !exactLegacyAck) {
      throw new ActionDeliveryError("ACTION_COMMENT_EXACT_RECEIPT_REQUIRED", "A comment requires its exact provider acknowledgement; matching text or author cannot settle this operation");
    }
  }
  let terminalStatus = input.status === "SKIPPED" ? "SKIPPED" : "COMPLETED";
  if (delivery.moduleKey === SFS_MODULE_KEY && delivery.actionType === "SFS_FOLLOW_TARGET" && String(outcomeCode || "").trim().toLowerCase() !== "followed") {
    terminalStatus = "SKIPPED";
  }
  const finalDelivery = await runDbTransaction(prisma, async (tx) => {
    await lockCleanupMutation(tx,delivery);
    if (followBackTarget.isFollowBack(delivery)) await lockAutomationWriteCommitFence({db:tx,agencyId:delivery.agencyId,creatorId:delivery.creatorId});
    await lockDeliveryExecutionAccess({ db: tx, delivery, userId: input.userId });
    const changed = await tx.automationDelivery.updateMany({
      where: {
        id: delivery.id,
        ...(preflightReceipt ? {result:{equals:delivery.result}} : {}),
        // Preparing a send preserves the lease revision. Bind the outcome to
        // the observed write generation too, so a pre-commit result cannot
        // erase a capability minted while this request waited for its locks.
        status: delivery.status,
        writeCommitRevision: delivery.writeCommitRevision,
        claimedByDeviceId: input.deviceId,
        leaseTokenHash: hashToken(input.leaseToken),
        leaseRevision: input.leaseRevision,
      },
      data: {
        status: terminalStatus,
        failureCode: terminalStatus === "SKIPPED" ? outcomeCode : null,
        // A known completion/readback settles the old unknown outcome. Keeping
        // that category would make unrelated future claims see a write barrier.
        failureCategory: null,
        reportedFailureCategory: null,
        lastError: null,
        result,
        messageId: clean(result.messageId, 160) || delivery.messageId,
        sentAt: delivery.actionType === "SEND_MESSAGE" ? validDate(result.sentAt, now) : delivery.sentAt,
        cancelAt: validDate(result.cancelAt, delivery.cancelAt),
        finishedAt: now,
        lastCheckedAt: now,
        claimUntil: null,
      },
    });
    if (!changed.count) throw new ActionDeliveryError("DELIVERY_LEASE_STALE", "Delivery changed before completion");
    const current = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    if (current?.moduleKey === "bumps") {
      if (current.actionType === "SEND_MESSAGE" && terminalStatus === "COMPLETED") {
        const finalized = await finalizeBumpSend({ delivery: current, result, db: tx });
        if (finalized) {
          await tx.automationDelivery.update({
            where: { id: current.id },
            data: { messageId: finalized.messageId, sentAt: finalized.sentAt, cancelAt: finalized.cancelAt },
          });
        }
      } else if (current.actionType === "DELETE_MESSAGE") {
        await finalizeBumpDelete({ delivery: current, result, outcomeCode, db: tx });
      }
    }
    if (current?.moduleKey === "likes" && current.actionType === "LIKE_POST") {
      if (terminalStatus === "COMPLETED") await finalizeLikeSuccess({ delivery: current, outcomeCode, result, db: tx });
      else await finalizeLikeTerminal({ delivery: current, status: terminalStatus, failureCode: outcomeCode, result, db: tx });
    }
    if (current?.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY) {
      if (terminalStatus === "COMPLETED") {
        await finalizeFollowAutomationSuccess({ delivery: current, outcomeCode, result, db: tx, now });
      } else {
        await finalizeFollowAutomationTerminal({ delivery: current, status: terminalStatus, failureCode: outcomeCode, db: tx });
      }
    }
    if (current?.moduleKey === SFS_MODULE_KEY) {
      if (terminalStatus === "COMPLETED") await finalizeSfsSuccess({ delivery: current, outcomeCode, result, db: tx, now });
      else await finalizeSfsTerminal({ delivery: current, status: terminalStatus, failureCode: outcomeCode, db: tx });
    }
    const latest = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    await updateCandidateFromTerminal(latest, terminalStatus, outcomeCode, tx);
    await followBackTarget.settleWaiting(tx,latest,terminalStatus,outcomeCode);
    const target = relationshipEffectRefreshTarget(latest);
    if (target) await require("./fan-relationship-recheck").registerRelationshipRecheck(tx, target);
    return latest;
  }, { timeout: 30_000 });
  await ensureRelationshipEffectFanRefresh(finalDelivery);
  return { ok: true, duplicate: false, delivery: finalDelivery };
}

async function failActionDelivery(input) {
  const delivery = await requireLease({ ...input, allowCommittedSettlement: true });
  const now = await dbAuthorityNow({db:prisma,fallbackNow:new Date()});
  const clientCode = clean(input.failureCode, 120) || "unknown";
  // WAIT and EXHAUSTED are state-machine decisions, never client commands.
  const requested = [relation.WAIT,relation.EXHAUSTED].includes(clientCode) ? "unknown" : clientCode;
  if (delivery.actionType === UNFOLLOW_FAN_ACTION_TYPE && delivery.status === "RUNNING" &&
      input.result?.phase === "unfollow_preflight" && input.result?.status === 404 && input.result?.endpointKey === "users.profile") {
    // Legacy Follow clients sent an exact profile 404 to the failure route.
    return completeActionDelivery({...input,status:"COMPLETED",outcomeCode:"already_unfollowed",
      result:{code:"already_unfollowed",status:404,endpointKey:"users.profile",preflight:true,idempotent:true}});
  }
  const plan = relation.failurePlan(delivery,requested,now);
  const failureCode = plan?.code || requested;
  const lastError = plan?.code || clean(input.error, 2000) || failureCode;
  const reportedFailureCategory = normalizeFailureCategory(input.failureCategory);
  const inputResult = preserveBumpPotentialEffect(delivery, relation.untrustedResult(object(input.result)));
  const endpointSemantics = automationActionWriteSemantics(delivery.actionType);
  const idempotent = endpointSemantics === "IDEMPOTENT_WRITE";
  const reachedWire = delivery.status === "COMMITTING" || Boolean(delivery.writeCommitAt);
  // History absence is not provider acknowledgement of a failed POST. A
  // client readback flag must never release the immutable unknown send lane.
  const provenNoEffect = !reachedWire;
  const failureCategory = plan ? (plan.retryable ? FAILURE_CATEGORIES.DEFINITE_NO_WRITE_RETRYABLE : FAILURE_CATEGORIES.TERMINAL)
    : reachedWire && !idempotent
    ? FAILURE_CATEGORIES.OUTCOME_UNKNOWN_RECONCILE
    : classifyAutomationFailure({
      failureCode, deliveryStatus: delivery.status, provenNoEffect, idempotent, endpointSemantics,
      writeReachedWire: reachedWire, outcomeState: reachedWire ? "ON_WIRE_UNKNOWN" : "PRE_WIRE_FAILURE",
      transportCode: inputResult.transportCode || inputResult.originalCode || null,
    });
  const safetyRecovery = mustPreserveRefollowSaga(delivery, failureCode);
  const reconcile = failureCategory === FAILURE_CATEGORIES.OUTCOME_UNKNOWN_RECONCILE;
  const categoryRetryable = SAFE_RETRY_CATEGORIES.includes(failureCategory) || reconcile;
  const retryable = plan ? plan.retryable : categoryRetryable && (reconcile || (object(delivery.result).stopAfterReconciliation !== true
    && (safetyRecovery || delivery.attempts < delivery.maxAttempts)));
  const nextStatus = reconcile ? "RECONCILE_REQUIRED" : (retryable ? "RETRY_SCHEDULED" : "FAILED");
  const nextNotBefore = (retryable || reconcile) ? new Date(now.getTime() + (plan?.delay ?? retryDelayMs(delivery.attempts, failureCode, input.retryAfterMs))) : delivery.notBefore;
  const result = preserveCommentSettlement(delivery, preserveMessageSettlement(delivery, {
    ...object(delivery.result), ...inputResult,
    ...(plan ? {relationshipRecovery:plan.state} : {}),
    reportedEndpointSemantics: inputResult.endpointSemantics || null, reportedIdempotent: inputResult.idempotent === true, reportedProvenNoEffect: inputResult.provenNoEffect === true,
    endpointSemantics, writeReachedWire: reachedWire, provenNoEffect, failureCode, failureCategory, reportedFailureCategory,
    outcomeState: reconcile ? "RECONCILE_REQUIRED" : (provenNoEffect ? "PROVEN_NO_EFFECT" : "TERMINAL"),
    ...(reconcile ? { reconciliationStartedAt: object(delivery.result).reconciliationStartedAt || delivery.writeCommitAt?.toISOString?.() || now.toISOString() } : {}),
    failedAt: now.toISOString(), retryable,
  }));
  const updated = await runDbTransaction(prisma, async (tx) => {
    await lockCleanupMutation(tx,delivery);
    if (followBackTarget.isFollowBack(delivery)) await lockAutomationWriteCommitFence({db:tx,agencyId:delivery.agencyId,creatorId:delivery.creatorId});
    await lockDeliveryExecutionAccess({ db: tx, delivery, userId: input.userId });
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, status: delivery.status, writeCommitRevision: delivery.writeCommitRevision, claimedByDeviceId: input.deviceId, leaseTokenHash: hashToken(input.leaseToken), leaseRevision: input.leaseRevision },
      data: {
        status: nextStatus, failureCode, failureCategory, reportedFailureCategory, lastError, result, notBefore: nextNotBefore,
        ...(plan?.refund ? {attempts:Math.max(0,delivery.attempts-1)} : {}),
        finishedAt: retryable || reconcile ? null : now, claimedByDeviceId: null, claimedAt: null, claimUntil: null, leaseTokenHash: null,
        leaseRevision: { increment: 1 }, lastCheckedAt: now,
      },
    });
    if (!changed.count) throw new ActionDeliveryError("DELIVERY_LEASE_STALE", "Delivery changed before failure update");
    if (typeof tx.fanObservationReadLease?.deleteMany === "function") {
      await tx.fanObservationReadLease.deleteMany({
        where: { deliveryId: delivery.id, deviceId: input.deviceId, leaseRevision: input.leaseRevision },
      });
    }
    const current = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    if (reconcile) {
      await ensureBumpPotentialEffect({ db: tx, delivery: current });
      await updateModuleCandidateProgress(current, "RECONCILE_REQUIRED", failureCode, tx);
    } else if (retryable) {
      await followBackTarget.settleWaiting(tx,current,"RETRY_SCHEDULED",failureCode);
      await updateModuleCandidateProgress(current, "RETRY_SCHEDULED", failureCode, tx);
      if (current?.moduleKey === "likes") await finalizeLikeFailure({ delivery: current, failureCode, retryable: true, result, db: tx });
      if (current?.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY) await finalizeFollowAutomationFailure({ delivery: current, failureCode, retryable: true, db: tx });
      if (current?.moduleKey === SFS_MODULE_KEY) await finalizeSfsFailure({ delivery: current, failureCode, retryable: true, db: tx });
    } else {
      await updateCandidateFromTerminal(current, "FAILED", failureCode, tx);
      await followBackTarget.settleWaiting(tx,current,"FAILED",failureCode);
      if (current?.moduleKey === "bumps") await finalizeBumpFailure({ delivery: current, failureCode, retryable: false, db: tx });
      if (current?.moduleKey === "likes") await finalizeLikeFailure({ delivery: current, failureCode, retryable: false, result, db: tx });
      if (current?.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY) await finalizeFollowAutomationFailure({ delivery: current, failureCode, retryable: false, db: tx });
      if (current?.moduleKey === SFS_MODULE_KEY) await finalizeSfsFailure({ delivery: current, failureCode, retryable: false, db: tx });
    }
    return current;
  }, { timeout: 30_000 });
  if (plan?.code === relation.WAIT) {
    // The durable marker is also the retry path after a process or DB interruption.
    await relation.recoverOne(prisma,updated,now);
    const current=await prisma.automationDelivery.findUnique({where:{id:updated.id}});
    const pending = ["QUEUED","RETRY_SCHEDULED"].includes(current.status);
    return {ok:true,retryable:pending,retryAt:pending ? current.notBefore : null,
      failureCategory:current.failureCategory,delivery:current};
  }
  return { ok: true, retryable, retryAt: (retryable || reconcile) ? nextNotBefore : null, failureCategory, delivery: updated };
}

async function releaseActionDelivery(input) {
  const delivery = await requireLease({ ...input, allowExpired: true });
  if (delivery.status === "COMMITTING") throw new ActionDeliveryError("DELIVERY_COMMIT_IN_FLIGHT", "A committed write cannot be released; reconcile its outcome");
  const reconciliationLease = deliveryRequiresReconciliation(delivery);
  const now = new Date();
  const runAfterMs = Math.max(0, Math.min(24 * 60 * 60_000, Number(input.runAfterMs) || 0));
  const nextStatus = reconciliationLease ? "RECONCILE_REQUIRED" : "QUEUED";
  const updated = await runDbTransaction(prisma, async (tx) => {
    await lockCleanupMutation(tx,delivery);
    await lockDeliveryExecutionAccess({ db: tx, delivery, userId: input.userId });
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, status: { in: ["CLAIMED", "RUNNING"] }, claimedByDeviceId: input.deviceId, leaseTokenHash: hashToken(input.leaseToken), leaseRevision: input.leaseRevision },
      data: {
        status: nextStatus, notBefore: new Date(now.getTime() + runAfterMs), claimedByDeviceId: null, claimedAt: null, claimUntil: null,
        leaseTokenHash: null, leaseRevision: { increment: 1 }, ...(reconciliationLease ? {} : { attempts: { decrement: 1 }, failureCode: null, failureCategory: null, reportedFailureCategory: null }),
        lastError: clean(input.reason, 500),
        result: { ...object(delivery.result), ...(reconciliationLease ? { outcomeState: "RECONCILE_REQUIRED" } : {}), releasedAt: now.toISOString(), releaseReason: clean(input.reason, 500) },
      },
    });
    if (!changed.count) throw new ActionDeliveryError("DELIVERY_LEASE_STALE", "Delivery changed before release");
    if (typeof tx.fanObservationReadLease?.deleteMany === "function") {
      await tx.fanObservationReadLease.deleteMany({
        where: { deliveryId: delivery.id, deviceId: input.deviceId, leaseRevision: input.leaseRevision },
      });
    }
    const current = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    await updateModuleCandidateProgress(current, nextStatus, clean(input.reason, 500), tx);
    return current;
  }, { timeout: 30_000 });
  return { ok: true, delivery: updated };
}

async function listActionDeliveries({ db = prisma, finishedAt = null, agencyId, creatorId, creatorIds = null, moduleKey, actionType, status, view, deviceId, fan, offset = 0, limit = 100 }) {
  const { serverTime, queueStateWhere, deliveryPresentation } = require("./automation-status-service");
  const now = await serverTime(db);
  const take = Math.max(1, Math.min(500, Number(limit) || 100));
  const skip = Math.max(0, Number(offset) || 0);
  const search = require("./automation-search").automationSearch(fan);
  const viewStatuses = view === "queue"
    ? require("./automation-delivery-statuses").ACTIVE_WRITE_WORKFLOW_STATUSES
    : view === "history" ? ["COMPLETED", "FAILED", "SKIPPED", "CANCELED"] : null;
  if (view && !viewStatuses) throw new ActionDeliveryError("DELIVERY_VIEW_INVALID", "Choose queue or history", 400);
  const selectedStatuses = status ? (Array.isArray(status) ? status : [status]) : null;
  const historyFilter = view === "history" && selectedStatuses;
  const allowed = historyFilter ? [...viewStatuses, "UNKNOWN", "ALREADY_LIKED"] : view === "queue" ? [...viewStatuses, "WAITING"] : viewStatuses;
  if (allowed && selectedStatuses?.some(value => !allowed.includes(value))) {
    throw new ActionDeliveryError("DELIVERY_STATUS_VIEW_MISMATCH", "This status does not belong to the selected view", 400);
  }
  const statusFilter = selectedStatuses
    ? (Array.isArray(status) ? { in: selectedStatuses } : status)
    : viewStatuses ? { in: viewStatuses } : null;
  const where = {
    agencyId,
    originKind: "AUTOMATION",
    ...(finishedAt ? { finishedAt } : {}),
    ...(creatorId ? { creatorId } : Array.isArray(creatorIds) ? { creatorId: { in: creatorIds } } : {}),
    ...(moduleKey ? { moduleKey } : {}),
    ...(actionType ? { actionType } : {}),
    ...(historyFilter
      ? { AND: [{ OR: selectedStatuses.map(require("./automation-result-filters").historyStatusWhere) }] }
      : view === "queue" && selectedStatuses ? { AND: [{ OR: selectedStatuses.map(s => queueStateWhere(s, now)) }] }
      : statusFilter ? { status: statusFilter } : {}),
    ...(deviceId ? { claimedByDeviceId: deviceId } : {}),
    ...(search ? { OR: [{ fanId: { contains: search, mode: "insensitive" } }, { targetId: { contains: search, mode: "insensitive" } }] } : {}),
  };
  const [items, count] = await Promise.all([
    db.automationDelivery.findMany({
      where,
      orderBy: view === "history"
        ? [{ finishedAt: { sort: "desc", nulls: "last" } }, { updatedAt: "desc" }, { id: "desc" }]
        : [{ priority: "desc" }, { notBefore: "asc" }, { createdAt: "desc" }, { id: "desc" }],
      skip,
      take,
      select: {
        id: true, agencyId: true, creatorId: true, moduleKey: true, actionType: true, targetId: true, fanId: true,
        dialogId: true, idempotencyKey: true, generation: true, priority: true, payload: true, status: true,
        scheduledAt: true, notBefore: true, attempts: true, maxAttempts: true, claimedByDeviceId: true,
        claimedAt: true, claimUntil: true, leaseRevision: true, failureCode: true, failureCategory: true, reportedFailureCategory: true,
        writeCommitAt: true, writeCommitRevision: true, lastError: true, result: true,
        messageId: true, sentAt: true, cancelAt: true, contentCollectionId: true, trigger: true,
        createdAt: true, updatedAt: true, finishedAt: true,
      },
    }),
    db.automationDelivery.count({ where }),
  ]);
  await projectBumpPotentialEffects(db, items);
  const { deliveryScreen } = require("./automation-screen-revision");
  for (const item of items) {
    item.expectedRevision = deliveryScreen(item.creatorId, item).revision;
    item.presentation = deliveryPresentation(item,now);
  }
  return { ok: true, items, count, offset: skip, nextOffset: skip + items.length, hasMore: skip + items.length < count };
}

function unsafeRetry(reason, message) {
  return Object.assign(new ActionDeliveryError("DELIVERY_UNSAFE_RETRY", message), { reason });
}

async function retryActionDelivery({ agencyId, actorUserId, deliveryId, db = prisma, expectedRetry = null }) {
  const delivery = await db.automationDelivery.findFirst({ where: { id: deliveryId, agencyId, originKind: "AUTOMATION" } });
  const retryGuard = safeRetryGuard(expectedRetry, delivery);
  if (!delivery) throw new ActionDeliveryError("DELIVERY_NOT_FOUND", "Delivery not found", 404);
  await requireLiveAutomationManagementActor({ db, agencyId, actorUserId, creatorId: delivery.creatorId });
  if (!["FAILED", "SKIPPED", "CANCELED", "PAUSED"].includes(delivery.status)) {
    throw new ActionDeliveryError("DELIVERY_NOT_RETRYABLE", `Delivery status ${delivery.status} cannot be retried`);
  }
  if (delivery.failureCode && ["permission_denied", "invalid_payload", "fan_not_found", "blocked", "creator_revoked", "custom_media_programmatic_forbidden"].includes(delivery.failureCode)) {
    throw unsafeRetry(delivery.failureCode, `Failure ${delivery.failureCode} requires a new action generation`);
  }
  // A246: after expiry the operator can finish the original recovery.
  // An open reconciliation or a generic retry batch never gets this exception.
  const restoreAfterExpiry = !expectedRetry && delivery.status === "FAILED" &&
    (isFollowRecoveryDelivery(delivery) || isSfsCleanupDelivery(delivery));
  if (deliveryRequiresReconciliation(delivery) ||
      (!restoreAfterExpiry && (delivery.failureCode === "outcome_unresolved_do_not_retry" ||
        delivery.result?.outcomeState === "UNRESOLVED_DO_NOT_RETRY")) ||
      (delivery.status === "FAILED" && automationActionWriteSemantics(delivery.actionType) === "NON_IDEMPOTENT_WRITE" && !SAFE_RETRY_CATEGORIES.includes(delivery.failureCategory))) {
    throw new ActionDeliveryError("DELIVERY_RECONCILIATION_REQUIRED", "Unknown provider outcome must be reconciled before retry");
  }
  const control = await assertDeliveryControl(delivery, {db});
  let retryAt = await dbAuthorityNow({db, fallbackNow:new Date()});
  // A SQL savepoint cannot undo a deferred JOB_AVAILABLE callback. In a
  // batch only register it after the owner has accepted both writes.
  let deferredRefresh;
  async function refresh(validation) {
    if (expectedRetry) deferredRefresh = validation;
    else await scheduleValidationFanRefresh(delivery, validation, "retry", db);
  }
  if (delivery.moduleKey === "bumps") {
    const validation = await validateBumpDelivery({ delivery, control, now: retryAt, db });
    if (validation.refreshRequired === true) await refresh(validation);
    if (validation.ok === false && validation.terminal === true) {
      throw unsafeRetry(validation.code || "validation_failed", `Bump delivery is no longer valid: ${validation.code || "validation_failed"}`);
    }
    if (validation.ok === false && validation.retryAt) retryAt = validation.retryAt;
  }
  if (delivery.moduleKey === "likes") {
    const validation = await validateLikeDelivery({ delivery, control, now: retryAt, db });
    if (validation.ok === false && validation.terminal === true && validation.code !== "already_liked") {
      throw unsafeRetry(validation.code || "validation_failed", `Like delivery is no longer valid: ${validation.code || "validation_failed"}`);
    }
    if (validation.ok === false && validation.code === "already_liked") {
      const now = new Date();
      const latest = await runDbTransaction(db, async (tx) => {
        await lockCleanupMutation(tx,delivery);
        await requireLiveAutomationManagementActor({ db: tx, agencyId, actorUserId, creatorId: delivery.creatorId });
        const changed = await tx.automationDelivery.updateMany({
          where: { ...retryGuard, id: delivery.id, originKind: "AUTOMATION", status: delivery.status, leaseRevision: delivery.leaseRevision, ...deliveryOutcomeSnapshotWhere(delivery) },
          data: {
            status: "COMPLETED",
            failureCode: null,
            lastError: null,
            finishedAt: now,
            claimedByDeviceId: null,
            claimedAt: null,
            claimUntil: null,
            leaseTokenHash: null,
            leaseRevision: { increment: 1 },
            result: { ...object(delivery.result), code: "already_liked", idempotent: true, completedAt: now.toISOString() },
          },
        });
        if (!changed.count) throw expectedRetry ? retryConflict() : new ActionDeliveryError("DELIVERY_CHANGED", "Delivery changed before idempotent completion");
        const current = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
        await finalizeLikeTerminal({ delivery: current, status: "COMPLETED", failureCode: "already_liked", manualRetry: true, result: current?.result || {}, db: tx });
        return current;
      });
      return { ok: true, duplicate: true, delivery: latest };
    }
    if (validation.ok === false && !isLimitWait(validation) && validation.retryAt) retryAt = validation.retryAt;
  }
  if (delivery.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY) {
    const validation = await validateFollowAutomationDelivery({ delivery, control, now: retryAt, db });
    if (validation.refreshRequired === true) await refresh(validation);
    if (validation.ok === false && validation.terminal === true) {
      throw unsafeRetry(validation.code || "validation_failed", `Follow Automation delivery is no longer valid: ${validation.code || "validation_failed"}`);
    }
    if (validation.ok === false && validation.retryAt) retryAt = validation.retryAt;
  }
  if (delivery.moduleKey === SFS_MODULE_KEY) {
    const validation = await validateSfsDelivery({ delivery, control, now: retryAt, db });
    if (validation.refreshRequired === true) await refresh(validation);
    if (validation.ok === false && validation.terminal === true && validation.code !== "already_followed") {
      throw unsafeRetry(validation.code || "validation_failed", `SFS delivery is no longer valid: ${validation.code || "validation_failed"}`);
    }
    if (validation.ok === false && validation.code === "already_followed") {
      const now = new Date();
      const latest = await runDbTransaction(db, async (tx) => {
        await lockCleanupMutation(tx,delivery);
        await requireLiveAutomationManagementActor({ db: tx, agencyId, actorUserId, creatorId: delivery.creatorId });
        const changed = await tx.automationDelivery.updateMany({
          where: { ...retryGuard, id: delivery.id, originKind: "AUTOMATION", status: delivery.status, leaseRevision: delivery.leaseRevision, ...deliveryOutcomeSnapshotWhere(delivery) },
          data: {
            status: "SKIPPED", failureCode: "already_followed", lastError: null, finishedAt: now,
            claimedByDeviceId: null, claimedAt: null, claimUntil: null, leaseTokenHash: null, leaseRevision: { increment: 1 },
            result: { ...object(delivery.result), code: "already_followed", idempotent: true, completedAt: now.toISOString() },
          },
        });
        if (!changed.count) throw expectedRetry ? retryConflict() : new ActionDeliveryError("DELIVERY_CHANGED", "Delivery changed before idempotent SFS completion");
        const current = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
        await finalizeSfsTerminal({ delivery: current, status: "SKIPPED", failureCode: "already_followed", db: tx, now });
        return current;
      });
      return { ok: true, duplicate: true, delivery: latest };
    }
    if (validation.ok === false && validation.retryAt) retryAt = validation.retryAt;
  }
  const updated = await runDbTransaction(db, async (tx) => {
    await lockCleanupMutation(tx,delivery);
    await requireLiveAutomationManagementActor({ db: tx, agencyId, actorUserId, creatorId: delivery.creatorId });
    if (delivery.moduleKey === "likes") {
      await lockAutomationWriteCommitFence({db:tx,agencyId:delivery.agencyId,creatorId:delivery.creatorId});
      const liveControl = await assertDeliveryControl(delivery,{db:tx});
      const limit = await checkLikeDailyAdmission({db:tx, delivery, settings:liveControl.modules.likes.settings, retry:true});
      if (limit?.terminal) throw unsafeRetry(limit.code, "Like candidate changed");
      if (isLimitWait(limit)) {
        const current = await tx.automationDelivery.findUnique({ where:{id:delivery.id} });
        if (!current || current.status !== delivery.status || current.leaseRevision !== delivery.leaseRevision ||
            current.generation !== delivery.generation || current.writeCommitRevision !== delivery.writeCommitRevision) throw retryConflict();
        return { skippedReason:limit.code, delivery:current };
      }
    }
    retryAt = preservePlannedWriteFloor(delivery, retryAt);
    if (delivery.moduleKey === "bumps" || delivery.moduleKey === SFS_MODULE_KEY) {
      const liveControl = await assertDeliveryControl(delivery, { db: tx });
      const withdrawal = await require("./automation-withdrawal-service").validateWithdrawal({ delivery, control: liveControl, db: tx });
      if (withdrawal) throw unsafeRetry(withdrawal.code, "Action withdrawn: " + withdrawal.code);
      if (delivery.actionType === "SFS_COMMENT_POST") {
        const check = await validateSfsDelivery({delivery,control:liveControl,db:tx,now:await dbAuthorityNow({db:tx})});
        if (check.terminal) throw unsafeRetry(check.code, "Comment no longer eligible");
        if (check.retryAt && check.retryAt > retryAt) retryAt = check.retryAt;
      }
    }
    if (followBackTarget.isFollowBack(delivery)) {
      await lockAutomationWriteCommitFence({db:tx,agencyId,creatorId:delivery.creatorId});
      await assertDeliveryControl(delivery,{db:tx});
      if (delivery.failureCode === followBackTarget.UNKNOWN) {
        throw unsafeRetry(followBackTarget.UNKNOWN, "Исход предыдущей подписки не подтверждён");
      }
      const reason = await followBackTarget.retryDecision(tx,delivery);
      if (reason === "active_delivery") throw new ActionDeliveryError("DELIVERY_TARGET_ACTIVE", "У этой цели уже есть активное действие или сверка");
      if (reason) throw unsafeRetry(reason, "Повтор Follow Back недоступен: " + reason);
    }
    // Mirror AutomationDelivery_active_target_unique across every origin.
    // A concurrent insert after this read is still guarded by that index.
    if (expectedRetry && delivery.targetId != null && await tx.automationDelivery.findFirst({
      where: {
        creatorId: delivery.creatorId, moduleKey: delivery.moduleKey, actionType: delivery.actionType,
        targetId: delivery.targetId, status: { in: ["QUEUED", "CLAIMED", "RUNNING", "RETRY_SCHEDULED"] },
      },
      select: { id: true },
    })) throw new ActionDeliveryError("DELIVERY_TARGET_ACTIVE", "An active delivery already exists for this target");
    const changed = await tx.automationDelivery.updateMany({
      where: { ...retryGuard, id: delivery.id, originKind: "AUTOMATION", status: delivery.status, leaseRevision: delivery.leaseRevision, ...deliveryOutcomeSnapshotWhere(delivery) },
      data: {
        status: "QUEUED",
        attempts: 0,
        notBefore: retryAt,
        failureCode: null,
        lastError: null,
        finishedAt: null,
        claimedByDeviceId: null,
        claimedAt: null,
        claimUntil: null,
        leaseTokenHash: null,
        leaseRevision: { increment: 1 },
        result: { ...relation.untrustedResult(object(delivery.result)), retriedAt: retryAt.toISOString(),
          ...(relation.mandatory(delivery) && delivery.result?.relationshipRecovery ? {relationshipRecovery:{phase:"READ",reads:0}} : {}) },
      },
    });
    if (!changed.count) throw expectedRetry ? retryConflict() : new ActionDeliveryError("DELIVERY_CHANGED", "Delivery changed before retry");
    const latest = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    if (latest?.moduleKey === "bumps") {
      const prepared = await prepareBumpRetry({ delivery: latest, db: tx });
      if (!prepared?.changed) throw unsafeRetry("bump_episode_superseded", "Bump fan state no longer permits retry");
    }
    if (latest?.moduleKey === "likes") await prepareLikeRetry({ delivery: latest, db: tx });
    if (latest?.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY || latest?.moduleKey === SFS_MODULE_KEY) {
      const prepare = latest.moduleKey === SFS_MODULE_KEY ? prepareSfsRetry : prepareFollowAutomationRetry;
      const owner = await prepare({delivery:latest,db:tx});
      if (relation.mayClose(delivery) && !(owner?.changed || owner?.count)) {
        throw unsafeRetry("stale_candidate","The original relationship step no longer owns that candidate");
      }
    }
    await updateModuleCandidateProgress(latest, "QUEUED", null, tx);
    if (deferredRefresh) await scheduleValidationFanRefresh(delivery, deferredRefresh, "retry", tx);
    return latest;
  });
  if (updated.skippedReason) return {ok:true, ...updated};
  return { ok: true, delivery: updated };
}

async function cancelActionDelivery({ agencyId, actorUserId, deliveryId, reason = "manual_cancel", db = prisma }) {
  const delivery = await db.automationDelivery.findFirst({ where: { id: deliveryId, agencyId, originKind: "AUTOMATION" } });
  if (!delivery) throw new ActionDeliveryError("DELIVERY_NOT_FOUND", "Delivery not found", 404);
  await requireLiveAutomationManagementActor({ db, agencyId, actorUserId, creatorId: delivery.creatorId });
  if (delivery.status === "COMMITTING" || deliveryRequiresReconciliation(delivery)) {
    throw new ActionDeliveryError("DELIVERY_COMMIT_IN_FLIGHT", "Committed write must settle or reconcile before cancellation");
  }
  const closeExhausted = relation.mayClose(delivery);
  if (TERMINAL_STATUSES.includes(delivery.status) && !closeExhausted) return { ok: true, duplicate: true, delivery };
  if (isSfsCleanupDelivery(delivery) && !closeExhausted) {
    throw new ActionDeliveryError("UNSAFE_SFS_CLEANUP_CANCEL", "An SFS safety unfollow cannot be canceled");
  }
  if (delivery.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY && delivery.actionType === FOLLOW_FAN_ACTION_TYPE) {
    throw new ActionDeliveryError("UNSAFE_RECOVERY_CANCEL", "A compensating refollow action cannot be canceled");
  }
  if (delivery.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY && delivery.actionType === UNFOLLOW_FAN_ACTION_TYPE && ["CLAIMED", "RUNNING"].includes(delivery.status)) {
    throw new ActionDeliveryError("UNSAFE_REFOLLOW_CANCEL", "A started refollow cycle cannot be canceled before recovery");
  }
  const finishedAt = new Date();
  const updated = await runDbTransaction(db, async (tx) => {
    await lockCleanupMutation(tx,delivery);
    await requireLiveAutomationManagementActor({ db: tx, agencyId, actorUserId, creatorId: delivery.creatorId });
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, originKind: "AUTOMATION", status: delivery.status, leaseRevision: delivery.leaseRevision, ...deliveryOutcomeSnapshotWhere(delivery) },
      data: {
        status: "CANCELED",
        failureCode: "canceled",
        lastError: clean(reason, 500),
        finishedAt,
        claimedByDeviceId: null,
        claimedAt: null,
        claimUntil: null,
        leaseTokenHash: null,
        leaseRevision: { increment: 1 },
      },
    });
    if (!changed.count) throw new ActionDeliveryError("DELIVERY_CHANGED", "Delivery changed before cancel");
    if (typeof tx.fanObservationReadLease?.deleteMany === "function") {
      await tx.fanObservationReadLease.deleteMany({
        where: { deliveryId: delivery.id, leaseRevision: delivery.leaseRevision },
      });
    }
    const latest = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    if (latest?.moduleKey === "bumps") {
      await finalizeBumpTerminal({ delivery: latest, status: "CANCELED", failureCode: "canceled", db: tx });
    }
    if (latest?.moduleKey === "likes") {
      await finalizeLikeTerminal({ delivery: latest, status: "CANCELED", failureCode: "canceled", result: latest.result || {}, db: tx });
    }
    if (latest?.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY) {
      await finalizeFollowAutomationTerminal({ delivery: latest, status: "CANCELED", failureCode: "canceled", db: tx });
    }
    if (latest?.moduleKey === SFS_MODULE_KEY) {
      await finalizeSfsTerminal({ delivery: latest, status: "CANCELED", failureCode: "canceled", db: tx });
    }
    await updateCandidateFromTerminal(latest, "CANCELED", "canceled", tx);
    return latest;
  });
  return { ok: true, duplicate: false, delivery: updated };
}

async function releaseClaimByAdmin({ agencyId, actorUserId, deliveryId, db = prisma }) {
  const delivery = await db.automationDelivery.findFirst({ where: { id: deliveryId, agencyId, originKind: "AUTOMATION" } });
  if (!delivery) throw new ActionDeliveryError("DELIVERY_NOT_FOUND", "Delivery not found", 404);
  await requireLiveAutomationManagementActor({ db, agencyId, actorUserId, creatorId: delivery.creatorId });
  if (delivery.status === "COMMITTING" || deliveryRequiresReconciliation(delivery)) throw new ActionDeliveryError("DELIVERY_COMMIT_IN_FLIGHT", "Committed write must settle or reconcile before administrative release");
  if (!["CLAIMED", "RUNNING"].includes(delivery.status)) return { ok: true, duplicate: true, delivery };
  const updated = await runDbTransaction(db, async (tx) => {
    await lockCleanupMutation(tx,delivery);
    await requireLiveAutomationManagementActor({ db: tx, agencyId, actorUserId, creatorId: delivery.creatorId });
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, originKind: "AUTOMATION", status: { in: ["CLAIMED", "RUNNING"] }, leaseRevision: delivery.leaseRevision, ...deliveryOutcomeSnapshotWhere(delivery) },
      data: { status: "QUEUED", notBefore: new Date(Date.now() + 15_000), claimedByDeviceId: null, claimedAt: null, claimUntil: null, leaseTokenHash: null, leaseRevision: { increment: 1 }, attempts: { decrement: 1 }, lastError: "Claim released by administrator" },
    });
    if (!changed.count) throw new ActionDeliveryError("DELIVERY_CHANGED", "Delivery changed before administrative release");
    if (typeof tx.fanObservationReadLease?.deleteMany === "function") {
      await tx.fanObservationReadLease.deleteMany({
        where: { deliveryId: delivery.id, leaseRevision: delivery.leaseRevision },
      });
    }
    const current = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    await updateModuleCandidateProgress(current, "QUEUED", "claim_released", tx);
    return current;
  });
  return { ok: true, delivery: updated };
}

async function retrySafeFailures({ agencyId, actorUserId, creatorId = null, moduleKey = null, limit = 100 }) {
  const authority = await requireLiveAutomationManagementActor({ agencyId, actorUserId });
  const scope = await allowedCreatorScope({
    agencyId,
    member: authority.member,
    requestedCreatorId: creatorId || null,
    db: prisma,
  });
  const creatorFilter = creatorId
    ? { creatorId }
    : scope.broad
      ? {}
      : { creatorId: { in: scope.creatorIds.length ? scope.creatorIds : ["__none__"] } };
  const rows = await prisma.automationDelivery.findMany({
    where: { agencyId, originKind: "AUTOMATION", status: "FAILED", failureCategory: { in: SAFE_RETRY_CATEGORIES }, ...creatorFilter, ...(moduleKey ? { moduleKey } : {}) },
    orderBy: { updatedAt: "asc" }, take: Math.max(1, Math.min(500, Number(limit) || 100)), select: { id: true },
  });
  const results = [];
  for (const row of rows) {
    try { results.push(await retryActionDelivery({ agencyId, actorUserId, deliveryId: row.id })); }
    catch (error) { results.push({ ok: false, deliveryId: row.id, code: error?.code || "retry_failed", error: error?.message || String(error) }); }
  }
  // This legacy helper is not the management command. A duplicate can close
  // a delivery without putting it back on the queue.
  const retried = results.filter(item => item.ok && !item.duplicate && item.delivery?.status === "QUEUED").length;
  const rejected = results.filter(item => !item.ok).length;
  return { ok: true, requested: rows.length, retried, rejected, skipped: rows.length - retried - rejected, results };
}

module.exports = {
  relationshipEffectRefreshRequest,
  ACTION_FAIR_CANDIDATES_SQL,
  ActionDeliveryError,
  NORMAL_CLAIMABLE_STATUSES,
  CLAIMABLE_STATUSES,
  PRECOMMIT_EXECUTABLE_STATUSES,
  TERMINAL_STATUSES,
  sweepExpiredAutomationLeases,
  sweepExpiredActionLeases,
  claimActionDelivery,
  renewActionLease,
  startActionDelivery,
  validateActionDelivery,
  prepareWriteActionDelivery,
  releaseUnusedWriteActionDelivery,
  recoverUnusedDailyQuotaWrites,
  completeActionDelivery,
  failActionDelivery,
  releaseActionDelivery,
  listActionDeliveries,
  retryActionDelivery,
  retrySafeFailures,
  cancelActionDelivery,
  releaseClaimByAdmin,
  authorizeActionProfileObservation,
  acquireActionProfileObservationReadLease,
  releaseActionProfileObservationReadLease,
  issueActionProfileObservationToken,
  __test: { requireLiveAutomationManagementActor, requireLease },
};
