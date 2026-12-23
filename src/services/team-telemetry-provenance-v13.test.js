"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const prismaPath = require.resolve("../prisma");
const ledgerPath = require.resolve("./team-ppv-ledger-service");
const projectionPath = require.resolve("./team-response-projection-service");
const servicePath = require.resolve("./telemetry-ingest-service");

function loadService({ failSideEffects = 0, failSideEffectAt = null, failCreatorLookup = false, assignedCreators = ["creator-1"],
  commitFailures = 0, commitErrorCode = 'P2034', afterRollback = null } = {}) {
  const created = [];
  const rows = [];
  const sideEffects = [];
  const projections = [];
  const sideEffectState = { failuresRemaining: failSideEffects, failAt: failSideEffectAt, calls: 0 };
  const authority = { accessEpoch: 1, assignedCreators, afterCommit: null, transactions: 0, attempts: 0 };
  const prisma = {
    async $queryRawUnsafe(sql) {
      const text = String(sql || "");
      if (/FROM "RefreshSession"/i.test(text) && /FOR SHARE/i.test(text)) return [{ id: "refresh-current", authorizationSessionId: "scope-A" }];
      if (/FROM "AgencyCreatorCatalogState"/i.test(text) && /FOR SHARE/i.test(text)) return [{ generation: 3 }];
      if (/FROM "AgencyMember"/i.test(text) && /FOR SHARE OF m/i.test(text)) return [{
        id: "member-1", userId: "user-1", agencyId: "agency-1", accessEpoch: authority.accessEpoch,
        role: "CHATTER", roleKey: "chatter", assignedCreators: authority.assignedCreators, permissions: {},
        deletedAt: null, deactivatedAt: null,
      }];
      if (/clock_timestamp/i.test(text)) return [{ authorityNow: new Date("2026-08-11T20:00:30.000Z") }];
      return [];
    },
    async $transaction(work) {
      authority.attempts++;
      const snapshot = rows.map((row) => ({ ...row }));
      try {
        const result = await work({ ...(prisma), $transaction: undefined });
        if (commitFailures-- > 0) throw Object.assign(new Error('synthetic commit failure'), { code: commitErrorCode });
        authority.transactions += 1;
        if (typeof authority.afterCommit === "function") authority.afterCommit(authority.transactions);
        return result;
      } catch (error) {
        rows.splice(0, rows.length, ...snapshot);
        if (afterRollback) afterRollback(authority);
        throw error;
      }
    },
    workerDevice: {
      async findFirst({ where }) { return ["device-1", "device-2"].includes(where.id) ? { id: where.id } : null; },
    },
    creatorAccount: {
      async findFirst({ where }) {
        if (failCreatorLookup) throw new Error("synthetic creator lookup failure");
        if (where.agencyId !== "agency-1") return null;
        if (where.id === "creator-1") return { id: "creator-1", username: "creator", remoteId: "123" };
        return null;
      },
    },
    agencyMember: {
      async findFirst({ where }) {
        if (where.agencyId !== "agency-1") return null;
        if (where.id === "member-1" && (!where.userId || where.userId === "user-1")) return {
          id: "member-1", userId: "user-1", agencyId: "agency-1", accessEpoch: authority.accessEpoch,
          role: "CHATTER", roleKey: "chatter", assignedCreators: authority.assignedCreators, permissions: {},
        };
        if (where.userId === "user-1") return {
          id: "member-1", userId: "user-1", agencyId: "agency-1", accessEpoch: authority.accessEpoch,
          role: "CHATTER", roleKey: "chatter", assignedCreators: authority.assignedCreators, permissions: {},
        };
        return null;
      },
    },
    teamActivityEvent: {
      async findFirst({ where }) {
        return rows.find((row) => row.agencyId === where.agencyId
          && (where.deviceId === undefined || row.deviceId === where.deviceId)
          && row.localId === where.localId) || null;
      },
      async create({ data }) {
        const row = { id: `event-${rows.length + 1}`, ...data };
        rows.push(row);
        created.push(row);
        return row;
      },
    },
  };

  delete require.cache[servicePath];
  delete require.cache[prismaPath];
  delete require.cache[ledgerPath];
  delete require.cache[projectionPath];
  require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: prisma };
  require.cache[ledgerPath] = {
    id: ledgerPath,
    filename: ledgerPath,
    loaded: true,
    exports: { async applyLedgerSideEffects(row) {
      sideEffects.push(row);
      sideEffectState.calls += 1;
      if (sideEffectState.failuresRemaining > 0 || sideEffectState.calls === sideEffectState.failAt) {
        if (sideEffectState.failuresRemaining > 0) sideEffectState.failuresRemaining -= 1;
        throw new Error("synthetic ledger failure");
      }
    } },
  };
  require.cache[projectionPath] = {
    id: projectionPath,
    filename: projectionPath,
    loaded: true,
    exports: { async applyTeamResponseProjection(row) { projections.push(row); } },
  };
  const service = require(servicePath);
  return { service, rows, created, sideEffects, projections, sideEffectState, authority, prisma };
}

function canonical(overrides = {}) {
  return {
    telemetryVersion: "team_v13_provenance",
    source: "electron_team_v13",
    eventKind: "MESSAGE_SEND_CONFIRMED",
    actionSource: "MANUAL",
    lifecycle: "CONFIRMED",
    creatorId: "creator-1",
    accountId: "creator-1",
    dialogId: "fan-1",
    fanId: "fan-1",
    messageId: "message-1",
    occurredAt: "2026-08-11T20:00:00.000Z",
    localId: "local-1",
    actorMemberId: "member-1",
    actorUserId: "user-1",
    metadata: {
      authorizationCapture: {
        version: 1, semantics: "CURRENT_HUMAN", authorizationScopeIncarnation: "scope-A",
        accessEpoch: 1, creatorCatalogGeneration: 3, localAuthorizationRevision: 1,
      },
    },
    ...overrides,
  };
}

async function ingest(service, events, overrides = {}) {
  return service.ingestTeamEvents({
    agencyId: "agency-1",
    deviceId: "device-1",
    userId: "user-1",
    memberId: "member-1",
    admittedAccessEpoch: 1,
    admittedAuthorizationSessionId: "scope-A",
    events,
    ...overrides,
  });
}

test('P2034 rolls back the whole telemetry chunk, retries current authority and acknowledges committed events once', async () => {
  const f = loadService({ commitFailures: 2 });
  const result = await ingest(f.service, [canonical(), canonical({ localId: 'local-2', messageId: 'message-2' })]);
  assert.equal(f.authority.attempts, 3); assert.equal(f.authority.transactions, 1);
  assert.equal(f.rows.length, 2); assert.equal(result.inserted, 2);
  assert.deepEqual(result.acknowledgedLocalIds, ['local-1', 'local-2']);
  const replay = await ingest(f.service, [canonical()]);
  assert.equal(replay.duplicated, 1); assert.equal(f.rows.length, 2);
});

test('telemetry retry cannot commit after membership changed during a conflict', async () => {
  const f = loadService({ commitFailures: 1, afterRollback: authority => { authority.accessEpoch++; } });
  await assert.rejects(ingest(f.service, [canonical()]), { code: 'TELEMETRY_ACCESS_EPOCH_STALE' });
  assert.equal(f.authority.transactions, 0); assert.equal(f.rows.length, 0);
});

test('unknown transaction outcome is not blindly replayed and conflict retries are bounded', async () => {
  const closed = loadService({ commitFailures: 1, commitErrorCode: 'P2028' });
  await assert.rejects(ingest(closed.service, [canonical()]), { code: 'P2028' });
  assert.equal(closed.authority.attempts, 1);
  const exhausted = loadService({ commitFailures: 5 });
  await assert.rejects(ingest(exhausted.service, [canonical()]), { code: 'P2034' });
  assert.equal(exhausted.authority.attempts, 3); assert.equal(exhausted.rows.length, 0);
});

test("v13 manual confirmed send uses authenticated actor and relational provenance", async () => {
  const { service, rows, sideEffects } = loadService();
  const result = await ingest(service, [canonical({
    priceCents: 2500,
    currency: "USD",
    isPpv: true,
    mediaCount: 2,
    correlationId: "cdp:1:request-1",
  })]);

  assert.equal(result.inserted, 1);
  assert.equal(result.skipped, 0);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].memberId, "member-1");
  assert.equal(rows[0].userId, "user-1");
  assert.equal(rows[0].eventKind, "MESSAGE_SEND_CONFIRMED");
  assert.equal(rows[0].actionSource, "MANUAL");
  assert.equal(rows[0].lifecycle, "CONFIRMED");
  assert.equal(rows[0].messageId, "message-1");
  assert.equal(rows[0].dialogId, "fan-1");
  assert.equal(rows[0].priceCents, 2500);
  assert.equal(rows[0].isPpv, true);
  assert.equal(rows[0].source, "electron_team_v13");
  assert.equal(sideEffects.length, 1);
});

test("v13 fan incoming is global and never inherits authenticated chatter", async () => {
  const { service, rows } = loadService();
  const result = await ingest(service, [canonical({
    eventKind: "FAN_MESSAGE_RECEIVED",
    actionSource: "SYSTEM",
    lifecycle: "OBSERVED",
    localId: "incoming-1",
    actorMemberId: null,
    actorUserId: null,
  })]);

  assert.equal(result.inserted, 1);
  assert.equal(rows[0].memberId, null);
  assert.equal(rows[0].userId, null);
  assert.equal(rows[0].eventKind, "FAN_MESSAGE_RECEIVED");
});

test("v13 automation send keeps authenticated observer out of human ownership", async () => {
  const { service, rows } = loadService();
  const result = await ingest(service, [canonical({
    actionSource: "AUTOMATION",
    localId: "automation-1",
    automationDeliveryId: "delivery-1",
    messageId: "message-auto-1",
    actorMemberId: null,
    actorUserId: null,
  })]);

  assert.equal(result.inserted, 1);
  assert.equal(rows[0].memberId, null);
  assert.equal(rows[0].userId, null);
  assert.equal(rows[0].automationDeliveryId, "delivery-1");
  assert.equal(rows[0].actionSource, "AUTOMATION");
});


test("v13 rejects actor contamination on non-human incoming/automation facts", async () => {
  const { service, rows } = loadService();
  const result = await ingest(service, [canonical({
    eventKind: "FAN_MESSAGE_RECEIVED",
    actionSource: "SYSTEM",
    lifecycle: "OBSERVED",
    localId: "incoming-contaminated",
  })]);

  assert.equal(result.inserted, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.rejectedByReason.nonhuman_actor_forbidden, 1);
  assert.equal(rows.length, 0);
});

test("v13 rejects an unknown creator instead of storing tenant-orphan provenance", async () => {
  const { service, rows } = loadService();
  const result = await ingest(service, [canonical({
    creatorId: "creator-unknown",
    accountId: "creator-unknown",
    localId: "unknown-creator",
  })]);

  assert.equal(result.inserted, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.rejectedByReason.creator_not_found, 1);
  assert.equal(rows.length, 0);
});

test("v13 creator lookup DB failure propagates so the desktop outbox retries", async () => {
  const { service, rows } = loadService({ failCreatorLookup: true });
  await assert.rejects(
    () => ingest(service, [canonical({ localId: "creator-lookup-retry" })]),
    /synthetic creator lookup failure/
  );
  assert.equal(rows.length, 0);
});

test("v13 rejects spoofed actor instead of attributing another member", async () => {
  const { service, rows } = loadService();
  const result = await ingest(service, [canonical({
    actorMemberId: "member-other",
    localId: "spoof-1",
  })]);

  assert.equal(result.inserted, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.rejectedByReason.human_actor_mismatch, 1);
  assert.equal(rows.length, 0);
});

test("v13 localId replay is idempotent", async () => {
  const { service, rows, sideEffects } = loadService();
  const first = await ingest(service, [canonical({ localId: "same-local" })]);
  const second = await ingest(service, [canonical({ localId: "same-local" })]);

  assert.equal(first.inserted, 1);
  assert.equal(second.inserted, 0);
  assert.equal(second.duplicated, 1);
  assert.equal(rows.length, 1);
  assert.equal(sideEffects.length, 1, "AC-02: ACK is not a projection repair");
});


test("v13 localId replay projects only the stored durable payload, never mutated replay fields", async () => {
  const { service, rows, sideEffects, prisma } = loadService();
  await ingest(service, [canonical({ localId: "immutable-local", messageId: "message-original", priceCents: 1200 })]);
  const replay = await ingest(service, [canonical({ localId: "immutable-local", messageId: "message-original", priceCents: 9900 })]);
  assert.deepEqual(replay.rejectedEvents, [{localId: "immutable-local", reason: "local_id_payload_conflict"}]);
  assert.deepEqual(replay.acknowledgedLocalIds, []);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].messageId, "message-original");
  assert.equal(rows[0].priceCents, 1200);
  assert.equal(sideEffects.length, 1);
  // The internal repair entry point can still re-project the immutable row.
  await service.persistCanonicalTeamEventRow({ db: prisma, row: {...rows[0], priceCents:9900} });
  assert.equal(sideEffects.length, 2);
  assert.equal(sideEffects[1].messageId, "message-original");
  assert.equal(sideEffects[1].priceCents, 1200);
});

test('localId reused for another provider message or dialog is rejected without an ACK or replaying projections', async () => {
  const { service, rows, sideEffects } = loadService();
  await ingest(service, [canonical({ localId: 'identity-collision' })]);
  for (const changes of [{ messageId: 'different-message' }, { dialogId: 'different-dialog', fanId: 'different-dialog' }]) {
    const replay = await ingest(service, [canonical({ localId: 'identity-collision', ...changes })]);
    assert.equal(replay.accepted, 0);
    assert.deepEqual(replay.acknowledgedLocalIds, []);
    assert.deepEqual(replay.rejectedEvents, [{ localId: 'identity-collision', reason: 'local_id_identity_conflict' }]);
  }
  assert.equal(rows.length, 1);
  assert.equal(sideEffects.length, 1);
});

test("v13 localId idempotency is device-scoped and does not alias another workstation", async () => {
  const { service, rows } = loadService();
  await ingest(service, [canonical({ localId: "shared-local", messageId: "device-one-message" })]);
  const second = await ingest(service, [canonical({ localId: "shared-local", messageId: "device-two-message" })], { deviceId: "device-2" });
  assert.equal(second.inserted, 1);
  assert.equal(second.duplicated, 0);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((row) => [row.deviceId, row.messageId]), [["device-1", "device-one-message"], ["device-2", "device-two-message"]]);
});

test("v13 event and ownership projections roll back atomically when a side effect fails", async () => {
  const { service, rows, sideEffects } = loadService({ failSideEffects: 1 });

  await assert.rejects(
    () => ingest(service, [canonical({ localId: "retry-side-effect" })]),
    /synthetic ledger failure/
  );
  assert.equal(rows.length, 0, "failed projection rolls back the raw activity event too");

  const retry = await ingest(service, [canonical({ localId: "retry-side-effect" })]);
  assert.equal(retry.inserted, 1);
  assert.equal(retry.duplicated, 0);
  assert.equal(rows.length, 1);
  assert.equal(sideEffects.length, 2, "retry replays the projection only after live authority is revalidated");
});

test("F59-SCALE-1 fatal side effect rolls back only the bounded chunk and the chunk retries idempotently", async () => {
  const { service, rows, sideEffectState, authority } = loadService({ failSideEffectAt: 2 });
  const events = [
    canonical({ localId: "chunk-retry-1", messageId: "chunk-retry-message-1" }),
    canonical({ localId: "chunk-retry-2", messageId: "chunk-retry-message-2" }),
    canonical({ localId: "chunk-retry-3", messageId: "chunk-retry-message-3" }),
  ];

  await assert.rejects(() => ingest(service, events), /synthetic ledger failure/);
  assert.equal(rows.length, 0, "a fatal DB/projection error rolls back the whole bounded transaction chunk");
  assert.equal(authority.transactions, 0, "the failed chunk is not counted as committed by the transaction double");

  sideEffectState.failAt = null;
  const retry = await ingest(service, events);
  assert.equal(retry.inserted, 3);
  assert.equal(retry.duplicated, 0);
  assert.equal(rows.length, 3);
  assert.equal(new Set(rows.map((row) => row.localId)).size, 3);
  assert.equal(authority.transactions, 1);
});

test("v13 mixed batch returns exact per-row acknowledgement identities", async () => {
  const { service, rows } = loadService();
  const result = await ingest(service, [
    canonical({ localId: "ack-good-1", messageId: "message-good-1" }),
    canonical({ localId: "ack-bad-1", messageId: "message-bad-1", actorMemberId: "member-other" }),
    canonical({ localId: "ack-good-2", messageId: "message-good-2" }),
  ]);

  assert.equal(result.inserted, 2);
  assert.equal(result.skipped, 1);
  assert.deepEqual(result.acknowledgedLocalIds.sort(), ["ack-good-1", "ack-good-2"]);
  assert.deepEqual(result.rejectedEvents, [{ localId: "ack-bad-1", reason: "human_actor_mismatch" }]);
  assert.equal(rows.length, 2);
});


test("Audit15 rejects legacy telemetry before durable event or ownership side effects", async () => {
  const { service, rows, sideEffects } = loadService();
  const result = await ingest(service, [{
    type: "ppv_purchase_attributed",
    creatorId: "creator-1",
    memberId: "member-1",
    amountCents: 999_00,
    localId: "legacy-fake-money",
  }]);
  assert.equal(result.inserted, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.rejectedByReason.legacy_telemetry_disabled, 1);
  assert.equal(rows.length, 0);
  assert.equal(sideEffects.length, 0);
});

test("Audit15 rejects v13 provenance for an unassigned creator before durable side effects", async () => {
  const { service, rows, sideEffects } = loadService({ assignedCreators: [] });
  const result = await ingest(service, [canonical({ localId: "unassigned-creator" })]);
  assert.equal(result.inserted, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.rejectedByReason.creator_access_forbidden, 1);
  assert.equal(rows.length, 0);
  assert.equal(sideEffects.length, 0);
});

test("Audit15 accessEpoch change between bounded chunks fences remaining stale telemetry", async () => {
  const { service, rows, authority } = loadService({ assignedCreators: ["creator-1"] });
  const size = service.TEAM_TELEMETRY_TX_CHUNK_SIZE;
  assert.equal(size, 16, "regression envelope assumes the production bounded chunk size");
  authority.afterCommit = (count) => {
    if (count === 1) authority.accessEpoch = 2;
  };
  const events = Array.from({ length: size + 1 }, (_, index) => canonical({
    localId: `epoch-${index + 1}`,
    messageId: `epoch-message-${index + 1}`,
  }));
  await assert.rejects(
    () => ingest(service, events),
    (error) => error?.code === "TELEMETRY_ACCESS_EPOCH_STALE"
  );
  assert.equal(rows.length, size, "the first SHARE-locked chunk commits entirely under G1");
  assert.equal(authority.transactions, 1, "the stale second chunk must fail before commit");
  assert.equal(rows.at(-1).localId, `epoch-${size}`);
});

test("F59-SCALE-1 batches 100 current telemetry events into bounded SERIALIZABLE chunks", async () => {
  const { service, rows, authority } = loadService({ assignedCreators: ["creator-1"] });
  const events = Array.from({ length: 100 }, (_, index) => canonical({
    localId: `scale-100-${index}`,
    messageId: `scale-100-message-${index}`,
  }));
  const result = await ingest(service, events);
  assert.equal(result.accepted, 100);
  assert.equal(result.skipped, 0);
  assert.equal(rows.length, 100);
  assert.equal(authority.transactions, Math.ceil(100 / service.TEAM_TELEMETRY_TX_CHUNK_SIZE));
  assert.ok(authority.transactions <= 7, `100 events should require <=7 transactions, got ${authority.transactions}`);
});

test("F59-SCALE-1 1000-event request is bounded to <=63 SERIALIZABLE transactions without losing acknowledgements", async () => {
  const { service, rows, authority } = loadService({ assignedCreators: ["creator-1"] });
  const events = Array.from({ length: 1000 }, (_, index) => canonical({
    localId: `scale-1000-${index}`,
    messageId: `scale-1000-message-${index}`,
  }));
  const result = await ingest(service, events);
  assert.equal(result.accepted, 1000);
  assert.equal(result.skipped, 0);
  assert.equal(result.acknowledgedLocalIds.length, 1000);
  assert.equal(new Set(result.acknowledgedLocalIds).size, 1000);
  assert.equal(rows.length, 1000);
  assert.equal(authority.transactions, Math.ceil(1000 / service.TEAM_TELEMETRY_TX_CHUNK_SIZE));
  assert.ok(authority.transactions <= 63, `1000 events should require <=63 transactions, got ${authority.transactions}`);
});

test("F59-SCALE-1 eight simultaneous 1000-event worker streams stay bounded to 504 SERIALIZABLE chunks with exact acknowledgements", async () => {
  const workerCount = 8;
  const eventsPerWorker = 1000;
  const workers = Array.from({ length: workerCount }, (_, workerIndex) => {
    const harness = loadService({ assignedCreators: ["creator-1"] });
    const events = Array.from({ length: eventsPerWorker }, (_, index) => canonical({
      localId: `scale-worker-${workerIndex}-${index}`,
      messageId: `scale-worker-message-${workerIndex}-${index}`,
    }));
    return { ...harness, events };
  });

  const startedAt = process.hrtime.bigint();
  const results = await Promise.all(workers.map(({ service, events }) => ingest(service, events)));
  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1_000_000;

  let totalTransactions = 0;
  let totalRows = 0;
  for (let index = 0; index < workers.length; index += 1) {
    const result = results[index];
    const harness = workers[index];
    assert.equal(result.accepted, eventsPerWorker);
    assert.equal(result.skipped, 0);
    assert.equal(result.acknowledgedLocalIds.length, eventsPerWorker);
    assert.equal(new Set(result.acknowledgedLocalIds).size, eventsPerWorker);
    assert.equal(harness.rows.length, eventsPerWorker);
    assert.equal(harness.authority.transactions, Math.ceil(eventsPerWorker / harness.service.TEAM_TELEMETRY_TX_CHUNK_SIZE));
    totalTransactions += harness.authority.transactions;
    totalRows += harness.rows.length;
  }
  assert.equal(totalRows, workerCount * eventsPerWorker);
  assert.equal(totalTransactions, workerCount * Math.ceil(eventsPerWorker / workers[0].service.TEAM_TELEMETRY_TX_CHUNK_SIZE));
  assert.equal(totalTransactions, 504, "8 x 1000 source-envelope events must remain 504 bounded chunks at size 16");
  assert.ok(Number.isFinite(elapsedMs) && elapsedMs >= 0);
});

test("A37 provider replay outside admission horizon is rejected instead of re-timestamped and recounted", async () => {
  const { service, rows } = loadService();
  const result = await ingest(service, [canonical({
    localId: "late-replay-new-local-id",
    occurredAt: "2025-01-01T00:00:00.000Z",
    messageId: "old-confirmed-message",
    sourceDetail: "creator_runtime_cdp",
  })]);

  assert.equal(result.inserted, 0);
  assert.equal(result.duplicated, 0);
  assert.equal(result.skipped, 1);
  assert.equal(result.rejectedByReason.provider_event_outside_admission_horizon, 1);
  assert.deepEqual(result.rejectedEvents, [{ localId: "late-replay-new-local-id", reason: "provider_event_outside_admission_horizon" }]);
  assert.equal(rows.length, 0, "outside-horizon provider evidence must not become a DB-receipt-time current event");
});

test("AC-02: read-only Team status, partial ACK and fresh recovery vs prior retention", async () => {
  const { service, rows, sideEffects } = loadService();
  const first = canonical(), second = canonical({ localId: "local-2", messageId: "msg-2" });
  const session = canonical({ localId: "old", eventKind: "DIALOG_SESSION" });
  await ingest(service, [first]);
  const status = await ingest(service, [first,second,session], { recoveryMode: "status" });
  assert.deepEqual(status.items.map(row => row.status), ["ACKED","ABSENT","UNKNOWN"]);
  assert.equal(rows.length, 1);
  assert.equal(sideEffects.length, 1);
  const write = await ingest(service, [first,second], { recoveryMode: "write" });
  assert.deepEqual(write.acknowledgedLocalIds, ["local-1","local-2"]);
  assert.equal(rows.length, 2);
  assert.equal(sideEffects.length, 2);
  await assert.rejects(ingest(service, [session], { recoveryMode: "write" }), { code: "TELEMETRY_RECOVERY_UNPROVEN" });
  assert.equal(rows.length, 2);
});

test("AC-02: legacy rows, receipt conflicts, Custom/Mass and finance run once across all HTTP modes", async t => {
  const custom = require("./custom-content-delivery-tracking-service");
  const mass = require("./programmatic-of-write-authority-service");
  const customCall = t.mock.method(custom, "projectCustomDeliveryFromTeamEvent", async () => {});
  const massCall = t.mock.method(mass, "projectNativeMassWriteFromTeamEvent", async () => {});
  const { service, rows, sideEffects } = loadService();
  const first = canonical({ priceCents: 4200 });
  await ingest(service, [first]);
  delete rows[0].extra.deliveryDigest; // pre-284 canonical storage
  for (const recoveryMode of [null, "status", "write"]) {
    const ack = await ingest(service, [first], {recoveryMode});
    if (recoveryMode === "status") assert.equal(ack.items[0].status, "ACKED");
    else assert.deepEqual(ack.acknowledgedLocalIds, [first.localId]);
    const changed = await ingest(service, [{...first,priceCents:4300}], {recoveryMode});
    if (recoveryMode === "status") assert.equal(changed.items[0].status, "REJECTED");
    else assert.deepEqual(changed.acknowledgedLocalIds, []);
  }
  assert.equal(rows.length, 1);
  assert.equal(sideEffects.length, 1);
  assert.equal(customCall.mock.callCount(), 1);
  assert.equal(massCall.mock.callCount(), 1);
});

test("AC-02: uncertain history blocks absence proofs and recovery writes, never a positive receipt", async () => {
  const { service, rows } = loadService();
  const A = canonical(), B = canonical({localId: "B",messageId:"msg-B"});
  await ingest(service,[A]);
  const prior = process.env.ONLINOD_ANALYTICS_HISTORY_UNCERTAIN;
  process.env.ONLINOD_ANALYTICS_HISTORY_UNCERTAIN = "1";
  try {
    const read = await ingest(service,[A,B],{recoveryMode:"status"});
    assert.deepEqual(read.items.map(x=>x.status),["ACKED","UNKNOWN"]);
    await assert.rejects(ingest(service,[B],{recoveryMode:"write"}),{code:"TELEMETRY_RECOVERY_UNPROVEN"});
    assert.equal(rows.length,1);
  } finally {
    if (prior === undefined) delete process.env.ONLINOD_ANALYTICS_HISTORY_UNCERTAIN;
    else process.env.ONLINOD_ANALYTICS_HISTORY_UNCERTAIN = prior;
  }
});

test("AC-02: a durable exact receipt remains readable after the A37 admission horizon closes", async () => {
  const { service, rows, sideEffects } = loadService();
  const event = canonical({ occurredAt:"2025-01-01T00:00:00.000Z",sourceDetail:"creator_runtime_cdp" });
  const { row } = service.normalizeCanonicalCore({
    agencyId:"agency-1",deviceId:"device-1",event,creator:{id:"creator-1"},
    authenticatedMember:{id:"member-1",userId:"user-1"},authorityNow:new Date("2025-01-02T00:00:00Z"),
  });
  rows.push({id:"historic",...row});
  assert.deepEqual((await ingest(service,[event])).acknowledgedLocalIds,[event.localId]);
  assert.equal((await ingest(service,[event],{recoveryMode:"status"})).items[0].status,"ACKED");
  assert.equal((await ingest(service,[{...event,priceCents:777}])).accepted,0);
  assert.equal((await ingest(service,[{...event,localId:"new-id"}])).accepted,0);
  assert.equal(rows.length,1);
  assert.equal(sideEffects.length,0);
});
