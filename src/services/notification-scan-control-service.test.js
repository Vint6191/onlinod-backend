"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { commitDatabaseFixture } = require("../../scripts/test-support/commit-database-fixture");

function cacheModule(path, exports) {
  require.cache[path] = { id: path, filename: path, loaded: true, exports };
}

const prismaPath = require.resolve("../prisma");
const schedulerPath = require.resolve("./job-scheduler");
const syncPath = require.resolve("./notification-sync-state-service");
const servicePath = require.resolve("./notification-scan-control-service");

let scheduledInput = null;
let syncState = null;
let buildStateSeen = undefined;
cacheModule(prismaPath, {});
cacheModule(schedulerPath, {
  async scheduleJobNow(input) {
    scheduledInput = input;
    return {
      reason: "created",
      job: {
        id: "manual-job-new",
        creatorId: input.creatorId,
        agencyId: input.agencyId,
        jobKey: input.jobKey,
        status: "SCHEDULED",
        params: input.params,
        createdAt: input.now,
        scheduledAt: input.now,
      },
    };
  },
});
cacheModule(syncPath, {
  async loadNotificationSyncState() { return syncState; },
  buildNotificationScanParams({ state }) {
    buildStateSeen = state;
    return {
      from: "2016-01-01T00:00:00.000Z",
      to: "2026-08-07T14:00:00.000Z",
      types: ["purchases", "tips", "subscriptions", "likes", "comments"],
      notificationMode: state?.fullBackfillVerifiedAt ? "catchup" : "full",
      pageLimit: 10,
      analyticsRangeKey: "all",
    };
  },
});
delete require.cache[servicePath];
const {
  startManualNotificationScan,
  stopManualNotificationScan,
  recordNotificationScanItems,
  readManualNotificationScan,
} = require("./notification-scan-control-service");

const creator = { id: "creator-1", agencyId: "agency-1" };

function notificationCommand(scanRunId, mode, requestedAt = "2026-08-07T11:00:00.000Z") {
  return {
    notificationNormalizerVersion: "notification-source-v3",
    collectionContractVersion: 1, collectionType: "NOTIFICATIONS", collectionMode: mode,
    collectionGeneration: scanRunId, collectionRequestedAt: requestedAt, collectionReason: "test",
  };
}

function manualJob(overrides = {}) {
  return {
    id: "manual-job-1",
    creatorId: creator.id,
    agencyId: creator.agencyId,
    jobKey: "catchup_notifications_scan",
    status: "DONE",
    params: { manualNotificationScan: true, manualNotificationScanVersion: 1, notificationMode: "full" },
    createdAt: new Date("2026-08-07T10:00:00.000Z"),
    scheduledAt: new Date("2026-08-07T10:00:00.000Z"),
    startedAt: new Date("2026-08-07T10:01:00.000Z"),
    completedAt: new Date("2026-08-07T10:05:00.000Z"),
    progress: { current: 55, message: "done" },
    ...overrides,
  };
}

test("manual START uses bounded catch-up when historical notification coverage already exists", async () => {
  scheduledInput = null;
  buildStateSeen = undefined;
  syncState = { normalizerVersion: "notification-source-v3", fullBackfillVerifiedAt: new Date("2026-08-01T00:00:00.000Z"), fullBackfillObservedAt: new Date("2026-08-01T00:00:00.000Z") };
  const db = { jobInstance: { async findMany() { return []; } } };
  const result = await startManualNotificationScan({ db, creator, requestedByUserId: "user-1", now: new Date("2026-08-07T12:00:00.000Z") });
  assert.equal(result.action, "created");
  assert.equal(scheduledInput.jobKey, "catchup_notifications_scan");
  assert.equal(scheduledInput.creatorId, creator.id);
  assert.equal(scheduledInput.params.manualNotificationScan, true);
  assert.equal(scheduledInput.params.manualNotificationScanVersion, 1);
  assert.equal(scheduledInput.params.notificationMode, "catchup");
  assert.deepEqual(scheduledInput.params.types, ["purchases", "tips", "subscriptions", "likes", "comments"]);
  assert.equal(scheduledInput.params.analyticsRangeKey, "all");
  assert.equal(scheduledInput.params.collectionContractVersion, 1);
  assert.equal(scheduledInput.params.collectionType, "NOTIFICATIONS");
  assert.equal(scheduledInput.params.collectionMode, "catchup");
  assert.ok(scheduledInput.params.collectionGeneration);
  assert.equal(scheduledInput.params.collectionRequestedAt, "2026-08-07T12:00:00.000Z");
  assert.equal(buildStateSeen, syncState);
  assert.equal(scheduledInput.params.forceNotificationFullRebuild, undefined);
  assert.deepEqual(scheduledInput.dedupeParams, {
    planningEpoch: "none:2026-08-01T00:00:00.000Z",
    collectionOrderingAfter: "none",
    notificationNormalizerVersion: "notification-source-v3",
    collectionContractVersion: 1,
    collectionType: "NOTIFICATIONS",
    collectionMode: "catchup",
  });
  assert.equal(scheduledInput.db, db);
});

test("manual START still uses full history for a creator with no historical baseline", async () => {
  scheduledInput = null;
  buildStateSeen = undefined;
  syncState = null;
  const db = { jobInstance: { async findMany() { return []; } } };
  await startManualNotificationScan({ db, creator, requestedByUserId: "user-1", now: new Date("2026-08-07T12:00:00.000Z") });
  assert.equal(scheduledInput.params.notificationMode, "full");
  assert.deepEqual(scheduledInput.params.types, ["purchases", "tips", "subscriptions", "likes", "comments"]);
  assert.equal(buildStateSeen, null);
});

test("manual START treats completed-but-unverified history as FULL repair work", async () => {
  scheduledInput = null;
  buildStateSeen = undefined;
  syncState = {
    fullBackfillCompletedAt: new Date("2026-08-01T00:00:00.000Z"),
    normalizerVersion: "notification-source-v3", fullBackfillVerifiedAt: null,
    headNotificationId: "known-head",
  };
  const db = { jobInstance: { async findMany() { return []; } } };
  await startManualNotificationScan({ db, creator, requestedByUserId: "user-1", now: new Date("2026-08-07T12:00:00.000Z") });
  assert.equal(scheduledInput.params.notificationMode, "full");
  assert.equal(scheduledInput.params.forceNotificationFullRebuild, undefined);
  assert.equal(buildStateSeen, null);
});

test("manual START treats a future-poisoned baseline as FULL repair work", async () => {
  scheduledInput = null;
  buildStateSeen = undefined;
  syncState = {
    fullBackfillCompletedAt: new Date("2026-08-01T00:00:00.000Z"),
    normalizerVersion: "notification-source-v3", fullBackfillVerifiedAt: new Date("2099-01-01T00:00:00.000Z"),
    headNotificationId: "poisoned-head",
  };
  const db = { jobInstance: { async findMany() { return []; } } };
  await startManualNotificationScan({ db, creator, requestedByUserId: "user-1", now: new Date("2026-08-07T12:00:00.000Z") });
  assert.equal(scheduledInput.params.notificationMode, "full");
  assert.equal(buildStateSeen, null);
});

test("an explicit forceFull request can deliberately re-prove full history", async () => {
  scheduledInput = null;
  buildStateSeen = undefined;
  syncState = { normalizerVersion: "notification-source-v3", fullBackfillVerifiedAt: new Date("2026-08-01T00:00:00.000Z"), fullBackfillObservedAt: new Date("2026-08-01T00:00:00.000Z") };
  const db = { jobInstance: { async findMany() { return []; } } };
  await startManualNotificationScan({ db, creator, requestedByUserId: "user-1", now: new Date("2026-08-07T12:00:00.000Z"), forceFull: true });
  assert.equal(scheduledInput.params.notificationMode, "full");
  assert.equal(scheduledInput.params.forceNotificationFullRebuild, true);
  assert.equal(buildStateSeen, null);
});

test("manual start resumes the same current-v9 paused catch-up without clearing its cursor", async () => {
  syncState = { normalizerVersion: "notification-source-v3", fullBackfillVerifiedAt: new Date("2026-08-01T00:00:00.000Z"), fullBackfillObservedAt: new Date("2026-08-01T00:00:00.000Z") };
  const paused = manualJob({
    status: "PAUSED",
    params: { manualNotificationScan: true, manualNotificationScanVersion: 1, notificationMode: "catchup", ...notificationCommand("scan-run-1234", "catchup") },
    continuation: { driverPhase: "execute", jobContinuation: { schemaVersion: 9, scanRunId: "scan-run-1234", fromId: "n-100", page: 7 } },
    progress: { current: 7, message: "page 7" },
    leaseRevision: 4,
  });
  let updateData = null;
  const db = {
    jobInstance: {
      async findMany() { return [paused]; },
      async findUnique() { return { ...paused, ...(updateData || {}) }; },
      async update({ data }) { updateData = data; return { ...paused, ...data, status: "SCHEDULED" }; },
      async updateMany({ data }) { updateData = data; return { count: 1 }; },
    },
  };
  const result = await startManualNotificationScan({ db, creator, now: new Date("2026-08-07T12:00:00.000Z") });
  assert.equal(result.action, "resumed");
  assert.equal(result.job.id, paused.id);
  assert.equal(updateData.status, "SCHEDULED");
  assert.deepEqual(updateData.continuation, paused.continuation);
  assert.deepEqual(updateData.progress, paused.progress);
  assert.deepEqual(paused.continuation.jobContinuation, { schemaVersion: 9, scanRunId: "scan-run-1234", fromId: "n-100", page: 7 });
});

test("a stale paused full scan is fenced and replaced by catch-up once the baseline is verified", async () => {
  syncState = { normalizerVersion: "notification-source-v3", fullBackfillVerifiedAt: new Date("2026-08-01T00:00:00.000Z"), fullBackfillObservedAt: new Date("2026-08-01T00:00:00.000Z") };
  const paused = manualJob({
    status: "PAUSED",
    params: { manualNotificationScan: true, manualNotificationScanVersion: 1, notificationMode: "full" },
    continuation: { driverPhase: "execute", jobContinuation: { schemaVersion: 9, fullStage: "history", fromId: "old-full" } },
    leaseRevision: 3,
  });
  scheduledInput = null;
  let cancelled = null;
  const db = {
    jobInstance: {
      async findMany() { return [paused]; },
      async updateMany({ data }) { cancelled = data; return { count: 1 }; },
    },
  };
  const result = await startManualNotificationScan({ db, creator, now: new Date("2026-08-07T12:00:00.000Z") });
  assert.equal(result.action, "created");
  assert.equal(cancelled.status, "CANCELLED");
  assert.equal(cancelled.lastError, "retired_analytics_collection_contract_pre_v1");
  assert.equal(scheduledInput.params.notificationMode, "catchup");
});

test("pre-v9 paused catch-up is restarted cleanly as catch-up, not promoted to full", async () => {
  syncState = { normalizerVersion: "notification-source-v3", fullBackfillVerifiedAt: new Date("2026-08-01T00:00:00.000Z"), fullBackfillObservedAt: new Date("2026-08-01T00:00:00.000Z") };
  const paused = manualJob({
    status: "PAUSED",
    params: { manualNotificationScan: true, manualNotificationScanVersion: 1, notificationMode: "catchup", ...notificationCommand("scan-run-v7", "catchup") },
    continuation: { driverPhase: "execute", jobContinuation: { schemaVersion: 7, scanRunId: "scan-run-v7", fromId: "old-catchup" } },
    leaseRevision: 2,
  });
  scheduledInput = null;
  let cancelled = null;
  const db = {
    jobInstance: {
      async findMany() { return [paused]; },
      async updateMany({ data }) { cancelled = data; return { count: 1 }; },
    },
  };
  await startManualNotificationScan({ db, creator, now: new Date("2026-08-07T12:00:00.000Z") });
  assert.equal(cancelled.status, "CANCELLED");
  assert.equal(scheduledInput.params.notificationMode, "catchup");
});

test("manual stop fences a claimed lease but preserves progress and continuation", async () => {
  const current = manualJob({
    status: "CLAIMED",
    continuation: { driverPhase: "execute", jobContinuation: { fromId: "n-100", page: 7 } },
    progress: { current: 7, message: "page 7" },
    leaseRevision: 4,
    lastProgressAt: new Date("2026-08-07T12:00:00.000Z"),
  });
  let updateData = null;
  const db = {
    jobInstance: {
      async findMany() { return [current]; },
      async updateMany({ data }) { updateData = data; return { count: 1 }; },
      async findUnique() { return { ...current, ...updateData, status: "PAUSED" }; },
    },
  };
  const result = await stopManualNotificationScan({ db: commitDatabaseFixture(db), creatorId: creator.id });
  assert.equal(result.action, "paused");
  assert.equal(updateData.status, "PAUSED");
  assert.deepEqual(current.continuation.jobContinuation, { fromId: "n-100", page: 7 });
  assert.equal("continuation" in updateData, false);
  assert.equal("progress" in updateData, false);
  assert.deepEqual(updateData.leaseRevision, { increment: 1 });
});

test("page audit stores typed relational columns only and remains idempotent", async () => {
  let inserted = null;
  const db = {
    creatorNotificationScanItem: {
      async createMany(input) { inserted = input; return { count: input.data.length }; },
    },
  };
  const result = await recordNotificationScanItems({
    db,
    job: manualJob(),
    chunk: {
      scanRunId: "scan-run-1234",
      auditItems: [
        {
          page: 3, ordinal: 0, notificationId: "n-1", sourceType: "favorited", sourceSubType: "new_favorite",
          factType: "LIKE", occurredAt: "2026-08-07T10:00:00.000Z", fanOnlyFansUserId: "fan-1", postId: "post-1",
          commentId: null, messageId: null, amountCents: null, currency: null, outcome: "ACCEPTED", reasonCode: null,
        },
        {
          page: 3, ordinal: 1, notificationId: "n-2", sourceType: "message", sourceSubType: "promoreg_for_expired",
          factType: null, occurredAt: "2026-08-07T09:00:00.000Z", fanOnlyFansUserId: "fan-2", postId: null,
          commentId: null, messageId: null, amountCents: null, currency: null, outcome: "IGNORED", reasonCode: "UNSUPPORTED_NOTIFICATION_TYPE",
        },
      ],
    },
  });
  assert.deepEqual(result, { received: 2, stored: 2 });
  assert.equal(inserted.skipDuplicates, true);
  assert.equal(inserted.data[0].sourceJobId, "manual-job-1");
  assert.equal(inserted.data[0].scanRunId, "scan-run-1234");
  assert.equal(inserted.data[0].factType, "LIKE");
  for (const row of inserted.data) {
    assert.equal("payload" in row, false);
    assert.equal("raw" in row, false);
    assert.equal("json" in row, false);
    assert.equal("text" in row, false);
  }
});


test("page audit accepts OnlyFans source pages that exceed the requested limit but stay within the bounded transport cap", async () => {
  let inserted = null;
  const db = {
    creatorNotificationScanItem: {
      async createMany(input) { inserted = input; return { count: input.data.length }; },
    },
  };
  const auditItems = Array.from({ length: 11 }, (_, ordinal) => ({
    page: 1,
    ordinal,
    notificationId: `n-${ordinal + 1}`,
    sourceType: "subscribed",
    sourceSubType: "new_subscriber",
    factType: "SUBSCRIPTION",
    occurredAt: "2026-08-07T10:00:00.000Z",
    fanOnlyFansUserId: `fan-${ordinal + 1}`,
    postId: null,
    commentId: null,
    messageId: null,
    amountCents: 0,
    currency: "USD",
    outcome: "ACCEPTED",
    reasonCode: null,
  }));
  const result = await recordNotificationScanItems({
    db,
    job: manualJob(),
    chunk: { scanRunId: "scan-run-1234", auditItems },
  });
  assert.deepEqual(result, { received: 11, stored: 11 });
  assert.equal(inserted.data.length, 11);
});

test("page audit fails closed only above the relational ordinal/source-page cap", async () => {
  const db = {
    creatorNotificationScanItem: {
      async createMany() { throw new Error("must not insert oversized page"); },
    },
  };
  const auditItems = Array.from({ length: 101 }, (_, ordinal) => ({
    page: 1, ordinal, notificationId: `n-${ordinal + 1}`, sourceType: "message", sourceSubType: "other",
    factType: null, occurredAt: "2026-08-07T10:00:00.000Z", fanOnlyFansUserId: null, postId: null, commentId: null, messageId: null,
    amountCents: null, currency: null, outcome: "IGNORED", reasonCode: "UNSUPPORTED_NOTIFICATION_TYPE",
  }));
  await assert.rejects(
    recordNotificationScanItems({ db, job: manualJob(), chunk: { scanRunId: "scan-run-1234", auditItems } }),
    (error) => error?.code === "NOTIFICATION_SCAN_AUDIT_PAGE_TOO_LARGE",
  );
});

test("scanner read never presents stale legacy sync state as the current manual job", async () => {
  const job = manualJob({ status: "SCHEDULED", progress: null, startedAt: null, completedAt: null });
  syncState = {
    sourceJobId: "old-auto-job",
    status: "FAILED",
    mode: "full",
    pagesScanned: 0,
    eventsAccepted: 0,
    eventsRejected: 0,
    ignoredEvents: 0,
    lastErrorCode: "OF_REQUEST_FAILED",
    lastErrorMessage: "old type=all failure",
    updatedAt: new Date("2026-08-07T09:00:00.000Z"),
  };
  const db = {
    jobInstance: { async findMany() { return [job]; } },
    creatorNotificationScanItem: {
      async findMany() { return []; },
      async count() { return 0; },
      async groupBy() { return []; },
    },
    deviceCreatorBinding: { async count() { return 1; } },
  };
  const result = await readManualNotificationScan({ db, creator, outcome: "ALL", limit: 100, offset: 0 });
  assert.equal(result.status, "QUEUED");
  assert.equal(result.pagesScanned, 0);
  assert.equal(result.lastErrorMessage, null);
  assert.equal(result.legacySummary.lastErrorMessage, "old type=all failure");
});

test("scanner read never equates Job DONE with a proven notification source boundary", async () => {
  const job = manualJob({
    status: "DONE",
    params: { manualNotificationScan: true, manualNotificationScanVersion: 1, notificationMode: "catchup" },
  });
  syncState = {
    sourceJobId: job.id,
    status: "PARTIAL",
    mode: "catchup",
    nextCursor: null,
    lastCatchupCompletedAt: null,
    pagesScanned: 2,
    eventsAccepted: 0,
    eventsRejected: 1,
    ignoredEvents: 0,
    updatedAt: new Date("2026-08-07T10:05:00.000Z"),
  };
  const db = {
    jobInstance: { async findMany() { return [job]; } },
    creatorNotificationScanItem: {
      async findMany() { return []; }, async count() { return 0; }, async groupBy() { return []; },
    },
    deviceCreatorBinding: { async count() { return 1; } },
  };
  const result = await readManualNotificationScan({ db, creator, outcome: "ALL", limit: 100, offset: 0 });
  assert.equal(result.status, "PARTIAL");
  assert.equal(result.sourceBoundaryReached, false);
});

test("scanner read scopes every audit query to the current generation and hides the same job's retired sync", async () => {
  const job = manualJob({ status: "CLAIMED", leaseUntil: new Date(Date.now() + 60000), completedAt: null, progress: { current: 12 },
    params: { notificationMode: "full", ...notificationCommand("current-generation", "full") },
    continuation: { driverPhase: "execute", jobContinuation: { fromId: "current-cursor" } },
  });
  syncState = { sourceJobId: job.id, scanRunId: "retired-generation", status: "FAILED", mode: "full",
    pagesScanned: 68, eventsAccepted: 769, eventsRejected: 5, ignoredEvents: 17,
    nextCursor: "retired-cursor", lastErrorCode: "NOTIFICATION_SCAN_FAILED", lastErrorMessage: "lease expired",
    fullBackfillCompletedAt: new Date("2026-08-01T00:00:00Z"),
  };
  const queries = [];
  const db = {
    jobInstance: { async findMany() { return [job]; } },
    creatorNotificationScanItem: {
      async findMany(input) { queries.push(input.where); return []; },
      async count(input) { queries.push(input.where); return 0; },
      async groupBy(input) { queries.push(input.where); return []; },
      async aggregate(input) { queries.push(input.where); return {}; },
    },
    deviceCreatorBinding: { async count() { return 1; } },
  };
  const result = await readManualNotificationScan({ db, creator, outcome: "REJECTED" });
  assert.equal(queries.length, 5);
  for (const where of queries) {
    assert.equal(where.creatorId, creator.id); assert.equal(where.sourceJobId, job.id);
    assert.equal(where.scanRunId, "current-generation");
  }
  assert.equal(result.status, "RUNNING"); assert.equal(result.pagesScanned, 12);
  assert.equal(result.cursor, "current-cursor"); assert.equal(result.processed, 0);
  assert.equal(result.lastErrorCode, null); assert.equal(result.sourceBoundaryReached, false);
  assert.equal(result.legacySummary.lastErrorMessage, "lease expired");
  // Historical baseline timestamps survive in SyncState; they must not make an
  // in-progress generation look exhausted before its own completion commits.
  syncState = { ...syncState, scanRunId: "current-generation", status: "SCANNING", nextCursor: null,
    pagesScanned: 12, lastErrorCode: null, lastErrorMessage: null };
  const current = await readManualNotificationScan({ db, creator });
  assert.equal(current.cursor, null); assert.equal(current.sourceBoundaryReached, false);
  assert.equal(current.legacySummary, null);
});

test("scanner read reports source boundary only from the linked durable completion proof", async () => {
  const job = manualJob({
    status: "DONE",
    params: { manualNotificationScan: true, manualNotificationScanVersion: 1, notificationMode: "catchup" },
  });
  syncState = {
    sourceJobId: job.id,
    status: "COMPLETE",
    mode: "catchup",
    nextCursor: null,
    lastCatchupCompletedAt: new Date("2026-08-07T10:05:00.000Z"),
    pagesScanned: 2,
    eventsAccepted: 1,
    eventsRejected: 0,
    ignoredEvents: 0,
    updatedAt: new Date("2026-08-07T10:05:00.000Z"),
  };
  const db = {
    jobInstance: { async findMany() { return [job]; } },
    creatorNotificationScanItem: {
      async findMany() { return []; }, async count() { return 0; }, async groupBy() { return []; },
    },
    deviceCreatorBinding: { async count() { return 1; } },
  };
  const result = await readManualNotificationScan({ db, creator, outcome: "ALL", limit: 100, offset: 0 });
  assert.equal(result.sourceBoundaryReached, true);
});

test("manual START adopts an already running automatic initial FULL instead of creating a duplicate", async () => {
  scheduledInput = null;
  syncState = null;
  const automatic = manualJob({
    id: "automatic-initial-full",
    status: "CLAIMED", leaseUntil: new Date("2026-08-07T12:01:00.000Z"),
    params: { notificationMode: "full", analyticsSyncKind: "initial", analyticsSyncVersion: 1, ...notificationCommand("scan-run-auto-full", "full") },
  });
  const db = { jobInstance: { async findMany() { return [automatic]; } } };
  const result = await startManualNotificationScan({ db, creator, now: new Date("2026-08-07T12:00:00.000Z") });
  assert.equal(result.action, "already_running");
  assert.equal(result.job.id, automatic.id);
  assert.equal(scheduledInput, null);
});

test("manual START never adopts a same-mode pre-v1 notification job without a server collection command", async () => {
  scheduledInput = null;
  syncState = null;
  const legacy = manualJob({ id: "legacy-same-mode", status: "SCHEDULED", params: { notificationMode: "full", analyticsSyncKind: "initial" } });
  let cancelled = null;
  const db = { jobInstance: {
    async findMany() { return [legacy]; },
    async updateMany({ data }) { cancelled = data; return { count: 1 }; },
  } };
  const result = await startManualNotificationScan({ db, creator, now: new Date("2026-08-07T12:00:00.000Z") });
  assert.equal(result.action, "created");
  assert.equal(cancelled.status, "CANCELLED");
  assert.equal(cancelled.lastError, "retired_analytics_collection_contract_pre_v1");
  assert.equal(scheduledInput.params.collectionType, "NOTIFICATIONS");
});

test("manual START fences a legacy no-mode automatic FULL after verified baseline and replaces it with catch-up", async () => {
  scheduledInput = null;
  syncState = { normalizerVersion: "notification-source-v3", fullBackfillVerifiedAt: new Date("2026-08-01T00:00:00.000Z"), headNotificationId: "known-head" };
  const automatic = manualJob({
    id: "automatic-legacy-no-mode",
    status: "CLAIMED", leaseUntil: new Date("2026-08-07T12:01:00.000Z"),
    params: { reason: "legacy_pre_mode_build" },
  });
  let cancelled = null;
  const db = {
    jobInstance: {
      async findMany() { return [automatic]; },
      async updateMany({ data }) { cancelled = data; return { count: 1 }; },
    },
  };
  const result = await startManualNotificationScan({ db, creator, now: new Date("2026-08-07T12:00:00.000Z") });
  assert.equal(result.action, "created");
  assert.equal(cancelled.status, "CANCELLED");
  assert.equal(scheduledInput.params.notificationMode, "catchup");
});
