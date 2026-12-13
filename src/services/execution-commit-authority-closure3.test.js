"use strict";
const { commitDatabaseFixture } = require("../../scripts/test-support/commit-database-fixture");


const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

function cacheModule(request, exports) {
  const id = require.resolve(request);
  require.cache[id] = { id, filename: id, loaded: true, exports };
  return id;
}

function fresh(request) {
  const id = require.resolve(request);
  delete require.cache[id];
  return require(request);
}

function restore(id) {
  delete require.cache[id];
}

const EXPECTED_JOB_CATALOG = [
  "fetch_earnings",
  "fetch_campaigns",
  "fan_data_point_refresh",
  "catchup_notifications_scan",
  "financial_transactions_scan",
  "dialog_intelligence_scan",
  "vault_unsorted_scan",
  "subscriber_directory_scan",
  "likes_content_discovery",
  "sfs_target_discovery",
  "sfs_target_scan",
];

test("Closure3 backend JOB_CATALOG is exactly the 11 executable Desktop job generation", () => {
  const { JOB_CATALOG } = require("./job-catalog");
  assert.deepEqual(Object.keys(JOB_CATALOG), EXPECTED_JOB_CATALOG);
  assert.equal(Object.hasOwn(JOB_CATALOG, "refresh_online_presence"), false);
  assert.equal(Object.hasOwn(JOB_CATALOG, "traffic_sources_scan"), false);
});



test("Closure3 JobPlanningRepository is fail-closed for any producer key outside JOB_CATALOG", async () => {
  const prismaId = cacheModule("../prisma", {});
  const controlId = cacheModule("./desktop-control-events", { publishDesktopControlEvent: () => null });
  try {
    const planning = fresh("./job-planning-repository");
    let touched = false;
    const db = { jobInstance: { create: async () => { touched = true; throw new Error("must not touch DB"); } } };
    await assert.rejects(
      () => planning.createPlannedJob({ db: commitDatabaseFixture(db), jobKey: "refresh_online_presence", creatorId: "c1", agencyId: "a1" }),
      (error) => error?.code === "JOB_PLANNING_UNKNOWN_JOB_KEY" && error?.message === "JOB_PLANNING_UNKNOWN_JOB_KEY",
    );
    await assert.rejects(
      () => planning.ensurePlannedJob({ db: { jobInstance: { findUnique: async () => { touched = true; return null; } } }, jobKey: "refresh_online_presence", creatorId: "c1", agencyId: "a1", idempotencyKey: "legacy-presence" }),
      (error) => error?.code === "JOB_PLANNING_UNKNOWN_JOB_KEY",
    );
    assert.equal(touched, false);
    const data = planning.scheduledCreateData({ jobKey: "sfs_target_discovery", creatorId: "c1", agencyId: "a1" });
    assert.equal(data.jobKey, "sfs_target_discovery");
  } finally {
    restore(require.resolve("./job-planning-repository"));
    restore(prismaId);
    restore(controlId);
  }
});

function candidateDb() {
  const rows = [];
  return {
    get row() { return rows[0] || null; },
    get rows() { return rows.map((row) => ({ ...row })); },
    $queryRawUnsafe: async (sql, id, agencyId) => {
      if (/pg_advisory_xact_lock/.test(String(sql))) throw new Error("void deserialization");
      if (sql.includes('clock_timestamp() AS "authorityNow"')) return [{ authorityNow: new Date(Date.now()) }];
      if (/FROM "Agency"/.test(sql)) return [{ id, deletedAt: null, status: "ACTIVE" }];
      if (/FROM "CreatorAccount"/.test(sql)) return [{ id, agencyId, deletedAt: null }];
      return [];
    },
    $executeRawUnsafe: async () => 1,
    sfsTargetCandidate: {
      async findFirst({ where }) {
        return rows.find((row) => Object.entries(where || {}).every(([key, value]) => row[key] === value)) || null;
      },
      async update({ where, data }) {
        const index = rows.findIndex((row) => row.id === where.id);
        if (index < 0) throw new Error("candidate missing");
        rows[index] = { ...rows[index], ...data };
        return { ...rows[index] };
      },
      async create({ data }) {
        const row = { id: `candidate-${rows.length + 1}`, usedForever: false, generation: 0, ...data };
        rows.push(row);
        return { ...row };
      },
    },
  };
}

function loadSfsForDiscovery(db, ensurePlannedJob = async () => ({ job: { id: "planned" } })) {
  const ids = [];
  ids.push(cacheModule("../prisma", db));
  ids.push(cacheModule("./automation-control-service", {
    requireCreator: async () => ({ id: "creator-1" }),
    assertAutomationEnabled: async () => ({ modules: { sfs: { settings: { huntingEnabled: true, discoveryFreshnessHours: 12 } } } }),
    getAutomationControlSnapshot: async () => ({ modules: { sfs: { settings: { automatic: false } } } }),
    normalizeSfsSettings: (value) => ({ huntingEnabled: true, automatic: false, discoveryFreshnessHours: 12, wallScanPosts: 40, dailyLimit: 20, maxAttempts: 3, ...value }),
  }));
  ids.push(cacheModule("./job-planning-repository", { ensurePlannedJob, createPlannedJobIfAbsent: async () => ({ job: null, created: false }) }));
  ids.push(cacheModule("./automation-pacing-service", { nextAutomationWriteSlot: async () => new Date() }));
  ids.push(cacheModule("./fan-data-authority-service", { projectFanObservationBatch: async () => ({ ok: true, projected: 1 }) }));
  const service = fresh("./sfs-service");
  return { service, cleanup() { restore(require.resolve("./sfs-service")); for (const id of ids) restore(id); } };
}

function sfsChunk(observedAt, suffix) {
  return {
    kind: "sfs_target_profile",
    observedAt,
    target: {
      id: "target-1",
      username: "target_one",
      name: `Name ${suffix}`,
      avatar: `https://cdn.example/${suffix}.jpg`,
      subscribePrice: suffix === "T2" ? 2 : 1,
      isWantComments: suffix === "T2",
      subscribedBy: suffix === "T2",
    },
    sourcePostIds: [`post-${suffix}`],
    profileHash: `hash-${suffix}`,
  };
}

test("Closure3 SFS discovery observation authority keeps T2 current when delayed T1 arrives last", async () => {
  const db = candidateDb();
  const loaded = loadSfsForDiscovery(db);
  try {
    const { applySfsDiscoveryChunk } = loaded.service;
    const t1 = "2026-08-31T10:00:00.000Z";
    const t2 = "2026-08-31T10:05:00.000Z";
    const newer = await applySfsDiscoveryChunk({ db: commitDatabaseFixture(db), job: { id: "job-B", agencyId: "a1", creatorId: "c1", createdAt: new Date(t2) }, chunkResult: sfsChunk("2099-01-01T00:00:00.000Z", "T2") });
    assert.equal(newer.applied, 1);
    const stale = await applySfsDiscoveryChunk({ db: commitDatabaseFixture(db), job: { id: "job-A", agencyId: "a1", creatorId: "c1", createdAt: new Date(t1) }, chunkResult: sfsChunk("2100-01-01T00:00:00.000Z", "T1") });
    assert.equal(stale.sideEffect, "STALE_NOOP");
    assert.equal(db.row.displayName, "Name T2");
    assert.equal(db.row.avatarUrl, "https://cdn.example/T2.jpg");
    assert.equal(db.row.subscribePriceCents, 200);
    assert.equal(db.row.creatorFollowing, true);
    assert.deepEqual(db.row.sourcePostIds, ["post-T2"]);
    assert.equal(db.row.discoverySourceJobId, "job-B");
    assert.equal(new Date(db.row.discoveryObservedAt).toISOString(), t2);
  } finally {
    loaded.cleanup();
  }
});

test("Closure3 forced SFS discovery keeps the RUNNING owner until a new generation may start", async () => {
  const jobs = new Map();
  let seq = 0;
  const ensurePlannedJob = async (input) => {
    let job = jobs.get(input.idempotencyKey);
    if (!job) {
      job = { id: `job-${++seq}`, status: "SCHEDULED", idempotencyKey: input.idempotencyKey, params: input.params };
      jobs.set(input.idempotencyKey, job);
    }
    return { job, created: true };
  };
  const db = candidateDb();
  db.jobInstance = { findFirst: async ({ where }) => {
    assert.equal(where.agencyId, "a1");
    assert.equal(where.creatorId, "c1");
    assert.equal(where.jobKey, "sfs_target_discovery");
    return [...jobs.values()].find(job => where.status.in.includes(job.status)) || null;
  } };
  db.automationContentDiscoveryState = { findFirst: async () => null };
  const loaded = loadSfsForDiscovery(db, ensurePlannedJob);
  const originalNow = Date.now;
  try {
    Date.now = () => 1_000;
    const first = await loaded.service.scheduleSfsDiscovery({ db: commitDatabaseFixture(db), agencyId: "a1", creatorId: "c1", force: true });
    first.job.status = "RUNNING";
    first.job.leaseUntil = new Date(3_000);
    Date.now = () => 2_000;
    const second = await loaded.service.scheduleSfsDiscovery({ db: commitDatabaseFixture(db), agencyId: "a1", creatorId: "c1", force: true });
    assert.equal(first.job.id, second.job.id);
    assert.equal(first.job.status, "RUNNING");
    assert.equal(second.created, false);
    assert.equal(second.reason, "already_running");
    assert.equal(second.job.phase, "RUNNING");
    assert.equal(jobs.size, 1);
    Date.now = () => 3_000;
    const expired = await loaded.service.scheduleSfsDiscovery({ db: commitDatabaseFixture(db), agencyId: "a1", creatorId: "c1", force: true });
    assert.equal(expired.job.id, first.job.id);
    assert.equal(expired.created, false);
    assert.equal(expired.job.phase, "WAITING");
    assert.equal(expired.reason, "lease_expired");
    assert.equal(jobs.size, 1);
    first.job.status = "CANCELLED";
    const next = await loaded.service.scheduleSfsDiscovery({ db: commitDatabaseFixture(db), agencyId: "a1", creatorId: "c1", force: true });
    assert.notEqual(first.job.id, next.job.id);
    assert.notEqual(first.job.idempotencyKey, next.job.idempotencyKey);
    assert.equal(first.job.status, "CANCELLED");
    assert.equal(next.job.status, "SCHEDULED");
    assert.equal(next.created, true);
    assert.equal(jobs.size, 2);
  } finally {
    Date.now = originalNow;
    loaded.cleanup();
  }
});
