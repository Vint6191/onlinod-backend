"use strict";
const { test, after, before } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const path = require("node:path");
const root = process.env.NOD276_UNSORTED_ROOT || path.resolve(__dirname, "../..");
const url = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;
if (!url) {
  test("VC-04, VC-08 | native PostgreSQL", { skip: "Migrated local Core fixture required" }, () => {});
  return;
}
const target = new URL(url);
assert.ok(["127.0.0.1","localhost","[::1]"].includes(target.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(target.pathname));
process.env.DATABASE_URL = url;
const load = file => require(path.join(root, file));
const db = load("src/prisma");
const { withFixtureAuthorities } = load("scripts/test-support/phase2-postgres-integration-authority");
const express = load("node_modules/express");
const { mutateFolderMembership, deleteMediaAssets } = load("src/services/media-library-service");
const agencyId = randomUUID(), userId = randomUUID(), deviceId = randomUUID();
const creators = Array.from({ length: 11 }, () => randomUUID());
const timestamp = new Date("2026-12-14T10:00:00.391Z");
let server, membership;
before(async () => {
  await withFixtureAuthorities(db, { team: true, creator: true }, async tx => {
    await tx.agency.create({ data: { id: agencyId, name: "VC-04" } });
    await tx.user.create({ data: { id: userId, email: userId + "@example.test", passwordHash: "fixture" } });
    membership = await tx.agencyMember.create({ data: { agencyId, userId, role: "OWNER", roleKey: "owner", assignedCreators: "all" } });
    await tx.workerDevice.create({ data: { agencyId, userId, id: deviceId } });
    await tx.creatorAccount.createMany({ data: creators.map(id => ({ id, agencyId, displayName: id, status: "READY" })) });
  });
  const app = express();
  app.use(express.json());
  app.use((req,res,next) => {
    req.auth = { userId, agencyId, deviceId, membership, accessEpoch: membership.accessEpoch, memberId: membership.id };
    next();
  });
  app.use("/vault", load("src/routes/vault-directory"));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
});
after(async () => { server?.close(); await db.$disconnect(); });

async function fixture(index, count = 41) {
  const creatorId = creators[index], scope = { creatorId, agencyId };
  const ids = Array.from({ length: count }, (_, i) => String(100 + i)).reverse();
  await db.creatorMediaAsset.createMany({ data: ids.map(mediaId => ({
    ...scope, mediaId, catalogActive: true, folderMembershipKnown: true, lastSeenAt: timestamp, mediaType: "photo",
  })) });
  await db.vaultUnsortedSnapshot.create({ data: { ...scope, itemsCount: count, unsortedCount: count, payload: {
    scan: { status: "COMPLETED", mode: "full" }, lastFullScanAt: timestamp.toISOString(),
  } } });
  const request = async (suffix, body, status = 200) => {
    const response = await fetch("http://127.0.0.1:" + server.address().port + "/vault/" + creatorId + "/" + suffix, {
      method: body ? "POST" : "GET", body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data).slice(0, 350));
    return data;
  };
  return {
    ids, scope, request,
    list: (input = {}, status) => request("unsorted/items", { readVersion: 2, ...input }, status),
    remove: (...mediaIds) => deleteMediaAssets({ db, ...scope, mediaIds }),
    move: (mediaId, folderId, action = "add") => mutateFolderMembership({ db, ...scope, mediaIds: [mediaId], folderId, action }),
  };
}

test("VC-04 | changes are visible without rewriting the last scan", async () => {
  const { list, scope, move, request, remove } = await fixture(0, 2);
  const before = await request("unsorted");
  await move("100", "7");
  const after = await request("unsorted");
  assert.equal(after.snapshot.unsortedCount, 1);
  assert.equal(after.snapshot.sortedCount, 1);
  assert.equal(after.snapshot.lastFullScanAt, timestamp.toISOString());
  assert.equal(before.operationRevision, after.operationRevision);
  assert.equal((await db.vaultUnsortedSnapshot.findFirst({ where: scope })).unsortedCount, 2);
  const page = await list();
  assert.equal(page.total, 1);
  assert.equal(page.unsortedCount, 1);
  assert.deepEqual(page.media.map(x => x.id), ["101"]);
  assert.equal((await request("intelligence", { coverageVersion: 2 })).pipeline.unsorted.unsortedCount, 1);
  assert.equal((await request("never-used?coverageVersion=2")).pipeline.messagesCatalog.unsortedCount, 1);
  await move("100", "8");
  await move("100", "7", "remove");
  assert.equal((await list()).total, 1);
  await move("100", "8", "remove");
  assert.equal((await request("unsorted")).snapshot.unsortedCount, 2);
  await remove("100", "101");
  assert.equal((await request("unsorted")).snapshot.unsortedCount, 0);
  assert.deepEqual((await list()).media, []);
});

test("VC-04 | unknown and contradictory memberships are not empty folders", async () => {
  const { list, scope, request } = await fixture(1, 6);
  const change = (mediaId, data) => db.creatorMediaAsset.updateMany({ where: { ...scope, mediaId }, data });
  await change("100", { folderMembershipKnown: false });
  await change("101", { folderMembershipKnown: null, mediaType: "video" });
  await change("102", { folderIds: ["5"] });
  await change("103", { catalogActive: false });
  await change("104", { sortingStatus: "UNKNOWN" });
  const filtered = await list({ type: "video" });
  assert.deepEqual([filtered.itemsCount, filtered.unsortedCount, filtered.total], [5, 2, 1]);
  assert.deepEqual(filtered.media.map(x => x.id), ["101"]);
  assert.deepEqual((await list()).media.map(x => x.id), ["105", "101"]);
  const legacy = await request("unsorted/items", { offset: 1 });
  assert.deepEqual([legacy.offset, legacy.nextOffset, legacy.total], [1,2,2]);
});

for (const [index, id] of ["140","101","100"].entries()) {
  test("VC-08 | deletion across pages of equal dates " + id, async () => {
    const { list, ids, remove } = await fixture(index + 2);
    const first = await list();
    assert.deepEqual(first.media.map(x => x.id), ids.slice(0,40));
    await remove(id);
    const next = { cursor: first.nextCursor };
    const second = await list(next);
    assert.deepEqual(second.media.map(x => x.id), id === "100" ? [] : ["100"]);
    assert.deepEqual(second.removedMediaIds, [id]);
    assert.equal(second.nextCursor, null);
    assert.equal(second.total, 40);
    const joined = [...first.media.filter(x => !second.removedMediaIds.includes(x.id)), ...second.media];
    assert.deepEqual(joined, (await list()).media);
    assert.deepEqual(await list(next), second);
  });
}

test("VC-08 | scope, type, cursor shape, no mixed offset, membership ABA", async () => {
  const { list, move } = await fixture(5, 4);
  const other = await fixture(6, 4);
  const { nextCursor: cursor } = await list({ type: "photo", limit: 1 });
  assert.equal((await list({ cursor },400)).code, "VAULT_UNSORTED_CURSOR_INVALID");
  assert.equal((await other.list({ type: "photo", cursor },400)).code, "VAULT_UNSORTED_CURSOR_INVALID");
  await list({ cursor: "malformed" },400);
  await list({ offset: 0, cursor },400);
  await list({ readVersion: 9 },400);
  await move("103", "11");
  await move("103", "11", "remove");
  assert.equal((await list({ type: "photo", cursor },409)).code, "VAULT_UNSORTED_RELOAD_REQUIRED");
});

test("VC-08 | deletion overflow and rediscovery are explicit resets", async () => {
  const { list, remove, ids, scope } = await fixture(7, 504);
  const page = await list({ limit: 1 });
  await remove(...ids.slice(1, 502));
  assert.equal((await list({ cursor: page.nextCursor },409)).code, "VAULT_UNSORTED_RELOAD_REQUIRED");
  const current = await list({ limit: 1 });
  await db.creatorMediaAsset.create({ data: { ...scope, mediaId: ids[1], catalogActive: true, catalogGeneration: "new",
    folderMembershipKnown: true, lastSeenAt: timestamp } });
  assert.equal((await list({ cursor: current.nextCursor },409)).code, "VAULT_UNSORTED_RELOAD_REQUIRED");
  assert.equal((await list()).total, 4);
});

test("VC-04 | managed pair and Custom projection leave no stale unfiled IDs", async () => {
  const { scope, request, list } = await fixture(8, 2);
  const { PROTOCOL, resolveFolderIntent } = load("src/services/vault-folder-pair-authority-service");
  await db.$executeRawUnsafe(`INSERT INTO "VaultFolderPair"
    ("agencyId","creatorId","mediaId","folderId",revision,present) VALUES ($1,$2,'100','5',3,false)`, agencyId, scope.creatorId);
  await db.$executeRawUnsafe(`INSERT INTO "VaultFolderObservation"
    ("agencyId","creatorId","mediaId","folderId",revision,"observedPresent","observedJobId")
    VALUES ($1,$2,'100','5',3,true,'catalog')`, agencyId, scope.creatorId);
  await resolveFolderIntent({ ...scope, db, userId, deviceId, protocol: PROTOCOL, mediaId: "100", folderId: "5",
    intentId: "observation:3", revision: 3, resolution: "USER", present: true });
  assert.equal((await request("unsorted")).snapshot.unsortedCount, 1);
  assert.deepEqual((await list()).media.map(x => x.id), ["101"]);
  // Verify the reader against the committed Custom assignment shape without an external upload.
  const submission = await db.customContentSubmission.create({ data: { ...scope, ofMediaIds: ["101"] } });
  await db.creatorMediaAsset.updateMany({ where: { ...scope, mediaId: "101" }, data: {
    source: "CUSTOM", customSubmissionId: submission.id, sortingStatus: "SORTED", folderIds: ["8"],
  } });
  const snapshot = (await request("unsorted")).snapshot;
  assert.deepEqual([snapshot.itemsCount, snapshot.sortedCount, snapshot.unsortedCount], [2,2,0]);
  assert.equal((await list()).total, 0);
});

test("VC-04 | second writer moves an asset exactly between aggregate and page", async () => {
  const { scope } = await fixture(9, 2);
  const { PrismaClient } = load("node_modules/@prisma/client");
  const reader = new PrismaClient({ datasourceUrl: url });
  let moved = false;
  // A second connection mutates the live projection while the read is paused.
  reader.$use(async (params, next) => {
    const result = await next(params);
    if (!moved && params.action === "queryRaw" && params.args[0].includes('AS "unsortedCount"')) {
      moved = true;
      await db.creatorMediaAsset.updateMany({ where: { ...scope, mediaId: "100" },
        data: { sortingStatus: "SORTED", folderIds: ["55"] } });
    }
    return result;
  });
  try {
    const read = () => load("src/services/vault-unsorted-service").listVaultUnsortedMedia({ ...scope, db: reader, readVersion: 2 });
    const old = await read(), fresh = await read();
    assert.equal(moved, true);
    assert.deepEqual([old.unsortedCount, old.media.length, fresh.unsortedCount, fresh.media.length], [2,2,1,1]);
  } finally { await reader.$disconnect(); }
});

if (process.env.NOD276_UNSORTED_COST === "1") test("VC-04, VC-08 | bounded SQL work on a large catalog", async () => {
  const { scope } = await fixture(10, 1);
  const { PrismaClient } = load("node_modules/@prisma/client");
  const reader = new PrismaClient({ datasourceUrl: url });
  const calls = [];
  reader.$use(async (params,next) => {
    if (params.action === "queryRaw" && params.args[0].includes('FROM "CreatorMediaAsset"')) calls.push(params.args);
    return next(params);
  });
  try {
    await db.$executeRawUnsafe(`INSERT INTO "CreatorMediaAsset"
      (id,"agencyId","creatorId","mediaId","catalogActive","folderMembershipKnown","lastSeenAt","updatedAt")
      SELECT $2::text||'-'||n, $1::text, $2::text, (n+1000)::text, true, true, '2026-12-13'::timestamp, now()
      FROM generate_series(1,100002) n`, agencyId, scope.creatorId);
    await db.$executeRawUnsafe('ANALYZE "CreatorMediaAsset"');
    const read = cursor => load("src/services/vault-unsorted-service").listVaultUnsortedMedia({ ...scope, db: reader, readVersion: 2, cursor });
    const first = await read();
    const second = await read(first.nextCursor);
    assert.equal(second.total, 100003);
    assert.equal(new Set([...first.media, ...second.media].map(x => x.id)).size, 80);
    assert.equal(calls.length, 4);
    for (const [sql, ...args] of calls.slice(2)) {
      const rows = await reader.$queryRawUnsafe("EXPLAIN (ANALYZE, BUFFERS) " + sql, ...args);
      console.log(rows.map(row => row["QUERY PLAN"]).join("\n"));
    }
  } finally { await reader.$disconnect(); }
});
