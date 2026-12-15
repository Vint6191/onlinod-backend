"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  finalizeCampaignFanRefreshJob,
  recordCampaignFanRefreshJobFailure,
  _test,
} = require("./campaign-fan-refresh-queue-service");

function terminalDb(demandCount, rawResult, calls) {
  const demands = Array.from({ length: demandCount }, (_, index) => ({
    id: `demand-${index + 1}`,
    creatorId: "creator-1",
    onlyFansUserId: `fan-${index + 1}`,
    requestedRevision: 1,
    activeRefreshRevision: 1,
    activeRefreshJobId: "refresh-job-1",
    retryAttempts: 0,
  }));
  const count = (key) => {
    calls.total += 1;
    calls[key] = (calls[key] || 0) + 1;
  };
  return {
    async $executeRawUnsafe() { count("execute"); return 1; },
    async $queryRawUnsafe(sql, ...args) {
      count("raw");
      if (/SELECT clock_timestamp\(\)/.test(sql)) return [{ authorityNow: new Date("2040-03-01T00:00:00.000Z") }];
      if (/INSERT INTO "SubscriberDirectoryMaintenanceSignal"/.test(sql)) {
        assert.equal(args[3], "DERIVED_PLANNING");
        assert.equal(args[5], "CAMPAIGN_FAN_REFRESH_SETTLED");
        return [{ id: "derived-wake", creatorId: args[2], kind: args[3] }];
      }
      if (/FROM "CreatorFanRefreshDemand" WHERE "activeRefreshJobId"/.test(sql) && /FOR UPDATE/.test(sql)) return demands.map((row) => ({ id: row.id }));
      if (/INSERT INTO "CampaignFanRefreshPromotionSignal"/.test(sql) && /ON CONFLICT \("creatorId"\)/.test(sql)) {
        assert.match(sql, /LEAST\("CampaignFanRefreshPromotionSignal"\."dueAt", EXCLUDED\."dueAt"\)/);
        assert.match(sql, /RETURNING "dueAt", "revision"/);
        return [{ dueAt: args[3], revision: 1 }];
      }
      if (/transitionCampaignFanRefreshTerminalSetBased/.test("transitionCampaignFanRefreshTerminalSetBased") && /planned_delta AS/.test(sql) && /coverage_update AS/.test(sql)) {
        assert.match(sql, /ORDER BY d\."id" ASC[\s\S]*FOR UPDATE OF d/);
        assert.match(sql, /CROSS JOIN LATERAL[\s\S]*LIMIT 1 FOR UPDATE OF w/);
        assert.equal(args[3], "creator-1");
        assert.match(sql, /"retryAttempts" = GREATEST\(d\."retryAttempts" \+ 1, \(\$7::jsonb->d\."onlyFansUserId"->>'attempts'\)::int\)/);
        assert.match(sql, /'QUARANTINED'/);
        assert.match(sql, /CAMPAIGN_FAN_VALUE_REFRESH_PENDING/);
        assert.match(sql, /CAMPAIGN_FAN_VALUE_REFRESH_PARTIAL/);
        assert.equal(args[0], "refresh-job-1");
        assert.ok(args[1] instanceof Date);
        assert.equal(typeof args[2], "string");
        const selected = demands.filter(row => args[4] == null || args[4].includes(row.onlyFansUserId)).slice(0, rawResult.applied);
        return [{ ...rawResult, failedFanIds: selected.map(row => row.onlyFansUserId),
          quarantinedFanIds: args[5] ? selected.map(row => row.onlyFansUserId) : [] }];
      }
      throw new Error(`unexpected raw SQL in A20.5 terminal topology harness: ${sql.slice(0, 140)}`);
    },
    creatorFanRefreshDemand: {
      async findMany() { count("demand.findMany"); return demands.map((row) => ({ ...row })); },
      async update() { count("demand.update"); throw new Error("production terminal path must not call per-demand update"); },
    },
    creatorCampaignFanRefreshWork: {
      async updateMany() { count("work.updateMany"); throw new Error("production terminal path must not call per-demand work updateMany"); },
    },
    creatorCampaignCollectionState: {},
  };
}

for (const demandCount of [1, 20, 50]) {
  test(`A20.5 finalize keeps bounded terminal topology for ${demandCount} demands`, async () => {
    const calls = { total: 0 };
    const db = terminalDb(demandCount, {
      coverageTransitionLost: 0,
      applied: demandCount,
      workTransitioned: demandCount,
      coverageRunsUpdated: 1,
    }, calls);
    const result = await finalizeCampaignFanRefreshJob({
      db,
      job: { id: "refresh-job-1", jobKey: "fan_data_point_refresh", agencyId: "agency-1", creatorId: "creator-1" },
      result: {},
    });
    assert.equal(result.applied, demandCount);
    assert.deepEqual(result.failedFanIds, Array.from({ length: demandCount }, (_, i) => `fan-${i + 1}`));
    assert.deepEqual(result.quarantinedFanIds, []);
    assert.equal(result.workTransitioned, demandCount);
    assert.equal(result.topology, "set_based_v1");
    assert.equal(calls.raw, 6, "row lock, clocks, terminal CTE, debt and derived wakes remain constant");
    assert.equal(calls["demand.findMany"], 1);
    assert.equal(calls["demand.update"] || 0, 0);
    assert.equal(calls["work.updateMany"] || 0, 0);
    assert.equal(calls.total, 8, "campaign authority + terminal + durable-signal topology must not grow with demand count");
  });
}

for (const demandCount of [1, 20, 50]) {
  test(`A20.5 terminal failure keeps bounded topology for ${demandCount} demands`, async () => {
    const calls = { total: 0 };
    const db = terminalDb(demandCount, {
      coverageTransitionLost: 0,
      applied: demandCount,
      workTransitioned: demandCount,
      coverageRunsUpdated: 1,
    }, calls);
    const result = await recordCampaignFanRefreshJobFailure({
      db,
      job: { id: "refresh-job-1", jobKey: "fan_data_point_refresh", agencyId: "agency-1", creatorId: "creator-1" },
      error: new Error("provider terminal failure"),
      terminal: true,
    });
    assert.equal(result.applied, demandCount);
    assert.equal(result.failedFanIds.length, demandCount);
    assert.equal(result.workTransitioned, demandCount);
    assert.equal(result.topology, "set_based_v1");
    assert.equal(calls.raw, 6);
    assert.equal(calls.total, 8);
  });
}

test("A20.5 partial 25/50 completion terminalizes only the remaining active demands with bounded topology", async () => {
  const calls = { total: 0 };
  const db = terminalDb(25, {
    coverageTransitionLost: 0,
    applied: 25,
    workTransitioned: 25,
    coverageRunsUpdated: 1,
  }, calls);
  const result = await finalizeCampaignFanRefreshJob({
    db,
    job: { id: "refresh-job-1", jobKey: "fan_data_point_refresh", agencyId: "agency-1", creatorId: "creator-1" },
    result: { items: 25 },
  });
  assert.equal(result.applied, 25);
  assert.equal(result.topology, "set_based_v1");
  assert.equal(calls.total, 8);
});

test("A20.5 terminal transition fails closed when current coverage cannot absorb the planned decrement", async () => {
  const calls = { total: 0 };
  const db = terminalDb(20, {
    coverageTransitionLost: 1,
    applied: 0,
    workTransitioned: 0,
    coverageRunsUpdated: 0,
  }, calls);
  await assert.rejects(
    () => finalizeCampaignFanRefreshJob({
      db,
      job: { id: "refresh-job-1", jobKey: "fan_data_point_refresh", agencyId: "agency-1", creatorId: "creator-1" },
    }),
    /CAMPAIGN_FAN_REFRESH_TERMINAL_COVERAGE_TRANSITION_LOST/,
  );
  assert.equal(calls.raw, 3);
});

test("A20.5 source keeps terminal demand/work locks deterministic and retry/quarantine bounded", () => {
  const source = fs.readFileSync(path.join(__dirname, "campaign-fan-refresh-queue-service.js"), "utf8");
  assert.match(source, /transitionCampaignFanRefreshTerminalSetBased[\s\S]*ORDER BY d\."id" ASC[\s\S]*FOR UPDATE OF d/);
  assert.match(source, /work_before AS \([\s\S]*ORDER BY w\."id" ASC[\s\S]*FOR UPDATE OF w/);
  assert.match(source, /"retryAttempts" = GREATEST\(d\."retryAttempts" \+ 1, \(\$7::jsonb->d\."onlyFansUserId"->>'attempts'\)::int\)/);
  assert.match(source, /CAMPAIGN_FAN_REFRESH_MAX_RETRIES/);
  assert.match(source, /CAMPAIGN_FAN_REFRESH_TERMINAL_COVERAGE_TRANSITION_LOST/);
  assert.match(source, /supportsSetBasedCampaignFanRefreshTerminal\(db\)/);
  assert.equal(_test.supportsSetBasedCampaignFanRefreshTerminal({
    $queryRawUnsafe() {},
    $executeRawUnsafe() {},
    creatorFanRefreshDemand: { findMany() {} },
    creatorCampaignFanRefreshWork: { updateMany() {} },
    creatorCampaignCollectionState: {},
  }), true);
});


