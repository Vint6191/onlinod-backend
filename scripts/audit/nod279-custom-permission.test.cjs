"use strict";

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const express = require("express");
const url = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;
if (!url) {
  test("PW-01/PW-02 | native PostgreSQL", { skip: "Local Core fixture required" }, () => {});
  return;
}
const target = new URL(url);
assert.ok(
  ["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(target.pathname)
);
const db = new (require("@prisma/client").PrismaClient)({ datasourceUrl: url });
require.cache[require.resolve("../../src/prisma")] = { exports: db };
const { scope } = require("./analytics-traffic/fixture.cjs");
const { readFolderState } = require("../../src/services/vault-folder-revision");
const {
  settleCustomManualDeliveryWithCapability: settle,
  acknowledgeCustomManualAttempt: ack,
} = require("../../src/services/custom-content-delivery-tracking-service");
after(() => db.$disconnect());

async function fixture() {
  const creatorId = randomUUID(),
    own = { creatorId, agencyId: "a" + creatorId };
  await scope(db, { ...own, userId: "u" + creatorId });
  const generation = randomUUID(),
    verifiedAt = new Date().toISOString();
  await db.vaultUnsortedSnapshot.create({
    data: {
      ...own,
      payload: {
        catalogProof: {
          version: 2,
          sourceKind: "MESSAGES",
          generation,
          jobId: randomUUID(),
          messagesFolderId: "777",
          count: 2,
          verifiedAt,
        },
        messagesFolderId: "777",
        lastFullScanAt: verifiedAt,
        scan: { status: "COMPLETED", catalogVerified: true },
      },
    },
  });
  await db.creatorMediaAsset.createMany({
    data: ["41", "42"].map((mediaId) => ({
      ...own,
      mediaId,
      catalogActive: true,
      catalogGeneration: generation,
      folderIds: ["100"],
      sortingStatus: "SORTED",
      folderMembershipKnown: true,
    })),
  });
  return own;
}
const read = (own, folderId = "100", mediaIds = ["41", "42"]) => readFolderState(db, { ...own, folderId, mediaIds });
async function live(t) {
  const own = await fixture();
  const { agencyId, creatorId } = own;
  const member = await db.agencyMember.findFirst({ where: { agencyId } });
  const userId = member.userId,
    deviceId = randomUUID(),
    dialogId = "777",
    folderId = "100";
  await db.workerDevice.create({ data: { agencyId, userId, id: deviceId } });
  await db.$executeRawUnsafe(`UPDATE "Agency" SET "trialEndsAt"=clock_timestamp()+interval '1 hour' WHERE id=$1`, agencyId);
  const initOrder = async (mediaId) => {
    const { id: customOrderId } = await db.customOrder.create({
      data: { ...own, dialogId, createdByMemberId: member.id, scenario: "test", priceCents: 1000 },
    });
    const mediaIds = [mediaId];
    const { vaultSettlementFingerprint } = require("../../src/services/custom-content-pipeline-authority-service");
    const { id: submissionId } = await db.customContentSubmission.create({
      data: {
        ...own,
        customOrderId,
        ofMediaIds: mediaIds,
        telegramMessageIds: [Number(mediaId)],
        executionVaultFolderId: folderId,
        executionProfileRevision: 1,
        executionPinnedAt: new Date(),
        vaultSettlementFolderId: folderId,
        vaultSettlementProfileRevision: 1,
        vaultSettlementMediaFingerprint: vaultSettlementFingerprint({ folderId, profileRevision: 1, mediaIds }),
        vaultSettlementConfirmedAt: new Date(),
        vaultSettlementConfirmedByDeviceId: deviceId,
        reviewStatus: "APPROVED",
        reviewedAt: new Date(),
        reviewedByMemberId: member.id,
      },
    });
    await db.creatorMediaAsset.updateMany({
      where: { ...own, mediaId },
      data: { source: "CUSTOM", customSubmissionId: submissionId, customOrderId, customFullPriceCents: 1000 },
    });
    return { customOrderId, submissionId };
  };
  const orders = { 41: await initOrder("41"), 42: await initOrder("42") };
  const other = randomUUID();
  await db.workerDevice.create({ data: { agencyId, userId, id: other } });
  const app = express();
  app.use(
    express.json(),
    (req, res, next) => {
      req.auth = { agencyId, membership: member, userId, deviceId: req.headers["x-test-pc"] || deviceId };
      next();
    },
    require("../../src/routes/custom-orders")
  );
  const server = app.listen(0, "127.0.0.1");
  await require("node:events").once(server, "listening");
  t.after(() => server.close());
  const post = async (path, body, pc = deviceId) => {
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/ready-deliveries/" + path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-pc": pc },
      body: JSON.stringify(body),
    });
    assert.match(response.headers.get("content-type"), /application\/json/, path + " HTTP " + response.status);
    return { status: response.status, ...(await response.json()) };
  };
  const state = await read(own);
  const fresh = (pc = deviceId, mediaId = "41") => ({
    creatorId,
    deviceId: pc,
    dialogId,
    mediaIds: [mediaId],
    priceCents: 1000,
    commitAuthorityVersion: "CUSTOM_MANUAL_V2",
    liveProtocol: "CUSTOM_MANUAL_LIVE_V1",
    networkRequestId: randomUUID(),
    permissionRequestId: randomUUID(),
    folderProof: {
      creatorId,
      folderId,
      ...orders[mediaId],
      dialogId,
      mediaIds: [mediaId],
      version: 1,
      signature: "a".repeat(64),
      revision: state.revision,
      generation: state.generation,
      multiPage: false,
    },
  });
  const stage = async (path, body, expected) => {
    const result = await post(path, body, body.deviceId);
    assert.equal(result.stage, expected, path + " " + (result.code || result.stage) + " " + (result.error || ""));
    assert.equal(result.protocol, "CUSTOM_MANUAL_LIVE_V1");
    assert.equal(result.permissionRequestId, body.permissionRequestId);
    if (body.requestDigest) assert.equal(result.requestDigest, body.requestDigest);
    if (path !== "release-live") assert.equal(result.allow, false);
    if (path !== "commit-live") assert.equal(result.commit?.settlementToken, undefined);
    return result;
  };
  const intent = async (body) =>
    Object.assign(body, { requestDigest: (await stage("intent-live", body, "INTENT")).requestDigest });
  const hold = async (body) => {
    const held = await stage("commit-live", await intent(body), "HELD");
    const { writeId, writeCommitRevision, settlementToken } = held.commit;
    assert.ok(settlementToken);
    return Object.assign(body, { writeId, writeCommitRevision, settlementToken });
  };
  const count = () =>
    db.automationDelivery.count({
      where: {
        ...own,
        actionType: "CUSTOM_MANUAL_SEND",
        status: { in: ["CLAIMED", "RUNNING", "COMMITTING", "RECONCILE_REQUIRED"] },
      },
    });
  return { post, own, member, other, count, fresh, intent, hold, stage };
}

test("PW-01 | Desktop 274 commit with exact folder proof never creates a grant", async (t) => {
  const { post, fresh, count } = await live(t);
  const old = fresh();
  delete old.liveProtocol;
  const result = await post("commit", old);
  assert.equal(await count(), 0);
  assert.equal(result.code, "CUSTOM_DELIVERY_CLIENT_UPGRADE_REQUIRED");
});

test("PW-01 | missing, expired, changed or previously committed requests do not mint on recovery", async (t) => {
  const { post, fresh, stage, hold, intent, count } = await live(t);
  const body = fresh();
  const denied = await stage("permission-status", body, "NOT_ISSUED");
  assert.equal(denied.deniedBeforeGrant, true);
  await intent(body);
  await stage("permission-status", body, "INTENT");
  assert.equal(await count(), 0);
  await db.$executeRawUnsafe(
    `UPDATE "CustomManualPermissionLifecycle" SET "acceptUntil"=clock_timestamp() AT TIME ZONE 'UTC' WHERE "permissionRequestId"=$1::text`,
    body.permissionRequestId
  );
  await stage("permission-status", body, "NOT_ISSUED");
  assert.notEqual((await post("commit-live", body)).stage, "HELD");
  assert.equal(await count(), 0);
  const grant = await hold(fresh());
  const read = () => db.$queryRawUnsafe(`SELECT * FROM "CustomManualWriteAttempt" WHERE "writeId"=$1::text`, grant.writeId);
  const before = await read();
  await stage("permission-status", grant, "HELD");
  const duplicate = await post("commit-live", grant);
  assert.equal(duplicate.commit?.settlementToken, undefined);
  assert.equal(
    (await post("permission-status", { ...grant, priceCents: 103 })).code,
    "CUSTOM_DELIVERY_PERMISSION_REQUEST_CONFLICT"
  );
  assert.deepEqual(await read(), before);
  assert.equal(await count(), 1);
});

test("PW-02 | expired HELD permits immediate new manual order while late release is rejected", async (t) => {
  const { fresh, stage, post, hold, count } = await live(t);
  const first = await hold(fresh());
  await db.$executeRawUnsafe(
    `UPDATE "CustomManualPermissionLifecycle" SET "heldUntil"=clock_timestamp() AT TIME ZONE 'UTC' WHERE "writeId"=$1::text`,
    first.writeId
  );
  await stage("permission-status", first, "CANCELED");
  const second = await hold(fresh());
  assert.equal(second.writeCommitRevision, first.writeCommitRevision + 1);
  assert.notEqual((await post("release-live", first)).allow, true);
  assert.equal(await count(), 1);
  await stage("cancel-live", { ...second, notDispatched: true, reason: "PAGE_DETACHED" }, "CANCELED");
  assert.equal(await count(), 0);
});

test("PW-01/PW-02 | two devices, lost reply, idempotent stop and only one physical release", async (t) => {
  const { fresh, stage, hold, post, other, count, intent } = await live(t);
  const body = await hold(fresh()),
    b = await intent(fresh(other));
  const lostRace = await post("commit-live", b, other);
  assert.notEqual(lostRace.stage, "HELD");
  const pair = await Promise.all([post("release-live", body), post("release-live", body)]);
  assert.equal(pair.filter((x) => x.allow).length, 1);
  await stage("permission-status", body, "RELEASED");
  const cancel = { ...body, notDispatched: true, reason: "PAGE_GATE_CLOSED" };
  assert.notEqual((await post("cancel-live", { ...cancel, writeCommitRevision: 3 })).stage, "CANCELED");
  assert.equal(await count(), 1);
  await stage("cancel-live", cancel, "CANCELED");
  await stage("cancel-live", cancel, "CANCELED");
  await stage("permission-status", b, "NOT_ISSUED");
  assert.equal(await count(), 0);
  await hold(fresh(other));
});

test("PW-01 | cancellation before commit is durable, simultaneous or lost commit has no repeat", async (t) => {
  const { fresh, intent, stage, post, count } = await live(t);
  const canceled = { ...fresh(), reason: "PAGE_STOPPED", notDispatched: true };
  await stage("cancel-live", canceled, "NOT_ISSUED");
  await stage("intent-live", canceled, "NOT_ISSUED");
  const pending = await intent(fresh());
  await stage("cancel-live", { ...pending, reason: "PAGE_STOPPED", notDispatched: true }, "NOT_ISSUED");
  await stage("commit-live", pending, "NOT_ISSUED");
  assert.equal(await count(), 0);
  const competing = await intent(fresh());
  const [grant, stop] = await Promise.all([
    post("commit-live", competing),
    post("cancel-live", { ...competing, reason: "PAGE_STOPPED", notDispatched: true }),
  ]);
  assert.ok(["NOT_ISSUED", "HELD"].includes(grant.stage));
  assert.equal(stop.stage, grant.stage);
  assert.equal(stop.commit?.settlementToken, undefined);
  if (grant.stage === "HELD") {
    const { writeId, writeCommitRevision, settlementToken } = grant.commit;
    await stage(
      "cancel-live",
      { ...competing, writeId, writeCommitRevision, settlementToken, reason: "PAGE_STOPPED", notDispatched: true },
      "CANCELED"
    );
  }
  const lost = await intent(fresh());
  await stage("commit-live", lost, "HELD");
  await stage("cancel-live", { ...lost, reason: "PAGE_STOPPED", notDispatched: true }, "HELD");
  assert.equal(await count(), 1);
  await db.$executeRawUnsafe(
    `UPDATE "CustomManualPermissionLifecycle" SET "heldUntil"=clock_timestamp() AT TIME ZONE 'UTC'
    WHERE "permissionRequestId"=$1::text`,
    lost.permissionRequestId
  );
  await stage("permission-status", lost, "CANCELED");
  const next = await stage("intent-live", fresh(), "INTENT");
  assert.notEqual(next.permissionRequestId, lost.permissionRequestId);
});

test("PW-02 | 30-minute creator bound without sweeper, late exact result and both ACKs", async (t) => {
  const { fresh, hold, other, stage, count, post } = await live(t);
  const first = await hold(fresh());
  const proof = { ...first, outcome: "PROVEN_SUCCESS", providerStatus: 200, messageId: "91827" };
  await assert.rejects(settle(proof), { code: "CUSTOM_DELIVERY_NOT_RELEASED" });
  assert.equal((await stage("release-live", first, "RELEASED")).allow, true);
  const age = (minutes) =>
    db.$executeRawUnsafe(
      `UPDATE "AutomationDelivery"
    SET "writeCommitAt"=(clock_timestamp() AT TIME ZONE 'UTC') - $2::int*interval '1 minute',
    "claimUntil"=(clock_timestamp() AT TIME ZONE 'UTC') - ($2::int-3)*interval '1 minute' WHERE id=$1::text`,
      first.writeId,
      minutes
    );
  for (const minute of [4, 29, 30, 31]) {
    await age(minute);
    await stage("permission-status", first, minute < 30 ? "RELEASED" : "UNRESOLVED");
  }
  assert.equal(await count(), 1, "reading status cannot sweep");
  const next = await hold(fresh(other, "42"));
  assert.equal(await count(), 1, "next manual order opens the creator lane inline");
  assert.equal(
    (await db.automationDelivery.findUnique({ where: { id: first.writeId } })).failureCode,
    "outcome_unresolved_do_not_retry"
  );
  assert.equal((await settle(proof)).provenSuccess, true);
  assert.equal((await settle(proof)).duplicate, true);
  assert.equal((await ack(proof)).acknowledged, true);
  assert.equal((await ack(proof)).acknowledged, true);
  await stage("permission-status", first, "SETTLED");
  assert.equal(
    (await post("cancel-live", { ...first, reason: "PAGE_STOPPED", notDispatched: true })).code,
    "CUSTOM_DELIVERY_WRITE_RESULT_CONFLICT"
  );
  const row = await db.customOrder.findUnique({ where: { id: first.folderProof.customOrderId } });
  assert.deepEqual(row.deliverySentMediaIds, ["41"]);
  assert.deepEqual(row.deliveryMessageIds, ["91827"]);
  assert.equal(row.deliveryOfferedCents, 1000);
  await stage("permission-status", next, "HELD");
});

test("PW-02 | exact provider refusal frees only the original revision", async (t) => {
  const { fresh, hold, stage, count, other } = await live(t);
  const first = await hold(fresh());
  await stage("release-live", first, "RELEASED");
  const rejected = { ...first, outcome: "PROVEN_NO_EFFECT", providerStatus: 400 };
  assert.equal((await settle(rejected)).provenNoEffect, true);
  assert.equal(await count(), 0);
  const next = await hold(fresh(other));
  assert.equal(next.writeCommitRevision, 2);
  assert.equal((await settle(rejected)).duplicate, true);
  await stage("permission-status", next, "HELD");
  await stage("permission-status", first, "SETTLED");
  assert.equal(await count(), 1);
});

test("PW-01 | missing legacy state is not cancellation, old grant remains settleable without a token refresh", async (t) => {
  const { fresh, stage, member, own, count, post } = await live(t);
  const input = fresh();
  const authority = require("../../src/services/programmatic-of-write-authority-service");
  const { prepareCustomManualDeliveryCommit } = require("../../src/services/custom-manual-delivery-authority-service");
  // Reproduce the pre-upgrade schema's existing immutable pair, not a v67
  // grant with its lifecycle deleted. No new live protocol marker in payload.
  const prior = await prepareCustomManualDeliveryCommit({
    ...input,
    ...own,
    userId: member.userId,
    accessEpoch: member.accessEpoch,
    member,
    db,
    authority,
    authorityVersion: input.commitAuthorityVersion,
  });
  const old = await stage("permission-status", input, "RELEASED");
  assert.equal(old.commit.writeId, prior.commit.writeId);
  const original = { ...input, ...prior.commit, requestDigest: old.requestDigest };
  const refused = await post("cancel-live", { ...original, notDispatched: true, reason: "NO_RELEASE" });
  assert.equal(refused.code, "CUSTOM_DELIVERY_PERMISSION_REQUEST_CONFLICT");
  assert.equal(await count(), 1);
  assert.equal((await settle({ ...original, outcome: "PROVEN_NO_EFFECT", providerStatus: 400 })).provenNoEffect, true);
  await stage("permission-status", input, "SETTLED");
  assert.equal(await count(), 0);
});

test("PW-01/PW-02 | pause rejects live work but status, cancellation and an exact ACK remain available", async (t) => {
  const { fresh, hold, stage, post, count } = await live(t);
  const delivered = await hold(fresh());
  await stage("release-live", delivered, "RELEASED");
  const proof = { ...delivered, outcome: "PROVEN_NO_EFFECT", providerStatus: 400 };
  await settle(proof);
  const first = await hold(fresh());
  const old = process.env.NOD_PAGE_WRITE_PAUSED;
  process.env.NOD_PAGE_WRITE_PAUSED = "1";
  try {
    assert.equal((await settle(proof)).duplicate, true);
    assert.equal((await ack(proof)).acknowledged, true);
    for (const step of ["intent-live", "commit-live", "release-live"])
      assert.equal((await post(step, first)).code, "CUSTOM_DELIVERY_ADMISSION_PAUSED");
    await stage("permission-status", first, "HELD");
    await stage("cancel-live", { ...first, reason: "PAGE_STOPPED", notDispatched: true }, "CANCELED");
    assert.equal(await count(), 0);
  } finally {
    if (old === undefined) delete process.env.NOD_PAGE_WRITE_PAUSED;
    else process.env.NOD_PAGE_WRITE_PAUSED = old;
  }
});

test("PW-02 | simultaneous abort and release settle only the same pre-dispatch revision", async (t) => {
  const { fresh, stage, hold, post, count } = await live(t);
  const first = await hold(fresh());
  const stop = { ...first, notDispatched: true, reason: "PAGE_STOPPED" };
  const [release, cancel] = await Promise.all([post("release-live", first), post("cancel-live", stop)]);
  assert.ok(["CANCELED", "RELEASED"].includes(release.stage));
  assert.equal(cancel.stage, "CANCELED");
  await stage("permission-status", first, "CANCELED");
  assert.equal((await post("release-live", first)).allow, false);
  assert.equal(await count(), 0);
  const next = await hold(fresh());
  await stage("cancel-live", stop, "CANCELED");
  await stage("permission-status", next, "HELD");
  assert.equal(await count(), 1);
});

test("PW-01 | a stale live admission cannot commit after a lock wait consumes its window", async (t) => {
  const { fresh, intent, post, stage, count } = await live(t);
  const req = await intent(fresh());
  const key = req.permissionRequestId;
  // Shorten the fixture window, then pin that row until the original
  // admission time has elapsed. The final UPDATE must reject the grant
  // even if the first read started well inside the window.
  await db.$executeRawUnsafe(
    `UPDATE "CustomManualPermissionLifecycle"
    SET "acceptUntil"=(clock_timestamp() AT TIME ZONE 'UTC') + interval '350 milliseconds'
    WHERE "permissionRequestId"=$1::text`,
    key
  );
  let pending;
  const { runDbTransaction } = require("../../src/services/db-transaction-service");
  await runDbTransaction(db, async (tx) => {
    await tx.$queryRawUnsafe(
      'SELECT stage FROM "CustomManualPermissionLifecycle" WHERE "permissionRequestId"=$1::text FOR UPDATE',
      key
    );
    pending = post("commit-live", req);
    await new Promise((resolve) => setTimeout(resolve, 500));
  });
  assert.equal((await pending).stage, "NOT_ISSUED");
  await stage("permission-status", req, "NOT_ISSUED");
  assert.equal(await count(), 0);
});
