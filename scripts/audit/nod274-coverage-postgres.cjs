"use strict";
// VS-02. Run against a disposable, migrated local Core DB with Prisma 5.22.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { once } = require("node:events");
const { URL, fetch, process, console } = globalThis;
const url = new URL(process.env.ONLINOD_NATIVE_TEST_DATABASE_URL);
assert.ok(
  ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(url.pathname),
  "ISOLATED_LOCAL_POSTGRES_TEST_DATABASE_REQUIRED"
);
process.env.DATABASE_URL = url.href;
const db = require("../../src/prisma");
const { withFixtureAuthorities } = require("../test-support/phase2-postgres-integration-authority");
const { runRootCommit } = require("../../src/services/db-commit-kernel");
const { hashCanonicalJson } = require("../../src/services/realtime-receipt-hash");
const money = require("../../src/services/media-financial-projection-service");
const { projectVaultMoney } = require("../../src/services/media-money-viewer-service");
const express = require("express");
const tag = crypto.randomUUID(),
  agencyId = "a" + tag,
  creatorId = "c" + tag,
  userId = "u" + tag;
const scope = { agencyId, creatorId },
  other = "o" + tag,
  dialogId = "42",
  epoch = crypto.randomUUID();
const ids = ["101", "102"];
const now = new Date(),
  at = now.toISOString();
const commit = (fn) => runRootCommit(db, ({ tx }) => fn(tx));
let server, owner;
const mediaPath = "/api/server/media-library/" + creatorId;
async function request(path, body, method = "POST") {
  const r = await fetch("http://127.0.0.1:" + server.address().port + path, {
    method,
    body: JSON.stringify(body),
    headers: { "Content-Type": "application/json" },
  });
  const data = await r.json();
  assert.equal(r.status, path.endsWith("/batches/claim") ? 202 : 200, JSON.stringify(data));
  return data;
}
const intel = (id = creatorId, includePipeline = false) =>
  request("/api/server/vault-directory/" + id + "/intelligence", {
    mediaIds: ids,
    includePipeline,
  });
const summary = async () => (await request(mediaPath + "/sales/summary", undefined, "GET")).summary;
const assets = async () => (await request(mediaPath + "/sales/assets", {})).items;
function unknown(row, field = "revenueCents") {
  assert.equal(row.revenueComplete, false, JSON.stringify(row));
  assert.equal(row.revenueAvailable, false);
  assert.equal(row[field], null);
  assert.ok(row.revenueUnavailableReason);
}
async function pending(label) {
  const stats = await summary(),
    info = await intel();
  unknown(stats);
  unknown(info.summary);
  for (const value of [...info.analytics, ...info.topAssets]) unknown(value);
  for (const value of await assets()) unknown(value, "totalRevenueCents");
  console.log("PASS", label, stats.revenueUnavailableReason);
  return stats;
}
async function confirmed(amount) {
  for (const value of [await summary(), (await intel()).summary]) {
    assert.equal(value.revenueComplete, true, JSON.stringify(value));
    assert.equal(value.revenueAvailable, true);
    assert.equal(value.revenueCents, amount);
  }
  console.log("PASS confirmed NET", amount);
}
async function drain() {
  for (let i = 0; i < 60; i++) {
    const r = await money.runSweep({ db, limit: 8, maxRuntimeMs: 10000 });
    assert.equal(r.ok, true, JSON.stringify(r));
    if (!(await db.domainWorkItem.count({ where: { workClass: money.WORK_CLASS, isOutstanding: true } }))) return;
  }
  throw Error("MEDIA_PROJECTION_NOT_QUIESCENT");
}

async function main() {
  await withFixtureAuthorities(db, { team: true, creator: true }, async (tx) => {
    await tx.agency.create({ data: { id: agencyId, name: "fixture" } });
    await tx.user.create({ data: { id: userId, email: userId + "@example.test", passwordHash: "fixture" } });
    owner = await tx.agencyMember.create({
      data: { agencyId, userId, role: "OWNER", roleKey: "owner", assignedCreators: "all" },
    });
    await tx.workerDevice.create({ data: { id: creatorId, agencyId, userId } });
    await tx.creatorAccount.createMany({
      data: [creatorId, other].map((id) => ({ id, agencyId, displayName: id, status: "READY" })),
    });
  });
  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    req.auth = {
      agencyId,
      userId,
      membership: owner,
      deviceId: creatorId,
      accessEpoch: owner.accessEpoch,
      memberId: owner.id,
    };
    next();
  });
  app.use("/api/dialog-intelligence", require("../../src/routes/dialog-intelligence"));
  app.use("/api/server/vault-directory", require("../../src/routes/vault-directory"));
  app.use("/api/server/media-library", require("../../src/routes/media-library"));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  await db.vaultUnsortedSnapshot.create({
    data: {
      ...scope,
      itemsCount: 2,
      payload: {
        lastFullScanAt: at,
        scan: { status: "COMPLETED", mode: "full", catalogVerified: true, publicationMode: "exact", completedAt: at },
      },
    },
  });
  await db.creatorMediaAsset.createMany({
    data: ids.map((mediaId) => ({ ...scope, mediaId, catalogActive: true, mediaType: "photo" })),
  });
  await pending("no discovery");
  await db.dialogScanRun.create({
    data: {
      ...scope,
      dialogId: "__dialog_discovery__",
      mode: "discovery",
      status: "COMPLETED",
      generation: 5,
      pagesProcessed: 1,
      progress: { hasMore: false, dialogsFound: 1 },
      completedAt: now,
    },
  });
  const dlg = await db.dialogScanState.create({
    data: { ...scope, dialogId, initialScanComplete: true, status: "READY", generation: 5, lastFullScanAt: now },
  });
  await pending("missing source");
  // Receipt ordering may differ from job completion.
  await expect("0");
  await pending("job complete, facts queued");
  await submit("0", [], true);
  await confirmed(0);
  const sale = {
    ...scope,
    id: "vs274-" + tag,
    eventFingerprint: crypto.createHash("sha256").update(tag).digest("hex"),
    externalTransactionId: "tx-" + tag,
    fanOnlyFansUserIdAtEvent: dialogId,
    saleType: "MESSAGE",
    messageId: "11",
    amountCents: 1000,
    netCents: 803,
    transactionStatus: "done",
    currency: "USD",
    purchasedAt: now,
  };
  const publish = async (attach) =>
    commit(async (tx) => {
      await require("../../src/services/creator-fact-write-authority").lockCreatorFacts(tx, agencyId, creatorId);
      if (!attach) await tx.creatorSale.create({ data: { ...sale, messageId: null } });
      else await tx.creatorSale.update({ where: { id: sale.id }, data: { messageId: sale.messageId } });
      await require("../../src/services/creator-entity-change-service").publishCanonicalSales({
        db: tx,
        ...scope,
        saleIds: [sale.id],
      });
    });
  await publish(false);
  await drain();
  await pending("canonical payment waiting for a message link");
  await publish(true);
  await drain();
  await pending("canonical sale waiting for attachments");
  await submit("1", [], false);
  await drain();
  await pending("partial source");
  await expect("2");
  await submit("2", ids, true);
  await drain();
  await confirmed(803);
  await db.$disconnect();
  await db.$connect();
  await submit("2", ids, true);
  await drain();
  await confirmed(803);
  assert.deepEqual(
    (await assets()).map((x) => x.totalRevenueCents),
    [402, 401]
  );
  const d = await intel(creatorId, true);
  assert.deepEqual(
    d.analytics.map((x) => x.revenueCents),
    [402, 401]
  );
  assert.equal(d.summary.revenueCents, 803);
  unknown((await intel(other)).summary);
  const change = (data) => db.dialogScanState.update({ where: { id: dlg.id }, data });
  await change({ status: "UNAVAILABLE" });
  const saved = await pending("unavailable even if initial complete");
  assert.equal(saved.knownNetCents, 803);
  const masked = projectVaultMoney(saved, false);
  assert.equal(masked.knownNetCents, null);
  assert.equal(masked.revenueRestricted, true);
  await change({ status: "READY" });
  await expect("3");
  await pending("delayed revision");
  await submit("3", ids, true);
  await drain();
  await confirmed(803);
  await db.dialogScanRun.create({
    data: {
      ...scope,
      dialogId: "__dialog_discovery__",
      mode: "discovery",
      status: "COMPLETED",
      generation: 6,
      pagesProcessed: 1,
      progress: { hasMore: false, dialogsFound: 1 },
      continuation: { forceChildFull: true },
      completedAt: now,
    },
  });
  await change({ generation: 6 });
  await pending("a newer forced generation requires new history even when Job has expired");
  await expect("3", epoch, true);
  await pending("same revision still requires full generation");
  await submit("3", ids, true, "6");
  await drain();
  await confirmed(803);
  await db.dialogScanRun.create({
    data: {
      ...scope,
      dialogId: "__dialog_discovery__",
      mode: "discovery",
      status: "COMPLETED",
      generation: 7,
      pagesProcessed: 1,
      progress: { hasMore: false, dialogsFound: 1 },
      continuation: { forceChildFull: false },
      completedAt: now,
    },
  });
  await change({ generation: 7 });
  await confirmed(803); // incremental discovery skipped an unchanged dialog
  await submit("4", ids, true, "7", 1);
  await expect("4");
  await drain();
  assert.equal((await pending("unknown price or open status")).unknownMessageCount, 1);
  await submit("5", ids, true, "7");
  await drain();
  await confirmed(803);
  await submit("6", ids, true, "7", 0, "window");
  await drain();
  assert.equal((await pending("history limited to a window")).revenueUnavailableReason, "MEDIA_HISTORY_WINDOW_LIMITED");
  await submit("7", ids, true, "7");
  await drain();
  await confirmed(803);
  await expect("9");
  // A delayed completion from a second PC cannot reduce a known revision.
  await expect("7");
  await pending("an older revision cannot lower the expected revision");
  await submit("9", ids, true, "7");
  await drain();
  await confirmed(803);
  await expect("10");
  await submit("10", ids, true, "7", 0, "end", defaultIds, true);
  await drain();
  await confirmed(803);
  await db.vaultUnsortedSnapshot.updateMany({
    where: scope,
    data: { payload: { lastFullScanAt: at, scan: { status: "COMPLETED", mode: "full", catalogVerified: false } } },
  });
  assert.equal((await pending("partial Vault catalog")).revenueUnavailableReason, "VAULT_CATALOG_INCOMPLETE");
  await db.vaultUnsortedSnapshot.updateMany({
    where: scope,
    data: { payload: { lastFullScanAt: at, scan: { status: "COMPLETED", mode: "full", catalogVerified: true } } },
  });
  await expect(null);
  await pending("268 result with no witness");
  await expect("10", crypto.randomUUID());
  await pending("different epoch");
  // SQLite epochs are scoped to one thread. Each has to match its own
  // commitment; independent dialogs do not share a single database epoch.
  const scope2 = { agencyId, creatorId: other };
  await db.vaultUnsortedSnapshot.create({
    data: {
      ...scope2,
      itemsCount: 0,
      payload: {
        lastFullScanAt: at,
        scan: { status: "COMPLETED", mode: "full", catalogVerified: true, publicationMode: "exact", completedAt: at },
      },
    },
  });
  await db.dialogScanRun.create({
    data: {
      ...scope2,
      dialogId: "__dialog_discovery__",
      mode: "discovery",
      status: "COMPLETED",
      generation: 5,
      pagesProcessed: 1,
      progress: { hasMore: false, dialogsFound: 2 },
      completedAt: now,
    },
  });
  const threads = ["43", "44"].map((dialogId) => ({
    dialogId,
    usageDialogId: "1" + dialogId,
    usageEpoch: "sqlite:" + crypto.randomBytes(16).toString("hex"),
    usageRevision: "1",
    ok: true,
    pages: 1,
  }));
  await db.dialogScanState.createMany({
    data: threads.map((it) => ({
      ...scope2,
      dialogId: it.dialogId,
      fanId: it.usageDialogId,
      initialScanComplete: true,
      status: "PLANNED",
      generation: 5,
      lastFullScanAt: now,
    })),
  });
  const { batch } = await request("/api/dialog-intelligence/batches/claim", {
    deviceId: creatorId,
    creatorIds: [other],
    batchSize: 2,
    leaseMs: 600000,
  });
  assert.equal(batch.dialogs.length, 2);
  await request("/api/dialog-intelligence/batches/" + batch.id + "/complete", {
    deviceId: creatorId,
    leaseToken: batch.leaseToken,
    results: threads,
  });
  for (const it of threads) {
    unknown((await intel(other)).summary);
    await submit("1", [], true, "5", 0, "end", { epoch: it.usageEpoch, creatorId: other, dialogId: it.usageDialogId });
  }
  assert.equal((await intel(other)).summary.revenueCents, 0);
  console.log("PASS independent SQLite epochs and fan/plan IDs");
}

async function expect(revision, expectedEpoch = epoch, forced = false) {
  await db.dialogScanState.updateMany({ where: { ...scope, dialogId }, data: { status: "PLANNED" } });
  const claim = () =>
    request("/api/dialog-intelligence/batches/claim", {
      deviceId: creatorId,
      creatorIds: [creatorId],
      batchSize: 1,
      leaseMs: 600000,
    });
  let { batch } = await claim();
  assert.equal(batch.forceChildFull, forced);
  if (forced) {
    const resumed = await claim();
    assert.equal(resumed.reason, "reclaimed");
    assert.equal(resumed.batch.id, batch.id);
    assert.equal(resumed.batch.forceChildFull, true);
    batch = resumed.batch;
  }
  assert.equal(batch.dialogs.length, 1);
  assert.equal(batch.dialogs[0].dialogId, dialogId);
  const path = "/api/dialog-intelligence/batches/" + batch.id + "/complete";
  const body = {
    deviceId: creatorId,
    leaseToken: batch.leaseToken,
    results: [
      {
        dialogId,
        ok: true,
        pages: 1,
        ...(revision === null ? {} : { usageEpoch: expectedEpoch, usageRevision: revision, usageDialogId: dialogId }),
      },
    ],
  };
  assert.equal((await request(path, body)).completed, 1);
  assert.equal((await request(path, body)).replayed, true);
}
const defaultIds = { epoch, creatorId, dialogId };
async function submit(
  revision,
  media,
  complete,
  generation = "5",
  unknownCount = 0,
  boundary = "end",
  scope = defaultIds,
  split = false
) {
  const { epoch, creatorId, dialogId } = scope;
  const key = money.sourceKey(creatorId, dialogId);
  const localRevision = hashCanonicalJson([epoch, revision, generation]);
  const coverage = {
    version: 1,
    evidenceVersion: 2,
    epoch,
    revision,
    generation,
    boundary: complete ? boundary : null,
    fromAt: at,
    completedAt: complete ? at : null,
    unknownCount,
    complete,
    localRevision,
    messageCount: (media.length ? 1 : 0) + unknownCount,
    oldestMessageAt: media.length ? at : null,
    newestMessageAt: media.length ? at : null,
  };
  const facts = media.map((mediaId, index) => ({
    messageId: "11",
    mediaId,
    allocationCount: 2,
    allocationIndex: index,
    priceCents: 1000,
    providerOpened: true,
    observationEpoch: epoch,
    observationRevision: revision,
    purchaseEvidence: "PROVIDER",
    sentCount: 1,
    soldCount: 1,
    freeCount: 0,
    notOpenedCount: 0,
    revenueCents: 500,
    uniqueBuyers: 1,
    lastSoldAt: at,
  }));
  const messageMediaEvidence = media.length
    ? [{ version: 1, complete: true, dialogId, messageId: "11", creatorMediaIds: media, excludedMediaIds: [] }]
    : [];
  const runId = crypto
    .createHash("sha256")
    .update(JSON.stringify([key, localRevision, "media-message-evidence-v2"]))
    .digest("hex");
  const source = {
    protocolVersion: 2,
    sourceKey: key,
    sourceRevision: localRevision,
    capturedAt: at,
    coverage,
    facts,
    messageMediaEvidence,
    factPage: {
      runId,
      pageNumber: 1,
      previousHash: null,
      pageHash: hashCanonicalJson(facts),
      mediaEvidenceHash: hashCanonicalJson(messageMediaEvidence),
      done: true,
      totalFacts: facts.length,
    },
  };
  const send = (page) =>
    request(
      "/api/server/media-library/" + creatorId + "/usage-sources/complete-v2/current-authorized",
      { accessEpoch: owner.accessEpoch, sources: [page] },
      "PUT"
    );
  if (split) {
    const first = facts.slice(0, 1),
      second = facts.slice(1),
      firstHash = hashCanonicalJson(first);
    const firstPage = {
      ...source,
      facts: first,
      factPage: { ...source.factPage, pageHash: firstHash, done: false, totalFacts: undefined },
    };
    assert.equal((await send(firstPage)).ok, true);
    await drain();
    await pending("a first page with a complete archive is not a delivered manifest");
    assert.equal((await send(firstPage)).ok, true);
    assert.equal(
      (
        await send({
          ...source,
          facts: second,
          factPage: { ...source.factPage, pageNumber: 2, previousHash: firstHash, pageHash: hashCanonicalJson(second) },
        })
      ).ok,
      true
    );
  } else {
    assert.equal((await send(source)).ok, true);
  }
}
main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    server?.close();
    await db.$disconnect();
  });
