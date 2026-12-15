require("../../scripts/test-support/canonical-change-publication-fixture").installCanonicalChangePublicationFixture();
const { commitDatabaseFixture } = require("../../scripts/test-support/commit-database-fixture");
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const originalLoad = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === "../prisma" && (parent?.filename?.endsWith("creator-analytics-ledger-service.js") || parent?.filename?.endsWith("analytics-collector-control-service.js") || parent?.filename?.endsWith("campaign-causal-activation-service.js"))) return {};
  return originalLoad.call(this, request, parent, isMain);
};
const {
  ingestEarningsChunk,
  completeEarningsScan,
  validateEarningsCompletion,
  ingestCampaignChunk,
  ingestCampaignFanValueChunk,
  ingestCampaignFanValuesBatchChunk,
  completeCampaignScan,
  normalizeCampaign,
  upsertMessagesDaily,
  readCreatorLedgerOverview,
  readCreatorCoverage,
  readCampaignFans,
  rangeBounds,
} = require("./creator-analytics-ledger-service");
Module._load = originalLoad;

const job = {
  id: "job-1",
  agencyId: "agency-1",
  creatorId: "creator-1",
  params: {
    analyticsContractVersion: 1,
    scanFrom: "2026-07-31",
    scanTo: "2026-08-06",
    sourceTimezone: "UTC",
    displayRangeKey: "7d",
    requestedAt: "2026-08-06T11:30:00.000Z",
    scanGeneration: "2026-08-06T11:30:00.000Z",
    collectionReason: "TEST",
  },
};

function transactional(tx) {
  return { ...tx, $transaction: async (callback) => callback(tx) };
}

function campaignJob(scanRunId, requestedAt = "2026-08-06T11:00:00.000Z", collectionMode = "full") {
  return {
    ...job,
    params: {
      collectionContractVersion: 1,
      collectionType: "CAMPAIGNS",
      sourceValidationVersion: 1,
      collectionMode,
      collectionGeneration: scanRunId,
      collectionRequestedAt: requestedAt,
      collectionReason: "TEST",
    },
  };
}

function batchHarness(options = {}) {
  const frontierRows = Array.isArray(options.frontierRows) ? options.frontierRows : [];
  if (!options.campaignState && Array.isArray(options.pageBatches)) {
    const campaignRows = options.pageBatches.filter((row) => String(row.idempotencyKey || '').includes(':campaigns:'));
    const claimerRows = options.pageBatches.filter((row) => String(row.idempotencyKey || '').includes(':claimers:'));
    const rejectedRows = options.pageBatches.reduce((sum, row) => sum + Number(row.rejectedRows || 0), 0);
    const rejectedBatches = options.pageBatches.filter((row) => String(row.status || '').toUpperCase() !== 'COMMITTED' || Number(row.rejectedRows || 0) > 0).length;
    const sampleKey = String(options.pageBatches[0]?.idempotencyKey || '');
    const runMatch = sampleKey.match(/:run:([^:]+):/);
    options.campaignState = {
      id: 'campaign-state-1',
      agencyId: 'agency-1',
      creatorId: 'creator-1',
      status: 'SCANNING',
      activeGeneration: runMatch?.[1] || null,
      activeRequestedAt: new Date('2026-08-06T11:00:00.000Z'),
      campaignProofScanRunId: runMatch?.[1] || null,
      campaignProofCollectorVersion: options.campaignCollectorVersion || 'campaigns-v6',
      campaignProofCampaignBatches: campaignRows.length,
      campaignProofClaimerBatches: claimerRows.length,
      campaignProofRejectedBatches: rejectedBatches,
      campaignProofRejectedRows: rejectedRows,
      fanValueCoverageScanRunId: runMatch?.[1] || null,
      fanValueFreshnessStatus: "COMPLETE",
      fanValueExpected: 0,
      fanValueAlreadyFresh: 0,
      fanValueQueued: 0,
      fanValueSucceeded: 0,
      fanValueUnavailable: 0,
      fanValueFailed: 0,
      fanValueOutstanding: 0,
    };
  }
  const created = [];
  const updated = [];
  const coverage = [];
  const coverageUpdates = [];
  const scanProofs = [];
  const scanProofUpdates = [];
  const snapshotWrites = [];
  const existing = options.existingBatch || null;
  const tx = {
    $executeRawUnsafe: async (sql, ...args) => { if (sql.includes('earnings_verified_snapshot_v1')) snapshotWrites.push({ sql, args }); return 1; },
    ...(options.authorityNow ? { $queryRawUnsafe: async (sql) => { assert.match(String(sql), /clock_timestamp\(\)/); return [{ authorityNow: options.authorityNow }]; } } : {}),
    analyticsIngestBatch: {
      findFirst: async () => options.latestBatch || null,
      findUnique: async () => existing,
      create: async ({ data }) => {
        const row = { id: "batch-new", status: "RECEIVED", ...data };
        created.push(row);
        return row;
      },
      update: async ({ where, data }) => {
        const base = (existing && existing.id === where.id)
          ? existing
          : (created.find((row) => row.id === where.id) || {});
        const row = { ...base, id: where.id, ...data };
        updated.push(row);
        return row;
      },
      findMany: async () => {
        if (options.throwOnBatchFindMany) throw new Error("ANALYTICS_INGEST_HISTORY_FETCH_FORBIDDEN");
        return options.pageBatches || [];
      },
    },
    analyticsScanProof: {
      findUnique: async () => options.existingScanProof || null,
      create: async ({ data }) => {
        const row = { id: `proof-${scanProofs.length + 1}`, ...data };
        scanProofs.push(row);
        return row;
      },
      update: async ({ where, data }) => {
        const row = { ...(options.existingScanProof || {}), id: where.id, ...data };
        scanProofUpdates.push(row);
        return row;
      },
    },
    creatorCampaignCollectionState: {
      findUnique: async () => options.campaignState || null,
      upsert: async ({ create, update }) => {
        const base = options.campaignState || {};
        const row = { ...base, id: base.id || "campaign-state-1", ...(options.campaignState ? update : create) };
        options.campaignState = row;
        return row;
      },
      update: async ({ data }) => {
        options.campaignState = { ...(options.campaignState || { id: 'campaign-state-1', agencyId: 'agency-1', creatorId: 'creator-1' }), ...data };
        return options.campaignState;
      },
    },
    creatorCampaignFrontierFan: {
      findMany: async ({ where = {} } = {}) => frontierRows
        .filter((row) => (!where.campaignId || row.campaignId === where.campaignId) && (!where.frontierKind || row.frontierKind === where.frontierKind))
        .map((row) => ({ ...row })),
      deleteMany: async ({ where = {} } = {}) => {
        let removed = 0;
        for (let i = frontierRows.length - 1; i >= 0; i -= 1) {
          const row = frontierRows[i];
          if ((!where.campaignId || row.campaignId === where.campaignId) && (!where.frontierKind || row.frontierKind === where.frontierKind)) {
            frontierRows.splice(i, 1);
            removed += 1;
          }
        }
        return { count: removed };
      },
      createMany: async ({ data = [], skipDuplicates = false } = {}) => {
        let count = 0;
        for (const item of data) {
          const exists = frontierRows.some((row) => row.campaignId === item.campaignId && row.frontierKind === item.frontierKind && row.onlyFansUserId === item.onlyFansUserId);
          if (exists && skipDuplicates) continue;
          frontierRows.push({ id: `frontier-${frontierRows.length + 1}`, ...item });
          count += 1;
        }
        return { count };
      },
    },
    analyticsCoverage: {
      findFirst: async () => options.latestCoverage || null,
      findUnique: async () => options.existingCoverage || null,
      upsert: async (args) => {
        coverage.push(args);
        return args.create;
      },
      updateMany: async (args) => { coverageUpdates.push(args); return { count: 1 }; },
    },
  };
  return {
    tx, db: transactional(tx), created, updated, coverage, coverageUpdates, scanProofs, scanProofUpdates, snapshotWrites,
    campaignState: () => options.campaignState || null, frontierRows,
  };
}

function installCampaignMembershipBulkQuery(harness, { resolve = null, queries = null } = {}) {
  const previous = harness.tx.$queryRawUnsafe;
  harness.tx.$queryRawUnsafe = async (sql, ...args) => {
    const textSql = String(sql);
    if (/INSERT INTO "CreatorCampaignFan"/.test(textSql)) {
      if (Array.isArray(queries)) queries.push({ sql: textSql, args });
      const incoming = JSON.parse(args[0]);
      return incoming.map((row, index) => ({
        fanRecordId: row.fanRecordId,
        existed: false,
        newerGeneration: false,
        alreadyObservedInCurrentRun: false,
        historicalBoundary: false,
        wrote: true,
        ...(typeof resolve === 'function' ? (resolve(row, index, args) || {}) : {}),
      }));
    }
    if (typeof previous === 'function') return previous(sql, ...args);
    if (/clock_timestamp\(\)/.test(textSql)) return [{ authorityNow: new Date('2026-09-18T00:00:00.000Z') }];
    return [];
  };
}

function frontierFanIds(harness, campaignId, frontierKind) {
  return harness.frontierRows
    .filter((row) => row.campaignId === campaignId && row.frontierKind === frontierKind)
    .map((row) => row.onlyFansUserId)
    .sort();
}


test("rangeBounds uses inclusive calendar-day windows", () => {
  const now = new Date("2026-08-06T12:34:56.000Z");
  assert.equal(rangeBounds("24h", now).start.toISOString(), "2026-08-06T00:00:00.000Z");
  assert.equal(rangeBounds("7d", now).dayStart.toISOString(), "2026-07-31T00:00:00.000Z");
  assert.equal(rangeBounds("30d", now).dayStart.toISOString(), "2026-07-08T00:00:00.000Z");
  const previous = rangeBounds("prev_year", now);
  assert.equal(previous.start.toISOString(), "2025-01-01T00:00:00.000Z");
  assert.equal(previous.end.toISOString(), "2025-12-31T23:59:59.999Z");
});

test("earnings V7 accepts intraday collector output and retains V6 full-window validation during rolling upgrade", () => {
  const result = { schemaVersion: 4, scanRunId: 'intraday-v7', observedAt: '2026-08-06T12:00:00Z',
    dailyBatchCount: 1, dailyCount: 7, scannerRejected: 0,
    range: { startDate: job.params.scanFrom, endDate: job.params.scanTo },
    sourceRange: { startDate: `${job.params.scanFrom} 00:00:00`, endDate: `${job.params.scanTo} 23:59:59` } };
  for (const collectorVersion of ['earnings-v6', 'earnings-v7']) {
    assert.equal(validateEarningsCompletion(job, { ...result, collectorVersion }).expectedDailyCount, 7);
    assert.throws(() => validateEarningsCompletion(job, { ...result, collectorVersion, sourceRange: undefined }),
      error => error.code === 'EARNINGS_SOURCE_RANGE_MISMATCH');
    assert.throws(() => validateEarningsCompletion(job, { ...result, collectorVersion,
      sourceRange: { ...result.sourceRange, endDate: `${job.params.scanTo} 00:00:00` } }),
      error => error.code === 'EARNINGS_SOURCE_RANGE_MISMATCH');
  }
  for (const collectorVersion of ['earnings-v4', 'earnings-v5']) {
    assert.equal(validateEarningsCompletion(job, { ...result, collectorVersion, sourceRange: undefined }).expectedDailyCount, 7);
  }
  assert.throws(() => validateEarningsCompletion(job, { ...result, collectorVersion: 'earnings-v999' }), /Invalid earnings completion contract/);
});

test("earnings pages use protocol v4 and remain pending until completion proof", async () => {
  const harness = batchHarness();
  const dailyUpserts = [];
  harness.tx.creatorEarningsDaily = {
    findUnique: async () => null,
    upsert: async (args) => { dailyUpserts.push(args); return args.create; },
  };
  const result = await ingestEarningsChunk({
    db: harness.db,
    job,
    deviceId: "device-1",
    chunk: {
      kind: "earnings_daily_page",
      schemaVersion: 4,
      collectorVersion: "earnings-v4",
      scanRunId: "run-earnings-1",
      observedAt: "2026-08-06T12:00:00.000Z",
      batchKey: "run:run-earnings-1:daily:page-1",
      scannerRejected: 0,
      rows: [
        { date: "2026-08-05", sourceTimezone: "UTC", totalCents: 1000, currency: "USD" },
        { date: "2026-08-06", sourceTimezone: "UTC", totalCents: 500, currency: "USD" },
      ],
    },
  });
  assert.equal(result.rejected, 0);
  assert.equal(dailyUpserts.length, 2);
  assert.equal(dailyUpserts[0].create.sourceScanRunId, "run-earnings-1");
  assert.deepEqual(harness.coverage.map((entry) => entry.create.status), ["PARTIAL", "PARTIAL"]);
  assert.equal(harness.coverage[0].create.lastErrorCode, "EARNINGS_SCAN_PENDING");
  assert.equal(harness.coverage[1].create.lastErrorCode, "EARNINGS_DAY_IN_PROGRESS", "the source command day stays open even if this page arrives days later");
  assert.equal(harness.updated.at(-1).status, "COMMITTED");
  assert.equal(harness.updated.at(-1).receivedRows, 2);
  assert.equal(harness.updated.at(-1).insertedRows, 2);

  await assert.rejects(
    ingestEarningsChunk({ db: harness.db, job, chunk: { schemaVersion: 3, collectorVersion: "earnings-v3" } }),
    /Invalid earnings page contract/,
  );
});

test("earnings rejects a $300 amount discrepancy even when every day, page and client flag says complete", async () => {
  for (const chartTotal of [30700, undefined, null, '700']) {
    const harness = batchHarness({ pageBatches: [{ id: 'page-a', status: 'COMMITTED', receivedRows: 7, rejectedRows: 0 }] });
    harness.tx.creatorEarningsDaily = { count: async () => 7, aggregate: async () => ({ _sum: { totalCents: 700 } }), updateMany: async () => ({ count: 7 }) };
    const result = await completeEarningsScan({ db: harness.db, job, result: {
      schemaVersion: 4, collectorVersion: 'earnings-v5', scanRunId: 'mismatch', observedAt: '2026-08-06T12:00:00Z',
      range: { startDate: '2026-07-31', endDate: '2026-08-06' }, summary: { totalCents: chartTotal },
      dailyBatchCount: 1, dailyCount: 7, scannerRejected: 0, chartComplete: true, dailyComplete: true,
    } });
    assert.equal(result.complete, false);
    assert.equal(result.proof.persistedTotalCents, 700);
    assert.equal(result.proof.amountMatched, false);
    assert.equal(harness.scanProofs[0].status, 'PARTIAL');
    assert(!harness.coverageUpdates.some(update => update.data.status === 'COMPLETE'));
  }
});

test("earnings completion proves every page and promotes only historical coverage", async () => {
  const harness = batchHarness({
    pageBatches: [
      { id: "page-a", status: "COMMITTED", receivedRows: 7, rejectedRows: 0 },
    ],
  });
  harness.tx.creatorEarningsDaily = { count: async () => 7, aggregate: async () => ({ _sum: { totalCents: 700 } }), updateMany: async () => ({ count: 7 }) };
  const payload = {
    schemaVersion: 4,
    collectorVersion: "earnings-v4",
    scanRunId: "run-earnings-2",
    observedAt: "2026-08-06T12:00:00.000Z",
    range: { startDate: "2026-07-31", endDate: "2026-08-06" },
    dailyBatchCount: 1,
    summary: { totalCents: 700 },
    dailyCount: 7,
    scannerRejected: 0,
    chartComplete: true,
    dailyComplete: true,
  };
  const result = await completeEarningsScan({ db: harness.db, job, deviceId: "device-1", result: payload });
  assert.equal(result.complete, true);
  assert.equal(harness.updated.at(-1).status, "COMMITTED");
  assert.equal(harness.updated.at(-1).receivedRows, 7);
  assert.equal(harness.updated.at(-1).unchangedRows, 7);
  assert.equal(harness.snapshotWrites.length, 1);
  assert.equal(harness.snapshotWrites[0].args[3], result.scanProofId);
  assert.equal(harness.coverageUpdates.length, 2);
  assert.deepEqual(harness.coverageUpdates[0].where.ingestBatchId.in, ["page-a"]);
  assert.equal(harness.coverageUpdates[0].data.scanProofId, result.scanProofId);
  assert.deepEqual(harness.coverageUpdates[1].where.ingestBatchId.in, ["page-a"]);
  assert.equal(harness.coverageUpdates[1].data.status, "COMPLETE");
});

test("earnings completion replay monotonically promotes a durable PARTIAL scan proof", async () => {
  const crypto = require("node:crypto");
  const payload = {
    schemaVersion: 4,
    collectorVersion: "earnings-v4",
    scanRunId: "run-earnings-replay",
    observedAt: "2026-08-06T12:00:00.000Z",
    range: { startDate: "2026-07-31", endDate: "2026-08-06" },
    dailyBatchCount: 1,
    summary: { totalCents: 700 },
    dailyCount: 7,
    scannerRejected: 0,
    chartComplete: true,
    dailyComplete: true,
  };
  const payloadChecksum = crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const harness = batchHarness({
    existingBatch: { id: "completion-batch", status: "PARTIAL", payloadChecksum },
    existingScanProof: {
      id: "proof-existing", agencyId: "agency-1", creatorId: "creator-1", proofVersion: 2,
      status: "PARTIAL",
      payloadChecksum,
      scanFrom: new Date("2026-07-31T00:00:00.000Z"),
      scanTo: new Date("2026-08-06T00:00:00.000Z"),
      sourceDeviceId: null,
      sourceJobId: "job-1",
    },
    pageBatches: [{ id: "page-a", status: "COMMITTED", receivedRows: 7, rejectedRows: 0 }],
  });
  harness.tx.creatorEarningsDaily = { count: async () => 7, aggregate: async () => ({ _sum: { totalCents: 700 } }), updateMany: async () => ({ count: 7 }) };

  const result = await completeEarningsScan({ db: harness.db, job, deviceId: "device-1", result: payload });
  assert.equal(result.complete, true);
  assert.equal(result.replay, true);
  assert.equal(result.scanProofId, "proof-existing");
  assert.equal(harness.scanProofUpdates.length, 1);
  assert.equal(harness.scanProofUpdates[0].status, "COMMITTED");
  assert.ok(harness.scanProofUpdates[0].committedAt instanceof Date);
  assert.equal(harness.scanProofUpdates[0].rowCount, 7);
  assert.equal(harness.scanProofUpdates[0].rejectedRows, 0);
});

test("committed earnings proof remains authoritative after operational page-batch compaction", async () => {
  const crypto = require("node:crypto");
  const payload = {
    schemaVersion: 4,
    collectorVersion: "earnings-v4",
    scanRunId: "run-earnings-compacted",
    observedAt: "2026-08-06T12:00:00.000Z",
    range: { startDate: "2026-07-31", endDate: "2026-08-06" },
    dailyBatchCount: 1,
    summary: { totalCents: 700 },
    dailyCount: 7,
    scannerRejected: 0,
    chartComplete: true,
    dailyComplete: true,
  };
  const payloadChecksum = crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const harness = batchHarness({
    existingBatch: { id: "completion-batch", status: "COMMITTED", payloadChecksum },
    existingScanProof: {
      id: "proof-existing", agencyId: "agency-1", creatorId: "creator-1", proofVersion: 2,
      status: "COMMITTED",
      payloadChecksum,
      scanFrom: new Date("2026-07-31T00:00:00.000Z"),
      scanTo: new Date("2026-08-06T00:00:00.000Z"),
      sourceDeviceId: "device-1",
      sourceJobId: "job-1",
    },
    pageBatches: [],
  });
  harness.tx.creatorEarningsDaily = { count: async () => 7, aggregate: async () => ({ _sum: { totalCents: 700 } }), updateMany: async () => ({ count: 7 }) };

  const result = await completeEarningsScan({ db: harness.db, job, deviceId: "device-1", result: payload });
  assert.equal(result.complete, true);
  assert.equal(result.replay, true);
  assert.equal(result.scanProofId, "proof-existing");
  assert.equal(harness.updated.length, 0, "committed completion batch must not be downgraded after compaction");
  assert.equal(harness.scanProofUpdates.length, 0, "committed durable proof must remain immutable");
});

test("committed earnings proof remains authoritative after full ingest-batch compaction", async () => {
  const crypto = require("node:crypto");
  const payload = {
    schemaVersion: 4,
    collectorVersion: "earnings-v4",
    scanRunId: "run-earnings-fully-compacted",
    observedAt: "2026-08-06T12:00:00.000Z",
    range: { startDate: "2026-07-31", endDate: "2026-08-06" },
    dailyBatchCount: 1,
    summary: { totalCents: 700 },
    dailyCount: 7,
    scannerRejected: 0,
    chartComplete: true,
    dailyComplete: true,
  };
  const payloadChecksum = crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const harness = batchHarness({
    existingBatch: null,
    existingScanProof: {
      id: "proof-existing", agencyId: "agency-1", creatorId: "creator-1", proofVersion: 2,
      status: "COMMITTED",
      payloadChecksum,
      scanFrom: new Date("2026-07-31T00:00:00.000Z"),
      scanTo: new Date("2026-08-06T00:00:00.000Z"),
      sourceDeviceId: "device-1",
      sourceJobId: "job-1",
    },
    pageBatches: [],
  });
  harness.tx.creatorEarningsDaily = { count: async () => 7, aggregate: async () => ({ _sum: { totalCents: 700 } }), updateMany: async () => ({ count: 7 }) };

  const result = await completeEarningsScan({ db: harness.db, job, deviceId: "device-1", result: payload });
  assert.equal(result.complete, true);
  assert.equal(result.replay, true, "durable receipt defines business replay after technical batch retention");
  assert.equal(result.scanProofId, "proof-existing");
  assert.equal(harness.created.length, 1, "a fresh technical completion row may be recorded for the replay");
  assert.equal(harness.updated.at(-1).status, "COMMITTED", "technical replay row follows durable proof instead of becoming PARTIAL");
  assert.equal(harness.scanProofUpdates.length, 0, "durable COMMITTED proof remains immutable");
});

test("earnings completion stays partial when page proof or daily proof is incomplete", async () => {
  const harness = batchHarness({ pageBatches: [] });
  harness.tx.creatorEarningsDaily = { count: async () => 0, aggregate: async () => ({ _sum: { totalCents: null } }), updateMany: async () => ({ count: 0 }) };
  const result = await completeEarningsScan({
    db: harness.db,
    job,
    result: {
      schemaVersion: 4,
      collectorVersion: "earnings-v4",
      scanRunId: "run-earnings-3",
      observedAt: "2026-08-06T12:00:00.000Z",
      range: { startDate: "2026-07-31", endDate: "2026-08-06" },
      dailyBatchCount: 1,
    summary: { totalCents: 700 },
      dailyCount: 7,
      scannerRejected: 0,
      chartComplete: true,
      dailyComplete: false,
    },
  });
  assert.equal(result.complete, false);
  assert.equal(harness.updated.at(-1).status, "PARTIAL");
  assert.equal(harness.coverageUpdates.length, 0);
});

test("campaign page receipt uses PostgreSQL time for collectedAt and ingest audit range", async () => {
  const authorityNow = new Date("2026-08-06T12:34:56.789Z");
  const harness = batchHarness({ authorityNow });
  let upsertArgs = null;
  harness.tx.creatorCampaign = {
    findUnique: async () => null,
    upsert: async (args) => { upsertArgs = args; return args.create; },
  };
  const result = await ingestCampaignChunk({
    db: harness.db,
    job: campaignJob("scan-db-receipt", "2026-08-06T11:00:00.000Z"),
    deviceId: "device-1",
    chunk: {
      kind: "campaigns_page", schemaVersion: 4, sourceValidationVersion: 1, collectorVersion: "campaigns-v6",
      scanRunId: "scan-db-receipt", batchKey: "run:scan-db-receipt:campaigns:1", scannerRejected: 0,
      campaigns: [{ id: "campaign-1", name: "Campaign 1", isActive: true }],
    },
  });
  assert.equal(result.rejected, 0);
  assert.ok(upsertArgs);
  assert.equal(upsertArgs.create.collectedAt.toISOString(), authorityNow.toISOString());
  assert.equal(upsertArgs.update.collectedAt.toISOString(), authorityNow.toISOString());
  assert.equal(harness.created[0].rangeTo.toISOString(), authorityNow.toISOString());
});

test("campaign completion proves every page batch before closing coverage", async () => {
  const completeHarness = batchHarness({
    campaignCollectorVersion: "campaigns-v13",
    pageBatches: [
      { idempotencyKey: "campaigns:job-1:run:scan-1:campaigns:a", status: "COMMITTED", rejectedRows: 0 },
      { idempotencyKey: "campaigns:job-1:run:scan-1:claimers:b", status: "COMMITTED", rejectedRows: 0 },
    ],
  });
  let inactiveWhere = null;
  completeHarness.tx.creatorCampaign = {
    count: async () => 1,
    updateMany: async ({ where }) => { inactiveWhere = where; return { count: 2 }; },
  };
  const payload = {
    schemaVersion: 4,
    sourceValidationVersion: 1, collectorVersion: "campaigns-v13",
    scanRunId: "scan-1",
    scanStartedAt: "2026-08-06T11:00:00.000Z",
    observedAt: "2026-08-06T12:00:00.000Z",
    campaignPagesComplete: true,
    claimersComplete: true,
    truncated: false,
    campaignCount: 1,
    campaignBatchCount: 1,
    claimerBatchCount: 1,
    fanValuesRequested: 0,
    fanValuesFetched: 0,
    fanValuesUnavailable: 0,
    fanValuesComplete: true,
  };
  const complete = await completeCampaignScan({ db: completeHarness.db, job: campaignJob(payload.scanRunId, payload.scanStartedAt), result: payload });
  assert.equal(complete.complete, true);
  assert.equal(completeHarness.updated.at(-1).status, "COMMITTED");
  assert.ok(inactiveWhere, "stale campaigns are deactivated only after complete proof");
  assert.equal(completeHarness.coverage.length, 0);
  assert.equal(completeHarness.tx.creatorCampaignCollectionState ? completeHarness.tx && true : false, true);

  const partialHarness = batchHarness({ campaignCollectorVersion: "campaigns-v13", pageBatches: completeHarness.tx.analyticsIngestBatch.findMany ? [
    { idempotencyKey: "campaigns:job-1:run:scan-1:campaigns:a", status: "COMMITTED", rejectedRows: 0 },
  ] : [] });
  let deactivated = false;
  partialHarness.tx.creatorCampaign = { count: async () => 1, updateMany: async () => { deactivated = true; return { count: 1 }; } };
  const partial = await completeCampaignScan({ db: partialHarness.db, job: campaignJob(payload.scanRunId, payload.scanStartedAt), result: payload });
  assert.equal(partial.complete, false);
  assert.equal(deactivated, false);
  assert.equal(partialHarness.updated.at(-1).status, "PARTIAL");
  assert.equal(partialHarness.coverage.length, 0);
});

test("Campaign completion preserves unavailable FanData as partial while publishing membership proof", async () => {
  const harness = batchHarness({ campaignCollectorVersion: "campaigns-v13", pageBatches: [
    { idempotencyKey: "campaigns:job-1:run:unavailable-213:campaigns:a", status: "COMMITTED", rejectedRows: 0 },
    { idempotencyKey: "campaigns:job-1:run:unavailable-213:claimers:b", status: "COMMITTED", rejectedRows: 0 },
  ] });
  Object.assign(harness.campaignState(), { fanValueExpected: 1, fanValueUnavailable: 1, fanValueFreshnessStatus: "PARTIAL" });
  harness.tx.creatorCampaign = { count: async () => 1, updateMany: async () => ({ count: 0 }) };
  const run = campaignJob("unavailable-213");
  const completion = await completeCampaignScan({ db: harness.db, job: run, result: {
    schemaVersion: 4, sourceValidationVersion: 1, collectorVersion: "campaigns-v13", scanRunId: "unavailable-213",
    campaignPagesComplete: true, claimersComplete: true, truncated: false,
    campaignCount: 1, campaignBatchCount: 1, claimerBatchCount: 1,
    // Client completion flags do not override the canonical unavailable receipt.
    fanValuesComplete: true, fanValuesUnavailable: 0,
  } });
  assert.equal(completion.providerTraversalComplete, true);
  assert.equal(completion.membershipComplete, true);
  assert.equal(completion.complete, false);
  assert.equal(completion.proof.fanValuesComplete, false);
  assert.equal(completion.proof.fanValuesUnavailable, 1);
  assert.equal(harness.campaignState().status, "PARTIAL");
  assert.equal(harness.campaignState().membershipBaselineGeneration, "unavailable-213");
  assert.equal(harness.campaignState().baselineGeneration, undefined);
  assert.equal(harness.updated.at(-1).status, "COMMITTED", "provider completion remains committed without retrying its source");
});

test("Campaign source identifiers preserve valid opaque IDs and reject coercion or precision loss", () => {
  for (const id of [true, false, {}, ["123"], 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "\u0001bad", "x".repeat(221), "\uD800", "x\uDC00"]) {
    assert.equal(normalizeCampaign({ id, name: "Source" }), null, JSON.stringify(id));
  }
  for (const [id, expected] of [[123, "123"], [Number.MAX_SAFE_INTEGER, String(Number.MAX_SAFE_INTEGER)], ["  source-1  ", "source-1"], ["0", "0"], ["valid-\uD83D\uDE00", "valid-\uD83D\uDE00"]]) {
    assert.equal(normalizeCampaign({ id, name: "Source" }).externalCampaignId, expected);
  }
});

test("malformed and ambiguous Campaign claimer identities remain rejected receipts with no membership writes", async () => {
  const malformed = [
    { id: "claim", userId: true }, { id: "claim", userId: {} }, { id: "claim", userId: ["123"] },
    { id: "claim", userId: Number.MAX_SAFE_INTEGER + 1 }, { id: "claim", user: {} },
    { id: "claim", user: null }, { id: "claim", user: false, userId: "123" },
    { id: "claim", user: { id: "123" }, userId: "456" },
    { id: "claim", user: { id: "123", userId: "456" } },
    { id: "claim", userId: "123", fanId: "456" }, { id: {}, userId: "123" },
    { id: "claim", userId: null }, { id: "claim", fanId: null },
    { id: "claim", claimerId: "another-claim", userId: "123" },
    { id: "claim", userId: "123", createdAt: "" }, { id: "claim", userId: "123", createdAt: "  " },
    { id: "claim", userId: "\uD800" }, { id: "\uDC00", userId: "123" },
  ];
  const harness = batchHarness();
  harness.tx.creatorCampaign = { findUnique: async () => ({ id: "campaign-213" }) };
  const ingested = await ingestCampaignChunk({ db: harness.db, job: campaignJob("identities-213"), chunk: {
    kind: "campaign_claimers_page", schemaVersion: 4, sourceValidationVersion: 1, collectorVersion: "campaigns-v13",
    scanRunId: "identities-213", batchKey: "run:identities-213:claimers:1", scannerRejected: 0,
    externalCampaignId: "campaign-213", pageNumber: 1, sourceHasMore: false, campaignComplete: true, claimers: malformed,
  } });
  assert.equal(ingested.rejected, malformed.length);
  assert.equal(ingested.inserted, 0);
  assert.equal(ingested.campaignComplete, false);
  assert.equal(harness.campaignState().campaignProofRejectedRows, malformed.length);
  assert.equal(harness.updated.at(-1).status, "PARTIAL");
});

test("campaign completion proof is incremented transactionally and completes without ingest-history materialization", async () => {
  const harness = batchHarness({ throwOnBatchFindMany: true });
  let campaignExists = false;
  harness.tx.creatorCampaign = {
    findUnique: async () => campaignExists ? { id: "campaign-proof-1", sourceScanStartedAt: new Date("2026-08-06T11:00:00.000Z") } : null,
    upsert: async ({ create }) => { campaignExists = true; return { id: "campaign-proof-1", ...create }; },
    count: async () => campaignExists ? 1 : 0,
    updateMany: async () => ({ count: 0 }),
  };
  const proofJob = campaignJob("scan-proof-incremental", "2026-08-06T11:00:00.000Z");
  const page = await ingestCampaignChunk({
    db: harness.db,
    job: proofJob,
    deviceId: "device-1",
    chunk: {
      kind: "campaigns_page", schemaVersion: 4, sourceValidationVersion: 1, collectorVersion: "campaigns-v13",
      scanRunId: "scan-proof-incremental", batchKey: "run:scan-proof-incremental:campaigns-v13:campaigns:a", scannerRejected: 0,
      campaigns: [{ id: "campaign-proof", name: "Proof", isActive: true }],
    },
  });
  assert.equal(page.rejected, 0);
  assert.equal(harness.campaignState().campaignProofScanRunId, "scan-proof-incremental");
  assert.equal(harness.campaignState().campaignProofCollectorVersion, "campaigns-v13");
  assert.equal(harness.campaignState().campaignProofCampaignBatches, 1);
  assert.equal(harness.campaignState().campaignProofClaimerBatches, 0);
  assert.equal(harness.campaignState().campaignProofRejectedBatches, 0);

  const completed = await completeCampaignScan({
    db: harness.db,
    job: proofJob,
    deviceId: "device-1",
    result: {
      schemaVersion: 4, sourceValidationVersion: 1, collectorVersion: "campaigns-v13", scanRunId: "scan-proof-incremental",
      campaignPagesComplete: true, claimersComplete: true, fanValuesComplete: true, truncated: false,
      campaignCount: 1, campaignBatchCount: 1, claimerBatchCount: 0,
      fanValuesRequested: 0, fanValuesFetched: 0, fanValuesUnavailable: 0,
    },
  });
  assert.equal(completed.complete, true);
  assert.equal(completed.proof.observedCampaignBatches, 1);
  assert.equal(completed.proof.observedClaimerBatches, 0);
  assert.equal(completed.proof.allCommitted, true);
});

test("campaign completion replay can promote a formerly partial audit batch", async () => {
  const existingBatch = {
    id: "completion-batch",
    status: "PARTIAL",
    payloadChecksum: null,
  };
  const payload = {
    schemaVersion: 4,
    sourceValidationVersion: 1, collectorVersion: "campaigns-v13",
    scanRunId: "scan-2",
    scanStartedAt: "2026-08-06T11:00:00.000Z",
    observedAt: "2026-08-06T12:00:00.000Z",
    campaignPagesComplete: true,
    claimersComplete: true,
    truncated: false,
    campaignCount: 1,
    campaignBatchCount: 1,
    claimerBatchCount: 0,
    fanValuesRequested: 0,
    fanValuesFetched: 0,
    fanValuesUnavailable: 0,
    fanValuesComplete: true,
  };
  const crypto = require("node:crypto");
  existingBatch.payloadChecksum = crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  const harness = batchHarness({
    existingBatch,
    campaignCollectorVersion: "campaigns-v13",
    pageBatches: [{ idempotencyKey: "campaigns:job-1:run:scan-2:campaigns:a", status: "COMMITTED", rejectedRows: 0 }],
  });
  harness.tx.creatorCampaign = { count: async () => 1, updateMany: async () => ({ count: 0 }) };
  const result = await completeCampaignScan({ db: harness.db, job: campaignJob(payload.scanRunId, payload.scanStartedAt), result: payload });
  assert.equal(result.complete, true);
  assert.equal(result.replay, true);
  assert.equal(harness.updated.at(-1).status, "COMMITTED");
});

test("campaign claimer identity freshness uses PostgreSQL receipt time, not historical attribution time", async () => {
  const authorityNow = new Date("2026-08-09T12:34:56.789Z");
  const attributedAt = "2026-07-01T00:00:00.000Z";
  const harness = batchHarness();
  const rawSql = [];
  harness.tx.$queryRawUnsafe = async (sql) => {
    if (/clock_timestamp\(\)/.test(String(sql))) return [{ authorityNow }];
    if (/pg_advisory_xact_lock/.test(String(sql))) return [];
    throw new Error(`Unexpected raw query: ${String(sql)}`);
  };
  harness.tx.$executeRawUnsafe = async (sql, ...args) => { rawSql.push({ sql: String(sql), args }); return 1; };
  installCampaignMembershipBulkQuery(harness);
  harness.tx.creatorCampaign = { findUnique: async () => ({ id: "campaign-db-1" }) };
  harness.tx.creatorCampaignFan = {
    findUnique: async () => null,
    upsert: async ({ create }) => create,
  };
  const fanRow = {
    id: "fan-db-1",
    creatorId: "creator-1",
    onlyFansUserId: "fan-1",
    username: "alpha",
    displayName: "Alpha",
    avatarUrl: null,
    headerUrl: null,
    lastSeenAt: new Date("2026-06-01T00:00:00.000Z"),
    usernameAuthorityVersion: null,
    displayNameAuthorityVersion: null,
    avatarAuthorityVersion: null,
    headerAuthorityVersion: null,
    identityAuthorityVersion: null,
  };
  harness.tx.creatorFan = {
    findUnique: async () => fanRow,
    updateMany: async () => ({ count: 1 }),
  };

  await ingestCampaignChunk({
    db: harness.db,
    job: campaignJob("scan-identity-receipt", "2026-08-09T12:00:00.000Z"),
    deviceId: "device-1",
    chunk: {
      kind: "campaign_claimers_page",
      schemaVersion: 4,
      sourceValidationVersion: 1, collectorVersion: "campaigns-v6",
      scanRunId: "scan-identity-receipt",
      batchKey: "run:scan-identity-receipt:claimers:1",
      externalCampaignId: "campaign-1",
      campaignComplete: true,
      scannerRejected: 0,
      claimers: [{
        id: "claim-1",
        attributedAt,
        user: { id: "fan-1", username: "beta", name: "Beta" },
      }],
    },
  });

  const fanSql = rawSql.find((entry) => /INSERT INTO "CreatorFan"/.test(entry.sql));
  assert.ok(fanSql, "campaign claimer identity must use canonical bulk projection");
  const [fanWrite] = JSON.parse(fanSql.args[0]);
  assert.equal(fanWrite.username, "beta");
  assert.ok(fanWrite.usernameAuthorityVersion.startsWith(`${authorityNow.toISOString()}|`));
  assert.equal(new Date(fanWrite.identityObservedAt).toISOString(), authorityNow.toISOString());
  assert.notEqual(new Date(fanWrite.identityObservedAt).toISOString(), attributedAt);
});

test("campaign claimer causal job consumes exact token and projects token chronology", async () => {
  const authorityNow = new Date("2026-08-09T12:34:56.789Z");
  const tokenObservedAt = new Date("2026-08-09T12:34:55.123Z");
  const harness = batchHarness();
  const rawSql = [];
  let tokenDeletes = 0;
  harness.tx.$queryRawUnsafe = async (sql) => {
    if (/clock_timestamp\(\)/.test(String(sql))) return [{ authorityNow }];
    if (/pg_advisory_xact_lock/.test(String(sql))) return [];
    throw new Error(`Unexpected raw query: ${String(sql)}`);
  };
  harness.tx.$executeRawUnsafe = async (sql, ...args) => { rawSql.push({ sql: String(sql), args }); return 1; };
  installCampaignMembershipBulkQuery(harness);
  let frontierWrite = null;
  harness.tx.creatorCampaign = {
    findUnique: async () => ({ id: "campaign-db-1" }),
    update: async ({ where, data }) => { frontierWrite = { where, data }; return { id: where.id, ...data }; },
  };
  harness.tx.creatorCampaignFan = { findUnique: async () => null, upsert: async ({ create }) => create };
  const fanRow = {
    id: "fan-db-1", creatorId: "creator-1", onlyFansUserId: "fan-1", username: "alpha", displayName: "Alpha",
    avatarUrl: null, headerUrl: null, lastSeenAt: new Date("2026-06-01T00:00:00.000Z"),
    usernameAuthorityVersion: null, displayNameAuthorityVersion: null, avatarAuthorityVersion: null,
    headerAuthorityVersion: null, identityAuthorityVersion: null,
  };
  harness.tx.creatorFan = {
    findUnique: async () => fanRow,
    updateMany: async () => ({ count: 1 }),
  };
  const crypto = require("node:crypto");
  const scopeHash = crypto.createHash("sha256").update("campaign_claimers_page|fan-1").digest("hex");
  harness.tx.fanObservationToken = {
    findUnique: async ({ where }) => where.token === "campaign-token-1" ? {
      id: 77n, token: "campaign-token-1", jobId: "job-1", deliveryId: null, deviceId: "device-1",
      leaseRevision: 9, purpose: "campaign_claimers_page", scopeHash, observedAt: tokenObservedAt, consumedAt: null,
    } : null,
    deleteMany: async ({ where }) => {
      assert.equal(where.token, "campaign-token-1");
      assert.equal(where.jobId, "job-1");
      assert.equal(where.deviceId, "device-1");
      assert.equal(where.leaseRevision, 9);
      assert.equal(where.purpose, "campaign_claimers_page");
      assert.equal(where.scopeHash, scopeHash);
      tokenDeletes += 1;
      return { count: 1 };
    },
  };
  const causalJob = campaignJob("scan-identity-token", "2026-08-09T12:00:00.000Z");
  causalJob.leaseRevision = 9;
  causalJob.params = { ...causalJob.params, observationTokenVersion: 1, observationReadLeaseVersion: 1 };

  await ingestCampaignChunk({
    db: harness.db, job: causalJob, deviceId: "device-1",
    chunk: {
      kind: "campaign_claimers_page", schemaVersion: 4, sourceValidationVersion: 1, collectorVersion: "campaigns-v7",
      scanRunId: "scan-identity-token", batchKey: "run:scan-identity-token:claimers:1",
      externalCampaignId: "campaign-1", pageNumber: 1, campaignComplete: true, scannerRejected: 0,
      observationToken: "campaign-token-1",
      claimers: [{ id: "claim-1", attributedAt: "2026-07-01T00:00:00.000Z", user: { id: "fan-1", username: "beta", name: "Beta" } }],
    },
  });

  assert.equal(tokenDeletes, 1, "campaign token must be consumed exactly once inside ingest transaction");
  const expectedFrontierHash = require("node:crypto").createHash("sha256").update(JSON.stringify(["fan-1"])).digest("hex");
  const fanSql = rawSql.find((entry) => /INSERT INTO "CreatorFan"/.test(entry.sql));
  assert.ok(fanSql);
  const [fanWrite] = JSON.parse(fanSql.args[0]);
  assert.equal(fanWrite.username, "beta");
  assert.ok(fanWrite.usernameAuthorityVersion.startsWith(`${tokenObservedAt.toISOString()}|`));
  assert.equal(new Date(fanWrite.identityObservedAt).toISOString(), tokenObservedAt.toISOString());
  assert.notEqual(new Date(fanWrite.identityObservedAt).toISOString(), authorityNow.toISOString());
});


test("campaign catch-up frontier stays staged after page 1 and publishes only at proven Campaign boundary", async () => {
  const harness = batchHarness();
  const scanRunId = "scan-frontier-recovery";
  const scanStartedAt = "2026-08-10T10:00:00.000Z";
  const campaignState = {
    id: "campaign-db-1",
    catchupFrontierHash: "f".repeat(64),
    stagedCatchupFrontierHash: null,
    stagedCatchupFrontierRunId: null,
    stagedCatchupFrontierStartedAt: null,
  };
  const writes = [];
  harness.tx.creatorCampaign = {
    findUnique: async () => ({ ...campaignState }),
    update: async ({ where, data }) => {
      assert.deepEqual(where, { id: "campaign-db-1" });
      Object.assign(campaignState, data);
      writes.push({ ...data });
      return { ...campaignState };
    },
  };
  harness.tx.creatorCampaignFan = { findUnique: async () => null, upsert: async () => ({}) };
  const jobForRun = campaignJob(scanRunId, scanStartedAt, "catchup");

  const page1 = await ingestCampaignChunk({
    db: harness.db,
    job: jobForRun,
    deviceId: "device-1",
    chunk: {
      kind: "campaign_claimers_page",
      schemaVersion: 4,
      sourceValidationVersion: 1, collectorVersion: "campaigns-v8",
      scanRunId,
      batchKey: `run:${scanRunId}:campaigns-v8:claimers:page-1`,
      externalCampaignId: "campaign-1",
      pageNumber: 1,
      campaignComplete: false,
      scannerRejected: 0,
      claimers: [],
    },
  });

  const emptyHeadHash = require("node:crypto").createHash("sha256").update(JSON.stringify([])).digest("hex");
  assert.equal(page1.campaignComplete, false);
  assert.equal(campaignState.catchupFrontierHash, "f".repeat(64), "page 1 must not publish canonical recovery frontier");
  assert.equal(campaignState.stagedCatchupFrontierHash, emptyHeadHash);
  assert.deepEqual(frontierFanIds(harness, "campaign-db-1", "STAGED"), []);
  assert.equal(campaignState.stagedCatchupFrontierRunId, scanRunId);
  assert.equal(new Date(campaignState.stagedCatchupFrontierStartedAt).toISOString(), scanStartedAt);

  const page2 = await ingestCampaignChunk({
    db: harness.db,
    job: jobForRun,
    deviceId: "device-1",
    chunk: {
      kind: "campaign_claimers_page",
      schemaVersion: 4,
      sourceValidationVersion: 1, collectorVersion: "campaigns-v8",
      scanRunId,
      batchKey: `run:${scanRunId}:campaigns-v8:claimers:page-2`,
      externalCampaignId: "campaign-1",
      pageNumber: 2,
      campaignComplete: true,
      scannerRejected: 0,
      claimers: [],
    },
  });

  assert.equal(page2.campaignComplete, true);
  assert.equal(campaignState.catchupFrontierHash, emptyHeadHash, "only a proven Campaign boundary may publish the staged frontier");
  assert.deepEqual(frontierFanIds(harness, "campaign-db-1", "CANONICAL"), []);
  assert.equal(campaignState.stagedCatchupFrontierHash, null);
  assert.deepEqual(frontierFanIds(harness, "campaign-db-1", "STAGED"), []);
  assert.equal(campaignState.stagedCatchupFrontierRunId, null);
  assert.equal(campaignState.stagedCatchupFrontierStartedAt, null);
  assert.equal(writes.length, 2);
});


test("campaign staged frontier from an older generation cannot be published by a replacement run", async () => {
  const harness = batchHarness();
  const campaignState = {
    id: "campaign-db-1",
    catchupFrontierHash: "c".repeat(64),
    stagedCatchupFrontierHash: "d".repeat(64),
    stagedCatchupFrontierRunId: "old-run",
    stagedCatchupFrontierStartedAt: new Date("2026-08-10T09:00:00.000Z"),
  };
  let updates = 0;
  harness.tx.creatorCampaign = {
    findUnique: async () => ({ ...campaignState }),
    update: async ({ data }) => { updates += 1; Object.assign(campaignState, data); return { ...campaignState }; },
  };
  harness.tx.creatorCampaignFan = { findUnique: async () => null, upsert: async () => ({}) };

  const replacementRun = "replacement-run";
  const replacementStartedAt = "2026-08-10T10:00:00.000Z";
  const result = await ingestCampaignChunk({
    db: harness.db,
    job: campaignJob(replacementRun, replacementStartedAt, "catchup"),
    deviceId: "device-1",
    chunk: {
      kind: "campaign_claimers_page",
      schemaVersion: 4,
      sourceValidationVersion: 1, collectorVersion: "campaigns-v8",
      scanRunId: replacementRun,
      batchKey: `run:${replacementRun}:campaigns-v8:claimers:page-2`,
      externalCampaignId: "campaign-1",
      pageNumber: 2,
      campaignComplete: true,
      scannerRejected: 0,
      claimers: [],
    },
  });

  assert.equal(result.campaignComplete, true);
  assert.equal(updates, 0, "a replacement generation cannot publish another generation's staged frontier");
  assert.equal(campaignState.catchupFrontierHash, "c".repeat(64));
  assert.equal(campaignState.stagedCatchupFrontierHash, "d".repeat(64));
});

test("campaign deep frontier finds a shifted prior head identity below page 1 and publishes the staged new head", async () => {
  const harness = batchHarness();
  const scanRunId = "scan-deep-frontier";
  const scanStartedAt = "2026-08-11T10:00:00.000Z";
  const stagedHeadIds = ["fan-new-1", "fan-new-2"];
  const stagedHeadHash = require("node:crypto").createHash("sha256").update(JSON.stringify(stagedHeadIds)).digest("hex");
  const campaignState = {
    id: "campaign-db-1",
    catchupFrontierHash: "a".repeat(64),
    catchupFrontierRunId: "scan-prior-complete",
    catchupFrontierStartedAt: new Date("2026-08-01T12:00:00.000Z"),
    stagedCatchupFrontierHash: stagedHeadHash,
    stagedCatchupFrontierRunId: scanRunId,
    stagedCatchupFrontierStartedAt: new Date(scanStartedAt),
  };
  harness.tx.creatorCampaign = {
    findUnique: async () => ({ ...campaignState }),
    update: async ({ data }) => { Object.assign(campaignState, data); return { ...campaignState }; },
  };
  harness.frontierRows.push(
    { campaignId: "campaign-db-1", frontierKind: "CANONICAL", onlyFansUserId: "fan-old-anchor", sourceScanRunId: "scan-prior-complete", sourceScanStartedAt: new Date("2026-08-01T12:00:00.000Z") },
    { campaignId: "campaign-db-1", frontierKind: "CANONICAL", onlyFansUserId: "fan-old-2", sourceScanRunId: "scan-prior-complete", sourceScanStartedAt: new Date("2026-08-01T12:00:00.000Z") },
    ...stagedHeadIds.map((onlyFansUserId) => ({ campaignId: "campaign-db-1", frontierKind: "STAGED", onlyFansUserId, sourceScanRunId: scanRunId, sourceScanStartedAt: new Date(scanStartedAt) })),
  );
  harness.tx.$executeRawUnsafe = async () => 1;
  installCampaignMembershipBulkQuery(harness);
  harness.tx.creatorFan = {
    findMany: async () => [{ id: "fan-db-anchor", onlyFansUserId: "fan-old-anchor", valueCurrent: { valueObservedAt: new Date("2026-08-11T09:30:00.000Z") } }],
  };
  harness.tx.creatorCampaignFan = {
    findUnique: async () => null,
    upsert: async ({ create }) => create,
  };
  harness.tx.creatorCampaignFanRefreshWork = {
    findMany: async () => [],
    createMany: async () => ({ count: 0 }),
  };
  harness.tx.jobInstance = {
    createMany: async () => ({ count: 0 }),
    findUnique: async () => null,
  };

  const result = await ingestCampaignChunk({
    db: harness.db,
    job: campaignJob(scanRunId, scanStartedAt, "catchup"),
    deviceId: "device-1",
    chunk: {
      kind: "campaign_claimers_page",
      schemaVersion: 4,
      sourceValidationVersion: 1, collectorVersion: "campaigns-v9",
      scanRunId,
      batchKey: `run:${scanRunId}:campaigns-v9:claimers:page-2`,
      externalCampaignId: "campaign-1",
      pageNumber: 2,
      sourceHasMore: true,
      campaignComplete: false,
      knownBoundaryReached: false,
      campaignMode: "catchup",
      scannerRejected: 0,
      claimers: [{
        id: "claim-old-anchor",
        userId: "fan-old-anchor",
        username: "anchor",
        createdAt: "2026-08-01T00:00:00.000Z",
        embeddedValue: {
          observedAt: "2026-08-11T09:59:00.000Z",
          totalSpentCents: 100,
          messagesSpentCents: 10,
          subscriptionsSpentCents: 20,
          tipsSpentCents: 30,
          postsSpentCents: 20,
          streamsSpentCents: 20,
        },
      }],
    },
  });

  assert.equal(result.serverDeepBoundaryReached, true);
  assert.equal(result.knownBoundaryReached, true);
  assert.equal(result.campaignComplete, true);
  assert.equal(campaignState.catchupFrontierHash, stagedHeadHash);
  assert.deepEqual(frontierFanIds(harness, "campaign-db-1", "CANONICAL"), stagedHeadIds);
  assert.equal(campaignState.stagedCatchupFrontierHash, null);
  assert.deepEqual(frontierFanIds(harness, "campaign-db-1", "STAGED"), []);
});

test("campaign deep frontier uses exact prior membership when head anchors and claimedAt are unavailable", async () => {
  const harness = batchHarness();
  const scanRunId = "scan-deep-frontier-history";
  const scanStartedAt = "2026-08-14T10:00:00.000Z";
  const stagedHeadIds = ["fan-new-head"];
  const stagedHeadHash = require("node:crypto").createHash("sha256").update(JSON.stringify(stagedHeadIds)).digest("hex");
  const campaignState = {
    id: "campaign-db-history",
    catchupFrontierHash: "a".repeat(64),
    catchupFrontierRunId: "scan-prior-complete",
    catchupFrontierStartedAt: new Date("2026-08-01T12:00:00.000Z"),
    stagedCatchupFrontierHash: stagedHeadHash,
    stagedCatchupFrontierRunId: scanRunId,
    stagedCatchupFrontierStartedAt: new Date(scanStartedAt),
  };
  harness.tx.creatorCampaign = {
    findUnique: async () => ({ ...campaignState }),
    update: async ({ data }) => { Object.assign(campaignState, data); return { ...campaignState }; },
  };
  harness.frontierRows.push(...stagedHeadIds.map((onlyFansUserId) => ({ campaignId: "campaign-db-history", frontierKind: "STAGED", onlyFansUserId, sourceScanRunId: scanRunId, sourceScanStartedAt: new Date(scanStartedAt) })));
  harness.tx.$executeRawUnsafe = async () => 1;
  installCampaignMembershipBulkQuery(harness, { resolve: () => ({ existed: true, historicalBoundary: true }) });
  harness.tx.creatorFan = {
    findMany: async () => [{ id: "fan-db-known", onlyFansUserId: "fan-known", valueCurrent: { valueObservedAt: new Date("2026-08-14T09:00:00.000Z") } }],
  };
  harness.tx.creatorCampaignFan = {
    findUnique: async () => ({
      id: "membership-known",
      sourceScanStartedAt: new Date("2026-08-01T00:00:00.000Z"),
      externalClaimerId: "claim-old",
      attributedAt: null,
    }),
    upsert: async ({ update }) => update,
  };
  harness.tx.creatorCampaignFanRefreshWork = { findMany: async () => [], createMany: async () => ({ count: 0 }) };
  harness.tx.jobInstance = { createMany: async () => ({ count: 0 }), findUnique: async () => null };

  const result = await ingestCampaignChunk({
    db: harness.db,
    job: campaignJob(scanRunId, scanStartedAt, "catchup"),
    deviceId: "device-1",
    chunk: {
      kind: "campaign_claimers_page", schemaVersion: 4, sourceValidationVersion: 1, collectorVersion: "campaigns-v9",
      scanRunId, batchKey: `run:${scanRunId}:campaigns-v9:claimers:history`, externalCampaignId: "campaign-1",
      pageNumber: 7, sourceHasMore: true, campaignComplete: false, knownBoundaryReached: false,
      campaignMode: "catchup", scannerRejected: 0,
      claimers: [{
        id: "claim-known", userId: "fan-known", username: "known",
        embeddedValue: { observedAt: "2026-08-14T09:59:00.000Z", totalSpentCents: 1 },
      }],
    },
  });

  assert.equal(result.serverDeepBoundaryReached, true);
  assert.equal(result.knownBoundaryReached, true);
  assert.equal(result.campaignComplete, true);
  assert.equal(campaignState.catchupFrontierHash, stagedHeadHash);
  assert.deepEqual(frontierFanIds(harness, "campaign-db-history", "CANONICAL"), stagedHeadIds);
});

test("campaign deep frontier refuses membership proof from a partial generation newer than the canonical frontier", async () => {
  const harness = batchHarness();
  const scanRunId = "scan-deep-frontier-partial-membership";
  const scanStartedAt = "2026-08-15T10:00:00.000Z";
  const campaignState = {
    id: "campaign-db-partial-membership",
    catchupFrontierHash: "a".repeat(64),
    catchupFrontierRunId: "scan-canonical-complete",
    catchupFrontierStartedAt: new Date("2026-08-01T12:00:00.000Z"),
    stagedCatchupFrontierHash: "b".repeat(64),
    stagedCatchupFrontierRunId: scanRunId,
    stagedCatchupFrontierStartedAt: new Date(scanStartedAt),
  };
  harness.tx.creatorCampaign = {
    findUnique: async () => ({ ...campaignState }),
    update: async ({ data }) => { Object.assign(campaignState, data); return { ...campaignState }; },
  };
  harness.tx.$executeRawUnsafe = async () => 1;
  installCampaignMembershipBulkQuery(harness, { resolve: () => ({ existed: true, historicalBoundary: false }) });
  harness.tx.creatorFan = {
    findMany: async () => [{ id: "fan-db-partial", onlyFansUserId: "fan-partial", valueCurrent: { valueObservedAt: new Date("2026-08-15T09:00:00.000Z") } }],
  };
  harness.tx.creatorCampaignFan = {
    findUnique: async () => ({
      id: "membership-partial",
      sourceScanStartedAt: new Date("2026-08-10T00:00:00.000Z"),
      externalClaimerId: "claim-partial",
      attributedAt: null,
    }),
    upsert: async ({ update }) => update,
  };
  harness.tx.creatorCampaignFanRefreshWork = { findMany: async () => [], createMany: async () => ({ count: 0 }) };
  harness.tx.jobInstance = { createMany: async () => ({ count: 0 }), findUnique: async () => null };

  const result = await ingestCampaignChunk({
    db: harness.db,
    job: campaignJob(scanRunId, scanStartedAt, "catchup"),
    deviceId: "device-1",
    chunk: {
      kind: "campaign_claimers_page", schemaVersion: 4, sourceValidationVersion: 1, collectorVersion: "campaigns-v9",
      scanRunId, batchKey: `run:${scanRunId}:campaigns-v9:claimers:partial-membership`, externalCampaignId: "campaign-1",
      pageNumber: 8, sourceHasMore: true, campaignComplete: false, knownBoundaryReached: false,
      campaignMode: "catchup", scannerRejected: 0,
      claimers: [{ id: "claim-partial", userId: "fan-partial", username: "partial", embeddedValue: { observedAt: "2026-08-15T09:59:00.000Z", totalSpentCents: 1 } }],
    },
  });

  assert.equal(result.serverDeepBoundaryReached, false);
  assert.equal(result.knownBoundaryReached, false);
  assert.equal(result.campaignComplete, false);
  assert.equal(campaignState.catchupFrontierHash, "a".repeat(64));
});


test("campaigns-v12 ignores historical membership/client boundary hints until provider source exhaustion", async () => {
  const harness = batchHarness();
  const scanRunId = "scan-order-independent-v12";
  const scanStartedAt = "2026-08-16T10:00:00.000Z";
  const stagedHeadIds = ["fan-new-head-v12"];
  const stagedHeadHash = require("node:crypto").createHash("sha256").update(JSON.stringify(stagedHeadIds)).digest("hex");
  const campaignState = {
    id: "campaign-db-order-independent",
    catchupFrontierHash: "a".repeat(64),
    catchupFrontierRunId: "scan-prior-complete",
    catchupFrontierStartedAt: new Date("2026-08-01T12:00:00.000Z"),
    stagedCatchupFrontierHash: stagedHeadHash,
    stagedCatchupFrontierRunId: scanRunId,
    stagedCatchupFrontierStartedAt: new Date(scanStartedAt),
  };
  harness.tx.creatorCampaign = {
    findUnique: async () => ({ ...campaignState }),
    update: async ({ data }) => { Object.assign(campaignState, data); return { ...campaignState }; },
  };
  harness.frontierRows.push(
    { campaignId: campaignState.id, frontierKind: "CANONICAL", onlyFansUserId: "fan-known-v12", sourceScanRunId: "scan-prior-complete", sourceScanStartedAt: new Date("2026-08-01T12:00:00.000Z") },
    ...stagedHeadIds.map((onlyFansUserId) => ({ campaignId: campaignState.id, frontierKind: "STAGED", onlyFansUserId, sourceScanRunId: scanRunId, sourceScanStartedAt: new Date(scanStartedAt) })),
  );
  harness.tx.$executeRawUnsafe = async () => 1;
  installCampaignMembershipBulkQuery(harness, { resolve: () => ({ existed: true, historicalBoundary: true }) });
  harness.tx.creatorFan = {
    findMany: async () => [{ id: "fan-db-v12", onlyFansUserId: "fan-known-v12", valueCurrent: { valueObservedAt: new Date("2026-08-16T09:30:00.000Z") } }],
  };
  harness.tx.creatorCampaignFanRefreshWork = { findMany: async () => [], createMany: async () => ({ count: 0 }) };
  harness.tx.jobInstance = { createMany: async () => ({ count: 0 }), findUnique: async () => null };

  const page = await ingestCampaignChunk({
    db: harness.db,
    job: campaignJob(scanRunId, scanStartedAt, "catchup"),
    deviceId: "device-1",
    chunk: {
      kind: "campaign_claimers_page", schemaVersion: 4, sourceValidationVersion: 1, collectorVersion: "campaigns-v12",
      scanRunId, batchKey: `run:${scanRunId}:campaigns-v12:claimers:page-2`, externalCampaignId: "campaign-1",
      pageNumber: 2, sourceHasMore: true, campaignComplete: true, knownBoundaryReached: true,
      campaignMode: "catchup", scannerRejected: 0,
      claimers: [{ id: "claim-known-v12", userId: "fan-known-v12", username: "known-v12", embeddedValue: { observedAt: "2026-08-16T09:59:00.000Z", totalSpentCents: 1 } }],
    },
  });

  assert.equal(page.serverDeepBoundaryReached, false, "current collector must not use historical membership as completion authority");
  assert.equal(page.knownBoundaryReached, false, "client boundary hints are non-authoritative in v12");
  assert.equal(page.campaignComplete, false, "sourceHasMore=true must keep current Campaign incomplete");
  assert.equal(campaignState.catchupFrontierHash, "a".repeat(64));
  assert.equal(campaignState.stagedCatchupFrontierHash, stagedHeadHash);

  const terminal = await ingestCampaignChunk({
    db: harness.db,
    job: campaignJob(scanRunId, scanStartedAt, "catchup"),
    deviceId: "device-1",
    chunk: {
      kind: "campaign_claimers_page", schemaVersion: 4, sourceValidationVersion: 1, collectorVersion: "campaigns-v12",
      scanRunId, batchKey: `run:${scanRunId}:campaigns-v12:claimers:page-3`, externalCampaignId: "campaign-1",
      pageNumber: 3, sourceHasMore: false, campaignComplete: true, knownBoundaryReached: false,
      campaignMode: "catchup", scannerRejected: 0, claimers: [],
    },
  });

  assert.equal(terminal.campaignComplete, true);
  assert.equal(terminal.knownBoundaryReached, false);
  assert.equal(campaignState.catchupFrontierHash, stagedHeadHash, "staged frontier may publish only after source exhaustion in v12");
  assert.equal(campaignState.stagedCatchupFrontierHash, null);
  assert.deepEqual(frontierFanIds(harness, campaignState.id, "CANONICAL"), stagedHeadIds);
  assert.deepEqual(frontierFanIds(harness, campaignState.id, "STAGED"), []);
});

test("campaign claimer causal job fails closed when exact token is missing", async () => {
  const harness = batchHarness();
  harness.tx.creatorCampaign = { findUnique: async () => ({ id: "campaign-db-1" }) };
  harness.tx.creatorCampaignFan = { findUnique: async () => null, upsert: async () => ({}) };
  const causalJob = campaignJob("scan-token-required");
  causalJob.leaseRevision = 4;
  causalJob.params = { ...causalJob.params, observationTokenVersion: 1, observationReadLeaseVersion: 1 };
  await assert.rejects(() => ingestCampaignChunk({
    db: harness.db, job: causalJob, deviceId: "device-1",
    chunk: {
      kind: "campaign_claimers_page", schemaVersion: 4, sourceValidationVersion: 1, collectorVersion: "campaigns-v7",
      scanRunId: "scan-token-required", batchKey: "run:scan-token-required:claimers:1",
      externalCampaignId: "campaign-1", campaignComplete: true, scannerRejected: 0,
      claimers: [{ id: "claim-1", user: { id: "fan-1", username: "beta" } }],
    },
  }), /CAMPAIGN_CLAIMER_OBSERVATION_TOKEN_REQUIRED/);
});

test("campaign fan attribution keeps the earliest confirmed attribution date", async () => {
  const harness = batchHarness();
  const membershipQueries = [];
  installCampaignMembershipBulkQuery(harness, { queries: membershipQueries, resolve: () => ({ existed: true }) });
  harness.tx.creatorCampaign = { findUnique: async () => ({ id: "campaign-db-1" }) };
  harness.tx.creatorFan = {
    findUnique: async () => ({ id: "fan-db-1", lastSeenAt: new Date("2026-07-01T00:00:00.000Z") }),
    updateMany: async () => ({ count: 1 }),
  };
  await ingestCampaignChunk({
    db: harness.db, job: campaignJob("scan-earliest"),
    chunk: {
      kind: "campaign_claimers_page", schemaVersion: 4, sourceValidationVersion: 1, collectorVersion: "campaigns-v6",
      scanRunId: "scan-earliest", scanStartedAt: "2026-08-06T11:00:00.000Z", observedAt: "2026-08-06T12:00:00.000Z",
      batchKey: "run:scan-earliest:claimers:1", externalCampaignId: "campaign-1", campaignComplete: true, scannerRejected: 0,
      claimers: [{ user: { id: "fan-1" }, id: "claim-new", attributedAt: "2026-08-01T00:00:00.000Z" }],
    },
  });
  assert.equal(membershipQueries.length, 1);
  assert.equal(JSON.parse(membershipQueries[0].args[0])[0].attributedAt, "2026-08-01T00:00:00.000Z");
  assert.match(membershipQueries[0].sql, /LEAST\("CreatorCampaignFan"\."attributedAt", EXCLUDED\."attributedAt"\)/);
});

test("campaign fan attribution is historical and is never pruned by a later empty page", async () => {
  const run = async (scannerRejected) => {
    const harness = batchHarness();
    let pruneCalls = 0;
    harness.tx.creatorCampaign = { findUnique: async () => ({ id: "campaign-db-1" }) };
    harness.tx.creatorCampaignFan = {
      findUnique: async () => null,
      upsert: async () => ({}),
      deleteMany: async () => { pruneCalls += 1; return { count: 3 }; },
    };
    harness.tx.creatorFan = { findUnique: async () => null, create: async () => ({ id: "fan-db-1" }), updateMany: async () => ({ count: 1 }) };
    const result = await ingestCampaignChunk({
      db: harness.db,
      job: campaignJob("scan-history"),
      chunk: {
        kind: "campaign_claimers_page",
        schemaVersion: 4,
        sourceValidationVersion: 1, collectorVersion: "campaigns-v6",
        scanRunId: "scan-history",
        scanStartedAt: "2026-08-06T11:00:00.000Z",
        observedAt: "2026-08-06T12:00:00.000Z",
        batchKey: `run:scan-history:claimers:${scannerRejected}`,
        externalCampaignId: "campaign-1",
        campaignComplete: true,
        scannerRejected,
        claimers: [],
      },
    });
    return { result, pruneCalls };
  };
  assert.equal((await run(0)).pruneCalls, 0);
  assert.equal((await run(1)).pruneCalls, 0);
});


test("campaign fan value current snapshot stores fresh OF subscriber totals and preserves cents exactly", async () => {
  let upsertData = null;
  const rawSql = [];
  const authorityNow = new Date("2026-08-08T18:02:30.000Z");
  const db = {
    $executeRawUnsafe: async (sql, ...args) => {
      rawSql.push({ sql: String(sql), args });
      if (/INSERT INTO "CreatorFanValueCurrent"/.test(String(sql))) {
        const rows = JSON.parse(args[0]);
        const row = rows[0];
        upsertData = { platformReportedTotalSpendCents: BigInt(row.platformReportedTotalSpendCents), messagesSpentCents: BigInt(row.messagesSpentCents), tipsSpentCents: BigInt(row.tipsSpentCents), source: row.source, valueObservedAt: new Date(row.valueObservedAt) };
      }
      return 1;
    },
    $queryRawUnsafe: async () => [{ authorityNow }],
    creatorCampaignCollectionState: {
      findUnique: async () => null,
      upsert: async ({ create }) => ({ id: "campaign-state-fan-value", ...create }),
    },
    analyticsIngestBatch: {
      findUnique: async () => null,
      create: async ({ data }) => ({ id: "fan-value-batch", status: "RECEIVED", ...data }),
      update: async ({ data }) => data,
    },
    creatorCampaignFan: {
      findMany: async ({ where }) => where.fan.onlyFansUserId.in.map((onlyFansUserId) => ({ fan: { onlyFansUserId } })),
    },
    creatorFan: {
      findUnique: async () => ({ id: "fan-db-1" }),
      updateMany: async () => ({ count: 1 }),
    },
    creatorFanValueCurrent: {
      findUnique: async () => null,
      create: async ({ data }) => { upsertData = data; return data; },
      updateMany: async () => ({ count: 1 }),
    },
  };
  const result = await ingestCampaignFanValueChunk({
    db: commitDatabaseFixture(db), job: campaignJob("fan-value-run", "2026-08-08T18:00:00.000Z"), deviceId: "device-1",
    chunk: {
      kind: "campaign_fan_value",
      schemaVersion: 4,
      sourceValidationVersion: 1, collectorVersion: "campaigns-v6",
      scanRunId: "fan-value-run",
      scanStartedAt: "2026-08-08T18:00:00.000Z",
      observedAt: "2026-08-08T18:01:00.000Z",
      batchKey: "run:fan-value-run:fan-value:abc",
      fanOnlyFansUserId: "211347786",
      available: true,
      username: "u211347786",
      displayName: "Benjamin",
      totalNetCents: 187920,
      messagesNetCents: 118480,
      subscriptionsNetCents: 0,
      tipsNetCents: 69440,
      postsNetCents: 0,
      streamsNetCents: 0,
      lastActivityAt: "2025-05-16T16:01:25.000Z",
    },
  });
  assert.equal(result.available, true);
  assert.equal(upsertData.platformReportedTotalSpendCents, 187920n);
  assert.equal(upsertData.messagesSpentCents, 118480n);
  assert.equal(upsertData.tipsSpentCents, 69440n);
  assert.equal(upsertData.source, "CAMPAIGN_CLAIMER");
  assert.equal(upsertData.valueObservedAt.toISOString(), authorityNow.toISOString());
  assert.notEqual(upsertData.valueObservedAt.toISOString(), "2026-08-08T18:01:00.000Z", "Desktop observedAt is provenance only");
});


test("campaign fan value batch applies 20 current snapshots with constant bounded lock topology", async () => {
  const rawSql = [];
  const db = {
    $executeRawUnsafe: async (sql, ...args) => { rawSql.push({ sql: String(sql), args }); return 1; },
    creatorCampaignCollectionState: {
      findUnique: async () => null,
      upsert: async ({ create }) => ({ id: "campaign-state-batch", ...create }),
    },
    analyticsIngestBatch: {
      findUnique: async () => null,
      create: async ({ data }) => ({ id: "fan-value-batch", status: "RECEIVED", ...data }),
      update: async ({ data }) => data,
    },
    creatorCampaignFan: {
      findMany: async ({ where }) => where.fan.onlyFansUserId.in.map((onlyFansUserId) => ({ fan: { onlyFansUserId } })),
    },
    creatorFan: {
      findUnique: async ({ where }) => ({ id: `fan-${where.creatorId_onlyFansUserId.onlyFansUserId}` }),
      updateMany: async () => ({ count: 1 }),
    },
    creatorFanValueCurrent: {
      findUnique: async () => null,
      findMany: async () => [],
      updateMany: async () => ({ count: 1 }),
    },
  };
  const result = await ingestCampaignFanValuesBatchChunk({
    db: commitDatabaseFixture(db), job: campaignJob("batch-run", "2026-08-08T18:00:00.000Z"), deviceId: "device-1",
    chunk: {
      kind: "campaign_fan_values_batch",
      schemaVersion: 4, sourceValidationVersion: 1, collectorVersion: "campaigns-v6",
      scanRunId: "batch-run", scanStartedAt: "2026-08-08T18:00:00.000Z", observedAt: "2026-08-08T18:01:00.000Z",
      batchKey: "run:batch-run:fan-values:abc",
      values: Array.from({ length: 20 }, (_, index) => ({
        fanOnlyFansUserId: String(index + 1), available: true, observedAt: "2026-08-08T18:01:00.000Z",
        totalNetCents: 100 + index, messagesNetCents: 0, subscriptionsNetCents: 0, tipsNetCents: 0, postsNetCents: 0, streamsNetCents: 0,
      })),
    },
  });
  assert.equal(result.received, 20);
  assert.equal(result.available, 20);
  const lockSql = rawSql.filter((entry) => /pg_advisory_xact_lock/.test(entry.sql));
  assert.equal(lockSql.length, 2, "one transaction-wide Campaign lock + one canonical FanData lock");
  const valueSql = rawSql.filter((entry) => /INSERT INTO "CreatorFanValueCurrent"/.test(entry.sql));
  assert.equal(valueSql.length, 1, "the entire fan-value batch must use one bounded value upsert statement");
  const valueRows = JSON.parse(valueSql[0].args[0]);
  assert.equal(valueRows.length, 20);
  const valueByFan = new Map(valueRows.map((row) => [row.onlyFansUserId, row.platformReportedTotalSpendCents]));
  assert.equal(valueByFan.get("1"), "100");
  assert.equal(valueByFan.get("20"), "119");
});


test("campaign fan value source is server-assigned and fan scope is proven by current claimer evidence", async () => {
  const authorityNow = new Date("2026-08-08T18:02:30.000Z");
  const sources = [];
  const allowedFanId = "211347786";
  const db = {
    $executeRawUnsafe: async (sql, ...args) => {
      if (/INSERT INTO "CreatorFanValueCurrent"/.test(String(sql)) && args[0]) {
        for (const row of JSON.parse(args[0])) sources.push(row.source);
      }
      return 1;
    },
    $queryRawUnsafe: async () => [{ authorityNow }],
    creatorCampaignCollectionState: {
      findUnique: async () => null,
      upsert: async ({ create }) => ({ id: "campaign-state-scope", ...create }),
    },
    analyticsIngestBatch: {
      findUnique: async () => null,
      create: async ({ data }) => ({ id: "fan-value-batch", status: "RECEIVED", ...data }),
      update: async ({ data }) => data,
    },
    creatorCampaignFan: {
      findMany: async ({ where }) => {
        const requested = where.fan.onlyFansUserId.in;
        return requested.includes(allowedFanId) ? [{ fan: { onlyFansUserId: allowedFanId } }] : [];
      },
    },
    creatorFan: {
      findUnique: async ({ where }) => ({ id: `fan-${where.creatorId_onlyFansUserId.onlyFansUserId}` }),
      updateMany: async ({ data }) => { if (data.identitySource) sources.push(data.identitySource); return { count: 1 }; },
    },
    creatorFanValueCurrent: {
      findUnique: async () => null,
      create: async ({ data }) => { sources.push(data.source); return data; },
      updateMany: async () => ({ count: 1 }),
    },
  };
  const baseChunk = {
    kind: "campaign_fan_value",
    schemaVersion: 4,
    sourceValidationVersion: 1, collectorVersion: "campaigns-v6",
    scanRunId: "scope-run",
    scanStartedAt: "2026-08-08T18:00:00.000Z",
    observedAt: "2026-08-08T18:01:00.000Z",
    batchKey: "run:scope-run:fan-value:abc",
    fanOnlyFansUserId: allowedFanId,
    available: true,
    totalNetCents: 100,
    messagesNetCents: 0,
    subscriptionsNetCents: 0,
    tipsNetCents: 0,
    postsNetCents: 0,
    streamsNetCents: 0,
    identitySource: "AUTOMATION_WRITE_RESULT",
    valueSource: "AUTOMATION_WRITE_RESULT",
    source: "AUTOMATION_WRITE_RESULT",
  };
  const scopedJob = { ...campaignJob("scope-run", "2026-08-08T18:00:00.000Z"), id: "job-scope" };
  const accepted = await ingestCampaignFanValueChunk({ db: commitDatabaseFixture(db), job: scopedJob, deviceId: "device-1", chunk: baseChunk });
  assert.equal(accepted.available, true);
  assert.ok(sources.length >= 1);
  assert.ok(sources.every((source) => source === "CAMPAIGN_CLAIMER"), `unexpected source classes: ${sources.join(",")}`);

  await assert.rejects(
    ingestCampaignFanValueChunk({
      db: commitDatabaseFixture(db),
      job: scopedJob,
      deviceId: "device-1",
      chunk: { ...baseChunk, fanOnlyFansUserId: "999999", batchKey: "run:scope-run:fan-value:wrong" },
    }),
    (error) => error?.code === "CAMPAIGN_FAN_VALUE_SCOPE_MISMATCH",
  );
});

test("message-day sync records the reporting device and never closes the current UTC day", async () => {
  const harness = batchHarness();
  const upserts = [];
  harness.tx.creatorMessagesDaily = {
    findUnique: async () => null,
    upsert: async (args) => { upserts.push(args); return args.create; },
  };
  const result = await upsertMessagesDaily({
    db: harness.db,
    agencyId: "agency-1",
    creatorId: "creator-1",
    sourceDeviceId: "device-1",
    localCoverage: { complete: true, knownDialogs: 2, incompleteDialogs: 0, messagesIndexed: 12, oldestMessageAt: "2026-08-01T00:00:00.000Z", newestMessageAt: "2026-08-06T17:00:00.000Z" },
    syncId: "6b9704f5-f5dc-42bd-976c-8f7c1873652f",
    observedAt: "2026-08-06T18:00:00.000Z",
    rows: [
      { date: "2026-08-05", sourceTimezone: "UTC", incomingMessages: 1, outgoingMessages: 2, totalMessages: 3, uniqueDialogs: 1, uniqueIncomingFans: 1, uniqueOutgoingFans: 1 },
      { date: "2026-08-06", sourceTimezone: "UTC", incomingMessages: 4, outgoingMessages: 5, totalMessages: 9, uniqueDialogs: 2, uniqueIncomingFans: 2, uniqueOutgoingFans: 2 },
    ],
  });
  assert.equal(result.accepted, 2);
  assert.equal(upserts[0].create.sourceDeviceId, "device-1");
  assert.deepEqual(harness.coverage.map((entry) => entry.create.status), ["COMPLETE", "PARTIAL"]);
  assert.equal(harness.coverage[1].create.lastErrorCode, "MESSAGES_DAY_IN_PROGRESS");
});




test("message-day sync never invokes the retired best-effort cache writer", async () => {
  const harness = batchHarness();
  harness.tx.creatorMessagesDaily = {
    findUnique: async () => null,
    upsert: async (args) => args.create,
  };
  harness.db.creatorDailyMetrics = { upsert: async () => { throw new Error("cache write should not be reached"); } };
  harness.db.$queryRawUnsafe = async () => { throw new Error("simulated cache SQL failure"); };
  const originalWarn = console.warn;
  const warnings = [];
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const result = await upsertMessagesDaily({
      db: harness.db, agencyId: "agency-1", creatorId: "creator-1", sourceDeviceId: "device-1",
      localCoverage: { complete: true, knownDialogs: 1, incompleteDialogs: 0, messagesIndexed: 3, oldestMessageAt: "2026-08-05T00:00:00.000Z", newestMessageAt: "2026-08-05T12:00:00.000Z" },
      syncId: "11a15e3c-0e71-467b-85f3-4da2112fc6f4", observedAt: "2026-08-06T18:00:00.000Z",
      rows: [{ date: "2026-08-05", sourceTimezone: "UTC", incomingMessages: 1, outgoingMessages: 2, totalMessages: 3, uniqueDialogs: 1, uniqueIncomingFans: 1, uniqueOutgoingFans: 1 }],
    });
    assert.equal(result.accepted, 1);
    assert.equal(harness.updated.at(-1).status, "COMMITTED");
    assert.equal(warnings.length, 0);
  } finally {
    console.warn = originalWarn;
  }
});

test("message-day sync keeps every day partial while local history is incomplete", async () => {
  const harness = batchHarness();
  harness.tx.creatorMessagesDaily = {
    findUnique: async () => null,
    upsert: async (args) => args.create,
  };
  const result = await upsertMessagesDaily({
    db: harness.db, agencyId: "agency-1", creatorId: "creator-1", sourceDeviceId: "device-1",
    localCoverage: { complete: false, knownDialogs: 3, incompleteDialogs: 1, messagesIndexed: 9, oldestMessageAt: "2026-08-01T00:00:00.000Z", newestMessageAt: "2026-08-06T17:00:00.000Z" },
    syncId: "2e8d315e-2ea0-44ad-965d-f350643786ac", observedAt: "2026-08-06T18:00:00.000Z",
    rows: [{ date: "2026-08-05", sourceTimezone: "UTC", incomingMessages: 1, outgoingMessages: 1, totalMessages: 2, uniqueDialogs: 1, uniqueIncomingFans: 1, uniqueOutgoingFans: 1 }],
  });
  assert.equal(result.localCoverageComplete, false);
  assert.equal(harness.coverage[0].create.status, "PARTIAL");
  assert.equal(harness.coverage[0].create.lastErrorCode, "LOCAL_MESSAGE_HISTORY_INCOMPLETE");
});

test("ledger overview preserves nullable earnings categories and counts only complete coverage days", async () => {
  const date = new Date("2026-08-05T00:00:00.000Z");
  const db = {
    creatorEarningsDaily: { findMany: async () => [{ date, totalCents: 1000, subscriptionsCents: null, messagesCents: null, tipsCents: null, postsCents: null, streamsCents: null, referralsCents: null }] },
    creatorMessagesDaily: { findMany: async () => [{ date, incomingMessages: 2, outgoingMessages: 3, totalMessages: 5, uniqueDialogs: 2, uniqueIncomingFans: 1, uniqueOutgoingFans: 2 }] },
    creatorPostLike: { groupBy: async () => [{ onlyFansPostId: "post-1", _count: { _all: 4 } }], count: async () => 4 },
    creatorPostComment: { groupBy: async () => [{ onlyFansPostId: "post-1", _count: { _all: 2 } }], count: async () => 2 },
    creatorSale: { aggregate: async () => ({ _sum: { amountCents: 700 }, _count: { _all: 1 } }) },
    creatorTip: { aggregate: async () => ({ _sum: { amountCents: 300 }, _count: { _all: 1 } }) },
    creatorSubscriptionEvent: { groupBy: async () => [] },
    creatorCampaign: { findMany: async () => [{ id: "campaign-1", name: "A", isActive: true, collectedAt: date, _count: { fans: 2 } }] },
    creatorCampaignFan: { groupBy: async () => [{ campaignId: "campaign-1", _count: { _all: 1 } }] },
    creatorNotificationSyncState: {
      findUnique: async () => ({
        status: "COMPLETE", mode: "full", pagesScanned: 100, eventsAccepted: 1000, eventsRejected: 0, ignoredEvents: 0,
        fullBackfillCompletedAt: new Date("2026-08-06T11:00:00.000Z"),
        fullBackfillVerifiedAt: new Date("2026-08-06T11:05:00.000Z"),
        oldestOccurredAt: new Date("2026-02-05T08:00:00.000Z"),
        newestOccurredAt: new Date("2026-08-05T22:00:00.000Z"),
        lastCatchupCompletedAt: new Date("2026-08-06T10:00:00.000Z"),
        lastCatchupVerifiedAt: new Date("2026-08-06T10:00:30.000Z"),
        retryAfterAt: new Date("2026-08-06T12:30:00.000Z"),
        lastSocketEventAt: new Date("2026-08-06T11:30:00.000Z"),
        lastErrorCode: null, lastErrorMessage: null,
      }),
    },
    analyticsScanProof: {
      findUnique: async () => options.existingScanProof || null,
      create: async ({ data }) => {
        const row = { id: `proof-${scanProofs.length + 1}`, ...data };
        scanProofs.push(row);
        return row;
      },
      update: async ({ where, data }) => {
        const row = { ...(options.existingScanProof || {}), id: where.id, ...data };
        scanProofUpdates.push(row);
        return row;
      },
    },
    analyticsCoverage: {
      findMany: async ({ where }) => where?.dataType === "EARNINGS"
        ? [{ dataType: "EARNINGS", coverageDate: date, status: "COMPLETE", lastVerifiedAt: new Date("2026-08-06T11:55:00.000Z"), retryAfterAt: null, scanProofId: "proof-1", scanProof: { status: "COMMITTED", proofVersion: 2 } }]
        : [{ dataType: "EARNINGS", coverageDate: date, status: "COMPLETE" }],
      count: async ({ where }) => !where.dataType ? 1 : where.dataType === "EARNINGS" && where.status === "COMPLETE" ? 1 : 0,
    },
    $queryRaw: async () => [{ campaignId: "campaign-1", totalRevenueCents: 1000n, salesRevenueCents: 700n, tipsRevenueCents: 300n, subscriptionRevenueCents: 0n, transactionsCount: 2n }],
  };
  db.$queryRawUnsafe = async (sql) => {
    if (sql.includes('CreatorAnalyticsPublicationState')) return [{ initialized: true, pending: { all: false, activity: false, financial: false }, days: [{ date: '2026-08-06', values: { likes: 4, comments: 2 } }] }];
    if (sql.includes('clock_timestamp')) return [{ authorityNow: new Date("2026-08-06T12:00:00Z") }];
    if (sql.includes('published_earnings_days_v1')) {
      const rows = await db.creatorEarningsDaily.findMany();
      const coverage = await db.analyticsCoverage.findMany({ where: { dataType: "EARNINGS" } });
      return rows.map(row => ({ ...row, id: row.id || "fixture-day", stateDate: row.date, scanProofId: coverage[0]?.scanProofId,
        coverageStatus: coverage[0]?.status, coverageVerifiedAt: coverage[0]?.lastVerifiedAt,
        coverageRetryAfterAt: coverage[0]?.retryAfterAt, coverageErrorCode: coverage[0]?.lastErrorCode }));
    }
    return db.$queryRaw();
  };
  const result = await readCreatorLedgerOverview({ db: commitDatabaseFixture(db), creatorId: "creator-1", rangeKey: "7d", now: new Date("2026-08-06T12:00:00.000Z") });
  assert.equal(result.totals.totalCents, null, "partial range is not an official total");
  assert.equal(result.daily.earnings[0].totalCents, 1000);
  assert.equal(result.totals.subscriptionsCents, null);
  assert.equal(result.verification.earningsDays, 1);
  assert.equal(result.verification.officialEarnings, false);
  assert.equal(result.verification.messageDays, 0);
  assert.equal(result.totals.likesCount, 4);
  assert.equal(result.totals.commentsCount, 2);
  assert.equal(result.coveragePagination.total, 1);
  assert.equal(result.coveragePagination.hasMore, false);
  assert.equal(result.campaigns, undefined, "Campaign read authority is the shared repository, separate from the earnings ledger");
  assert.equal(result.notificationSync.lastCatchupVerifiedAt.toISOString(), "2026-08-06T10:00:30.000Z");
  assert.equal(result.notificationSync.retryAfterAt.toISOString(), "2026-08-06T12:30:00.000Z");
  assert.equal(result.availability.activityFromAt.toISOString(), "2026-02-05T08:00:00.000Z");
  assert.equal(result.availability.activityToAt.toISOString(), "2026-08-06T11:30:00.000Z");
  assert.equal(result.availability.activityAvailableDays, 183);
});

test("creator analytics availability cannot be extended by a future-poisoned notification clock", () => {
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "creator-analytics-ledger-service.js"), "utf8");
  const start = source.indexOf("const endCandidates = [");
  assert.ok(start >= 0);
  const block = source.slice(start, start + 600);
  assert.match(block, /trustedCollectionTimestamp\(value, now\)/);
  assert.doesNotMatch(block, /\.map\(\(value\) => new Date\(value\)\)/);
});


test("current overview ledger mode does not read dormant server message authority", async () => {
  let dailyMetricSelect = null;
  const db = {
    creatorEarningsDaily: { findMany: async () => [] },
    creatorMessagesDaily: { findMany: async () => { throw new Error("DORMANT_MESSAGES_MUST_NOT_BE_READ"); } },
    creatorPostLike: { groupBy: async () => [], count: async () => 0 },
    creatorPostComment: { groupBy: async () => [], count: async () => 0 },
    creatorSale: { aggregate: async () => ({ _sum: { amountCents: null }, _count: { _all: 0 } }) },
    creatorTip: { aggregate: async () => ({ _sum: { amountCents: null }, _count: { _all: 0 } }) },
    creatorSubscriptionEvent: { groupBy: async () => [] },
    creatorCampaign: { findMany: async () => [] },
    creatorCampaignFan: { groupBy: async () => [] },
    creatorNotificationSyncState: { findUnique: async () => null },
    creatorDailyMetrics: { findMany: async (args) => { dailyMetricSelect = args.select || null; return []; } },
    creatorPaidSubscription: { aggregate: async () => ({ _sum: { amountCents: null }, _count: { _all: 0 } }) },
    creatorSubscriptionState: { groupBy: async () => [] },
    creatorLocalMessageCoverage: { findMany: async () => { throw new Error("DORMANT_MESSAGE_COVERAGE_MUST_NOT_BE_READ"); } },
    analyticsCoverage: {
      findMany: async ({ where }) => {
        if (where?.dataType === "EARNINGS") return [];
        throw new Error("CURRENT_OVERVIEW_MUST_NOT_READ_GENERIC_COVERAGE_PAGE");
      },
      count: async ({ where }) => {
        if (where.dataType === "MESSAGES_DAILY") throw new Error("DORMANT_MESSAGE_COVERAGE_MUST_NOT_BE_COUNTED");
        return 0;
      },
    },
    $queryRaw: async () => [],
  };
  db.$queryRawUnsafe = async (sql) => {
    if (sql.includes('CreatorAnalyticsPublicationState')) return [{ initialized: true, pending: { all: false, activity: false, financial: false }, days: [{ date: '2026-08-06', values: { likes: 4, comments: 2 } }] }];
    if (sql.includes('clock_timestamp')) return [{ authorityNow: new Date("2026-08-06T12:00:00Z") }];
    if (sql.includes('published_earnings_days_v1')) {
      const rows = await db.creatorEarningsDaily.findMany();
      const coverage = await db.analyticsCoverage.findMany({ where: { dataType: "EARNINGS" } });
      return rows.map(row => ({ ...row, id: row.id || "fixture-day", stateDate: row.date, scanProofId: coverage[0]?.scanProofId,
        coverageStatus: coverage[0]?.status, coverageVerifiedAt: coverage[0]?.lastVerifiedAt,
        coverageRetryAfterAt: coverage[0]?.retryAfterAt, coverageErrorCode: coverage[0]?.lastErrorCode }));
    }
    return db.$queryRaw();
  };
  const result = await readCreatorLedgerOverview({
    db: commitDatabaseFixture(db),
    creatorId: "creator-1",
    rangeKey: "7d",
    now: new Date("2026-08-06T12:00:00.000Z"),
    includeMessages: false,
    includeCoveragePage: false,
  });
  assert.equal(result.verification.officialMessages, false);
  assert.deepEqual(result.daily.messages, []);
  assert.deepEqual(result.localMessageCoverage, []);
  assert.deepEqual(result.coverage, []);
  assert.equal(result.coveragePagination.total, 0);
  assert.equal(dailyMetricSelect, null, "retired cache is never queried");
  assert.equal(result.factPublication.ready, true);
});



test("today earnings are official only when the row and in-progress proof both exist", async () => {
  const date = new Date("2026-08-06T00:00:00.000Z");
  const db = {
    creatorEarningsDaily: { findMany: async () => [{ date, totalCents: 500, subscriptionsCents: null, messagesCents: null, tipsCents: null, postsCents: null, streamsCents: null, referralsCents: null }] },
    creatorMessagesDaily: { findMany: async () => [] },
    creatorPostLike: { groupBy: async () => [], count: async () => 0 }, creatorPostComment: { groupBy: async () => [], count: async () => 0 },
    creatorSale: { aggregate: async () => ({ _sum: { amountCents: null }, _count: { _all: 0 } }) },
    creatorTip: { aggregate: async () => ({ _sum: { amountCents: null }, _count: { _all: 0 } }) },
    creatorSubscriptionEvent: { groupBy: async () => [] }, creatorCampaign: { findMany: async () => [] },
    creatorCampaignFan: { groupBy: async () => [] },
    analyticsScanProof: {
      findUnique: async () => options.existingScanProof || null,
      create: async ({ data }) => {
        const row = { id: `proof-${scanProofs.length + 1}`, ...data };
        scanProofs.push(row);
        return row;
      },
      update: async ({ where, data }) => {
        const row = { ...(options.existingScanProof || {}), id: where.id, ...data };
        scanProofUpdates.push(row);
        return row;
      },
    },
    analyticsCoverage: {
      findMany: async ({ where }) => where?.dataType === "EARNINGS"
        ? [{ dataType: "EARNINGS", coverageDate: date, sourceTimezone: "UTC", status: "PARTIAL", lastErrorCode: "EARNINGS_DAY_IN_PROGRESS", lastVerifiedAt: new Date("2026-08-06T11:55:00.000Z"), retryAfterAt: null, scanProofId: "proof-current", scanProof: { status: "COMMITTED", proofVersion: 2 } }]
        : [],
      count: async ({ where }) => !where.dataType ? 1 : where.dataType === "EARNINGS" && where.status === "PARTIAL" ? 1 : 0,
    },
    $queryRaw: async () => [],
  };
  db.$queryRawUnsafe = async (sql) => {
    if (sql.includes('CreatorAnalyticsPublicationState')) return [{ initialized: true, pending: { all: false, activity: false, financial: false }, days: [{ date: '2026-08-06', values: { likes: 4, comments: 2 } }] }];
    if (sql.includes('clock_timestamp')) return [{ authorityNow: new Date("2026-08-06T12:00:00Z") }];
    if (sql.includes('published_earnings_days_v1')) {
      const rows = await db.creatorEarningsDaily.findMany();
      const coverage = await db.analyticsCoverage.findMany({ where: { dataType: "EARNINGS" } });
      return rows.map(row => ({ ...row, id: row.id || "fixture-day", stateDate: row.date, scanProofId: coverage[0]?.scanProofId,
        coverageStatus: coverage[0]?.status, coverageVerifiedAt: coverage[0]?.lastVerifiedAt,
        coverageRetryAfterAt: coverage[0]?.retryAfterAt, coverageErrorCode: coverage[0]?.lastErrorCode }));
    }
    return db.$queryRaw();
  };
  const result = await readCreatorLedgerOverview({ db: commitDatabaseFixture(db), creatorId: "creator-1", rangeKey: "24h", now: new Date("2026-08-06T12:00:00.000Z") });
  assert.equal(result.verification.officialEarnings, true);
  assert.equal(result.verification.earningsDays, 1);
  assert.equal(result.totals.totalCents, 500);
});

test("campaign fan reader scopes the campaign to the creator and pages concrete fan identities", async () => {
  const queries=[];
  const db = {
    creatorFinancialCollectionState:{findUnique:async()=>null},
    creatorCampaignCollectionState:{findUnique:async()=>null},
    $queryRawUnsafe: async (sql,...args) => {
      queries.push({sql,args});
      if(sql.includes('FROM unnest($3::text[]) f(id)')) {
        assert.deepEqual(args,['agency-1','creator-1',['123']]);
        assert.match(sql,/FROM "CreatorFanRefreshDemand"/);
        assert.match(sql,/"activeRefreshRevision"=d\."requestedRevision"/);
        return [];
      }
      if(sql.includes('FROM jsonb_to_recordset($3::jsonb) AS w')) {
        assert.deepEqual(args.slice(0,2),['agency-1','creator-1']);
        assert.deepEqual(JSON.parse(args[2]).map(row=>row.fanId),['123']);
        assert.match(sql,/FROM "FanPointReceipt"/);
        assert.match(sql,/r\."demandKey"=w\."demandKey"/);
        return [];
      }
      if(sql.includes('FROM "CreatorFanRefreshDemand"') && sql.includes('AS queued'))return [{queued:false,failed:false}];
      if(sql.includes('clock_timestamp'))return [{authorityNow:new Date('2026-08-08')}];
      if(sql.includes('FROM "CampaignProjectionPolicy"'))return [{completedAt:new Date('2026-08-08'),generation:1,activeGeneration:1,empty:false,valueFreshnessMs:require('./analytics-freshness-policy').CAMPAIGN_FAN_VALUE_FRESHNESS_MS,pending:false,expired:false}];
      if(sql.includes('FROM "CreatorCampaignFan" m'))return [{id:'link-1',fanId:'fan-1'},{id:'link-2',fanId:'fan-2'}];
      if(sql.includes('FROM "CampaignReadMetric"'))return [];
      if(sql.includes('JOIN "CreatorEarningsLedgerProof"'))return []; // No verified monetary baseline in this fixture.
      if(sql.startsWith('SELECT EXISTS(SELECT 1 FROM "CreatorFinancialTransaction" usd_fact'))return [{unsupported:false}];
      throw Error('Unexpected Campaign SQL: '+sql);
    },
    creatorCampaign: { findFirst: async ({ where }) => where.creatorId === "creator-1" ? { id: "campaign-1", agencyId: "agency-1", externalCampaignId: "of-campaign", name: "Link A", isActive: true } : null },
    creatorCampaignFan: {
      findMany: async ({where}) => [
        { id: "link-1", externalClaimerId: "claim-1", attributedAt: new Date("2026-08-01T00:00:00.000Z"), collectedAt: new Date("2026-08-02T00:00:00.000Z"), fan: { id: "fan-1", onlyFansUserId: "123", username: "alice", displayName: "Alice", firstSeenAt: new Date("2026-08-01T00:00:00.000Z"), lastSeenAt: new Date("2026-08-02T00:00:00.000Z") } },
        { id: "link-2", externalClaimerId: null, attributedAt: null, collectedAt: new Date("2026-08-02T00:00:00.000Z"), fan: { id: "fan-2", onlyFansUserId: "456", username: null, displayName: null, firstSeenAt: new Date("2026-08-01T00:00:00.000Z"), lastSeenAt: new Date("2026-08-02T00:00:00.000Z") } },
      ].filter(row=>where.id.in.includes(row.id)),
    },
  };
  const result = await readCampaignFans({ db: commitDatabaseFixture(db), creatorId: "creator-1", campaignId: "campaign-1", limit: 1, offset: 0 });
  assert.equal(result.campaign.name, "Link A");
  assert.equal(result.fans.length, 1);
  assert.equal(result.fans[0].fanRefresh.status, "IDLE");
  assert.equal(queries.filter(q=>q.sql.includes('FROM "FanPointReceipt"')).length,2);
  assert.equal(result.fans[0].fan.onlyFansUserId, "123");
  assert.equal(result.pagination.hasMore, true);
  assert(result.pagination.nextCursor);
  assert.equal(result.contractVersion,1);
  assert.equal(result.fans[0].revenue.netCents,null);
  assert.equal(result.sourceCoverage.revenue.reason,'FINANCIAL_BASELINE_MISSING');
  const currencyWitness=queries.find(q=>q.sql.startsWith('SELECT EXISTS(SELECT 1 FROM "CreatorFinancialTransaction" usd_fact'));
  assert(currencyWitness);
  assert.match(currencyWitness.sql,/usd_fact\."creatorId"=\$1 AND usd_fact\."currency" IS DISTINCT FROM 'USD'/);
  assert.match(currencyWitness.sql,/usd_fact\."occurredAt">=\$2 AND usd_fact\."occurredAt"<\$3\) AS unsupported/);
  assert.deepEqual(currencyWitness.args,['creator-1',new Date('2016-01-01T00:00:00.000Z'),new Date('2026-08-08T00:00:00.001Z')]);
  // Fan pages still use committed projection metrics; raw money is consulted
  // only by bounded currency witnesses and the ledger authority coverage read.
  assert(queries.filter(q=>q.sql.includes('CreatorFinancialTransaction')).every(q=>q===currencyWitness||q.sql.includes('JOIN "CreatorEarningsLedgerProof"')));
  assert.doesNotMatch(currencyWitness.sql,/\b(?:SUM|GROUP BY)\b/i);
  const selection=queries.find(q=>q.sql.includes('FROM "CreatorCampaignFan" m'));
  assert.deepEqual(selection.args.slice(0,2),['creator-1','campaign-1']);
  assert.equal(await readCampaignFans({ db: commitDatabaseFixture(db), creatorId: "other", campaignId: "campaign-1" }), null);
  assert.equal(queries.filter(q=>q.sql.includes('FROM "FanPointReceipt"')).length,2, "foreign campaign cannot trigger fan lookups");
});

test("chunk ingesters run inside the fenced Prisma transaction client without nesting transactions", async () => {
  const earningsHarness = batchHarness();
  earningsHarness.tx.creatorEarningsDaily = {
    findUnique: async () => null,
    upsert: async (args) => args.create,
  };
  const earnings = await require("./db-transaction-service").runDbTransaction(commitDatabaseFixture(transactional(earningsHarness.tx)), tx => ingestEarningsChunk({
    db: tx,
    job,
    deviceId: "device-1",
    chunk: {
      kind: "earnings_daily_page",
      schemaVersion: 4,
      collectorVersion: "earnings-v4",
      scanRunId: "run-fenced-earnings",
      observedAt: "2026-08-06T12:00:00.000Z",
      batchKey: "run:run-fenced-earnings:daily:page-1",
      scannerRejected: 0,
      rows: [{ date: "2026-08-05", sourceTimezone: "UTC", totalCents: 100, currency: "USD" }],
    },
  }));
  assert.equal(earnings.inserted, 1);

  const campaignHarness = batchHarness();
  campaignHarness.tx.creatorCampaign = {
    findUnique: async () => null,
    upsert: async (args) => args.create,
  };
  const campaigns = await require("./db-transaction-service").runDbTransaction(commitDatabaseFixture(transactional(campaignHarness.tx)), tx => ingestCampaignChunk({
    db: tx,
    job: campaignJob("run-fenced-campaigns"),
    deviceId: "device-1",
    chunk: {
      kind: "campaigns_page",
      schemaVersion: 4,
      sourceValidationVersion: 1, collectorVersion: "campaigns-v6",
      scanRunId: "run-fenced-campaigns",
    scanStartedAt: "2026-08-06T11:00:00.000Z",
      observedAt: "2026-08-06T12:00:00.000Z",
      batchKey: "run:run-fenced-campaigns:campaigns:page-1",
      scannerRejected: 0,
      campaigns: [{ id: "campaign-1", name: "Campaign one", is_active: true }],
    },
  }));
  assert.equal(campaigns.inserted, 1);
});

test("earnings pages and completion are fenced to the claimed job range", async () => {
  const harness = batchHarness();
  harness.tx.creatorEarningsDaily = {
    findUnique: async () => null,
    upsert: async (args) => args.create,
    count: async () => 0,
  };
  await assert.rejects(
    ingestEarningsChunk({
      db: harness.db,
      job,
      chunk: {
        kind: "earnings_daily_page",
        schemaVersion: 4,
        collectorVersion: "earnings-v4",
        scanRunId: "run-outside-range",
        observedAt: "2026-08-06T12:00:00.000Z",
        batchKey: "run:run-outside-range:daily:page-1",
        scannerRejected: 0,
        rows: [{ date: "2026-07-30", sourceTimezone: "UTC", totalCents: 100, currency: "USD" }],
      },
    }),
    /outside the job range/,
  );
  await assert.rejects(
    completeEarningsScan({
      db: harness.db,
      job,
      result: {
        schemaVersion: 4,
        collectorVersion: "earnings-v4",
        scanRunId: "run-wrong-range",
        observedAt: "2026-08-06T12:00:00.000Z",
        range: { startDate: "2026-08-01", endDate: "2026-08-06" },
        dailyBatchCount: 1,
    summary: { totalCents: 700 },
        dailyCount: 6,
        scannerRejected: 0,
        chartComplete: true,
        dailyComplete: true,
      },
    }),
    /does not match the claimed job/,
  );
});


test("older campaign pages are superseded once a newer generation has reached ingest", async () => {
  const harness = batchHarness({ campaignState: { id: "campaign-state-1", activeRequestedAt: new Date("2026-08-06T12:00:00.000Z"), activeGeneration: "newer-run" } });
  let touchedCampaigns = false;
  harness.tx.creatorCampaign = {
    findUnique: async () => { touchedCampaigns = true; return null; },
    upsert: async () => { touchedCampaigns = true; return {}; },
  };
  const result = await ingestCampaignChunk({
    db: harness.db,
    job: campaignJob("older-run", "2026-08-06T11:00:00.000Z"),
    deviceId: "device-1",
    chunk: {
      kind: "campaigns_page",
      schemaVersion: 4,
      sourceValidationVersion: 1, collectorVersion: "campaigns-v6",
      scanRunId: "older-run",
      scanStartedAt: "2026-08-06T11:00:00.000Z",
      observedAt: "2026-08-06T13:00:00.000Z",
      batchKey: "run:older-run:campaigns:page-1",
      scannerRejected: 0,
      campaigns: [{ id: "campaign-old", name: "Old scan campaign", is_active: true }],
    },
  });
  assert.equal(result.superseded, true);
  assert.equal(result.generation, "older-run");
  assert.equal(touchedCampaigns, false);
  assert.equal(harness.updated.length, 0);
});

test("older campaign completion cannot deactivate or overwrite coverage after a newer generation starts", async () => {
  const harness = batchHarness({ campaignState: { id: "campaign-state-1", activeRequestedAt: new Date("2026-08-06T12:00:00.000Z"), activeGeneration: "newer-run" } });
  let deactivated = false;
  harness.tx.creatorCampaign = {
    count: async () => 1,
    updateMany: async () => { deactivated = true; return { count: 1 }; },
  };
  const result = await completeCampaignScan({
    db: harness.db,
    job: campaignJob("older-run", "2026-08-06T11:00:00.000Z"),
    deviceId: "device-1",
    result: {
      schemaVersion: 4,
      sourceValidationVersion: 1, collectorVersion: "campaigns-v6",
      scanRunId: "older-run",
      scanStartedAt: "2026-08-06T11:00:00.000Z",
      observedAt: "2026-08-06T13:00:00.000Z",
      campaignPagesComplete: true,
      claimersComplete: true,
      truncated: false,
      campaignCount: 1,
      campaignBatchCount: 1,
      claimerBatchCount: 0,
    },
  });
  assert.equal(result.superseded, true);
  assert.equal(result.complete, true);
  assert.equal(deactivated, false);
  assert.equal(harness.coverage.length, 0);
});

test("campaign ingest takes a transaction-scoped advisory lock before reading generation state", async () => {
  const calls = [];
  const harness = batchHarness();
  harness.tx.$executeRawUnsafe = async (sql, value) => { calls.push([sql, value]); return 1; };
  harness.tx.creatorCampaign = { findUnique: async () => null, upsert: async (args) => args.create };
  await ingestCampaignChunk({
    db: harness.db,
    job: campaignJob("lock-run"),
    chunk: {
      kind: "campaigns_page",
      schemaVersion: 4,
      sourceValidationVersion: 1, collectorVersion: "campaigns-v6",
      scanRunId: "lock-run",
      scanStartedAt: "2026-08-06T11:00:00.000Z",
      observedAt: "2026-08-06T12:00:00.000Z",
      batchKey: "run:lock-run:campaigns:page-1",
      scannerRejected: 0,
      campaigns: [],
    },
  });
  assert.equal(calls.filter(([sql]) => sql === "SET CONSTRAINTS ALL IMMEDIATE").length, 1);
  for (let i = calls.length - 1; i >= 0; i--) if (calls[i][0].includes("set_config('lock_timeout'") || calls[i][0] === "SET CONSTRAINTS ALL IMMEDIATE") calls.splice(i, 1);
  assert.equal(calls.length, 4);
  assert.equal(calls[0][0], "SELECT set_config('onlinod.campaign_observation_version', '1', true)");
  assert.equal(calls[1][0], "SELECT set_config('onlinod.campaign_directory_count_version', '1', true)");
  assert.equal(calls[2][0], "SELECT set_config('onlinod.campaign_traversal_authority_version', '1', true), set_config('onlinod.campaign_fair_pages_version', '1', true)");
  assert.match(calls[3][0], /pg_advisory_xact_lock/);
  assert.equal(calls[3][1], "analytics-collector:campaigns:creator-1");
});


test("coverage reader pages on the server and reports the real total", async () => {
  const date = new Date("2026-08-05T00:00:00.000Z");
  const calls = [];
  const db = {
    analyticsScanProof: {
      findUnique: async () => options.existingScanProof || null,
      create: async ({ data }) => {
        const row = { id: `proof-${scanProofs.length + 1}`, ...data };
        scanProofs.push(row);
        return row;
      },
      update: async ({ where, data }) => {
        const row = { ...(options.existingScanProof || {}), id: where.id, ...data };
        scanProofUpdates.push(row);
        return row;
      },
    },
    analyticsCoverage: {
      findMany: async (args) => { calls.push(args); return [
        { dataType: "EARNINGS", coverageDate: date, status: "COMPLETE" },
        { dataType: "MESSAGES_DAILY", coverageDate: date, status: "COMPLETE" },
      ]; },
      count: async () => 7,
    },
  };
  const page = await readCreatorCoverage({ db: commitDatabaseFixture(db), creatorId: "creator-1", rangeKey: "7d", limit: 1, offset: 2, now: new Date("2026-08-06T12:00:00.000Z") });
  assert.equal(calls[0].skip, 2);
  assert.equal(calls[0].take, 2);
  assert.equal(page.rows.length, 1);
  assert.equal(page.rows[0].coverageDate, "2026-08-05");
  assert.deepEqual(page.pagination, { limit: 1, offset: 2, returned: 1, total: 7, hasMore: true });
});

test("earnings ingest serializes writers and never lets an older observation overwrite a newer day", async () => {
  const harness = batchHarness();
  const locks = [];
  let writes = 0;
  harness.tx.$executeRawUnsafe = async (sql, value) => { locks.push({ sql, value }); return 1; };
  harness.tx.creatorEarningsDaily = {
    findUnique: async () => ({ id: "daily-newer", sourceScanRequestedAt: new Date("2026-08-06T12:30:00.000Z"), collectedAt: new Date("2026-08-06T13:00:00.000Z") }),
    upsert: async () => { writes += 1; },
  };
  const result = await ingestEarningsChunk({
    db: harness.db,
    job,
    deviceId: "device-1",
    chunk: {
      kind: "earnings_daily_page",
      schemaVersion: 4,
      collectorVersion: "earnings-v4",
      scanRunId: "run-older",
      observedAt: "2026-08-06T12:00:00.000Z",
      batchKey: "run:run-older:daily:page-1",
      scannerRejected: 0,
      rows: [{ date: "2026-08-05", sourceTimezone: "UTC", totalCents: 100, currency: "USD" }],
    },
  });
  assert.equal(locks.filter(({ sql }) => sql === "SET CONSTRAINTS ALL IMMEDIATE").length, 1);
  for (let i = locks.length - 1; i >= 0; i--) if (locks[i].sql.includes("set_config('lock_timeout'") || locks[i].sql === "SET CONSTRAINTS ALL IMMEDIATE") locks.splice(i, 1);
  assert.equal(locks.length, 1);
  assert.match(locks[0].sql, /pg_advisory_xact_lock/);
  assert.equal(writes, 0);
  assert.equal(result.unchanged, 1);
  assert.equal(harness.coverage.length, 0);
  assert.equal(harness.updated.at(-1).unchangedRows, 1);
});

test("earnings completion refuses to borrow days from another job or scan run", async () => {
  const harness = batchHarness({ pageBatches: [{ id: "page-a", status: "COMMITTED", receivedRows: 7, rejectedRows: 0 }] });
  let countWhere = null;
  harness.tx.creatorEarningsDaily = {
    aggregate: async () => ({ _sum: { totalCents: 600 } }),
    count: async ({ where }) => { countWhere = where; return where.sourceJobId === job.id && where.sourceScanRunId === "run-overlap" ? 6 : 7; },
    updateMany: async () => ({ count: 7 }),
  };
  const result = await completeEarningsScan({
    db: harness.db,
    job,
    result: {
      schemaVersion: 4,
      collectorVersion: "earnings-v4",
      scanRunId: "run-overlap",
      observedAt: "2026-08-06T12:00:00.000Z",
      range: { startDate: "2026-07-31", endDate: "2026-08-06" },
      dailyBatchCount: 1,
    summary: { totalCents: 700 },
      dailyCount: 7,
      scannerRejected: 0,
      chartComplete: true,
      dailyComplete: true,
    },
  });
  assert.equal(result.complete, false);
  assert.equal(countWhere.sourceJobId, job.id);
  assert.equal(countWhere.sourceScanRunId, "run-overlap");
  assert.equal(countWhere.sourceTimezone, "UTC");
});

test("an incomplete message ledger cannot downgrade a complete day from another device", async () => {
  const harness = batchHarness({ existingCoverage: { status: "COMPLETE" } });
  const locks = [];
  let writes = 0;
  harness.tx.$executeRawUnsafe = async (sql, value) => { locks.push({ sql, value }); return 1; };
  harness.tx.creatorMessagesDaily = {
    findUnique: async () => ({ id: "messages-complete", collectedAt: new Date("2026-08-05T10:00:00.000Z") }),
    upsert: async () => { writes += 1; },
  };
  const result = await upsertMessagesDaily({
    db: harness.db,
    agencyId: "agency-1",
    creatorId: "creator-1",
    sourceDeviceId: "device-partial",
    localCoverage: { complete: false, knownDialogs: 10, incompleteDialogs: 1, messagesIndexed: 100, oldestMessageAt: "2026-07-01T00:00:00.000Z", newestMessageAt: "2026-08-06T11:00:00.000Z" },
    syncId: "4c7df5b9-05c3-41cd-bbb7-8f793d3b255a",
    observedAt: "2026-08-06T12:00:00.000Z",
    rows: [{ date: "2026-08-05", sourceTimezone: "UTC", incomingMessages: 1, outgoingMessages: 1, totalMessages: 2, uniqueDialogs: 1, uniqueIncomingFans: 1, uniqueOutgoingFans: 1 }],
  });
  assert.equal(locks.filter(({ sql }) => sql === "SET CONSTRAINTS ALL IMMEDIATE").length, 1);
  for (let i = locks.length - 1; i >= 0; i--) if (locks[i].sql.includes("set_config('lock_timeout'") || locks[i].sql === "SET CONSTRAINTS ALL IMMEDIATE") locks.splice(i, 1);
  assert.equal(locks.length, 1);
  assert.equal(writes, 0);
  assert.equal(result.unchanged, 1);
  assert.equal(harness.coverage.length, 0);
  assert.equal(harness.updated.at(-1).status, "COMMITTED");
  assert.equal(harness.updated.at(-1).unchangedRows, 1);
});

test("a complete local message proof can upgrade a newer partial row without losing the stronger evidence", async () => {
  const harness = batchHarness({ existingCoverage: { status: "PARTIAL" } });
  const upserts = [];
  harness.tx.creatorMessagesDaily = {
    findUnique: async () => ({ id: "messages-partial", collectedAt: new Date("2026-08-06T13:00:00.000Z") }),
    upsert: async (args) => { upserts.push(args); return args.update; },
  };
  const result = await upsertMessagesDaily({
    db: harness.db,
    agencyId: "agency-1",
    creatorId: "creator-1",
    sourceDeviceId: "device-complete",
    localCoverage: { complete: true, knownDialogs: 10, incompleteDialogs: 0, messagesIndexed: 120, oldestMessageAt: "2026-07-01T00:00:00.000Z", newestMessageAt: "2026-08-06T11:00:00.000Z" },
    syncId: "7bd268cf-dd83-457c-9757-17b5ca6b5716",
    observedAt: "2026-08-06T12:00:00.000Z",
    rows: [{ date: "2026-08-05", sourceTimezone: "UTC", incomingMessages: 2, outgoingMessages: 3, totalMessages: 5, uniqueDialogs: 2, uniqueIncomingFans: 1, uniqueOutgoingFans: 2 }],
  });
  assert.equal(upserts.length, 1);
  assert.equal(result.updated, 1);
  assert.equal(result.unchanged, 0);
  assert.equal(harness.coverage[0].create.status, "COMPLETE");
});

test("desktop future clock is provenance only and cannot poison earnings freshness", async () => {
  const harness = batchHarness();
  const upserts = [];
  harness.tx.creatorEarningsDaily = {
    findUnique: async () => null,
    upsert: async (args) => { upserts.push(args); return args.create; },
  };
  const before = Date.now();
  await ingestEarningsChunk({
    db: harness.db,
    job,
    deviceId: "device-future-clock",
    chunk: {
      kind: "earnings_daily_page",
      schemaVersion: 4,
      collectorVersion: "earnings-v4",
      scanRunId: "run-future-clock",
      observedAt: "2099-08-06T23:59:59.000Z",
      batchKey: "run:run-future-clock:daily:page-1",
      scannerRejected: 0,
      rows: [{ date: "2026-08-05", sourceTimezone: "UTC", totalCents: 100, currency: "USD" }],
    },
  });
  const after = Date.now();
  assert.equal(upserts.length, 1);
  const collectedAt = upserts[0].create.collectedAt.getTime();
  assert.ok(collectedAt >= before && collectedAt <= after);
  assert.notEqual(upserts[0].create.collectedAt.toISOString(), "2099-08-06T23:59:59.000Z");
  assert.equal(upserts[0].create.sourceScanRequestedAt.toISOString(), job.params.requestedAt);
});

test("a later server scan can overwrite an earlier fact even when the desktop clock moved backwards", async () => {
  const laterJob = {
    ...job,
    id: "job-later-server-request",
    params: { ...job.params, requestedAt: "2026-08-06T13:30:00.000Z", scanGeneration: "2026-08-06T13:30:00.000Z" },
  };
  const harness = batchHarness();
  let writes = 0;
  harness.tx.creatorEarningsDaily = {
    findUnique: async () => ({ id: "daily-old", sourceScanRequestedAt: new Date(job.params.requestedAt) }),
    upsert: async () => { writes += 1; return {}; },
  };
  const result = await ingestEarningsChunk({
    db: harness.db,
    job: laterJob,
    deviceId: "device-backward-clock",
    chunk: {
      kind: "earnings_daily_page",
      schemaVersion: 4,
      collectorVersion: "earnings-v4",
      scanRunId: "run-backward-clock",
      observedAt: "2020-01-01T00:00:00.000Z",
      batchKey: "run:run-backward-clock:daily:page-1",
      scannerRejected: 0,
      rows: [{ date: "2026-08-05", sourceTimezone: "UTC", totalCents: 200, currency: "USD" }],
    },
  });
  assert.equal(writes, 1);
  assert.equal(result.updated, 1);
  assert.equal(result.unchanged, 0);
});


test("earnings ordering prefers DB authorityRequestedAt over legacy requestedAt provenance", async () => {
  const authorityAt = "2026-08-06T11:31:00.000Z";
  const legacyFuture = "2099-08-06T11:30:00.000Z";
  const authorityJob = {
    ...job,
    id: "job-db-authority",
    params: { ...job.params, requestedAt: legacyFuture, authorityRequestedAt: authorityAt, scanGeneration: "authority-generation" },
  };
  const harness = batchHarness();
  const upserts = [];
  harness.tx.$queryRawUnsafe = async () => [{ authorityNow: new Date("2026-08-06T11:32:00.000Z") }];
  harness.tx.creatorEarningsDaily = {
    findUnique: async () => null,
    upsert: async (args) => { upserts.push(args); return args.create; },
  };
  await ingestEarningsChunk({
    db: harness.db,
    job: authorityJob,
    deviceId: "device-db-authority",
    chunk: {
      kind: "earnings_daily_page", schemaVersion: 4, collectorVersion: "earnings-v4",
      scanRunId: "run-db-authority", observedAt: "2099-08-06T23:59:59.000Z",
      batchKey: "run:run-db-authority:daily:page-1", scannerRejected: 0,
      rows: [{ date: "2026-08-05", sourceTimezone: "UTC", totalCents: 100, currency: "USD" }],
    },
  });
  assert.equal(upserts.length, 1);
  assert.equal(upserts[0].create.sourceScanRequestedAt.toISOString(), authorityAt);
  assert.notEqual(upserts[0].create.sourceScanRequestedAt.toISOString(), legacyFuture);
  assert.equal(upserts[0].create.collectedAt.toISOString(), "2026-08-06T11:32:00.000Z");
});

test("INT5.6A-4 causal campaign profile value consumes exact token and projects token chronology", async () => {
  const authorityNow = new Date("2026-09-17T16:00:10.000Z");
  const tokenObservedAt = new Date("2026-09-17T16:00:05.000Z");
  const harness = batchHarness({ authorityNow });
  harness.tx.$executeRawUnsafe = async () => 1;
  harness.tx.creatorCampaignFan = {
    findMany: async ({ where }) => where.fan.onlyFansUserId.in.map((onlyFansUserId) => ({ fan: { onlyFansUserId } })),
  };
  const fanRow = {
    id: "fan-db-1", creatorId: "creator-1", onlyFansUserId: "fan-1", username: "old", displayName: "Old",
    avatarUrl: null, headerUrl: null, lastSeenAt: new Date("2026-09-01T00:00:00.000Z"),
    usernameAuthorityVersion: null, displayNameAuthorityVersion: null, avatarAuthorityVersion: null,
    headerAuthorityVersion: null, identityAuthorityVersion: null,
  };
  harness.tx.creatorFan = {
    findUnique: async () => fanRow,
    updateMany: async () => ({ count: 1 }),
  };
  const rawSql = [];
  harness.tx.$executeRawUnsafe = async (sql, ...args) => { rawSql.push({ sql: String(sql), args }); return 1; };
  harness.tx.creatorFanValueCurrent = {
    findUnique: async () => null,
    findMany: async () => [],
    updateMany: async () => ({ count: 1 }),
  };
  const crypto = require("node:crypto");
  const scopeHash = crypto.createHash("sha256").update("campaign_fan_values|fan-1").digest("hex");
  let tokenDeletes = 0;
  harness.tx.fanObservationToken = {
    findUnique: async ({ where }) => where.token === "fan-value-token-1" ? {
      id: 901n, token: "fan-value-token-1", jobId: "job-1", deliveryId: null, deviceId: "device-1",
      leaseRevision: 12, purpose: "campaign_fan_values", scopeHash, observedAt: tokenObservedAt, consumedAt: null,
    } : null,
    deleteMany: async ({ where }) => {
      assert.equal(where.token, "fan-value-token-1");
      assert.equal(where.purpose, "campaign_fan_values");
      assert.equal(where.scopeHash, scopeHash);
      tokenDeletes += 1;
      return { count: 1 };
    },
  };
  const causalJob = campaignJob("fan-value-causal", "2026-09-17T16:00:00.000Z");
  causalJob.leaseRevision = 12;
  causalJob.params = { ...causalJob.params, observationTokenVersion: 1, observationReadLeaseVersion: 1 };
  const result = await ingestCampaignFanValuesBatchChunk({
    db: harness.db, job: causalJob, deviceId: "device-1",
    chunk: {
      kind: "campaign_fan_values_batch", schemaVersion: 4, sourceValidationVersion: 1, collectorVersion: "campaigns-v7",
      scanRunId: "fan-value-causal", batchKey: "run:fan-value-causal:fan-values:1",
      values: [{
        fanOnlyFansUserId: "fan-1", available: true, observedAt: "2026-09-17T15:59:00.000Z",
        observationToken: "fan-value-token-1", username: "new", displayName: "New",
        totalNetCents: 12345, messagesNetCents: 10000, subscriptionsNetCents: 0, tipsNetCents: 2345,
        postsNetCents: 0, streamsNetCents: 0,
      }],
    },
  });
  assert.equal(result.available, 1);
  assert.equal(tokenDeletes, 1);
  const valueSql = rawSql.find((entry) => /INSERT INTO "CreatorFanValueCurrent"/.test(entry.sql));
  assert.ok(valueSql);
  const [valueRow] = JSON.parse(valueSql.args[0]);
  assert.equal(new Date(valueRow.valueObservedAt).toISOString(), tokenObservedAt.toISOString());
  assert.notEqual(new Date(valueRow.valueObservedAt).toISOString(), authorityNow.toISOString());
  assert.equal(valueRow.scanRunId, "fan-value-causal");
});

test("INT5.6A-4 committed campaign fan-value replay returns before one-shot token consumption", async () => {
  const crypto = require("node:crypto");
  const chunk = {
    kind: "campaign_fan_values_batch", schemaVersion: 4, sourceValidationVersion: 1, collectorVersion: "campaigns-v7",
    scanRunId: "fan-value-replay", batchKey: "run:fan-value-replay:fan-values:1",
    values: [{
      fanOnlyFansUserId: "fan-1", available: true, observedAt: "2026-09-17T15:59:00.000Z",
      observationToken: "already-consumed-token", totalNetCents: 100,
    }],
  };
  const payloadChecksum = crypto.createHash("sha256").update(JSON.stringify(chunk)).digest("hex");
  const harness = batchHarness({
    authorityNow: new Date("2026-09-17T16:00:10.000Z"),
    existingBatch: { id: "fan-value-replay-batch", status: "COMMITTED", payloadChecksum },
  });
  harness.tx.$executeRawUnsafe = async () => 1;
  harness.tx.creatorCampaignFan = { findMany: async () => [{ fan: { onlyFansUserId: "fan-1" } }] };
  let tokenLookups = 0;
  harness.tx.fanObservationToken = {
    findUnique: async () => { tokenLookups += 1; throw new Error("token must not be touched on committed replay"); },
  };
  const causalJob = campaignJob("fan-value-replay", "2026-09-17T16:00:00.000Z");
  causalJob.leaseRevision = 13;
  causalJob.params = { ...causalJob.params, observationTokenVersion: 1, observationReadLeaseVersion: 1 };
  const result = await ingestCampaignFanValuesBatchChunk({ db: harness.db, job: causalJob, deviceId: "device-1", chunk });
  assert.equal(result.replay, true);
  assert.equal(tokenLookups, 0);
});

test("INT5.6A-4 embedded claimer value reuses claimer-page causal chronology without a fake second token", async () => {
  const authorityNow = new Date("2026-09-17T16:10:10.000Z");
  const tokenObservedAt = new Date("2026-09-17T16:10:05.000Z");
  const harness = batchHarness({ authorityNow });
  const rawSql = [];
  harness.tx.$executeRawUnsafe = async (sql, ...args) => { rawSql.push({ sql: String(sql), args }); return 1; };
  installCampaignMembershipBulkQuery(harness);
  harness.tx.creatorCampaign = { findUnique: async () => ({ id: "campaign-db-1" }) };
  harness.tx.creatorCampaignFan = { findUnique: async () => null, upsert: async ({ create }) => create };
  const fanRow = {
    id: "fan-db-1", creatorId: "creator-1", onlyFansUserId: "fan-1", username: "old", displayName: "Old",
    avatarUrl: null, headerUrl: null, lastSeenAt: new Date("2026-09-01T00:00:00.000Z"),
    usernameAuthorityVersion: null, displayNameAuthorityVersion: null, avatarAuthorityVersion: null,
    headerAuthorityVersion: null, identityAuthorityVersion: null,
  };
  harness.tx.creatorFan = { findUnique: async () => fanRow, updateMany: async () => ({ count: 1 }) };
  harness.tx.creatorFanValueCurrent = {
    findUnique: async () => null,
    findMany: async () => [],
    updateMany: async () => ({ count: 1 }),
  };
  const crypto = require("node:crypto");
  const scopeHash = crypto.createHash("sha256").update("campaign_claimers_page|fan-1").digest("hex");
  let tokenDeletes = 0;
  harness.tx.fanObservationToken = {
    findUnique: async ({ where }) => where.token === "claimer-token-embedded" ? {
      id: 902n, token: "claimer-token-embedded", jobId: "job-1", deliveryId: null, deviceId: "device-1",
      leaseRevision: 14, purpose: "campaign_claimers_page", scopeHash, observedAt: tokenObservedAt, consumedAt: null,
    } : null,
    deleteMany: async () => { tokenDeletes += 1; return { count: 1 }; },
  };
  const causalJob = campaignJob("claimer-embedded", "2026-09-17T16:10:00.000Z");
  causalJob.leaseRevision = 14;
  causalJob.params = { ...causalJob.params, observationTokenVersion: 1, observationReadLeaseVersion: 1 };
  await ingestCampaignChunk({
    db: harness.db, job: causalJob, deviceId: "device-1",
    chunk: {
      kind: "campaign_claimers_page", schemaVersion: 4, sourceValidationVersion: 1, collectorVersion: "campaigns-v7",
      scanRunId: "claimer-embedded", batchKey: "run:claimer-embedded:claimers:1",
      externalCampaignId: "campaign-1", campaignComplete: true, scannerRejected: 0,
      observationToken: "claimer-token-embedded",
      claimers: [{
        id: "claim-1", userId: "fan-1", username: "beta", displayName: "Beta",
        embeddedValue: { totalNetCents: 777, messagesNetCents: 700, tipsNetCents: 77, observedAt: "2026-09-17T16:09:59.000Z" },
      }],
    },
  });
  assert.equal(tokenDeletes, 1, "the claimer page token is consumed once for both identity and embedded value");
  const valueSql = rawSql.find((entry) => /INSERT INTO "CreatorFanValueCurrent"/.test(entry.sql));
  assert.ok(valueSql);
  const [valueWrite] = JSON.parse(valueSql.args[0]);
  assert.equal(new Date(valueWrite.valueObservedAt).toISOString(), tokenObservedAt.toISOString());
  assert.notEqual(new Date(valueWrite.valueObservedAt).toISOString(), authorityNow.toISOString());
});

test("campaigns-v10 accepts claimer pages beyond 10k and detects exact current-run no-progress without a page cap", async () => {
  const harness = batchHarness();
  const scanRunId = "scan-resumable-pagination";
  const scanStartedAt = "2026-08-18T00:00:00.000Z";
  const campaignState = {
    id: "campaign-db-resumable",
    catchupFrontierHash: null,
    catchupFrontierRunId: null,
    catchupFrontierStartedAt: null,
    stagedCatchupFrontierHash: null,
    stagedCatchupFrontierRunId: null,
    stagedCatchupFrontierStartedAt: null,
  };
  harness.tx.creatorCampaign = {
    findUnique: async () => ({ ...campaignState }),
    update: async ({ data }) => { Object.assign(campaignState, data); return { ...campaignState }; },
  };
  harness.tx.$executeRawUnsafe = async () => 1;
  installCampaignMembershipBulkQuery(harness, { resolve: () => ({ existed: true, alreadyObservedInCurrentRun: true }) });
  harness.tx.creatorFan = {
    findMany: async () => [{ id: "fan-db-repeat", onlyFansUserId: "fan-repeat", valueCurrent: { valueObservedAt: new Date(scanStartedAt) } }],
  };
  let membership = {
    id: "membership-repeat",
    sourceScanRunId: scanRunId,
    sourceScanStartedAt: new Date(scanStartedAt),
    externalClaimerId: "claim-repeat",
    attributedAt: null,
  };
  harness.tx.creatorCampaignFan = {
    findUnique: async () => ({ ...membership }),
    upsert: async ({ update }) => { membership = { ...membership, ...update }; return { ...membership }; },
  };
  harness.tx.creatorCampaignFanRefreshWork = { findMany: async () => [], createMany: async () => ({ count: 0 }) };
  harness.tx.jobInstance = { createMany: async () => ({ count: 0 }), findUnique: async () => null };

  const result = await ingestCampaignChunk({
    db: harness.db,
    job: campaignJob(scanRunId, scanStartedAt, "full"),
    deviceId: "device-1",
    chunk: {
      kind: "campaign_claimers_page", schemaVersion: 4, sourceValidationVersion: 1, collectorVersion: "campaigns-v10",
      scanRunId, batchKey: `run:${scanRunId}:campaigns-v10:claimers:10001`, externalCampaignId: "campaign-1",
      pageNumber: 10_001, sourceHasMore: true, campaignComplete: false, knownBoundaryReached: false,
      campaignMode: "full", scannerRejected: 0,
      claimers: [{
        id: "claim-repeat", userId: "fan-repeat", username: "repeat",
        embeddedValue: { observedAt: "2026-08-18T00:00:01.000Z", totalSpentCents: 1 },
      }],
    },
  });

  assert.equal(result.campaignComplete, false);
  assert.equal(result.serverDeepBoundaryReached, false);
  assert.equal(result.serverNoProgressDetected, true, "a repeated non-empty page must terminate safely instead of relying on a page-count cap");
});
