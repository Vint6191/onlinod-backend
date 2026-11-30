"use strict";
const { commitDatabaseFixture } = require("../../scripts/test-support/commit-database-fixture");


const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  PROVIDER_GATE_PERMIT_TTL_MS,
  registerDurableProviderWaiter,
  tryAcquireDurableProviderPermit,
  acknowledgeDurableProviderStarted,
  cancelDurableProviderPermit,
} = require("./provider-request-credit-authority-service");

function fakeDurableDb(start = new Date("2038-02-03T04:05:06.000Z")) {
  const db = {
    now: new Date(start),
    ticket: 0n,
    waiters: new Map(),
    permits: new Map(),
    stateTemplate: {
      id: "of-creator:creator-a",
      activePermitId: null, activeOwnerInstanceId: null, activeAgencyId: null, activeCreatorId: null,
      activeDeviceId: null, activeCapability: null, activeIntervalMs: null, activeGrantedAt: null, activeExpiresAt: null,
      nextAllowedAt: null, revision: 0n, lastStartedAt: null, lastStartedCreatorId: null, lastStartedDeviceId: null,
      priorityCursor: 0, backgroundCategoryCursor: 0,
      fairnessGeneration: "creator_provider_gate_v1",
      fairnessActivationState: "ACTIVE",
      fairnessDrainStartedAt: new Date(start),
      fairnessActivatedAt: null,
      fairnessActivationConfirmedAt: null,
      legacyPermitLastSeenAt: null,
      legacyPermitCount: 0n,
    },
    $transaction: async (work) => work({ ...(db), $transaction: undefined }),
    $queryRawUnsafe: async (sql, ...args) => {
      const text = String(sql);
      if (/INSERT INTO "OfProviderRequestGateState"/.test(text)) {
        if (!db.states.has(args[0])) db.states.set(args[0], { ...db.stateTemplate, id: args[0], scopeCreatorId: args[2] });
        return [];
      }
      if (/INSERT INTO "OfProviderRequestGatePermit"/.test(text)) {
        const [permitId, agencyId, creatorId, deviceId, userId, capability, grantedAt, expiresAt, reportUntil, retainUntil] = args;
        if (db.permits.has(permitId)) throw Object.assign(new Error("Duplicate issued permit"), { code: "23505" });
        db.permits.set(permitId, { permitId, agencyId, creatorId, deviceId, userId, capability,
          grantedAt, expiresAt, reportUntil, retainUntil, startedAt: null, canceledAt: null });
        return [];
      }
      if (/UPDATE "OfProviderRequestGatePermit"/.test(text)) {
        const permit = db.permits.get(args[0]);
        if (permit && /SET "startedAt"/.test(text)) permit.startedAt ??= args[1];
        if (permit && /SET "canceledAt"/.test(text)) permit.canceledAt ??= args[1];
        return [];
      }
      if (/SELECT "id" FROM "OfProviderRequestGateState"/.test(text)) return [];
      if (/FROM "OfProviderRequestGateState" s[\s\S]*FOR UPDATE/.test(text)) return db.states.has(args[0]) ? [{ ...db.states.get(args[0]), authorityNow: new Date(db.now) }] : [];
      if (/s\."fairnessGeneration"[\s\S]*FROM "OfProviderRequestGateState" s/.test(text)) return db.states.has(args[0]) ? [{ ...db.states.get(args[0]), authorityNow: new Date(db.now) }] : [];
      if (/INSERT INTO "OfProviderRequestGateWaiter"/.test(text)) {
        const [waiterId, ownerInstanceId, agencyId, creatorId, deviceId, capability, priority, category, operation, source, ttlMs] = args;
        let row = db.waiters.get(waiterId);
        if (row && (row.ownerInstanceId !== ownerInstanceId || row.agencyId !== agencyId || row.creatorId !== creatorId || row.deviceId !== deviceId || row.capability !== capability)) return [];
        if (!row) {
          db.ticket += 1n;
          row = { waiterId, ownerInstanceId, agencyId, creatorId, deviceId, capability, priority, category, operation, source, ticket: db.ticket, enqueuedAt: new Date(db.now) };
        }
        row.leaseUntil = new Date(db.now.getTime() + Number(ttlMs));
        db.waiters.set(waiterId, row);
        return [{ ...row }];
      }
      if (/DELETE FROM "OfProviderRequestGateWaiter"[\s\S]*jsonb_array_elements_text/.test(text)) {
        const ids = JSON.parse(args[0]), cutoff = args[1];
        for (const id of ids) if (db.waiters.get(id)?.leaseUntil <= cutoff) db.waiters.delete(id);
        return [];
      }
      if (/SELECT "waiterId", "ownerInstanceId"[\s\S]*WHERE "waiterId" = \$1/.test(text)) {
        const row = db.waiters.get(args[0]);
        if (!row || row.leaseUntil <= args[1]) return [];
        return [{ ...row }];
      }
      if (/CROSS JOIN LATERAL/.test(text)) {
        return JSON.parse(args[0]).flatMap(bucket => [...db.waiters.values()]
          .filter(row => row.creatorId === args[2] && row.priority === bucket.priority && row.category === bucket.category)
          .sort((a,b) => a.ticket < b.ticket ? -1 : 1).slice(0,args[1]).map(row => ({...row})));
      }
      if (/DELETE FROM "OfProviderRequestGateWaiter"[\s\S]*"waiterId" = \$1 AND "ownerInstanceId" = \$2/.test(text)) {
        const row = db.waiters.get(args[0]);
        if (row && row.ownerInstanceId === args[1]) { db.waiters.delete(args[0]); return [{ waiterId: args[0] }]; }
        return [];
      }
      if (/UPDATE "OfProviderRequestGateState"/.test(text)) {
        const state = db.states.get(args[0]);
        if (/"activePermitId"\s*=\s*\$2/.test(text)) {
          state.activePermitId = args[1]; state.activeOwnerInstanceId = args[2]; state.activeAgencyId = args[3];
          state.activeCreatorId = args[4]; state.activeDeviceId = args[5]; state.activeCapability = args[6];
          state.activeIntervalMs = args[7]; state.activeGrantedAt = args[8]; state.activeExpiresAt = args[9];
          if (state.fairnessActivationState !== "ACTIVE") {
            state.legacyPermitLastSeenAt = new Date(db.now);
            state.legacyPermitCount += 1n;
          }
          state.priorityCursor = Number(args[10] ?? state.priorityCursor);
          state.backgroundCategoryCursor = Number(args[11] ?? state.backgroundCategoryCursor);
        } else {
          state.activePermitId = null; state.activeOwnerInstanceId = null; state.activeAgencyId = null;
          state.activeCreatorId = null; state.activeDeviceId = null; state.activeCapability = null;
          state.activeIntervalMs = null; state.activeGrantedAt = null; state.activeExpiresAt = null;
          if (/"lastStartedAt" = \$2/.test(text)) {
            state.lastStartedAt = args[1]; state.lastStartedCreatorId = args[2]; state.lastStartedDeviceId = args[3];
            const candidate = args[4];
            if (!state.nextAllowedAt || candidate > state.nextAllowedAt) state.nextAllowedAt = candidate;
          } else if (/"nextAllowedAt" = GREATEST/.test(text)) {
            const candidate = args[1];
            if (!state.nextAllowedAt || candidate > state.nextAllowedAt) state.nextAllowedAt = candidate;
          }
        }
        state.revision += 1n;
        return [{ revision: state.revision, nextAllowedAt: state.nextAllowedAt }];
      }
      throw new Error(`unexpected sql: ${text}`);
    },
  };
  db.states = new Map();
  Object.defineProperty(db, "state", { get: () => db.states.get("of-creator:creator-a") });
  return db;
}

async function queueWaiter(db, { waiterId, ownerInstanceId, agencyId, creatorId, deviceId, capability = "read", priority = "normal", category = "default", operation = "test", source = null }) {
  await registerDurableProviderWaiter({ db: commitDatabaseFixture(db), waiterId, ownerInstanceId, agencyId, creatorId, deviceId, capability, priority, category, operation, source, waiterTtlMs: 60_000 });
}

const scopeA = { agencyId: "agency-1", creatorId: "creator-a", deviceId: "device-a", capability: "read", intervalMs: 700 };

test("creator durable gate serializes same-model permits across backend instances and accepts /started on another replica", async () => {
  const db = fakeDurableDb();
  await queueWaiter(db, { waiterId: "permit-a", ownerInstanceId: "backend-a", ...scopeA });
  const first = await tryAcquireDurableProviderPermit({ db: commitDatabaseFixture(db), waiterId: "permit-a", permitId: "permit-a", ownerInstanceId: "backend-a", ...scopeA });
  assert.equal(first.granted, true);
  await queueWaiter(db, { waiterId: "permit-b", ownerInstanceId: "backend-b", agencyId: "agency-1", creatorId: "creator-a", deviceId: "device-b" });
  const blocked = await tryAcquireDurableProviderPermit({
    db: commitDatabaseFixture(db), waiterId: "permit-b", permitId: "permit-b", ownerInstanceId: "backend-b", agencyId: "agency-1", creatorId: "creator-a", deviceId: "device-b", capability: "read", intervalMs: 700,
  });
  assert.equal(blocked.granted, false);
  assert.equal(blocked.reason, "active_permit");

  const started = await acknowledgeDurableProviderStarted({ db: commitDatabaseFixture(db), permitId: "permit-a", ...scopeA });
  assert.equal(started.startedAt.toISOString(), db.now.toISOString());
  assert.equal(db.state.activePermitId, null);
  assert.equal(db.state.nextAllowedAt.toISOString(), new Date(db.now.getTime() + 700).toISOString());

  const spacing = await tryAcquireDurableProviderPermit({
    db: commitDatabaseFixture(db), waiterId: "permit-b", permitId: "permit-b", ownerInstanceId: "backend-b", agencyId: "agency-1", creatorId: "creator-a", deviceId: "device-b", capability: "read", intervalMs: 700,
  });
  assert.equal(spacing.granted, false);
  assert.equal(spacing.reason, "spacing");
  db.now = new Date(started.nextAllowedAt);
  const second = await tryAcquireDurableProviderPermit({
    db: commitDatabaseFixture(db), waiterId: "permit-b", permitId: "permit-b", ownerInstanceId: "backend-b", agencyId: "agency-1", creatorId: "creator-a", deviceId: "device-b", capability: "read", intervalMs: 700,
  });
  assert.equal(second.granted, true);
  assert.equal(db.state.activeOwnerInstanceId, "backend-b");
});

test("A12 expired unacknowledged permit is unknown outcome and burns another full 700ms before reuse", async () => {
  const db = fakeDurableDb();
  await queueWaiter(db, { waiterId: "permit-a", ownerInstanceId: "backend-a", ...scopeA });
  const first = await tryAcquireDurableProviderPermit({ db: commitDatabaseFixture(db), waiterId: "permit-a", permitId: "permit-a", ownerInstanceId: "backend-a", ...scopeA });
  assert.equal(first.granted, true);
  db.now = new Date(first.expiresAt.getTime() + 1);
  await queueWaiter(db, { waiterId: "permit-b", ownerInstanceId: "backend-b", agencyId: "agency-1", creatorId: "creator-a", deviceId: "device-b" });
  const expired = await tryAcquireDurableProviderPermit({
    db: commitDatabaseFixture(db), waiterId: "permit-b", permitId: "permit-b", ownerInstanceId: "backend-b", agencyId: "agency-1", creatorId: "creator-a", deviceId: "device-b", capability: "read", intervalMs: 700,
  });
  assert.equal(expired.granted, false);
  assert.equal(expired.reason, "expired_unknown_outcome");
  assert.equal(expired.retryAt.toISOString(), new Date(db.now.getTime() + 700).toISOString());
  assert.equal(db.state.activePermitId, null);
});

test("A12 durable started/cancel are exact-scope CAS and cannot settle another device permit", async () => {
  const db = fakeDurableDb();
  await queueWaiter(db, { waiterId: "permit-a", ownerInstanceId: "backend-a", ...scopeA });
  await tryAcquireDurableProviderPermit({ db: commitDatabaseFixture(db), waiterId: "permit-a", permitId: "permit-a", ownerInstanceId: "backend-a", ...scopeA });
  await assert.rejects(
    () => acknowledgeDurableProviderStarted({ db: commitDatabaseFixture(db), permitId: "permit-a", ...scopeA, deviceId: "device-other" }),
    (error) => error?.code === "OF_GATE_PERMIT_INVALID",
  );
  const wrongCancel = await cancelDurableProviderPermit({ db: commitDatabaseFixture(db), permitId: "permit-a", ...scopeA, creatorId: "creator-other" });
  assert.equal(wrongCancel.cancelled, false);
  assert.equal(db.state.activePermitId, "permit-a");
  const cancelled = await cancelDurableProviderPermit({ db: commitDatabaseFixture(db), permitId: "permit-a", ...scopeA });
  assert.equal(cancelled.cancelled, true);
  assert.equal(db.state.activePermitId, null);
});



test("A12 gate service uses PostgreSQL authority when transaction support exists and local permit is fallback-only", () => {
  const source = fs.readFileSync(path.join(__dirname, "of-request-gate-service.js"), "utf8");
  assert.match(source, /tryAcquireDurableProviderPermit/);
  assert.match(source, /acknowledgeDurableProviderStarted/);
  assert.match(source, /cancelDurableProviderPermit/);
  assert.match(source, /postgres_durable_creator_two_phase/);
  assert.match(source, /if \(!admission\.granted\)[\s\S]*enqueue\(entry\)[\s\S]*durableRetryAtMs/);
});

function loadGateWithDb(db) {
  const prismaModule = require.resolve("../prisma");
  require.cache[prismaModule] = { id: prismaModule, filename: prismaModule, loaded: true, exports: db };
  delete require.cache[require.resolve("./of-request-gate-service")];
  return require("./of-request-gate-service");
}

function liveGateDb() {
  const db = fakeDurableDb(new Date());
  Object.defineProperty(db, "now", { configurable: true, get: () => new Date() });
  const raw = db.$queryRawUnsafe;
  db.$queryRawUnsafe = async (sql, ...args) => {
    const text = String(sql);
    if (/SELECT\s+clock_timestamp\(\)\s+AS\s+"authorityNow"/i.test(text) && !/OfProviderRequestGateState/.test(text)) return [{ authorityNow: new Date() }];
    if (/FROM "Agency" a CROSS JOIN clock/.test(text)) return args[1].map(creatorId => ({creatorId,authorityNow:new Date(),billingMode:"FREE_INTERNAL",deletedAt:null,billingSupportHold:false}));
    return raw(sql, ...args);
  };
  db.workerDevice = { findFirst: async ({ where }) => ({ id: where.id, userId: where.userId, agencyId: "agency-1", lastSeenAt: new Date() }) };
  db.creatorAccount = { findFirst: async ({ where }) => ({ id: where.id, agencyId: where.agencyId, status: "READY" }) };
  db.deviceCreatorBinding = { findFirst: async () => ({ id: "binding" }) };
  return db;
}

test("A12 durable contention requeues a blocked background waiter so a later critical write wins next grant", async () => {
  const db = liveGateDb();
  const gate = loadGateWithDb(db);
  gate._test.reset();
  const member = { role: "OWNER", assignedCreators: "all" };
  const first = await gate.acquireOfRequestSlot({
    userId: "user-1", agencyId: "agency-1", member, deviceId: "device-a", creatorId: "creator-a",
    priority: "background", operation: "a1", capability: "read", timeoutMs: 5_000,
  });
  const background = gate.acquireOfRequestSlot({
    userId: "user-1", agencyId: "agency-1", member, deviceId: "device-a", creatorId: "creator-a",
    priority: "background", operation: "a2", capability: "read", timeoutMs: 5_000,
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  const critical = gate.acquireOfRequestSlot({
    userId: "user-1", agencyId: "agency-1", member, deviceId: "device-b", creatorId: "creator-b",
    priority: "critical_write", operation: "write", capability: "write", timeoutMs: 5_000,
  });
  await gate.acknowledgeOfRequestStarted({
    userId: "user-1", agencyId: "agency-1", member, deviceId: "device-a", creatorId: "creator-a", permitId: first.permitId, capability: "read",
  });
  const next = await Promise.race([
    critical.then((permit) => ({ kind: "critical", permit })),
    background.then((permit) => ({ kind: "background", permit })),
  ]);
  assert.equal(next.kind, "critical");
  await gate.cancelOfRequestPermit({
    userId: "user-1", agencyId: "agency-1", member, deviceId: "device-b", creatorId: "creator-b", permitId: next.permit.permitId, capability: "write",
  });
  const bg = await background;
  await gate.cancelOfRequestPermit({
    userId: "user-1", agencyId: "agency-1", member, deviceId: "device-a", creatorId: "creator-a", permitId: bg.permitId, capability: "read",
  });
});
