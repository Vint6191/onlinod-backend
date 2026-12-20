"use strict";
// VS-01, VS-04, VS-05, VS-06. Run against a disposable, migrated local Core DB with Prisma 5.22.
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
if (process.env.NOD275_COST === "1" || process.env.NOD277_INTELLIGENCE) process.env.PRISMA_QUERY_LOG = "1";
const db = require("../../src/prisma");
const { withFixtureAuthorities } = require("../test-support/phase2-postgres-integration-authority");
const money = require("../../src/services/media-financial-projection-service");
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
let server, owner;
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
  const list = (input = {}) =>
    request("/api/server/vault-directory/" + creatorId + "/never-used/items", { coverageVersion: 2, ...input });
  const info = (input = {}) =>
    request("/api/server/vault-directory/" + creatorId + "/intelligence", {
      coverageVersion: 2,
      mediaIds: ids,
      includePipeline: false,
      ...input,
    });
  // Optional cross-repository integration. Neither a fake pipeline nor a mocked HTTP route.
  async function checkDesktop(states, phase) {
    if (!process.env.NOD277_INTELLIGENCE) return;
    const root = process.env.ONLINOD_DESKTOP_ROOT;
    const { VaultDirectoryBackendService } = await import(require('node:url').pathToFileURL(
      require('node:path').join(root, 'apps/desktop/dist/electron/main/services/vault/vault-directory-backend-service.js')));
    let queries = 0;
    db.$on('query', () => queries++);
    const calls = [];
    const service = new VaultDirectoryBackendService(null, null, { startUsageAdoption() {} }, {
      request(path, { body }) {
        calls.push(body);
        return request(path, body);
      },
    });
    const mediaIds = [ids[0], ...Array.from({ length: 4999 }, (_, i) => String(i + 300)), ids[1]];
    const started = performance.now();
    const result = await service.getIntelligence({ creatorId, mediaIds });
    console.log(JSON.stringify({ phase, queries, http: calls.length, ms: Math.round(performance.now() - started) }));
    assert.equal(result.ok, true, result.error);
    assert.equal(result.analytics.length, 5001);
    assert.equal(calls[1].coverageRevision, result.pipeline.coverageRevision);
    assert.deepEqual([result.analytics[0].usageState, result.analytics[5000].usageState], states);
    assert.equal(result.analytics[7].usageState, result.pipeline.authoritative ? 'NOT_APPLICABLE' : 'UNKNOWN');
    if (phase !== 'end') return;
    const large = await fetch("http://127.0.0.1:" + server.address().port + "/api/server/vault-directory/" + creatorId + "/intelligence", {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ coverageVersion: 2, mediaIds }),
    });
    const body = await large.json();
    console.log(JSON.stringify({ overLimitStatus: large.status, returned: body.analytics?.length }));
    assert.equal(large.status, 400);
    assert.equal(body.code, "MEDIA_IDS_INVALID");
  }
  if (process.env.NOD275_COST === "1") return measure(list, info);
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
  const blocked = async (label) => {
    const page = await list();
    assert.equal(page.ok, false, label);
    assert.equal(page.hasMore, false);
    assert.equal(page.code, "VAULT_NEVER_USED_NOT_AUTHORITATIVE");
    assert.equal(page.pipeline.authoritative, false);
    assert.equal(page.pipeline.projection.complete, false);
    const result = await info();
    assert(!result.analytics.some((a) => a.neverUsed || a.notSentSince));
    console.log("PASS", label, page.pipeline.reasonCode);
  };
  await blocked("legacy catalog, no manifest");
  const generation = "proof-" + tag;
  const proof = {
    version: 2,
    sourceKind: "MESSAGES",
    generation,
    jobId: "job",
    messagesFolderId: "msg",
    count: ids.length,
    verifiedAt: at,
  };
  const snapshot = {
    catalogProof: proof,
    messagesFolderId: "msg",
    lastFullScanAt: at,
    scan: { catalogVerified: true, status: "COMPLETED" },
  };
  await db.vaultUnsortedSnapshot.updateMany({ where: scope, data: { payload: snapshot } });
  await db.creatorMediaAsset.updateMany({ where: scope, data: { catalogGeneration: generation } });
  await blocked("no source");
  const sourceKey = money.sourceKey(creatorId, dialogId);
  const coverage = {
    version: 2,
    completedAt: at,
    unknownMessageCount: 1,
    unknownReason: "PRICE_UNKNOWN",
    expected: { epoch, revision: "3", generation: "5", planKey: sourceKey },
    latest: {
      epoch,
      revision: "3",
      generation: "5",
      boundary: "end",
      evidenceVersion: 2,
      complete: false,
      completedAt: at,
    },
  };
  await db.creatorMediaUsageSourceState.create({
    data: { ...scope, sourceKey, sourceRevision: "3", factProtocol: 2, coverage },
  });
  const save = () => db.creatorMediaUsageSourceState.updateMany({ where: scope, data: { coverage } });
  await blocked("partial despite historical receipt");
  await checkDesktop(["UNKNOWN", "UNKNOWN"], "partial");
  coverage.latest.complete = true;
  coverage.latest.epoch = "stale";
  await save();
  await blocked("epoch mismatch");
  coverage.latest.epoch = epoch;
  coverage.latest.revision = "2";
  await save();
  await blocked("revision behind");
  coverage.latest.revision = "3";
  await save();
  const updateScan = (data) =>
    db.dialogScanRun.updateMany({ where: { ...scope, dialogId: "__dialog_discovery__" }, data });
  await updateScan({ continuation: { forceChildFull: true } });
  coverage.latest.generation = "4";
  await save();
  await blocked("forced generation");
  coverage.latest.generation = "5";
  await save();
  const complete = await list({ limit: 1 });
  assert.equal(complete.ok, true, JSON.stringify(complete.pipeline));
  assert.equal(complete.total, 2);
  await checkDesktop(["NEVER_USED", "NEVER_USED"], "end");
  assert.equal(complete.media.length, 1);
  const batch = await info({ coverageRevision: complete.coverageRevision });
  assert.equal(batch.pipeline, null);
  assert(batch.analytics.every((a) => a.neverUsed && a.coverageRevision === complete.coverageRevision));
  assert.equal((await list({ offset: 1, coverageRevision: complete.coverageRevision })).media.length, 1);
  console.log("PASS exact and disjoint from unknown price, list and same-revision intelligence");
  const status = await request(
    "/api/server/vault-directory/" + creatorId + "/never-used?coverageVersion=2",
    undefined,
    "GET"
  );
  assert.equal(status.pipeline.coverageRevision, complete.coverageRevision);
  const sale = await db.creatorSale.create({
    data: {
      ...scope,
      eventFingerprint: crypto.createHash("sha256").update(tag).digest("hex"),
      externalTransactionId: tag,
      fanOnlyFansUserIdAtEvent: dialogId,
      saleType: "MESSAGE",
      amountCents: 1000,
      netCents: 803,
      transactionStatus: "done",
      currency: "USD",
      purchasedAt: now,
    },
  });
  await blocked("paid sale with missing attachments");
  await db.creatorSale.update({ where: { id: sale.id }, data: { transactionStatus: "refund" } });
  const state = (data) => db.dialogScanState.update({ where: { id: dlg.id }, data });
  await state({ status: "FAILED", lastError: "DIALOG_TEMPORARY_EXHAUSTED:HTTP_429" });
  await blocked("temporary exhausted");
  assert.equal((await db.dialogScanState.findUnique({ where: { id: dlg.id } })).status, "FAILED");
  await state({ status: "UNAVAILABLE", lastError: "DIALOG_UNAVAILABLE: HTTP 403" });
  await blocked("unknown unavailability");
  await state({
    dialogRetryState: { generation: 5, terminal: "FAN_DELETED", knownCount: 0 },
    lastError: "DIALOG_TERMINAL:FAN_DELETED",
  });
  const qualified = await list();
  assert.equal(qualified.pipeline.dialogs.initialComplete, 0);
  assert.equal(qualified.pipeline.terminalUnavailable, 1);
  assert.equal(qualified.ok, true);
  assert.equal((await list({ coverageVersion: 1 })).ok, false);
  assert.equal((await list({ offset: 1, coverageRevision: complete.coverageRevision })).code, "VAULT_COVERAGE_CHANGED");
  assert.equal((await info({ coverageRevision: complete.coverageRevision })).code, "VAULT_COVERAGE_CHANGED");
  console.log("PASS terminal caveat, old client and changed revision");
  await state({
    dialogRetryState: {
      generation: 5,
      terminal: "FAN_DELETED",
      knownCount: 2,
      usageEpoch: epoch,
      usageRevision: "3",
      usageDialogId: dialogId,
    },
  });
  coverage.latest.complete = false;
  coverage.latest.messageCount = 2;
  coverage.latest.generation = null;
  await save();
  await blocked("terminal dialog with undelivered prior history");
  coverage.latest.delivered = true;
  await save();
  assert.equal((await list()).ok, true);
  console.log("PASS terminal with previously read messages, delivered despite incomplete history");
  coverage.latest.complete = true;
  coverage.latest.generation = "5";
  await state({ status: "READY", lastError: null });
  coverage.latest.boundary = "window";
  coverage.latest.fromAt = at;
  await save();
  await db.creatorMediaAsset.updateMany({ where: scope, data: { sentCount: 1 } });
  const older = new Date(now.getTime() - 1000).toISOString();
  await db.creatorMediaUsageFact.createMany({
    data: ids.map((mediaId, i) => ({
      ...scope,
      sourceKey,
      mediaId,
      sourceMessageId: "11",
      payload: { sentCount: 1, sentAt: i ? null : older },
      sourceRevision: "3",
    })),
  });
  const window = await list();
  assert.equal(window.ok, true);
  assert.equal(window.boundary, "window");
  await checkDesktop(["NOT_SENT_SINCE", "USED"], "window");
  assert.equal(window.collectionFromAt, at);
  assert.deepEqual(
    window.media.map((m) => m.id),
    [ids[0]]
  );
  assert.equal(window.pipeline.projection.neverUsed, 1);
  assert.deepEqual(
    (await info()).analytics.map((a) => a.usageState),
    ["NOT_SENT_SINCE", "USED"]
  );
  assert.equal((await list({ coverageVersion: 1 })).ok, false);
  await db.creatorMediaUsageFact.updateMany({ where: scope, data: { payload: { sentCount: 1, sentAt: at } } });
  assert.equal((await list()).total, 0);
  console.log("PASS known before X, undated, exactly X and old client");
  coverage.latest.fromAt = "invalid";
  await save();
  await blocked("invalid window");
  coverage.latest.boundary = "end";
  coverage.latest.fromAt = null;
  await save();
  await db.creatorMediaAsset.updateMany({
    where: { ...scope, mediaId: ids[1] },
    data: { catalogGeneration: "different" },
  });
  await blocked("catalog membership changed");
  await db.creatorMediaAsset.updateMany({ where: scope, data: { catalogGeneration: generation } });
  await db.dialogScanRun.updateMany({ where: scope, data: { progress: { dialogsFound: 0, hasMore: false } } });
  await blocked("wrong plan cardinality");
  await updateScan({ progress: { dialogsFound: 1, hasMore: false } });
  await db.vaultUnsortedSnapshot.updateMany({
    where: scope,
    data: {
      payload: {
        ...snapshot,
        lastMergeScanAt: at,
        scan: { status: "COMPLETED", catalogVerified: false, publicationMode: "merge" },
      },
    },
  });
  await blocked("partial publication since exact");
}
main()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(async () => {
    server?.close();
    await db.$disconnect();
  });

// Optional cost check. Both populations are entirely local, use the same
// reader paths and have an explicit complete discovery (including zero).
async function measure(list, info) {
  let queries = 0;
  db.$on("query", () => {
    queries += 1;
  });
  const generation = "measure-" + tag;
  for (const n of [0, 10000]) {
    const proof = {
      version: 2,
      sourceKind: "MESSAGES",
      generation,
      jobId: "job",
      messagesFolderId: "msg",
      count: n,
      verifiedAt: at,
    };
    const payload = {
      catalogProof: proof,
      messagesFolderId: "msg",
      lastFullScanAt: at,
      scan: { catalogVerified: true, status: "COMPLETED" },
    };
    if (!n) {
      await db.vaultUnsortedSnapshot.create({ data: { ...scope, itemsCount: n, payload } });
      await db.dialogScanRun.create({
        data: {
          ...scope,
          dialogId: "__dialog_discovery__",
          mode: "discovery",
          status: "COMPLETED",
          generation: 5,
          pagesProcessed: 1,
          progress: { hasMore: false, dialogsFound: n },
          completedAt: now,
        },
      });
    } else {
      await db.vaultUnsortedSnapshot.updateMany({ where: scope, data: { itemsCount: n, payload } });
      await db.dialogScanRun.updateMany({ where: scope, data: { progress: { hasMore: false, dialogsFound: n } } });
      for (let k = 0; k < n; k += 500) {
        const keys = Array.from({ length: 500 }, (_, i) => String(i + k + 1));
        await db.creatorMediaAsset.createMany({
          data: keys.map((mediaId) => ({
            ...scope,
            mediaId,
            catalogGeneration: generation,
            catalogActive: true,
            mediaType: "photo",
          })),
        });
        await db.dialogScanState.createMany({
          data: keys.map((dialogId) => ({
            ...scope,
            dialogId,
            generation: 5,
            status: "READY",
            initialScanComplete: true,
            lastFullScanAt: now,
          })),
        });
        await db.creatorMediaUsageSourceState.createMany({
          data: keys.map((dialogId) => {
            const sourceKey = money.sourceKey(creatorId, dialogId);
            return {
              ...scope,
              sourceKey,
              factProtocol: 2,
              sourceRevision: "1",
              coverage: {
                version: 2,
                completedAt: at,
                unknownMessageCount: 0,
                expected: { epoch, revision: "1", generation: "5", planKey: sourceKey },
                latest: {
                  epoch,
                  revision: "1",
                  generation: "5",
                  boundary: "end",
                  evidenceVersion: 2,
                  complete: true,
                  completedAt: at,
                },
              },
            };
          }),
        });
      }
      for (const table of ["CreatorMediaUsageSourceState", "DialogScanState", "CreatorMediaAsset"])
        await db.$executeRawUnsafe("ANALYZE " + JSON.stringify(table));
    }
    for (const [operation, invoke] of Object.entries({ list, info })) {
      queries = 0;
      const started = performance.now(),
        result = await invoke();
      assert.equal(result.authoritative, true, JSON.stringify(result.pipeline || result.reasonCode));
      console.log(JSON.stringify({ operation, n, queries, ms: Math.round(performance.now() - started) }));
    }
    const explain = {
      async $queryRawUnsafe(sql, ...params) {
        const [
          {
            "QUERY PLAN": [plan],
          },
        ] = await db.$queryRawUnsafe("EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) " + sql, ...params);
        const nodes = new Set();
        function visit(node) {
          nodes.add(node["Node Type"]);
          for (const child of node.Plans || []) visit(child);
        }
        visit(plan.Plan);
        console.log(
          JSON.stringify({
            n,
            operation: sql.includes("vault_usage_coverage_v2") ? "delivery" : "counts",
            executionMs: plan["Execution Time"],
            blocks: plan.Plan["Shared Hit Blocks"],
            temp: plan.Plan["Temp Written Blocks"],
            nodes: [...nodes],
          })
        );
        return [];
      },
    };
    await require("../../src/services/vault-usage-coverage").readUsageDelivery(explain, agencyId, creatorId, now);
    await require("../../src/services/vault-never-used-service").projectionCounts(
      explain,
      agencyId,
      creatorId,
      generation
    );
  }
}
