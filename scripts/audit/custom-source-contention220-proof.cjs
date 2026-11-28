"use strict";

// Deterministic native PostgreSQL proof for the Customs source-admission
// lifecycle conflict. The caller supplies a disposable, fully installed DB.
// No provider is called. The confirmed relay receipt is synthetic fixture data.
// The real 180-second production claim lease expires on the database clock:
// this proof never rewrites a lease, retry timestamp, clock or production code.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const { assertTeamControlPlaneWriteAdmission, authorizeCreatorAccountWrite } = require("../../src/services/database-write-contract-service");
const { withProductBilling } = require("../../src/services/product-billing-context-service");
const { claimCustomContentSubmissionUploadWork } = require("../../src/services/custom-content-submissions-service");
const { publishDomainWork, WORK_CLASS } = require("../../src/services/domain-work-authority-service");
const { isCreatorLifecycleContention } = require("../../src/services/creator-lifecycle-contention");

async function runCustomSourceContentionProof({ db, onProgress = (message) => console.log(message) } = {}) {
  assert.equal(typeof db?.$transaction, "function", "A disposable real Prisma database is required");
  const prefix = `custom-contention220-${crypto.randomUUID()}`;
  const checks = [];
  const startedAt = new Date();
  const scope = await db.$transaction(async (tx) => {
    await assertTeamControlPlaneWriteAdmission(tx);
    await authorizeCreatorAccountWrite(tx);
    const agency = await tx.agency.create({ data: { name: prefix, trialEndsAt: new Date(Date.now() + 86_400_000) } });
    const user = await tx.user.create({ data: { email: `${prefix}@example.test`, passwordHash: "synthetic-proof-only" } });
    const member = await tx.agencyMember.create({ data: { agencyId: agency.id, userId: user.id, role: "OWNER", roleKey: "owner", assignedCreators: "all" } });
    const account = await tx.agencyTelegramMtprotoAccount.create({ data: {
      agencyId: agency.id, apiId: 220, encryptedPayload: "synthetic-not-a-session", iv: "synthetic", tag: "synthetic",
    } });
    const creator = await tx.creatorAccount.create({ data: { agencyId: agency.id, displayName: "Synthetic contention creator", status: "READY" } });
    return { agencyId: agency.id, member, creatorId: creator.id, accountId: account.id };
  });
  const order = await db.customOrder.create({ data: {
    agencyId: scope.agencyId, creatorId: scope.creatorId, createdByMemberId: scope.member.id,
    dialogId: "220001", scenario: "Synthetic confirmed-relay recovery", type: "CONTENT", status: "PENDING",
  } });
  const retryAt = new Date(Date.now() + 90_000);
  const submission = await db.customContentSubmission.create({ data: {
    agencyId: scope.agencyId, creatorId: scope.creatorId, customOrderId: order.id,
    telegramMessageIds: [220001], telegramSourceAccountId: scope.accountId, telegramSourceUserId: "220002",
    ofMediaIds: [], pipelineNextAttemptAt: retryAt,
    executionVaultFolderId: "synthetic-vault-folder", executionRelayRecipient: "synthetic_relay",
    executionPinnedAt: new Date(), executionProfileRevision: 1,
  } });
  const receipt = await db.automationDelivery.create({ data: {
    agencyId: scope.agencyId, creatorId: scope.creatorId, moduleKey: "customs", originKind: "INTERACTIVE",
    actionType: "CUSTOM_RELAY_SEND", status: "COMPLETED", idempotencyKey: `custom-relay:${submission.id}:0`,
    targetId: `${submission.id}:0`, payloadFingerprint: "synthetic-confirmed-relay-proof",
    payload: { submissionId: submission.id, expectedIndex: 0, telegramSourceAccountId: scope.accountId,
      telegramSourceUserId: "220002", telegramMessageId: "220001", recipient: "synthetic_relay",
      vaultFolderId: "synthetic-vault-folder", executionProfileRevision: 1 },
    result: { programmaticWriteKind: "CUSTOM_RELAY_SEND", mediaId: "220003" }, finishedAt: new Date(),
  } });
  // Model a canonical wake while the source retry clock is still in the future.
  // This is the real publisher, with every installed lifecycle trigger enabled.
  const work = await publishDomainWork({ db, agencyId: scope.agencyId, creatorId: scope.creatorId,
    partitionKey: scope.creatorId, workClass: WORK_CLASS.CUSTOM_SOURCE_PIPELINE,
    objectType: "CustomContentSubmission", objectId: submission.id });

  let lockArmed = true, claimBefore, releaseLock, lockPromise;
  const release = new Promise((resolve) => { releaseLock = resolve; });
  const delegate = new Proxy(db.customContentSubmission, { get(target, key) {
    if (key === "findFirst") return async (args) => {
      const row = await target.findFirst(args);
      if (lockArmed && args?.where?.id === submission.id) {
        lockArmed = false;
        claimBefore = await db.domainWorkItem.findUniqueOrThrow({ where: { id: work.id } });
        assert.equal(claimBefore.state, "CLAIMED", "the initial admission must already be committed");
        let locked, failed;
        const ready = new Promise((resolve, reject) => { locked = resolve; failed = reject; });
        lockPromise = db.$transaction(async (tx) => {
          await tx.$queryRawUnsafe('SELECT "id" FROM "CreatorAccount" WHERE "id"=$1 FOR UPDATE', scope.creatorId);
          locked();
          await release;
        }, { timeout: 15_000 }).catch((error) => { failed(error); throw error; });
        await ready;
      }
      return row;
    };
    const value = target[key];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const wrapped = new Proxy(db, { get(target, key) {
    if (key === "customContentSubmission") return delegate;
    const value = target[key];
    return typeof value === "function" ? value.bind(target) : value;
  } });
  const pass = (client = db) => withProductBilling(scope.agencyId, () => claimCustomContentSubmissionUploadWork({
    agencyId: scope.agencyId, member: scope.member, deviceId: "synthetic-native-device", leases: [], limit: 1, db: client,
  }));

  let conflict;
  try {
    await assert.rejects(() => pass(wrapped), (error) => {
      conflict = error;
      return error.name === "PrismaClientUnknownRequestError"
        && /PostgresError \{ code: "55P03", message: "PHASE2_CREATOR_LIFECYCLE_BUSY [^"\r\n]+table=DomainWorkItem"/.test(error.message);
    });
  } finally {
    releaseLock();
    if (lockPromise) await lockPromise;
  }
  const claimAfter = await db.domainWorkItem.findUniqueOrThrow({ where: { id: work.id } });
  assert.deepEqual(claimAfter, claimBefore, "the failed yield must roll back its complete transaction");
  assert.deepEqual(await db.customContentSubmission.findUniqueOrThrow({ where: { id: submission.id } }), submission);
  assert.deepEqual(await db.automationDelivery.findUniqueOrThrow({ where: { id: receipt.id } }), receipt);
  checks.push({ name: "native NOWAIT yield conflict rolls back after a separately committed claim", ok: true,
    prismaErrorName: conflict.name, prismaCode: conflict.code || null, sqlState: "55P03",
    productionClassifierRecognizesNativeEnvelope: isCreatorLifecycleContention(conflict),
    claimState: claimAfter.state, leaseUntil: claimAfter.leaseUntil.toISOString(),
    canonicalRetryAt: retryAt.toISOString(), ownerAndFenceUnchanged: true, fullClaimRowUnchanged: true,
    canonicalSubmissionUnchanged: true, confirmedRelayReceiptUnchanged: true });
  onProgress("PASS custom-source-contention220: real conflict and complete rollback; waiting for the original 180-second lease");

  const immediately = await pass();
  assert.equal(immediately.items.length, 0);
  assert.deepEqual(await db.domainWorkItem.findUniqueOrThrow({ where: { id: work.id } }), claimAfter);
  checks.push({ name: "a new pass cannot steal an unexpired source claim", ok: true, returnedItems: 0 });

  let waitIterations = 0;
  while (true) {
    const [clock] = await db.$queryRawUnsafe('SELECT clock_timestamp() AS "now"');
    const remaining = +claimAfter.leaseUntil - +clock.now;
    if (remaining <= 0) break;
    assert.ok(Date.now() - startedAt.getTime() < 230_000, "real expiry wait must remain bounded");
    onProgress(`WAIT custom-source-contention220: ${Math.ceil(remaining / 1000)} seconds until the unchanged lease expires`);
    await delay(Math.min(30_000, remaining + 25));
    waitIterations += 1;
  }
  const recovered = await pass();
  assert.equal(recovered.items.length, 1);
  assert.equal(recovered.items[0].kind, "FINALIZE_LIBRARY", "a confirmed relay must never be offered for upload again");
  assert.equal(recovered.items[0].submission.id, submission.id);
  assert.deepEqual(recovered.items[0].submission.ofMediaIds, ["220003"]);
  assert.equal(recovered.items.some((item) => item.kind === "UPLOAD_MEDIA"), false);
  const finalWork = await db.domainWorkItem.findUniqueOrThrow({ where: { id: work.id } });
  assert.ok(finalWork.claimFence > claimAfter.claimFence, "reclaim must fence the expired owner");
  assert.notEqual(finalWork.ownerToken, claimAfter.ownerToken);
  const finalSubmission = await db.customContentSubmission.findUniqueOrThrow({ where: { id: submission.id } });
  assert.deepEqual(finalSubmission.ofMediaIds, ["220003"]);
  assert.deepEqual(await db.automationDelivery.findUniqueOrThrow({ where: { id: receipt.id } }), receipt);
  assert.equal(await db.automationDelivery.count({ where: { agencyId: scope.agencyId, actionType: "CUSTOM_RELAY_SEND" } }), 1);
  const completedAt = new Date();
  checks.push({ name: "real lease expiry reclaims safely and projects the existing relay proof without another upload", ok: true,
    realElapsedMs: completedAt - startedAt, waitIterations, returnedWorkKind: recovered.items[0].kind,
    confirmedRelayReceipts: 1, originalRelayReceiptUnchanged: true, canonicalMediaIds: finalSubmission.ofMediaIds,
    newClaimFence: String(finalWork.claimFence), expiredClaimFence: String(claimAfter.claimFence),
    clocksAltered: false, leasesAltered: false, externalProviderCalls: 0 });
  onProgress("PASS custom-source-contention220: real expiry, new fenced claim and FINALIZE_LIBRARY; no upload work returned");
  return { ok: true, startedAt: startedAt.toISOString(), completedAt: completedAt.toISOString(), checks };
}

// Standalone: Node 22, with ONLINOD_SQL_PROOF_RUNTIME pointing at an isolated
// installation of @embedded-postgres/<platform>-<arch>. Output is a directory.
async function main() {
  const fs = require("node:fs"), os = require("node:os"), path = require("node:path");
  const { createNativeCustomRuntime } = require("../test-support/custom-chain220-native-runtime.cjs");
  const runtimePath = process.env.ONLINOD_SQL_PROOF_RUNTIME;
  if (!runtimePath) throw new Error("ONLINOD_SQL_PROOF_RUNTIME_REQUIRED");
  const output = path.resolve(process.env.ONLINOD_SQL_PROOF_OUTPUT || fs.mkdtempSync(path.join(os.tmpdir(), "nod-source-contention220-proof-")));
  fs.mkdirSync(output, { recursive: true });
  const report = { ok: false, nativePostgres: true, node: process.version, productionAccessed: false, externalProviders: false };
  const keys = ["DATABASE_URL", "DIRECT_URL", "ONLINOD_NATIVE_TEST_DATABASE_URL"];
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  let fixture;
  try {
    fixture = await createNativeCustomRuntime({ runtimePath });
    for (const key of keys) process.env[key] = fixture.url;
    report.postgresVersion = fixture.version;
    report.migrations = fixture.migrations;
    Object.assign(report, await runCustomSourceContentionProof({ db: fixture.db }));
    console.log(JSON.stringify({ ok: report.ok, checks: report.checks.length, nativePostgres: true, output }));
    return report;
  } catch (error) {
    report.error = { code: error.code || null, message: error.message };
    throw error;
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    try {
      fs.writeFileSync(path.join(output, "custom-source-contention220-native.json"), JSON.stringify(report, null, 2));
      if (fixture) fs.writeFileSync(path.join(output, "custom-source-contention220-install.log"), fixture.installLog);
    } finally { if (fixture) await fixture.close(); }
  }
}

module.exports = { runCustomSourceContentionProof, main };
if (require.main === module) main().catch((error) => { console.error(error); process.exitCode = 1; });
