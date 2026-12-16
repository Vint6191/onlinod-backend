"use strict";
const { dbAuthorityNow } = require("./db-time-authority-service");
const { runDbTransaction } = require("./db-transaction-service");


const { createHash, randomBytes } = require("node:crypto");
const prisma = require("../prisma");
const { lockDbAdvisoryXact } = require("./db-transaction-service");
const {
  repairStrandedDialogHistoryStatesTx,
  dialogHistoryControl,
  finalizeCommittedDialogDiscoveryTx,
} = require("./dialog-intelligence-service");
const { isTerminalDialogOutcome } = require("./dialog-terminal-outcome");
const { assertExecutionAccessFence } = require("./execution-access-fence-service");

const DIALOG_HISTORY_BATCH_DIALOG_ID = "__dialog_history_batch__";
const ACTIVE_BATCH_STATUSES = ["QUEUED", "RUNNING"];
// The database partial unique index also treats PAUSED as active. A paused
// creator must therefore stay unavailable to the batch claimer until the
// explicit resume flow returns that run to the frozen plan.
const CLAIM_BLOCKING_BATCH_STATUSES = ["QUEUED", "RUNNING", "PAUSED"];
const DEFAULT_BATCH_SIZE = 25;
const DEFAULT_LEASE_MS = 10 * 60_000;
const MIN_LEASE_MS = 60_000;
const MAX_LEASE_MS = 30 * 60_000;
const BATCH_TRANSACTION_OPTIONS = Object.freeze({ maxWait: 10_000, timeout: 60_000 });
const REALTIME_COVERAGE_GAP_MS = 60 * 60 * 1000;
const REALTIME_COVERAGE_CLOCK_SKEW_MS = 30 * 1000;
const UNSETTLED_DIALOG_HISTORY_STATUSES = [
  "PLANNED", "QUEUED", "RUNNING", "PAUSED", "FAILED", "IDLE", "CANCELLED", "CANCELED",
];

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function leaseActor(input = {}) {
  return {
    userId: clean(input.userId, 200),
    memberId: clean(input.memberId, 200),
    accessEpoch: integer(input.accessEpoch, -1, -1),
  };
}

function sameLeaseActor(continuation, actor) {
  return clean(continuation.leaseUserId, 200) === actor.userId
    && clean(continuation.leaseMemberId, 200) === actor.memberId
    && integer(continuation.leaseAccessEpoch, -1, -1) === actor.accessEpoch;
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
function hashToken(token) {
  return createHash("sha256").update(String(token || "")).digest("hex");
}
function leaseMs(value) {
  return integer(value, DEFAULT_LEASE_MS, MIN_LEASE_MS, MAX_LEASE_MS);
}
function batchSize(value) {
  return integer(value, DEFAULT_BATCH_SIZE, 1, 100);
}
function effectiveDialogMode(state, fallback = "initial") {
  const scanMode = clean(state?.scanMode, 40)?.toLowerCase();
  if (scanMode === "incremental") return "incremental";
  if (scanMode === "initial" || scanMode === "full") {
    return state?.initialScanComplete === true ? "incremental" : "initial";
  }
  return state?.initialScanComplete === true
    ? "incremental"
    : clean(fallback, 40)?.toLowerCase() === "incremental" ? "incremental" : "initial";
}
function isTerminalDialogAbsence(value) {
  return isTerminalDialogOutcome(value);
}

// A 404, stale address or free-form error is not proof of permanent closure.
// Keep the retry budget on the frozen dialog, across devices and lease changes.
function terminalReason(value) {
  if (value.unavailable !== true || !Number.isSafeInteger(value.localMessageCount) || value.localMessageCount < 0 || value.retryable !== false || ![200, 400, 403, 404, 410, 422].includes(value.status)) return null;
  return /^DIALOG_UNAVAILABLE_(FAN_DELETED|FAN_BLOCKED|ACCESS_CLOSED)$/.exec(value.code)?.[1] || null;
}
function retryReady(generation, now) {
  return [
    { dialogRetryState: { equals: require("@prisma/client").Prisma.DbNull } },
    { dialogRetryState: { path: ["generation"], not: generation } },
    { dialogRetryState: { path: ["nextAtMs"], lte: now.getTime() } },
  ];
}

function compactResult(raw) {
  const value = object(raw);
  return {
    dialogId: clean(value.dialogId, 180),
    ok: value.ok === true,
    retryable: value.retryable !== false,
    pages: integer(value.pages, 0, 0, 100_000),
    messages: integer(value.messages, 0, 0, 100_000_000),
    received: integer(value.received, 0, 0, 100_000_000),
    inserted: integer(value.inserted, 0, 0, 100_000_000),
    updated: integer(value.updated, 0, 0, 100_000_000),
    duplicates: integer(value.duplicates, 0, 0, 100_000_000),
    skippedHistory: integer(value.skippedHistory, 0, 0, 100_000_000),
    usageEpoch: clean(value.usageEpoch, 200),
    usageRevision: clean(value.usageRevision, 20),
    usageDialogId: clean(value.usageDialogId, 180),
    localMessageCount: value.localMessageCount == null
      ? null
      : integer(value.localMessageCount, 0, 0, 100_000_000),
    newestMessageId: clean(value.newestMessageId, 240),
    newestMessageAt: dateOrNull(value.newestMessageAt),
    error: clean(value.error, 2_000),
    code: clean(value.code, 120),
    status: value.status == null ? null : integer(value.status, 0, 0, 599),
    terminal: terminalReason(value),
    unavailable: isTerminalDialogAbsence(value),
    reusedLocal: value.reusedLocal === true,
  };
}
function compactBatchProgress(raw, previous = {}) {
  const value = object(raw);
  const before = object(previous);
  const total = integer(value.total ?? before.total, 0, 0, 100);
  const current = integer(value.current ?? before.current, 0, 0, total || 100);
  const stage = clean(value.stage, 40) || clean(before.stage, 40) || "scanning";
  const messages = integer(value.messages ?? before.messages, 0, 0, 100_000_000);
  const receivedSource = value.received ?? before.received;
  const insertedSource = value.inserted ?? before.inserted;
  return {
    current,
    total,
    completed: integer(value.completed ?? before.completed, 0, 0, total || 100),
    failed: integer(value.failed ?? before.failed, 0, 0, total || 100),
    replanned: integer(value.replanned ?? before.replanned, 0, 0, total || 100),
    skipped: integer(value.skipped ?? before.skipped, 0, 0, total || 100),
    dialogId: clean(value.dialogId, 180),
    fanId: clean(value.fanId, 180),
    stage,
    pages: integer(value.pages ?? before.pages, 0, 0, 100_000),
    messages,
    received: receivedSource == null ? messages : integer(receivedSource, 0, 0, 100_000_000),
    inserted: insertedSource == null ? messages : integer(insertedSource, 0, 0, 100_000_000),
    updated: integer(value.updated ?? before.updated, 0, 0, 100_000_000),
    duplicates: integer(value.duplicates ?? before.duplicates, 0, 0, 100_000_000),
    skippedHistory: integer(value.skippedHistory ?? before.skippedHistory, 0, 0, 100_000_000),
    media: integer(value.media ?? before.media, 0, 0, 100_000_000),
    lastError: clean(value.lastError, 2_000),
    message: clean(value.message, 500) || `Dialog batch ${stage} · ${current}/${total}`,
    updatedAt: new Date().toISOString(),
  };
}

async function assertAllowedCreators(db, agencyId, creatorIds) {
  const ids = [...new Set(list(creatorIds).map((value) => clean(value, 160)).filter(Boolean))].slice(0, 1_000);
  if (!agencyId || ids.length === 0) return [];
  const rows = await db.creatorAccount.findMany({
    where: { agencyId, id: { in: ids }, deletedAt: null },
    select: { id: true },
    take: ids.length,
  });
  return rows.map((row) => row.id);
}

async function lockDialogHistoryBatchClaimsTx(db, agencyId) {
  // Serialise the short claim transaction across every backend instance for an
  // agency. The unique index remains the final safety fence, while this lock
  // prevents normal concurrent polling from surfacing an expected P2002 in
  // Prisma logs. Test doubles without raw-query support remain usable.
  await lockDbAdvisoryXact({ db, key: `dialog_history_batch_claim:${agencyId}` });
}

async function recoverExpiredDialogHistoryBatchesTx(db, input = {}) {
  const agencyId = clean(input.agencyId, 160);
  const creatorIds = [...new Set(list(input.creatorIds).map((value) => clean(value, 160)).filter(Boolean))].slice(0, 1_000);
  if (!agencyId) return { recovered: 0, dialogCount: 0 };
  const now = await dbAuthorityNow({ db: db, fallbackNow: input.now instanceof Date ? input.now : new Date() });
  const runs = await db.dialogScanRun.findMany({
    where: {
      agencyId,
      dialogId: DIALOG_HISTORY_BATCH_DIALOG_ID,
      status: { in: ACTIVE_BATCH_STATUSES },
      ...(creatorIds.length ? { creatorId: { in: creatorIds } } : {}),
    },
    orderBy: { updatedAt: "asc" },
    take: 1_000,
  });
  let recovered = 0;
  let dialogCount = 0;
  for (const run of runs) {
    const continuation = object(run.continuation);
    const expiresAt = dateOrNull(continuation.leaseUntil);
    // A RUNNING/QUEUED synthetic batch without a valid lease can never be
    // renewed or released by a Desktop. Treat it exactly like an expired lease
    // instead of allowing it to block the creator forever.
    if (expiresAt && expiresAt.getTime() > now.getTime()) continue;
    const reset = await db.dialogScanState.updateMany({
      where: { agencyId, creatorId: run.creatorId, activeRunId: run.id },
      data: {
        status: "PLANNED",
        activeRunId: null,
        activeJobId: null,
        lastError: null,
      },
    });
    await db.dialogScanRun.update({
      where: { id: run.id },
      data: {
        status: "FAILED",
        completedAt: now,
        lastError: expiresAt
          ? "DIALOG_HISTORY_BATCH_LEASE_EXPIRED"
          : "DIALOG_HISTORY_BATCH_LEASE_MISSING",
        continuation: {
          ...continuation,
          leaseUntil: null,
          normalizedAt: now.toISOString(),
        },
        progress: {
          ...object(run.progress),
          expired: true,
          expiredAt: now.toISOString(),
          releasedDialogs: reset.count,
        },
      },
    });
    recovered += 1;
    dialogCount += reset.count;
  }
  return { recovered, dialogCount };
}

async function normalizeOrphanedDialogHistoryBatchesTx(db, input = {}) {
  const agencyId = clean(input.agencyId, 160);
  const creatorIds = [...new Set(list(input.creatorIds).map((value) => clean(value, 160)).filter(Boolean))].slice(0, 1_000);
  if (!agencyId) return { normalized: 0, dialogCount: 0 };
  const now = await dbAuthorityNow({ db: db, fallbackNow: input.now instanceof Date ? input.now : new Date() });
  const runs = await db.dialogScanRun.findMany({
    where: {
      agencyId,
      dialogId: DIALOG_HISTORY_BATCH_DIALOG_ID,
      status: { in: CLAIM_BLOCKING_BATCH_STATUSES },
      ...(creatorIds.length ? { creatorId: { in: creatorIds } } : {}),
    },
    orderBy: { updatedAt: "asc" },
    take: 1_000,
  });
  const latestDiscoveryByCreator = new Map();
  let normalized = 0;
  let dialogCount = 0;

  for (const run of runs) {
    let latestDiscovery = latestDiscoveryByCreator.get(run.creatorId);
    if (latestDiscovery === undefined) {
      latestDiscovery = await db.dialogScanRun.findFirst({
        where: { agencyId, creatorId: run.creatorId, dialogId: "__dialog_discovery__" },
        orderBy: { createdAt: "desc" },
      });
      latestDiscoveryByCreator.set(run.creatorId, latestDiscovery || null);
    }

    const ownedStates = await db.dialogScanState.findMany({
      where: { agencyId, creatorId: run.creatorId, activeRunId: run.id },
      take: 101,
    });
    const status = clean(run.status, 40).toUpperCase();
    const latestGeneration = integer(latestDiscovery?.generation, -1, -1);
    const runGeneration = integer(run.generation, -1, -1);
    const superseded = latestDiscovery
      && clean(latestDiscovery.status, 40).toUpperCase() === "COMPLETED"
      && latestGeneration >= 0
      && runGeneration !== latestGeneration;
    const ownsNoDialogs = ownedStates.length === 0;
    const pausedWithoutPausedDialogs = status === "PAUSED"
      && !ownedStates.some((state) => clean(state.status, 40).toUpperCase() === "PAUSED");

    if (!superseded && !ownsNoDialogs && !pausedWithoutPausedDialogs) continue;

    const reset = await db.dialogScanState.updateMany({
      where: { agencyId, creatorId: run.creatorId, activeRunId: run.id },
      data: {
        status: "PLANNED",
        activeRunId: null,
        activeJobId: null,
        lastError: null,
      },
    });
    const reason = superseded
      ? "DIALOG_HISTORY_BATCH_SUPERSEDED"
      : pausedWithoutPausedDialogs
        ? "DIALOG_HISTORY_BATCH_PAUSED_ORPHAN"
        : "DIALOG_HISTORY_BATCH_ORPHANED";
    await db.dialogScanRun.update({
      where: { id: run.id },
      data: {
        status: "CANCELLED",
        completedAt: now,
        pausedAt: null,
        lastError: reason,
        continuation: {
          ...object(run.continuation),
          leaseUntil: null,
          normalizedAt: now.toISOString(),
          normalizedReason: reason,
        },
        progress: {
          ...object(run.progress),
          normalized: true,
          normalizedAt: now.toISOString(),
          normalizedReason: reason,
          releasedDialogs: reset.count,
        },
      },
    });
    normalized += 1;
    dialogCount += reset.count;
  }

  return { normalized, dialogCount };
}

async function reclaimOwnedDialogHistoryBatchTx(db, input = {}) {
  const agencyId = clean(input.agencyId, 160);
  const deviceId = clean(input.deviceId, 200);
  const actor = leaseActor(input);
  const creatorIds = [...new Set(list(input.creatorIds).map((value) => clean(value, 160)).filter(Boolean))].slice(0, 1_000);
  if (!agencyId || !deviceId || !creatorIds.length) return null;

  const runs = await db.dialogScanRun.findMany({
    where: {
      agencyId,
      creatorId: { in: creatorIds },
      dialogId: DIALOG_HISTORY_BATCH_DIALOG_ID,
      status: { in: ACTIVE_BATCH_STATUSES },
    },
    orderBy: { updatedAt: "asc" },
    take: creatorIds.length,
  });

  for (let run of runs) {
    let continuation = object(run.continuation);
    if (clean(continuation.claimedByDeviceId, 200) !== deviceId) continue;
    if (!sameLeaseActor(continuation, actor)) continue;
    await assertExecutionAccessFence({ db, agencyId, creatorId: run.creatorId, ...actor, lock: true });
    await lockBatchRow(db, agencyId, run.id);
    run = await db.dialogScanRun.findFirst({ where: { id: run.id, agencyId, status: { in: ACTIVE_BATCH_STATUSES } } });
    if (!run) continue;
    continuation = object(run.continuation);
    if (clean(continuation.claimedByDeviceId, 200) !== deviceId || !sameLeaseActor(continuation, actor)) continue;
    const leaseUntil = dateOrNull(continuation.leaseUntil);
    if (!leaseUntil || leaseUntil <= await dbAuthorityNow({ db, fallbackNow: new Date() })) continue;

    const ownedStates = await db.dialogScanState.findMany({
      where: { agencyId, creatorId: run.creatorId, activeRunId: run.id },
      take: 100,
    });
    if (!ownedStates.length) continue;

    const stateByDialogId = new Map(ownedStates.map((state) => [clean(state.dialogId, 180), state]));
    const priorItems = list(continuation.dialogs).map((value) => object(value));
    const orderedDialogIds = [];
    for (const item of priorItems) {
      const dialogId = clean(item.dialogId, 180);
      if (dialogId && stateByDialogId.has(dialogId) && !orderedDialogIds.includes(dialogId)) orderedDialogIds.push(dialogId);
    }
    for (const state of ownedStates) {
      const dialogId = clean(state.dialogId, 180);
      if (dialogId && !orderedDialogIds.includes(dialogId)) orderedDialogIds.push(dialogId);
    }

    const priorByDialogId = new Map(priorItems.map((item) => [clean(item.dialogId, 180), item]));
    const dialogs = orderedDialogIds.map((dialogId) => {
      const state = stateByDialogId.get(dialogId);
      const prior = priorByDialogId.get(dialogId) || {};
      return {
        dialogId,
        fanId: clean(state?.fanId ?? prior.fanId, 180) || dialogId,
        mode: effectiveDialogMode(state, prior.mode),
      };
    });
    if (!dialogs.length) continue;

    const token = randomBytes(32).toString("base64url");
    const now = await dbAuthorityNow({ db: db, fallbackNow: new Date() });
    if (leaseUntil <= now) continue;
    batchLeaseDeadlines.set(db, leaseUntil);
    const expiresAt = new Date(now.getTime() + leaseMs(input.leaseMs));
    const leaseRevision = integer(continuation.leaseRevision, 1, 1) + 1;
    const nextContinuation = {
      ...continuation,
      claimedByDeviceId: deviceId,
      leaseUserId: actor.userId,
      leaseMemberId: actor.memberId,
      leaseAccessEpoch: actor.accessEpoch,
      leaseTokenHash: hashToken(token),
      leaseRevision,
      leaseUntil: expiresAt.toISOString(),
      dialogs,
      reattachedAt: now.toISOString(),
    };

    await db.dialogScanState.updateMany({
      where: { agencyId, creatorId: run.creatorId, activeRunId: run.id },
      data: { status: "RUNNING", activeJobId: null, lastError: null },
    });
    const updatedRun = await db.dialogScanRun.update({
      where: { id: run.id },
      data: {
        status: "RUNNING",
        continuation: nextContinuation,
        lastWorkerDeviceId: deviceId,
        lastError: null,
      },
    });

    return {
      id: updatedRun.id,
      creatorId: updatedRun.creatorId,
      generation: integer(updatedRun.generation, 0),
      mode: dialogs[0]?.mode || "initial",
      forceChildFull: nextContinuation.forceChildFull === true,
      dialogs,
      leaseToken: token,
      leaseRevision,
      leaseUntil: expiresAt.toISOString(),
    };
  }

  return null;
}

async function claimDialogHistoryBatchTx(db, input) {
  const agencyId = clean(input.agencyId, 160);
  const deviceId = clean(input.deviceId, 200);
  const actor = leaseActor(input);
  if (!agencyId || !deviceId || !actor.userId || !actor.memberId || actor.accessEpoch < 0) {
    const error = new Error("agencyId, deviceId and current access actor are required");
    error.code = "DIALOG_BATCH_ACCESS_FENCE_MISSING";
    error.status = 400;
    throw error;
  }
  const control = await db.moduleSetting.findUnique({
    where: { agencyId_moduleKey: { agencyId, moduleKey: "dialog_intelligence" } },
    select: { enabled: true },
  });
  if (control?.enabled === false) return { ok: true, batch: null, reason: "module_disabled" };
  const allowedCreatorIds = await assertAllowedCreators(db, agencyId, input.creatorIds);
  if (!allowedCreatorIds.length) return { ok: true, batch: null, reason: "no_ready_creators" };
  if (allowedCreatorIds.length !== [...new Set(list(input.creatorIds).map((value) => clean(value, 160)).filter(Boolean))].length) {
    const error = new Error("Requested creator set contains an unavailable creator");
    error.code = "CREATOR_ACCESS_FORBIDDEN";
    error.status = 403;
    throw error;
  }
  for (const creatorId of allowedCreatorIds) {
    await assertExecutionAccessFence({ db, agencyId, creatorId, ...actor, lock: true });
  }

  await lockDialogHistoryBatchClaimsTx(db, agencyId);
  // The final discovery page may be committed even when the Desktop loses the
  // separate completion response. Finalize that durable boundary here too, so
  // the batch worker does not depend on someone opening the Vault status UI.
  for (const creatorId of allowedCreatorIds) {
    await finalizeCommittedDialogDiscoveryTx(db, { agencyId, creatorId });
  }
  await recoverExpiredDialogHistoryBatchesTx(db, { agencyId, creatorIds: allowedCreatorIds });
  await normalizeOrphanedDialogHistoryBatchesTx(db, { agencyId, creatorIds: allowedCreatorIds });
  for (const creatorId of allowedCreatorIds) {
    await repairStrandedDialogHistoryStatesTx(db, { agencyId, creatorId });
  }

  // The lease token lives only in the Desktop process. If that process crashes
  // or restarts, the same stable deviceId must be able to reattach to its own
  // still-live batch instead of waiting for the full lease window to expire.
  const reclaimed = await reclaimOwnedDialogHistoryBatchTx(db, {
    agencyId,
    deviceId,
    creatorIds: allowedCreatorIds,
    userId: actor.userId,
    memberId: actor.memberId,
    accessEpoch: actor.accessEpoch,
    leaseMs: input.leaseMs,
  });
  if (reclaimed) return { ok: true, reason: "reclaimed", batch: reclaimed, settledCreators: [] };

  const blockingRuns = await db.dialogScanRun.findMany({
    where: {
      agencyId,
      creatorId: { in: allowedCreatorIds },
      dialogId: DIALOG_HISTORY_BATCH_DIALOG_ID,
      status: { in: CLAIM_BLOCKING_BATCH_STATUSES },
    },
    select: { creatorId: true },
    take: allowedCreatorIds.length,
  });
  const blockedCreatorIds = new Set(blockingRuns.map((run) => clean(run.creatorId, 160)).filter(Boolean));

  // Discovery writes PLANNED rows page-by-page, but they are not claimable until
  // the newest discovery generation is fully frozen. This prevents a second
  // Desktop from consuming a half-built list while another worker is still
  // enumerating dialogs.
  let first = null;
  let completedDiscovery = null;
  const eligibleAt = await dbAuthorityNow({ db, fallbackNow: new Date() });
  const controlledCreators = new Map();
  const settledCreators = [];
  for (const candidateCreatorId of allowedCreatorIds) {
    if (blockedCreatorIds.has(candidateCreatorId)) continue;
    const latestDiscovery = await db.dialogScanRun.findFirst({
      where: { agencyId, creatorId: candidateCreatorId, dialogId: "__dialog_discovery__" },
      orderBy: { createdAt: "desc" },
    });
    if (!latestDiscovery || clean(latestDiscovery.status, 40).toUpperCase() !== "COMPLETED") continue;
    const controlState = dialogHistoryControl(latestDiscovery).state;
    if (["PAUSED", "CANCELLED", "CANCELED"].includes(controlState)) {
      controlledCreators.set(candidateCreatorId, controlState);
      continue;
    }
    const candidate = await db.dialogScanState.findFirst({
      where: {
        agencyId,
        creatorId: candidateCreatorId,
        generation: integer(latestDiscovery.generation, 0),
        dialogId: { notIn: ["__dialog_discovery__", DIALOG_HISTORY_BATCH_DIALOG_ID] },
        status: "PLANNED",
        OR: retryReady(integer(latestDiscovery.generation, 0), eligibleAt),
      },
      orderBy: [{ updatedAt: "asc" }, { dialogId: "asc" }],
    });
    if (!candidate) {
      const unsettled = await db.dialogScanState.findFirst({
        where: {
          agencyId,
          creatorId: candidateCreatorId,
          generation: integer(latestDiscovery.generation, 0),
          dialogId: { notIn: ["__dialog_discovery__", DIALOG_HISTORY_BATCH_DIALOG_ID] },
          status: { in: UNSETTLED_DIALOG_HISTORY_STATUSES },
        },
        select: { id: true, status: true },
      });
      if (!unsettled) {
        // DialogScanState is mutable across generations. A newer discovery can
        // move every row after the state query and make the old generation look
        // empty. Re-read the authoritative head before telling Desktop that WS
        // coverage is settled, and re-check manual pause/cancel controls too.
        const latestAfterStateCheck = await db.dialogScanRun.findFirst({
          where: { agencyId, creatorId: candidateCreatorId, dialogId: "__dialog_discovery__" },
          orderBy: { createdAt: "desc" },
          select: { id: true, generation: true, status: true, continuation: true, completedAt: true, updatedAt: true, createdAt: true },
        });
        const latestAfterControl = dialogHistoryControl(latestAfterStateCheck).state;
        if (!latestAfterStateCheck
          || latestAfterStateCheck.id !== latestDiscovery.id
          || integer(latestAfterStateCheck.generation, -1) !== integer(latestDiscovery.generation, 0)
          || clean(latestAfterStateCheck.status, 40).toUpperCase() !== "COMPLETED"
          || ["PAUSED", "CANCELLED", "CANCELED"].includes(latestAfterControl)) {
          if (["PAUSED", "CANCELLED", "CANCELED"].includes(latestAfterControl)) {
            controlledCreators.set(candidateCreatorId, latestAfterControl);
          }
          continue;
        }
        const settledAt = dateOrNull(latestAfterStateCheck.completedAt || latestAfterStateCheck.updatedAt || latestAfterStateCheck.createdAt);
        settledCreators.push({
          creatorId: candidateCreatorId,
          generation: integer(latestAfterStateCheck.generation, 0),
          settledAt: settledAt ? settledAt.toISOString() : null,
        });
      }
      continue;
    }
    if (!first) {
      first = candidate;
      completedDiscovery = latestDiscovery;
    }
  }
  if (!first || !completedDiscovery) {
    return {
      ok: true,
      batch: null,
      settledCreators,
      reason: blockedCreatorIds.size
        ? "creator_batch_already_active"
        : [...controlledCreators.values()].includes("PAUSED")
          ? "dialog_history_paused"
          : ([...controlledCreators.values()].includes("CANCELLED") || [...controlledCreators.values()].includes("CANCELED"))
            ? "dialog_history_cancelled"
            : "no_frozen_dialog_batch_ready",
    };
  }

  const creatorId = first.creatorId;
  const generation = integer(completedDiscovery.generation, integer(first.generation, 0));
  // A queued 268 discovery may predate persistence of forceChildFull.
  let forceChildFull = completedDiscovery.continuation?.forceChildFull;
  if (forceChildFull === undefined && completedDiscovery.jobId && db.jobInstance?.findUnique) {
    const owner = await db.jobInstance.findUnique({ where: { id: completedDiscovery.jobId }, select: { params:true } });
    forceChildFull = owner?.params?.forceChildFull === true;
  }
  forceChildFull = forceChildFull === true;
  const wanted = batchSize(input.batchSize);
  const candidates = await db.dialogScanState.findMany({
    where: {
      agencyId,
      creatorId,
      generation,
      dialogId: { notIn: ["__dialog_discovery__", DIALOG_HISTORY_BATCH_DIALOG_ID] },
      status: "PLANNED",
      OR: retryReady(generation, eligibleAt),
    },
    orderBy: [{ updatedAt: "asc" }, { dialogId: "asc" }],
    take: wanted * 3,
  });
  if (!candidates.length) return { ok: true, batch: null, reason: "plan_generation_drained" };

  const token = randomBytes(32).toString("base64url");
  const now = await dbAuthorityNow({ db: db, fallbackNow: new Date() });
  const expiresAt = new Date(now.getTime() + leaseMs(input.leaseMs));
  const run = await db.dialogScanRun.create({
    data: {
      agencyId,
      creatorId,
      dialogId: DIALOG_HISTORY_BATCH_DIALOG_ID,
      fanId: null,
      mode: "dialog_history_batch",
      source: "dialog_history_batch_claim",
      status: "RUNNING",
      generation,
      continuation: {
        kind: "dialog_history_batch",
        claimedByDeviceId: deviceId,
        leaseUserId: actor.userId,
        leaseMemberId: actor.memberId,
        leaseAccessEpoch: actor.accessEpoch,
        leaseTokenHash: hashToken(token),
        leaseRevision: 1,
        leaseUntil: expiresAt.toISOString(),
        mode: effectiveDialogMode(first),
        dialogs: [],
      },
      progress: { current: 0, total: 0, completed: 0, failed: 0, message: "Dialog batch claimed" },
      startedAt: now,
      createdByDeviceId: deviceId,
      lastWorkerDeviceId: deviceId,
    },
  });

  const claimed = [];
  for (const state of candidates) {
    if (claimed.length >= wanted) break;
    const itemMode = effectiveDialogMode(state);
    const updated = await db.dialogScanState.updateMany({
      where: { id: state.id, status: "PLANNED" },
      data: {
        status: "RUNNING",
        scanMode: itemMode,
        activeRunId: run.id,
        activeJobId: null,
        lastError: null,
      },
    });
    if (updated.count === 1) {
      claimed.push({
        dialogId: state.dialogId,
        fanId: state.fanId || state.dialogId,
        mode: itemMode,
      });
    }
  }

  if (!claimed.length) {
    await db.dialogScanRun.delete({ where: { id: run.id } });
    return { ok: true, batch: null, reason: "claim_race_lost" };
  }

  const continuation = {
    kind: "dialog_history_batch",
    claimedByDeviceId: deviceId,
    leaseUserId: actor.userId,
    leaseMemberId: actor.memberId,
    leaseAccessEpoch: actor.accessEpoch,
    leaseTokenHash: hashToken(token),
    leaseRevision: 1,
    leaseUntil: expiresAt.toISOString(),
    mode: claimed[0]?.mode || "initial",
    forceChildFull,
    dialogs: claimed,
  };
  const updatedRun = await db.dialogScanRun.update({
    where: { id: run.id },
    data: {
      continuation,
      progress: {
        current: 0,
        total: claimed.length,
        completed: 0,
        failed: 0,
        message: `Dialog batch claimed · ${claimed.length} dialogs`,
      },
    },
  });

  return {
    ok: true,
    reason: "claimed",
    settledCreators,
    batch: {
      id: updatedRun.id,
      creatorId,
      generation,
      mode: claimed[0]?.mode || "initial",
      forceChildFull,
      dialogs: claimed,
      leaseToken: token,
      leaseRevision: 1,
      leaseUntil: expiresAt.toISOString(),
    },
  };
}

async function claimDialogHistoryBatch(input) {
  try {
    return await runBatchCommit((tx) => claimDialogHistoryBatchTx(tx, input), BATCH_TRANSACTION_OPTIONS);
  } catch (error) {
    // A rolling deploy can briefly overlap an older instance that does not yet
    // take the advisory lock. The partial unique index still chooses one
    // winner; the loser is an idle claim response, not a failed scan.
    if (error?.code === "P2002") {
      return { ok: true, batch: null, reason: "creator_batch_already_active" };
    }
    throw error;
  }
}


const batchLeaseDeadlines = new WeakMap();
function expiredBatchLease() {
  return Object.assign(new Error("Dialog history batch lease expired before commit"), { code: "DIALOG_BATCH_LEASE_EXPIRED", status: 409 });
}
async function runBatchCommit(work, options) {
  return runDbTransaction(prisma, async tx => {
    try {
      const result = await work(tx);
      const deadline = batchLeaseDeadlines.get(tx);
      if (deadline && await dbAuthorityNow({ db: tx, fallbackNow: new Date() }) >= deadline) throw expiredBatchLease();
      return result;
    } finally { batchLeaseDeadlines.delete(tx); }
  }, options);
}
async function lockBatchRow(db, agencyId, id) {
  if (typeof db.$queryRawUnsafe === "function") {
    await db.$queryRawUnsafe('SELECT "id" FROM "DialogScanRun" WHERE "agencyId"=$1 AND "id"=$2 FOR UPDATE', agencyId, id);
  }
}

async function requireBatchLeaseTx(db, input, options = {}) {
  const agencyId = clean(input.agencyId, 160);
  const deviceId = clean(input.deviceId, 200);
  const batchId = clean(input.batchId, 160);
  const token = clean(input.leaseToken, 500);
  if (!agencyId || !deviceId || !batchId || !token) {
    const error = new Error("Batch lease scope is incomplete");
    error.code = "DIALOG_BATCH_LEASE_INVALID";
    error.status = 400;
    throw error;
  }
  let run = await db.dialogScanRun.findFirst({
    where: { id: batchId, agencyId, dialogId: DIALOG_HISTORY_BATCH_DIALOG_ID },
  });
  if (!run) {
    const error = new Error("Dialog history batch not found");
    error.code = "DIALOG_BATCH_NOT_FOUND";
    error.status = 404;
    throw error;
  }
  const actor = leaseActor(input);
  await assertExecutionAccessFence({ db, agencyId, creatorId: run.creatorId, ...actor, lock: true });
  await lockBatchRow(db, agencyId, batchId);
  const current = await db.dialogScanRun.findFirst({ where: { id: batchId, agencyId, creatorId: run.creatorId, dialogId: DIALOG_HISTORY_BATCH_DIALOG_ID } });
  if (!current) throw Object.assign(new Error("Dialog batch changed before lease admission"), { code: "DIALOG_BATCH_LEASE_STALE", status: 409 });
  run = current;
  const continuation = object(run.continuation);
  if (!actor.userId || !actor.memberId || actor.accessEpoch < 0 || !sameLeaseActor(continuation, actor)) {
    const error = new Error("Dialog history batch access actor is stale");
    error.code = "EXECUTION_ACCESS_EPOCH_STALE";
    error.status = 409;
    throw error;
  }
  if (clean(continuation.claimedByDeviceId, 200) !== deviceId) {
    const error = new Error("Dialog history batch is claimed by another device");
    error.code = "DIALOG_BATCH_CLAIMED_BY_OTHER";
    error.status = 409;
    throw error;
  }
  if (clean(continuation.leaseTokenHash, 128) !== hashToken(token)) {
    const error = new Error("Dialog history batch lease token is stale");
    error.code = "DIALOG_BATCH_LEASE_STALE";
    error.status = 409;
    throw error;
  }
  const status = clean(run.status, 40).toUpperCase();
  if (!ACTIVE_BATCH_STATUSES.includes(status)) {
    if (!(options.allowCompleted === true && status === "COMPLETED")) {
      const error = new Error("Dialog history batch is no longer active");
      error.code = "DIALOG_BATCH_NOT_ACTIVE";
      error.status = 409;
      throw error;
    }
    return { run, continuation };
  }
  const expiresAt = dateOrNull(continuation.leaseUntil);
  const authorityNow = await dbAuthorityNow({ db, fallbackNow: new Date() });
  if (!expiresAt || expiresAt <= authorityNow) {
    const error = new Error("Dialog history batch lease expired");
    error.code = "DIALOG_BATCH_LEASE_EXPIRED";
    error.status = 409;
    throw error;
  }
  batchLeaseDeadlines.set(db, expiresAt);
  return { run, continuation, authorityNow };
}

async function renewDialogHistoryBatchTx(tx, input) {
  const { run, continuation } = await requireBatchLeaseTx(tx, input);
  const now = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
  const expiresAt = new Date(now.getTime() + leaseMs(input.leaseMs));
  const next = {
    ...continuation,
    leaseUntil: expiresAt.toISOString(),
    leaseRevision: integer(continuation.leaseRevision, 1, 1) + 1,
  };
  await tx.dialogScanRun.update({
    where: { id: run.id },
    data: { continuation: next, lastWorkerDeviceId: clean(input.deviceId, 200) },
  });
  return { ok: true, batchId: run.id, leaseRevision: next.leaseRevision, leaseUntil: expiresAt.toISOString() };
}

async function renewDialogHistoryBatch(input) {
  return runBatchCommit((tx) => renewDialogHistoryBatchTx(tx, input), BATCH_TRANSACTION_OPTIONS);
}

async function progressDialogHistoryBatchTx(tx, input) {
  const { run, continuation } = await requireBatchLeaseTx(tx, input);
  const now = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
  const expiresAt = new Date(now.getTime() + leaseMs(input.leaseMs));
  const nextContinuation = {
    ...continuation,
    leaseUntil: expiresAt.toISOString(),
  };
  const progress = compactBatchProgress(input.progress, run.progress);
  await tx.dialogScanRun.update({
    where: { id: run.id },
    data: {
      continuation: nextContinuation,
      progress,
      lastWorkerDeviceId: clean(input.deviceId, 200),
    },
  });
  return {
    ok: true,
    batchId: run.id,
    leaseUntil: expiresAt.toISOString(),
    progress,
  };
}

async function progressDialogHistoryBatch(input) {
  return runBatchCommit((tx) => progressDialogHistoryBatchTx(tx, input), BATCH_TRANSACTION_OPTIONS);
}

async function completeDialogHistoryBatchTx(tx, input) {
  const { run, continuation } = await requireBatchLeaseTx(tx, input, { allowCompleted: true });
    if (clean(run.status, 40).toUpperCase() === "COMPLETED") {
      return { ok: true, ...object(continuation.completedSummary), replayed: true };
    }
    const claimedItems = list(continuation.dialogs)
      .map((item) => object(item))
      .map((item) => ({
        dialogId: clean(item.dialogId, 180),
        fanId: clean(item.fanId, 180),
        mode: clean(item.mode, 40)?.toLowerCase() === "incremental" ? "incremental" : "initial",
      }))
      .filter((item) => item.dialogId);
    const claimedDialogs = claimedItems.map((item) => item.dialogId);
    const claimedModeByDialogId = new Map(claimedItems.map((item) => [item.dialogId, item.mode]));
    const results = new Map(
      list(input.results)
        .slice(0, 100)
        .map(compactResult)
        .filter((item) => item.dialogId)
        .map((item) => [item.dialogId, item]),
    );
    const now = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
    let completed = 0;
    let replanned = 0;
    let failed = 0;
    let unavailable = 0;
    let pages = 0;
    let messages = 0;
    let received = 0;
    let inserted = 0;
    let updated = 0;
    let duplicates = 0;
    let skippedHistory = 0;

    const prior = new Map((await tx.dialogScanState.findMany({
      where: { agencyId: run.agencyId, creatorId: run.creatorId, activeRunId: run.id, dialogId: { in: claimedDialogs } },
      select: { dialogId: true, dialogRetryState: true },
    })).map(row => [row.dialogId, row.dialogRetryState]));
    const expectedSources = [];
    for (const dialogId of claimedDialogs) {
      const result = results.get(dialogId) || {
        dialogId,
        ok: false,
        retryable: true,
        pages: 0,
        messages: 0,
        received: 0,
        inserted: 0,
        updated: 0,
        duplicates: 0,
        skippedHistory: 0,
        localMessageCount: null,
        error: "DIALOG_BATCH_RESULT_MISSING",
      };
      pages += result.pages;
      messages += result.messages;
      received += result.received;
      inserted += result.inserted;
      updated += result.updated;
      duplicates += result.duplicates;
      skippedHistory += result.skippedHistory;
      if (result.ok) {
        completed += 1;
        const itemMode = claimedModeByDialogId.get(dialogId)
          || (String(run.mode).startsWith("incremental") ? "incremental" : "initial");
        const completedState = await tx.dialogScanState.updateMany({
          where: { agencyId: run.agencyId, creatorId: run.creatorId, dialogId, activeRunId: run.id },
          data: {
            status: "READY",
            dialogRetryState: { generation: run.generation, attempts: 0, nextAtMs: 0 },
            ...(itemMode === "initial"
              ? { initialScanComplete: true, lastFullScanAt: now }
              : { lastIncrementalScanAt: now }),
            pagesProcessed: { increment: result.pages },
            // New desktop builds report the authoritative local SQLite count.
            // Keep the increment fallback only for rolling-deploy compatibility
            // with an older client that does not send localMessageCount yet.
            messagesProcessed: result.localMessageCount == null
              ? { increment: result.messages }
              : result.localMessageCount,
            newestMessageId: result.newestMessageId || undefined,
            newestMessageAt: result.newestMessageAt || undefined,
            confirmedWatermarkMessageId: result.newestMessageId || undefined,
            confirmedWatermarkAt: result.newestMessageAt || undefined,
            forwardCursor: itemMode === "incremental" && result.newestMessageId
              ? result.newestMessageId
              : undefined,
            incrementalGapOpen: itemMode === "incremental" ? false : undefined,
            activeRunId: null,
            activeJobId: null,
            lastError: null,
          },
        });
        if (completedState.count === 1) {
          expectedSources.push({dialogId, fanId: claimedItems.find(item => item.dialogId === dialogId)?.fanId,
            generation: run.generation, forceFull: continuation.forceChildFull === true,
            usageEpoch: result.usageEpoch, usageRevision: result.usageRevision, usageDialogId: result.usageDialogId});
        }
      } else {
        const previous = prior.get(dialogId);
        const attempts = (previous?.generation === run.generation ? integer(previous.attempts, 0, 0, 3) : 0) + 1;
        const terminal = result.terminal;
        const retryable = result.retryable !== false || result.unavailable || result.status === 429
          || result.status === 0 || result.status >= 500 || result.status === 408;
        const delay = retryable && !terminal ? [30000, 120000][attempts - 1] : 0;
        const status = terminal ? "UNAVAILABLE" : delay ? "PLANNED" : "FAILED";
        const code = result.status ? "HTTP_" + result.status : "UNCONFIRMED";
        const lastError = terminal ? "DIALOG_TERMINAL:" + terminal
          : delay ? "DIALOG_TEMPORARY:" + code
          : retryable ? "DIALOG_TEMPORARY_EXHAUSTED:" + code : result.error || "Dialog batch item failed";
        const changed = await tx.dialogScanState.updateMany({
          where: { agencyId: run.agencyId, creatorId: run.creatorId, dialogId, activeRunId: run.id },
          data: {
            status, activeRunId: null, activeJobId: null, lastError,
            dialogRetryState: { generation: run.generation, attempts, terminal: terminal || null,
              ...(terminal ? { knownCount: result.localMessageCount, usageDialogId: result.usageDialogId || dialogId,
                usageEpoch: result.usageEpoch || null, usageRevision: result.usageRevision || null } : {}),
              nextAtMs: delay ? now.getTime() + delay : 0 },
          },
        });
        if (terminal) {
          unavailable += 1;
          if (changed.count === 1 && result.localMessageCount > 0) {
            expectedSources.push({dialogId, fanId: claimedItems.find(item => item.dialogId === dialogId)?.fanId,
              generation: run.generation, forceFull: false, usageEpoch: result.usageEpoch,
              usageRevision: result.usageRevision, usageDialogId: result.usageDialogId});
          }
        } else if (delay) replanned += 1;
        else failed += 1;
      }
    }

    await require("./media-coverage-service").expectUsageSources(tx, run, expectedSources);
    const summary = {
      batchId: run.id,
      total: claimedDialogs.length,
      completed,
      replanned,
      failed,
      unavailable,
      pages,
      messages,
      received,
      inserted,
      updated,
      duplicates,
      skippedHistory,
      completedAt: now.toISOString(),
      localStorage: true,
    };
    await tx.dialogScanRun.update({
      where: { id: run.id },
      data: {
        status: "COMPLETED",
        completedAt: now,
        progress: {
          current: claimedDialogs.length,
          total: claimedDialogs.length,
          completed,
          replanned,
          failed,
          skipped: unavailable,
          pages,
          messages,
          received,
          inserted,
          updated,
          duplicates,
          skippedHistory,
          message: `Dialog batch complete · ${completed} completed · ${unavailable} unavailable`,
        },
        pagesProcessed: pages,
        messagesProcessed: messages,
        continuation: { ...continuation, completedSummary: summary, leaseUntil: null },
        lastWorkerDeviceId: clean(input.deviceId, 200),
        lastError: failed > 0 ? `${failed} dialog(s) failed` : null,
      },
    });
  return { ok: true, ...summary };
}

async function completeDialogHistoryBatch(input) {
  return runBatchCommit((tx) => completeDialogHistoryBatchTx(tx, input), BATCH_TRANSACTION_OPTIONS);
}


async function realtimeWatermarkFenceTx(db, { agencyId, creatorId, now = new Date() }) {
  const [baseline, latestDiscovery, observation] = await Promise.all([
    db.dialogScanRun.findFirst({
      where: {
        agencyId,
        creatorId,
        dialogId: "__dialog_discovery__",
        status: "COMPLETED",
      },
      orderBy: { completedAt: "desc" },
      select: { id: true, source: true, generation: true, status: true, continuation: true, completedAt: true, createdAt: true },
    }),
    db.dialogScanRun.findFirst({
      where: { agencyId, creatorId, dialogId: "__dialog_discovery__" },
      orderBy: { createdAt: "desc" },
      select: { id: true, source: true, generation: true, status: true, continuation: true, completedAt: true, createdAt: true },
    }),
    db.teamObservationState.findUnique({
      where: { agencyId_creatorId: { agencyId, creatorId } },
      select: { lastRealtimeEventAt: true },
    }),
  ]);
  const current = dateOrNull(now) || new Date();
  const realtimeCoveredAt = dateOrNull(observation?.lastRealtimeEventAt);
  if (!realtimeCoveredAt) {
    return {
      allowed: false,
      reason: "realtime_coverage_unknown",
      recoveryRunId: null,
      recoveryGeneration: null,
    };
  }
  if (realtimeCoveredAt.getTime() > current.getTime() + REALTIME_COVERAGE_CLOCK_SKEW_MS) {
    return {
      allowed: false,
      reason: "realtime_coverage_clock_skew",
      recoveryRunId: null,
      recoveryGeneration: null,
    };
  }
  if (current.getTime() - realtimeCoveredAt.getTime() >= REALTIME_COVERAGE_GAP_MS) {
    return {
      allowed: false,
      reason: "realtime_coverage_gap",
      recoveryRunId: null,
      recoveryGeneration: null,
    };
  }
  if (!baseline) {
    return {
      allowed: false,
      reason: "baseline_missing",
      recoveryRunId: null,
      recoveryGeneration: null,
    };
  }

  const latestStatus = clean(latestDiscovery?.status, 40)?.toUpperCase() || "";
  if (latestDiscovery && latestDiscovery.id !== baseline.id) {
    const recovery = clean(latestDiscovery.source, 80) === "offline_gap_recovery";
    return {
      allowed: false,
      reason: recovery
        ? `offline_recovery_${latestStatus.toLowerCase() || "newer_generation"}`
        : `dialog_discovery_${latestStatus.toLowerCase() || "newer_generation"}`,
      recoveryRunId: latestDiscovery.id,
      recoveryGeneration: integer(latestDiscovery.generation, 0),
    };
  }

  const authoritativeControl = dialogHistoryControl(latestDiscovery || baseline).state;
  if (["PAUSED", "CANCELLED", "CANCELED"].includes(authoritativeControl)) {
    return {
      allowed: false,
      reason: authoritativeControl === "PAUSED" ? "dialog_history_paused" : "dialog_history_cancelled",
      recoveryRunId: baseline.id,
      recoveryGeneration: integer(baseline.generation, 0),
    };
  }

  // Discovery completion freezes the cheap list of heads. The watermark becomes
  // contiguous only after every history row planned from that generation has
  // reached READY/UNAVAILABLE. This also fences explicit manual scans, not just
  // automatic long-offline recovery.
  const unfinished = await db.dialogScanState.findFirst({
    where: {
      agencyId,
      creatorId,
      generation: integer(baseline.generation, 0),
      dialogId: { notIn: ["__dialog_discovery__", DIALOG_HISTORY_BATCH_DIALOG_ID] },
      status: { in: UNSETTLED_DIALOG_HISTORY_STATUSES },
    },
    select: { id: true, dialogId: true, status: true },
  });
  const recovery = clean(baseline.source, 80) === "offline_gap_recovery";
  if (unfinished) {
    return {
      allowed: false,
      reason: recovery ? "offline_recovery_history_pending" : "dialog_discovery_history_pending",
      recoveryRunId: baseline.id,
      recoveryGeneration: integer(baseline.generation, 0),
    };
  }

  // DialogScanState rows are mutable and can be moved to a newer generation by
  // a concurrent discovery. Confirm the authoritative head again after the
  // state query so an old generation cannot look empty because it was replaced.
  const latestAfterStateCheck = await db.dialogScanRun.findFirst({
    where: { agencyId, creatorId, dialogId: "__dialog_discovery__" },
    orderBy: { createdAt: "desc" },
    select: { id: true, source: true, generation: true, status: true, continuation: true },
  });
  const latestAfterControl = dialogHistoryControl(latestAfterStateCheck).state;
  if (!latestAfterStateCheck
    || latestAfterStateCheck.id !== baseline.id
    || integer(latestAfterStateCheck.generation, -1) !== integer(baseline.generation, 0)
    || clean(latestAfterStateCheck.status, 40).toUpperCase() !== "COMPLETED"
    || ["PAUSED", "CANCELLED", "CANCELED"].includes(latestAfterControl)) {
    const recovery = clean(latestAfterStateCheck?.source, 80) === "offline_gap_recovery";
    const status = clean(latestAfterStateCheck?.status, 40)?.toUpperCase() || "NEWER_GENERATION";
    const reason = ["PAUSED", "CANCELLED", "CANCELED"].includes(latestAfterControl)
      ? (latestAfterControl === "PAUSED" ? "dialog_history_paused" : "dialog_history_cancelled")
      : recovery
        ? `offline_recovery_${status.toLowerCase()}`
        : `dialog_discovery_${status.toLowerCase()}`;
    return {
      allowed: false,
      reason,
      recoveryRunId: latestAfterStateCheck?.id || null,
      recoveryGeneration: latestAfterStateCheck ? integer(latestAfterStateCheck.generation, 0) : null,
    };
  }

  return {
    allowed: true,
    reason: recovery ? "offline_recovery_settled" : "continuous_coverage",
    recoveryRunId: recovery ? baseline.id : null,
    recoveryGeneration: recovery ? integer(baseline.generation, 0) : null,
  };
}

async function reconcileDialogLocalCountsTx(tx, input) {
  const agencyId = clean(input.agencyId, 160);
  const creatorId = clean(input.creatorId, 160);
  const allowed = await assertAllowedCreators(tx, agencyId, [creatorId]);
  if (!creatorId || !allowed.includes(creatorId)) {
    const error = new Error("Creator is unavailable for local dialog reconciliation");
    error.code = "CREATOR_NOT_FOUND";
    error.status = 404;
    throw error;
  }

  const source = clean(input.source, 40) === "runtime_ws" ? "runtime_ws" : "startup_reconcile";
  const watermarkFence = source === "runtime_ws"
    ? await realtimeWatermarkFenceTx(tx, { agencyId, creatorId })
    : { allowed: false, reason: "startup_reconcile", recoveryRunId: null, recoveryGeneration: null };

  const counts = new Map();
  for (const raw of list(input.entries).slice(0, 500)) {
    const entry = object(raw);
    const dialogId = clean(entry.dialogId, 180);
    if (!dialogId) continue;
    const newestMessageId = clean(entry.newestMessageId, 240);
    counts.set(dialogId, {
      dialogId,
      messages: integer(entry.messages, 0, 0, 100_000_000),
      newestMessageId,
      newestMessageAt: dateOrNull(entry.newestMessageAt),
      requestedWatermark: entry.confirmWatermark === true,
      confirmWatermark: entry.confirmWatermark === true
        && watermarkFence.allowed === true
        && Boolean(newestMessageId),
    });
  }
  const entries = [...counts.values()];
  if (!entries.length) {
    return {
      ok: true,
      creatorId,
      received: 0,
      updated: 0,
      watermarkConfirmationAllowed: watermarkFence.allowed === true,
      watermarkConfirmationReason: watermarkFence.reason,
      recoveryRunId: watermarkFence.recoveryRunId,
    };
  }

  if (source === "runtime_ws" && typeof tx.dialogScanState.createMany === "function") {
    // Create brand-new live dialogs only when the durable all-device coverage
    // fence accepts the WS head. During an offline recovery we leave missing
    // rows absent: discovery will either create/scan them or the pending local
    // watermark will retry after recovery settles. This avoids turning a
    // partially observed gap into an authoritative initial baseline.
    const trustedNewDialogs = entries.filter((entry) => entry.confirmWatermark === true);
    if (trustedNewDialogs.length > 0) {
      const now = new Date();
      await tx.dialogScanState.createMany({
        data: trustedNewDialogs.map((entry) => ({
          agencyId,
          creatorId,
          dialogId: entry.dialogId,
          fanId: entry.dialogId,
          initialScanComplete: true,
          status: "READY",
          generation: 0,
          scanMode: "incremental",
          newestMessageId: entry.newestMessageId,
          newestMessageAt: entry.newestMessageAt,
          confirmedWatermarkMessageId: entry.newestMessageId,
          confirmedWatermarkAt: entry.newestMessageAt,
          incrementalGapOpen: false,
          lastWsEventAt: entry.newestMessageAt || now,
          messagesProcessed: entry.messages,
        })),
        skipDuplicates: true,
      });
    }
  }

  const params = [agencyId, creatorId, source];
  const values = entries.map((entry, index) => {
    const base = 4 + index * 5;
    params.push(
      entry.dialogId,
      entry.messages,
      entry.newestMessageId,
      entry.newestMessageAt,
      entry.confirmWatermark,
    );
    return `($${base}::text, $${base + 1}::integer, $${base + 2}::text, $${base + 3}::timestamptz, $${base + 4}::boolean)`;
  });
  // Message timestamps have second-level precision in WS payloads, so two
  // consecutive messages can share newest_message_at. Compare their opaque IDs
  // as a tiebreaker and never let an older local database regress a confirmed
  // server watermark. OF message IDs are decimal; the lexical fallback keeps
  // tests and any future opaque identifiers deterministic.
  const markerIdIsGreaterThanConfirmed = `
    CASE
      WHEN local_count.newest_message_id ~ '^[0-9]+$'
       AND state."confirmedWatermarkMessageId" ~ '^[0-9]+$'
        THEN local_count.newest_message_id::numeric > state."confirmedWatermarkMessageId"::numeric
      ELSE local_count.newest_message_id > state."confirmedWatermarkMessageId"
    END
  `;
  const markerIdIsGreaterThanDiscovery = `
    CASE
      WHEN local_count.newest_message_id ~ '^[0-9]+$'
       AND state."newestMessageId" ~ '^[0-9]+$'
        THEN local_count.newest_message_id::numeric > state."newestMessageId"::numeric
      ELSE local_count.newest_message_id > state."newestMessageId"
    END
  `;
  const markerAdvancesConfirmed = `
    local_count.confirm_watermark = TRUE
    AND local_count.newest_message_id IS NOT NULL
    AND (
      state."confirmedWatermarkMessageId" IS NULL
      OR state."confirmedWatermarkMessageId" = local_count.newest_message_id
      OR (
        local_count.newest_message_at IS NOT NULL
        AND (
          state."confirmedWatermarkAt" IS NULL
          OR local_count.newest_message_at > state."confirmedWatermarkAt"
          OR (
            local_count.newest_message_at = state."confirmedWatermarkAt"
            AND (${markerIdIsGreaterThanConfirmed})
          )
        )
      )
      OR (
        local_count.newest_message_at IS NULL
        AND state."confirmedWatermarkAt" IS NULL
        AND (${markerIdIsGreaterThanConfirmed})
      )
    )
  `;

  const updated = await tx.$executeRawUnsafe(
    `
      UPDATE "DialogScanState" AS state
      SET "messagesProcessed" = local_count.messages,
          "confirmedWatermarkMessageId" = CASE
            WHEN (${markerAdvancesConfirmed})
              THEN local_count.newest_message_id
            ELSE state."confirmedWatermarkMessageId"
          END,
          "confirmedWatermarkAt" = CASE
            WHEN (${markerAdvancesConfirmed})
              THEN COALESCE(local_count.newest_message_at, state."confirmedWatermarkAt")
            ELSE state."confirmedWatermarkAt"
          END,
          "lastWsEventAt" = CASE
            WHEN $3::text = 'runtime_ws'
              THEN GREATEST(
                COALESCE(state."lastWsEventAt", '-infinity'::timestamptz),
                COALESCE(local_count.newest_message_at, NOW())
              )
            ELSE state."lastWsEventAt"
          END,
          "updatedAt" = NOW()
      FROM (VALUES ${values.join(", ")})
        AS local_count(dialog_id, messages, newest_message_id, newest_message_at, confirm_watermark)
      WHERE state."agencyId" = $1
        AND state."creatorId" = $2
        AND state."dialogId" = local_count.dialog_id
        AND (
          state."newestMessageId" IS NULL
          OR state."newestMessageId" = local_count.newest_message_id
          OR (
            local_count.newest_message_at IS NOT NULL
            AND (
              state."newestMessageAt" IS NULL
              OR local_count.newest_message_at > state."newestMessageAt"
              OR (
                local_count.newest_message_at = state."newestMessageAt"
                AND (${markerIdIsGreaterThanDiscovery})
              )
            )
          )
        )
    `,
    ...params,
  );

  return {
    ok: true,
    creatorId,
    received: entries.length,
    updated: integer(updated, 0, 0, entries.length),
    watermarkConfirmationAllowed: watermarkFence.allowed === true,
    watermarkConfirmationReason: watermarkFence.reason,
    recoveryRunId: watermarkFence.recoveryRunId,
    requestedWatermarks: entries.filter((entry) => entry.requestedWatermark).length,
    confirmedWatermarks: entries.filter((entry) => entry.confirmWatermark).length,
  };
}

async function reconcileDialogLocalCounts(input) {
  return runBatchCommit(
    (tx) => reconcileDialogLocalCountsTx(tx, input),
    BATCH_TRANSACTION_OPTIONS,
  );
}

async function releaseDialogHistoryBatchTx(tx, input) {
  const { run } = await requireBatchLeaseTx(tx, input);
    const now = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
    const reset = await tx.dialogScanState.updateMany({
      where: { agencyId: run.agencyId, creatorId: run.creatorId, activeRunId: run.id },
      data: { status: "PLANNED", activeRunId: null, activeJobId: null, lastError: null },
    });
    await tx.dialogScanRun.update({
      where: { id: run.id },
      data: {
        status: "CANCELLED",
        completedAt: now,
        lastWorkerDeviceId: clean(input.deviceId, 200),
        lastError: clean(input.reason, 2_000) || "Dialog batch released",
        progress: {
          ...object(run.progress),
          released: true,
          reason: clean(input.reason, 2_000),
          releasedDialogs: reset.count,
          releasedAt: now.toISOString(),
        },
      },
    });
  return { ok: true, batchId: run.id, released: reset.count };
}

async function releaseDialogHistoryBatch(input) {
  return runBatchCommit((tx) => releaseDialogHistoryBatchTx(tx, input), BATCH_TRANSACTION_OPTIONS);
}

module.exports = {
  DIALOG_HISTORY_BATCH_DIALOG_ID,
  DEFAULT_BATCH_SIZE,
  claimDialogHistoryBatchTx,
  claimDialogHistoryBatch,
  renewDialogHistoryBatchTx,
  renewDialogHistoryBatch,
  progressDialogHistoryBatchTx,
  progressDialogHistoryBatch,
  completeDialogHistoryBatchTx,
  completeDialogHistoryBatch,
  realtimeWatermarkFenceTx,
  reconcileDialogLocalCountsTx,
  reconcileDialogLocalCounts,
  releaseDialogHistoryBatchTx,
  releaseDialogHistoryBatch,
  recoverExpiredDialogHistoryBatchesTx,
  normalizeOrphanedDialogHistoryBatchesTx,
  reclaimOwnedDialogHistoryBatchTx,
};
