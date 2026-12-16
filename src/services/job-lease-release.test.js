"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { NOTIFICATION_TYPES } = require("./notification-collection-scope");

function tokenHash(value) {
  return crypto.createHash("sha256").update(String(value)).digest("hex");
}

function loadService(fixture) {
  require("../../scripts/test-support/billing-execution-fixture").installTrialBillingRows(fixture.db);
  fixture.db.analyticsIngestBatch ||= { findMany: async () => [] };
  // These lease-focused fixtures have already completed independent initial
  // stages. The SQL collector proof exercises actual gated initial claims.
  for (const model of ["creatorFinancialCollectionState", "creatorCampaignCollectionState", "creatorEarningsLedgerProof"]) {
    fixture.db[model] ||= {};
    fixture.db[model].findMany ||= async ({ where }) => where.creatorId.in.map(creatorId => ({ creatorId, status: "FAILED" }));
  }
  fixture.db.jobInstance = fixture.db.jobInstance || {};
  if (typeof fixture.db.jobInstance.findMany !== "function") fixture.db.jobInstance.findMany = async () => [];
  if (typeof fixture.db.$transaction !== "function") fixture.db.$transaction = async (work) => work(fixture.db);
  // Model a distinct TransactionClient and committed row updates. The old
  // fixture returned the root and never advanced a reserved lease revision.
  const rows = new Map();
  const discovered = new Map();
  const discover = fixture.db.jobInstance.findFirst;
  if (discover) fixture.db.jobInstance.findFirst = async (args) => {
    const candidate = await discover(args);
    if (candidate?.id) discovered.set(candidate.id, candidate);
    return candidate;
  };
  const read = fixture.db.jobInstance.findUnique;
  if (read) fixture.db.jobInstance.findUnique = async (args) => {
    const original = await read(args);
    return original ? { ...original, ...(rows.get(args.where.id) || {}) } : original;
  };
  const update = fixture.db.jobInstance.updateMany;
  if (update) fixture.db.jobInstance.updateMany = async (args) => {
    const result = await update(args);
    if (result.count && args.where.id) {
      const previous = rows.get(args.where.id) || {};
      const next = { ...previous };
      for (const [key, value] of Object.entries(args.data)) {
        next[key] = value && typeof value === "object" && "increment" in value
          ? Number(previous[key] ?? args.where[key] ?? 0) + value.increment : value;
      }
      rows.set(args.where.id, next);
    }
    return result;
  };
  const transaction = fixture.db.$transaction;
  fixture.db.$transaction = (callback, options) => transaction(async () => {
    const snapshot = new Map(rows);
    const tx = { ...fixture.db }; delete tx.$transaction;
    if (fixture.db.$queryRawUnsafe) tx.$queryRawUnsafe = async (sql, ...args) => {
      if (/FROM "User"/.test(sql)) return fixture.disabledUser ? [] : [{ id: args[0] }];
      if (/FROM "CreatorAccount"/.test(sql) && /FOR SHARE/.test(sql)) return [{ id: args[0] }];
      if (/FROM "JobInstance" WHERE "id"=\$1 FOR UPDATE/.test(sql)) {
        if (fixture.jobLockProbe) return fixture.jobLockProbe(sql, ...args);
        const row = discovered.has(args[0])
          ? { ...discovered.get(args[0]), ...(rows.get(args[0]) || {}) }
          : await fixture.db.jobInstance.findUnique({ where: { id: args[0] } });
        return row ? [row] : [];
      }
      return fixture.db.$queryRawUnsafe(sql, ...args);
    };
    if (fixture.db.$executeRawUnsafe) tx.$executeRawUnsafe = (sql, ...args) =>
      sql.startsWith("SELECT set_config('lock_timeout'") ? Promise.resolve(1) : fixture.db.$executeRawUnsafe(sql, ...args);
    try { return await callback(tx); }
    catch (error) {
      rows.clear();
      for (const [id, value] of snapshot) rows.set(id, value);
      await fixture.afterRollback?.(error);
      throw error;
    }
  }, options);
  const consequencesModule = require.resolve("./notification-consequence-service");
  require.cache[consequencesModule] = { exports: { publishNotificationConsequences: async ({ db, job }) => {
    if (job.jobKey !== "catchup_notifications_scan" || job.params?.notificationMode !== "catchup") return null;
    assert.notEqual(db, fixture.db);
    fixture.notificationIntents = (fixture.notificationIntents || 0) + 1;
    return { id: "durable-intent" };
  } } };
  const prismaModule = require.resolve("../prisma");
  const resultModule = require.resolve("./job-result-service");
  const catalogModule = require.resolve("./job-catalog");
  const fenceModule = require.resolve("./dialog-job-completion-fence");
  const dailyModule = require.resolve("./vault-intelligence-daily-service");
  const notificationSyncModule = require.resolve("./notification-sync-state-service");
  const accessFenceModule = require.resolve("./execution-access-fence-service");
  require.cache[prismaModule] = { id: prismaModule, filename: prismaModule, loaded: true, exports: fixture.db };
  require.cache[resultModule] = {
    id: resultModule, filename: resultModule, loaded: true,
    exports: {
      applyJobChunk: fixture.applyJobChunk || (async () => ({})),
      applyJobResult: fixture.applyJobResult || (async () => ({})),
      recordJobFailure: fixture.recordJobFailure || (async () => ({})),
    },
  };
  require.cache[catalogModule] = {
    id: catalogModule, filename: catalogModule, loaded: true,
    exports: { filterClaimableDesktopJobKeys: (keys) => keys || [] },
  };
  require.cache[fenceModule] = {
    id: fenceModule, filename: fenceModule, loaded: true,
    exports: { completeDialogJobFenced: async () => ({}) },
  };
  require.cache[dailyModule] = {
    id: dailyModule, filename: dailyModule, loaded: true,
    exports: {
      ensureDailyVaultIntelligenceCycle: fixture.ensureDailyVaultIntelligenceCycle
        || (async () => ({ ok: true, created: 0, reason: "not_due" })),
    },
  };
  require.cache[notificationSyncModule] = {
    id: notificationSyncModule, filename: notificationSyncModule, loaded: true,
    exports: {
      completeNotificationSync: fixture.completeNotificationSync
        || (async () => ({ id: "notification-sync-state" })),
    },
  };
  class TestExecutionAccessFenceError extends Error {}
  require.cache[accessFenceModule] = {
    id: accessFenceModule, filename: accessFenceModule, loaded: true,
    exports: {
      ExecutionAccessFenceError: TestExecutionAccessFenceError,
      assertExecutionAccessFence: fixture.assertExecutionAccessFence || (async () => ({ ok: true })),
    },
  };
  const publicationModule = require.resolve("./analytics-publication-service");
  delete require.cache[publicationModule];
  if (fixture.publication) require.cache[publicationModule] = { exports: fixture.publication };
  delete require.cache[require.resolve("./job-lease-service")];
  return require("./job-lease-service");
}

function fixture() {
  const token = "lease-token";
  const job = {
    id: "job-1", agencyId: "agency-1", status: "CLAIMED", claimedByDeviceId: "device-1",
    leaseTokenHash: tokenHash(token), leaseRevision: 3, leaseUntil: new Date(Date.now() + 60_000),
    attempts: 2, progress: { current: 4, total: 10 }, workId: "work-old",
  };
  let update = null;
  const db = {
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1" }) },
    agencyMember: { findFirst: async () => ({ id: "member-1" }) },
    jobInstance: {
      findUnique: async () => job,
      updateMany: async (args) => { update = args; return { count: 1 }; },
    },
  };
  return { db, job, token, update: () => update };
}

function notificationConflictFixture() {
  const item = fixture();
  Object.assign(item.job, { creatorId: "creator-1", jobKey: "catchup_notifications_scan", attempts: 0, continuation: null,
    params: { notificationNormalizerVersion: "notification-source-v3", collectionGeneration: "conflicting-run", collectionRequestedAt: "2026-10-01T00:00:00.000Z",
      collectionMode: "full", notificationMode: "full", notificationFrontierVersion: 4, types: [...NOTIFICATION_TYPES] }, result: null });
  item.applyJobChunk = async () => { throw Object.assign(new Error("immutable receipt conflict"), { code: "ANALYTICS_INGEST_IDEMPOTENCY_CONFLICT" }); };
  item.input = { jobId: item.job.id, userId: "user-1", deviceId: "device-1", leaseToken: item.token, leaseRevision: 3,
    continuation: { driverPhase: "execute", jobContinuation: { scanRunId: "conflicting-run", page: 1 } },
    chunkResult: { kind: "notification_facts_page_all", scanRunId: "conflicting-run", page: 1 }, expectedContinuation: null };
  return item;
}

test('exhausted transaction conflicts are temporary busy responses, not false loss of job ownership', async () => {
  const item=fixture(); let attempts=0;
  item.db.$transaction=async()=>{attempts++;throw Object.assign(new Error('write conflict'),{code:'P2034'});};
  const {renewLease}=loadService(item);
  await assert.rejects(renewLease({jobId:item.job.id,userId:'user-1',deviceId:'device-1',leaseToken:item.token,leaseRevision:3,leaseMs:60000}),
    error=>error.code==='JOB_LEASE_BUSY'&&error.status===503&&error.retryable===true);
  assert.equal(attempts,3); assert.equal(item.update(),null);
});

test("notification conflict without a partial completion marker rotates only after page rollback", async () => {
  const item = notificationConflictFixture();
  const { progressJob } = loadService(item);
  await assert.rejects(progressJob(item.input), error => error.code === "JOB_LEASE_STALE");
  const job = await item.db.jobInstance.findUnique({ where: { id: item.job.id } });
  assert.equal(job.status, "SCHEDULED"); assert.equal(job.attempts, 1); assert.equal(job.continuation, null);
  assert.equal(job.leaseRevision, 4); assert.equal(job.leaseTokenHash, null);
  assert.notEqual(job.params.collectionGeneration, "conflicting-run");
  assert.deepEqual(job.params.types, NOTIFICATION_TYPES);
  assert.equal(job.params.notificationRepairReason, "ingest_idempotency_conflict");
});

test("notification recovery preserves a page committed by another request after rollback", async () => {
  const item = notificationConflictFixture();
  const advanced = { driverPhase: "execute", jobContinuation: { scanRunId: "conflicting-run", page: 2 } };
  item.afterRollback = () => { item.job.continuation = advanced; };
  const { progressJob } = loadService(item);
  const result = await progressJob(item.input);
  assert.equal(result.sideEffect.staleProgress, true); assert.deepEqual(result.continuation, advanced);
  const job = await item.db.jobInstance.findUnique({ where: { id: item.job.id } });
  assert.equal(job.params.collectionGeneration, "conflicting-run"); assert.equal(job.attempts, 0);
});

for (const mutation of ["access", "token", "params"]) test(`notification repair rechecks ${mutation} after rollback`, async () => {
  const item = notificationConflictFixture(); let revoked = false;
  item.afterRollback = () => {
    if (mutation === "access") revoked = true;
    if (mutation === "token") item.job.leaseTokenHash = tokenHash("replacement");
    if (mutation === "params") item.job.params = { ...item.job.params, collectionGeneration: "new-command" };
  };
  item.assertExecutionAccessFence = async () => { if (revoked) throw Object.assign(new Error("revoked"), { code: "EXECUTION_ACCESS_REVOKED" }); };
  const { progressJob } = loadService(item);
  await assert.rejects(progressJob(item.input), error => ["JOB_LEASE_STALE", "EXECUTION_ACCESS_REVOKED"].includes(error.code));
  const job = await item.db.jobInstance.findUnique({ where: { id: item.job.id } });
  assert.equal(job.attempts, 0); assert.equal(job.leaseRevision, 3); assert.equal(job.continuation, null);
});

test("repeated receipt recovery respects the existing job attempt limit", async () => {
  const item = notificationConflictFixture(); item.job.attempts = 4; let recorded;
  item.recordJobFailure = async input => { recorded = input; };
  const { progressJob } = loadService(item);
  await assert.rejects(progressJob(item.input), error => error.code === "JOB_LEASE_STALE");
  const job = await item.db.jobInstance.findUnique({ where: { id: item.job.id } });
  assert.equal(job.status, "FAILED"); assert.equal(job.attempts, 5); assert.equal(recorded.terminal, true);
  assert.equal(job.params.collectionGeneration, "conflicting-run");
});

test("stale notification progress never invokes ingest or writes a checkpoint", async () => {
  const item = notificationConflictFixture();
  item.job.continuation = { driverPhase: "execute", jobContinuation: { scanRunId: "conflicting-run", page: 2 } };
  item.applyJobChunk = async () => { assert.fail("stale page must be rejected before ingest"); };
  const { progressJob } = loadService(item);
  for (const expectedContinuation of [undefined, null, item.job.continuation]) {
    const result = await progressJob({ ...item.input, expectedContinuation });
    assert.equal(result.sideEffect.staleProgress, true); assert.deepEqual(result.continuation, item.job.continuation);
  }
  assert.equal(item.update(), null);
});

test("FanData lost-ACK replay returns durable progress before consuming its one-time token", async () => {
  const item = notificationConflictFixture();
  item.job.jobKey = 'fan_data_point_refresh'; item.job.params = { fanIds: ['1', '2'], observationTokenVersion: 1 };
  item.job.continuation = { driverPhase: 'execute', jobContinuation: { index: 2, refreshed: 1, unavailable: 1, errors: 0 } };
  item.applyJobChunk = async () => { assert.fail('replayed FanData must not consume token or change values'); };
  const { progressJob } = loadService(item);
  for (const expectedContinuation of [null, { driverPhase: 'execute', jobContinuation: null },
    { driverPhase: 'execute', jobContinuation: { index: 1 } }]) {
    const result = await progressJob({ ...item.input, expectedContinuation, chunkResult: { kind: 'fan_data_point_refresh', observationToken: 'consumed' } });
    assert.equal(result.sideEffect.staleProgress, true); assert.deepEqual(result.continuation, item.job.continuation);
  }
  assert.equal(item.update(), null);
});

for (const expectedContinuation of [null, { driverPhase: 'execute', jobContinuation: null }, undefined]) {
  test(`FanData initial checkpoint accepts equivalent empty envelopes and legacy clients (${JSON.stringify(expectedContinuation)})`, async () => {
    const item = notificationConflictFixture(); item.job.jobKey = 'fan_data_point_refresh'; item.job.params = { fanIds: ['1'] };
    let applied = 0; item.applyJobChunk = async () => { applied++; return { ok: true }; };
    const { progressJob } = loadService(item);
    await progressJob({ ...item.input, expectedContinuation, chunkResult: { kind: 'fan_data_point_refresh', items: [] } });
    assert.equal(applied, 1); assert.ok(item.update());
  });
}

test("an unrelated page failure rolls back without rotating collection authority", async () => {
  const item = notificationConflictFixture(); item.applyJobChunk = async () => { throw new Error("SQL failure"); };
  const { progressJob } = loadService(item);
  await assert.rejects(progressJob(item.input), /SQL failure/);
  const job = await item.db.jobInstance.findUnique({ where: { id: item.job.id } });
  assert.equal(job.attempts, 0); assert.equal(job.continuation, null); assert.equal(job.leaseRevision, 3);
});

test("creator context release preserves attempts and records a non-error wait diagnostic", async () => {
  const item = fixture();
  const { releaseJob } = loadService(item);
  const before = Date.now();
  const result = await releaseJob({
    jobId: item.job.id, userId: "user-1", deviceId: "device-1", leaseToken: item.token,
    leaseRevision: 3, workId: "work-new",
    reason: "Creator execution context unavailable during chunk: CREATOR_PAGE_NOT_READY",
    runAfterMs: 5_000,
  });
  const update = item.update();
  assert.equal(result.status, "SCHEDULED");
  assert.equal(result.attempts, 2);
  assert.equal(update.data.status, "SCHEDULED");
  assert.equal(update.data.lastError, null);
  assert.equal(update.data.progress.waitKind, "creator_context");
  assert.match(update.data.progress.waitReason, /CREATOR_PAGE_NOT_READY/);
  assert.equal(Object.hasOwn(update.data, "attempts"), false);
  const delay = new Date(update.data.nextRunAt).getTime() - before;
  assert.ok(delay >= 4_500 && delay <= 6_500, `unexpected delay ${delay}`);
});

test("claim clears stale wait diagnostics before a worker resumes the job", async () => {
  const now = new Date();
  const candidate = {
    id: "job-claim", jobKey: "dialog_intelligence_scan", scope: "creator", creatorId: "creator-1", agencyId: "agency-1",
    idempotencyKey: "claim-key", params: { dialogId: "dialog-1" }, priority: 60, attempts: 0,
    leaseRevision: 1, startedAt: null, workId: null, continuation: null,
    progress: { current: 2, total: 10, waitKind: "creator_context", waitReason: "old wait", waitingSince: now.toISOString(), retryAt: now.toISOString() },
  };
  let updateData = null;
  const claimed = {
    ...candidate,
    status: "CLAIMED", claimedAt: now, claimedByDeviceId: "device-1", leaseUntil: new Date(now.getTime() + 60_000),
    leaseRevision: 2, progress: { current: 2, total: 10 }, creator: { id: "creator-1" },
  };
  const db = {
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1", lastSeenAt: now }) },
    agencyMember: { findFirst: async () => ({ id: "member-1", role: "OWNER", roleKey: "owner", assignedCreators: "all" }) },
    creatorAccount: { findMany: async () => [{ id: "creator-1" }] },
    deviceCreatorBinding: { findMany: async () => [{ creatorId: "creator-1" }] },
    jobInstance: {
      updateMany: async ({ data }) => { updateData = data; return { count: 1 }; },
      findFirst: async () => candidate,
      findUnique: async () => claimed,
    },
  };
  const { claimJob } = loadService({ db });
  const result = await claimJob({
    userId: "user-1", deviceId: "device-1", leaseMs: 60_000,
    jobKeys: ["dialog_intelligence_scan"],
  });
  assert.equal(result.reason, "claimed");
  assert.equal(updateData.progress.current, 2);
  assert.equal(updateData.progress.total, 10);
  assert.equal(Object.hasOwn(updateData.progress, "waitKind"), false);
  assert.equal(Object.hasOwn(updateData.progress, "waitReason"), false);
});

test("lease-only renew does not rewrite progress or continuation JSON", async () => {
  const item = fixture();
  item.job.continuation = { driverPhase: "execute", jobContinuation: { mode: "initial", page: 7 } };
  const { renewLease } = loadService(item);
  await renewLease({
    jobId: item.job.id,
    userId: "user-1",
    deviceId: "device-1",
    leaseToken: item.token,
    leaseRevision: 3,
    leaseMs: 60_000,
  });
  const update = item.update();
  assert.equal(Object.hasOwn(update.data, "continuation"), false);
  assert.equal(Object.hasOwn(update.data, "progress"), false);
  assert.equal(Object.hasOwn(update.data, "lastProgressAt"), false);
  assert.ok(update.data.leaseUntil instanceof Date);
});

test("renew flattens a legacy deeply nested driver continuation", async () => {
  const item = fixture();
  const domain = { stage: "DIALOG_SCAN", mode: "initial", dialogId: "dialog-1", page: 12, cursor: "m-500" };
  let nested = domain;
  for (let index = 0; index < 2_000; index += 1) {
    nested = { driverPhase: "execute", jobContinuation: nested };
  }
  const { renewLease } = loadService(item);
  await renewLease({
    jobId: item.job.id,
    userId: "user-1",
    deviceId: "device-1",
    leaseToken: item.token,
    leaseRevision: 3,
    leaseMs: 60_000,
    continuation: nested,
  });
  const saved = item.update().data.continuation;
  assert.deepEqual(saved, { driverPhase: "execute", jobContinuation: domain });
  assert.doesNotThrow(() => JSON.stringify(saved));
});

test("claim allows another device workflow for the same creator and honors only caller exclusions", async () => {
  const now = new Date();
  const candidate = {
    id: "job-creator-2", jobKey: "dialog_intelligence_scan", scope: "creator", creatorId: "creator-2", agencyId: "agency-1",
    idempotencyKey: "claim-2", params: { dialogId: "dialog-2" }, priority: 60, attempts: 0,
    leaseRevision: 1, startedAt: null, workId: null, continuation: null, progress: null,
  };
  let candidateWhere = null;
  let legacyLiveLeaseQueryCalled = false;
  const db = {
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1", lastSeenAt: now }) },
    agencyMember: { findFirst: async () => ({ id: "member-1", role: "OWNER", roleKey: "owner", assignedCreators: "all" }) },
    creatorAccount: { findMany: async () => [{ id: "creator-1" }, { id: "creator-2" }] },
    deviceCreatorBinding: { findMany: async () => [{ creatorId: "creator-1" }, { creatorId: "creator-2" }] },
    jobInstance: {
      findMany: async ({ where } = {}) => {
        const statuses = where?.status?.in || [];
        if (!Array.isArray(statuses) || !statuses.every((value) => ["CLAIMED", "RUNNING"].includes(value))) legacyLiveLeaseQueryCalled = true;
        return [];
      },
      findFirst: async ({ where }) => { candidateWhere = where; return candidate; },
      updateMany: async ({ where }) => where?.id === candidate.id ? { count: 1 } : { count: 0 },
      findUnique: async () => ({
        ...candidate, status: "CLAIMED", claimedAt: now, claimedByDeviceId: "device-1",
        leaseUntil: new Date(now.getTime() + 60_000), leaseRevision: 2, creator: { id: "creator-2" },
      }),
    },
  };
  const { claimJob } = loadService({ db });
  const result = await claimJob({
    userId: "user-1", deviceId: "device-1", leaseMs: 60_000,
    jobKeys: ["dialog_intelligence_scan"],
    excludedCreatorIds: ["creator-1"],
  });
  assert.equal(result.job.creatorId, "creator-2");
  assert.deepEqual((candidateWhere.creatorId ? candidateWhere : candidateWhere.AND[0]).creatorId.in, ["creator-2"]);
  assert.equal(legacyLiveLeaseQueryCalled, false, "server must not globally lock a creator because another device owns a different workflow");
});

test("live progress preserves dialog diagnostics without rewriting continuation", async () => {
  const item = fixture();
  const { renewLease } = loadService(item);
  await renewLease({
    jobId: item.job.id,
    userId: "user-1",
    deviceId: "device-1",
    leaseToken: item.token,
    leaseRevision: 3,
    leaseMs: 60_000,
    progress: {
      percent: 7,
      message: "Full dialog page 7",
      pages: 7,
      messages: 350,
      localUncheckpointedMessages: 50,
      dialogId: "dialog-1",
      storage: "local_sqlite",
      live: true,
    },
  });
  const update = item.update();
  assert.equal(update.data.progress.pages, 7);
  assert.equal(update.data.progress.messages, 350);
  assert.equal(update.data.progress.localUncheckpointedMessages, 50);
  assert.equal(update.data.progress.dialogId, "dialog-1");
  assert.equal(update.data.progress.storage, "local_sqlite");
  assert.equal(update.data.progress.live, true);
  assert.equal(Object.hasOwn(update.data, "continuation"), false);
});


function vaultOwnershipFixture(job) {
  let locked = false;
  return {
    async $executeRawUnsafe(sql, key) {
      if (sql === "SET CONSTRAINTS ALL IMMEDIATE") return 1;
      assert.match(sql, /pg_advisory_xact_lock/);
      assert.deepEqual(JSON.parse(key), ["vault-catalog-v1", job.agencyId, job.creatorId]);
      locked = true;
      return 1;
    },
    async $queryRawUnsafe(sql, agencyId, creatorId) {
      if (sql.includes('FROM "VaultCatalogOwner"')) {
        assert.equal(locked, true);
        assert.deepEqual([agencyId, creatorId], [job.agencyId, job.creatorId]);
        return [{ generation: "g1", jobId: job.id, decisionRevision: "1", status: "ACTIVE" }];
      }
      if (sql.includes("clock_timestamp")) return [{authorityNow:new Date()}];
      throw new Error("Unexpected Vault fixture query: " + sql);
    },
  };
}

test("progress checkpoint uses bounded transaction options and reuses update result", async () => {
  const token = "lease-token";
  const now = new Date();
  const job = {
    params: { mode: "full", vaultTraversalAuthorityVersion: 2, catalogGeneration: "g1", deletionRevision: "0" },
    id: "job-progress", agencyId: "agency-1", creatorId: "creator-1", jobKey: "vault_unsorted_scan",
    status: "CLAIMED", claimedByDeviceId: "device-1", leaseTokenHash: tokenHash(token), leaseRevision: 4,
    leaseUntil: new Date(now.getTime() + 60_000), attempts: 0, progress: { current: 40 },
    continuation: { driverPhase: "execute", jobContinuation: { offset: 40 } }, workId: "work-old",
  };
  let transactionOptions = null;
  let findUniqueCalls = 0;
  let updateCalls = 0;
  const db = {
    ...vaultOwnershipFixture(job),
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1" }) },
    agencyMember: { findFirst: async () => ({ id: "member-1" }) },
    jobInstance: {
      findUnique: async () => { findUniqueCalls += 1; return job; },
      updateMany: async () => ({ count: 1 }),
      update: async ({ data }) => {
        updateCalls += 1;
        return {
          ...job,
          leaseUntil: new Date(now.getTime() + 120_000),
          progress: { current: 80 },
          continuation: data.continuation,
        };
      },
    },
    $transaction: async (callback, options) => {
      transactionOptions = options;
      return callback(db);
    },
  };
  const { progressJob } = loadService({
    db,
    applyJobChunk: async () => ({ jobContinuationOverride: { offset: 80 }, progress: { current: 80 } }),
  });
  const result = await progressJob({
    jobId: job.id,
    userId: "user-1",
    deviceId: "device-1",
    leaseToken: token,
    leaseRevision: 4,
    leaseMs: 60_000,
    workId: "work-next",
    progress: { current: 80 },
    continuation: { driverPhase: "execute", jobContinuation: { offset: 80 } },
    expectedContinuation: job.continuation,
    chunkResult: { kind: "vault_unsorted_media_page" },
  });
  assert.equal(transactionOptions.isolationLevel, "ReadCommitted");
  assert.equal(transactionOptions.maxWait, 10000);
  assert.ok(transactionOptions.timeout >= 29900 && transactionOptions.timeout <= 30000);
  assert.equal(findUniqueCalls, 2, "authority lookup is followed by a fresh locked job read");
  assert.equal(updateCalls, 1, "the continuation update result is reused as the response row");
  assert.deepEqual(result.continuation, { driverPhase: "execute", jobContinuation: { offset: 80 } });
});


test("Campaign progress accepts server-proven deep frontier and advances durable continuation to the next Campaign", async () => {
  const token = "lease-token";
  const now = new Date();
  const job = {
    id: "campaign-deep-boundary", agencyId: "agency-1", creatorId: "creator-1", jobKey: "fetch_campaigns",
    status: "CLAIMED", claimedByDeviceId: "device-1", leaseTokenHash: tokenHash(token), leaseRevision: 7,
    leaseUntil: new Date(now.getTime() + 60_000), attempts: 0, progress: { current: 0 },
    continuation: { driverPhase: "execute", jobContinuation: { collectorVersion: "campaigns-v9", campaignIndex: 0, truncated: false } },
    workId: "campaign-work", params: {},
  };
  let updatePayload = null;
  const db = {
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1" }) },
    agencyMember: { findFirst: async () => ({ id: "member-1" }) },
    jobInstance: {
      findUnique: async () => job,
      updateMany: async () => ({ count: 1 }),
      update: async ({ data }) => {
        updatePayload = data;
        return { ...job, continuation: data.continuation, progress: { current: 1 }, leaseUntil: new Date(now.getTime() + 120_000) };
      },
    },
    $transaction: async (callback) => callback(db),
  };
  const { progressJob } = loadService({
    db,
    applyJobChunk: async () => ({
      serverDeepBoundaryReached: true,
      externalCampaignId: "campaign-a",
    }),
  });
  const requested = {
    driverPhase: "execute",
    jobContinuation: {
      collectorVersion: "campaigns-v9",
      phase: "claimers",
      campaigns: [{ id: "campaign-a", scanClaimers: true }, { id: "campaign-b", scanClaimers: true }],
      campaignIndex: 0,
      claimerOffset: 100,
      claimerPage: 2,
      claimerBatchCount: 2,
      fanValuesDiscovered: 75,
      truncated: true,
    },
  };
  const result = await progressJob({
    jobId: job.id, userId: "user-1", deviceId: "device-1", leaseToken: token, leaseRevision: 7,
    leaseMs: 60_000, workId: "campaign-work", progress: { current: 1 }, continuation: requested,
    chunkResult: { kind: "campaign_claimers_page", externalCampaignId: "campaign-a" },
  });
  assert.equal(updatePayload.continuation.driverPhase, "execute");
  assert.equal(updatePayload.continuation.jobContinuation.campaignIndex, 1);
  assert.equal(updatePayload.continuation.jobContinuation.claimerOffset, 0);
  assert.equal(updatePayload.continuation.jobContinuation.claimerPage, 0);
  assert.equal(updatePayload.continuation.jobContinuation.claimerBatchCount, 2);
  assert.equal(updatePayload.continuation.jobContinuation.fanValuesDiscovered, 75);
  assert.equal(updatePayload.continuation.jobContinuation.truncated, false, "server-proven boundary clears only truncation introduced by the current uncommitted page");
  assert.deepEqual(result.continuation, updatePayload.continuation);
});

test("vault completion keeps publication fenced with a longer bounded transaction", async () => {
  const token = "lease-token";
  const now = new Date();
  const job = {
    params: { mode: "full", vaultTraversalAuthorityVersion: 2, catalogGeneration: "g1", deletionRevision: "0" },
    id: "job-complete", agencyId: "agency-1", creatorId: "creator-1", jobKey: "vault_unsorted_scan",
    status: "CLAIMED", claimedByDeviceId: "device-1", leaseTokenHash: tokenHash(token), leaseRevision: 5,
    leaseUntil: new Date(now.getTime() + 60_000), attempts: 0, progress: { current: 800 },
    continuation: { driverPhase: "complete" }, workId: "work-complete",
  };
  let transactionOptions = null;
  let appliedInsideTransaction = false;
  const db = {
    mediaLibraryScanItem: { count: async ({where}) => { assert.equal(where.jobId, job.id); return 800; } },
    ...vaultOwnershipFixture(job),
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1" }) },
    agencyMember: { findFirst: async () => ({ id: "member-1" }) },
    jobInstance: {
      findUnique: async () => job,
      updateMany: async () => ({ count: 1 }),
    },
    $transaction: async (callback, options) => {
      transactionOptions = options;
      return callback(db);
    },
  };
  const acceptedResult = { mode: "full", scanned: 800, stagedCount: 800 };
  job.continuation.result = acceptedResult;
  const { completeJob } = loadService({
    db,
    applyJobResult: async ({ db: transactionDb }) => {
      appliedInsideTransaction = transactionDb !== db && transactionDb.jobInstance === db.jobInstance;
      return { type: "vault_unsorted" };
    },
  });
  const result = await completeJob({
    jobId: job.id,
    userId: "user-1",
    deviceId: "device-1",
    leaseToken: token,
    leaseRevision: 5,
    workId: "work-complete",
    progress: { current: 800, percent: 100 },
    result: acceptedResult,
  });
  assert.equal(transactionOptions.isolationLevel, "ReadCommitted");
  assert.equal(transactionOptions.maxWait, 10000);
  assert.ok(transactionOptions.timeout >= 59900 && transactionOptions.timeout <= 60000);
  assert.equal(appliedInsideTransaction, true);
  assert.equal(result.job.status, "DONE");
});

test("daily catalog completion does not auto-start dialog discovery", async () => {
  const token = "lease-token";
  const now = new Date();
  const job = {
    id: "daily-catalog-job",
    agencyId: "agency-1",
    creatorId: "creator-1",
    jobKey: "vault_unsorted_scan",
    status: "CLAIMED",
    claimedByDeviceId: "device-1",
    leaseTokenHash: tokenHash(token),
    leaseRevision: 6,
    leaseUntil: new Date(now.getTime() + 60_000),
    attempts: 0,
    params: { mode: "full", source: "daily_vault_intelligence", vaultTraversalAuthorityVersion: 2, catalogGeneration: "g1", deletionRevision: "0" },
    progress: { current: 2_017 },
    continuation: { driverPhase: "complete" },
    workId: "daily-work",
  };
  let dailyCalls = 0;
  const db = {
    ...vaultOwnershipFixture(job),
    mediaLibraryScanItem: { count: async ({where}) => { assert.equal(where.jobId, job.id); return 2_017; } },
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1" }) },
    agencyMember: { findFirst: async () => ({ id: "member-1" }) },
    jobInstance: {
      findUnique: async () => job,
      updateMany: async () => ({ count: 1 }),
    },
    $transaction: async (callback) => callback(db),
  };
  const acceptedResult = { mode: "full", scanned: 2_017, stagedCount: 2_017 };
  job.continuation.result = acceptedResult;
  const { completeJob } = loadService({
    db,
    applyJobResult: async () => ({ type: "vault_unsorted", publicationMode: "merge" }),
    ensureDailyVaultIntelligenceCycle: async () => {
      dailyCalls += 1;
      return { ok: true, created: 1 };
    },
  });
  const result = await completeJob({
    jobId: job.id,
    userId: "user-1",
    deviceId: "device-1",
    leaseToken: token,
    leaseRevision: 6,
    workId: "daily-work",
    result: acceptedResult,
    progress: { current: 2_017, percent: 100 },
  });
  assert.equal(dailyCalls, 0);
  assert.equal(Object.hasOwn(result, "dailyContinuation"), false);
});

test("discovery-only claim fences the shared dialog job key to the discovery sentinel", async () => {
  const now = new Date();
  const candidate = {
    id: "job-discovery", jobKey: "dialog_intelligence_scan", scope: "creator",
    creatorId: "creator-1", agencyId: "agency-1", idempotencyKey: "discovery-key",
    params: { dialogId: "__dialog_discovery__", scanRunId: "run-discovery", mode: "discovery" },
    priority: 70, attempts: 0, leaseRevision: 1, startedAt: null, workId: null,
    continuation: null, progress: null,
  };
  let selectedWhere = null;
  let fencedWhere = null;
  const db = {
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1", lastSeenAt: now }) },
    agencyMember: { findFirst: async () => ({ id: "member-1", role: "OWNER", roleKey: "owner", assignedCreators: "all" }) },
    creatorAccount: { findMany: async () => [{ id: "creator-1" }] },
    deviceCreatorBinding: { findMany: async () => [{ creatorId: "creator-1" }] },
    jobInstance: {
      findFirst: async ({ where }) => { selectedWhere = where; return candidate; },
      updateMany: async ({ where }) => {
        if (where?.id === candidate.id) fencedWhere = where;
        return { count: 1 };
      },
      findUnique: async () => ({
        ...candidate,
        status: "CLAIMED",
        claimedAt: now,
        claimedByDeviceId: "device-1",
        leaseUntil: new Date(now.getTime() + 60_000),
        leaseRevision: 2,
        creator: { id: "creator-1" },
      }),
    },
  };
  const { claimJob } = loadService({ db });
  const result = await claimJob({
    userId: "user-1",
    deviceId: "device-1",
    leaseMs: 60_000,
    jobKeys: ["fetch_earnings", "dialog_intelligence_scan"],
    dialogDiscoveryOnly: true,
  });

  assert.equal(result.reason, "claimed");
  const expectedConstraint = {
    OR: [
      { jobKey: { not: "dialog_intelligence_scan" } },
      {
        jobKey: "dialog_intelligence_scan",
        params: { path: ["dialogId"], equals: "__dialog_discovery__" },
      },
    ],
  };
  const billingConstraint = { OR: [{ creatorId: { in: ["creator-1"] } }] };
  assert.deepEqual((selectedWhere.status ? selectedWhere : selectedWhere.AND[0]).AND, [billingConstraint, expectedConstraint]);
  assert.deepEqual(fencedWhere.AND, [billingConstraint, expectedConstraint]);
  assert.deepEqual((selectedWhere.status ? selectedWhere : selectedWhere.AND[0]).jobKey.in, ["fetch_earnings", "dialog_intelligence_scan"]);
  assert.deepEqual(fencedWhere.jobKey.in, ["fetch_earnings", "dialog_intelligence_scan"]);
});

test("full notification completion keeps canonical proof and terminal mutation in one commit", async () => {
  const token = "notification-lease-token";
  const now = new Date();
  const job = {
    id: "notification-job",
    agencyId: "agency-1",
    creatorId: "creator-1",
    jobKey: "catchup_notifications_scan",
    status: "CLAIMED",
    claimedByDeviceId: "device-1",
    leaseTokenHash: tokenHash(token),
    leaseRevision: 7,
    leaseUntil: new Date(now.getTime() + 60_000),
    attempts: 0,
    params: {
      from: "2026-08-01T00:00:00.000Z",
      to: "2026-08-02T00:00:00.000Z",
      types: ["purchases", "tips", "subscriptions"],
    },
    progress: { current: 3, total: 3 },
    continuation: { driverPhase: "complete" },
    workId: "notification-work",
  };
  const order = [];
  const updates = [];
  const db = {
    workerDevice: {
      findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1" }),
    },
    agencyMember: { findFirst: async () => ({ id: "member-1" }) },
    jobInstance: {
      findUnique: async () => job,
      updateMany: async (args) => {
        updates.push(args);
        order.push("completed");
        return { count: 1 };
      },
    },
  };
  const acceptedResult = { collectorVersion: "notifications-catchup-v3", totalAcceptedEvents: 0 };
  job.continuation.result = acceptedResult;
  const { completeJob } = loadService({
    db,
    applyJobResult: async ({ db: suppliedDb }) => {
      assert.ok(suppliedDb?.jobInstance, "full collection proof uses the fenced transaction");
      order.push("side-effect");
      return { type: "catchup_notifications", ok: true };
    },
  });

  const result = await completeJob({
    jobId: job.id,
    userId: "user-1",
    deviceId: "device-1",
    leaseToken: token,
    leaseRevision: 7,
    workId: "notification-work",
    result: acceptedResult,
    progress: { current: 3, total: 3, percent: 100 },
  });

  assert.deepEqual(order, ["side-effect", "completed"]);
  assert.deepEqual(updates[0].where, {
    id: job.id,
    status: "CLAIMED",
    claimedByDeviceId: "device-1",
    leaseTokenHash: tokenHash(token),
    leaseRevision: 7,
    leaseUntil: { gt: updates[0].where.leaseUntil.gt },
  });
  assert.equal(updates.length, 1);
  assert.equal(updates[0].data.status, "DONE");
  assert.equal(result.job.status, "DONE");
});

test("bounded notification catch-up commits DONE with durable intent and no memory-only projection", async () => {
  const token = "bounded-notification-token";
  const now = new Date();
  const job = {
    id: "bounded-notification-job",
    agencyId: "agency-1",
    creatorId: "creator-1",
    jobKey: "catchup_notifications_scan",
    status: "CLAIMED",
    claimedByDeviceId: "device-1",
    leaseTokenHash: tokenHash(token),
    leaseRevision: 5,
    leaseUntil: new Date(now.getTime() + 60_000),
    attempts: 0,
    params: {
      notificationMode: "catchup",
      from: "2026-08-09T12:00:00.000Z",
      to: "2026-08-09T14:00:00.000Z",
      types: ["purchases", "tips", "subscriptions", "likes", "comments"],
    },
    progress: { current: 1, total: 1 },
    continuation: { driverPhase: "complete" },
    workId: "bounded-notification-work",
  };
  const updates = [];
  const order = [];
  const db = {
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1" }) },
    agencyMember: { findFirst: async () => ({ id: "member-1" }) },
    jobInstance: {
      findUnique: async () => job,
      updateMany: async (args) => { updates.push(args); order.push("done-fence"); return { count: 1 }; },
    },
    analyticsIngestBatch: {
      findMany: async () => [{
        idempotencyKey: `notification-facts:${job.id}:run:scan-bounded-success-1:page:tips:abc:v6`,
        status: "COMMITTED",
        receivedRows: 1,
        rejectedRows: 0,
      }],
    },
    $transaction: async (callback) => callback(db),
  };
  const acceptedResult = {
      notificationMode: "catchup",
      schemaVersion: 5,
      scanRunId: "scan-bounded-success-1",
      totalAcceptedEvents: 1,
      sourceExhausted: true,
      coverage: {
        purchases: { status: "complete", rejected: 0 },
        tips: { status: "complete", rejected: 0 },
        subscriptions: { status: "complete", rejected: 0 },
        likes: { status: "complete", rejected: 0 },
        comments: { status: "complete", rejected: 0 },
      },
    };
  job.continuation.result = acceptedResult;
  const { completeJob } = loadService({
    db,
    completeNotificationSync: async ({ db: suppliedDb, successful }) => {
      assert.notEqual(suppliedDb, db);
      assert.equal(suppliedDb.jobInstance, db.jobInstance);
      assert.equal(successful, true);
      order.push("sync-finalized");
      return { id: "sync-1" };
    },
    applyJobResult: async () => {
      order.push("compatibility");
      return { type: "catchup_notifications", ok: true };
    },
  });

  const result = await completeJob({
    jobId: job.id,
    userId: "user-1",
    deviceId: "device-1",
    leaseToken: token,
    leaseRevision: 5,
    workId: job.workId,
    result: acceptedResult,
    progress: { current: 1, total: 1, percent: 100 },
  });

  assert.equal(result.job.status, "DONE");
  assert.equal(result.sideEffect.verified, true);
  assert.equal(result.sideEffect.pageProof.reason, "verified");
  assert.equal(result.sideEffect.pageProof.receivedRows, 1);
  assert.equal(result.sideEffect.compatibilityDeferred, true);
  assert.equal(updates.length, 1);
  assert.equal(updates[0].data.status, "DONE");
  assert.deepEqual(order.slice(0, 2), ["done-fence", "sync-finalized"]);
  assert.equal(order.includes("compatibility"), false, "compatibility must not block completion response");
  await new Promise((resolve) => globalThis.setImmediate(resolve));
  assert.equal(order.includes("compatibility"), false, "maintenance consumes durable work after restart");
});


test("bounded notification catch-up cannot become PROVEN when backend page receipts are partial", async () => {
  const token = "bounded-notification-backend-proof-token";
  const now = new Date();
  const job = {
    id: "bounded-notification-backend-proof-job",
    agencyId: "agency-1",
    creatorId: "creator-1",
    jobKey: "catchup_notifications_scan",
    status: "CLAIMED",
    claimedByDeviceId: "device-1",
    leaseTokenHash: tokenHash(token),
    leaseRevision: 6,
    leaseUntil: new Date(now.getTime() + 60_000),
    attempts: 0,
    params: { notificationMode: "catchup", types: ["tips"] },
    workId: "bounded-notification-backend-proof-work",
  };
  const updates = [];
  const failures = [];
  const syncCalls = [];
  const db = {
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1" }) },
    agencyMember: { findFirst: async () => ({ id: "member-1" }) },
    jobInstance: {
      findUnique: async () => job,
      updateMany: async (args) => { updates.push(args); return { count: 1 }; },
    },
    analyticsIngestBatch: {
      findMany: async () => [{
        idempotencyKey: `notification-facts:${job.id}:run:scan-backend-proof-1:page:tips:abc:v6`,
        status: "PARTIAL",
        receivedRows: 1,
        rejectedRows: 1,
      }],
    },
    $transaction: async (callback) => callback(db),
  };
  const { completeJob } = loadService({
    db,
    completeNotificationSync: async ({ successful }) => { syncCalls.push(successful); return { id: "sync-1" }; },
    recordJobFailure: async (args) => { failures.push(args); return {}; },
  });

  const result = await completeJob({
    jobId: job.id,
    userId: "user-1",
    deviceId: "device-1",
    leaseToken: token,
    leaseRevision: 6,
    workId: job.workId,
    result: {
      notificationMode: "catchup",
      schemaVersion: 5,
      scanRunId: "scan-backend-proof-1",
      totalAcceptedEvents: 1,
      sourceExhausted: true,
      coverage: { tips: { status: "complete", rejected: 0 } },
    },
    progress: { percent: 100 },
  });

  assert.equal(result.job.status, "FAILED");
  assert.equal(result.sideEffect.verified, false);
  assert.equal(result.sideEffect.pageProof.reason, "backend_page_receipt_partial");
  assert.deepEqual(syncCalls, [false]);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].terminal, true);
  assert.equal(updates[0].data.status, "FAILED");
});

test("partial notification completion stops without restarting a new FULL generation", async () => {
  const token = "notification-partial-token";
  const now = new Date();
  const job = {
    id: "notification-partial-job",
    agencyId: "agency-1",
    creatorId: "creator-1",
    jobKey: "catchup_notifications_scan",
    status: "CLAIMED",
    claimedByDeviceId: "device-1",
    leaseTokenHash: tokenHash(token),
    leaseRevision: 3,
    leaseUntil: new Date(now.getTime() + 60_000),
    attempts: 0,
    params: { from: "2026-08-01T00:00:00.000Z", to: "2026-08-02T00:00:00.000Z", types: ["tips"] },
    progress: { current: 1, total: 1 },
    continuation: { driverPhase: "complete" },
    workId: "notification-partial-work",
  };
  const updates = [];
  const db = {
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1" }) },
    agencyMember: { findFirst: async () => ({ id: "member-1" }) },
    jobInstance: {
      findUnique: async () => job,
      updateMany: async (args) => { updates.push(args); return { count: 1 }; },
    },
  };
  const acceptedResult = {
      collectorVersion: "notifications-catchup-v3",
      scanRunId: "run-partial-1",
      coverage: {
        purchases: { status: "complete", reason: "source_exhausted", rejected: 0 },
        tips: { status: "partial", reason: "page_limit", rejected: 0, cursorEnd: "tip-cursor-200" },
      },
    };
  job.continuation.result = acceptedResult;
  const { completeJob } = loadService({
    db,
    applyJobResult: async () => ({
      type: "catchup_notifications",
      ok: false,
      summary: {
        analyticsCoverageComplete: false,
        requestedTypes: ["purchases", "tips"],
        collectionCoverageByType: { purchases: "complete", tips: "partial" },
      },
    }),
  });

  const result = await completeJob({
    jobId: job.id,
    userId: "user-1",
    deviceId: "device-1",
    leaseToken: token,
    leaseRevision: 3,
    workId: job.workId,
    result: acceptedResult,
    progress: { current: 1, total: 1, percent: 100 },
  });

  assert.equal(updates.length, 1);
  assert.equal(updates[0].where.leaseRevision, 3);
  assert.equal(updates[0].data.status, "FAILED");
  assert.equal(updates[0].data.attempts, 1);
  assert.equal(updates[0].data.continuation, null);
  assert.equal(updates[0].data.claimedByDeviceId, null);
  assert.equal(updates[0].data.lastError, "notification_scan_partial");
  assert.deepEqual(updates[0].data.params, job.params);
  assert.equal(updates[0].data.params.collectionGeneration, undefined);
  assert.equal("resumeCursors" in updates[0].data.params, false);
  assert.equal("notificationRepairPass" in updates[0].data.params, false);
  assert.equal(updates[0].data.nextRunAt, undefined);
  assert.equal(result.job.status, "FAILED");
});

test("a claimed pre-fix notification repair rotates durably before accepting another page", async () => {
  const item = fixture();
  Object.assign(item.job, { creatorId: "creator-1", jobKey: "catchup_notifications_scan",
    params: { collectionGeneration: "old-notification-run", collectionRequestedAt: "2026-08-01T00:00:00.000Z", types: ["tips"] },
    result: { scanRunId: "old-notification-run", coverage: { subscriptions: { status: "complete" }, tips: { status: "partial" } },
      completionSideEffect: { ok: false, verified: false } },
    continuation: { driverPhase: "execute", jobContinuation: { page: 1 } },
  });
  let chunks = 0;
  const { progressJob, renewLease } = loadService({ ...item, applyJobChunk: async () => { chunks += 1; } });
  const input = { jobId: item.job.id, userId: "user-1", deviceId: "device-1", leaseToken: item.token, leaseRevision: 3 };
  await assert.rejects(progressJob({ ...input, chunkResult: { kind: "notification_facts_page" } }), error => error.code === "JOB_LEASE_STALE");
  assert.equal(chunks, 0, "old page cannot reach the ingest service");
  const { data, where } = item.update();
  assert.equal(data.status, "SCHEDULED");
  assert.deepEqual(data.leaseRevision, { increment: 1 });
  assert.equal(where.leaseTokenHash, item.job.leaseTokenHash);
  assert.equal(data.leaseTokenHash, null);
  assert.equal(data.continuation, null);
  assert.notEqual(data.params.collectionGeneration, "old-notification-run");
  assert.deepEqual(data.params.types, NOTIFICATION_TYPES);
  assert.equal(data.attempts, undefined, "upgrade must not consume a failed attempt");
  await assert.rejects(renewLease({ ...input, leaseMs: 60_000 }), error => error.code === "JOB_NOT_CLAIMED");
});

test("a stale worker cannot rotate a notification repair owned by another lease", async () => {
  const item = fixture();
  Object.assign(item.job, { jobKey: "catchup_notifications_scan", params: { collectionGeneration: "old-run" },
    result: { scanRunId: "old-run", completionSideEffect: { ok: false } } });
  const { renewLease } = loadService(item);
  await assert.rejects(renewLease({ jobId: item.job.id, userId: "user-1", deviceId: "device-1", leaseToken: "stale-token", leaseRevision: 3 }),
    error => error.code === "JOB_LEASE_STALE");
  assert.equal(item.update(), null);
});

for (const type of ['NOTIFICATIONS','FINANCIAL']) test(`first ${type} claim after offline retains its generation and respects the stream's observation bound`, async () => {
  const now=new Date(),old=new Date(+now-90*86400000),jobKey=type==='NOTIFICATIONS'?'catchup_notifications_scan':'financial_transactions_scan';
  const params=require('./analytics-collector-control-service').stampCollectionAuthorityParams({collectionContractVersion:1,collectionType:type,
    collectionMode:'catchup',collectionGeneration:'queued-generation',collectionRequestedAt:old.toISOString(),notificationMode:'catchup',
    notificationNormalizerVersion:'notification-source-v3',types:NOTIFICATION_TYPES,from:'2016-01-01T00:00:00.000Z',stopAtNotificationId:'old-verified-head'},old);
  const candidate={id:'queued-offline',agencyId:'agency-1',creatorId:'creator-1',jobKey,status:'SCHEDULED',leaseRevision:0,attempts:0,
    startedAt:null,continuation:null,params,nextRunAt:old};
  let data;
  const db={
    workerDevice:{findUnique:async()=>({id:'device-1',userId:'user-1',agencyId:'agency-1',lastSeenAt:now})},
    agencyMember:{findFirst:async()=>({id:'member-1',role:'OWNER',roleKey:'owner',assignedCreators:'all',accessEpoch:1})},
    creatorAccount:{findMany:async()=>[{id:'creator-1'}]},deviceCreatorBinding:{findMany:async()=>[{creatorId:'creator-1'}]},
    creatorFinancialCollectionState:{findUnique:async()=>({baselineGeneration:"baseline",baselineVerifiedAt:old,coverageThrough:new Date(+old-86400000)})},financialReceiptRun:{findUnique:async()=>null},$executeRawUnsafe:async()=>1,
    jobInstance:{findMany:async()=>[],findFirst:async()=>candidate,updateMany:async input=>{data=input.data;return{count:1}},
      findUnique:async()=>({...candidate,...data,leaseRevision:1,creator:{id:'creator-1'}})},
  };
  const {claimJob}=loadService({db});
  const result=await claimJob({userId:'user-1',deviceId:'device-1',jobKeys:[jobKey],capabilities:{creatorEventDrivenSyncV2:true,financialWindowReceiptsV1:true,financialTraversalV2:true}});
  assert.equal(result.reason,'claimed');assert.equal(result.job.params.collectionGeneration,params.collectionGeneration);
  assert.equal(result.job.params.collectionAuthorityRequestedAt,params.collectionAuthorityRequestedAt);
  assert(Date.parse(result.job.params.analyticsObservationStartedAt)>=+now);
  if(type==='NOTIFICATIONS') {assert.equal(result.job.params.to,params.to);assert.equal(result.job.params.stopAtNotificationId,'old-verified-head');}
  else {assert.equal(result.job.params.financialWindowGeneration,params.collectionGeneration);assert.equal(+new Date(result.job.params.financialWindows[0].to), +require('./financial-receipt-authority').date(params.endDate));}
});

test("claiming a queued pre-fix repair returns a fresh notification generation and resets only the traversal", async () => {
  const now = new Date();
  const candidate = { id: "queued-old-repair", agencyId: "agency-1", creatorId: "creator-1", jobKey: "catchup_notifications_scan",
    status: "SCHEDULED", leaseRevision: 4, attempts: 2, startedAt: now, progress: { percent: 30 },
    params: { notificationNormalizerVersion: "notification-source-v3", notificationMode: "catchup", types: ["tips"], collectionGeneration: "old-run", collectionRequestedAt: now.toISOString() },
    result: { scanRunId: "old-run", coverage: { tips: { status: "partial" } }, completionSideEffect: { ok: false } },
    continuation: { driverPhase: "execute", jobContinuation: { page: 1 } }, nextRunAt: now,
  };
  let data;
  const db = {
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1", lastSeenAt: now }) },
    agencyMember: { findFirst: async () => ({ id: "member-1", role: "OWNER", roleKey: "owner", assignedCreators: "all", accessEpoch: 1 }) },
    creatorAccount: { findMany: async () => [{ id: "creator-1" }] },
    deviceCreatorBinding: { findMany: async () => [{ creatorId: "creator-1" }] },
    jobInstance: {
      findMany: async () => [], findFirst: async () => candidate,
      updateMany: async (input) => { data = input.data; return { count: 1 }; },
      findUnique: async () => ({ ...candidate, ...data, leaseRevision: 5, creator: { id: "creator-1" } }),
    },
  };
  const { claimJob } = loadService({ db });
  const result = await claimJob({ userId: "user-1", deviceId: "device-1", jobKeys: ["catchup_notifications_scan"], capabilities:{creatorEventDrivenSyncV2:true} });
  assert.equal(result.reason, "claimed");
  assert.notEqual(result.job.params.collectionGeneration, "old-run");
  assert.equal(result.job.params.notificationMode, "catchup");
  assert.deepEqual(result.job.params.types, NOTIFICATION_TYPES);
  assert.equal(result.job.continuation, null);
  assert.equal(data.attempts, undefined, "claim keeps the persisted attempt count");
});

for (const endpoint of ["renewLease", "progressJob", "completeJob"]) {
  for (const mode of ["full", "catchup"]) test(`a narrow ${mode} run rotates before ${endpoint} without a partial marker`, async () => {
    const item = notificationConflictFixture();
    item.job.params = { ...item.job.params, notificationMode: mode, collectionMode: mode, types: ["subscriptions"] };
    item.applyJobChunk = async () => assert.fail("old page must not be ingested");
    item.applyJobResult = async () => assert.fail("old narrowed completion must not publish proof");
    item.completeNotificationSync = async () => assert.fail("old narrowed completion must not advance the frontier");
    const service = loadService(item);
    await assert.rejects(service[endpoint]({ ...item.input, result: {
      schemaVersion: 5, scanRunId: "conflicting-run", notificationMode: mode, sourceExhausted: true,
      totalAcceptedEvents: 0, coverage: { subscriptions: { status: "complete" } },
    } }), error => error.code === "JOB_LEASE_STALE");
    const job = await item.db.jobInstance.findUnique({ where: { id: item.job.id } });
    assert.equal(job.status, "SCHEDULED"); assert.equal(job.attempts, 0);
    assert.equal(job.continuation, null); assert.equal(job.leaseTokenHash, null);
    assert.notEqual(job.params.collectionGeneration, "conflicting-run");
    assert.deepEqual(job.params.types, NOTIFICATION_TYPES);
    assert.equal(job.params.notificationMode, mode);
  });
}

test("manual notification PARTIAL at a proven source boundary stays a visible one-shot DONE", async () => {
  const token = "manual-notification-boundary-token";
  const now = new Date();
  const job = {
    id: "manual-notification-boundary-job",
    agencyId: "agency-1",
    creatorId: "creator-1",
    jobKey: "catchup_notifications_scan",
    status: "CLAIMED",
    claimedByDeviceId: "device-1",
    leaseTokenHash: tokenHash(token),
    leaseRevision: 4,
    leaseUntil: new Date(now.getTime() + 60_000),
    attempts: 0,
    params: {
      manualNotificationScan: true,
      manualNotificationScanVersion: 1,
      notificationMode: "full",
      types: ["tips"],
    },
    continuation: { driverPhase: "complete" },
    workId: "manual-notification-boundary-work",
  };
  const updates = [];
  const failures = [];
  const db = {
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1" }) },
    agencyMember: { findFirst: async () => ({ id: "member-1" }) },
    jobInstance: {
      findUnique: async () => job,
      updateMany: async (args) => { updates.push(args); return { count: 1 }; },
    },
  };
  const acceptedResult = { notificationMode: "full", sourceExhausted: true, allSourceExhausted: true };
  job.continuation.result = acceptedResult;
  const { completeJob } = loadService({
    db,
    applyJobResult: async () => ({
      ok: false,
      verified: false,
      sourceTraversalComplete: true,
      summary: { requestedTypes: ["tips"], collectionCoverageByType: { tips: "partial" } },
    }),
    recordJobFailure: async (args) => { failures.push(args); return {}; },
  });

  const result = await completeJob({
    jobId: job.id, userId: "user-1", deviceId: "device-1", leaseToken: token,
    leaseRevision: 4, workId: job.workId,
    result: acceptedResult,
    progress: { percent: 100 },
  });

  assert.equal(result.job.status, "DONE");
  assert.equal(updates.length, 1);
  assert.equal(updates[0].data.status, "DONE");
  assert.equal(updates[0].data.lastError, "notification_scan_partial");
  assert.equal(failures.length, 0, "manual rejected facts at the source boundary must not start hidden repair");
});

test("manual notification completion stops when the source boundary was not reached", async () => {
  const token = "manual-notification-incomplete-token";
  const now = new Date();
  const job = {
    id: "manual-notification-incomplete-job",
    agencyId: "agency-1",
    creatorId: "creator-1",
    jobKey: "catchup_notifications_scan",
    status: "CLAIMED",
    claimedByDeviceId: "device-1",
    leaseTokenHash: tokenHash(token),
    leaseRevision: 5,
    leaseUntil: new Date(now.getTime() + 60_000),
    attempts: 0,
    params: {
      manualNotificationScan: true,
      manualNotificationScanVersion: 1,
      notificationMode: "full",
      types: ["tips"],
    },
    continuation: { driverPhase: "complete" },
    workId: "manual-notification-incomplete-work",
  };
  const updates = [];
  const failures = [];
  const db = {
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1" }) },
    agencyMember: { findFirst: async () => ({ id: "member-1" }) },
    jobInstance: {
      findUnique: async () => job,
      updateMany: async (args) => { updates.push(args); return { count: 1 }; },
    },
  };
  const acceptedResult = { notificationMode: "full", sourceExhausted: false, allSourceExhausted: false };
  job.continuation.result = acceptedResult;
  const { completeJob } = loadService({
    db,
    applyJobResult: async () => ({
      ok: false,
      verified: false,
      sourceTraversalComplete: false,
      summary: { requestedTypes: ["tips"], collectionCoverageByType: { tips: "partial" } },
    }),
    recordJobFailure: async (args) => { failures.push(args); return {}; },
  });

  const result = await completeJob({
    jobId: job.id, userId: "user-1", deviceId: "device-1", leaseToken: token,
    leaseRevision: 5, workId: job.workId,
    result: acceptedResult,
    progress: { percent: 80 },
  });

  assert.equal(result.job.status, "FAILED");
  assert.equal(updates.length, 1);
  assert.equal(updates[0].data.status, "FAILED");
  assert.equal(updates[0].data.attempts, 1);
  assert.equal(updates[0].data.nextRunAt, undefined);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].terminal, true);
});

test("fifth non-resumable partial notification attempt becomes FAILED instead of looping forever", async () => {
  const token = "notification-terminal-token";
  const now = new Date();
  const job = {
    id: "notification-terminal-job",
    agencyId: "agency-1",
    creatorId: "creator-1",
    jobKey: "catchup_notifications_scan",
    status: "CLAIMED",
    claimedByDeviceId: "device-1",
    leaseTokenHash: tokenHash(token),
    leaseRevision: 11,
    leaseUntil: new Date(now.getTime() + 60_000),
    attempts: 4,
    params: { from: "2026-08-01T00:00:00.000Z", to: "2026-08-02T00:00:00.000Z", types: ["tips"] },
    progress: { current: 1, total: 1 },
    continuation: { driverPhase: "complete" },
    workId: "notification-terminal-work",
  };
  const updates = [];
  const db = {
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1" }) },
    agencyMember: { findFirst: async () => ({ id: "member-1" }) },
    jobInstance: {
      findUnique: async () => job,
      updateMany: async (args) => { updates.push(args); return { count: 1 }; },
    },
  };
  const acceptedResult = { coverage: { tips: { status: "partial", reason: "cursor_stalled", rejected: 0, cursorEnd: "same" } } };
  job.continuation.result = acceptedResult;
  const { completeJob } = loadService({
    db,
    applyJobResult: async () => ({
      ok: false,
      summary: { requestedTypes: ["tips"], collectionCoverageByType: { tips: "partial" } },
    }),
  });

  const result = await completeJob({
    jobId: job.id,
    userId: "user-1",
    deviceId: "device-1",
    leaseToken: token,
    leaseRevision: 11,
    workId: job.workId,
    result: acceptedResult,
    progress: { current: 1, total: 1, percent: 100 },
  });

  assert.equal(updates[0].data.status, "FAILED");
  assert.equal(updates[0].data.attempts, 5);
  assert.equal(updates[0].data.nextRunAt, undefined);
  assert.equal(result.job.status, "FAILED");
  assert.equal(result.job.retryAt, null);
});

// Completion proof/retry semantics now run in the durable server publisher.
// Its real SQL suite covers partial financial/campaign proofs and protocol repair.
for (const jobKey of ["fetch_earnings", "fetch_campaigns", "financial_transactions_scan"]) {
  test(`${jobKey} completion transfers a locked authorized lease into server publication`, async () => {
    const f = fixture(); Object.assign(f.job, { jobKey, creatorId: "creator-1" });
    f.db.analyticsPublication = { findUnique: async () => null };
    let accepted = 0, projected = 0;
    f.applyJobResult = async () => { projected++; };
    f.publication = {
      isAnalyticsPublicationJob: row => row.jobKey === jobKey,
      acceptAnalyticsPublication: async ({ db, job, leaseRevision }) => {
        assert.notEqual(db, f.db); assert.equal(job.id, f.job.id);
        assert.equal(leaseRevision, 3); accepted++;
        return { accepted: true, publicationPending: true, job: { id: job.id, status: "PUBLISHING" } };
      },
    };
    const result = await loadService(f).completeJob({ jobId: f.job.id, userId: "user-1", deviceId: "device-1", leaseToken: f.token, leaseRevision: 3, result: {} });
    assert.equal(result.job.status, "PUBLISHING"); assert.equal(accepted, 1); assert.equal(projected, 0);
    await assert.rejects(() => loadService(f).completeJob({ jobId: f.job.id, userId: "user-1", deviceId: "device-1", leaseToken: "stale", leaseRevision: 3, result: {} }));
    assert.equal(accepted, 1, "stale lease cannot publish an intent");
  });
}
test("disabled actor cannot transfer an analytics lease to server publication", async () => {
  const f = fixture(); Object.assign(f.job, { jobKey: "fetch_earnings", creatorId: "creator-1" });
  f.disabledUser = true; let accepted = false;
  f.publication = { isAnalyticsPublicationJob: () => true, acceptAnalyticsPublication: async () => { accepted = true; } };
  await assert.rejects(() => loadService(f).completeJob({ jobId: f.job.id, userId: "user-1", deviceId: "device-1", leaseToken: f.token, leaseRevision: 3, result: {} }), e => e.code === "EXECUTION_ACCESS_REVOKED");
  assert.equal(accepted, false);
});

test("claim fence cancels a legacy no-mode notification FULL once historical baseline is verified", async () => {
  const now = new Date();
  const candidate = {
    id: "legacy-no-mode-full", jobKey: "catchup_notifications_scan", scope: "creator", creatorId: "creator-1", agencyId: "agency-1",
    idempotencyKey: "legacy-no-mode", params: { reason: "legacy_pre_mode_build" }, priority: 100, attempts: 0,
    leaseRevision: 1, startedAt: null, workId: null, continuation: null, progress: null,
  };
  let candidateReads = 0;
  let cancellation = null;
  const db = {
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1", lastSeenAt: now }) },
    agencyMember: { findFirst: async () => ({ id: "member-1", role: "OWNER", roleKey: "owner", assignedCreators: "all" }) },
    creatorAccount: { findMany: async () => [{ id: "creator-1" }] },
    deviceCreatorBinding: { findMany: async () => [{ creatorId: "creator-1" }] },
    creatorNotificationSyncState: { findUnique: async () => ({ fullBackfillCompletedAt: new Date("2026-08-08T00:00:00.000Z"), normalizerVersion: "notification-source-v3", fullBackfillVerifiedAt: new Date("2026-08-08T00:01:00.000Z") }) },
    jobInstance: {
      findFirst: async () => (candidateReads++ === 0 ? candidate : null),
      updateMany: async (args) => {
        if (args.where?.id === candidate.id) { cancellation = args; return { count: 1 }; }
        return { count: 0 };
      },
    },
  };
  const { claimJob } = loadService({ db });
  const result = await claimJob({ userId: "user-1", deviceId: "device-1", leaseMs: 60_000, jobKeys: ["catchup_notifications_scan"], capabilities:{creatorEventDrivenSyncV2:true} });
  assert.equal(result.job, null);
  assert.equal(result.reason, "no-work");
  assert.equal(cancellation.data.status, "CANCELLED");
  assert.equal(cancellation.data.lastError, "superseded_by_existing_notification_history");
});

test("renew fence kills an already claimed legacy no-mode notification FULL after verified baseline appears", async () => {
  const token = "legacy-no-mode-renew-token";
  const now = new Date();
  const job = {
    id: "legacy-no-mode-renew", agencyId: "agency-1", creatorId: "creator-1", jobKey: "catchup_notifications_scan",
    status: "CLAIMED", claimedByDeviceId: "device-1", leaseTokenHash: tokenHash(token), leaseRevision: 5,
    leaseUntil: new Date(now.getTime() + 60_000), params: { reason: "legacy_pre_mode_build" }, continuation: null, progress: null,
  };
  let cancellation = null;
  const db = {
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1" }) },
    agencyMember: { findFirst: async () => ({ id: "member-1" }) },
    creatorNotificationSyncState: { findUnique: async () => ({ fullBackfillCompletedAt: new Date("2026-08-08T00:00:00.000Z"), normalizerVersion: "notification-source-v3", fullBackfillVerifiedAt: new Date("2026-08-08T00:01:00.000Z") }) },
    jobInstance: {
      findUnique: async () => job,
      updateMany: async (args) => { cancellation = args; return { count: 1 }; },
    },
  };
  const { renewLease } = loadService({ db });
  await assert.rejects(
    renewLease({ jobId: job.id, userId: "user-1", deviceId: "device-1", leaseToken: token, leaseRevision: 5, leaseMs: 60_000 }),
    (error) => error?.code === "JOB_SUPERSEDED" && error?.status === 409,
  );
  assert.equal(cancellation.data.status, "CANCELLED");
  assert.equal(cancellation.data.lastError, "superseded_by_existing_notification_history");
});

test("future-poisoned notification baseline cannot cancel a repair FULL lease", async () => {
  const token = "future-poisoned-full-token";
  const now = new Date();
  const job = {
    id: "future-poisoned-full-renew", agencyId: "agency-1", creatorId: "creator-1", jobKey: "catchup_notifications_scan",
    status: "CLAIMED", claimedByDeviceId: "device-1", leaseTokenHash: tokenHash(token), leaseRevision: 2,
    leaseUntil: new Date(now.getTime() + 60_000), params: { notificationMode: "full", reason: "repair" }, continuation: null, progress: null,
  };
  let update = null;
  const db = {
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1" }) },
    agencyMember: { findFirst: async () => ({ id: "member-1" }) },
    creatorNotificationSyncState: { findUnique: async () => ({ normalizerVersion: "notification-source-v3", fullBackfillVerifiedAt: new Date("2099-01-01T00:00:00.000Z") }) },
    jobInstance: {
      findUnique: async () => job,
      updateMany: async (args) => { update = args; return { count: 1 }; },
    },
  };
  const { renewLease } = loadService({ db });
  const result = await renewLease({ jobId: job.id, userId: "user-1", deviceId: "device-1", leaseToken: token, leaseRevision: 2, leaseMs: 60_000 });
  assert.equal(result.status, "CLAIMED");
  assert.ok(update.data.leaseUntil instanceof Date);
  assert.equal(update.data.status, undefined);
});

test("explicitly forced notification FULL is exempt from the legacy-mode lease fence", async () => {
  const token = "forced-full-token";
  const now = new Date();
  const job = {
    id: "forced-full-renew", agencyId: "agency-1", creatorId: "creator-1", jobKey: "catchup_notifications_scan",
    status: "CLAIMED", claimedByDeviceId: "device-1", leaseTokenHash: tokenHash(token), leaseRevision: 2,
    leaseUntil: new Date(now.getTime() + 60_000), params: { forceNotificationFullRebuild: true }, continuation: null, progress: null,
  };
  let update = null;
  const db = {
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1" }) },
    agencyMember: { findFirst: async () => ({ id: "member-1" }) },
    creatorNotificationSyncState: { findUnique: async () => ({ normalizerVersion: "notification-source-v3", fullBackfillVerifiedAt: new Date("2026-08-08T00:00:00.000Z") }) },
    jobInstance: {
      findUnique: async () => job,
      updateMany: async (args) => { update = args; return { count: 1 }; },
    },
  };
  const { renewLease } = loadService({ db });
  const result = await renewLease({ jobId: job.id, userId: "user-1", deviceId: "device-1", leaseToken: token, leaseRevision: 2, leaseMs: 60_000 });
  assert.equal(result.status, "CLAIMED");
  assert.ok(update.data.leaseUntil instanceof Date);
  assert.equal(update.data.status, undefined);
});

test("Audit13 generic completion writes nothing when another worker reclaimed before reservation", async () => {
  const item = fixture();
  item.job.jobKey = "traffic_sources_scan";
  let projectorCalls = 0;
  item.db.jobInstance.updateMany = async () => ({ count: 0 });
  const { completeJob } = loadService({
    db: item.db,
    applyJobResult: async () => { projectorCalls += 1; return { ok: true }; },
  });

  await assert.rejects(
    completeJob({
      jobId: item.job.id,
      userId: "user-1",
      deviceId: "device-1",
      leaseToken: item.token,
      leaseRevision: 3,
      workId: "stale-worker-a",
      result: { sources: [{ id: "stale" }] },
      progress: { percent: 100 },
    }),
    (error) => error?.code === "JOB_LEASE_STALE",
  );
  assert.equal(projectorCalls, 0, "stale worker must not enter the durable projector after losing completion reservation");
});

test("Audit13 generic completion reservation, projector and terminal commit share one transaction client", async () => {
  const item = fixture();
  item.job.jobKey = "traffic_sources_scan";
  const order = [];
  let updates = 0;
  item.db.jobInstance.updateMany = async () => {
    updates += 1;
    order.push(updates === 1 ? "reserved" : "completed");
    return { count: 1 };
  };
  const { completeJob } = loadService({
    db: item.db,
    applyJobResult: async ({ db }) => {
      assert.notEqual(db, item.db);
      assert.equal(db.jobInstance, item.db.jobInstance, "projector must use the completion transaction client");
      order.push("projection");
      return { ok: true, type: "traffic" };
    },
  });

  const result = await completeJob({
    jobId: item.job.id,
    userId: "user-1",
    deviceId: "device-1",
    leaseToken: item.token,
    leaseRevision: 3,
    workId: "worker-a",
    result: { sources: [] },
    progress: { percent: 100 },
  });
  assert.deepEqual(order, ["reserved", "projection", "completed"]);
  assert.equal(result.job.status, "DONE");
});

test("Audit13 renew rechecks execution access with a transaction row lock before lease mutation", async () => {
  const item = fixture();
  item.job.creatorId = "creator-1";
  item.job.leaseMemberId = "member-1";
  item.job.leaseAccessEpoch = 7;
  const locks = [];
  const { renewLease } = loadService({ ...item, assertExecutionAccessFence: async (input) => { locks.push(input.lock === true); return { ok: true }; } });
  await renewLease({ jobId: item.job.id, userId: "user-1", deviceId: "device-1", leaseToken: item.token, leaseRevision: 3, leaseMs: 60_000 });
  assert.deepEqual(locks, [true]);
});

test("Audit13 cooperative release rechecks execution access with a transaction row lock before reschedule", async () => {
  const item = fixture();
  item.job.creatorId = "creator-1";
  item.job.leaseMemberId = "member-1";
  item.job.leaseAccessEpoch = 7;
  const locks = [];
  const { releaseJob } = loadService({ ...item, assertExecutionAccessFence: async (input) => { locks.push(input.lock === true); return { ok: true }; } });
  await releaseJob({ jobId: item.job.id, userId: "user-1", deviceId: "device-1", leaseToken: item.token, leaseRevision: 3, reason: "context unavailable" });
  assert.deepEqual(locks, [true]);
});

test("Audit13 failure report rechecks execution access with a transaction row lock before domain projection", async () => {
  const item = fixture();
  item.job.creatorId = "creator-1";
  item.job.leaseMemberId = "member-1";
  item.job.leaseAccessEpoch = 7;
  const locks = [];
  const { failJob } = loadService({ ...item, assertExecutionAccessFence: async (input) => { locks.push(input.lock === true); return { ok: true }; } });
  await failJob({ jobId: item.job.id, userId: "user-1", deviceId: "device-1", leaseToken: item.token, leaseRevision: 3, error: "temporary", retryable: true });
  assert.deepEqual(locks, [true]);
});

test("job claim lease timestamps use PostgreSQL authority instead of replica wall clock", async () => {
  const authorityNow = new Date("2035-04-05T06:07:08.900Z");
  const candidate = {
    id: "job-db-clock-claim", jobKey: "fetch_campaigns", scope: "creator", creatorId: "creator-1", agencyId: "agency-1",
    idempotencyKey: "db-clock-claim", params: {
      knownCampaignFanCounts: { "campaign-old": 999999 },
      knownClaimersByCampaign: { "campaign-old": ["fan-1", "fan-2"] },
      knownClaimerFrontierHashes: {
        "campaign-keep": "a".repeat(64),
        "campaign-invalid": "not-a-hash",
      },
    }, priority: 90, attempts: 0, leaseRevision: 4,
    startedAt: null, workId: null, continuation: null, progress: null, status: "SCHEDULED",
    nextRunAt: new Date("2035-04-05T06:00:00.000Z"),
  };
  let updateData = null;
  const db = {
    $queryRawUnsafe: async (sql) => {
      assert.match(String(sql), /clock_timestamp\(\)/);
      return [{ authorityNow }];
    },
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1", lastSeenAt: authorityNow }) },
    agencyMember: { findFirst: async () => ({ id: "member-1", role: "OWNER", roleKey: "owner", assignedCreators: "all", accessEpoch: 1 }) },
    creatorAccount: { findMany: async () => [{ id: "creator-1" }] },
    deviceCreatorBinding: { findMany: async () => [{ creatorId: "creator-1" }] },
    jobInstance: {
      findMany: async () => [],
      findFirst: async () => candidate,
      updateMany: async ({ data }) => { updateData = data; return { count: 1 }; },
      findUnique: async () => ({
        ...candidate, ...updateData, status: "CLAIMED", claimedByDeviceId: "device-1",
        leaseRevision: 5, creator: { id: "creator-1" },
      }),
    },
  };
  const { claimJob } = loadService({ db });
  const result = await claimJob({ userId: "user-1", deviceId: "device-1", leaseMs: 60_000, jobKeys: ["fetch_campaigns"], capabilities: {creatorEventDrivenSyncV2:true, campaignCausalObservationV1: true, campaignServerFanRefreshV1: true, campaignResumablePaginationV1: true, campaignFreshnessCoverageV1: true, campaignOrderIndependentTraversalV1: true, campaignSegmentedFairTraversalV1: true, campaignFrontierSchedulingV1: true, campaignDirectoryReuseV1: true, campaignBoundedTraversalV1: true, campaignTraversalAuthorityV1: true, campaignSourceValidationV1: true, campaignFairPagesV1: true } });
  assert.equal(result.reason, "claimed");
  assert.equal(updateData.claimedAt.toISOString(), authorityNow.toISOString());
  assert.equal(updateData.startedAt.toISOString(), authorityNow.toISOString());
  assert.equal(updateData.leaseUntil.toISOString(), new Date(authorityNow.getTime() + 60_000).toISOString());
  assert.deepEqual(updateData.params, {
    observationTokenVersion: 1,
    observationReadLeaseVersion: 1,
    campaignResumablePaginationVersion: 1,
    campaignFreshnessCoverageVersion: 1,
    campaignOrderIndependentTraversalVersion: 1,
    campaignSegmentedFairTraversalVersion: 1,
    campaignFrontierSchedulingVersion: 1,
    campaignDirectoryReuseVersion: 1,
    campaignBoundedTraversalVersion: 1,
    campaignTraversalAuthorityVersion: 1,
    campaignFairPagesVersion: 1,
    sourceValidationVersion: 1,
  }, "legacy queued campaign jobs must drop provider-order catch-up hints/page caps and upgrade to current causal/resumable/order-independent protocol at claim time");
});


test("Campaign claim sets active physical claim generation before SCHEDULED to CLAIMED mutation in the same transaction", async () => {
  const authorityNow = new Date("2041-02-03T04:05:06.000Z");
  const candidate = {
    id: "campaign-claim-generation", jobKey: "fetch_campaigns", scope: "creator", creatorId: "creator-1", agencyId: "agency-1",
    idempotencyKey: "campaign-claim-generation", params: {}, priority: 80, attempts: 0, leaseRevision: 2, startedAt: null, workId: null, continuation: null, progress: null,
  };
  const events = [];
  let updateData = null;
  const db = {
    async $queryRawUnsafe(sql, ...args) {
      const text = String(sql);
      if (/clock_timestamp\(\)/.test(text)) return [{ authorityNow }];
      if (/set_config/.test(text)) { events.push(["marker", ...args]); return [{ campaignClaimGeneration: "17" }]; }
      throw new Error(`unexpected SQL: ${text}`);
    },
    systemSetting: {
      findUnique: async () => ({ value: { active: true, writerGenerationActive: true, claimGenerationActive: true, writerGeneration: 17 } }),
    },
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1", lastSeenAt: authorityNow }) },
    agencyMember: { findFirst: async () => ({ id: "member-1", role: "OWNER", roleKey: "owner", assignedCreators: "all", accessEpoch: 1 }) },
    creatorAccount: { findMany: async () => [{ id: "creator-1" }] },
    deviceCreatorBinding: { findMany: async () => [{ creatorId: "creator-1" }] },
    jobInstance: {
      findMany: async () => [],
      findFirst: async () => candidate,
      updateMany: async ({ data }) => { events.push(["update"]); updateData = data; return { count: 1 }; },
      findUnique: async () => ({ ...candidate, ...updateData, status: "CLAIMED", leaseRevision: 3, creator: { id: "creator-1" } }),
    },
  };
  db.$transaction = async (work, options) => {
    events.push(["tx", options]);
    return work(db);
  };
  const { claimJob } = loadService({ db });
  const result = await claimJob({
    userId: "user-1", deviceId: "device-1", leaseMs: 60_000, jobKeys: ["fetch_campaigns"],
    capabilities: {creatorEventDrivenSyncV2:true, campaignCausalObservationV1: true, campaignServerFanRefreshV1: true, campaignResumablePaginationV1: true, campaignFreshnessCoverageV1: true, campaignOrderIndependentTraversalV1: true, campaignSegmentedFairTraversalV1: true, campaignFrontierSchedulingV1: true, campaignDirectoryReuseV1: true, campaignBoundedTraversalV1: true, campaignTraversalAuthorityV1: true, campaignSourceValidationV1: true, campaignFairPagesV1: true },
  });
  assert.equal(result.reason, "claimed");
  const markerAt = events.findIndex((event) => event[0] === "marker");
  const updateAt = events.findIndex((event) => event[0] === "update");
  assert.ok(markerAt >= 0 && updateAt > markerAt, "claim generation marker must be installed before the claim row mutation");
  assert.equal(events[markerAt][1], "onlinod.campaign_claim_generation");
  assert.equal(events[markerAt][2], "17");
});

test("cooperative job retry timing uses PostgreSQL authority instead of replica wall clock", async () => {
  const authorityNow = new Date("2037-08-09T10:11:12.345Z");
  const item = fixture();
  item.db.$queryRawUnsafe = async (sql) => {
    assert.match(String(sql), /clock_timestamp\(\)/);
    return [{ authorityNow }];
  };
  const { releaseJob } = loadService(item);
  const result = await releaseJob({
    jobId: item.job.id, userId: "user-1", deviceId: "device-1", leaseToken: item.token,
    leaseRevision: 3, reason: "worker stopped", runAfterMs: 7_000,
  });
  const update = item.update();
  const expected = new Date(authorityNow.getTime() + 7_000);
  assert.equal(new Date(update.data.nextRunAt).toISOString(), expected.toISOString());
  assert.equal(update.data.progress.waitingSince, authorityNow.toISOString());
  assert.equal(update.data.progress.retryAt, expected.toISOString());
  assert.equal(result.retryAt.toISOString(), expected.toISOString());
});

test("job lease execution path has no process wall-clock comparisons after claim arbitration begins", () => {
  const fs = require("node:fs");
  const source = fs.readFileSync(require.resolve("./job-lease-service"), "utf8");
  const leasePath = source.slice(source.indexOf("async function sweepExpiredLeases"));
  assert.match(leasePath, /dbAuthorityNow/);
  assert.doesNotMatch(leasePath, /Date\.now\(\)/);
  assert.doesNotMatch(leasePath, /const now = new Date\(\)/);
  assert.doesNotMatch(leasePath, /leaseUntil\.getTime\(\) <= Date\.now\(\)/);
});


test("job claim creator capability freshness uses the same PostgreSQL authority as lease arbitration", async () => {
  const authorityNow = new Date("2039-03-04T05:06:07.800Z");
  let bindingWhere = null;
  const db = {
    $queryRawUnsafe: async (sql) => {
      assert.match(String(sql), /clock_timestamp\(\)/);
      return [{ authorityNow }];
    },
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1", lastSeenAt: authorityNow }) },
    agencyMember: { findFirst: async () => ({ id: "member-1", role: "OWNER", roleKey: "owner", assignedCreators: "all", accessEpoch: 1 }) },
    creatorAccount: { findMany: async () => [{ id: "creator-1" }] },
    deviceCreatorBinding: { findMany: async ({ where }) => { bindingWhere = where; return [{ creatorId: "creator-1" }]; } },
    jobInstance: { findMany: async () => [], findFirst: async () => null },
  };
  const { claimJob } = loadService({ db });
  const result = await claimJob({ userId: "user-1", deviceId: "device-1", leaseMs: 60_000, jobKeys: ["fetch_campaigns"], capabilities: {creatorEventDrivenSyncV2:true, campaignCausalObservationV1: true, campaignServerFanRefreshV1: true, campaignResumablePaginationV1: true, campaignFreshnessCoverageV1: true, campaignOrderIndependentTraversalV1: true, campaignSegmentedFairTraversalV1: true, campaignFrontierSchedulingV1: true, campaignDirectoryReuseV1: true, campaignBoundedTraversalV1: true, campaignTraversalAuthorityV1: true, campaignSourceValidationV1: true, campaignFairPagesV1: true } });
  assert.equal(result.reason, "no-work");
  assert.equal(bindingWhere.lastSeenAt.gte.toISOString(), new Date(authorityNow.getTime() - 2 * 60_000).toISOString());
  assert.equal(bindingWhere.lastSeenAt.lte.toISOString(), new Date(authorityNow.getTime() + 5 * 60_000).toISOString());
});

for (const missing of ["creatorEventDrivenSyncV2", "campaignBoundedTraversalV1", "campaignTraversalAuthorityV1", "campaignFairPagesV1", "campaignSourceValidationV1"]) {
  test(`Campaign claim without ${missing} never reaches a lease mutation`, async () => {
    const authorityNow = new Date("2039-03-04T05:06:07.800Z");
    const capabilities = {creatorEventDrivenSyncV2:true, campaignCausalObservationV1: true, campaignServerFanRefreshV1: true, campaignResumablePaginationV1: true,
      campaignFreshnessCoverageV1: true, campaignOrderIndependentTraversalV1: true, campaignSegmentedFairTraversalV1: true,
      campaignFrontierSchedulingV1: true, campaignDirectoryReuseV1: true, campaignBoundedTraversalV1: true,
      campaignTraversalAuthorityV1: true, campaignSourceValidationV1: true, campaignFairPagesV1: true };
    delete capabilities[missing];
    const db = {
      $queryRawUnsafe: async () => [{ authorityNow }],
      workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1", lastSeenAt: authorityNow }) },
      agencyMember: { findFirst: async () => ({ id: "member-1", role: "OWNER", roleKey: "owner", assignedCreators: "all", accessEpoch: 1 }) },
      creatorAccount: { findMany: async () => [{ id: "creator-1" }] },
      deviceCreatorBinding: { findMany: async () => [{ creatorId: "creator-1" }] },
      jobInstance: { findMany: async () => [], findFirst: async () => assert.fail("incompatible worker must not select work"), updateMany: async () => assert.fail("incompatible worker must not receive a lease") },
    };
    const { claimJob } = loadService({ db });
    assert.equal((await claimJob({ userId: "user-1", deviceId: "device-1", leaseMs: 60000, jobKeys: ["fetch_campaigns"], capabilities })).reason, "no-capabilities");
  });
}

test("job claim rejects future-poisoned device heartbeat before creator capability admission", async () => {
  const authorityNow = new Date("2039-03-04T05:06:07.800Z");
  const db = {
    $queryRawUnsafe: async () => [{ authorityNow }],
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1", lastSeenAt: new Date(authorityNow.getTime() + 20 * 60_000) }) },
    agencyMember: { findFirst: async () => ({ id: "member-1", role: "OWNER", roleKey: "owner", assignedCreators: "all", accessEpoch: 1 }) },
    jobInstance: { findMany: async () => [] },
  };
  const { claimJob } = loadService({ db });
  const result = await claimJob({ userId: "user-1", deviceId: "device-1", leaseMs: 60_000, jobKeys: ["fetch_campaigns"], capabilities: {creatorEventDrivenSyncV2:true, campaignCausalObservationV1: true, campaignServerFanRefreshV1: true, campaignResumablePaginationV1: true, campaignFreshnessCoverageV1: true, campaignOrderIndependentTraversalV1: true, campaignSegmentedFairTraversalV1: true } });
  assert.equal(result.reason, "device-stale");
});

test("Current Campaign server no-progress signal advances to the next Campaign and marks only this traversal truncated", async () => {
  const token = "lease-token";
  const now = new Date();
  const job = {
    id: "campaign-no-progress", agencyId: "agency-1", creatorId: "creator-1", jobKey: "fetch_campaigns",
    status: "CLAIMED", claimedByDeviceId: "device-1", leaseTokenHash: tokenHash(token), leaseRevision: 11,
    leaseUntil: new Date(now.getTime() + 60_000), attempts: 0, progress: { current: 0 },
    continuation: { driverPhase: "execute", jobContinuation: { collectorVersion: "campaigns-v12", campaignIndex: 0, truncated: false } },
    workId: "campaign-work", params: {},
  };
  let updatePayload = null;
  const db = {
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1" }) },
    agencyMember: { findFirst: async () => ({ id: "member-1" }) },
    jobInstance: {
      findUnique: async () => job,
      updateMany: async () => ({ count: 1 }),
      update: async ({ data }) => {
        updatePayload = data;
        return { ...job, continuation: data.continuation, progress: { current: 1 }, leaseUntil: new Date(now.getTime() + 120_000) };
      },
    },
    $transaction: async (callback) => callback(db),
  };
  const { progressJob } = loadService({
    db,
    applyJobChunk: async () => ({ serverNoProgressDetected: true, externalCampaignId: "campaign-a" }),
  });
  const requested = {
    driverPhase: "execute",
    jobContinuation: {
      collectorVersion: "campaigns-v11",
      phase: "claimers",
      campaigns: [{ id: "campaign-a", scanClaimers: true }, { id: "campaign-b", scanClaimers: true }],
      campaignIndex: 0,
      claimerOffset: 500_050,
      claimerPage: 10_001,
      claimerBatchCount: 10_001,
      fanValuesDiscovered: 123,
      truncated: false,
    },
  };
  const result = await progressJob({
    jobId: job.id, userId: "user-1", deviceId: "device-1", leaseToken: token, leaseRevision: 11,
    leaseMs: 60_000, workId: "campaign-work", progress: { current: 1 }, continuation: requested,
    chunkResult: { kind: "campaign_claimers_page", externalCampaignId: "campaign-a" },
  });
  assert.equal(updatePayload.continuation.jobContinuation.campaignIndex, 1);
  assert.equal(updatePayload.continuation.jobContinuation.claimerOffset, 0);
  assert.equal(updatePayload.continuation.jobContinuation.claimerPage, 0);
  assert.equal(updatePayload.continuation.jobContinuation.claimerBatchCount, 10_001);
  assert.equal(updatePayload.continuation.jobContinuation.truncated, true);
  assert.deepEqual(result.continuation, updatePayload.continuation);
});

test("Campaign claim rejects a worker missing resumable-pagination capability before leasing work", async () => {
  const authorityNow = new Date("2040-01-02T03:04:05.000Z");
  let candidateReads = 0;
  const db = {
    $queryRawUnsafe: async () => [{ authorityNow }],
    workerDevice: { findUnique: async () => ({ id: "device-1", userId: "user-1", agencyId: "agency-1", lastSeenAt: authorityNow }) },
    agencyMember: { findFirst: async () => ({ id: "member-1", role: "OWNER", roleKey: "owner", assignedCreators: "all", accessEpoch: 1 }) },
    creatorAccount: { findMany: async () => [{ id: "creator-1" }] },
    deviceCreatorBinding: { findMany: async () => [{ creatorId: "creator-1" }] },
    jobInstance: {
      findMany: async () => [],
      findFirst: async () => { candidateReads += 1; return null; },
    },
  };
  const { claimJob } = loadService({ db });
  const result = await claimJob({
    userId: "user-1", deviceId: "device-1", leaseMs: 60_000, jobKeys: ["fetch_campaigns"],
    capabilities: {creatorEventDrivenSyncV2:true, campaignCausalObservationV1: true, campaignServerFanRefreshV1: true },
  });
  assert.equal(result.reason, "no-capabilities");
  assert.equal(candidateReads, 0, "an old v9 worker must not even enter Campaign candidate arbitration");
});

for (const command of ["renewLease", "progressJob", "completeJob", "acquireJobFanObservationReadLease", "issueFanObservationToken"]) {
  test(`I3 ${command} rejects a lease that expires while access locks wait`, async () => {
    const item = fixture();
    const start = new Date("2040-01-01T00:00:00Z");
    let clock = start;
    item.job.leaseUntil = new Date(start.getTime() + 1000);
    item.job.creatorId = "creator-1";
    item.job.jobKey = "fan_data_point_refresh";
    item.job.params = { observationReadLeaseVersion: 1 };
    item.db.$queryRawUnsafe = async (sql) => {
      assert.match(sql, /clock_timestamp/);
      return [{ authorityNow: clock }];
    };
    item.assertExecutionAccessFence = async ({ lock }) => { if (lock) clock = new Date(start.getTime() + 5000); return { ok: true }; };
    let applied = false;
    item.applyJobResult = item.applyJobChunk = async () => { applied = true; return {}; };
    const service = loadService(item);
    await assert.rejects(() => service[command]({ jobId: item.job.id, userId: "user-1", deviceId: "device-1",
      leaseToken: item.token, leaseRevision: 3, purpose: "fan_data_point_refresh", requestId: "req-expiry", subjects: ["fan-1"] }),
    { code: "JOB_LEASE_EXPIRED" });
    assert.equal(item.update(), null);
    assert.equal(applied, false);
  });
}

test("I3 renewal deadline is computed from time after locks, not request admission", async () => {
  const item = fixture();
  const start = new Date("2040-01-01T00:00:00Z");
  let clock = start;
  item.job.leaseUntil = new Date(start.getTime() + 120000);
  item.db.$queryRawUnsafe = async () => [{ authorityNow: clock }];
  item.assertExecutionAccessFence = async () => { clock = new Date(start.getTime() + 5000); return { ok: true }; };
  const service = loadService(item);
  const result = await service.renewLease({ jobId: item.job.id, userId: "user-1", deviceId: "device-1",
    leaseToken: item.token, leaseRevision: 3, leaseMs: 30000 });
  assert.equal(result.leaseUntil.toISOString(), "2040-01-01T00:00:35.000Z");
});

test('busy keepalive skips the locked job without a PostgreSQL error or a false lease loss, then renews the same lease', async () => {
  const item = fixture(), before = structuredClone(item.job);
  item.db.$executeRawUnsafe = async () => 1;
  item.db.$queryRawUnsafe = async () => [{ authorityNow: new Date() }];
  let busy = true, rolledBack = false;
  item.jobLockProbe = async sql => { assert.match(sql, /FOR UPDATE SKIP LOCKED$/); assert.doesNotMatch(sql, /NOWAIT/); return busy ? [] : [item.job]; };
  item.afterRollback = () => { rolledBack = true; };
  const { renewLease } = loadService(item);
  const input = { jobId: item.job.id, userId: 'user-1', deviceId: 'device-1', leaseToken: item.token, leaseRevision: 3 };
  await assert.rejects(() => renewLease(input), error => error.code === 'JOB_LEASE_BUSY' && error.status === 503 && error.retryable && error.retryAfterMs === 1000);
  assert.equal(rolledBack, true); assert.equal(item.update(), null); assert.deepEqual(item.job, before);
  busy = false;
  const response = await renewLease(input);
  assert(response.leaseUntil instanceof Date); assert.equal(item.update().where.leaseRevision, 3);
});

test('a deleted job is not misreported as temporary lock contention', async () => {
  const item = fixture(); let reads = 0;
  item.db.jobInstance.findUnique = async () => ++reads === 1 ? item.job : null;
  item.db.$executeRawUnsafe = async () => 1;
  item.db.$queryRawUnsafe = async () => [];
  item.jobLockProbe = async () => [];
  const { renewLease } = loadService(item);
  await assert.rejects(() => renewLease({ jobId: item.job.id, userId: 'user-1', deviceId: 'device-1', leaseToken: item.token, leaseRevision: 3 }), error => error.code === 'JOB_NOT_FOUND' && error.status === 404);
  assert.equal(item.update(), null);
});

function subscriberLeaseFixture() {
  const item = notificationConflictFixture(); item.job.jobKey = 'subscriber_directory_scan';
  item.job.params = { scanRunId: 'subscriber-run', observationReadLeaseVersion: 1 };
  item.input.chunkResult = { kind: 'subscriber_directory_page', scanRunId: 'subscriber-run' };
  item.db.jobInstance.update = async ({ data }) => { Object.assign(item.job, data); return { ...item.job }; };
  return item;
}

test('Subscriber checkpoint and unique counts come from committed page authority', async () => {
  const item = subscriberLeaseFixture();
  item.applyJobChunk = async () => ({ duplicate: false, nextOffset: 9, scannedCount: 5, pageCount: 3, hasMore: true });
  const { progressJob } = loadService(item);
  const result = await progressJob({ ...item.input, continuation: { driverPhase: 'complete', result: { scanned: 999 } } });
  assert.deepEqual(result.continuation, { driverPhase: 'execute', jobContinuation: { offset: 9, scanned: 5, pages: 3 } });
  assert.equal(result.progress.current, 5);
});

function collectorRetryFixture(source, variant = 'advance') {
  const item = notificationConflictFixture();
  item.job.attempts = 4;
  item.job.continuation = null;
  item.db.jobInstance.update = async ({ data }) => { Object.assign(item.job, data); return { ...item.job }; };
  item.db.$executeRawUnsafe = async () => 1;
  let effect;
  if (source === 'financial') {
    item.job.jobKey = 'financial_transactions_scan';
    item.job.params = { financialReceiptVersion: 1, collectionMode: 'full', collectionGeneration: 'retry-source' };
    item.input.chunkResult = { kind: variant === 'chart' ? 'financial_chart_total' : 'financial_transactions_page' };
    effect = { type: item.input.chunkResult.kind, financialContinuation: { driverPhase: 'execute', jobContinuation: { page: 1, marker: 'older' } } };
    if (variant === 'replay') effect.replay = true;
    if (variant === 'superseded') effect.superseded = true;
    if (variant === 'unchanged') effect.financialContinuation = { driverPhase: 'execute', jobContinuation: null };
    item.input.continuation = effect.financialContinuation;
  } else if (source === 'campaigns') {
    item.job.jobKey = 'fetch_campaigns';
    item.job.params = { sourceValidationVersion: 1, campaignTraversalAuthorityVersion: 1, collectionMode: 'full', collectionGeneration: 'retry-source', collectionRequestedAt: '2026-10-01T00:00:00Z' };
    const current = { sourceValidationVersion: 1, collectorVersion: 'campaigns-v13', scanRunId: 'retry-source', scanStartedAt: '2026-10-01T00:00:00.000Z', phase: 'campaigns',
      campaignMode: 'full', offset: 0, page: 0, campaigns: [], segmentCursor: null, segmentRequestCursor: null, segmentHasMore: false,
      campaignIndex: 0, claimerOffset: 0, claimerPage: 0, claimerRejected: 0, directorySourceExhausted: false, campaignPagesComplete: false,
      truncated: false, totalCampaignCount: 0, campaignBatchCount: 0, claimerBatchCount: 0, campaignScannerRejected: 0, claimerScannerRejected: 0 };
    item.input.chunkResult = variant === 'segment' ? { sourceValidationVersion: 1, kind: 'campaign_directory_segment' }
      : { sourceValidationVersion: 1, kind: 'campaigns_page', sourceRowCount: 1, sourceHasMore: true, pageNumber: 1, sourceOffset: 0, scannerRejected: 0, campaigns: [{ externalCampaignId: '1' }] };
    item.input.continuation = { driverPhase: 'execute', jobContinuation: variant === 'segment' ? current : { ...current, offset: 1, page: 1, campaignBatchCount: 1 } };
    effect = { batchId: 'campaign-receipt', replay: variant === 'replay', superseded: variant === 'superseded',
      directorySourceProgress: variant === 'directory-overlap' ? 0 : 1, serverNoProgressDetected: variant === 'stalled' };
  } else if (source === 'notifications') {
    item.job.params = { ...item.job.params, notificationMode: 'full', collectionMode: 'full' };
    item.input.chunkResult = { kind: 'notification_facts_page_all', schemaVersion: 6, scanRunId: item.job.params.collectionGeneration,
      page: 1, sourceHasMore: true, cursorStart: null, cursorEnd: 'notification-1', observations: [{ notificationId: 'notification-1' }] };
    item.input.continuation = { driverPhase: 'execute', jobContinuation: { scanRunId: item.job.params.collectionGeneration, page: 1, fromId: 'notification-1' } };
    effect = { type: 'notification_source_page', batchId: 'notification-receipt', status: 'COMMITTED', replayed: variant === 'replay' };
    if (variant !== 'stalled') effect.notificationFrontier = { generation: item.job.params.collectionGeneration, page: 1, cursor: 'notification-1', phase: 'SEEK' };
    if (variant === 'stalled') item.input.chunkResult.cursorStart = item.input.chunkResult.cursorEnd;
  } else {
    item.job.jobKey = 'subscriber_directory_scan';
    item.job.params = { scanRunId: 'retry-source' };
    item.input.chunkResult = { kind: 'subscriber_directory_page', scanRunId: 'retry-source', offset: 0 };
    effect = { duplicate: variant === 'replay', nextOffset: variant === 'stalled' ? 0 : 20, scannedCount: 0, pageCount: 1, hasMore: true };
  }
  item.applyJobChunk = async () => effect;
  return item;
}

for (const source of ['financial', 'campaigns', 'notifications', 'subscribers']) {
  test(`${source} new committed source page resets only its current segment retry budget`, async () => {
    const item = collectorRetryFixture(source), { progressJob } = loadService(item);
    await progressJob(item.input);
    assert.equal((await item.db.jobInstance.findUnique({ where: { id: item.job.id } })).attempts, 0);
  });
  test(`${source} immutable page replay preserves an exhausted segment's retry count`, async () => {
    const item = collectorRetryFixture(source, 'replay'), { progressJob } = loadService(item);
    await progressJob(item.input);
    assert.equal((await item.db.jobInstance.findUnique({ where: { id: item.job.id } })).attempts, 4);
  });
}
for (const [source, variant] of [['financial','chart'], ['financial','superseded'], ['financial','unchanged'], ['campaigns','segment'],
  ['campaigns','superseded'], ['campaigns','stalled'], ['campaigns','directory-overlap'], ['notifications','stalled'], ['subscribers','stalled']]) {
  test(`${source} ${variant} cannot replenish provider-page retry budget`, async () => {
    const item = collectorRetryFixture(source, variant), { progressJob } = loadService(item);
    await progressJob(item.input);
    assert.equal((await item.db.jobInstance.findUnique({ where: { id: item.job.id } })).attempts, 4);
  });
}

test('Subscriber lost-ACK CAS rejects stale progress before any token or page write', async () => {
  const item = subscriberLeaseFixture(), durable = { driverPhase: 'execute', jobContinuation: { offset: 9, scanned: 5, pages: 3 } };
  item.job.continuation = durable; item.applyJobChunk = () => assert.fail('must not ingest stale progress');
  const { progressJob } = loadService(item);
  const result = await progressJob({ ...item.input, expectedContinuation: null });
  assert.equal(result.sideEffect.staleProgress, true); assert.deepEqual(result.continuation, durable); assert.equal(item.update(), null);
});

test('Subscriber legacy page replay cannot rewind a newer durable checkpoint', async () => {
  const item = subscriberLeaseFixture(), durable = { driverPhase: 'execute', jobContinuation: { offset: 9, scanned: 5, pages: 3 } };
  item.job.continuation = durable; item.applyJobChunk = async () => ({ duplicate: true, nextOffset: 4, hasMore: true });
  const { progressJob } = loadService(item);
  const result = await progressJob({ ...item.input, expectedContinuation: undefined });
  assert.deepEqual(result.continuation, durable);
});

for (const specific of [true, false]) test(`read lease lifecycle contention becomes waiting only after rollback (specific=${specific})`, async () => {
  const item = subscriberLeaseFixture(); let rolledBack = false;
  const error = Object.assign(new Error('lock unavailable'), { code: 'P2010', meta: { code: '55P03', message: specific ? 'PHASE2_CREATOR_LIFECYCLE_BUSY table=FanObservationReadLease' : 'unrelated lock error' } });
  item.db.jobInstance.findFirst = async () => item.job;
  item.db.$executeRawUnsafe = async () => 1;
  item.db.$queryRawUnsafe = async sql => {
    if (/authorityNow/.test(sql)) return [{ authorityNow: new Date() }];
    if (/INSERT INTO "FanObservationReadLease"/.test(sql)) throw error;
    return [];
  };
  item.afterRollback = () => { rolledBack = true; };
  const { acquireJobFanObservationReadLease } = loadService(item);
  const input = { ...item.input, purpose: 'subscriber_directory_page', requestId: 'read-fixture' };
  if (specific) {
    const result = await acquireJobFanObservationReadLease(input);
    assert.equal(rolledBack, true); assert.equal(result.acquired, false); assert.equal(result.retryAfterMs, 1000);
    assert.equal(result.token, undefined); assert.equal(item.job.status, 'CLAIMED');
  } else {
    await assert.rejects(() => acquireJobFanObservationReadLease(input), e => e.code === "JOB_LEASE_BUSY" && e.status === 503 && e.retryable && e.retryAfterMs === 1000);
    assert.equal(rolledBack, true);
  }
});
