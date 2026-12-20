"use strict";
const { runDbTransaction } = require("./db-transaction-service");


const crypto = require("node:crypto");
const { lockBillingWriteAdmission, assertBillingWriteAdmission } = require("./billing-write-admission-service");
const prisma = require("../prisma");
const { canUsePermission } = require("./team-access-control");
const { assertExecutionAccessFence, assertExecutionMemberFence, ExecutionAccessFenceError } = require("./execution-access-fence-service");
const { lockAutomationWriteCommitFence } = require("./automation-write-commit-fence-service");
const { classifyAutomationFailure, FAILURE_CATEGORIES } = require("./automation-failure-taxonomy");
const { isProviderStatusProvenNoEffect } = require("./provider-http-outcome-proof");
const { isMass, lockMassDeliveryScope, assertMassCreateAdmission } = require("./mass-delivery-scope-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { EXACT_OF_RECEIPT_PROTOCOL, EXACT_RECEIPT_KINDS, exactReceiptDigest, sameExactReceiptBinding, validateExactReceipt } = require("./exact-of-receipt-contract");
const customAttempts = require("./custom-manual-attempt-service");
const relayPages = require("./relay-page-proof");

const ACTIVE_LEASE_STATUSES = new Set(["CLAIMED", "RUNNING", "COMMITTING", "RECONCILE_REQUIRED"]);
const TERMINAL_STATUSES = new Set(["COMPLETED", "FAILED", "SKIPPED", "CANCELED"]);
const DEFAULT_LEASE_MS = 3 * 60_000;
const MIN_LEASE_MS = 30_000;
const MAX_LEASE_MS = 10 * 60_000;
const MAX_RECONCILIATION_WAIT_MS = 30 * 60_000;
const { beginMassRemoteQueueSnapshot, reconcileMassRemoteQueueSnapshot } = require("./mass-queue-observation-service");

const PRODUCT_WRITE_KINDS = Object.freeze({
  MASS_QUEUE_CREATE: Object.freeze({
    moduleKey: "mass",
    actionType: "MASS_QUEUE_CREATE",
    permissionKey: "chats.mass_message",
    originKind: "INTERACTIVE",
    executionKind: "SOURCE_DEVICE",
    reconciliationKind: "MASS_QUEUE",
    writeSemantics: "NON_IDEMPOTENT_WRITE",
    commitClass: "BUSINESS_COMMIT",
    idempotencyNamespace: "mass",
    idempotencyEmbedsCreator: true,
    requiredSuccessField: "queueId",
  }),
  MASS_QUEUE_CANCEL: Object.freeze({
    moduleKey: "mass",
    actionType: "MASS_QUEUE_CANCEL",
    permissionKey: "chats.mass_message",
    originKind: "INTERACTIVE",
    // Cancellation is an idempotent desired-state operation bound to the
    // server-side queue id. Any currently authorized device may safely
    // continue it after another device disappears.
    executionKind: "AUTHORIZED_DEVICE",
    reconciliationKind: "MASS_QUEUE_CANCEL",
    writeSemantics: "IDEMPOTENT_WRITE",
    // Desired-state retry semantics remain idempotent, but this physical write
    // still requires a server-bound permission/commit permit.
    commitClass: "BUSINESS_COMMIT",
    idempotencyNamespace: "mass-cancel",
    idempotencyEmbedsCreator: true,
    requiredSuccessField: "queueId",
  }),
  MASS_NATIVE_QUEUE_CREATE: Object.freeze({
    moduleKey: "mass",
    actionType: "MASS_NATIVE_QUEUE_CREATE",
    permissionKey: "chats.mass_message",
    originKind: "INTERACTIVE",
    executionKind: "SOURCE_DEVICE",
    reconciliationKind: "MASS_NATIVE_QUEUE",
    writeSemantics: "NON_IDEMPOTENT_WRITE",
    commitClass: "BUSINESS_COMMIT",
    idempotencyNamespace: "mass-native-create",
    idempotencyEmbedsCreator: true,
    requiredSuccessField: "queueId",
  }),
  MASS_NATIVE_QUEUE_CANCEL: Object.freeze({
    moduleKey: "mass",
    actionType: "MASS_NATIVE_QUEUE_CANCEL",
    permissionKey: "chats.mass_message",
    originKind: "INTERACTIVE",
    executionKind: "SOURCE_DEVICE",
    reconciliationKind: "MASS_NATIVE_QUEUE_CANCEL",
    writeSemantics: "IDEMPOTENT_WRITE",
    commitClass: "BUSINESS_COMMIT",
    idempotencyNamespace: "mass-native-cancel",
    idempotencyEmbedsCreator: true,
    requiredSuccessField: "queueId",
  }),
  VAULT_RELAY_SEND: Object.freeze({
    moduleKey: "vault",
    actionType: "VAULT_RELAY_SEND",
    permissionKey: "content.manage_vault",
    originKind: "INTERACTIVE",
    executionKind: "SOURCE_DEVICE",
    reconciliationKind: "VAULT_RELAY",
    writeSemantics: "NON_IDEMPOTENT_WRITE",
    commitClass: "BUSINESS_COMMIT",
    idempotencyNamespace: "vault-relay",
    idempotencyEmbedsCreator: true,
    requiredSuccessField: "mediaId",
  }),
  VAULT_CREATE_LIST: Object.freeze({
    moduleKey: "vault",
    actionType: "VAULT_CREATE_LIST",
    permissionKey: "content.manage_vault",
    originKind: "INTERACTIVE",
    executionKind: "SOURCE_DEVICE",
    reconciliationKind: "VAULT_LIST",
    writeSemantics: "NON_IDEMPOTENT_WRITE",
    commitClass: "BUSINESS_COMMIT",
    idempotencyNamespace: "vault-create-list",
    idempotencyEmbedsCreator: true,
    requiredSuccessField: "folderId",
  }),
  CUSTOM_RELAY_SEND: Object.freeze({
    moduleKey: "customs",
    actionType: "CUSTOM_RELAY_SEND",
    permissionKey: null,
    originKind: "SYSTEM",
    executionKind: "AUTHORIZED_DEVICE",
    reconciliationKind: "CUSTOM_RELAY",
    writeSemantics: "NON_IDEMPOTENT_WRITE",
    commitClass: "BUSINESS_COMMIT",
    idempotencyNamespace: "custom-relay",
    idempotencyEmbedsCreator: false,
    requiredSuccessField: "mediaId",
  }),
  CUSTOM_MANUAL_SEND: Object.freeze({
    moduleKey: "customs",
    actionType: "CUSTOM_MANUAL_SEND",
    permissionKey: "chats.reply",
    originKind: "INTERACTIVE",
    executionKind: "AUTHORIZED_DEVICE",
    reconciliationKind: "CUSTOM_MANUAL_DELIVERY",
    writeSemantics: "NON_IDEMPOTENT_WRITE",
    commitClass: "BUSINESS_COMMIT",
    idempotencyNamespace: "custom-manual",
    idempotencyEmbedsCreator: false,
    requiredSuccessField: "messageId",
    allowPrecommitPayloadRebind: true,
  }),
});

class ProgrammaticOfWriteAuthorityError extends Error {
  constructor(code, message, status = 409) {
    super(message);
    this.name = "ProgrammaticOfWriteAuthorityError";
    this.code = code;
    this.status = status;
  }
}

const MASS_QUEUE_CREATE_KINDS = new Set(["MASS_QUEUE_CREATE", "MASS_NATIVE_QUEUE_CREATE"]);
const MASS_PROVIDER_OBSERVED_KIND = "MASS_PROVIDER_QUEUE_OBSERVED";
const MASS_REMOTE_QUEUE_KINDS = new Set([...MASS_QUEUE_CREATE_KINDS, MASS_PROVIDER_OBSERVED_KIND]);
const MASS_QUEUE_CANCEL_KINDS = new Set(["MASS_QUEUE_CANCEL", "MASS_NATIVE_QUEUE_CANCEL"]);
function isMassQueueCreateKind(kind) { return MASS_QUEUE_CREATE_KINDS.has(String(kind || "").toUpperCase()); }
function isMassRemoteQueueKind(kind) { return MASS_REMOTE_QUEUE_KINDS.has(String(kind || "").toUpperCase()); }
function isMassQueueCancelKind(kind) { return MASS_QUEUE_CANCEL_KINDS.has(String(kind || "").toUpperCase()); }

function clean(value, max = 1000) {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, max) : null;
}
function object(value) { return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
function hashToken(value) { return crypto.createHash("sha256").update(String(value)).digest("hex"); }
function tokenMatches(token, expectedHash) {
  if (!token || !expectedHash) return false;
  const left = Buffer.from(hashToken(token), "hex");
  const right = Buffer.from(String(expectedHash), "hex");
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}
function leaseDuration(value) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return DEFAULT_LEASE_MS;
  return Math.max(MIN_LEASE_MS, Math.min(MAX_LEASE_MS, Math.floor(parsed)));
}
const VAULT_OPERATIONS = ["VAULT_CREATE_LIST", "VAULT_RELAY_SEND", "CUSTOM_RELAY_SEND"];
// writeCommitAt is the authoritative start. Old reconciliations without a
// commit stamp retain their first durable observation, never the latest poll.
function verificationStart(row, now) {
  for (const value of [row.writeCommitAt, object(row.result).reconciliationStartedAt, row.updatedAt]) {
    if (value && Number.isFinite(+new Date(value))) return new Date(value);
  }
  return now;
}
function verificationLimit(row, now) {
  return +verificationStart(row, now) + MAX_RECONCILIATION_WAIT_MS;
}
function boundedUntil(row, now, until) {
  return VAULT_OPERATIONS.includes(row?.actionType)
    ? new Date(Math.min(+until, verificationLimit(row, now))) : until;
}
function writeClock(db, fallbackNow = new Date()) {
  return dbAuthorityNow({ db, fallbackNow });
}
function mintLease(now, leaseMs = DEFAULT_LEASE_MS) {
  const token = crypto.randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token), until: new Date(now.getTime() + leaseDuration(leaseMs)) };
}
function productKind(value) {
  const key = clean(value, 80)?.toUpperCase();
  const config = key ? PRODUCT_WRITE_KINDS[key] : null;
  if (!config) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_KIND_INVALID", "Unsupported programmatic write kind", 400);
  return { key, config };
}
function publicDelivery(delivery) {
  if (!delivery) return null;
  return {
    id: delivery.id,
    agencyId: delivery.agencyId,
    creatorId: delivery.creatorId,
    actionType: delivery.actionType,
    targetId: delivery.targetId || null,
    originKind: delivery.originKind,
    sourceDeviceId: delivery.sourceDeviceId || null,
    payloadFingerprint: delivery.payloadFingerprint || null,
    executionKind: delivery.executionKind || null,
    reconciliationKind: delivery.reconciliationKind || null,
    idempotencyKey: delivery.idempotencyKey || null,
    status: delivery.status,
    leaseRevision: Number(delivery.leaseRevision || 0),
    writeCommitRevision: Number(delivery.writeCommitRevision || 0),
    writeCommitAt: delivery.writeCommitAt || null,
    failureCode: delivery.failureCode || null,
    failureCategory: delivery.failureCategory || null,
    result: relayPages.relayKind(storedProgrammaticKind(delivery)) ? relayPages.visibleResult(delivery) : object(delivery.result),
    messageId: delivery.messageId || null,
    intentAcknowledgedAt: delivery.intentAcknowledgedAt || null,
    remoteLifecycleState: delivery.remoteLifecycleState || null,
    remoteTargetId: delivery.remoteTargetId || null,
    remoteLifecycleObservedAt: delivery.remoteLifecycleObservedAt || null,
    remoteSettledAt: delivery.remoteSettledAt || null,
    finishedAt: delivery.finishedAt || null,
    createdAt: delivery.createdAt || null,
    updatedAt: delivery.updatedAt || null,
  };
}
function assertProgrammaticIdempotencyNamespace(kind, config, creatorId, idempotencyKey) {
  const key = clean(idempotencyKey, 500);
  const namespace = clean(config.idempotencyNamespace, 80);
  if (!key || !namespace) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_IDEMPOTENCY_NAMESPACE_INVALID", "Programmatic write idempotency namespace is not configured", 500);
  const prefix = `${namespace}:`;
  if (!key.startsWith(prefix)) {
    throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_IDEMPOTENCY_NAMESPACE_MISMATCH", `Idempotency key must use the ${namespace}: namespace for ${kind}`, 400);
  }
  const rest = key.slice(prefix.length);
  if (!rest) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_IDEMPOTENCY_SUFFIX_REQUIRED", "Programmatic write idempotency key suffix is required", 400);
  if (config.idempotencyEmbedsCreator) {
    const creatorPrefix = `${creatorId}:`;
    if (!rest.startsWith(creatorPrefix) || !rest.slice(creatorPrefix.length)) {
      throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_IDEMPOTENCY_CREATOR_MISMATCH", "Programmatic write idempotency key is not bound to the requested creator", 400);
    }
  } else if (kind === "CUSTOM_RELAY_SEND") {
    const parts = rest.split(":");
    if (parts.length !== 2 || !clean(parts[0], 180) || !/^\d+$/.test(parts[1] || "")) {
      throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_IDEMPOTENCY_NAMESPACE_MISMATCH", "Custom relay idempotency key must be custom-relay:<submissionId>:<index>", 400);
    }
  } else if (kind === "CUSTOM_MANUAL_SEND") {
    const parts = rest.split(":");
    if (parts.length !== 3 || !clean(parts[0], 180) || !clean(parts[1], 180) || !/^\d+$/.test(parts[2] || "")) {
      throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_IDEMPOTENCY_NAMESPACE_MISMATCH", "Custom manual-send idempotency key must be custom-manual:<orderId>:<submissionId>:<deliveryPhase>", 400);
    }
  }
}
function assertCompletionEvidence(delivery, result) {
  const kind = storedProgrammaticKind(delivery);
  const { config } = productKind(kind);
  const field = clean(config.requiredSuccessField, 80);
  if (!field) return;
  const value = field === "folderId" ? clean(result.folderId || object(result.list).id, 180) : clean(result[field], 180);
  if (!value) {
    throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_COMPLETION_EVIDENCE_REQUIRED", `${kind} requires ${field} before durable success may be recorded`, 409);
  }
}
function assertProgrammaticWriteDue(delivery, now) {
  const notBefore = delivery.notBefore instanceof Date ? delivery.notBefore : new Date(delivery.notBefore);
  if (!Number.isFinite(notBefore.getTime())) {
    throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_SCHEDULE_INVALID", "Programmatic write has no valid retry deadline", 409);
  }
  if (notBefore > now) {
    const error = new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_NOT_DUE", `Programmatic write may resume after ${notBefore.toISOString()}`, 409);
    error.retryAt = notBefore.toISOString();
    error.retryAfterMs = notBefore.getTime() - now.getTime();
    throw error;
  }
}
function massSettlementAcknowledgement(delivery, outcome, queueId = null) {
  const kind = storedProgrammaticKind(delivery);
  const native = kind === "MASS_NATIVE_QUEUE_CREATE" || kind === "MASS_NATIVE_QUEUE_CANCEL";
  return {
    authorityVersion: native ? "MASS_NATIVE_V3" : "MASS_RECEIPT_V1",
    writeId: delivery.id, writeCommitRevision: delivery.writeCommitRevision,
    requestKey: native ? object(delivery.payload).nativeRequestKey : delivery.idempotencyKey,
    kind, deviceId: native ? delivery.sourceDeviceId : object(delivery.result).massSettlementDeviceId,
    outcome, ...(object(delivery.result).possibleDuplicate === true ? { possibleDuplicate: true } : {}),
    ...(outcome === "PROVEN_SUCCESS" ? { queueId: queueId || delivery.remoteTargetId } : { providerStatus: object(delivery.result).providerStatus }),
  };
}
function assertPayloadBinding(existing, input, config) {
  if (existing.agencyId !== input.agencyId || existing.creatorId !== input.creatorId || existing.actionType !== config.actionType
      || existing.originKind !== config.originKind || existing.moduleKey !== config.moduleKey
      || existing.executionKind !== config.executionKind || existing.reconciliationKind !== config.reconciliationKind) {
    throw new ProgrammaticOfWriteAuthorityError("IDEMPOTENCY_CONFLICT", "Idempotency key is already bound to another programmatic write authority identity", 409);
  }
  const existingFingerprint = clean(existing.payloadFingerprint, 200);
  const requestedFingerprint = clean(input.payloadFingerprint, 200);
  if (!existingFingerprint || !requestedFingerprint || existingFingerprint !== requestedFingerprint) {
    throw new ProgrammaticOfWriteAuthorityError("IDEMPOTENCY_CONFLICT", "Idempotency key payload fingerprint does not match the existing write", 409);
  }
}
function requiresSchedulePermission(kind, payload) {
  return kind === "MASS_NATIVE_QUEUE_CREATE" && object(payload).nativeScheduled !== false;
}

async function assertLiveActor({ db, agencyId, userId, memberId, accessEpoch, creatorId, permissionKey, requireSchedule = false }) {
  let fenced;
  try {
    fenced = await assertExecutionAccessFence({ db, agencyId, userId, memberId, accessEpoch, creatorId, lock: true });
  } catch (error) {
    if (error instanceof ExecutionAccessFenceError) {
      throw new ProgrammaticOfWriteAuthorityError(error.code, error.message, error.status);
    }
    throw error;
  }
  if (permissionKey && !(await canUsePermission({ member: fenced.member, key: permissionKey, db }))) {
    throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_FORBIDDEN", `${permissionKey} permission is required`, 403);
  }
  if (requireSchedule && !(await canUsePermission({ member: fenced.member, key: "chats.schedule", db }))) {
    throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_FORBIDDEN", "chats.schedule permission is required", 403);
  }
  return fenced;
}
async function assertDevice({ db, agencyId, userId, deviceId }) {
  const device = await db.workerDevice.findFirst({ where: { id: deviceId, agencyId, userId } });
  if (!device) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_DEVICE_INVALID", "Authenticated device is not registered for this agency", 403);
  return device;
}


const CLIENT_RESULT_FIELDS = Object.freeze({
  MASS_QUEUE_CREATE: Object.freeze({ checkpoint: [], complete: ["queueId", "dispatchId", "audienceCount", "audienceHash", "contentHash"], reconcile: ["dispatchId", "audienceCount", "audienceHash", "contentHash", "candidates", "successfulReadback", "negativeObservationIsNotProof"] }),
  MASS_QUEUE_CANCEL: Object.freeze({ checkpoint: [], complete: ["queueId", "alreadyAbsent"], reconcile: ["queueId", "alreadyAbsent"] }),
  MASS_NATIVE_QUEUE_CREATE: Object.freeze({ checkpoint: [], complete: [], reconcile: [] }),
  MASS_NATIVE_QUEUE_CANCEL: Object.freeze({ checkpoint: [], complete: [], reconcile: [] }),
  VAULT_CREATE_LIST: Object.freeze({ checkpoint: ["vaultListPreflight"], complete: ["list", "folderId", "vaultListPreflight", "clientRequestId"], reconcile: ["list", "folderId", "vaultListPreflight", "clientRequestId", "vaultListProofKind", "vaultListCandidates", "vaultListReason", "vaultListCandidateIds", "vaultListNewIds", "reconciliationEvidenceInsufficient", "negativeObservationIsNotProof"] }),
  VAULT_RELAY_SEND: Object.freeze({ checkpoint: ["relayPreflight"], complete: ["mediaId", "mediaType", "mediaIsReady", "messageId"], reconcile: ["mediaId", "mediaType", "mediaIsReady", "messageId"] }),
  CUSTOM_RELAY_SEND: Object.freeze({ checkpoint: ["relayPreflight"], complete: ["mediaId", "mediaType", "mediaIsReady", "messageId"], reconcile: ["mediaId", "mediaType", "mediaIsReady", "messageId"] }),
  CUSTOM_MANUAL_SEND: Object.freeze({ checkpoint: [], complete: [], reconcile: [] }),
});
function storedProgrammaticKind(delivery) { return clean(object(delivery?.result).programmaticWriteKind, 80)?.toUpperCase() || null; }
function sanitizeClientResult(delivery, value, phase) {
  const source = object(value);
  const kind = storedProgrammaticKind(delivery);
  const allowed = new Set(CLIENT_RESULT_FIELDS[kind]?.[phase] || []);
  const sanitized = Object.fromEntries(Object.entries(source).filter(([key]) => allowed.has(key)));
  if (kind === "VAULT_CREATE_LIST" && phase === "reconcile") {
    // Readback describes candidates, never the exact result of the lost POST.
    sanitized.vaultListCandidates = require("./vault-list-resolution-service").mergeVaultListCandidates(delivery.result, sanitized);
    delete sanitized.folderId;
    delete sanitized.list;
    delete sanitized.vaultListProofKind;
  }
  return sanitized;
}

async function sweepExpiredProgrammaticWriteLeases({ db = prisma, agencyId, creatorId = null, creatorIds = null, now: fallbackNow = new Date() } = {}) {
  const now = await writeClock(db, fallbackNow);
  const scopedCreatorIds = Array.isArray(creatorIds) ? [...new Set(creatorIds.map(String).filter(Boolean))] : null;
  const creatorWhere = creatorId ? { creatorId } : (scopedCreatorIds ? { creatorId: { in: scopedCreatorIds.length ? scopedCreatorIds : ["__none__"] } } : {});
  const scopeWhere = { ...(agencyId ? { agencyId } : {}), originKind: { not: "AUTOMATION" }, ...creatorWhere };
  // PW-02. An unarmed grant has a shorter bound than its provider lease.
  // The same bounded cleanup runs for maintenance and inline lane admission.
  let changed = db.customManualWriteAttempt
    ? await require("./custom-manual-permission-lifecycle-service").expireHolds(db, agencyId, creatorId, scopedCreatorIds, now)
    : 0;
  const scanPage = async ({ where, select }, visit) => {
    const page = await db.automationDelivery.findMany({ where, select, orderBy: [{ claimUntil: "asc" }, { id: "asc" }], take: 100 });
    for (const row of page) await visit(row);
  };
  const closeIfBoundExpired = async (row, where) => {
    const result = object(row.result);
    const startedAt = verificationStart(row, now);
    if (!Number.isFinite(startedAt.getTime()) || now.getTime() - startedAt.getTime() < MAX_RECONCILIATION_WAIT_MS) return false;
    const closed = await db.automationDelivery.updateMany({
      where,
      data: {
        status: "FAILED",
        failureCode: "outcome_unresolved_do_not_retry",
        failureCategory: FAILURE_CATEGORIES.TERMINAL,
        ...(isMassQueueCreateKind(storedProgrammaticKind(row)) ? { remoteLifecycleState: "UNKNOWN", remoteLifecycleObservedAt: now, remoteSettledAt: null } : {}),
        lastError: "Reconciliation owner disappeared and the bounded verification window expired; logical commit closed permanently without retry",
        result: { ...result, outcomeState: "UNRESOLVED_DO_NOT_RETRY", unresolvedClosedAt: now.toISOString(), unresolvedCloseReason: "MAINTENANCE_RECONCILIATION_WINDOW_EXPIRED" },
        finishedAt: now, claimedByDeviceId: null, claimedAt: null, claimUntil: null, leaseTokenHash: null, leaseRevision: { increment: 1 }, lastCheckedAt: now,
      },
    });
    changed += closed.count;
    return Boolean(closed.count);
  };
  await scanPage({
    where: {
      ...scopeWhere,
      status: { in: ["CLAIMED", "RUNNING", "COMMITTING", "RECONCILE_REQUIRED"] },
      claimUntil: { lte: now },
    },
    select: { id: true, status: true, leaseRevision: true, result: true, writeCommitRevision: true, failureCode: true, writeCommitAt: true, updatedAt: true },
  }, async (row) => {
    const precommit = row.status === "CLAIMED" || row.status === "RUNNING";
    const reconciling = row.status === "RECONCILE_REQUIRED";
    if (reconciling && await closeIfBoundExpired(row, { id: row.id, status: row.status, leaseRevision: row.leaseRevision, claimUntil: { lte: now } })) return;
    const nextStatus = precommit ? "RETRY_SCHEDULED" : "RECONCILE_REQUIRED";
    const data = {
      status: nextStatus, claimedByDeviceId: null, claimedAt: null, claimUntil: null, leaseTokenHash: null, leaseRevision: { increment: 1 }, lastCheckedAt: now,
      ...(precommit ? {
        failureCode: "programmatic_precommit_lease_expired", failureCategory: FAILURE_CATEGORIES.DEFINITE_NO_WRITE_RETRYABLE,
        result: { ...object(row.result), outcomeState: "PROVEN_NO_EFFECT", leaseExpiredAt: now.toISOString() },
      } : {
        failureCode: row.failureCode || "write_outcome_unknown", failureCategory: FAILURE_CATEGORIES.OUTCOME_UNKNOWN_RECONCILE,
        result: { ...object(row.result), outcomeState: "RECONCILE_REQUIRED", reconciliationStartedAt: verificationStart(row, now).toISOString(), reconciliationLeaseExpiredAt: now.toISOString() },
      }),
    };
    const result = await db.automationDelivery.updateMany({ where: { id: row.id, status: row.status, leaseRevision: row.leaseRevision, claimUntil: { lte: now } }, data });
    changed += result.count;
  });
  // A reconciler may disappear and leave a deliberately unleased RECONCILE_REQUIRED
  // row. It still owns the global creator write lane, so maintenance must eventually
  // close it no-retry once the original bounded verification window expires.
  await scanPage({
    where: { ...scopeWhere, OR: [
      { status: "RECONCILE_REQUIRED", claimUntil: null, OR: [
        { writeCommitAt: { lte: new Date(now.getTime() - MAX_RECONCILIATION_WAIT_MS) } },
        { writeCommitAt: null, updatedAt: { lte: new Date(now.getTime() - MAX_RECONCILIATION_WAIT_MS) } },
      ] },
      // Pre-upgrade leases may outlive the absolute verification window.
      { status: "RECONCILE_REQUIRED", actionType: { in: VAULT_OPERATIONS },
        writeCommitAt: { lte: new Date(now.getTime() - MAX_RECONCILIATION_WAIT_MS) } },
    ] },
    select: { id: true, status: true, leaseRevision: true, result: true, failureCode: true, writeCommitAt: true, updatedAt: true, claimUntil: true },
  }, async (row) => {
    await closeIfBoundExpired(row, { id: row.id, status: "RECONCILE_REQUIRED", leaseRevision: row.leaseRevision, claimUntil: row.claimUntil });
  });
  return changed;
}


function massIntentTerminalOutcome(delivery) {
  if (!delivery) return null;
  if (delivery.status === "COMPLETED") return "PROVEN_SUCCESS";
  if (delivery.status === "FAILED" && delivery.failureCode === "outcome_unresolved_do_not_retry") return "UNRESOLVED_DO_NOT_RETRY";
  // Terminal pre-wire rejection/no-effect is a real logical MASS outcome. It
  // must be acknowledgeable; otherwise the one-unacknowledged-intent unique
  // index permanently deadlocks the creator after a correct fail-closed fence.
  if (["FAILED", "SKIPPED", "CANCELED"].includes(String(delivery.status || ""))) return "PROVEN_NO_EFFECT";
  return null;
}

const massLateReceipts = require("./mass-late-receipt-service");
const massAttempts = require("./mass-write-attempt-service");

async function reserveMassLogicalIntent(input) {
  const { config } = productKind("MASS_QUEUE_CREATE");
  const agencyId = clean(input.agencyId, 180);
  const userId = clean(input.userId, 180);
  const memberId = clean(input.memberId, 180);
  const creatorId = clean(input.creatorId, 180);
  const deviceId = clean(input.deviceId, 180);
  const dispatchId = clean(input.dispatchId, 180);
  const payloadFingerprint = clean(input.payloadFingerprint, 200);
  const accessEpoch = Number(input.accessEpoch);
  if (!agencyId || !userId || !memberId || !creatorId || !deviceId || !dispatchId || !payloadFingerprint || !Number.isInteger(accessEpoch) || accessEpoch < 0) {
    throw new ProgrammaticOfWriteAuthorityError("MASS_INTENT_RESERVE_INVALID", "MASS logical intent identity, actor, device and fingerprint are required", 400);
  }
  const idempotencyKey = `mass:${creatorId}:${dispatchId}`;
  assertProgrammaticIdempotencyNamespace("MASS_QUEUE_CREATE", config, creatorId, idempotencyKey);
  const now = new Date();
  return runDbTransaction(prisma, async (tx) => {
    await lockBillingWriteAdmission({ db: tx, agencyId });
    const { lockAgencyPipelineLifecycle, lockCreatorPipelineLifecycle } = require("./custom-content-pipeline-authority-service");
    await lockAgencyPipelineLifecycle({ db: tx, agencyId });
    await lockCreatorPipelineLifecycle({ db: tx, agencyId, creatorId });
    await assertDevice({ db: tx, agencyId, userId, deviceId });
    await assertLiveActor({ db: tx, agencyId, userId, memberId, accessEpoch, creatorId, permissionKey: config.permissionKey });

    const current = await tx.automationDelivery.findFirst({
      where: { agencyId, creatorId, actionType: "MASS_QUEUE_CREATE", intentAcknowledgedAt: null },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    if (current) {
      if (clean(current.payloadFingerprint, 200) !== payloadFingerprint) {
        throw new ProgrammaticOfWriteAuthorityError("MASS_INTENT_ACK_REQUIRED", "Another unacknowledged MASS logical intent already exists for this creator", 409);
      }
      return {
        ok: true,
        replay: true,
        ownedByThisDevice: current.sourceDeviceId === deviceId,
        terminalOutcome: massIntentTerminalOutcome(current),
        canAbandonPrecommit: !current.writeCommitAt && !["COMMITTING", "RECONCILE_REQUIRED"].includes(String(current.status || "")),
        delivery: publicDelivery(current),
      };
    }

    const unresolvedSamePayload = await tx.automationDelivery.findFirst({
      where: {
        agencyId, creatorId, actionType: "MASS_QUEUE_CREATE", payloadFingerprint,
        status: "FAILED", failureCode: "outcome_unresolved_do_not_retry",
        OR: [{ remoteLifecycleState: null }, { remoteLifecycleState: { not: "SETTLED" } }],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    if (unresolvedSamePayload) {
      throw new ProgrammaticOfWriteAuthorityError(
        "MASS_UNRESOLVED_SAME_PAYLOAD",
        "A previous MASS send with the same reviewed audience/content has an unresolved remote outcome. Refresh/cancel native queues until that remote debt is settled before attempting the same payload again.",
        409,
      );
    }

    const reused = await tx.automationDelivery.findUnique({ where: { idempotencyKey } });
    if (reused) {
      if (clean(reused.payloadFingerprint, 200) !== payloadFingerprint || reused.creatorId !== creatorId || reused.actionType !== "MASS_QUEUE_CREATE") {
        throw new ProgrammaticOfWriteAuthorityError("IDEMPOTENCY_CONFLICT", "MASS dispatchId is already bound to another logical intent", 409);
      }
      throw new ProgrammaticOfWriteAuthorityError("MASS_DISPATCH_ID_ALREADY_USED", "This MASS dispatchId was already acknowledged; start a new logical intent with a new dispatchId", 409);
    }

    let delivery;
    try {
      await assertMassCreateAdmission({ db: tx, agencyId, creatorId });
      await assertBillingWriteAdmission({ db: tx, agencyId, creatorId });
      delivery = await tx.automationDelivery.create({
        data: {
          agencyId, creatorId,
          moduleKey: config.moduleKey,
          actionType: config.actionType,
          targetId: dispatchId,
          idempotencyKey,
          payload: object(input.payload),
          status: "QUEUED",
          scheduledAt: now,
          notBefore: now,
          maxAttempts: Math.max(1, Math.min(20, Number(input.maxAttempts) || 8)),
          createdByUserId: userId,
          originKind: config.originKind,
          sourceDeviceId: deviceId,
          payloadFingerprint,
          executionKind: config.executionKind,
          reconciliationKind: config.reconciliationKind,
          intentAcknowledgedAt: null,
          remoteLifecycleState: "PRECOMMIT",
          remoteLifecycleObservedAt: now,
          result: { reservedAt: now.toISOString(), logicalIntentReservedAt: now.toISOString(), programmaticWriteKind: "MASS_QUEUE_CREATE" },
        },
      });
    } catch (error) {
      if (error?.code === "P2002") {
        throw new ProgrammaticOfWriteAuthorityError("MASS_INTENT_RESERVE_RACE", "Another device reserved the MASS logical intent concurrently; retry to recover the server-canonical intent", 409);
      }
      throw error;
    }
    await massLateReceipts.recordReplacementTx(tx, delivery);
    return { ok: true, replay: false, ownedByThisDevice: true, terminalOutcome: null, canAbandonPrecommit: true, delivery: publicDelivery(delivery) };
  }, { timeout: 30_000 });
}

async function getCurrentMassLogicalIntent(input) {
  const agencyId = clean(input.agencyId, 180); const userId = clean(input.userId, 180); const memberId = clean(input.memberId, 180);
  const creatorId = clean(input.creatorId, 180); const deviceId = clean(input.deviceId, 180); const accessEpoch = Number(input.accessEpoch);
  if (!agencyId || !userId || !memberId || !creatorId || !deviceId || !Number.isInteger(accessEpoch) || accessEpoch < 0) {
    throw new ProgrammaticOfWriteAuthorityError("MASS_INTENT_GET_INVALID", "MASS logical intent actor/device identity is required", 400);
  }
  await assertDevice({ db: prisma, agencyId, userId, deviceId });
  await assertLiveActor({ db: prisma, agencyId, userId, memberId, accessEpoch, creatorId, permissionKey: "chats.mass_message" });
  const delivery = await prisma.automationDelivery.findFirst({
    where: { agencyId, creatorId, actionType: "MASS_QUEUE_CREATE", intentAcknowledgedAt: null },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  const warningPage = await massLateReceipts.listWarningsTx(prisma, { agencyId, creatorId });
  const warningFields = { warnings: warningPage.warnings, warningNextCursor: warningPage.nextCursor };
  if (!delivery) return { ok: true, intent: null, ...warningFields };
  return {
    ok: true, ...warningFields,
    intent: publicDelivery(delivery),
    terminalOutcome: massIntentTerminalOutcome(delivery),
    ownedByThisDevice: delivery.sourceDeviceId === deviceId,
    canAbandonPrecommit: !delivery.writeCommitAt && !["COMMITTING", "RECONCILE_REQUIRED"].includes(String(delivery.status || "")),
  };
}

async function acknowledgeMassLogicalIntent(input) {
  const agencyId = clean(input.agencyId, 180); const userId = clean(input.userId, 180); const memberId = clean(input.memberId, 180);
  const creatorId = clean(input.creatorId, 180); const deviceId = clean(input.deviceId, 180); const dispatchId = clean(input.dispatchId, 180); const accessEpoch = Number(input.accessEpoch);
  if (!agencyId || !userId || !memberId || !creatorId || !deviceId || !dispatchId || !Number.isInteger(accessEpoch) || accessEpoch < 0) {
    throw new ProgrammaticOfWriteAuthorityError("MASS_INTENT_ACK_INVALID", "MASS logical intent acknowledgement identity is required", 400);
  }
  return runDbTransaction(prisma, async (tx) => {
    await assertDevice({ db: tx, agencyId, userId, deviceId });
    await assertLiveActor({ db: tx, agencyId, userId, memberId, accessEpoch, creatorId, permissionKey: "chats.mass_message" });
    const delivery = await tx.automationDelivery.findFirst({ where: { agencyId, creatorId, actionType: "MASS_QUEUE_CREATE", targetId: dispatchId } });
    if (!delivery) throw new ProgrammaticOfWriteAuthorityError("MASS_INTENT_NOT_FOUND", "MASS logical intent was not found", 404);
    if (delivery.intentAcknowledgedAt) return { ok: true, duplicate: true, terminalOutcome: massIntentTerminalOutcome(delivery), delivery: publicDelivery(delivery) };
    if (!massIntentTerminalOutcome(delivery)) {
      throw new ProgrammaticOfWriteAuthorityError("MASS_INTENT_NOT_TERMINAL", "Active MASS logical intent cannot be acknowledged before a terminal outcome", 409);
    }
    const now = new Date();
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, intentAcknowledgedAt: null, status: delivery.status },
      data: { intentAcknowledgedAt: now, result: { ...object(delivery.result), massIntentAcknowledgedAt: now.toISOString() } },
    });
    if (!changed.count) throw new ProgrammaticOfWriteAuthorityError("MASS_INTENT_ACK_RACE", "MASS logical intent changed before acknowledgement", 409);
    const acknowledged = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    return { ok: true, terminalOutcome: massIntentTerminalOutcome(acknowledged), delivery: publicDelivery(acknowledged) };
  }, { timeout: 30_000 });
}

async function abandonMassLogicalIntentPrecommit(input) {
  const agencyId = clean(input.agencyId, 180); const userId = clean(input.userId, 180); const memberId = clean(input.memberId, 180);
  const creatorId = clean(input.creatorId, 180); const deviceId = clean(input.deviceId, 180); const dispatchId = clean(input.dispatchId, 180); const accessEpoch = Number(input.accessEpoch);
  if (!agencyId || !userId || !memberId || !creatorId || !deviceId || !dispatchId || !Number.isInteger(accessEpoch) || accessEpoch < 0) {
    throw new ProgrammaticOfWriteAuthorityError("MASS_INTENT_ABANDON_INVALID", "MASS logical intent abandon identity is required", 400);
  }
  return runDbTransaction(prisma, async (tx) => {
    const { lockAgencyPipelineLifecycle, lockCreatorPipelineLifecycle } = require("./custom-content-pipeline-authority-service");
    await lockAgencyPipelineLifecycle({ db: tx, agencyId });
    await lockCreatorPipelineLifecycle({ db: tx, agencyId, creatorId });
    await lockAutomationWriteCommitFence({ db: tx, agencyId, creatorId });
    await assertDevice({ db: tx, agencyId, userId, deviceId });
    await assertLiveActor({ db: tx, agencyId, userId, memberId, accessEpoch, creatorId, permissionKey: "chats.mass_message" });
    const delivery = await tx.automationDelivery.findFirst({ where: { agencyId, creatorId, actionType: "MASS_QUEUE_CREATE", targetId: dispatchId, intentAcknowledgedAt: null } });
    if (!delivery) throw new ProgrammaticOfWriteAuthorityError("MASS_INTENT_NOT_FOUND", "Unacknowledged MASS logical intent was not found", 404);
    if (delivery.writeCommitAt || ["COMMITTING", "RECONCILE_REQUIRED"].includes(String(delivery.status || ""))) {
      throw new ProgrammaticOfWriteAuthorityError("MASS_INTENT_WORK_EXISTS", "MASS intent reached the external commit boundary and cannot be abandoned as precommit", 409);
    }
    if (TERMINAL_STATUSES.has(delivery.status) && delivery.status !== "CANCELED") {
      throw new ProgrammaticOfWriteAuthorityError("MASS_INTENT_NOT_PRECOMMIT", "Terminal MASS result must be acknowledged instead of abandoned", 409);
    }
    const now = new Date();
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, writeCommitAt: null, intentAcknowledgedAt: null, leaseRevision: delivery.leaseRevision },
      data: {
        status: "CANCELED", intentAcknowledgedAt: now, remoteLifecycleState: "SETTLED", remoteLifecycleObservedAt: now, remoteSettledAt: now,
        failureCode: "mass_intent_abandoned_precommit", failureCategory: FAILURE_CATEGORIES.TERMINAL,
        lastError: "MASS logical intent was explicitly abandoned before external commit", finishedAt: now, claimUntil: null, leaseTokenHash: null,
        result: { ...object(delivery.result), outcomeState: "PROVEN_NO_EFFECT", massIntentAbandonedAt: now.toISOString(), massIntentAcknowledgedAt: now.toISOString() },
      },
    });
    if (!changed.count) throw new ProgrammaticOfWriteAuthorityError("MASS_INTENT_ABANDON_RACE", "MASS logical intent changed before precommit abandon", 409);
    return { ok: true, delivery: publicDelivery(await tx.automationDelivery.findUnique({ where: { id: delivery.id } })) };
  }, { timeout: 30_000 });
}

function mintWriteSettlementToken() {
  const token = crypto.randomBytes(32).toString("base64url");
  return { token, hash: hashToken(token) };
}

function mintNativeMassSettlementToken() { return mintWriteSettlementToken(); }

async function readBoundNativeMassCommitGrant(input) {
  const agencyId = clean(input.agencyId, 180);
  const creatorId = clean(input.creatorId, 180);
  const deviceId = clean(input.deviceId, 180);
  const userId = clean(input.userId, 180);
  const kind = clean(input.kind, 80)?.toUpperCase();
  const idempotencyKey = clean(input.idempotencyKey, 500);
  const payloadFingerprint = clean(input.payloadFingerprint, 200);
  const requestKey = clean(input.requestKey, 500);
  const expectedWriteId = clean(input.writeId, 180);
  const expectedRevision = Number(input.writeCommitRevision || 0);
  const mintSettlement = input.mintSettlement === true;
  if (!agencyId || !creatorId || !deviceId || !userId || !kind || !idempotencyKey || !payloadFingerprint || !requestKey) {
    throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_SETTLEMENT_BINDING_INVALID", "Native MASS settlement binding is incomplete", 500);
  }
  return runDbTransaction(prisma, async (tx) => {
    // Capability minting and exact response settlement share the same agency
    // commit fence. Without this serialization two simultaneous duplicate
    // preflights could both read the same result JSON and last-write-wins one
    // another's token hash, retroactively invalidating an already-issued grant.
    await lockMassDeliveryScope({ db: tx, agencyId, creatorId });
    await lockAutomationWriteCommitFence({ db: tx, agencyId, creatorId });
    const delivery = expectedWriteId
      ? await tx.automationDelivery.findUnique({ where: { id: expectedWriteId } })
      : await tx.automationDelivery.findUnique({ where: { idempotencyKey } });
    if (!delivery || delivery.agencyId !== agencyId || delivery.creatorId !== creatorId || delivery.sourceDeviceId !== deviceId
        || delivery.createdByUserId !== userId || storedProgrammaticKind(delivery) !== kind
        || clean(delivery.idempotencyKey, 500) !== idempotencyKey || clean(delivery.payloadFingerprint, 200) !== payloadFingerprint
        || clean(object(delivery.payload).nativeRequestKey, 500) !== requestKey) {
      throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_WRITE_BINDING_MISMATCH", "Native MASS preflight replay belongs to another request/device/actor", 403);
    }
    if (delivery.status !== "COMMITTING" || !delivery.writeCommitAt || Number(delivery.writeCommitRevision || 0) < 1) {
      throw new ProgrammaticOfWriteAuthorityError(
        delivery.status === "COMPLETED" ? "MASS_NATIVE_WRITE_ALREADY_SETTLED" : "MASS_NATIVE_WRITE_NOT_COMMITTING",
        delivery.status === "COMPLETED"
          ? "Native MASS write already settled; another physical request must not be released"
          : `Native MASS write status is ${delivery.status}; no physical commit capability can be minted`,
        409,
      );
    }
    if (expectedRevision > 0 && Number(delivery.writeCommitRevision) !== expectedRevision) {
      throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_COMMIT_REVISION_MISMATCH", "Native MASS preflight commit revision changed before capability minting", 409);
    }
    await massAttempts.ensureAttempt(tx, delivery);
    if (!mintSettlement) return { delivery, settlement: null };
    const settlement = mintNativeMassSettlementToken();
    const currentResult = object(delivery.result);
    const priorSettlementHashes = (Array.isArray(currentResult.nativeSettlementTokenHashes) ? currentResult.nativeSettlementTokenHashes : [])
      .map((value) => clean(value, 200)).filter(Boolean);
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, status: "COMMITTING", writeCommitRevision: delivery.writeCommitRevision },
      data: { result: { ...currentResult, nativeSettlementTokenHashes: [...priorSettlementHashes, settlement.hash] } },
    });
    if (!changed.count) {
      throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_SETTLEMENT_CAPABILITY_RACE", "Native MASS write changed before settlement capability could be attached", 409);
    }
    await massAttempts.ensureAttempt(tx, delivery, [settlement.hash]);
    return { delivery, settlement };
  }, { timeout: 30_000 });
}



async function appendCustomManualSettlementCapabilityTx(tx, delivery) {
  const settlement = mintWriteSettlementToken();
  const currentResult = object(delivery.result);
  const attempt = await customAttempts.ensureAttempt(tx, delivery);
  if (!attempt) throw new ProgrammaticOfWriteAuthorityError("CUSTOM_MANUAL_ATTEMPT_HISTORY_REQUIRED", "The current Custom attempt has no verifiable binding", 409);
  const priorHashes = attempt.tokenHashes;
  await customAttempts.appendAttemptToken(tx, attempt, settlement.hash);
  const changed = await tx.automationDelivery.updateMany({
    where: { id: delivery.id, status: "COMMITTING", writeCommitRevision: delivery.writeCommitRevision },
    data: { result: { ...currentResult, customManualSettlementTokenHashes: [...priorHashes, settlement.hash] } },
  });
  if (!changed.count) throw new ProgrammaticOfWriteAuthorityError("CUSTOM_MANUAL_SETTLEMENT_CAPABILITY_RACE", "Custom manual write changed before settlement capability could be attached", 409);
  return settlement;
}

async function recoverCustomManualPermission(input) {
  return runDbTransaction(prisma, async (tx) => {
    const permission = await customAttempts.readPermission(tx, input);
    if (!permission) return null;
    // A replay can recover a previously granted attempt, but cannot bypass the
    // authenticated principal or make a different request share its identity.
    await assertExecutionMemberFence({ db: tx, agencyId: input.agencyId, userId: input.userId, memberId: input.memberId, accessEpoch: input.accessEpoch, lock: true });
    await assertDevice({ db: tx, agencyId: input.agencyId, userId: input.userId, deviceId: input.deviceId });
    if (permission.creatorId !== input.creatorId || permission.actorUserId !== input.userId || permission.requestDigest !== input.requestDigest) {
      throw new ProgrammaticOfWriteAuthorityError("CUSTOM_DELIVERY_PERMISSION_REQUEST_CONFLICT", "Permission request identity is already bound to another immutable request", 409);
    }
    await lockAutomationWriteCommitFence({ db: tx, agencyId: permission.agencyId, creatorId: permission.creatorId });
    const attempt = await customAttempts.readAttempt(tx, permission.writeId, permission.writeCommitRevision, true);
    if (!attempt) throw new ProgrammaticOfWriteAuthorityError("CUSTOM_DELIVERY_ATTEMPT_HISTORY_EXPIRED", "The consumed attempt history has expired; this request identity cannot authorize another physical write", 410);
    const binding = object(attempt.binding);
    const commit = { authorityVersion: "CUSTOM_MANUAL_V2", writeId: attempt.writeId, writeCommitRevision: Number(attempt.writeCommitRevision),
      idempotencyKey: binding.idempotencyKey, writeCommitAt: binding.writeCommitAt, permissionRequestId: attempt.permissionRequestId };
    const response = { ok: true, protocol: customAttempts.ATTEMPT_PROTOCOL, permissionRequestId: attempt.permissionRequestId, commit };
    if (attempt.acknowledgement) return { ...response, allow: false, code: "CUSTOM_DELIVERY_ATTEMPT_SETTLED", settlementAcknowledgement: { ...attempt.acknowledgement, duplicate: true } };
    const delivery = await tx.automationDelivery.findUnique({ where: { id: attempt.writeId } });
    if (!delivery || delivery.status !== "COMMITTING" || Number(delivery.writeCommitRevision) !== Number(attempt.writeCommitRevision) || !delivery.writeCommitAt) {
      return { ...response, allow: false, code: "CUSTOM_DELIVERY_OUTCOME_UNRESOLVED", error: "The original physical request cannot be released again; its outcome requires settlement" };
    }
    await assertLiveActor({ db: tx, agencyId: input.agencyId, userId: input.userId, memberId: input.memberId, accessEpoch: input.accessEpoch, creatorId: input.creatorId, permissionKey: "chats.reply" });
    const settlement = await appendCustomManualSettlementCapabilityTx(tx, delivery);
    return { ...response, allow: true, code: null, commit: { ...commit, settlementToken: settlement.token } };
  }, { timeout: 30_000 });
}

async function attachCustomManualSettlementCapability(input) {
  const agencyId = clean(input.agencyId, 180);
  const creatorId = clean(input.creatorId, 180);
  const deviceId = clean(input.deviceId, 180);
  const userId = clean(input.userId, 180);
  const writeId = clean(input.writeId, 180);
  const idempotencyKey = clean(input.idempotencyKey, 500);
  const payloadFingerprint = clean(input.payloadFingerprint, 200);
  const networkRequestId = clean(input.networkRequestId, 220);
  const expectedRevision = Number(input.writeCommitRevision || 0);
  if (!agencyId || !creatorId || !deviceId || !userId || !idempotencyKey || !networkRequestId || !Number.isInteger(expectedRevision) || expectedRevision < 0) {
    throw new ProgrammaticOfWriteAuthorityError("CUSTOM_MANUAL_SETTLEMENT_BINDING_INVALID", "Custom manual settlement binding is incomplete", 500);
  }
  return runDbTransaction(prisma, async (tx) => {
    await lockAutomationWriteCommitFence({ db: tx, agencyId, creatorId });
    const delivery = writeId
      ? await tx.automationDelivery.findUnique({ where: { id: writeId } })
      : await tx.automationDelivery.findUnique({ where: { idempotencyKey } });
    const payload = object(delivery?.payload);
    if (!delivery || delivery.agencyId !== agencyId || delivery.creatorId !== creatorId
        || delivery.sourceDeviceId !== deviceId || clean(payload.actorUserId || delivery.createdByUserId, 180) !== userId
        || storedProgrammaticKind(delivery) !== "CUSTOM_MANUAL_SEND"
        || clean(delivery.idempotencyKey, 500) !== idempotencyKey
        || (payloadFingerprint && clean(delivery.payloadFingerprint, 200) !== payloadFingerprint)
        || clean(payload.networkRequestId, 220) !== networkRequestId) {
      throw new ProgrammaticOfWriteAuthorityError("CUSTOM_MANUAL_WRITE_BINDING_MISMATCH", "Custom manual settlement capability belongs to another request/device/actor", 403);
    }
    if (delivery.status !== "COMMITTING" || !delivery.writeCommitAt || Number(delivery.writeCommitRevision || 0) < 1
        || (expectedRevision > 0 && Number(delivery.writeCommitRevision || 0) !== expectedRevision)) {
      throw new ProgrammaticOfWriteAuthorityError(
        delivery.status === "COMPLETED" ? "CUSTOM_MANUAL_WRITE_ALREADY_SETTLED" : "CUSTOM_MANUAL_WRITE_NOT_COMMITTING",
        delivery.status === "COMPLETED"
          ? "Custom manual write already settled; another physical request must not be released"
          : `Custom manual write status is ${delivery.status}; no settlement capability can be minted`,
        409,
      );
    }
    const attempt = await customAttempts.ensureAttempt(tx, delivery);
    if ((input.permissionRequestId && attempt?.permissionRequestId !== input.permissionRequestId)
        || (input.requestDigest && attempt?.requestDigest !== input.requestDigest)) {
      throw new ProgrammaticOfWriteAuthorityError("CUSTOM_DELIVERY_PERMISSION_REQUEST_CONFLICT", "A different permission request cannot recover this physical attempt", 409);
    }
    const settlement = await appendCustomManualSettlementCapabilityTx(tx, delivery);
    return {
      ok: true,
      writeId: delivery.id,
      writeCommitRevision: Number(delivery.writeCommitRevision),
      writeCommitAt: delivery.writeCommitAt,
      settlementToken: settlement.token,
    };
  }, { timeout: 30_000 });
}

async function settleNativeMassWriteProvenNoEffect(input) {
  const writeId = clean(input.writeId, 180);
  const settlementToken = clean(input.settlementToken, 500);
  const deviceId = clean(input.deviceId, 180);
  const requestKey = clean(input.requestKey, 500);
  const revision = Number(input.writeCommitRevision);
  const providerStatus = Number(input.providerStatus);
  if (!writeId || !settlementToken || !deviceId || !requestKey || !Number.isInteger(revision) || revision < 1 || !Number.isInteger(providerStatus)) {
    throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_REJECTION_PROOF_INVALID", "Native MASS rejection proof is incomplete", 400);
  }
  if (!isProviderStatusProvenNoEffect(providerStatus)) {
    throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_REJECTION_STATUS_AMBIGUOUS", `HTTP ${providerStatus} does not prove that no provider effect occurred`, 409);
  }
  return runDbTransaction(prisma, async (tx) => {
    const initial = await tx.automationDelivery.findUnique({ where: { id: writeId } });
    if (!initial) throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_WRITE_NOT_FOUND", "Native MASS write authority was not found", 404);
    await lockMassDeliveryScope({ db: tx, agencyId: initial.agencyId, creatorId: initial.creatorId });
    await lockAutomationWriteCommitFence({ db: tx, agencyId: initial.agencyId, creatorId: initial.creatorId });
    const delivery = await tx.automationDelivery.findUnique({ where: { id: writeId } });
    const result = object(delivery?.result);
    const attempt = await massAttempts.readAttempt(tx, writeId, revision)
      || (delivery?.writeCommitRevision === revision ? await massAttempts.ensureAttempt(tx, delivery) : null);
    const hashes = attempt ? attempt.tokenHashes : (Array.isArray(result.nativeSettlementTokenHashes) ? result.nativeSettlementTokenHashes : []).map((value) => clean(value, 200)).filter(Boolean);
    if (!delivery || !hashes.some((hash) => tokenMatches(settlementToken, hash))) throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_SETTLEMENT_TOKEN_INVALID", "Native MASS settlement capability is invalid", 403);
    const kind = storedProgrammaticKind(delivery);
    if (attempt && kind === "MASS_NATIVE_QUEUE_CANCEL" && revision < delivery.writeCommitRevision) {
      if (attempt.binding.deviceId !== deviceId || attempt.binding.requestKey !== requestKey)
        throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_WRITE_BINDING_MISMATCH", "Native rejection belongs to another saved attempt", 403);
      const ack = await massAttempts.acceptProof(tx, attempt, { outcome: "PROVEN_NO_EFFECT", providerStatus }, massAttempts.acknowledgement(attempt, "PROVEN_NO_EFFECT", null, providerStatus));
      return { ...ack, provenNoEffect: true };
    }
    if (!["MASS_NATIVE_QUEUE_CREATE", "MASS_NATIVE_QUEUE_CANCEL"].includes(kind)
        || delivery.sourceDeviceId !== deviceId || clean(object(delivery.payload).nativeRequestKey, 500) !== requestKey
        || Number(delivery.writeCommitRevision) !== revision) {
      throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_WRITE_BINDING_MISMATCH", "Native MASS rejection belongs to another physical request", 403);
    }
    if (delivery.status === "FAILED" && delivery.failureCode === "provider_rejected_no_effect") {
      if (Number(result.providerStatus) !== providerStatus) throw new ProgrammaticOfWriteAuthorityError("MASS_ATTEMPT_RECEIPT_CONFLICT", "This physical attempt already has another exact rejection", 409);
      return { ok: true, duplicate: true, provenNoEffect: true, ...massSettlementAcknowledgement(delivery, "PROVEN_NO_EFFECT"), delivery: publicDelivery(delivery) };
    }
    const retiredCurrentCancel = attempt && kind === "MASS_NATIVE_QUEUE_CANCEL" && revision === delivery.writeCommitRevision
      && !delivery.writeCommitAt && (["RETRY_SCHEDULED", "CLAIMED", "RUNNING", "FAILED"].includes(delivery.status)
        || (delivery.status === "COMPLETED" && attempt.receipt?.outcome === "PROVEN_SUCCESS"));
    if (!delivery.writeCommitAt && !retiredCurrentCancel) {
      throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_WRITE_BINDING_MISMATCH", "Native MASS rejection belongs to a request that is no longer physically committed", 403);
    }
    const lateUnresolved = delivery.status === "FAILED" && delivery.failureCode === "outcome_unresolved_do_not_retry";
    if (!["COMMITTING", "RECONCILE_REQUIRED"].includes(String(delivery.status || "")) && !lateUnresolved && !retiredCurrentCancel) {
      throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_WRITE_NOT_SETTLEABLE", `Native MASS write status is ${delivery.status}`, 409);
    }
    const now = new Date();
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, status: delivery.status, writeCommitRevision: revision },
      data: {
        status: "FAILED", failureCode: "provider_rejected_no_effect", failureCategory: FAILURE_CATEGORIES.TERMINAL,
        lastError: `OnlyFans rejected the physical request with HTTP ${providerStatus}; no provider effect was committed`,
        ...(isMassQueueCreateKind(kind) ? { remoteLifecycleState: "SETTLED", remoteLifecycleObservedAt: now, remoteSettledAt: now } : {}),
        writeCommitAt: null,
        result: { ...result, outcomeState: "PROVEN_NO_EFFECT", providerStatus, providerRejectedAt: now.toISOString() },
        finishedAt: now, claimUntil: null, leaseTokenHash: null, lastCheckedAt: now,
      },
    });
    if (!changed.count) throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_SETTLEMENT_RACE", "Native MASS write changed before rejection settlement", 409);
    const settled = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    await massAttempts.acceptProof(tx, attempt, { outcome: "PROVEN_NO_EFFECT", providerStatus }, massAttempts.acknowledgement(attempt, "PROVEN_NO_EFFECT", null, providerStatus));
    return { ok: true, provenNoEffect: true, ...massSettlementAcknowledgement(settled, "PROVEN_NO_EFFECT"), delivery: publicDelivery(settled) };
  }, { timeout: 30_000 });
}

async function authorizeNativeMassWrite(input) {
  const operation = clean(input.operation, 20)?.toUpperCase();
  const kind = operation === "CREATE" ? "MASS_NATIVE_QUEUE_CREATE" : operation === "CANCEL" ? "MASS_NATIVE_QUEUE_CANCEL" : null;
  const requestedAuthorityVersion = clean(input.authorityVersion, 40)?.toUpperCase();
  const authorityVersion = requestedAuthorityVersion === "MASS_NATIVE_V2" ? "MASS_NATIVE_V2" : "MASS_NATIVE_V3";
  if (!kind) throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_OPERATION_INVALID", "Native MASS operation must be CREATE or CANCEL", 400);
  const agencyId = clean(input.agencyId, 180); const userId = clean(input.userId, 180); const memberId = clean(input.memberId, 180);
  const creatorId = clean(input.creatorId, 180); const deviceId = clean(input.deviceId, 180); const requestKey = clean(input.requestKey, 500);
  const accessEpoch = Number(input.accessEpoch); const queueId = clean(input.queueId, 180);
  if (!agencyId || !userId || !memberId || !creatorId || !deviceId || !requestKey || !Number.isInteger(accessEpoch) || accessEpoch < 0) {
    throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_AUTHORITY_INVALID", "Native MASS actor/device/request identity is required", 400);
  }
  if (operation === "CANCEL" && !queueId) throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_QUEUE_ID_REQUIRED", "Native MASS cancel requires the exact queue id", 400);
  const requestHash = crypto.createHash("sha256").update(requestKey).digest("hex");
  const idempotencyKey = `${operation === "CREATE" ? "mass-native-create" : "mass-native-cancel"}:${creatorId}:${deviceId}:${requestHash}`;
  // Leave legacy and cancellation fingerprints byte-compatible. A declaration
  // is part of the immutable request identity and of each lease recheck.
  const timing = operation === "CREATE" && typeof input.scheduled === "boolean" ? { nativeScheduled: input.scheduled } : {};
  const payloadFingerprint = crypto.createHash("sha256").update(JSON.stringify({ kind, creatorId, deviceId, requestKey, queueId: queueId || null, ...timing })).digest("hex");

  try {
    let authority = await reserveProgrammaticWrite({
      agencyId, userId, memberId, accessEpoch, creatorId, deviceId, kind,
      idempotencyKey, payloadFingerprint, payload: { nativeRequestKey: requestKey, nativeOperation: operation, nativeQueueId: queueId || null, ...timing },
      targetId: queueId || null, maxAttempts: 1,
    });
    if (!authority.lease) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_NOT_CLAIMABLE", "Native MASS authority has no active physical lease", 409);
    await startProgrammaticWrite({
      agencyId, userId, memberId, accessEpoch, creatorId, deviceId, kind,
      writeId: authority.delivery.id, leaseToken: authority.lease.token, leaseRevision: authority.lease.revision,
    });
    const prepared = await prepareProgrammaticWrite({
      agencyId, userId, memberId, accessEpoch, creatorId, deviceId, kind,
      writeId: authority.delivery.id, leaseToken: authority.lease.token, leaseRevision: authority.lease.revision,
    });
    const attached = await readBoundNativeMassCommitGrant({
      agencyId, creatorId, deviceId, userId, kind, idempotencyKey, payloadFingerprint, requestKey,
      writeId: authority.delivery.id, writeCommitRevision: prepared.writeCommitRevision, mintSettlement: authorityVersion === "MASS_NATIVE_V3",
    });
    return {
      ok: true, allowed: true, authorityVersion, permissionKey: "chats.mass_message",
      kind, operation, writeId: authority.delivery.id, idempotencyKey, requestKey,
      ...(attached.settlement ? { settlementToken: attached.settlement.token } : {}),
      writeCommitRevision: prepared.writeCommitRevision, writeCommitAt: prepared.writeCommitAt,
      actorAgencyId: agencyId, actorMemberId: memberId, actorUserId: userId,
    };
  } catch (error) {
    if (!["PROGRAMMATIC_WRITE_NOT_CLAIMABLE", "PROGRAMMATIC_WRITE_ALREADY_COMMITTING", "PROGRAMMATIC_WRITE_COMMIT_IN_FLIGHT"].includes(error?.code)) throw error;
    const attached = await readBoundNativeMassCommitGrant({
      agencyId, creatorId, deviceId, userId, kind, idempotencyKey, payloadFingerprint, requestKey,
      mintSettlement: authorityVersion === "MASS_NATIVE_V3",
    });
    return {
      ok: true, allowed: true, duplicate: true, authorityVersion, permissionKey: "chats.mass_message",
      kind, operation, writeId: attached.delivery.id, idempotencyKey, requestKey,
      ...(attached.settlement ? { settlementToken: attached.settlement.token } : {}),
      writeCommitRevision: attached.delivery.writeCommitRevision, writeCommitAt: attached.delivery.writeCommitAt,
      actorAgencyId: agencyId, actorMemberId: memberId, actorUserId: userId,
    };
  }
}

async function settleNativeMassWriteExact(input, db) {
  const agencyId = clean(input.agencyId, 180); const userId = clean(input.userId, 180); const memberId = clean(input.memberId, 180);
  const creatorId = clean(input.creatorId, 180); const deviceId = clean(input.deviceId, 180); const writeId = clean(input.writeId, 180); const requestKey = clean(input.requestKey, 500);
  const queueId = clean(input.queueId, 180); const revision = Number(input.writeCommitRevision);
  if (!agencyId || !userId || !creatorId || !deviceId || !writeId || !requestKey || !queueId || !Number.isInteger(revision) || revision < 1) {
    throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_SETTLEMENT_INVALID", "Exact native MASS write/queue/request proof is required", 400);
  }
  await lockMassDeliveryScope({ db, agencyId, creatorId });
  await lockAutomationWriteCommitFence({ db, agencyId, creatorId });
  const delivery = await db.automationDelivery.findUnique({ where: { id: writeId } });
  if (!delivery || delivery.agencyId !== agencyId || delivery.creatorId !== creatorId) {
    throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_WRITE_NOT_FOUND", "Native MASS write authority was not found", 404);
  }
  const kind = storedProgrammaticKind(delivery);
  if (!["MASS_NATIVE_QUEUE_CREATE", "MASS_NATIVE_QUEUE_CANCEL"].includes(kind)) {
    throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_WRITE_KIND_MISMATCH", "Write is not a native MASS authority", 409);
  }
  if (input.expectedKind && clean(input.expectedKind, 80)?.toUpperCase() !== kind) {
    throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_EVENT_KIND_MISMATCH", "Native MASS event kind does not match the durable write", 409);
  }
  const attempt = await massAttempts.readAttempt(db, writeId, revision)
    || (delivery.writeCommitRevision === revision ? await massAttempts.ensureAttempt(db, delivery) : null);
  if (attempt && kind === "MASS_NATIVE_QUEUE_CANCEL" && revision < delivery.writeCommitRevision) {
    const binding = attempt.binding;
    if (binding.deviceId !== deviceId || binding.userId !== userId || (memberId && binding.memberId && binding.memberId !== memberId)
        || binding.requestKey !== requestKey || binding.targetId !== queueId) {
      throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_WRITE_BINDING_MISMATCH", "Receipt does not belong to this saved native cancellation attempt", 403);
    }
    return massAttempts.acceptProof(db, attempt, { outcome: "PROVEN_SUCCESS", queueId }, massAttempts.acknowledgement(attempt, "PROVEN_SUCCESS", queueId));
  }
  if (delivery.sourceDeviceId !== deviceId || delivery.createdByUserId !== userId || (memberId && delivery.leaseMemberId && delivery.leaseMemberId !== memberId)
      || clean(object(delivery.payload).nativeRequestKey, 500) !== requestKey) {
    throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_WRITE_BINDING_MISMATCH", "Native MASS response belongs to another request/device/actor", 403);
  }
  const retiredCurrentCancel = attempt && kind === "MASS_NATIVE_QUEUE_CANCEL" && revision === delivery.writeCommitRevision
    && !delivery.writeCommitAt && (["RETRY_SCHEDULED", "CLAIMED", "RUNNING", "FAILED"].includes(delivery.status)
        || (delivery.status === "COMPLETED" && attempt.receipt?.outcome === "PROVEN_SUCCESS"));
  if (Number(delivery.writeCommitRevision) !== revision || (!delivery.writeCommitAt && !retiredCurrentCancel)) {
    throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_COMMIT_REVISION_MISMATCH", "Native MASS response does not match the granted physical commit permit", 409);
  }
  if (delivery.status === "COMPLETED") {
    if (clean(delivery.remoteTargetId, 180) === queueId) return { ok: true, duplicate: true, ...massSettlementAcknowledgement(delivery, "PROVEN_SUCCESS", queueId), delivery: publicDelivery(delivery) };
    throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_TERMINAL_MISMATCH", "Native MASS write already completed with another queue id", 409);
  }
  const lateUnresolved = delivery.status === "FAILED" && delivery.failureCode === "outcome_unresolved_do_not_retry";
  if (!["COMMITTING", "RECONCILE_REQUIRED"].includes(delivery.status) && !lateUnresolved && !retiredCurrentCancel) {
    throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_WRITE_NOT_SETTLEABLE", `Native MASS write status is ${delivery.status}`, 409);
  }
  if (kind === "MASS_NATIVE_QUEUE_CANCEL") {
    const expectedQueueId = clean(delivery.targetId || object(delivery.payload).nativeQueueId, 180);
    if (!expectedQueueId || expectedQueueId !== queueId) throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_CANCEL_QUEUE_MISMATCH", "Native MASS cancel response queue id changed after preflight", 409);
  }
  const now = new Date();
  const possibleDuplicate = await massLateReceipts.recordLateSuccessTx(db, delivery, queueId);
  const changed = await db.automationDelivery.updateMany({
    where: { id: delivery.id, status: delivery.status, writeCommitRevision: revision },
    data: {
      status: "COMPLETED", failureCode: null, failureCategory: null, lastError: null,
      remoteLifecycleState: isMassQueueCreateKind(kind) ? "PENDING" : "SETTLED",
      remoteTargetId: queueId, remoteLifecycleObservedAt: now,
      remoteSettledAt: isMassQueueCancelKind(kind) ? now : null,
      result: { ...object(delivery.result), queueId, outcomeState: "PROVEN_SUCCESS", completedAt: now.toISOString(), nativeResponseProof: true, ...(possibleDuplicate ? { possibleDuplicate: true } : {}) },
      finishedAt: now, claimUntil: null, leaseTokenHash: null, lastCheckedAt: now,
    },
  });
  if (!changed.count) throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_SETTLEMENT_RACE", "Native MASS write changed before exact response settlement", 409);
  if (isMassQueueCancelKind(kind)) {
    await db.automationDelivery.updateMany({
      where: { agencyId, creatorId, actionType: { in: [...MASS_REMOTE_QUEUE_KINDS] }, remoteTargetId: queueId },
      data: { remoteLifecycleState: "SETTLED", remoteLifecycleObservedAt: now, remoteSettledAt: now },
    });
  }
  const settled = await db.automationDelivery.findUnique({ where: { id: delivery.id } });
  const acknowledgement = { ok: true, ...massSettlementAcknowledgement(settled, "PROVEN_SUCCESS", queueId) };
  await massAttempts.acceptProof(db, attempt, { outcome: "PROVEN_SUCCESS", queueId }, acknowledgement);
  return { ...acknowledgement, delivery: publicDelivery(settled) };
}

async function completeNativeMassWrite(input) {
  return runDbTransaction(prisma, async (tx) => settleNativeMassWriteExact(input, tx), { timeout: 30_000 });
}

// A post-commit capability records one exact response; it never grants another
// provider call. Scope/lease/billing revocation cannot erase an accepted effect.
async function completeMassWriteWithSettlementToken(input) {
  const writeId = clean(input.writeId, 180);
  const queueId = clean(input.queueId, 180);
  const revision = Number(input.writeCommitRevision);
  if (!writeId || !queueId || !input.settlementToken || !Number.isSafeInteger(revision) || revision < 1) {
    throw new ProgrammaticOfWriteAuthorityError("MASS_SETTLEMENT_INVALID", "Exact committed MASS response is required", 400);
  }
  return runDbTransaction(prisma, async (tx) => {
    const initial = await tx.automationDelivery.findUnique({ where: { id: writeId } });
    if (!initial) throw new ProgrammaticOfWriteAuthorityError("MASS_WRITE_NOT_FOUND", "MASS write was not found", 404);
    await lockMassDeliveryScope({ db: tx, agencyId: initial.agencyId, creatorId: initial.creatorId });
    await lockAutomationWriteCommitFence({ db: tx, agencyId: initial.agencyId, creatorId: initial.creatorId });
    const delivery = await tx.automationDelivery.findUnique({ where: { id: writeId } });
    const result = object(delivery?.result);
    const kind = storedProgrammaticKind(delivery);
    const attempt = await massAttempts.readAttempt(tx, writeId, revision)
      || (delivery?.writeCommitRevision === revision ? await massAttempts.ensureAttempt(tx, delivery) : null);
    if (attempt && kind === "MASS_QUEUE_CANCEL" && revision < delivery.writeCommitRevision) {
      const binding = attempt.binding;
      if (binding.kind !== input.kind || binding.deviceId !== input.deviceId || binding.requestKey !== input.requestKey
          || binding.targetId !== queueId || !attempt.tokenHashes.some(hash => tokenMatches(input.settlementToken, hash))) {
        throw new ProgrammaticOfWriteAuthorityError("MASS_SETTLEMENT_BINDING_INVALID", "Receipt does not belong to this saved cancellation attempt", 403);
      }
      return massAttempts.acceptProof(tx, attempt, { outcome: "PROVEN_SUCCESS", queueId }, massAttempts.acknowledgement(attempt, "PROVEN_SUCCESS", queueId));
    }
    const retiredCurrentCancel = attempt && kind === "MASS_QUEUE_CANCEL" && revision === delivery.writeCommitRevision
      && !delivery.writeCommitAt && (["RETRY_SCHEDULED", "CLAIMED", "RUNNING", "FAILED"].includes(delivery.status)
        || (delivery.status === "COMPLETED" && attempt.receipt?.outcome === "PROVEN_SUCCESS"));
    if (!delivery || !["MASS_QUEUE_CREATE", "MASS_QUEUE_CANCEL"].includes(kind)
        || !tokenMatches(input.settlementToken, result.massSettlementTokenHash)
        || result.massSettlementDeviceId !== input.deviceId || delivery.idempotencyKey !== input.requestKey
        || kind !== input.kind || Number(delivery.writeCommitRevision) !== revision || (!delivery.writeCommitAt && !retiredCurrentCancel)) {
      throw new ProgrammaticOfWriteAuthorityError("MASS_SETTLEMENT_BINDING_INVALID", "MASS settlement capability does not match this committed request", 403);
    }
    if (kind === "MASS_QUEUE_CANCEL" && delivery.targetId !== queueId) {
      throw new ProgrammaticOfWriteAuthorityError("MASS_CANCEL_QUEUE_MISMATCH", "Cancel response belongs to another queue", 409);
    }
    if (delivery.status === "COMPLETED") {
      if (delivery.remoteTargetId !== queueId) throw new ProgrammaticOfWriteAuthorityError("MASS_SETTLEMENT_CONFLICT", "MASS write already settled with another queue", 409);
      return { ok: true, duplicate: true, ...massSettlementAcknowledgement(delivery, "PROVEN_SUCCESS", queueId) };
    }
    const lateUnknown = delivery.status === "FAILED" && delivery.failureCode === "outcome_unresolved_do_not_retry";
    if (!["COMMITTING", "RECONCILE_REQUIRED"].includes(delivery.status) && !lateUnknown && !retiredCurrentCancel) {
      throw new ProgrammaticOfWriteAuthorityError("MASS_WRITE_NOT_SETTLEABLE", "MASS write is not awaiting a committed response", 409);
    }
    const now = new Date();
    const possibleDuplicate = await massLateReceipts.recordLateSuccessTx(tx, delivery, queueId);
    await tx.automationDelivery.update({ where: { id: writeId }, data: {
      status: "COMPLETED", failureCode: null, failureCategory: null, lastError: null,
      remoteLifecycleState: kind === "MASS_QUEUE_CREATE" ? "PENDING" : "SETTLED", remoteTargetId: queueId,
      remoteLifecycleObservedAt: now, remoteSettledAt: kind === "MASS_QUEUE_CANCEL" ? now : null,
      result: { ...result, queueId, outcomeState: "PROVEN_SUCCESS", exactResponseProof: true, completedAt: now.toISOString(), ...(possibleDuplicate ? { possibleDuplicate: true } : {}) },
      finishedAt: now, claimUntil: null, leaseTokenHash: null, lastCheckedAt: now,
    } });
    if (kind === "MASS_QUEUE_CANCEL") await tx.automationDelivery.updateMany({
      where: { agencyId: delivery.agencyId, creatorId: delivery.creatorId, actionType: { in: [...MASS_REMOTE_QUEUE_KINDS] }, remoteTargetId: queueId,
        OR: [{ remoteLifecycleState: null }, { remoteLifecycleState: { not: "SETTLED" } }] },
      data: { remoteLifecycleState: "SETTLED", remoteLifecycleObservedAt: now, remoteSettledAt: now },
    });
    const settled = await tx.automationDelivery.findUnique({ where: { id: writeId } });
    const acknowledgement = { ok: true, ...massSettlementAcknowledgement(settled, "PROVEN_SUCCESS", queueId) };
    await massAttempts.acceptProof(tx, attempt, { outcome: "PROVEN_SUCCESS", queueId }, acknowledgement);
    return acknowledgement;
  }, { timeout: 30_000 });
}

async function completeNativeMassWriteWithSettlementToken(input) {
  const writeId = clean(input.writeId, 180);
  const settlementToken = clean(input.settlementToken, 500);
  if (!writeId || !settlementToken) throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_SETTLEMENT_TOKEN_REQUIRED", "Native MASS settlement capability is required", 401);
  return runDbTransaction(prisma, async (tx) => {
    const delivery = await tx.automationDelivery.findUnique({ where: { id: writeId } });
    if (!delivery) throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_WRITE_NOT_FOUND", "Native MASS write authority was not found", 404);
    const attempt = await massAttempts.readAttempt(tx, writeId, Number(input.writeCommitRevision));
    const expectedHashes = attempt ? attempt.tokenHashes : (delivery.writeCommitRevision === Number(input.writeCommitRevision)
      && Array.isArray(object(delivery.result).nativeSettlementTokenHashes) ? object(delivery.result).nativeSettlementTokenHashes : []);
    if (!expectedHashes.some((expectedHash) => tokenMatches(settlementToken, expectedHash))) {
      throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_SETTLEMENT_TOKEN_INVALID", "Native MASS settlement capability is invalid", 403);
    }
    return settleNativeMassWriteExact({
      agencyId: delivery.agencyId, userId: delivery.createdByUserId, memberId: delivery.leaseMemberId,
      creatorId: delivery.creatorId, deviceId: input.deviceId, writeId, requestKey: input.requestKey,
      queueId: input.queueId, writeCommitRevision: input.writeCommitRevision, expectedKind: input.expectedKind,
    }, tx);
  }, { timeout: 30_000 });
}

async function projectNativeMassWriteFromTeamEvent(event, { db = prisma } = {}) {
  const eventKind = clean(event?.eventKind, 80)?.toUpperCase();
  if (!["BROADCAST_DISPATCH_CONFIRMED", "BROADCAST_QUEUE_CANCELED_CONFIRMED"].includes(eventKind)) return { ok: true, skipped: true };
  if (clean(event?.actionSource, 40)?.toUpperCase() !== "BROADCAST" || clean(event?.lifecycle, 40)?.toUpperCase() !== "CONFIRMED") return { ok: true, skipped: true };
  const extra = object(event?.extra); const metadata = object(extra.metadata); const binding = object(metadata.massNative);
  if (!["MASS_NATIVE_V2", "MASS_NATIVE_V3"].includes(clean(binding.authorityVersion, 80))) return { ok: true, skipped: true };
  const expectedKind = eventKind === "BROADCAST_QUEUE_CANCELED_CONFIRMED" ? "MASS_NATIVE_QUEUE_CANCEL" : "MASS_NATIVE_QUEUE_CREATE";
  const boundKind = clean(binding.kind, 80)?.toUpperCase();
  if (boundKind !== expectedKind) throw new ProgrammaticOfWriteAuthorityError("MASS_NATIVE_EVENT_KIND_MISMATCH", "Durable Team event native MASS binding does not match its event kind", 409);
  return settleNativeMassWriteExact({
    agencyId: event.agencyId,
    userId: event.userId,
    memberId: event.memberId,
    creatorId: event.creatorId || event.accountId,
    deviceId: event.deviceId,
    writeId: binding.writeId,
    requestKey: binding.requestKey,
    queueId: event.broadcastDispatchId,
    writeCommitRevision: binding.writeCommitRevision,
    expectedKind,
  }, db);
}

async function reserveProgrammaticWrite(input, { db = prisma } = {}) {
  // Product owners pass their current transaction explicitly so source claims,
  // execution profiles and the durable write reservation have one commit owner.
  const { key: kind, config } = productKind(input.kind);
  const agencyId = clean(input.agencyId, 180);
  const userId = clean(input.userId, 180);
  const memberId = clean(input.memberId, 180);
  const creatorId = clean(input.creatorId, 180);
  const deviceId = clean(input.deviceId, 180);
  const idempotencyKey = clean(input.idempotencyKey, 500);
  const payloadFingerprint = clean(input.payloadFingerprint, 200);
  const accessEpoch = Number(input.accessEpoch);
  if (!agencyId || !userId || !memberId || !creatorId || !deviceId || !idempotencyKey || !payloadFingerprint || !Number.isInteger(accessEpoch) || accessEpoch < 0) {
    throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_RESERVE_INVALID", "Programmatic write identity, actor, device and payload fingerprint are required", 400);
  }
  assertProgrammaticIdempotencyNamespace(kind, config, creatorId, idempotencyKey);
  const leaseMs = leaseDuration(input.leaseMs);
  return runDbTransaction(db, async (tx) => {
    await lockBillingWriteAdmission({ db: tx, agencyId });
    // CUSTOM_MANUAL_SEND is part of the durable Custom pipeline lifecycle.
    // Serialize NEW manual-write creation against agency/creator retirement so a
    // retire transaction cannot pass its blocker query and have a durable external
    // write appear immediately afterwards. Lock order matches the rest of the
    // pipeline: Agency -> Creator -> (later, at commit) Automation write fence.
    if (["CUSTOM_MANUAL_SEND", ...MASS_QUEUE_CREATE_KINDS, ...MASS_QUEUE_CANCEL_KINDS].includes(kind)) {
      const { lockAgencyPipelineLifecycle, lockCreatorPipelineLifecycle } = require("./custom-content-pipeline-authority-service");
      await lockAgencyPipelineLifecycle({ db: tx, agencyId });
      await lockCreatorPipelineLifecycle({ db: tx, agencyId, creatorId });
    }
    await assertDevice({ db: tx, agencyId, userId, deviceId });
    await assertLiveActor({ db: tx, agencyId, userId, memberId, accessEpoch, creatorId,
      permissionKey: input.permissionKeyOverride === undefined ? config.permissionKey : input.permissionKeyOverride,
      requireSchedule: requiresSchedulePermission(kind, input.payload) });
    // Default publication and first-profile pinning serialize before any model
    // fence reached by lease sweeping. Never acquire defaults after model.
    if (kind === "VAULT_CREATE_LIST" && object(input.payload).customDestination) {
      await require("./custom-content-pipeline-authority-service").lockCustomExecutionDefaults({ db: tx, agencyId });
    }
    // The creator write lane is global across origins. Before a programmatic
    // reserve tries to acquire it, clear expired Automation precommit leases
    // with Automation semantics, then clear/transition expired programmatic
    // leases with programmatic semantics. Neither policy may process the other.
    const { sweepExpiredAutomationLeases } = require("./automation-action-delivery-service");
    let now = await writeClock(tx);
    await sweepExpiredAutomationLeases({ db: tx, now, agencyId, creatorIds: [creatorId] });
    await sweepExpiredProgrammaticWriteLeases({ db: tx, agencyId, creatorId });
    let delivery = await tx.automationDelivery.findUnique({ where: { idempotencyKey } });
    now = await writeClock(tx);
    const replay = Boolean(delivery);
    if (kind === "VAULT_CREATE_LIST" && (!delivery || ["QUEUED", "RETRY_SCHEDULED", "CLAIMED", "RUNNING"].includes(delivery.status))) {
      await require("./vault-list-resolution-service").assertCustomVaultReserveContext({ db: tx, agencyId, creatorId, payload: input.payload, deliveryId: delivery?.id });
    }
    if (isMassQueueCreateKind(kind) && (!delivery || ["QUEUED", "RETRY_SCHEDULED", "CLAIMED", "RUNNING"].includes(delivery.status))) {
      await assertMassCreateAdmission({ db: tx, agencyId, creatorId });
    }
    if (!delivery || ["QUEUED", "RETRY_SCHEDULED", "CLAIMED", "RUNNING"].includes(delivery.status)) {
      now = (await assertBillingWriteAdmission({ db: tx, agencyId, creatorId })).now;
    }
    if (delivery) {
      const sameIdentity = delivery.agencyId === agencyId && delivery.creatorId === creatorId
        && delivery.actionType === config.actionType && delivery.originKind === config.originKind
        && delivery.moduleKey === config.moduleKey && delivery.executionKind === config.executionKind
        && delivery.reconciliationKind === config.reconciliationKind;
      if (!sameIdentity) {
        throw new ProgrammaticOfWriteAuthorityError("IDEMPOTENCY_CONFLICT", "Idempotency key is already bound to another programmatic write authority identity", 409);
      }
      if (["QUEUED", "RETRY_SCHEDULED", "CLAIMED", "RUNNING"].includes(delivery.status)) assertProgrammaticWriteDue(delivery, now);
      const sameFingerprint = clean(delivery.payloadFingerprint, 200) === payloadFingerprint;
      const customPhysicalRebind = kind === "CUSTOM_MANUAL_SEND" && !delivery.writeCommitAt
        && ["QUEUED", "RETRY_SCHEDULED", "CLAIMED", "RUNNING"].includes(delivery.status)
        && (clean(object(delivery.payload).networkRequestId, 220) !== clean(object(input.payload).networkRequestId, 220)
          || delivery.sourceDeviceId !== deviceId
          || clean(object(delivery.payload).permissionRequestId, 180) !== clean(object(input.payload).permissionRequestId, 180));
      if (!sameFingerprint || customPhysicalRebind) {
        const safeRebind = config.allowPrecommitPayloadRebind === true
          && !delivery.writeCommitAt
          && ["QUEUED", "RETRY_SCHEDULED"].includes(String(delivery.status || ""));
        if (!safeRebind) assertPayloadBinding(delivery, { agencyId, creatorId, payloadFingerprint }, config);
        if (kind === "CUSTOM_MANUAL_SEND") await customAttempts.ensureAttempt(tx, delivery);
        const rebound = await tx.automationDelivery.updateMany({
          where: { id: delivery.id, status: delivery.status, writeCommitAt: null, leaseRevision: delivery.leaseRevision },
          data: {
            payloadFingerprint, payload: object(input.payload), targetId: clean(input.targetId, 180), fanId: clean(input.fanId, 180), dialogId: clean(input.dialogId, 180),
            sourceDeviceId: deviceId, failureCode: null, failureCategory: null, lastError: null, lastCheckedAt: now,
            result: kind === "CUSTOM_MANUAL_SEND"
              ? { programmaticWriteKind: "CUSTOM_MANUAL_SEND", precommitPayloadReboundAt: now.toISOString() }
              : { ...object(delivery.result), precommitPayloadReboundAt: now.toISOString() },
          },
        });
        if (!rebound.count) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_RESERVE_RACE", "Programmatic write changed while rebinding proven-precommit payload", 409);
        delivery = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
      }
      if (TERMINAL_STATUSES.has(delivery.status)) {
        return { ok: true, replay: true, lease: null, delivery: publicDelivery(delivery) };
      }
      if (delivery.status === "COMMITTING") {
        // COMMITTING means a physical non-idempotent request may still be in-flight.
        // Never invalidate a live commit lease merely because another caller repeats reserve.
        // Recovery/takeover is allowed only after the commit lease is demonstrably expired.
        if (!delivery.claimUntil || delivery.claimUntil > now) {
          throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_COMMIT_IN_FLIGHT", "Programmatic write is still COMMITTING without a proven expired lease; reconciliation takeover is not allowed yet", 409);
        }
        const transitioned = await tx.automationDelivery.updateMany({
          where: {
            id: delivery.id,
            status: "COMMITTING",
            writeCommitRevision: delivery.writeCommitRevision,
            claimUntil: { lte: now },
          },
          data: {
            status: "RECONCILE_REQUIRED",
            failureCode: delivery.failureCode || "write_outcome_unknown",
            failureCategory: FAILURE_CATEGORIES.OUTCOME_UNKNOWN_RECONCILE,
            result: { ...object(delivery.result), outcomeState: "RECONCILE_REQUIRED", reconciliationStartedAt: object(delivery.result).reconciliationStartedAt || delivery.writeCommitAt?.toISOString?.() || now.toISOString(), recoveredAfterCommitLeaseExpiredAt: now.toISOString() },
          },
        });
        if (!transitioned.count) {
          throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_COMMIT_IN_FLIGHT", "Programmatic write commit lease changed while recovery was attempted", 409);
        }
        delivery = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
      }
      if (delivery.status === "RECONCILE_REQUIRED" && input.allowReconciliationTakeover === false) {
        throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_RECONCILIATION_REQUIRED", "Previous external write outcome must be reconciled before another commit permit", 409);
      }
      if (delivery.status === "RECONCILE_REQUIRED" && delivery.claimUntil && delivery.claimUntil > now) {
        throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_LEASE_BUSY", "Programmatic write reconciliation is currently owned by another active lease", 409);
      }
      if (ACTIVE_LEASE_STATUSES.has(delivery.status) && delivery.claimUntil && delivery.claimUntil > now && delivery.claimedByDeviceId !== deviceId) {
        throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_LEASE_BUSY", "Programmatic write is currently leased by another device", 409);
      }
      const reconciliation = delivery.status === "RECONCILE_REQUIRED";
      if (config.executionKind === "SOURCE_DEVICE" && delivery.sourceDeviceId && delivery.sourceDeviceId !== deviceId && !reconciliation) {
        throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_SOURCE_DEVICE_REQUIRED", "This write payload is bound to its original source device until a commit outcome requires reconciliation", 409);
      }
    }

    if (kind === "MASS_QUEUE_CREATE" && !delivery) {
      // Rolling cutover is intentionally fail-closed. MASS logical intent must
      // first be reserved by the product-specific server authority so two
      // Desktops cannot mint unrelated dispatchIds for one user action.
      throw new ProgrammaticOfWriteAuthorityError("MASS_LOGICAL_INTENT_RESERVATION_REQUIRED", "Reserve the server-canonical MASS logical intent before claiming its external write", 409);
    }

    if (relayPages.relayKind(kind) && delivery?.status !== "RECONCILE_REQUIRED") assertRelayAdmission();
    const minted = mintLease(now, leaseMs);
    const leaseToken = minted.token;
    const claimUntil = delivery?.status === "RECONCILE_REQUIRED" ? boundedUntil(delivery, now, minted.until) : minted.until;
    if (claimUntil <= now) {
      return closeElapsedVerification(tx, delivery, now);
    }
    if (!delivery) {
      try {
        delivery = await tx.automationDelivery.create({
          data: {
            agencyId,
            creatorId,
            moduleKey: config.moduleKey,
            actionType: config.actionType,
            targetId: clean(input.targetId, 180),
            fanId: clean(input.fanId, 180),
            dialogId: clean(input.dialogId, 180),
            idempotencyKey,
            payload: object(input.payload),
            status: "CLAIMED",
            scheduledAt: now,
            notBefore: now,
            claimedByDeviceId: deviceId,
            claimedAt: now,
            claimUntil,
            leaseTokenHash: hashToken(leaseToken),
            leaseRevision: 1,
            leaseMemberId: memberId,
            leaseAccessEpoch: accessEpoch,
            attempts: 1,
            maxAttempts: Math.max(1, Math.min(20, Number(input.maxAttempts) || 5)),
            createdByUserId: userId,
            originKind: config.originKind,
            sourceDeviceId: deviceId,
            payloadFingerprint,
            executionKind: config.executionKind,
            reconciliationKind: config.reconciliationKind,
            result: { reservedAt: now.toISOString(), programmaticWriteKind: kind },
          },
        });
      } catch (error) {
        if (error?.code === "P2002") {
          throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_RESERVE_RACE", "Programmatic write idempotency or creator write lane changed while reserving; retry the same idempotency key", 409);
        }
        throw error;
      }
      await massLateReceipts.recordReplacementTx(tx, delivery);
    } else {
      const reconciliation = delivery.status === "RECONCILE_REQUIRED";
      const claimable = reconciliation || ["QUEUED", "RETRY_SCHEDULED", "CLAIMED", "RUNNING"].includes(delivery.status);
      if (!claimable) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_NOT_CLAIMABLE", `Programmatic write status is ${delivery.status}`, 409);
      const changed = await tx.automationDelivery.updateMany({
        where: { id: delivery.id, leaseRevision: delivery.leaseRevision, status: delivery.status },
        data: {
          status: reconciliation ? "RECONCILE_REQUIRED" : "CLAIMED",
          claimedByDeviceId: deviceId,
          claimedAt: now,
          claimUntil,
          leaseTokenHash: hashToken(leaseToken),
          leaseRevision: { increment: 1 },
          leaseMemberId: memberId,
          leaseAccessEpoch: accessEpoch,
          sourceDeviceId: delivery.sourceDeviceId || deviceId,
          lastCheckedAt: now,
          result: { ...object(delivery.result), ...(reconciliation ? { outcomeState: "RECONCILE_REQUIRED", reconciliationStartedAt: verificationStart(delivery, now).toISOString() } : {}), reReservedAt: now.toISOString() },
        },
      });
      if (!changed.count) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_RESERVE_RACE", "Programmatic write changed while reserving", 409);
      delivery = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    }

    return {
      ok: true,
      replay,
      lease: { token: leaseToken, revision: delivery.leaseRevision, until: claimUntil, serverNow: now },
      reconciliationRequired: delivery.status === "RECONCILE_REQUIRED",
      delivery: publicDelivery(delivery),
    };
  }, { timeout: 30_000 });
}

async function requireProgrammaticLease(input, { db = prisma, allowTerminal = false, allowCommittedSettlement = false, lock = false } = {}) {
  let delivery = await db.automationDelivery.findUnique({ where: { id: clean(input.writeId, 180) || "__missing__" } });
  if (!delivery) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_NOT_FOUND", "Programmatic write not found", 404);
  if (delivery.originKind === "AUTOMATION") throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_WRONG_AUTHORITY", "Automation-origin delivery must use automation worker authority", 403);
  if (delivery.agencyId !== input.agencyId) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_AGENCY_MISMATCH", "Programmatic write belongs to another agency", 403);

  const storedKind = clean(object(delivery.result).programmaticWriteKind, 80)?.toUpperCase();
  const requestedKind = clean(input.kind, 80)?.toUpperCase() || storedKind;
  const { key: kind, config } = productKind(requestedKind);
  if (storedKind !== kind || delivery.actionType !== config.actionType) {
    throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_KIND_MISMATCH", "Programmatic write kind does not match the durable operation", 409);
  }
  if (input.creatorId && delivery.creatorId !== String(input.creatorId)) {
    throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_CREATOR_MISMATCH", "Programmatic write belongs to another creator", 403);
  }

  if (lock && isMass(kind)) {
    await lockMassDeliveryScope({ db, agencyId: delivery.agencyId, creatorId: delivery.creatorId });
    delivery = await db.automationDelivery.findUnique({ where: { id: delivery.id } });
    if (!delivery) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_NOT_FOUND", "Programmatic write no longer exists", 404);
  }

  const terminal = TERMINAL_STATUSES.has(delivery.status);
  if (!(ACTIVE_LEASE_STATUSES.has(delivery.status) || delivery.status === "RECONCILE_REQUIRED" || (allowTerminal && terminal))) {
    throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_NOT_LEASED", `Programmatic write status is ${delivery.status}`, 409);
  }

  // A terminal response may have been durably committed while the HTTP response
  // back to Desktop was lost. Replaying complete must return the terminal row;
  // its lease token is intentionally erased on completion. Current route auth
  // still binds the signed device and the durable row remains agency/creator/kind bound.
  if (terminal && allowTerminal) {
    if (lock) await assertDevice({ db, agencyId: delivery.agencyId, userId: input.userId, deviceId: input.deviceId });
    return delivery;
  }

  if (delivery.claimedByDeviceId !== input.deviceId) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_CLAIMED_BY_OTHER", "Programmatic write is leased by another device", 409);
  if (!tokenMatches(input.leaseToken, delivery.leaseTokenHash) || Number(input.leaseRevision) !== delivery.leaseRevision) {
    throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_LEASE_STALE", "Programmatic write lease is stale", 409);
  }
  const committedSettlement = allowCommittedSettlement && delivery.status === "COMMITTING" && delivery.writeCommitAt;
  if (!committedSettlement) {
    await assertLiveActor({
      db,
      agencyId: delivery.agencyId,
      userId: input.userId,
      memberId: delivery.leaseMemberId,
      accessEpoch: delivery.leaseAccessEpoch,
      creatorId: delivery.creatorId,
      permissionKey: input.permissionKey === undefined ? config.permissionKey : input.permissionKey,
      requireSchedule: requiresSchedulePermission(kind, delivery.payload),
    });
  }
  if (lock) await assertDevice({ db, agencyId: delivery.agencyId, userId: input.userId, deviceId: input.deviceId });
  if (!committedSettlement && (!delivery.claimUntil || delivery.claimUntil <= await writeClock(db))) {
    throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_LEASE_EXPIRED", "Programmatic write lease expired", 409);
  }
  return delivery;
}

async function startProgrammaticWrite(input, { db = prisma } = {}) {
  return runDbTransaction(db, async (tx) => {
    await lockBillingWriteAdmission({ db: tx, agencyId: input.agencyId });
    const delivery = await requireProgrammaticLease(input, { db: tx, lock: true });
    if (delivery.status === "RECONCILE_REQUIRED") return { ok: true, reconciliationRequired: true, delivery: publicDelivery(delivery) };
    if (["CLAIMED", "RUNNING"].includes(delivery.status)) {
      const { now } = await assertBillingWriteAdmission({ db: tx, agencyId: delivery.agencyId, creatorId: delivery.creatorId });
      assertProgrammaticWriteDue(delivery, now);
    }
    if (delivery.status === "RUNNING") return { ok: true, duplicate: true, delivery: publicDelivery(delivery) };
    if (delivery.status === "COMMITTING") throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_ALREADY_COMMITTING", "Write already crossed the commit boundary", 409);
    if (delivery.status !== "CLAIMED") throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_NOT_CLAIMED", `Programmatic write status is ${delivery.status}`, 409);
    const now = await writeClock(tx);
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, status: "CLAIMED", leaseRevision: delivery.leaseRevision, claimedByDeviceId: input.deviceId, claimUntil: { gt: now } },
      data: { status: "RUNNING", lastCheckedAt: now, result: { ...object(delivery.result), attemptStartedAt: now.toISOString() } },
    });
    if (!changed.count) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_START_RACE", "Programmatic write changed before start", 409);
    return { ok: true, delivery: publicDelivery(await tx.automationDelivery.findUnique({ where: { id: delivery.id } })) };
  }, { timeout: 30_000 });
}


function assertRelayAdmission() {
  if (process.env.NOD_PAGE_WRITE_PAUSED === "1") {
    throw new ProgrammaticOfWriteAuthorityError("NOD_PAGE_WRITE_PAUSED", "Новые отправки relay приостановлены. Сверка доступна.", 409);
  }
}
// A legacy checkpoint or a stopped admission must not occupy the creator lane.
// Persist the denial in the locked transaction, then return its error after
// commit. An already-issued revision must never enter the retryable state.
async function relayAdmission(tx, delivery, proof) {
  const verified = relayPages.preflight(delivery, proof, delivery.leaseRevision);
  const paused = process.env.NOD_PAGE_WRITE_PAUSED === "1";
  if (verified && !paused && delivery.status === "RUNNING" && !delivery.writeCommitAt) return { verified };
  const relayDenial = paused
    ? { code:"NOD_PAGE_WRITE_PAUSED", message:"Новые отправки relay приостановлены. Сверка доступна." }
    : { code:"RELAY_PAGE_PROOF_REQUIRED", message:"Не подтверждена исходная страница диалога. Обновите Desktop." };
  if (["CLAIMED","RUNNING"].includes(delivery.status) && !delivery.writeCommitAt) {
    const now = await writeClock(tx);
    const released = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, status: delivery.status, writeCommitAt: null,
        writeCommitRevision: delivery.writeCommitRevision, leaseRevision: delivery.leaseRevision,
        claimedByDeviceId: delivery.claimedByDeviceId, leaseTokenHash: delivery.leaseTokenHash },
      data: { status: "RETRY_SCHEDULED", notBefore: now, failureCode: relayDenial.code,
        failureCategory: FAILURE_CATEGORIES.DEFINITE_NO_WRITE_RETRYABLE, lastError: relayDenial.message,
        claimUntil: null, claimedByDeviceId: null, claimedAt: null, leaseTokenHash: null,
        lastCheckedAt: now, leaseRevision: { increment: 1 } },
    });
    if (!released.count) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_CHECKPOINT_RACE", "Relay changed before release", 409);
  }
  return { relayDenial };
}

function finishRelayAdmission(result) {
  if (result.relayDenial) throw new ProgrammaticOfWriteAuthorityError(result.relayDenial.code, result.relayDenial.message, 409);
  return result;
}

async function checkpointProgrammaticWrite(input) {
  return runDbTransaction(prisma, async (tx) => {
    const delivery = await requireProgrammaticLease(input, { db: tx, lock: true });
    if (!new Set(["CLAIMED", "RUNNING", "RECONCILE_REQUIRED"]).has(delivery.status)) {
      throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_CHECKPOINT_FORBIDDEN", `Programmatic write status is ${delivery.status}`, 409);
    }
    const patch = sanitizeClientResult(delivery, object(input.result), "checkpoint");
    const relay = relayPages.relayKind(storedProgrammaticKind(delivery));
    if (relay) {
      const check = await relayAdmission(tx, delivery, patch.relayPreflight);
      if (check.relayDenial) return check;
      patch.relayPreflight = check.verified;
    }
    const previous = relay ? relayPages.withoutReadback(delivery.result) : object(delivery.result);
    const now = await writeClock(tx);
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, status: delivery.status, leaseRevision: delivery.leaseRevision, claimedByDeviceId: input.deviceId, claimUntil: { gt: now } },
      data: { result: { ...previous, ...patch, checkpointedAt: now.toISOString() }, lastCheckedAt: now },
    });
    if (!changed.count) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_CHECKPOINT_RACE", "Programmatic write changed before checkpoint", 409);
    return { ok: true, ...(relay ? { relayProofVersion: 1 } : {}), reconciliationRequired: delivery.status === "RECONCILE_REQUIRED", delivery: publicDelivery(await tx.automationDelivery.findUnique({ where: { id: delivery.id } })) };
  }, { timeout: 30_000 }).then(finishRelayAdmission);
}

async function prepareProgrammaticWrite(input, { db = prisma } = {}) {
  return runDbTransaction(db, async (tx) => {
    await lockBillingWriteAdmission({ db: tx, agencyId: input.agencyId });
    let delivery = await requireProgrammaticLease(input, { db: tx, lock: true });
    if (storedProgrammaticKind(delivery) === "VAULT_CREATE_LIST" && object(delivery.payload).customDestination && delivery.status === "RUNNING") {
      await require("./custom-content-pipeline-authority-service").lockCustomExecutionDefaults({ db: tx, agencyId: delivery.agencyId });
      await require("./vault-list-resolution-service").assertCustomVaultReserveContext({ db: tx, agencyId: delivery.agencyId, creatorId: delivery.creatorId, payload: delivery.payload, deliveryId: delivery.id });
    }
    await lockAutomationWriteCommitFence({ db: tx, agencyId: delivery.agencyId, creatorId: delivery.creatorId });
    delivery = await requireProgrammaticLease(input, { db: tx, lock: true });
    const exactReceipt = input.exactReceiptProtocol === EXACT_OF_RECEIPT_PROTOCOL;
    if (delivery.status === "COMMITTING" && delivery.writeCommitAt) {
      if (exactReceipt) {
        const binding = object(delivery.result).exactReceiptBinding;
        if (!binding || binding.writeCommitRevision !== delivery.writeCommitRevision || binding.deviceId !== input.deviceId || binding.userId !== input.userId) {
          throw new ProgrammaticOfWriteAuthorityError("EXACT_RECEIPT_COMMIT_NOT_BOUND", "This existing physical commit did not grant the exact receipt protocol", 409);
        }
        return { ok: true, duplicate: true, protocol: EXACT_OF_RECEIPT_PROTOCOL, receiptBinding: binding, writeCommitRevision: delivery.writeCommitRevision, writeCommitAt: delivery.writeCommitAt, delivery: publicDelivery(delivery) };
      }
      let settlementToken = null;
      if (storedProgrammaticKind(delivery) === "CUSTOM_MANUAL_SEND" && input.mintCustomManualSettlementCapability === true) {
        settlementToken = (await appendCustomManualSettlementCapabilityTx(tx, delivery)).token;
      }
      return { ok: true, duplicate: true, writeCommitRevision: delivery.writeCommitRevision, writeCommitAt: delivery.writeCommitAt, delivery: publicDelivery(delivery), ...(settlementToken ? { settlementToken } : {}) };
    }
    if (delivery.status === "RECONCILE_REQUIRED") throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_RECONCILIATION_REQUIRED", "Previous external write outcome must be reconciled before another commit permit", 409);
    if (delivery.status !== "RUNNING") throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_NOT_RUNNING", `Programmatic write status is ${delivery.status}`, 409);
    if (relayPages.relayKind(storedProgrammaticKind(delivery))) {
      const check = await relayAdmission(tx, delivery, exactReceipt && input.relayProofVersion === 1 ? delivery.result.relayPreflight : null);
      if (check.relayDenial) return check;
    }
    if (storedProgrammaticKind(delivery) === "CUSTOM_MANUAL_SEND") {
      const { assertCustomManualDeliveryCommitCurrent } = require("./custom-manual-delivery-authority-service");
      await assertCustomManualDeliveryCommitCurrent({ db: tx, delivery });
    }
    if (isMassQueueCreateKind(storedProgrammaticKind(delivery))) await assertMassCreateAdmission({ db: tx, agencyId: delivery.agencyId, creatorId: delivery.creatorId });
    const { now } = await assertBillingWriteAdmission({ db: tx, agencyId: delivery.agencyId, creatorId: delivery.creatorId });
    assertProgrammaticWriteDue(delivery, now);
    const wantsCustomSettlement = storedProgrammaticKind(delivery) === "CUSTOM_MANUAL_SEND" && input.mintCustomManualSettlementCapability === true;
    const customSettlement = wantsCustomSettlement ? mintWriteSettlementToken() : null;
    const massSettlement = !exactReceipt && ["MASS_QUEUE_CREATE", "MASS_QUEUE_CANCEL"].includes(storedProgrammaticKind(delivery)) ? mintWriteSettlementToken() : null;
    const currentResult = object(delivery.result);
    const receiptBinding = exactReceipt ? {
      writeId: delivery.id, agencyId: delivery.agencyId, creatorId: delivery.creatorId,
      userId: input.userId, deviceId: input.deviceId, kind: storedProgrammaticKind(delivery),
      requestKey: delivery.idempotencyKey, payloadFingerprint: delivery.payloadFingerprint,
      writeCommitRevision: Number(delivery.writeCommitRevision || 0) + 1,
    } : null;
    if (wantsCustomSettlement) await customAttempts.ensureAttempt(tx, delivery);
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, status: "RUNNING", claimedByDeviceId: input.deviceId, leaseRevision: delivery.leaseRevision, leaseTokenHash: hashToken(input.leaseToken), claimUntil: { gt: now } },
      data: {
        status: "COMMITTING",
        writeCommitRevision: { increment: 1 },
        writeCommitAt: now,
        lastCheckedAt: now,
        result: {
          ...currentResult,
          writeCommitGrantedAt: now.toISOString(), writeCommitLeaseRevision: delivery.leaseRevision,
          ...(customSettlement ? { customManualSettlementTokenHashes: [customSettlement.hash] } : {}),
          ...(massSettlement ? { massSettlementTokenHash: massSettlement.hash, massSettlementDeviceId: input.deviceId } : {}),
          ...(["MASS_NATIVE_QUEUE_CREATE", "MASS_NATIVE_QUEUE_CANCEL"].includes(storedProgrammaticKind(delivery)) ? { nativeSettlementTokenHashes: [] } : {}),
          ...(receiptBinding ? { exactReceiptBinding: receiptBinding } : {}),
        },
      },
    });
    if (!changed.count) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_COMMIT_PERMIT_STALE", "Programmatic write changed before commit permit", 409);
    delivery = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    await massAttempts.ensureAttempt(tx, delivery);
    if (customSettlement) {
      const attempt = await customAttempts.ensureAttempt(tx, delivery, { tokenHashes: [customSettlement.hash], legacy: false });
      if (!attempt) throw new ProgrammaticOfWriteAuthorityError("CUSTOM_MANUAL_ATTEMPT_HISTORY_REQUIRED", "Custom physical grant requires an immutable attempt record", 409);
    }
    return { ok: true, duplicate: false, writeCommitRevision: delivery.writeCommitRevision, writeCommitAt: delivery.writeCommitAt, delivery: publicDelivery(delivery), ...(customSettlement ? { settlementToken: customSettlement.token } : massSettlement ? { settlementToken: massSettlement.token } : {}), ...(receiptBinding ? { protocol: EXACT_OF_RECEIPT_PROTOCOL, receiptBinding } : {}) };
  }, { timeout: 30_000 }).then(finishRelayAdmission);
}

async function prepareExactProgrammaticWrite(input) {
  if (input.protocol !== EXACT_OF_RECEIPT_PROTOCOL || !EXACT_RECEIPT_KINDS.includes(input.kind)) {
    throw new ProgrammaticOfWriteAuthorityError("EXACT_RECEIPT_PROTOCOL_REQUIRED", "A supported exact receipt protocol and write kind are required before physical dispatch", 400);
  }
  return prepareProgrammaticWrite({ ...input, exactReceiptProtocol: EXACT_OF_RECEIPT_PROTOCOL });
}

function exactReceiptAcknowledgement(delivery, receipt, duplicate) {
  return {
    ok: true, accepted: true, protocol: EXACT_OF_RECEIPT_PROTOCOL,
    binding: receipt.binding, outcome: receipt.outcome, providerStatus: receipt.providerStatus,
    receiptDigest: exactReceiptDigest(receipt), duplicate,
    // Equal content is not proof of a shared parent task. Product consumers own
    // explicit old-intent/replacement relationships and the corresponding warning.
    possibleDuplicate: object(delivery.result).possibleDuplicate === true, canonicalDelivery: publicDelivery(delivery),
  };
}

async function settleExactProgrammaticWrite(input) {
  const receipt = validateExactReceipt(input.receipt);
  const binding = receipt.binding;
  if (input.writeId !== binding.writeId || input.agencyId !== binding.agencyId
      || input.userId !== binding.userId || input.deviceId !== binding.deviceId) {
    throw new ProgrammaticOfWriteAuthorityError("EXACT_RECEIPT_ACTOR_MISMATCH", "The authenticated actor does not own this physical commit", 403);
  }
  return runDbTransaction(prisma, async (tx) => {
    let delivery = await tx.automationDelivery.findUnique({ where: { id: binding.writeId } });
    if (!delivery) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_NOT_FOUND", "Programmatic write not found", 404);
    if (isMass(binding.kind)) await lockMassDeliveryScope({ db: tx, agencyId: input.agencyId, creatorId: binding.creatorId });
    // This records an existing external fact, not a new execution admission.
    // Require current membership/device, but not a current reconciliation lease
    // or creator READY/write permission that could erase an already received fact.
    await assertExecutionMemberFence({ db: tx, agencyId: input.agencyId, userId: input.userId, memberId: input.memberId, accessEpoch: input.accessEpoch, lock: true });
    await assertDevice({ db: tx, agencyId: input.agencyId, userId: input.userId, deviceId: input.deviceId });
    await lockAutomationWriteCommitFence({ db: tx, agencyId: input.agencyId, creatorId: binding.creatorId });
    await tx.$queryRawUnsafe('SELECT "id" FROM "AutomationDelivery" WHERE "id" = $1 FOR UPDATE', binding.writeId);
    delivery = await tx.automationDelivery.findUnique({ where: { id: binding.writeId } });
    const result = object(delivery?.result);
    if (!delivery || !sameExactReceiptBinding(result.exactReceiptBinding, binding)
        || delivery.agencyId !== binding.agencyId || delivery.creatorId !== binding.creatorId
        || storedProgrammaticKind(delivery) !== binding.kind || delivery.actionType !== binding.kind
        || delivery.idempotencyKey !== binding.requestKey || delivery.payloadFingerprint !== binding.payloadFingerprint
        || delivery.writeCommitRevision !== binding.writeCommitRevision || !delivery.writeCommitAt) {
      throw new ProgrammaticOfWriteAuthorityError("EXACT_RECEIPT_BINDING_MISMATCH", "Exact receipt does not match the original physical commit", 403);
    }
    const observed = object(result.exactReceipt);
    const receiptDigest = exactReceiptDigest(receipt);
    if (observed.digest) {
      if (observed.digest !== receiptDigest) throw new ProgrammaticOfWriteAuthorityError("EXACT_RECEIPT_CONFLICT", "This physical commit already has a different exact observation", 409);
      return exactReceiptAcknowledgement(delivery, receipt, true);
    }
    const unknownClosed = delivery.status === "FAILED" && delivery.failureCode === "outcome_unresolved_do_not_retry";
    const alreadyCompleted = delivery.status === "COMPLETED";
    const legacyHeuristic = alreadyCompleted && binding.kind === "VAULT_CREATE_LIST"
      && result.vaultListProofKind === "FULL_READBACK_SINGLE_NEW_ID_EXACT_NAME" && result.exactResponseProof !== true;
    const preserveCompletedProof = alreadyCompleted && !legacyHeuristic;
    if (!["COMMITTING", "RECONCILE_REQUIRED"].includes(delivery.status) && !unknownClosed && !alreadyCompleted) {
      throw new ProgrammaticOfWriteAuthorityError("EXACT_RECEIPT_NOT_SETTLEABLE", "The physical commit has a different proven terminal outcome", 409);
    }
    if (preserveCompletedProof && receipt.outcome === "PROVEN_SUCCESS") {
      const field = binding.kind === "MASS_QUEUE_CREATE" ? "queueId" : binding.kind === "VAULT_CREATE_LIST" ? "folderId" : "mediaId";
      const knownMessageId = clean(result.messageId || delivery.messageId, 180);
      const knownMediaType = clean(result.mediaType, 80);
      if (clean(result[field], 180) !== receipt.result[field]
          || (receipt.result.messageId && knownMessageId && knownMessageId !== receipt.result.messageId)
          || (receipt.result.mediaType && knownMediaType && knownMediaType !== receipt.result.mediaType)) {
        throw new ProgrammaticOfWriteAuthorityError("EXACT_RECEIPT_CONFLICT", "Exact observation conflicts with the known provider result", 409);
      }
    }
    const now = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
    const success = receipt.outcome === "PROVEN_SUCCESS";
    const massPossibleDuplicate = success && await massLateReceipts.recordLateSuccessTx(tx, delivery, receipt.result.queueId);
    const exactReceipt = { digest: receiptDigest, receipt, acceptedAt: now.toISOString() };
    const vaultChoice = object(result.vaultListManualAcceptance), vaultDecision = object(result.vaultListDecision);
    const vaultChoiceConflict = binding.kind === "VAULT_CREATE_LIST" && success && vaultChoice.folderId && vaultChoice.folderId !== receipt.result.folderId;
    const vaultReplacementExists = binding.kind === "VAULT_CREATE_LIST" && success && vaultDecision.decision === "CREATE_NEW";
    const historicalChoiceConflict = legacyHeuristic && success && result.folderId && result.folderId !== receipt.result.folderId;
    const vaultWarning = vaultChoiceConflict || vaultReplacementExists || historicalChoiceConflict ? {
      possibleDuplicate: true,
      ...(historicalChoiceConflict ? { vaultListHistoricalAssignment: { folderId: result.folderId, proofKind: result.vaultListProofKind, correctedAt: now.toISOString() } } : {}),
      vaultListManualChoiceConflict: { acceptedFolderId: vaultChoice.folderId || (historicalChoiceConflict ? result.folderId : null), exactFolderId: receipt.result.folderId,
        commandId: vaultChoice.commandId || vaultDecision.commandId, replacementClientRequestId: vaultDecision.replacementClientRequestId || null, detectedAt: now.toISOString() },
    } : {};
    // Attaching an older HTTP observation must not roll back later readback or
    // manual proof (message identity, readiness, completion time, queue lifecycle).
    // Null/omitted optional receipt fields mean unknown, not deletion.
    const completedResult = { ...result };
    if (preserveCompletedProof) {
      // UNKNOWN diagnostics belong only to exactReceipt. Even a late observation
      // must not turn diagnostic code/error into canonical provider proof fields.
      if (success) {
        for (const [key, value] of Object.entries(receipt.result)) {
          if (completedResult[key] == null && value != null) completedResult[key] = value;
        }
      }
      const messageId = clean(result.messageId || delivery.messageId || receipt.result.messageId, 180);
      if (messageId) completedResult.messageId = messageId;
    }
    const data = preserveCompletedProof ? {
      result: { ...completedResult, ...(success ? { exactResponseProof: true } : {}), ...vaultWarning, ...(massPossibleDuplicate ? { possibleDuplicate: true } : {}), exactReceipt },
      ...(["VAULT_RELAY_SEND", "CUSTOM_RELAY_SEND"].includes(binding.kind)
        ? { messageId: clean(completedResult.messageId || delivery.messageId, 180) } : {}),
      lastCheckedAt: now,
    } : {
      result: {
        ...result, ...(success ? receipt.result : {}), ...vaultWarning, ...(massPossibleDuplicate ? { possibleDuplicate: true } : {}),
        outcomeState: success ? "PROVEN_SUCCESS" : unknownClosed ? "UNRESOLVED_DO_NOT_RETRY" : "RECONCILE_REQUIRED",
        ...(success ? { completedAt: now.toISOString(), exactResponseProof: true } : { reconciliationStartedAt: result.reconciliationStartedAt || delivery.writeCommitAt.toISOString() }),
        exactReceipt,
      },
      status: success ? "COMPLETED" : unknownClosed ? "FAILED" : "RECONCILE_REQUIRED",
      failureCode: success ? null : unknownClosed ? delivery.failureCode : "exact_response_outcome_unproven",
      failureCategory: success ? null : unknownClosed ? delivery.failureCategory : FAILURE_CATEGORIES.OUTCOME_UNKNOWN_RECONCILE,
      lastError: success ? null : unknownClosed ? delivery.lastError : "Provider response was recorded without a proven external outcome",
      finishedAt: success ? now : unknownClosed ? delivery.finishedAt : null,
      claimedByDeviceId: null, claimUntil: null, leaseTokenHash: null, leaseRevision: { increment: 1 }, lastCheckedAt: now,
      ...(success && ["VAULT_RELAY_SEND", "CUSTOM_RELAY_SEND"].includes(binding.kind) ? { messageId: clean(receipt.result.messageId, 180) } : {}),
      ...(success && binding.kind === "MASS_QUEUE_CREATE" ? { remoteLifecycleState: "PENDING", remoteTargetId: receipt.result.queueId, remoteLifecycleObservedAt: now, remoteSettledAt: null } : {}),
    };
    const changed = await tx.automationDelivery.updateMany({ where: { id: delivery.id, status: delivery.status, writeCommitRevision: binding.writeCommitRevision }, data });
    if (!changed.count) throw new ProgrammaticOfWriteAuthorityError("EXACT_RECEIPT_SETTLEMENT_RACE", "Physical commit changed before exact receipt settlement", 409);
    if (success && binding.kind === "VAULT_CREATE_LIST" && object(delivery.payload).customDestination && !preserveCompletedProof)
      await require("./vault-list-resolution-service").wakeCustomVaultCreationDependents({ db: tx, agencyId: delivery.agencyId, creatorId: delivery.creatorId });
    const settled = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    if (success && isMass(binding.kind)) {
      const attempt = await massAttempts.ensureAttempt(tx, delivery);
      await massAttempts.acceptProof(tx, attempt, { outcome: "PROVEN_SUCCESS", queueId: receipt.result.queueId, exactReceipt: receipt },
        massAttempts.acknowledgement(attempt, "PROVEN_SUCCESS", receipt.result.queueId));
    }
    return exactReceiptAcknowledgement(settled, receipt, false);
  }, { timeout: 30_000 });
}

async function canRevealTerminalProgrammaticResult(input, delivery, db) {
  const storedKind = storedProgrammaticKind(delivery);
  const { config } = productKind(storedKind);
  // SYSTEM/custom writes have product-specific adapters and intentionally do not
  // expose durable terminal result through the generic authority endpoint.
  if (!config.permissionKey) return false;
  try {
    await assertLiveActor({
      db,
      agencyId: delivery.agencyId,
      userId: input.userId,
      memberId: input.memberId,
      accessEpoch: input.accessEpoch,
      creatorId: delivery.creatorId,
      permissionKey: config.permissionKey,
    });
    return true;
  } catch {
    return false;
  }
}

async function completeProgrammaticWrite(input) {
  return runDbTransaction(prisma, async (tx) => {
    const delivery = await requireProgrammaticLease(input, { db: tx, allowTerminal: true, allowCommittedSettlement: true, lock: true });
    if (storedProgrammaticKind(delivery) === "CUSTOM_MANUAL_SEND") {
      throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_PRODUCT_SETTLEMENT_REQUIRED", "CUSTOM_MANUAL_SEND can settle only through canonical Custom delivery/Team-event authority", 409);
    }
    if (TERMINAL_STATUSES.has(delivery.status)) {
      if (await canRevealTerminalProgrammaticResult(input, delivery, tx)) {
        return { ok: true, duplicate: true, terminal: true, delivery: publicDelivery(delivery) };
      }
      throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_TERMINAL_RESULT_FORBIDDEN", "Current creator access and product permission are required to replay a terminal programmatic-write result", 403);
    }
    if (delivery.status !== "COMMITTING") throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_NOT_COMMITTING", `Programmatic write status is ${delivery.status}`, 409);
    const now = await writeClock(tx);
    const result = sanitizeClientResult(delivery, object(input.result), "complete");
    const kind = storedProgrammaticKind(delivery);
    assertCompletionEvidence(delivery, result);
    const actualMessageId = new Set(["VAULT_RELAY_SEND", "CUSTOM_RELAY_SEND"]).has(kind)
      ? clean(result.messageId || input.messageId, 180)
      : null;
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, status: "COMMITTING", claimedByDeviceId: input.deviceId, leaseRevision: delivery.leaseRevision, writeCommitRevision: delivery.writeCommitRevision },
      data: {
        status: "COMPLETED",
        failureCode: null,
        failureCategory: null,
        lastError: null,
        messageId: actualMessageId,
        ...(isMassQueueCreateKind(kind) ? {
          remoteLifecycleState: "PENDING",
          remoteTargetId: clean(result.queueId, 180),
          remoteLifecycleObservedAt: now,
          remoteSettledAt: null,
        } : isMassQueueCancelKind(kind) ? {
          remoteLifecycleState: "SETTLED",
          remoteTargetId: clean(result.queueId, 180),
          remoteLifecycleObservedAt: now,
          remoteSettledAt: now,
        } : {}),
        result: { ...object(delivery.result), ...result, outcomeState: "PROVEN_SUCCESS", completedAt: now.toISOString() },
        finishedAt: now,
        claimUntil: null,
        leaseTokenHash: null,
        lastCheckedAt: now,
      },
    });
    if (!changed.count) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_COMPLETE_RACE", "Programmatic write changed before completion", 409);
    if (isMass(kind)) {
      const attempt = await massAttempts.ensureAttempt(tx, delivery);
      await massAttempts.acceptProof(tx, attempt, { outcome: "PROVEN_SUCCESS", queueId: result.queueId }, massAttempts.acknowledgement(attempt, "PROVEN_SUCCESS", result.queueId));
    }
    if (kind === "VAULT_CREATE_LIST" && object(delivery.payload).customDestination)
      await require("./vault-list-resolution-service").wakeCustomVaultCreationDependents({ db: tx, agencyId: delivery.agencyId, creatorId: delivery.creatorId });
    if (isMassQueueCancelKind(kind)) {
      const queueId = clean(result.queueId, 180);
      if (queueId) {
        await tx.automationDelivery.updateMany({
          where: { agencyId: delivery.agencyId, creatorId: delivery.creatorId, actionType: { in: [...MASS_REMOTE_QUEUE_KINDS] }, remoteTargetId: queueId },
          data: { remoteLifecycleState: "SETTLED", remoteLifecycleObservedAt: now, remoteSettledAt: now },
        });
      }
    }
    return { ok: true, delivery: publicDelivery(await tx.automationDelivery.findUnique({ where: { id: delivery.id } })) };
  }, { timeout: 30_000 });
}

async function closeElapsedVerification(tx, delivery, now) {
  const closed = await tx.automationDelivery.updateMany({
    where: { id: delivery.id, status: delivery.status, leaseRevision: delivery.leaseRevision },
    data: {
      status: "FAILED", failureCode: "outcome_unresolved_do_not_retry", failureCategory: FAILURE_CATEGORIES.TERMINAL,
      lastError: "The verification window expired without proof. Check the existing operation manually.",
      result: { ...object(delivery.result), outcomeState: "UNRESOLVED_DO_NOT_RETRY",
        unresolvedClosedAt: now.toISOString(), unresolvedCloseReason: "RECONCILIATION_WINDOW_EXPIRED" },
      finishedAt: now, claimedByDeviceId: null, claimUntil: null, leaseTokenHash: null, leaseRevision: { increment: 1 }, lastCheckedAt: now,
    },
  });
  if (!closed.count) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_RECONCILE_RACE", "Write state changed during verification", 409);
  return { ok: true, reconciliationRequired: false, unresolved: true, lease: null,
    delivery: publicDelivery(await tx.automationDelivery.findUnique({ where: { id: delivery.id } })) };
}

async function failProgrammaticWrite(input) {
  return runDbTransaction(prisma, async (tx) => {
    const delivery = await requireProgrammaticLease(input, { db: tx, allowCommittedSettlement: true, lock: true });
    const facts = object(input.facts);
    const storedKind = storedProgrammaticKind(delivery);
    const { config } = productKind(storedKind);
    const endpointSemantics = config.writeSemantics;
    const idempotent = endpointSemantics === "IDEMPOTENT_WRITE";
    const reachedWire = delivery.status === "COMMITTING" || Boolean(delivery.writeCommitAt);
    // Backend owns repeat/no-repeat policy. Client booleans/semantics are retained
    // only as diagnostics and can never make a committed non-idempotent write retryable.
    const clientClaimedNoEffect = facts.provenNoEffect === true;
    const provenNoEffect = !reachedWire;
    const failureCode = clean(input.failureCode, 120) || "unknown";
    const category = reachedWire && !idempotent
      ? FAILURE_CATEGORIES.OUTCOME_UNKNOWN_RECONCILE
      : classifyAutomationFailure({
        failureCode, deliveryStatus: delivery.status, provenNoEffect, idempotent, endpointSemantics,
        writeReachedWire: reachedWire, outcomeState: reachedWire ? "ON_WIRE_UNKNOWN" : "PRE_WIRE_FAILURE",
        transportCode: facts.transportCode || facts.originalCode || null,
      });
    const reconcile = reachedWire && !idempotent;
    const now = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
    const reconciliationLease = reconcile ? mintLease(now, DEFAULT_LEASE_MS) : null;
    if (reconciliationLease) {
      reconciliationLease.until = boundedUntil(delivery, now, reconciliationLease.until);
      if (reconciliationLease.until <= now) return closeElapsedVerification(tx, delivery, now);
    }
    const nextStatus = reconcile ? "RECONCILE_REQUIRED" : (category === FAILURE_CATEGORIES.TERMINAL ? "FAILED" : "RETRY_SCHEDULED");
    if (reachedWire) await massAttempts.observeClosed(tx, delivery, { status: nextStatus, outcome: "UNKNOWN", failureCode, providerStatus: Number.isInteger(facts.httpStatus) ? facts.httpStatus : null, observedAt: now.toISOString() });
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, status: delivery.status, leaseRevision: delivery.leaseRevision, claimedByDeviceId: input.deviceId },
      data: {
        status: nextStatus,
        failureCode,
        failureCategory: reconcile ? FAILURE_CATEGORIES.OUTCOME_UNKNOWN_RECONCILE : category,
        lastError: clean(input.error, 2000),
        notBefore: nextStatus === "RETRY_SCHEDULED" ? new Date(now.getTime() + Math.max(5_000, Math.min(60 * 60_000, Number(input.retryAfterMs) || 30_000))) : delivery.notBefore,
        finishedAt: nextStatus === "FAILED" ? now : null,
        // An idempotent desired-state write may safely receive a fresh commit
        // permit after an ambiguous/failed attempt; non-idempotent writes never do.
        writeCommitAt: idempotent ? null : delivery.writeCommitAt,
        claimUntil: reconciliationLease ? reconciliationLease.until : null,
        leaseTokenHash: reconciliationLease ? reconciliationLease.hash : null,
        leaseRevision: reconcile ? { increment: 1 } : undefined,
        lastCheckedAt: now,
        result: {
          ...object(delivery.result),
          failureEvidence: {
            endpointSemantics,
            reportedEndpointSemantics: clean(facts.endpointSemantics, 80)?.toUpperCase() || null,
            writeReachedWire: reachedWire,
            httpStatus: Number.isFinite(Number(facts.httpStatus)) ? Number(facts.httpStatus) : null,
            transportCode: clean(facts.transportCode || facts.originalCode, 160),
            reconciliationEvidence: object(facts.reconciliationEvidence),
          },
          ...(clientClaimedNoEffect && !provenNoEffect ? { clientClaimedProvenNoEffect: true } : {}),
          provenNoEffect,
          outcomeState: reconcile ? "RECONCILE_REQUIRED" : (provenNoEffect ? "PROVEN_NO_EFFECT" : "TERMINAL"),
          ...(reconcile ? { reconciliationStartedAt: object(delivery.result).reconciliationStartedAt || delivery.writeCommitAt?.toISOString?.() || now.toISOString() } : {}),
          failedAt: now.toISOString(),
        },
      },
    });
    if (!changed.count) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_FAIL_RACE", "Programmatic write changed before failure settlement", 409);
    if (nextStatus === "FAILED" && storedKind === "VAULT_CREATE_LIST" && object(delivery.payload).customDestination)
      await require("./vault-list-resolution-service").wakeCustomVaultCreationDependents({ db: tx, agencyId: delivery.agencyId, creatorId: delivery.creatorId });
    const current = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
    return {
      ok: true,
      reconciliationRequired: reconcile,
      lease: reconciliationLease ? { token: reconciliationLease.token, revision: current.leaseRevision, until: reconciliationLease.until, serverNow: now } : null,
      delivery: publicDelivery(current),
    };
  }, { timeout: 30_000 });
}

async function reconcileProgrammaticWrite(input) {
  return runDbTransaction(prisma, async (tx) => {
    const delivery = await requireProgrammaticLease(input, { db: tx, lock: true });
    if (delivery.status !== "RECONCILE_REQUIRED") {
      throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_NOT_RECONCILING", `Programmatic write status is ${delivery.status}`, 409);
    }
    const outcome = clean(input.outcome, 80)?.toUpperCase();
    if (!new Set(["MATCHED", "PROVEN_NO_EFFECT", "WAIT_FOR_READBACK"]).has(outcome)) {
      throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_RECONCILE_OUTCOME_INVALID", "Reconciliation outcome is invalid", 400);
    }
    const reconciliationKind = storedProgrammaticKind(delivery);
    if (reconciliationKind === "VAULT_CREATE_LIST" && (outcome === "MATCHED"
        || (outcome === "WAIT_FOR_READBACK" && require("./vault-list-resolution-service").vaultListCandidates(input.result).length > 0))) {
      // Business rejection with a canonical terminal UNKNOWN is intentional:
      // older Desktop sees terminalChunk and stops, rather than retrying a 409.
      await require("./custom-content-pipeline-authority-service").lockCustomExecutionDefaults({ db: tx, agencyId: delivery.agencyId });
      const now = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
      const evidence = sanitizeClientResult(delivery, input.result, "reconcile");
      const closed = await tx.automationDelivery.updateMany({
        where: { id: delivery.id, status: "RECONCILE_REQUIRED", leaseRevision: delivery.leaseRevision, claimedByDeviceId: input.deviceId, leaseTokenHash: hashToken(input.leaseToken) },
        data: { status: "FAILED", failureCode: "outcome_unresolved_do_not_retry", failureCategory: FAILURE_CATEGORIES.TERMINAL,
          result: { ...object(delivery.result), ...evidence, outcomeState: "UNRESOLVED_DO_NOT_RETRY", vaultListReason: "MANUAL_DECISION_REQUIRED",
            unresolvedClosedAt: now.toISOString(), unresolvedCloseReason: "VAULT_LIST_CORRELATION_PROOF_REQUIRED" },
          lastError: "Folder readback is a candidate, not proof of the original POST; explicit decision required",
          finishedAt: now, claimUntil: null, leaseTokenHash: null, lastCheckedAt: now },
      });
      if (!closed.count) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_RECONCILE_RACE", "Vault creation changed while recording candidates", 409);
      return { ok: true, matched: false, correlationRejected: true, candidateOnly: true, unresolved: true, reconciliationRequired: false, lease: null,
        delivery: publicDelivery(await tx.automationDelivery.findUnique({ where: { id: delivery.id } })) };
    }
    if (reconciliationKind === "CUSTOM_MANUAL_SEND" && outcome !== "WAIT_FOR_READBACK") {
      throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_PRODUCT_SETTLEMENT_REQUIRED", "CUSTOM_MANUAL_SEND success can settle only through canonical Custom delivery/Team-event authority", 409);
    }
    if (reconciliationKind === "MASS_QUEUE_CREATE" && outcome === "MATCHED") {
      throw new ProgrammaticOfWriteAuthorityError("MASS_QUEUE_CORRELATION_PROOF_REQUIRED", "MASS queue shape/readback is evidence, not proof of the lost POST; only the exact queueId returned by the commit response may prove success", 409);
    }
    // None of the current product write kinds has a documented strong negative
    // read-after-write contract. Absence from an eventual-consistency readback is
    // therefore WAIT_FOR_READBACK, never proof that a second POST is safe.
    if (outcome === "PROVEN_NO_EFFECT") {
      throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_NO_EFFECT_PROOF_REQUIRED", "This write kind has no authoritative negative-proof contract; keep reconciling instead of retrying", 409);
    }
    if (outcome === "WAIT_FOR_READBACK") {
      const now = await writeClock(tx);
      const readback = relayPages.relayKind(reconciliationKind)
        ? relayPages.replaceReadback(delivery, object(input.result))
        : { ...object(delivery.result), ...sanitizeClientResult(delivery, object(input.result), "reconcile") };
      const startedAt = verificationStart(delivery, now);
      if (Number.isFinite(startedAt.getTime()) && now.getTime() - startedAt.getTime() >= MAX_RECONCILIATION_WAIT_MS) {
        const closed = await tx.automationDelivery.updateMany({
          where: { id: delivery.id, status: "RECONCILE_REQUIRED", leaseRevision: delivery.leaseRevision, claimedByDeviceId: input.deviceId, leaseTokenHash: hashToken(input.leaseToken) },
          data: {
            status: "FAILED", failureCode: "outcome_unresolved_do_not_retry", failureCategory: FAILURE_CATEGORIES.TERMINAL,
            ...(isMassQueueCreateKind(storedProgrammaticKind(delivery)) ? { remoteLifecycleState: "UNKNOWN", remoteLifecycleObservedAt: now, remoteSettledAt: null } : {}),
            lastError: "Reconciliation evidence remained insufficient beyond the bounded verification window; logical commit closed permanently without retry",
            result: { ...readback, outcomeState: "UNRESOLVED_DO_NOT_RETRY", unresolvedClosedAt: now.toISOString(), unresolvedCloseReason: "RECONCILIATION_WINDOW_EXPIRED" },
            finishedAt: now, claimUntil: null, leaseTokenHash: null, lastCheckedAt: now,
          },
        });
        if (!closed.count) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_RECONCILE_RACE", "Programmatic write changed while closing unresolved reconciliation", 409);
        if (tx.auditLog?.create) await tx.auditLog.create({ data: {
          agencyId: delivery.agencyId, actorUserId: input.userId || null, action: "programmatic_write.auto_close_unresolved_do_not_retry",
          targetType: "AutomationDelivery", targetId: delivery.id, metadata: { creatorId: delivery.creatorId, actionType: delivery.actionType, originKind: delivery.originKind, idempotencyKey: delivery.idempotencyKey },
        } });
        return { ok: true, reconciliationRequired: false, unresolved: true, lease: null, delivery: publicDelivery(await tx.automationDelivery.findUnique({ where: { id: delivery.id } })) };
      }
      const renewedUntil = boundedUntil(delivery, now, new Date(now.getTime() + DEFAULT_LEASE_MS));
      const renewed = await tx.automationDelivery.updateMany({
        where: { id: delivery.id, status: "RECONCILE_REQUIRED", leaseRevision: delivery.leaseRevision, claimedByDeviceId: input.deviceId, leaseTokenHash: hashToken(input.leaseToken), claimUntil: { gt: now } },
        data: {
          claimUntil: renewedUntil,
          lastCheckedAt: now,
          result: { ...readback, outcomeState: "RECONCILE_REQUIRED", reconciliationStartedAt: startedAt.toISOString(), lastReadbackAt: now.toISOString() },
        },
      });
      if (!renewed.count) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_RECONCILE_RACE", "Programmatic write changed while renewing reconciliation lease", 409);
      const current = await tx.automationDelivery.findUnique({ where: { id: delivery.id } });
      return {
        ok: true,
        reconciliationRequired: true,
        lease: { token: input.leaseToken, revision: current.leaseRevision, until: renewedUntil, serverNow: now },
        delivery: publicDelivery(current),
      };
    }
    const now = await writeClock(tx);
    const evidence = sanitizeClientResult(delivery, object(input.result), "reconcile");
    const complete = outcome === "MATCHED";
    if (complete) assertCompletionEvidence(delivery, evidence);
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, status: "RECONCILE_REQUIRED", leaseRevision: delivery.leaseRevision, claimedByDeviceId: input.deviceId },
      data: complete ? {
        status: "COMPLETED",
        failureCode: null,
        failureCategory: null,
        lastError: null,
        messageId: clean(evidence.messageId, 180),
        result: { ...object(delivery.result), ...evidence, outcomeState: "PROVEN_SUCCESS", reconciledAt: now.toISOString() },
        finishedAt: now,
        claimUntil: null,
        leaseTokenHash: null,
        lastCheckedAt: now,
      } : {
        status: "RETRY_SCHEDULED",
        failureCode: "proven_no_effect",
        failureCategory: FAILURE_CATEGORIES.DEFINITE_NO_WRITE_RETRYABLE,
        lastError: null,
        writeCommitAt: null,
        result: { ...object(delivery.result), ...evidence, outcomeState: "PROVEN_NO_EFFECT", reconciledAt: now.toISOString() },
        notBefore: now,
        finishedAt: null,
        claimUntil: null,
        leaseTokenHash: null,
        lastCheckedAt: now,
      },
    });
    if (!changed.count) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_RECONCILE_RACE", "Programmatic write changed before reconciliation settlement", 409);
    return {
      ok: true,
      reconciliationRequired: false,
      provenNoEffect: !complete,
      delivery: publicDelivery(await tx.automationDelivery.findUnique({ where: { id: delivery.id } })),
    };
  }, { timeout: 30_000 });
}

async function closeProgrammaticWriteUnresolved(input, { db = prisma } = {}) {
  return runDbTransaction(db, async (tx) => {
    const delivery = await requireProgrammaticLease(input, { db: tx, lock: true });
    if (delivery.status !== "RECONCILE_REQUIRED") throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_NOT_RECONCILING", `Programmatic write status is ${delivery.status}`, 409);
    if (input.expectedIdempotencyKey && delivery.idempotencyKey !== input.expectedIdempotencyKey) {
      throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_IDEMPOTENCY_MISMATCH", "Programmatic write does not belong to the requested product operation", 409);
    }
    const now = await writeClock(tx);
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, status: "RECONCILE_REQUIRED", leaseRevision: delivery.leaseRevision, claimedByDeviceId: input.deviceId, leaseTokenHash: hashToken(input.leaseToken) },
      data: {
        status: "FAILED",
        failureCode: "outcome_unresolved_do_not_retry",
        failureCategory: FAILURE_CATEGORIES.TERMINAL,
        ...(isMassQueueCreateKind(storedProgrammaticKind(delivery)) ? { remoteLifecycleState: "UNKNOWN", remoteLifecycleObservedAt: now, remoteSettledAt: null } : {}),
        lastError: clean(input.reason, 1000) || "Remote outcome could not be proven; logical commit closed permanently without retry",
        result: { ...object(delivery.result), outcomeState: "UNRESOLVED_DO_NOT_RETRY", unresolvedClosedAt: now.toISOString() },
        finishedAt: now,
        claimUntil: null,
        leaseTokenHash: null,
        lastCheckedAt: now,
      },
    });
    if (!changed.count) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_CLOSE_RACE", "Programmatic write changed before unresolved close", 409);
    if (tx.auditLog?.create) {
      await tx.auditLog.create({ data: {
        agencyId: delivery.agencyId, actorUserId: input.userId || null,
        action: "programmatic_write.close_unresolved_do_not_retry",
        targetType: "AutomationDelivery", targetId: delivery.id,
        metadata: { creatorId: delivery.creatorId, actionType: delivery.actionType, originKind: delivery.originKind, idempotencyKey: delivery.idempotencyKey },
      } });
    }
    return { ok: true, unresolved: true, delivery: publicDelivery(await tx.automationDelivery.findUnique({ where: { id: delivery.id } })) };
  }, { timeout: 30_000 });
}

async function resolveProgrammaticWriteUnresolvedMatched(input, { db = prisma } = {}) {
  return runDbTransaction(db, async (tx) => {
    const writeId = clean(input.writeId, 180);
    const delivery = await tx.automationDelivery.findUnique({ where: { id: writeId || "__missing__" } });
    if (!delivery || delivery.originKind === "AUTOMATION") throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_NOT_FOUND", "Programmatic write not found", 404);
    if (delivery.agencyId !== input.agencyId || delivery.creatorId !== String(input.creatorId || "")) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_CREATOR_MISMATCH", "Programmatic write belongs to another creator or agency", 403);
    const storedKind = storedProgrammaticKind(delivery);
    const { key: kind, config } = productKind(input.kind || storedKind);
    if (storedKind !== kind || delivery.actionType !== config.actionType) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_KIND_MISMATCH", "Programmatic write kind does not match the durable operation", 409);
    if (kind === "VAULT_CREATE_LIST") throw new ProgrammaticOfWriteAuthorityError("VAULT_LIST_EXPLICIT_CANDIDATE_DECISION_REQUIRED", "Manual folder acceptance is a separate product decision and cannot prove the original POST", 409);
    if (kind === "CUSTOM_MANUAL_SEND") throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_PRODUCT_SETTLEMENT_REQUIRED", "CUSTOM_MANUAL_SEND unresolved success can settle only through canonical Custom delivery/Team-event authority", 409);
    if (kind === "MASS_QUEUE_CREATE") throw new ProgrammaticOfWriteAuthorityError("MASS_QUEUE_CORRELATION_PROOF_REQUIRED", "MASS_QUEUE_CREATE unresolved success cannot be matched from queue shape or a manually supplied queueId without provider correlation", 409);
    if (input.expectedIdempotencyKey && delivery.idempotencyKey !== input.expectedIdempotencyKey) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_IDEMPOTENCY_MISMATCH", "Programmatic write does not belong to the requested product operation", 409);
    await assertDevice({ db: tx, agencyId: delivery.agencyId, userId: input.userId, deviceId: input.deviceId });
    await assertLiveActor({ db: tx, agencyId: delivery.agencyId, userId: input.userId, memberId: input.memberId, accessEpoch: input.accessEpoch, creatorId: delivery.creatorId, permissionKey: input.permissionKey === undefined ? config.permissionKey : input.permissionKey });
    if (delivery.status !== "FAILED" || delivery.failureCode !== "outcome_unresolved_do_not_retry") {
      throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_NOT_UNRESOLVED", "Only a permanently unresolved no-retry operation may be manually matched", 409);
    }
    const evidence = sanitizeClientResult(delivery, object(input.result), "reconcile");
    const valid = kind === "MASS_QUEUE_CREATE" ? Boolean(clean(evidence.queueId, 180))
      : kind === "VAULT_CREATE_LIST" ? Boolean(clean(evidence.folderId || object(evidence.list).id, 180))
      : Boolean(clean(evidence.mediaId, 180));
    if (!valid) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_MANUAL_MATCH_EVIDENCE_REQUIRED", "A typed remote object identity is required to match the unresolved write", 400);
    const now = await writeClock(tx);
    const actualMessageId = new Set(["VAULT_RELAY_SEND", "CUSTOM_RELAY_SEND"]).has(kind) ? clean(evidence.messageId, 180) : null;
    const changed = await tx.automationDelivery.updateMany({
      where: { id: delivery.id, status: "FAILED", failureCode: "outcome_unresolved_do_not_retry" },
      data: {
        status: "COMPLETED", failureCode: null, failureCategory: null, lastError: null,
        messageId: actualMessageId,
        result: { ...object(delivery.result), ...evidence, outcomeState: "PROVEN_SUCCESS", manualResolvedAt: now.toISOString(), manualResolutionKind: "MATCH_EXISTING_REMOTE_RESULT" },
        finishedAt: now, lastCheckedAt: now,
      },
    });
    if (!changed.count) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_MANUAL_RESOLVE_RACE", "Programmatic write changed before manual resolution", 409);
    if (tx.auditLog?.create) await tx.auditLog.create({ data: {
      agencyId: delivery.agencyId, actorUserId: input.userId || null, action: "programmatic_write.match_unresolved_remote_result",
      targetType: "AutomationDelivery", targetId: delivery.id, metadata: { creatorId: delivery.creatorId, actionType: delivery.actionType, originKind: delivery.originKind, idempotencyKey: delivery.idempotencyKey },
    } });
    return { ok: true, matched: true, delivery: publicDelivery(await tx.automationDelivery.findUnique({ where: { id: delivery.id } })) };
  }, { timeout: 30_000 });
}

async function inspectProgrammaticWriteByIdempotency({ agencyId, creatorId, kind: kindInput, idempotencyKey: keyInput, payloadFingerprint: fingerprintInput, db = prisma }) {
  const { key: kind, config } = productKind(kindInput);
  const normalizedAgencyId = clean(agencyId, 180);
  const normalizedCreatorId = clean(creatorId, 180);
  const idempotencyKey = clean(keyInput, 500);
  const payloadFingerprint = clean(fingerprintInput, 200);
  if (!normalizedAgencyId || !normalizedCreatorId || !idempotencyKey || !payloadFingerprint) {
    throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_INSPECT_INVALID", "Programmatic write creator, idempotency key and payload fingerprint are required", 400);
  }
  assertProgrammaticIdempotencyNamespace(kind, config, normalizedCreatorId, idempotencyKey);
  const delivery = await db.automationDelivery.findUnique({ where: { idempotencyKey } });
  if (!delivery) return { ok: true, delivery: null };
  const sameIdentity = delivery.agencyId === normalizedAgencyId
    && delivery.creatorId === normalizedCreatorId
    && delivery.actionType === config.actionType
    && delivery.originKind === config.originKind
    && delivery.moduleKey === config.moduleKey
    && delivery.executionKind === config.executionKind
    && delivery.reconciliationKind === config.reconciliationKind;
  if (!sameIdentity) {
    throw new ProgrammaticOfWriteAuthorityError("IDEMPOTENCY_CONFLICT", "Idempotency key is already bound to another programmatic write authority identity", 409);
  }
  if (clean(delivery.payloadFingerprint, 200) !== payloadFingerprint) {
    throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_PAYLOAD_MISMATCH", "Programmatic write payload fingerprint does not match the durable authority", 409);
  }
  return { ok: true, delivery: publicDelivery(delivery) };
}

async function getProgrammaticWrite({ agencyId, userId, memberId, accessEpoch, creatorId, writeId, db = prisma }) {
  const delivery = await db.automationDelivery.findFirst({ where: { id: writeId, agencyId, creatorId, originKind: { not: "AUTOMATION" } } });
  if (!delivery) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_NOT_FOUND", "Programmatic write not found", 404);
  const storedKind = clean(object(delivery.result).programmaticWriteKind, 80)?.toUpperCase();
  const { config } = productKind(storedKind);
  if (!config.permissionKey) {
    throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_GET_FORBIDDEN", "This write kind must be read through its product-specific adapter", 403);
  }
  await assertLiveActor({ db, agencyId, userId, memberId, accessEpoch, creatorId, permissionKey: config.permissionKey });
  return { ok: true, delivery: publicDelivery(delivery) };
}

module.exports = {
  PRODUCT_WRITE_KINDS,
  ProgrammaticOfWriteAuthorityError,
  reserveMassLogicalIntent,
  getCurrentMassLogicalIntent,
  acknowledgeMassLogicalIntent,
  abandonMassLogicalIntentPrecommit,
  beginMassRemoteQueueSnapshot,
  reconcileMassRemoteQueueSnapshot,
  authorizeNativeMassWrite,
  attachCustomManualSettlementCapability,
  recoverCustomManualPermission,
  completeNativeMassWrite,
  completeNativeMassWriteWithSettlementToken,
  completeMassWriteWithSettlementToken,
  settleNativeMassWriteProvenNoEffect,
  projectNativeMassWriteFromTeamEvent,
  reserveProgrammaticWrite,
  startProgrammaticWrite,
  prepareProgrammaticWrite,
  prepareExactProgrammaticWrite,
  settleExactProgrammaticWrite,
  checkpointProgrammaticWrite,
  completeProgrammaticWrite,
  failProgrammaticWrite,
  reconcileProgrammaticWrite,
  closeProgrammaticWriteUnresolved,
  resolveProgrammaticWriteUnresolvedMatched,
  sweepExpiredProgrammaticWriteLeases,
  getProgrammaticWrite,
  inspectProgrammaticWriteByIdempotency,
};
