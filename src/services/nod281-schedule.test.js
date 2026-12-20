"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const prismaPath = require.resolve("../prisma");
require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: {} };
const { buildTeamSchedule } = require("./team-schedule-service");

function scheduleFixture(region) {
  const calls = [];
  const empty = { async findMany() { return []; } };
  const db = {
    systemSetting: { async findUnique() { return null; } },
    teamProjectionCoverage: { async findUnique() { return { agencyId: "a", responseCoverageFrom: new Date(0), dialogCoverageFrom: new Date(0) }; } },
    creatorAccount: empty, agencyMember: empty, teamCoverageSession: empty, teamShift: empty, teamResponseCase: empty,
    workspaceSetting: {
      async findUnique() { return (await region()).find(row => row.key === "timezone"); },
      async findMany(args) { calls.push(args); return region(); },
    },
  };
  return {
    calls, read: async () => (await buildTeamSchedule({ agencyId: "a", now: new Date("2026-12-20T12:00Z"), db })).context,
  };
}
test("ST-03 | one regional read, outage cannot substitute UTC, retry preserves the real zone", async () => {
  let down = true;
  const f = scheduleFixture(() => {
    if (down) throw Error("sensitive SQL diagnostic");
    return [{ key: "timezone", value: "America/Los_Angeles" }];
  });
  await assert.rejects(f.read(), e => e.code === "TEAM_SCHEDULE_REGION_UNAVAILABLE" && e.status === 503 && !e.message.includes("sensitive"));
  down = false;
  assert.equal((await f.read()).workspaceTimezone, "America/Los_Angeles");
  assert.equal(f.calls.length, 2);
  for (const { where } of f.calls) {
    assert.equal(where.agencyId, "a");
    assert.deepEqual([...where.key.in].sort(), ["dateFormat", "timeFormat", "timezone"]);
  }
});
test("ST-03 | defaults only on confirmed absence and explicit UTC, preserving legacy objects", async () => {
  for (const row of [[], [{ key: "timezone", value: "UTC" }]]) {
    const region = await scheduleFixture(() => row).read();
    assert.equal(region.workspaceTimezone, "UTC");
    assert.equal(region.timeFormat, "24h");
    assert.equal(region.dateFormat, "DD.MM.YYYY");
  }
  for (const value of [{ timezone: "Europe/Kyiv" }, { value: "Europe/Kyiv" }]) {
    assert.equal((await scheduleFixture(() => [{ key: "timezone", value }]).read()).workspaceTimezone, "Europe/Kyiv");
  }
});
test("ST-03 | corrupt values identify the Workspace field and never become a successful read", async () => {
  for (const [key, value] of [["timezone", null], ["timezone", "Europe/Atlantis"], ["timezone", {}], ["timezone", " "], ["timeFormat", "25h"], ["dateFormat", "junk"]]) {
    await assert.rejects(scheduleFixture(() => [{ key, value }]).read(),
      e => e.code === "TEAM_SCHEDULE_REGION_INVALID" && e.status === 422 && e.message.includes(key) && e.message.includes("Workspace"));
  }
});
test("ST-10 | all six format combinations are passed through with the same regional context", async () => {
  for (const dateFormat of ["DD.MM.YYYY", "YYYY-MM-DD", "MM.DD.YYYY"]) for (const timeFormat of ["12h", "24h"]) {
    const region = { timezone: "Europe/Warsaw", dateFormat, timeFormat };
    const f = scheduleFixture(() => Object.entries(region).map(([key, value]) => ({ key, value })));
    const response = await f.read();
    assert.equal(response.dateFormat, dateFormat);
    assert.equal(response.timeFormat, timeFormat);
    assert.equal(response.workspaceTimezone, region.timezone);
    assert.equal(f.calls.length, 1);
  }
});
