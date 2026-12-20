"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");

const prismaModule = require.resolve("../prisma");
const schedulerModule = require.resolve("./job-scheduler");
require.cache[prismaModule] = { id: prismaModule, filename: prismaModule, loaded: true, exports: {} };
require.cache[schedulerModule] = {
  id: schedulerModule,
  filename: schedulerModule,
  loaded: true,
  exports: { scheduleJobNow: async () => { throw new Error("not used in this test"); } },
};
const publications = [];
const publishModule = require.resolve("./media-entity-change-service");
require.cache[publishModule] = { exports: { publishMediaResult: async input => { publications.push(input); } } };
delete require.cache[require.resolve("./vault-unsorted-service")];
const {
  applyVaultUnsortedChunk,
  applyVaultUnsortedCompletion,
  getVaultUnsortedState,
  snapshotPayload,
} = require("./vault-unsorted-service");

function fixture(existingIds = []) {
  const assets = new Map(existingIds.map((mediaId) => [mediaId, {
    id: `asset-${mediaId}`,
    mediaId,
    catalogActive: true,
    sortingStatus: "UNSORTED",
    mediaType: "unknown",
    folderIds: [],
    lastSeenJobId: "old-job",
  }]));
  const stage = new Map();
  let snapshot = null;
  const calls = {
    assetDeleteMany: [], stageDeleteMany: [], assetUpserts: 0, stageUpserts: 0,
    assetCounts: 0, assetFindMany: 0,
  };

  function assetMatches(row, where = {}) {
    if (where.catalogActive !== undefined && row.catalogActive !== where.catalogActive) return false;
    if (where.sortingStatus && row.sortingStatus !== where.sortingStatus) return false;
    if (where.mediaId?.in && !where.mediaId.in.includes(row.mediaId)) return false;
    if (where.mediaId?.notIn && where.mediaId.notIn.includes(row.mediaId)) return false;
    return true;
  }

  const db = {
    creatorMediaAsset: {
      count: async ({ where }) => {
        calls.assetCounts += 1;
        return [...assets.values()].filter((row) => assetMatches(row, where)).length;
      },
      findMany: async ({ where }) => {
        calls.assetFindMany += 1;
        return [...assets.values()]
          .filter((row) => assetMatches(row, where))
          .map((row) => ({ ...row }));
      },
      upsert: async ({ where, create, update }) => {
        const mediaId = where.creatorId_mediaId.mediaId;
        assets.set(mediaId, assets.has(mediaId) ? { ...assets.get(mediaId), ...update } : { id: `asset-${mediaId}`, ...create });
        calls.assetUpserts += 1;
        return assets.get(mediaId);
      },
      deleteMany: async ({ where }) => {
        calls.assetDeleteMany.push(where);
        let count = 0;
        for (const [mediaId, row] of assets) {
          if (!assetMatches(row, where)) continue;
          assets.delete(mediaId);
          count += 1;
        }
        return { count };
      },
      updateMany: async ({ where = {}, data = {} }) => {
        let count = 0;
        for (const [mediaId, row] of assets) {
          if (!assetMatches(row, where)) continue;
          assets.set(mediaId, { ...row, ...data });
          count += 1;
        }
        return { count };
      },
    },
    mediaLibraryScanItem: {
      count: async ({ where }) => [...stage.values()].filter((row) => row.jobId === where.jobId).length,
      findMany: async ({ where }) => [...stage.values()].filter((row) => row.jobId === where.jobId && (!where.mediaId?.in || where.mediaId.in.includes(row.mediaId))).map((row) => ({ ...row })),
      upsert: async ({ where, create, update }) => {
        const mediaId = where.jobId_mediaId.mediaId;
        stage.set(mediaId, stage.has(mediaId) ? { ...stage.get(mediaId), ...update } : { id: `stage-${mediaId}`, ...create });
        calls.stageUpserts += 1;
        return stage.get(mediaId);
      },
      deleteMany: async ({ where }) => {
        calls.stageDeleteMany.push(where);
        let count = 0;
        for (const [mediaId, row] of stage) {
          if (where.jobId && row.jobId !== where.jobId) continue;
          stage.delete(mediaId);
          count += 1;
        }
        return { count };
      },
      updateMany: async () => ({ count: 0 }),
    },
    vaultUnsortedSnapshot: {
      findUnique: async () => snapshot,
      upsert: async ({ create, update }) => {
        snapshot = snapshot ? { ...snapshot, ...update, updatedAt: new Date() } : {
          id: "snapshot-1", creatorId: "creator-1", createdAt: new Date(), updatedAt: new Date(), ...create,
        };
        return snapshot;
      },
    },
  };
  return { db, assets, stage, calls, getSnapshot: () => snapshot };
}

const job = {
  id: "job-1",
  agencyId: "agency-1",
  creatorId: "creator-1",
  params: { catalogGeneration: "g", vaultTraversalAuthorityVersion: 2, deletionRevision: "0", mode: "incremental", knownStreakLimit: 3, maxPages: 100 },
};

test("incremental Unsorted scan stops after the configured consecutive known-media threshold", async () => {
  const fx = fixture(["m1", "m2", "m3"]);
  const result = await applyVaultUnsortedChunk({
    db: fx.db,
    job: { ...job, params: { ...job.params, mode: "incremental" },
      continuation: { customFolderIds: ["custom"], phase: "media", mode: "incremental", messagesFolderId: "messages", offset: 0, pages: 0, scanned: 0, knownStreak: 0, stagedCount: 0 } },
    chunkResult: {
      ...evidence, source: "MESSAGES", rawCount: 3, kind: "vault_unsorted_media_page", sourceOffset: 0, sourceRevision: 0, messagesFolderId: "messages",
      items: ["m1", "m2", "m3"].map((mediaId) => ({ mediaId, presentFields: ["folderIds"], folderIds: [] })),
      hasMore: true,
      nextOffset: 3,
    },
  });
  assert.equal(result.completeAfterCommit, true);
  assert.equal(result.completionResult.knownStreak, 3);
  assert.equal(result.completionResult.stoppedReason, "known_streak_3");
  assert.equal(fx.calls.assetUpserts, 3);
  assert.equal(fx.getSnapshot().payload.scan.scanned, 3);
});

test("full scan keeps the last complete generation visible until fenced completion", async () => {
  const fx = fixture(["old-1", "old-2"]);
  const fullJob = { ...job, params: { ...job.params, mode: "full" } };
  fx.stage.set("foreign", { jobId: "other-owner", mediaId: "foreign" });
  const transition = await applyVaultUnsortedChunk({
    db: fx.db,
    job: fullJob,
    chunkResult: {
      ...listsPage([system, { ...customFolder, id: "custom-1", expectedCount: 1 }]),
    },
  });
  assert.equal(fx.calls.assetDeleteMany.length, 0);
  assert.equal(fx.assets.size, 2);
  assert.equal(transition.kind, "vault_unsorted_begin");
  assert.deepEqual(transition.jobContinuationOverride.customFolderIds, ["custom-1"]);
  assert.equal(fx.calls.stageDeleteMany.length, 0);
  assert.equal(fx.stage.get("foreign").jobId, "other-owner");
  assert.equal(fx.getSnapshot().payload.scan.status, "RUNNING");
});

test("verified full completion refreshes observed rows without shrinking the canonical catalog", async () => {
  const fx = fixture(["fresh", "stale"]);
  fx.assets.get("stale").description = "keep me";
  fx.stage.set("fresh", {
    id: "stage-fresh", agencyId: "agency-1", creatorId: "creator-1", jobId: "job-1", mediaId: "fresh",
    presentFields: ["folderIds","mediaType","duration"], sortingStatus: "SORTED", mediaType: "video", durationSec: 2, thumbUrl: null, previewUrl: null, fullUrl: null,
    folderIds: ["custom"], seenAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
  });
  const fullJob = { ...job, params: { ...job.params, mode: "full" } };
  const result = await applyVaultUnsortedCompletion({ db: fx.db, job: fullJob, result: { ...terminal, mode: "full", stagedCount: 1, pages: 2, scanned: 1, expectedMediaCount: 1, knownStreak: 0 } });
  assert.equal(fx.calls.assetDeleteMany.length, 0);
  assert.equal(fx.assets.get("fresh").catalogActive, true);
  assert.equal(fx.assets.get("stale").catalogActive, true);
  assert.equal(fx.assets.get("stale").description, "keep me");
  assert.equal(result.snapshot.itemsCount, 2);
  assert.equal(result.snapshot.scan.status, "COMPLETED");
  assert.equal(result.snapshot.scan.publicationMode, "exact");
  assert.equal(result.snapshot.scan.catalogVerified, true);
});

test("incomplete full completion merges observed rows and preserves the previous catalog", async () => {
  const fx = fixture(["fresh-1", "fresh-2", "previous-only"]);
  for (const mediaId of ["fresh-1", "fresh-2"]) {
    fx.stage.set(mediaId, {
      id: `stage-${mediaId}`, agencyId: "agency-1", creatorId: "creator-1", jobId: "job-1", mediaId,
      presentFields: ["folderIds","mediaType"], sortingStatus: "UNSORTED", mediaType: "photo", durationSec: 0, thumbUrl: null, previewUrl: null, fullUrl: null,
      folderIds: [], seenAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
    });
  }
  const fullJob = { ...job, params: { ...job.params, mode: "full" } };
  const result = await applyVaultUnsortedCompletion({
    db: fx.db,
    job: fullJob,
    result: { ...terminal, mode: "full", stagedCount: 2, pages: 45, scanned: 1777, expectedMediaCount: 2104, knownStreak: 0, sourceIncomplete: true },
  });
  assert.equal(fx.calls.assetDeleteMany.length, 0);
  assert.equal([...fx.assets.values()].filter((row) => row.catalogActive).length, 3);
  assert.equal(fx.assets.get("previous-only").catalogActive, true);
  assert.equal(result.published, true);
  assert.equal(result.publicationMode, "merge");
  assert.equal(result.incomplete, true);
  assert.equal(result.seenByJob, 2);
  assert.match(result.warning, /expected 2104, received 2/);
  assert.equal(result.snapshot.scan.status, "COMPLETED");
  assert.equal(result.snapshot.scan.publicationMode, "merge");
});

test("unknown source total is merge-only and can never shrink an existing catalog", async () => {
  const fx = fixture(["old-1", "old-2"]);
  fx.stage.set("new-1", {
    id: "stage-new-1", agencyId: "agency-1", creatorId: "creator-1", jobId: "job-1", mediaId: "new-1",
    presentFields: ["folderIds","mediaType"], sortingStatus: "UNSORTED", mediaType: "photo", durationSec: 0, thumbUrl: null, previewUrl: null, fullUrl: null,
    folderIds: [], seenAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
  });
  const fullJob = { ...job, params: { ...job.params, mode: "full" } };
  const result = await applyVaultUnsortedCompletion({
    db: fx.db,
    job: fullJob,
    result: { ...terminal, mode: "full", stagedCount: 1, pages: 18, scanned: 1, expectedMediaCount: null, countKnown: false, countBasis: "unknown", knownStreak: 0 },
  });
  assert.equal([...fx.assets.values()].filter((row) => row.catalogActive).length, 3);
  assert.equal(result.publicationMode, "merge");
  assert.equal(result.incomplete, true);
  assert.match(result.warning, /total is unavailable/);
});

test("snapshot payload is compact and does not embed thousands of media rows", () => {
  const payload = snapshotPayload(null, { scanStatus: "RUNNING", pages: 4, scanned: 160, knownStreak: 12 });
  assert.equal(payload.schema, 3);
  assert.equal(payload.scan.pages, 4);
  assert.equal(payload.scan.scanned, 160);
  assert.equal(Object.hasOwn(payload, "items"), false);
  assert.equal(Object.hasOwn(payload, "media"), false);
});

test("full Messages page uses one staging UPSERT plus one lightweight snapshot UPDATE", async () => {
  const fx = fixture([]);
  const rawCalls = [];
  fx.db.$executeRawUnsafe = async (sql, ...params) => {
    rawCalls.push({ sql, params });
    return 1;
  };
  await applyVaultUnsortedChunk({
    db: fx.db,
    job: { ...job, params: { ...job.params, mode: "full" },
      continuation: { customFolderIds: ["custom"], phase: "media", mode: "full", messagesFolderId: "messages", offset: 0, pages: 0, scanned: 0, knownStreak: 0, stagedCount: 0 } },
    chunkResult: {
      ...evidence, source: "MESSAGES", rawCount: 3, kind: "vault_unsorted_media_page", sourceOffset: 0, sourceRevision: 0, messagesFolderId: "messages",
      items: ["m1", "m2", "m3"].map((mediaId) => ({ mediaId, presentFields: ["folderIds","mediaType"], mediaType: "photo", folderIds: [] })),
      hasMore: true,
      nextOffset: 3,
    },
  });
  assert.equal(rawCalls.length, 2);
  assert.equal(fx.calls.stageUpserts, 0);
  assert.equal(fx.calls.assetFindMany, 0, "full pages must not read the published catalog");
  assert.equal(fx.calls.assetCounts, 0, "full pages must not recount the published catalog");
  assert.match(rawCalls[0].sql, /INSERT INTO "MediaLibraryScanItem"/);
  assert.match(rawCalls[0].sql, /ON CONFLICT \("jobId", "mediaId"\) DO UPDATE/);
  assert.equal(rawCalls[0].params.length, 3 * 16);
  assert.match(rawCalls[1].sql, /UPDATE "VaultUnsortedSnapshot"/);
  assert.match(rawCalls[1].sql, /jsonb_build_object/);
  assert.doesNotMatch(rawCalls[1].sql, /catalog_counts/);
  assert.equal(rawCalls[1].params.length, 11);
});

test("incremental page refreshes exact published counts in the snapshot UPDATE", async () => {
  const fx = fixture(["known-unsorted"]);
  const rawCalls = [];
  fx.db.$executeRawUnsafe = async (sql, ...params) => {
    rawCalls.push({ sql, params });
    return 1;
  };
  await applyVaultUnsortedChunk({
    db: fx.db,
    job: { ...job, params: { ...job.params, mode: "incremental" },
      continuation: { customFolderIds: ["custom"], phase: "media", mode: "incremental", messagesFolderId: "messages", offset: 0, pages: 0, scanned: 0, knownStreak: 0, stagedCount: 0 } },
    chunkResult: {
      ...evidence, source: "MESSAGES", rawCount: 2, kind: "vault_unsorted_media_page", sourceOffset: 0, sourceRevision: 0, messagesFolderId: "messages",
      items: [
        { mediaId: "known-unsorted", presentFields: ["folderIds"], folderIds: ["custom"] },
        { mediaId: "new-sorted", presentFields: ["folderIds"], folderIds: ["custom"] },
      ],
      hasMore: true,
      nextOffset: 2,
    },
  });
  assert.equal(fx.calls.assetFindMany, 1);
  assert.equal(fx.calls.assetCounts, 0, "incremental pages must not issue separate Prisma COUNT calls");
  assert.equal(rawCalls.length, 2);
  const snapshotCall = rawCalls.find((entry) => /UPDATE "VaultUnsortedSnapshot"/.test(entry.sql));
  assert.ok(snapshotCall);
  assert.match(snapshotCall.sql, /WITH catalog_counts AS/);
  assert.match(snapshotCall.sql, /COUNT\(\*\) FILTER \(WHERE "sortingStatus"='UNSORTED' AND "folderMembershipKnown" IS DISTINCT FROM false\s+AND "folderIds"='\[\]'::jsonb\)/);
  assert.match(snapshotCall.sql, /"itemsCount" = catalog_counts\."itemsCount"/);
  assert.equal(snapshotCall.params.length, 11);
});

test("orphaned RUNNING Messages snapshot is reconciled from its terminal job", async () => {
  const fx = fixture(["m1"]);
  const started = new Date("2026-07-18T10:00:00.000Z");
  let snapshot = {
    id: "snapshot-1", agencyId: "agency-1", creatorId: "creator-1", itemsCount: 1, unsortedCount: 1, sortedCount: 0,
    capturedAt: started, updatedAt: started,
    payload: {
      schema: 3, kind: "vault_unsorted_snapshot", messagesFolderId: "messages", lastFullScanAt: null, lastIncrementalScanAt: null,
      scan: { status: "RUNNING", mode: "full", jobId: "job-done", pages: 10, scanned: 400, knownStreak: 0, startedAt: started.toISOString(), completedAt: null, lastError: null },
    },
  };
  fx.db.vaultUnsortedSnapshot.findUnique = async () => snapshot;
  fx.db.vaultUnsortedSnapshot.upsert = async ({ create, update }) => {
    snapshot = snapshot ? { ...snapshot, ...update, updatedAt: new Date() } : { ...create };
    return snapshot;
  };
  fx.db.jobInstance = {
    async findFirst() { return null; },
    async findUnique() {
      return { id: "job-done", status: "DONE", params: { mode: "full" }, result: { mode: "full", publicationMode: "exact", pages: 12, scanned: 480, knownStreak: 0 }, progress: { current: 480, pages: 12 }, completedAt: new Date("2026-07-18T10:15:00.000Z") };
    },
  };
  const state = await getVaultUnsortedState({ agencyId: "agency-1", creatorId: "creator-1", db: fx.db });
  assert.equal(state.activeJob, null);
  assert.equal(state.snapshot.scan.status, "COMPLETED");
  assert.equal(state.snapshot.scan.pages, 12);
  assert.equal(state.snapshot.scan.scanned, 480);
  // VS-05: DONE on an old protocol is useful for progress, never proof.
  assert.equal(state.snapshot.lastFullScanAt, null);
  assert.equal(state.snapshot.scan.catalogVerified, false);
  assert.equal(state.snapshot.lastMergeScanAt, "2026-07-18T10:15:00.000Z");
});

test("orphan reconciliation never upgrades a merge-only full scan to verified", async () => {
  const fx = fixture(["m1"]);
  const started = new Date("2026-07-18T10:00:00.000Z");
  let snapshot = {
    id: "snapshot-1", agencyId: "agency-1", creatorId: "creator-1", itemsCount: 1, unsortedCount: 1, sortedCount: 0,
    capturedAt: started, updatedAt: started,
    payload: {
      schema: 3, kind: "vault_unsorted_snapshot", messagesFolderId: "messages", lastFullScanAt: null, lastIncrementalScanAt: null,
      scan: { status: "RUNNING", mode: "full", jobId: "job-merge", pages: 10, scanned: 400, knownStreak: 0, startedAt: started.toISOString(), completedAt: null, lastError: null },
    },
  };
  fx.db.vaultUnsortedSnapshot.findUnique = async () => snapshot;
  fx.db.vaultUnsortedSnapshot.upsert = async ({ create, update }) => {
    snapshot = snapshot ? { ...snapshot, ...update, updatedAt: new Date() } : { ...create };
    return snapshot;
  };
  fx.db.jobInstance = {
    async findFirst() { return null; },
    async findUnique() {
      return {
        id: "job-merge", status: "DONE", params: { mode: "full" },
        result: { mode: "full", publicationMode: "merge", incomplete: true, warning: "source incomplete", pages: 12, scanned: 480 },
        completedAt: new Date("2026-07-18T10:15:00.000Z"),
      };
    },
  };
  const state = await getVaultUnsortedState({ agencyId: "agency-1", creatorId: "creator-1", db: fx.db });
  assert.equal(state.snapshot.scan.status, "COMPLETED");
  assert.equal(state.snapshot.scan.publicationMode, "merge");
  assert.equal(state.snapshot.scan.catalogVerified, false);
  assert.equal(state.snapshot.lastFullScanAt, null);
  assert.equal(state.snapshot.lastMergeScanAt, "2026-07-18T10:15:00.000Z");
  assert.equal(state.snapshot.scan.warning, "source incomplete");
});

test("VC-01 | Vault rejects score and preferred-id guesses and does not finish prematurely", async () => {
  const fx = fixture();
  const full = { ...job, params: { ...job.params, mode: "full", preferredMessagesFolderId: "preferred" } };
  const lists = folders => applyVaultUnsortedChunk({ db: fx.db, job: full, chunkResult: listsPage(folders) });
  const preferred = { ...system, id: "preferred", expectedCount: 80 };
  await assert.rejects(lists([system, preferred]), { code: "VAULT_SOURCE_FOLDER_AMBIGUOUS" });
  const begin = (await lists([preferred])).jobContinuationOverride;
  assert.equal(begin.messagesFolderId, "preferred");
  assert.equal(begin.expectedCount, 80);
  const media = (continuation, items) => applyVaultUnsortedChunk({ db: fx.db, job: { ...full, continuation }, chunkResult: {
    ...evidence, source: "MESSAGES", kind: "vault_unsorted_media_page", sourceOffset: continuation.offset, sourceRevision: continuation.pageRevision,
    messagesFolderId: "preferred", items, rawCount: items.length, hasMore: false,
  } });
  let cursor = (await media(begin, [photo("fresh")])).jobContinuationOverride;
  assert.equal(cursor.offset, 1);
  for (let i = 1; i <= 3; i++) {
    const retry = await media(cursor, []);
    assert.equal(retry.runAfterMs, 1500);
    cursor = retry.jobContinuationOverride;
    assert.equal(cursor.offset, 1);
    assert.equal(cursor.emptyTailAttempts, i);
  }
  const final = await media(cursor, []);
  assert.equal(final.completionResult.sourceIncomplete, true);
  assert.match(final.completionResult.incompleteReason, /previous catalog rows preserved/);
});

const evidence = { traversalVersion: 2, catalogGeneration: "g" };
const terminal = { ...evidence, sourceKind: "MESSAGES", messagesFolderId: "messages", countKnown: true,
  countBasis: "total", confirmedEnd: true, sourceIncomplete: false };
const options = { ...job.params, catalogGeneration: "g", vaultTraversalAuthorityVersion: 2, deletionRevision: "0" };
const system = { id: "messages", name: "Messages", type: "system", source: "MESSAGES", score: 20, isCustom: false,
  canDelete: false, canUpdate: false, countKnown: true, expectedCount: 2, countBasis: "total", typeCounts: {} };
const customFolder = { ...system, source: "CUSTOM", type: "custom", isCustom: true, id: "100", name: "Client" };
const catalogJob = { ...job, params: { ...options, mode: "full" } };
const listsPage = (folders, patch = {}) => ({ ...evidence, kind: "vault_unsorted_lists_page", source: "VAULT",
  sourceRevision: 0, sourceOffset: 0, folders, rawCount: folders.length, hasMore: false, ...patch });
function scan(fx, instance = catalogJob) {
  let point = null;
  async function step(chunkResult) {
    const t = await applyVaultUnsortedChunk({ db: fx.db, job: { ...instance, continuation: point }, chunkResult });
    point = t.jobContinuationOverride || t.completionResult;
    return t;
  }
  return {
    lists: (folders, patch) => step(listsPage(folders, { sourceRevision: point?.pageRevision ?? 0, sourceOffset: point?.offset ?? 0, ...patch })),
    page: (items, patch) => step({ ...evidence, source: "MESSAGES", kind: "vault_unsorted_media_page", sourceOffset: point.offset,
      sourceRevision: point.pageRevision, messagesFolderId: point.messagesFolderId, items, rawCount: items.length, hasMore: false, ...patch }),
    done: () => applyVaultUnsortedCompletion({ db: fx.db, job: instance, result: point }),
  };
}
const photo = mediaId => ({ mediaId, mediaType: "photo", presentFields: ["mediaType"] });
test("VC-01 | single nonempty Posts, conflicting system evidence and ambiguous pages cannot select Messages", async () => {
  const run = scan(fixture());
  const posts = { ...system, source: "POSTS", id: "posts", name: "Posts", score: 1 };
  await assert.rejects(run.lists([posts]), { code: "VAULT_SOURCE_FOLDER_MISSING" });
  await assert.rejects(run.lists([{ ...posts, source: "MESSAGES" }]), { code: "VAULT_SOURCE_PAGE_INVALID" });
  await run.lists([system], { hasMore: true });
  await assert.rejects(run.lists([{ ...system, id: "second" }]), { code: "VAULT_SOURCE_FOLDER_AMBIGUOUS" });
});
test("VC-01 VC-06 | a page from the wrong generation/source or with gaps cannot advance the checkpoint", async () => {
  for (const patch of [{ catalogGeneration: "other" }, { source: "POSTS" }, { nextOffset: 4 }, { rawCount: 2 }]) {
    const fx = fixture(), run = scan(fx);
    await run.lists([system]);
    await assert.rejects(run.page([photo("41")], patch), { code: "VAULT_SOURCE_PAGE_INVALID" });
    assert.equal(fx.stage.size, 0);
  }
});
test("VC-06 | a missing folder row or unproven terminal marker is never a complete list", async () => {
  await assert.rejects(scan(fixture()).lists([system], { rawCount: 2 }), { code: "VAULT_SOURCE_PAGE_INVALID" });
  await assert.rejects(scan(fixture()).lists([system], { hasMore: null }), { code: "VAULT_SOURCE_PAGE_INVALID" });
});
test("VC-02 | confirmed empty set differs from an unknown count and retained historical rows", async () => {
  const fx = fixture(["old"]), run = scan(fx);
  await run.lists([{ ...system, expectedCount: 0 }]);
  await run.page([]);
  const result = await run.done();
  assert.equal(result.snapshot.scan.catalogVerified, true);
  assert.equal(result.snapshot.catalogProof.count, 0);
  assert.equal(fx.assets.get("old").catalogActive, true);
  assert.notEqual(fx.assets.get("old").catalogGeneration, "g");
});
test("VC-02 | surplus, incomplete type totals and absent media end cannot certify a catalog", async () => {
  for (const [folder, patch] of [
    [{ expectedCount: 1 }, {}], [{ expectedCount: 2, typeCounts: { video: 1 } }, {}],
    [{ expectedCount: null, countKnown: false, countBasis: "unknown", typeCounts: { photo: 2 } }, {}],
    [{ expectedCount: 2 }, { hasMore: null }],
  ]) {
    const fx = fixture(), run = scan(fx);
    await run.lists([{ ...system, ...folder }]);
    await run.page([photo("41"), photo("42")], patch);
    const saved = await run.done();
    assert.equal(saved.snapshot.scan.catalogVerified, false);
    assert.equal(saved.publicationMode, "merge");
  }
});
test("VC-05 | sparse duplicates preserve folder, video, duration and source URL across stage and publication", async () => {
  const fx = fixture(["42"]), run = scan(fx);
  const video = { mediaId: "42", mediaType: "video", duration: 88, fullUrl: "https://fixture.invalid/a", folderIds: ["100"],
    sorted: true, presentFields: ["mediaType", "duration", "fullUrl", "folderIds"] };
  const sparse = { mediaId: "42", presentFields: [] };
  await run.lists([system, customFolder]);
  await run.page([video, sparse], { hasMore: true });
  assert.equal(fx.stage.get("42").durationSec, 88);
  await run.page([sparse, photo("41")]);
  const result = await run.done();
  const a = fx.assets.get("42");
  assert.deepEqual([a.mediaType, a.durationSec, a.fullUrl, a.folderIds, a.sortingStatus], ["video", 88, video.fullUrl, ["100"], "SORTED"]);
  assert.equal(result.snapshot.scan.catalogVerified, true);
  assert.equal(fx.assets.get("41").folderMembershipKnown, false);
  assert.equal(a.catalogGeneration, result.snapshot.catalogProof.generation);
});
test("VS-05 | dates and legacy verified flags cannot stand in for catalog source proof", () => {
  const payload = snapshotPayload({ payload: { lastFullScanAt: "2026-11-01T20:00:00.000Z", scan: { status: "COMPLETED", catalogVerified: true } } });
  assert.equal(payload.scan.catalogVerified, false);
});

test("VC-02 | four complete type counters establish a total but conflicting totals do not", async () => {
  for (const [expectedCount, exact] of [[2,true],[3,false]]) {
    const fx = fixture(), run = scan(fx);
    await run.lists([{ ...system, countBasis:"types", expectedCount, typeCounts:{ photo:2,video:0,audio:0,gif:0 } }]);
    await run.page([photo("41"),photo("42")]);
    if (!exact) for (let i=0;i<4;i++) await run.page([]);
    const result = await run.done();
    assert.equal(result.snapshot.scan.catalogVerified, exact);
  }
});

test("VC-06 | empty list retries are finite, DB-clocked and do not consume the cursor", async () => {
  const now = new Date("2026-10-12T13:15:00Z");
  const run = scan(fixture(), {...catalogJob,vaultPageNow:now});
  for (let i=0;i<3;i++) {
    const point = (await run.lists([], {hasMore:true})).jobContinuationOverride;
    assert.equal(point.pageRevision, i+1);
    assert.equal(point.offset, 0);
    assert.equal(Date.parse(point.retryAt)-Number(now), 1500);
  }
  await assert.rejects(run.lists([], {hasMore:true}), {code:"VAULT_FOLDER_RETRIES_EXHAUSTED"});
});

test("VC-05 | competing unordered types cannot replace a known value or certify a generation", async () => {
  const fx = fixture(["41"]);
  fx.assets.get("41").mediaType = "audio";
  const run = scan(fx);
  await run.lists([{ ...system, expectedCount:1 }]);
  await run.page([photo("41"),{ ...photo("41"),mediaType:"video" }], {hasMore:true});
  await run.page([photo("41")]);
  const result = await run.done();
  assert.equal(fx.assets.get("41").mediaType,"audio");
  assert.equal(result.snapshot.scan.catalogVerified,false);
});

test("VC-03 | publication validates staged size before excluding deletions", async () => {
  const fx = fixture(), run = scan(fx);
  await run.lists([system]);
  await run.page([photo("41"),photo("42")]);
  fx.db.vaultAssetDeletion = { findMany: async ({where}) => {
    assert.equal(where.revision.gt, 0n);
    return [{mediaId:"42"}];
  } };
  const result = await run.done();
  assert.equal(result.seenByJob,2);
  assert.equal(result.snapshot.scan.catalogVerified,false);
  assert.deepEqual([...fx.assets.keys()],["41"]);
  assert.equal(fx.stage.size,0);
});

test("VC-05 | late publication keeps properties changed at or after admission", async () => {
  const fx = fixture(["41"]);
  const catalogStartedAt = "2026-11-01T00:00:00Z";
  const run = scan(fx, {...catalogJob,params:{...catalogJob.params,catalogStartedAt}});
  await run.lists([{...system,expectedCount:1}]);
  await run.page([{...photo("41"),presentFields:["mediaType","folderIds"],folderIds:[]}]);
  Object.assign(fx.assets.get("41"),{mediaType:"video",updatedAt:new Date(catalogStartedAt),folderIds:["high"],sortingStatus:"SORTED"});
  await run.done();
  assert.equal(fx.assets.get("41").mediaType,"video");
  assert.deepEqual(fx.assets.get("41").folderIds,["high"]);
});

test("VC-01 | conflicting directory identities on distinct pages are rejected even for auxiliary folders", async () => {
  const run = scan(fixture());
  await run.lists([system,customFolder],{hasMore:true});
  await assert.rejects(run.lists([{ ...customFolder,name:"renamed" }]),{code:"VAULT_SOURCE_FOLDER_AMBIGUOUS"});
});

test("VC-02 | observations beyond a contradictory end remain merge-only", async () => {
  const run = scan(fixture());
  await run.lists([system]);
  await run.page([photo("41")]);
  await run.page([photo("42")]);
  const saved = await run.done();
  assert.equal(saved.seenByJob,2);
  assert.equal(saved.snapshot.scan.catalogVerified,false);
});
