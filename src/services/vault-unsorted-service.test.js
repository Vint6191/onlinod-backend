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
      findMany: async ({ where }) => [...stage.values()].filter((row) => row.jobId === where.jobId).map((row) => ({ ...row })),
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
  params: { mode: "incremental", knownStreakLimit: 3, maxPages: 100 },
};

test("incremental Unsorted scan stops after the configured consecutive known-media threshold", async () => {
  const fx = fixture(["m1", "m2", "m3"]);
  const result = await applyVaultUnsortedChunk({
    db: fx.db,
    job: { ...job, params: { ...job.params, mode: "incremental" },
      continuation: { phase: "media", mode: "incremental", messagesFolderId: "messages", offset: 0, pages: 0, scanned: 0, knownStreak: 0, stagedCount: 0 } },
    chunkResult: {
      kind: "vault_unsorted_media_page", sourceOffset: 0, sourceRevision: 0, messagesFolderId: "messages",
      items: ["m1", "m2", "m3"].map((mediaId) => ({ mediaId, status: "UNSORTED", folderIds: [] })),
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
      kind: "vault_unsorted_lists_page", sourceOffset: 0, sourceRevision: 0, rawCount: 2, hasMore: false,
      folders: [{ id: "messages", score: 20, expectedCount: 2 },
        { id: "custom-1", score: -999, isCustom: true, expectedCount: 1 }],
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
    sortingStatus: "SORTED", mediaType: "video", durationSec: 2, thumbUrl: null, previewUrl: null, fullUrl: null,
    folderIds: ["custom"], seenAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
  });
  const fullJob = { ...job, params: { ...job.params, mode: "full" } };
  const result = await applyVaultUnsortedCompletion({ db: fx.db, job: fullJob, result: { mode: "full", stagedCount: 1, pages: 2, scanned: 1, expectedMediaCount: 1, knownStreak: 0 } });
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
      sortingStatus: "UNSORTED", mediaType: "photo", durationSec: 0, thumbUrl: null, previewUrl: null, fullUrl: null,
      folderIds: [], seenAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
    });
  }
  const fullJob = { ...job, params: { ...job.params, mode: "full" } };
  const result = await applyVaultUnsortedCompletion({
    db: fx.db,
    job: fullJob,
    result: { mode: "full", stagedCount: 2, pages: 45, scanned: 1777, expectedMediaCount: 2104, knownStreak: 0, sourceIncomplete: true },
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
    sortingStatus: "UNSORTED", mediaType: "photo", durationSec: 0, thumbUrl: null, previewUrl: null, fullUrl: null,
    folderIds: [], seenAt: new Date(), createdAt: new Date(), updatedAt: new Date(),
  });
  const fullJob = { ...job, params: { ...job.params, mode: "full" } };
  const result = await applyVaultUnsortedCompletion({
    db: fx.db,
    job: fullJob,
    result: { mode: "full", stagedCount: 1, pages: 18, scanned: 1, expectedMediaCount: 0, knownStreak: 0 },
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
      continuation: { phase: "media", mode: "full", messagesFolderId: "messages", offset: 0, pages: 0, scanned: 0, knownStreak: 0, stagedCount: 0 } },
    chunkResult: {
      kind: "vault_unsorted_media_page", sourceOffset: 0, sourceRevision: 0, messagesFolderId: "messages",
      items: ["m1", "m2", "m3"].map((mediaId) => ({ mediaId, status: "UNSORTED", mediaType: "photo", folderIds: [] })),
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
  assert.equal(rawCalls[0].params.length, 3 * 15);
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
      continuation: { phase: "media", mode: "incremental", messagesFolderId: "messages", offset: 0, pages: 0, scanned: 0, knownStreak: 0, stagedCount: 0 } },
    chunkResult: {
      kind: "vault_unsorted_media_page", sourceOffset: 0, sourceRevision: 0, messagesFolderId: "messages",
      items: [
        { mediaId: "known-unsorted", status: "SORTED", folderIds: ["custom"] },
        { mediaId: "new-sorted", status: "SORTED", folderIds: ["custom"] },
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
  assert.match(snapshotCall.sql, /COUNT\(\*\) FILTER \(WHERE "sortingStatus" = 'UNSORTED'\)/);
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
  assert.equal(state.snapshot.lastFullScanAt, "2026-07-18T10:15:00.000Z");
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

test("Vault selects by score, count, preferred id and does not finish prematurely", async () => {
  const fx = fixture();
  const full = { ...job, params: { ...job.params, mode: "full", preferredMessagesFolderId: "preferred" } };
  const lists = expectedCount => applyVaultUnsortedChunk({ db: fx.db, job: full, chunkResult: {
    kind: "vault_unsorted_lists_page", sourceOffset: 0, sourceRevision: 0, rawCount: 3, hasMore: false,
    folders: [{ id: "a", score: 20, expectedCount: 80 }, { id: "unrelated", score: 5, expectedCount: 5000 },
      { id: "preferred", score: 20, expectedCount }],
  } });
  assert.equal((await lists(1)).jobContinuationOverride.messagesFolderId, "a");
  const begin = (await lists(80)).jobContinuationOverride;
  assert.equal(begin.messagesFolderId, "preferred");
  assert.equal(begin.expectedCount, 80);
  const media = (continuation, items) => applyVaultUnsortedChunk({ db: fx.db, job: { ...full, continuation }, chunkResult: {
    kind: "vault_unsorted_media_page", sourceOffset: continuation.offset, sourceRevision: continuation.pageRevision,
    messagesFolderId: "preferred", items, hasMore: false,
  } });
  let cursor = (await media(begin, [{ mediaId: "fresh" }])).jobContinuationOverride;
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
