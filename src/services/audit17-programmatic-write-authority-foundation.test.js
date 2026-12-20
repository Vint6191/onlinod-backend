"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const read = (relative) => fs.readFileSync(path.join(ROOT, relative), "utf8");

function cacheModule(request, exports) {
  const id = require.resolve(request);
  const previous = require.cache[id];
  require.cache[id] = { id, filename: id, loaded: true, exports };
  return () => {
    delete require.cache[id];
    if (previous) require.cache[id] = previous;
  };
}
function fresh(request) {
  const id = require.resolve(request);
  delete require.cache[id];
  return require(request);
}
function clone(value) {
  if (value == null) return value;
  return structuredClone(value);
}
function makeDb() {
  let row = null;
  let seq = 0;
  const matches = (where, candidate) => {
    if (!candidate) return false;
    for (const [key, expected] of Object.entries(where || {})) {
      if (key === "OR" && Array.isArray(expected)) {
        if (!expected.some((branch) => matches(branch, candidate))) return false;
        continue;
      }
      if (["claimUntil", "writeCommitAt", "updatedAt"].includes(key) && expected && typeof expected === "object") {
        if (!(candidate[key] instanceof Date)) return false;
        if (expected.gt && !(candidate[key] > expected.gt)) return false;
        if (expected.lte && !(candidate[key] <= expected.lte)) return false;
        continue;
      }
      if (expected && typeof expected === "object" && Object.hasOwn(expected, "not")) {
        if (candidate[key] === expected.not) return false;
        continue;
      }
      if (expected && typeof expected === "object" && Array.isArray(expected.in)) {
        if (!expected.in.includes(candidate[key])) return false;
        continue;
      }
      if (candidate[key] !== expected) return false;
    }
    return true;
  };
  const apply = (data) => {
    for (const [key, value] of Object.entries(data || {})) {
      if (value && typeof value === "object" && !Array.isArray(value) && Object.hasOwn(value, "increment")) {
        row[key] = Number(row[key] || 0) + Number(value.increment || 0);
      } else {
        row[key] = value;
      }
    }
    row.updatedAt = new Date();
  };
  const db = {
    workerDevice: {
      findFirst: async ({ where }) => ["device-a", "device-b"].includes(where?.id) && where?.agencyId === "agency-a" && where?.userId === "user-a"
        ? { id: where.id, agencyId: "agency-a", userId: "user-a" }
        : null,
    },
    auditLog: { create: async ({ data }) => data },
    automationDelivery: {
      findUnique: async ({ where }) => {
        if (!row) return null;
        if (where.id != null) return where.id === row.id ? row : null;
        if (where.idempotencyKey != null) return where.idempotencyKey === row.idempotencyKey ? row : null;
        return null;
      },
      findFirst: async ({ where }) => matches(where, row) ? row : null,
      findMany: async ({ where }) => matches(where, row) ? [row] : [],
      create: async ({ data }) => {
        if (row && row.idempotencyKey === data.idempotencyKey) {
          const e = new Error("unique"); e.code = "P2002"; throw e;
        }
        row = {
          id: `write-${++seq}`,
          writeCommitRevision: 0,
          writeCommitAt: null,
          leaseRevision: 0,
          result: {},
          ...clone(data),
        };
        return row;
      },
      updateMany: async ({ where, data }) => {
        if (!matches(where, row)) return { count: 0 };
        apply(clone(data));
        return { count: 1 };
      },
    },
    $transaction: async (fn) => fn({ ...(db), $transaction: undefined }),
    $executeRawUnsafe: async () => 1,
  };
  const billing = {};
  require("../../scripts/test-support/billing-execution-fixture").installTrialBillingRows(db, { billing });
  require("../../scripts/test-support/custom-manual-attempt-fixture").installCustomManualAttemptRows(db);
  // Preserve this lease/billing fixture's assertions while modelling its new
  // durable MASS attempt SQL port. Full SQL runs in the A245 PGlite tests.
  const attempts = new Map(), key = (id, revision) => JSON.stringify([id, revision]);
  const priorQuery = db.$queryRawUnsafe.bind(db), priorExecute = db.$executeRawUnsafe.bind(db);
  db.$queryRawUnsafe = async (sql, ...args) => {
    if (sql.startsWith('SELECT * FROM "MassWriteAttempt"')) {
      const value = attempts.get(key(args[0], args[1])); return value ? [clone(value)] : [];
    }
    if (sql.includes('FROM "AutomationDelivery" WHERE "agencyId"=$1') && sql.includes("'outcome_unresolved_do_not_retry'")) {
      // This fixture intentionally has one delivery; the just-created row is
      // explicitly excluded by the query, so there is no older replacement.
      assert.equal(args[2], row.id); return [];
    }
    if (sql.startsWith('SELECT f.*,r."oldDispatchId"') && sql.includes('JOIN "MassLateReceiptWarning"')) return [];
    if (sql.startsWith('WITH inserted AS (') && sql.includes('INSERT INTO "MassLateReceiptFact"')) return [];
    if (sql.includes('"MassWriteAttempt"') || sql.includes('"MassIntentReplacement"') || sql.includes('"MassLateReceiptFact"')) throw new Error(`Unsupported MASS fixture query: ${sql}`);
    return priorQuery(sql, ...args);
  };
  db.$executeRawUnsafe = async (sql, ...args) => {
    if (sql.startsWith('INSERT INTO "MassWriteAttempt"')) {
      const identity = key(args[0], args[1]);
      if (!attempts.has(identity)) attempts.set(identity, { writeId: args[0], writeCommitRevision: args[1], agencyId: args[2], creatorId: args[3], kind: args[4], binding: JSON.parse(args[5]), writeCommitAt: args[6], tokenHashes: [...args[7]], observation: null, receipt: null, acknowledgement: null, settledAt: null });
      return 1;
    }
    if (sql.startsWith('UPDATE "MassWriteAttempt"')) {
      const value = attempts.get(key(args[0], args[1])); if (!value) return 0;
      if (sql.includes('SET "tokenHashes"')) value.tokenHashes = [...new Set([...value.tokenHashes, ...args[2]])];
      else if (sql.includes('SET "observation"')) { if (value.observation) return 0; value.observation = JSON.parse(args[2]); }
      else if (sql.includes('SET "receipt"')) { if (value.receipt) return 0; value.receipt = JSON.parse(args[2]); value.acknowledgement = JSON.parse(args[3]); value.settledAt = new Date(); }
      else throw new Error(`Unsupported MASS attempt fixture mutation: ${sql}`);
      return 1;
    }
    if (sql.includes('"MassWriteAttempt"') || sql.includes('"MassIntentReplacement"') || sql.includes('"MassLateReceiptFact"')) throw new Error(`Unsupported MASS fixture mutation: ${sql}`);
    return priorExecute(sql, ...args);
  };
  return { db, billing, getRow: () => row };
}

async function withAuthority(run) {
  const fx = makeDb();
  const permissions = [];
  const access = { enabled: true };
  const restores = [];
  try {
    restores.push(cacheModule("../prisma", fx.db));
    // This unit fixture exercises lease/billing authority; physical MASS hold and
    // revision semantics run against PostgreSQL in scripts/audit/external-delivery.
    restores.push(cacheModule("./mass-delivery-scope-service", {
      isMass: kind => /MASS_/.test(kind), lockMassDeliveryScope: async () => {}, assertMassCreateAdmission: async () => {},
    }));
    restores.push(cacheModule("./team-access-control", {
      canUsePermission: async ({ key }) => { permissions.push(key); return key === "chats.mass_message" || key === "content.manage_vault" || key === "chats.reply"; },
    }));
    restores.push(cacheModule("./execution-access-fence-service", {
      ExecutionAccessFenceError: class ExecutionAccessFenceError extends Error {},
      assertExecutionAccessFence: async ({ agencyId, userId, memberId, accessEpoch, creatorId }) => {
        if (!access.enabled) {
          const error = new Error("creator access revoked");
          error.code = "CREATOR_ACCESS_FORBIDDEN";
          error.status = 403;
          throw error;
        }
        return { member: { id: memberId, agencyId, userId, accessEpoch, assignedCreators: [creatorId] }, accessEpoch };
      },
    }));
    restores.push(cacheModule("./automation-write-commit-fence-service", { lockAutomationWriteCommitFence: async () => ({ ok: true }) }));
    restores.push(cacheModule("./custom-manual-delivery-authority-service", { assertCustomManualDeliveryCommitCurrent: async () => ({ ok: true }) }));
    restores.push(cacheModule("./custom-content-pipeline-authority-service", {
      lockAgencyPipelineLifecycle: async () => ({ id: "agency-a", deletedAt: null }),
      lockCreatorPipelineLifecycle: async () => ({ id: "creator-a", agencyId: "agency-a", deletedAt: null }),
    }));
    restores.push(cacheModule("./automation-failure-taxonomy", {
      FAILURE_CATEGORIES: {
        OUTCOME_UNKNOWN_RECONCILE: "OUTCOME_UNKNOWN_RECONCILE",
        TERMINAL: "TERMINAL",
        IDEMPOTENT_RETRYABLE: "IDEMPOTENT_RETRYABLE",
        DEFINITE_NO_WRITE_RETRYABLE: "DEFINITE_NO_WRITE_RETRYABLE",
      },
      classifyAutomationFailure: ({ provenNoEffect, idempotent, reachedWire }) => {
        if (provenNoEffect) return "DEFINITE_NO_WRITE_RETRYABLE";
        if (idempotent) return "IDEMPOTENT_RETRYABLE";
        if (reachedWire) return "OUTCOME_UNKNOWN_RECONCILE";
        return "DEFINITE_NO_WRITE_RETRYABLE";
      },
    }));
    const rawAuthority = fresh("./programmatic-of-write-authority-service");
    const authority = { ...rawAuthority };
    authority.reserveProgrammaticWrite = async (input) => {
      const kind = String(input?.kind || "").toUpperCase();
      const creatorId = String(input?.creatorId || "");
      const key = String(input?.idempotencyKey || "");
      const prefix = `mass:${creatorId}:`;
      if (kind === "MASS_QUEUE_CREATE" && !fx.getRow() && key.startsWith(prefix) && key.length > prefix.length) {
        await rawAuthority.reserveMassLogicalIntent({
          agencyId: input.agencyId, userId: input.userId, memberId: input.memberId, accessEpoch: input.accessEpoch,
          creatorId: input.creatorId, deviceId: input.deviceId, dispatchId: key.slice(prefix.length),
          payloadFingerprint: input.payloadFingerprint, payload: input.payload || {}, maxAttempts: input.maxAttempts,
        });
      }
      return rawAuthority.reserveProgrammaticWrite(input);
    };
    await run({ ...fx, permissions, access, authority, rawAuthority });
  } finally {
    delete require.cache[require.resolve("./programmatic-of-write-authority-service")];
    for (const restore of restores.reverse()) restore();
  }
}

const base = {
  kind: "MASS_QUEUE_CREATE",
  agencyId: "agency-a",
  userId: "user-a",
  memberId: "member-a",
  accessEpoch: 7,
  creatorId: "creator-a",
  deviceId: "device-a",
  idempotencyKey: "mass:creator-a:dispatch-a",
  payloadFingerprint: "sha256:aaaaaaaaaaaaaaaa",
};



test("Audit17 neutral authority is mounted and does not use automation.manage as product permission", () => {
  const server = read("server.js");
  const route = read("routes/programmatic-of-writes.js");
  const service = read("services/programmatic-of-write-authority-service.js");
  const manifest = read("route-manifest.js");
  assert.match(server, /app\.use\("\/api\/programmatic-of-writes", authRequired, programmaticOfWriteRoutes\)/);
  assert.match(manifest, /\/api\/programmatic-of-writes/);
  assert.doesNotMatch(route, /automation\.manage/);
  assert.doesNotMatch(service, /automation\.manage/);
  assert.match(service, /chats\.mass_message/);
  assert.match(service, /content\.manage_vault/);
});

test("Audit17 MASS reserve uses product permission, stable idempotency binding and replay", async () => {
  await withAuthority(async ({ authority, permissions, getRow }) => {
    const first = await authority.reserveProgrammaticWrite(base);
    assert.equal(first.delivery.status, "CLAIMED");
    assert.equal(first.delivery.originKind, "INTERACTIVE");
    assert.equal(first.replay, true); // external reserve attaches to the already server-canonical MASS logical intent
    assert.ok(first.lease.token);
    assert.ok(permissions.length >= 2 && permissions.every((key) => key === "chats.mass_message"));
    assert.equal(getRow().fanId ?? null, null);

    const replay = await authority.reserveProgrammaticWrite(base);
    assert.equal(replay.replay, true);
    assert.equal(replay.delivery.id, first.delivery.id);
    assert.equal(replay.delivery.leaseRevision, 2);

    await assert.rejects(
      () => authority.reserveProgrammaticWrite({ ...base, payloadFingerprint: "sha256:bbbbbbbbbbbbbbbb" }),
      (error) => error?.code === "IDEMPOTENCY_CONFLICT" && error?.status === 409,
    );
  });
});

test("Audit17 programmatic reserve cannot poison another product idempotency namespace", async () => {
  await withAuthority(async ({ authority }) => {
    for (const key of [
      "bump_send:future-key",
      "sfs_comment:future-key",
      "vault-relay:creator-a:item-a",
      "mass:creator-b:dispatch-a",
      "mass:creator-a:",
    ]) {
      await assert.rejects(
        () => authority.reserveProgrammaticWrite({ ...base, idempotencyKey: key }),
        (error) => [
          "PROGRAMMATIC_WRITE_IDEMPOTENCY_NAMESPACE_MISMATCH",
          "PROGRAMMATIC_WRITE_IDEMPOTENCY_CREATOR_MISMATCH",
          "PROGRAMMATIC_WRITE_IDEMPOTENCY_SUFFIX_REQUIRED",
        ].includes(error?.code),
      );
    }
  });
});

test("Audit17 durable success requires the remote identity canonical for each programmatic kind", async () => {
  const cases = [
    { kind: "MASS_QUEUE_CREATE", idempotencyKey: "mass:creator-a:dispatch-proof", result: {}, field: "queueId" },
    { kind: "VAULT_CREATE_LIST", idempotencyKey: "vault-create-list:creator-a:list-proof", result: {}, field: "folderId" },
    { kind: "VAULT_RELAY_SEND", idempotencyKey: "vault-relay:creator-a:relay-proof", result: {}, field: "mediaId" },
    { kind: "CUSTOM_RELAY_SEND", idempotencyKey: "custom-relay:submission-proof:0", result: {}, field: "mediaId" },
  ];
  for (const item of cases) {
    await withAuthority(async ({ authority, getRow }) => {
      const input = { ...base, kind: item.kind, idempotencyKey: item.idempotencyKey };
      const reserved = await authority.reserveProgrammaticWrite(input);
      await authority.startProgrammaticWrite({ ...input, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision });
      const permit = { ...input, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision };
      if (item.kind.endsWith("_RELAY_SEND")) {
        await authority.checkpointProgrammaticWrite({ ...permit, result: { relayPreflight: relayProof(permit) } });
        await authority.prepareExactProgrammaticWrite({ ...permit, protocol: "EXACT_OF_RECEIPT_V1", relayProofVersion: 1 });
      } else await authority.prepareProgrammaticWrite(permit);
      await assert.rejects(
        () => authority.completeProgrammaticWrite({ ...input, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision, result: item.result }),
        (error) => error?.code === "PROGRAMMATIC_WRITE_COMPLETION_EVIDENCE_REQUIRED",
      );
      assert.equal(getRow().status, "COMMITTING", `${item.kind} must remain COMMITTING without ${item.field}`);
      const evidence = item.field === "queueId" ? { queueId: "queue-proof" } : item.field === "folderId" ? { folderId: "folder-proof" } : { mediaId: "media-proof" };
      const completed = await authority.completeProgrammaticWrite({ ...input, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision, result: evidence });
      assert.equal(completed.delivery.status, "COMPLETED");
      assert.equal(completed.delivery.result[item.field], evidence[item.field]);
    });
  }
});

test("Audit17 prepare creates one durable COMMITTING permit and complete replay survives erased lease token", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const reserved = await authority.reserveProgrammaticWrite(base);
    const lease = reserved.lease;
    await authority.startProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision });
    const prepared = await authority.prepareProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision });
    assert.equal(prepared.delivery.status, "COMMITTING");
    assert.equal(prepared.writeCommitRevision, 1);

    const completed = await authority.completeProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision, result: { queueId: "queue-1" } });
    assert.equal(completed.delivery.status, "COMPLETED");
    assert.equal(completed.delivery.result.queueId, "queue-1");
    assert.equal(getRow().leaseTokenHash, null);

    const replay = await authority.completeProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: "response-lost-old-token", leaseRevision: lease.revision, result: { queueId: "queue-1" } });
    assert.equal(replay.duplicate, true);
    assert.equal(replay.delivery.result.queueId, "queue-1");
  });
});

test("Audit17 active COMMITTING cannot be taken over; only an expired commit lease becomes RECONCILE_REQUIRED", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const reserved = await authority.reserveProgrammaticWrite(base);
    await authority.startProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision });
    await authority.prepareProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision });
    const revision = getRow().leaseRevision;

    await assert.rejects(
      () => authority.reserveProgrammaticWrite(base),
      (error) => error?.code === "PROGRAMMATIC_WRITE_COMMIT_IN_FLIGHT",
    );
    assert.equal(getRow().status, "COMMITTING");
    assert.equal(getRow().leaseRevision, revision);

    getRow().claimUntil = new Date(Date.now() - 1_000);
    const recovered = await authority.reserveProgrammaticWrite(base);
    assert.equal(recovered.reconciliationRequired, true);
    assert.equal(recovered.delivery.status, "RECONCILE_REQUIRED");
    await assert.rejects(
      () => authority.prepareProgrammaticWrite({ ...base, writeId: recovered.delivery.id, leaseToken: recovered.lease.token, leaseRevision: recovered.lease.revision }),
      (error) => error?.code === "PROGRAMMATIC_WRITE_RECONCILIATION_REQUIRED",
    );
  });
});

test("Audit17 writeId cannot be rebound to another creator or write kind", async () => {
  await withAuthority(async ({ authority }) => {
    const reserved = await authority.reserveProgrammaticWrite(base);
    await assert.rejects(
      () => authority.startProgrammaticWrite({ ...base, creatorId: "creator-b", writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision }),
      (error) => error?.code === "PROGRAMMATIC_WRITE_CREATOR_MISMATCH",
    );
    await assert.rejects(
      () => authority.startProgrammaticWrite({ ...base, kind: "VAULT_CREATE_LIST", writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision }),
      (error) => error?.code === "PROGRAMMATIC_WRITE_KIND_MISMATCH",
    );
  });
});

test("Audit17 settlement routes bind the signed device but do not demand a fresh product permission after COMMITTING", () => {
  const route = read("routes/programmatic-of-writes.js");
  const complete = route.slice(route.indexOf('router.post("/:writeId/complete"'), route.indexOf('router.post("/:writeId/fail"'));
  const fail = route.slice(route.indexOf('router.post("/:writeId/fail"'), route.indexOf('router.post("/:writeId/reconcile"'));
  for (const source of [complete, fail]) {
    assert.match(source, /publicKindDevice/);
    assert.doesNotMatch(source, /publicKindAccess/);
  }
  assert.match(route, /publicKindDevice[\s\S]*requireProductDevice/);
});

test("Audit17 MASS reconciliation cannot convert queue-shape readback into success without provider correlation", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const reserved = await authority.reserveProgrammaticWrite(base);
    await authority.startProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision });
    await authority.prepareProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision });
    getRow().claimUntil = new Date(Date.now() - 1_000);

    const recovered = await authority.reserveProgrammaticWrite(base);
    assert.equal(recovered.delivery.status, "RECONCILE_REQUIRED");
    await assert.rejects(
      () => authority.reconcileProgrammaticWrite({
        ...base, writeId: recovered.delivery.id, leaseToken: recovered.lease.token, leaseRevision: recovered.lease.revision,
        outcome: "MATCHED", result: { queueId: "queue-readback-1", recipientCount: 10, text: "same shape" },
      }),
      (error) => error?.code === "MASS_QUEUE_CORRELATION_PROOF_REQUIRED" && error?.status === 409,
    );
    assert.equal(getRow().status, "RECONCILE_REQUIRED");
    assert.equal(getRow().writeCommitRevision, 1);
  });
});

test("Audit17 readback absence cannot claim PROVEN_NO_EFFECT for current business-write kinds", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const first = await authority.reserveProgrammaticWrite(base);
    await authority.startProgrammaticWrite({ ...base, writeId: first.delivery.id, leaseToken: first.lease.token, leaseRevision: first.lease.revision });
    await authority.prepareProgrammaticWrite({ ...base, writeId: first.delivery.id, leaseToken: first.lease.token, leaseRevision: first.lease.revision });
    getRow().claimUntil = new Date(Date.now() - 1_000);

    const recovered = await authority.reserveProgrammaticWrite(base);
    await assert.rejects(
      () => authority.reconcileProgrammaticWrite({
        ...base,
        writeId: recovered.delivery.id,
        leaseToken: recovered.lease.token,
        leaseRevision: recovered.lease.revision,
        outcome: "PROVEN_NO_EFFECT",
        result: { evidence: "readback-empty" },
      }),
      (error) => error?.code === "PROGRAMMATIC_WRITE_NO_EFFECT_PROOF_REQUIRED",
    );
    assert.equal(getRow().status, "RECONCILE_REQUIRED");
    assert.equal(getRow().writeCommitRevision, 1);
  });
});

test("Audit17 MASS client checkpoint cannot manufacture queue-shape recovery authority before COMMITTING", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const reserved = await authority.reserveProgrammaticWrite(base);
    const lease = reserved.lease;
    await authority.startProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision });
    const checkpointed = await authority.checkpointProgrammaticWrite({
      ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision,
      result: { massPreflight: { queueIds: ["100"], observedAt: "now" }, queueId: "evil" },
    });
    assert.equal(checkpointed.delivery.status, "RUNNING");
    assert.equal(getRow().result.massPreflight, undefined);
    assert.equal(getRow().result.queueId, undefined);
    await authority.prepareProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision });
    await assert.rejects(
      () => authority.checkpointProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision, result: { massPreflight: { queueIds: ["evil"] } } }),
      (error) => error?.code === "PROGRAMMATIC_WRITE_CHECKPOINT_FORBIDDEN",
    );
  });
});

test("Audit17 Custom relay mint stays behind the Custom product adapter", () => {
  const generic = read("routes/programmatic-of-writes.js");
  const custom = read("routes/custom-orders.js");
  const submissions = read("services/custom-content-submissions-service.js");
  assert.match(generic, /PUBLIC_RESERVE_KINDS = new Set\(\["MASS_QUEUE_CREATE", "MASS_QUEUE_CANCEL", "VAULT_RELAY_SEND", "VAULT_CREATE_LIST"\]\)/);
  assert.match(generic, /PUBLIC_LEASE_KINDS = new Set\(\[\.\.\.PUBLIC_RESERVE_KINDS, "CUSTOM_RELAY_SEND"\]\)/);
  assert.match(custom, /submissions\/:submissionId\/relay-write\/reserve/);
  assert.match(custom, /requireProductDevice\(req, req\.body\?\.deviceId\)/);
  assert.match(submissions, /CUSTOM_RELAY_SEND/);
  assert.match(submissions, /custom-relay:\$\{id\}:\$\{index\}/);
  assert.match(submissions, /nextUploadIndex\(row\)/);
});

test("Audit17 commit permit is single-revision and another authenticated device cannot race the active lease", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const reserved = await authority.reserveProgrammaticWrite(base);
    const lease = reserved.lease;
    await authority.startProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision });
    const first = await authority.prepareProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision });
    assert.equal(first.writeCommitRevision, 1);
    const duplicate = await authority.prepareProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision });
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.writeCommitRevision, 1);
    await assert.rejects(
      () => authority.prepareProgrammaticWrite({ ...base, deviceId: "device-b", writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision }),
      (error) => ["PROGRAMMATIC_WRITE_CLAIMED_BY_OTHER", "PROGRAMMATIC_WRITE_LEASE_STALE"].includes(error?.code),
    );
    assert.equal(getRow().writeCommitRevision, 1);
  });
});

test("Audit17 COMMITTING with missing lease expiry cannot be taken over", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const reserved = await authority.reserveProgrammaticWrite(base);
    const lease = reserved.lease;
    await authority.startProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision });
    await authority.prepareProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision });
    getRow().claimUntil = null;
    await assert.rejects(
      () => authority.reserveProgrammaticWrite(base),
      (error) => error?.code === "PROGRAMMATIC_WRITE_COMMIT_IN_FLIGHT",
    );
    assert.equal(getRow().status, "COMMITTING");
  });
});

test("Audit17 COMMITTING HTTP failure cannot be downgraded by client provenNoEffect", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const reserved = await authority.reserveProgrammaticWrite(base);
    const lease = reserved.lease;
    await authority.startProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision });
    await authority.prepareProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision });
    const failed = await authority.failProgrammaticWrite({
      ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision,
      failureCode: "HTTP_500",
      facts: { endpointSemantics: "NON_IDEMPOTENT_WRITE", writeReachedWire: true, provenNoEffect: true, httpStatus: 500 },
    });
    assert.equal(failed.reconciliationRequired, true);
    assert.equal(failed.delivery.status, "RECONCILE_REQUIRED");
    assert.ok(failed.lease?.token);
    assert.equal(failed.lease?.revision, getRow().leaseRevision);
    assert.equal(getRow().result.provenNoEffect, false);
    assert.equal(getRow().result.clientClaimedProvenNoEffect, true);
    await assert.rejects(
      () => authority.reserveProgrammaticWrite({ ...base, deviceId: "device-b" }),
      (error) => error?.code === "PROGRAMMATIC_WRITE_LEASE_BUSY",
    );
    const waited = await authority.reconcileProgrammaticWrite({
      ...base, writeId: reserved.delivery.id, leaseToken: failed.lease.token, leaseRevision: failed.lease.revision,
      outcome: "WAIT_FOR_READBACK", result: { successfulReadback: true },
    });
    assert.equal(waited.reconciliationRequired, true);
    assert.ok(waited.lease?.until);
    assert.equal(getRow().status, "RECONCILE_REQUIRED");
  });
});

test("Audit17 backend ignores a malicious idempotent client hint for COMMITTING MASS", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const reserved = await authority.reserveProgrammaticWrite(base);
    await authority.startProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision });
    await authority.prepareProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision });
    const failed = await authority.failProgrammaticWrite({
      ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision,
      failureCode: "write_outcome_ambiguous",
      facts: { endpointSemantics: "IDEMPOTENT_WRITE", provenNoEffect: true, writeReachedWire: false },
    });
    assert.equal(failed.reconciliationRequired, true);
    assert.equal(getRow().status, "RECONCILE_REQUIRED");
    assert.equal(getRow().failureCategory, "OUTCOME_UNKNOWN_RECONCILE");
    assert.equal(getRow().result.failureEvidence.endpointSemantics, "NON_IDEMPOTENT_WRITE");
    assert.equal(getRow().result.failureEvidence.reportedEndpointSemantics, "IDEMPOTENT_WRITE");
  });
});

test("Audit17 stranded programmatic reconciliation auto-closes no-retry after the bounded window", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const reserved = await authority.reserveProgrammaticWrite(base);
    await authority.startProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision });
    await authority.prepareProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision });
    const failed = await authority.failProgrammaticWrite({
      ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision,
      failureCode: "write_outcome_unknown", facts: {},
    });
    getRow().writeCommitAt = new Date(Date.now() - 31 * 60_000);
    getRow().result.reconciliationStartedAt = getRow().writeCommitAt.toISOString();
    getRow().claimUntil = null;
    getRow().leaseTokenHash = null;
    const changed = await authority.sweepExpiredProgrammaticWriteLeases({ agencyId: base.agencyId, creatorId: base.creatorId, now: new Date() });
    assert.equal(changed, 1);
    assert.equal(getRow().status, "FAILED");
    assert.equal(getRow().failureCode, "outcome_unresolved_do_not_retry");
    assert.equal(getRow().result.outcomeState, "UNRESOLVED_DO_NOT_RETRY");
    assert.equal(getRow().idempotencyKey, base.idempotencyKey);
    assert.ok(failed.lease?.token);
  });
});

test("Audit17 SOURCE_DEVICE payload cannot migrate before commit but another device may reconcile after expired COMMITTING", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const first = await authority.reserveProgrammaticWrite(base);
    getRow().claimUntil = new Date(Date.now() - 1_000);
    await assert.rejects(
      () => authority.reserveProgrammaticWrite({ ...base, deviceId: "device-b" }),
      (error) => error?.code === "PROGRAMMATIC_WRITE_SOURCE_DEVICE_REQUIRED",
    );

    const sameSource = await authority.reserveProgrammaticWrite(base);
    await authority.startProgrammaticWrite({ ...base, writeId: sameSource.delivery.id, leaseToken: sameSource.lease.token, leaseRevision: sameSource.lease.revision });
    await authority.prepareProgrammaticWrite({ ...base, writeId: sameSource.delivery.id, leaseToken: sameSource.lease.token, leaseRevision: sameSource.lease.revision });
    getRow().claimUntil = new Date(Date.now() - 1_000);
    const reconciliation = await authority.reserveProgrammaticWrite({ ...base, deviceId: "device-b" });
    assert.equal(reconciliation.delivery.status, "RECONCILE_REQUIRED");
    assert.equal(reconciliation.delivery.sourceDeviceId, "device-a");
    assert.equal(reconciliation.lease.revision, getRow().leaseRevision);
  });
});

test("Audit17 generic GET derives stored product permission and does not expose product-adapter-only writes", () => {
  const service = read("services/programmatic-of-write-authority-service.js");
  assert.match(service, /getProgrammaticWrite[\s\S]*productKind\(storedKind\)/);
  assert.match(service, /PROGRAMMATIC_WRITE_GET_FORBIDDEN/);
  assert.match(service, /permissionKey: config\.permissionKey/);
});

test("Audit17 pre-COMMITTING product routes retain creator, device, permission and access-epoch fences", () => {
  const route = read("routes/programmatic-of-writes.js");
  const service = read("services/programmatic-of-write-authority-service.js");
  const prepare = route.slice(route.indexOf('for (const action of ["start", "prepare-write"]'), route.indexOf('router.post("/:writeId/checkpoint"'));
  assert.match(prepare, /publicKindDevice/);
  assert.match(prepare, /requireProductCreator/);
  assert.match(prepare, /requireProductPermission/);
  assert.match(service, /assertExecutionAccessFence/);
  assert.match(service, /leaseAccessEpoch/);
  assert.match(service, /claimedByDeviceId/);
});



test("Audit17 unresolved reconciliation may close terminally without reopening the logical commit", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const reserved = await authority.reserveProgrammaticWrite(base);
    const lease = reserved.lease;
    await authority.startProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision });
    await authority.prepareProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision });
    const failed = await authority.failProgrammaticWrite({
      ...base, writeId: reserved.delivery.id, leaseToken: lease.token, leaseRevision: lease.revision,
      failureCode: "WRITE_OUTCOME_AMBIGUOUS", facts: { endpointSemantics: "NON_IDEMPOTENT_WRITE", writeReachedWire: true },
    });
    const closed = await authority.closeProgrammaticWriteUnresolved({
      ...base, writeId: reserved.delivery.id, leaseToken: failed.lease.token, leaseRevision: failed.lease.revision, reason: "manual support close",
    });
    assert.equal(closed.delivery.status, "FAILED");
    assert.equal(getRow().failureCode, "outcome_unresolved_do_not_retry");
    assert.equal(getRow().result.outcomeState, "UNRESOLVED_DO_NOT_RETRY");
    assert.equal(getRow().idempotencyKey, base.idempotencyKey);
    const replay = await authority.reserveProgrammaticWrite(base);
    assert.equal(replay.replay, true);
    assert.equal(replay.lease, null);
    assert.equal(replay.delivery.status, "FAILED");
  });
});


test("Audit17 reconciliation lease is exclusive, renewed by WAIT, and an expired token cannot keep reconciling", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const reserved = await authority.reserveProgrammaticWrite(base);
    await authority.startProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision });
    await authority.prepareProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision });
    const failed = await authority.failProgrammaticWrite({
      ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision,
      failureCode: "temporary_of_error", facts: { endpointSemantics: "NON_IDEMPOTENT_WRITE", writeReachedWire: true, httpStatus: 500 },
    });
    assert.equal(failed.reconciliationRequired, true);
    assert.ok(failed.lease?.token);
    await assert.rejects(() => authority.reserveProgrammaticWrite(base), (error) => error?.code === "PROGRAMMATIC_WRITE_LEASE_BUSY");

    const before = failed.lease.until.getTime();
    const waited = await authority.reconcileProgrammaticWrite({
      ...base, writeId: reserved.delivery.id, leaseToken: failed.lease.token, leaseRevision: failed.lease.revision,
      outcome: "WAIT_FOR_READBACK", result: { successfulReadback: true },
    });
    assert.equal(waited.reconciliationRequired, true);
    assert.ok(waited.lease.until.getTime() >= before);

    getRow().claimUntil = new Date(Date.now() - 1_000);
    await assert.rejects(
      () => authority.reconcileProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: failed.lease.token, leaseRevision: failed.lease.revision, outcome: "WAIT_FOR_READBACK", result: {} }),
      (error) => error?.code === "PROGRAMMATIC_WRITE_LEASE_EXPIRED",
    );
    const takeover = await authority.reserveProgrammaticWrite({ ...base, deviceId: "device-b" });
    assert.equal(takeover.reconciliationRequired, true);
    assert.equal(takeover.delivery.status, "RECONCILE_REQUIRED");
    assert.equal(takeover.delivery.leaseRevision > failed.lease.revision, true);
  });
});

test("Audit17 client failure/checkpoint JSON cannot overwrite server-owned authority fields", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const reserved = await authority.reserveProgrammaticWrite(base);
    await authority.checkpointProgrammaticWrite({
      ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision,
      result: { massPreflight: { ids: ["q0"] }, programmaticWriteKind: "VAULT_CREATE_LIST", outcomeState: "PROVEN_SUCCESS", reservedAt: "fake" },
    });
    assert.equal(getRow().result.programmaticWriteKind, "MASS_QUEUE_CREATE");
    assert.notEqual(getRow().result.outcomeState, "PROVEN_SUCCESS");
    await authority.startProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision });
    await authority.prepareProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision });
    await authority.failProgrammaticWrite({
      ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision,
      failureCode: "temporary_of_error",
      facts: { endpointSemantics: "NON_IDEMPOTENT_WRITE", writeReachedWire: true, programmaticWriteKind: "EVIL", outcomeState: "PROVEN_SUCCESS", reservedAt: "evil", httpStatus: 500 },
    });
    assert.equal(getRow().result.programmaticWriteKind, "MASS_QUEUE_CREATE");
    assert.equal(getRow().result.outcomeState, "RECONCILE_REQUIRED");
    assert.equal(getRow().result.reservedAt === "evil", false);
    assert.equal(getRow().result.failureEvidence.httpStatus, 500);
  });
});

test("Audit17 terminal duplicate complete does not disclose durable result after creator access revoke", async () => {
  await withAuthority(async ({ authority, access }) => {
    const reserved = await authority.reserveProgrammaticWrite(base);
    await authority.startProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision });
    await authority.prepareProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision });
    const completed = await authority.completeProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision, result: { queueId: "queue-secret" }, messageId: "must-not-be-queue" });
    assert.equal(completed.delivery.result.queueId, "queue-secret");
    assert.equal(completed.delivery.messageId, null);
    access.enabled = false;
    await assert.rejects(
      () => authority.completeProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: "stale-terminal", leaseRevision: reserved.lease.revision, result: {} }),
      (error) => error?.code === "PROGRAMMATIC_WRITE_TERMINAL_RESULT_FORBIDDEN" && error?.status === 403,
    );
  });
});

test("Audit17 custom unresolved close stays behind the Custom product adapter", () => {
  const genericRoute = read("routes/programmatic-of-writes.js");
  const customRoute = read("routes/custom-orders.js");
  const customService = read("services/custom-content-submissions-service.js");
  assert.match(genericRoute, /close-unresolved[\s\S]{0,700}publicKindAccess/);
  assert.match(customRoute, /submissions\/:submissionId\/relay-write\/close-unresolved/);
  assert.match(customService, /expectedIdempotencyKey:\s*`custom-relay:\$\{id\}:\$\{index\}`/);
});

test("Audit17 shared lease sweeper dispatches programmatic rows to programmatic policy and automation rows to automation policy", () => {
  const automationService = read("services/automation-action-delivery-service.js");
  const programmaticService = read("services/programmatic-of-write-authority-service.js");
  assert.match(automationService, /sweepExpiredProgrammaticWriteLeases\(\{ now, agencyId: options\.agencyId, creatorIds: options\.creatorIds \}\)/);
  assert.match(automationService, /async function sweepExpiredAutomationLeases/);
  assert.match(automationService, /scopeWhere[\s\S]*originKind:\s*"AUTOMATION"[\s\S]*status:\s*\{\s*in:\s*LEASED_STATUSES/);
  assert.match(programmaticService, /sweepExpiredAutomationLeases\(\{ db: tx, now, agencyId, creatorIds: \[creatorId\] \}\)/);
  assert.match(programmaticService, /originKind:\s*\{\s*not:\s*"AUTOMATION"\s*\}/);
  assert.match(programmaticService, /CLAIMED[\s\S]*RUNNING[\s\S]*COMMITTING[\s\S]*RECONCILE_REQUIRED/);
});

test("Audit17 bounded WAIT closes MASS permanently unresolved and generic manual-match cannot fabricate success", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const reserved = await authority.reserveProgrammaticWrite(base);
    await authority.startProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision });
    await authority.prepareProgrammaticWrite({ ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision });
    const failed = await authority.failProgrammaticWrite({
      ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision,
      failureCode: "write_outcome_unknown", facts: { endpointSemantics: "NON_IDEMPOTENT_WRITE", writeReachedWire: true },
    });
    getRow().writeCommitAt = new Date(Date.now() - 31 * 60_000);
    getRow().result.reconciliationStartedAt = getRow().writeCommitAt.toISOString();
    const closed = await authority.reconcileProgrammaticWrite({
      ...base, writeId: reserved.delivery.id, leaseToken: failed.lease.token, leaseRevision: failed.lease.revision,
      outcome: "WAIT_FOR_READBACK", result: { successfulReadback: true, candidates: [{ queueId: "shape-only" }] },
    });
    assert.equal(closed.unresolved, true);
    assert.equal(closed.delivery.status, "FAILED");
    assert.equal(closed.delivery.failureCode, "outcome_unresolved_do_not_retry");
    assert.equal(closed.delivery.result.outcomeState, "UNRESOLVED_DO_NOT_RETRY");
    assert.equal(getRow().remoteLifecycleState, "UNKNOWN");
    assert.equal(getRow().leaseTokenHash, null);

    const replay = await authority.reserveProgrammaticWrite(base);
    assert.equal(replay.lease, null);
    assert.equal(replay.delivery.id, reserved.delivery.id);
    assert.equal(replay.delivery.status, "FAILED");

    await assert.rejects(
      () => authority.resolveProgrammaticWriteUnresolvedMatched({ ...base, writeId: reserved.delivery.id, result: { queueId: "queue-manual-1" } }),
      (error) => error?.code === "MASS_QUEUE_CORRELATION_PROOF_REQUIRED",
    );
    assert.equal(getRow().status, "FAILED");
    assert.equal(getRow().remoteLifecycleState, "UNKNOWN");
  });
});

test("Audit17 CUSTOM_MANUAL_SEND grants one server-visible commit permit across two devices and never allows ordinary reconciliation takeover", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const manual = {
      kind: "CUSTOM_MANUAL_SEND", agencyId: "agency-a", userId: "user-a", memberId: "member-a", accessEpoch: 7,
      creatorId: "creator-a", deviceId: "device-a", idempotencyKey: "custom-manual:order-a:submission-a:0",
      payloadFingerprint: "sha256:manual-a", payload: { customOrderId: "order-a", submissionId: "submission-a", creatorId: "creator-a", dialogId: "fan-a", attemptedMediaIds: ["9001"], deliveryPhase: 0, expectedPriceCents: 1000, actualPriceCents: 1000 },
      targetId: "order-a", fanId: "fan-a", dialogId: "fan-a", permissionKeyOverride: "chats.reply", allowReconciliationTakeover: false,
    };
    const reserved = await authority.reserveProgrammaticWrite(manual);
    const started = await authority.startProgrammaticWrite({ ...manual, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision, permissionKey: "chats.reply" });
    assert.equal(started.delivery.status, "RUNNING");
    const prepared = await authority.prepareProgrammaticWrite({ ...manual, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision, permissionKey: "chats.reply" });
    assert.equal(prepared.delivery.status, "COMMITTING");
    assert.equal(prepared.writeCommitRevision, 1);

    await assert.rejects(
      () => authority.reserveProgrammaticWrite({ ...manual, deviceId: "device-b" }),
      (error) => error?.code === "PROGRAMMATIC_WRITE_COMMIT_IN_FLIGHT" && error?.status === 409,
    );

    getRow().claimUntil = new Date(Date.now() - 1_000);
    await assert.rejects(
      () => authority.reserveProgrammaticWrite({ ...manual, deviceId: "device-b" }),
      (error) => error?.code === "PROGRAMMATIC_WRITE_RECONCILIATION_REQUIRED" && error?.status === 409,
    );
    assert.equal(getRow().status, "RECONCILE_REQUIRED");
  });
});



test("Audit17 CUSTOM_MANUAL_V2 atomically binds settlement capability to COMMITTING and duplicate grant recovery preserves earlier tokens", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const manual = {
      kind: "CUSTOM_MANUAL_SEND", agencyId: "agency-a", userId: "user-a", memberId: "member-a", accessEpoch: 7,
      creatorId: "creator-a", deviceId: "device-a", idempotencyKey: "custom-manual:order-v2:submission-a:0",
      payloadFingerprint: "sha256:manual-v2", payload: { customOrderId: "order-v2", submissionId: "submission-a", creatorId: "creator-a", dialogId: "fan-a", attemptedMediaIds: ["9001"], deliveryPhase: 0, expectedPriceCents: 1000, actualPriceCents: 1000, networkRequestId: "network-v2-exact" },
      targetId: "order-v2", fanId: "fan-a", dialogId: "fan-a", permissionKeyOverride: "chats.reply", allowReconciliationTakeover: false,
    };
    const reserved = await authority.reserveProgrammaticWrite(manual);
    await authority.startProgrammaticWrite({ ...manual, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision, permissionKey: "chats.reply" });
    const prepared = await authority.prepareProgrammaticWrite({ ...manual, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision, permissionKey: "chats.reply", mintCustomManualSettlementCapability: true });
    assert.equal(prepared.delivery.status, "COMMITTING");
    assert.ok(prepared.settlementToken);
    assert.equal(getRow().result.customManualSettlementTokenHashes.length, 1, "first token hash must commit in the same transition as COMMITTING");

    const recovered = await authority.attachCustomManualSettlementCapability({
      agencyId: "agency-a", creatorId: "creator-a", deviceId: "device-a", userId: "user-a",
      idempotencyKey: manual.idempotencyKey, payloadFingerprint: manual.payloadFingerprint, networkRequestId: "network-v2-exact", writeCommitRevision: 0,
    });
    assert.ok(recovered.settlementToken);
    assert.notEqual(recovered.settlementToken, prepared.settlementToken);
    assert.equal(recovered.writeId, reserved.delivery.id);
    assert.equal(recovered.writeCommitRevision, prepared.writeCommitRevision);
    assert.equal(getRow().result.customManualSettlementTokenHashes.length, 2, "recovery must append, never evict an already issued capability");

    await assert.rejects(() => authority.attachCustomManualSettlementCapability({
      agencyId: "agency-a", creatorId: "creator-a", deviceId: "device-a", userId: "user-a",
      idempotencyKey: manual.idempotencyKey, payloadFingerprint: "sha256:wrong", networkRequestId: "network-v2-exact", writeCommitRevision: prepared.writeCommitRevision,
    }), (error) => error?.code === "CUSTOM_MANUAL_WRITE_BINDING_MISMATCH");
    await assert.rejects(() => authority.attachCustomManualSettlementCapability({
      agencyId: "agency-a", creatorId: "creator-a", deviceId: "device-a", userId: "user-a",
      idempotencyKey: manual.idempotencyKey, payloadFingerprint: manual.payloadFingerprint, networkRequestId: "network-v2-other", writeCommitRevision: prepared.writeCommitRevision,
    }), (error) => error?.code === "CUSTOM_MANUAL_WRITE_BINDING_MISMATCH");
    await assert.rejects(() => authority.attachCustomManualSettlementCapability({
      agencyId: "agency-a", creatorId: "creator-a", deviceId: "device-a", userId: "user-a",
      idempotencyKey: manual.idempotencyKey, payloadFingerprint: manual.payloadFingerprint, networkRequestId: "network-v2-exact", writeCommitRevision: prepared.writeCommitRevision + 1,
    }), (error) => error?.code === "CUSTOM_MANUAL_WRITE_NOT_COMMITTING");

    const issued = [prepared.settlementToken, recovered.settlementToken];
    for (let index = 0; index < 6; index += 1) {
      const grant = await authority.attachCustomManualSettlementCapability({
        agencyId: "agency-a", creatorId: "creator-a", deviceId: "device-a", userId: "user-a",
        idempotencyKey: manual.idempotencyKey, payloadFingerprint: manual.payloadFingerprint, networkRequestId: "network-v2-exact", writeCommitRevision: prepared.writeCommitRevision,
      });
      issued.push(grant.settlementToken);
    }
    assert.equal(getRow().result.customManualSettlementTokenHashes.length, issued.length, "issued settlement capabilities must not be evicted by later exact duplicate recovery");
    assert.equal(new Set(issued).size, issued.length, "each recovery grant must mint an independent capability");
  });
});

test("Audit17 CUSTOM_MANUAL_SEND may rebind changed business payload only while previous attempt is proven precommit", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const manual = {
      kind: "CUSTOM_MANUAL_SEND", agencyId: "agency-a", userId: "user-a", memberId: "member-a", accessEpoch: 7,
      creatorId: "creator-a", deviceId: "device-a", idempotencyKey: "custom-manual:order-a:submission-a:0",
      payloadFingerprint: "sha256:manual-before", payload: { customOrderId: "order-a", submissionId: "submission-a", deliveryPhase: 0, expectedPriceCents: 1000, actualPriceCents: 1000 },
      targetId: "order-a", fanId: "fan-a", dialogId: "fan-a", permissionKeyOverride: "chats.reply", allowReconciliationTakeover: false,
    };
    const reserved = await authority.reserveProgrammaticWrite(manual);
    await authority.failProgrammaticWrite({ ...manual, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision, permissionKey: "chats.reply", failureCode: "user_cancelled_precommit", error: "no wire", facts: { provenNoEffect: true, phase: "PRECOMMIT" } });
    assert.equal(getRow().status, "RETRY_SCHEDULED");
    assert.equal(getRow().writeCommitAt, null);

    await assert.rejects(() => authority.reserveProgrammaticWrite({ ...manual, payloadFingerprint: "sha256:manual-after", payload: { ...manual.payload, expectedPriceCents: 500, actualPriceCents: 500 } }),
      error => error.code === "PROGRAMMATIC_WRITE_NOT_DUE");
    assert.equal(getRow().payloadFingerprint, "sha256:manual-before", "retry denial cannot rebind the business payload");
    getRow().notBefore = new Date(Date.now() - 1);

    const rebound = await authority.reserveProgrammaticWrite({ ...manual, payloadFingerprint: "sha256:manual-after", payload: { ...manual.payload, expectedPriceCents: 500, actualPriceCents: 500 } });
    assert.equal(rebound.delivery.status, "CLAIMED");
    assert.equal(getRow().payloadFingerprint, "sha256:manual-after");
    assert.equal(getRow().payload.expectedPriceCents, 500);
  });
});

test("216 programmatic retry deadline cannot be bypassed at reserve, start or prepare", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const reserved = await authority.reserveProgrammaticWrite(base);
    const input = { ...base, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision };
    getRow().notBefore = new Date(Date.now() + 3600000);
    await assert.rejects(() => authority.startProgrammaticWrite(input), error => error.code === "PROGRAMMATIC_WRITE_NOT_DUE");
    assert.equal(getRow().status, "CLAIMED");
    const revision = getRow().leaseRevision;
    await assert.rejects(() => authority.reserveProgrammaticWrite(base), error => error.code === "PROGRAMMATIC_WRITE_NOT_DUE");
    assert.equal(getRow().leaseRevision, revision, "an early retry must not invalidate the current lease");
    getRow().notBefore = new Date(Date.now() - 1);
    await authority.startProgrammaticWrite(input);
    getRow().notBefore = new Date(Date.now() + 3600000);
    await assert.rejects(() => authority.prepareProgrammaticWrite(input), error => error.code === "PROGRAMMATIC_WRITE_NOT_DUE");
    assert.equal(getRow().writeCommitRevision, 0);
    assert.equal(getRow().writeCommitAt, null);
    getRow().notBefore = new Date(Date.now() - 1);
    const prepared = await authority.prepareProgrammaticWrite(input);
    assert.equal(prepared.writeCommitRevision, 1, "the same operation becomes executable when its deadline is due");
  });
});

test("Audit17 generic settlement endpoints cannot bypass CUSTOM_MANUAL_SEND product-specific Team/Custom projection", async () => {
  await withAuthority(async ({ authority, getRow }) => {
    const manual = {
      kind: "CUSTOM_MANUAL_SEND", agencyId: "agency-a", userId: "user-a", memberId: "member-a", accessEpoch: 7,
      creatorId: "creator-a", deviceId: "device-a", idempotencyKey: "custom-manual:order-product-settle:submission-a:0",
      payloadFingerprint: "sha256:manual-product-settle", payload: { customOrderId: "order-product-settle", submissionId: "submission-a", creatorId: "creator-a", dialogId: "fan-a", attemptedMediaIds: ["9001"], deliveryPhase: 0, expectedPriceCents: 1000, actualPriceCents: 1000 },
      targetId: "order-product-settle", fanId: "fan-a", dialogId: "fan-a", permissionKeyOverride: "chats.reply", allowReconciliationTakeover: false,
    };
    const reserved = await authority.reserveProgrammaticWrite(manual);
    await authority.startProgrammaticWrite({ ...manual, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision, permissionKey: "chats.reply" });
    const prepared = await authority.prepareProgrammaticWrite({ ...manual, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: reserved.lease.revision, permissionKey: "chats.reply" });
    await assert.rejects(() => authority.completeProgrammaticWrite({
      ...manual, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: prepared.delivery.leaseRevision,
      result: { messageId: "remote-message-1", mediaIds: ["9001"], customOrderId: "order-product-settle", submissionId: "submission-a" },
    }), (error) => error?.code === "PROGRAMMATIC_WRITE_PRODUCT_SETTLEMENT_REQUIRED");

    const failed = await authority.failProgrammaticWrite({
      ...manual, writeId: reserved.delivery.id, leaseToken: reserved.lease.token, leaseRevision: prepared.delivery.leaseRevision,
      failureCode: "write_outcome_unknown", facts: { endpointSemantics: "NON_IDEMPOTENT_WRITE", writeReachedWire: true },
    });
    await assert.rejects(() => authority.reconcileProgrammaticWrite({
      ...manual, writeId: reserved.delivery.id, leaseToken: failed.lease.token, leaseRevision: failed.lease.revision,
      outcome: "MATCHED", result: { messageId: "remote-message-1", mediaIds: ["9001"], customOrderId: "order-product-settle", submissionId: "submission-a" },
    }), (error) => error?.code === "PROGRAMMATIC_WRITE_PRODUCT_SETTLEMENT_REQUIRED");

    getRow().writeCommitAt = new Date(Date.now() - 31 * 60_000);
    getRow().result.reconciliationStartedAt = getRow().writeCommitAt.toISOString();
    const closed = await authority.reconcileProgrammaticWrite({
      ...manual, writeId: reserved.delivery.id, leaseToken: failed.lease.token, leaseRevision: failed.lease.revision,
      outcome: "WAIT_FOR_READBACK", result: { successfulReadback: false, negativeObservationIsNotProof: true },
    });
    assert.equal(closed.delivery.failureCode, "outcome_unresolved_do_not_retry");
    await assert.rejects(() => authority.resolveProgrammaticWriteUnresolvedMatched({
      ...manual, writeId: reserved.delivery.id, result: { messageId: "remote-message-1" },
    }), (error) => error?.code === "PROGRAMMATIC_WRITE_PRODUCT_SETTLEMENT_REQUIRED");
  });
});


test("native OF MASS page actions require a server-visible physical commit permit and V3 settlement survives auth retirement", () => {
  const route = read("routes/programmatic-of-writes.js");
  const block = route.slice(route.indexOf('router.post("/mass-native/preflight"'), route.indexOf('router.post("/mass-intent/reserve"'));
  assert.match(block, /authorityVersion:\s*z\.enum\(\["MASS_NATIVE_V2",\s*"MASS_NATIVE_V3"\]\)/);
  assert.match(block, /operation:\s*z\.enum\(\["CREATE",\s*"CANCEL"\]\)/);
  assert.match(block, /requestKey:\s*z\.string\(\)\.min\(3\)\.max\(500\)/);
  assert.match(block, /requireProductCreator\(req,\s*input\.creatorId\)/);
  assert.match(block, /requireProductPermission\(req,\s*"chats\.mass_message"/);
  assert.match(block, /authorizeNativeMassWrite\(\{\s*\.\.\.actor\(req\),\s*\.\.\.input\s*\}\)/);
  assert.match(block, /router\.post\("\/mass-native\/:writeId\/complete"/); // V2 rolling fallback remains authenticated
  assert.doesNotMatch(block, /MASS_NATIVE_V1|publicKindAccess\(req,\s*"MASS_QUEUE_CREATE"/);

  const settlement = read("routes/programmatic-of-write-settlement.js");
  assert.match(settlement, /authorityVersion:\s*z\.literal\("MASS_NATIVE_V3"\)/);
  assert.match(settlement, /settlementToken:\s*z\.string\(\)\.min\(20\)/);
  assert.match(settlement, /completeNativeMassWriteWithSettlementToken/);
  assert.match(settlement, /\/custom-manual\/:writeId\/settle/);
  assert.match(settlement, /CUSTOM_MANUAL_V2/);
  assert.match(settlement, /settleCustomManualDeliveryWithCapability/);
  assert.doesNotMatch(settlement, /authorizeNativeMassWrite|reserveProgrammaticWrite/);
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  const publicAt = server.indexOf('app.use("/api/programmatic-of-write-settlement", programmaticOfWriteSettlementRoutes)');
  const authAt = server.indexOf('app.use("/api/programmatic-of-writes", authRequired, programmaticOfWriteRoutes)');
  assert.ok(publicAt >= 0 && authAt > publicAt, "settlement-only capability must not be gated by a membership that can disappear after provider 2xx");
});

test("Audit17 programmatic maintenance drains bounded expired/stranded pages without a 10k horizon", () => {
  const service = read("services/programmatic-of-write-authority-service.js");
  const start = service.indexOf("async function sweepExpiredProgrammaticWriteLeases(");
  const end = service.indexOf("\n\nfunction massIntentTerminalOutcome", start);
  const sweep = service.slice(start, end);
  assert.match(sweep, /take: 100/);
  assert.match(sweep, /writeCommitAt: \{ lte:/);
  assert.match(sweep, /claimUntil: null/);
  assert.doesNotMatch(sweep, /take:\s*10000|take:\s*10_000|for \(;;\)/);
});

test("Phase4 billing blocks new programmatic reserve without creating a row", async () => {
  await withAuthority(async ({ authority, billing, getRow }) => {
    billing.trialEndsAt = new Date(Date.now() - 1000);
    await assert.rejects(authority.reserveProgrammaticWrite(base), { code: "CREATOR_SUBSCRIPTION_REQUIRED" });
    assert.equal(getRow(), null);
  });
});

test("Phase4 billing rechecks reserve/start/commit and restores the same write after payment", async () => {
  await withAuthority(async ({ authority, billing, getRow }) => {
    const r = await authority.reserveProgrammaticWrite(base);
    const input = { ...base, writeId: r.delivery.id, leaseToken: r.lease.token, leaseRevision: r.lease.revision };
    billing.trialEndsAt = new Date(Date.now() - 1000);
    await assert.rejects(authority.startProgrammaticWrite(input), { code: "CREATOR_SUBSCRIPTION_REQUIRED" });
    assert.equal(getRow().status, "CLAIMED");
    billing.coreValidFrom = new Date(Date.now() - 1000); billing.coreValidUntil = new Date(Date.now() + 60000);
    await authority.startProgrammaticWrite(input);
    billing.billingSupportHold = true;
    await assert.rejects(authority.prepareProgrammaticWrite(input), { code: "BILLING_ACCESS_HELD" });
    assert.equal(getRow().status, "RUNNING"); assert.equal(getRow().writeCommitRevision, 0);
    billing.billingSupportHold = false;
    await authority.prepareProgrammaticWrite(input);
    billing.billingSupportHold = true;
    const replay = await authority.prepareProgrammaticWrite(input);
    assert.equal(replay.duplicate, true); assert.equal(replay.writeCommitRevision, 1);
    const receipt = await authority.completeProgrammaticWrite({ ...input, result: { queueId: "receipt-after-hold" } });
    assert.equal(receipt.delivery.status, "COMPLETED");
  });
});

test("Phase4 billing does not authorize a new send from an unpaid reconciliation lease", async () => {
  await withAuthority(async ({ authority, billing, getRow }) => {
    const r = await authority.reserveProgrammaticWrite(base);
    const input = { ...base, writeId: r.delivery.id, leaseToken: r.lease.token, leaseRevision: r.lease.revision };
    await authority.startProgrammaticWrite(input); await authority.prepareProgrammaticWrite(input);
    getRow().claimUntil = new Date(Date.now() - 1);
    billing.trialEndsAt = new Date(Date.now() - 1000);
    const recovered = await authority.reserveProgrammaticWrite(base);
    assert.equal(recovered.reconciliationRequired, true);
    await assert.rejects(authority.prepareProgrammaticWrite({ ...input, leaseToken: recovered.lease.token, leaseRevision: recovered.lease.revision }), { code: "PROGRAMMATIC_WRITE_RECONCILIATION_REQUIRED" });
    assert.equal(getRow().writeCommitRevision, 1);
  });
});

function relayProof(input) {
  return {version:1,writeId:input.writeId,leaseRevision:input.leaseRevision,recipientId:"90",creatorRemoteId:"8",limit:40,
    observedAt:new Date().toISOString(),preflightEmpty:true,anchorMessageId:null,page:{hasMore:false,rows:[]}};
}
for (const kind of ["VAULT_RELAY_SEND","CUSTOM_RELAY_SEND"]) {
  const exercise = run => withAuthority(async ({ authority, getRow }) => {
    const operation={...base,kind,idempotencyKey:kind==="VAULT_RELAY_SEND"?"vault-relay:creator-a:relay-proof":"custom-relay:submission-proof:0",
      payload:{recipientId:"90"}};
    const reserved=await authority.reserveProgrammaticWrite(operation);
    const input={...operation,writeId:reserved.delivery.id,leaseToken:reserved.lease.token,leaseRevision:reserved.lease.revision};
    await authority.startProgrammaticWrite(input);
    const checkpoint=relayPreflight=>authority.checkpointProgrammaticWrite({...input,result:{relayPreflight}});
    const prepare=()=>authority.prepareExactProgrammaticWrite({...input,protocol:"EXACT_OF_RECEIPT_V1",relayProofVersion:1});
    return run({authority,getRow,input,checkpoint,prepare});
  });
  test("PW-10 | "+kind+" | proof gate, mixed versions and emergency stop", async () => {
    const released = getRow => {
      assert.equal(getRow().status,"RETRY_SCHEDULED");
      assert.equal(getRow().leaseTokenHash,null);
      assert.equal(getRow().claimedByDeviceId,null);
      assert.equal(getRow().writeCommitRevision,0);
    };
    await exercise(async({prepare,getRow}) => {
      await assert.rejects(prepare,{code:"RELAY_PAGE_PROOF_REQUIRED"});
      released(getRow);
    });
    for(const patch of [{version:undefined},{recipientId:"45"},{leaseRevision:0},{page:{rows:[],hasMore:true}},
      {page:{rows:[],hasMore:null}},{anchorMessageId:"1"},{page:{rows:[["8",200],["7",201]],hasMore:false},preflightEmpty:false,anchorMessageId:"8"}]){
      await exercise(async({checkpoint,input,getRow}) => {
        await assert.rejects(()=>checkpoint({...relayProof(input),...patch}),{code:"RELAY_PAGE_PROOF_REQUIRED"});
        released(getRow);
      });
    }
    await exercise(async({authority,checkpoint,input,getRow})=>{
      assert.equal((await checkpoint(relayProof(input))).relayProofVersion,1);
      await assert.rejects(()=>authority.prepareProgrammaticWrite(input),{code:"RELAY_PAGE_PROOF_REQUIRED"});
      released(getRow);
    });
    await exercise(async({checkpoint,prepare,input,getRow})=>{
      await checkpoint(relayProof(input));
      const prev=process.env.NOD_PAGE_WRITE_PAUSED;
      try {
        process.env.NOD_PAGE_WRITE_PAUSED="1";
        await assert.rejects(prepare,{code:"NOD_PAGE_WRITE_PAUSED"});
        released(getRow);
      } finally { if(prev===undefined)delete process.env.NOD_PAGE_WRITE_PAUSED; else process.env.NOD_PAGE_WRITE_PAUSED=prev; }
    });
  });
  test("PW-10 | "+kind+" | readback replaces stale counters even on expiry",()=>exercise(async({authority,getRow,input,checkpoint,prepare})=>{
    await checkpoint(relayProof(input));await prepare();
    const row=getRow();row.status="RECONCILE_REQUIRED";
    const wait=async result=>(await authority.reconcileProgrammaticWrite({...input,outcome:"WAIT_FOR_READBACK",result})).delivery.result;
    const good={relayReadbackCovered:true,relayCandidateCount:1,relayUncertainCandidateCount:0,
      relayReadbackProof:{version:1,writeId:row.id,writeCommitRevision:row.writeCommitRevision,recipientId:"90",
        page:{hasMore:false,rows:[["57",1766000000000]]}}};
    assert.equal((await wait(good)).relayReadbackCovered,true);
    for(const patch of [{relayReadbackError:"READ_FAILED"},{relayReadbackCovered:true},{...good,relayReadbackProof:{...good.relayReadbackProof,writeCommitRevision:11}},
      {...good,relayReadbackProof:{...good.relayReadbackProof,page:{...good.relayReadbackProof.page,hasMore:true}}}]){
      const next=await wait(patch);
      assert.equal(next.relayReadbackCovered,false);
      assert.ok(next.relayReconcileReason);
      for(const key of ["relayCandidateCount","relayApproximateMatchIsNotProof","relayReadbackProof"])assert.equal(Object.hasOwn(next,key),false);
      assert.equal((await wait(good)).relayCandidateCount,1);
    }
    await assert.rejects(()=>checkpoint(relayProof(input)),{code:"RELAY_PAGE_PROOF_REQUIRED"});
    row.writeCommitAt=new Date(Date.now()-31*60_000);
    const expired=await wait({relayReadbackError:"TRANSPORT"});
    assert.equal(expired.outcomeState,"UNRESOLVED_DO_NOT_RETRY");
    assert.equal(expired.relayReadbackCovered,false);
    assert.equal(expired.relayCandidateCount,undefined);
  }));
}
