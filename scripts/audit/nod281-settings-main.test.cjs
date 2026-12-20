"use strict";
const { test, after } = require("node:test");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const url = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;
if (!url) {
  test("ST-03/04/06 | native PostgreSQL", { skip: "Local Core fixture required" }, () => {});
  return;
}
const target = new URL(url);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(target.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(target.pathname));
const db = new (require("@prisma/client").PrismaClient)({ datasourceUrl: url });
require.cache[require.resolve("../../src/prisma")] = { exports: db };
const { scope } = require("./analytics-traffic/fixture.cjs");
const { getWorkspaceSettings, updateWorkspaceSettings } = require("../../src/services/settings-service");
after(() => db.$disconnect());
async function fixture() {
  const id = randomUUID(), agencyId = "agency-" + id;
  await scope(db, { agencyId, creatorId: id, userId: "user-" + id });
  const member = await db.agencyMember.findUnique({ where: { id: "member-" + agencyId } });
  return { agencyId, actorUserId: member.userId, member, db };
}

test("ST-04 | name and regional fields cannot be spliced across two PostgreSQL commits", async () => {
  const f = await fixture(), agencyId = f.agencyId;
  const initial = await getWorkspaceSettings(f);
  let changed = false;
  const change = async () => {
    await db.$transaction([
      db.agency.update({ where: { id: agencyId }, data: { name: "Second" } }),
      db.workspaceSetting.create({ data: { agencyId, key: "timezone", value: "America/Los_Angeles" } }),
    ]);
    changed = true;
  };
  let release;
  const ready = new Promise(resolve => { release = resolve; });
  const race = Object.create(db);
  Object.defineProperties(race, {
    agency: { value: { findUnique: async args => {
      const first = await db.agency.findUnique(args);
      try { await change(); } finally { release(); }
      return first;
    } } },
    workspaceSetting: { value: { findMany: async args => { await ready; return db.workspaceSetting.findMany(args); } } },
    $queryRawUnsafe: {value: async (sql, ...params) => {
      const first = await db.$queryRawUnsafe(sql, ...params);
      if (!changed && sql.includes('"WorkspaceSetting"')) await change();
      return first;
    }},
  });
  const observed = await getWorkspaceSettings({ ...f, db: race });
  const latest = await getWorkspaceSettings(f);
  assert.equal(changed, true);
  assert.deepEqual(observed, initial);
  assert.equal(latest.agency.name, "Second");
  assert.equal(latest.preferences.timezone, "America/Los_Angeles");
  assert.notEqual(initial.revision, latest.revision);
});

test("ST-03 | an explicit legacy zone and a broken zone differ from an absent setting", async () => {
  const f = await fixture(), agencyId = f.agencyId;
  const first = await getWorkspaceSettings(f);
  assert.equal(first.preferences.timezone, "UTC");
  assert.equal(first.invalidFields, undefined);
  const row = await db.workspaceSetting.create({ data: { agencyId, key: "timezone", value: { value: "Europe/Warsaw" } } });
  assert.equal((await getWorkspaceSettings(f)).preferences.timezone, "Europe/Warsaw");
  await db.workspaceSetting.update({ where: { id: row.id }, data: { value: "Europe/Atlantis" } });
  const broken = await getWorkspaceSettings(f);
  assert.deepEqual(broken.invalidFields, ["timezone"]);
  assert.notEqual(broken.revision, first.revision);
});

test("ST-06 | malformed workspace fields have typed HTTP 400 errors and cannot alter valid siblings", async () => {
  const f = await fixture();
  const initial = await getWorkspaceSettings(f);
  for(const [field,value,code] of [
    ["name","  ","SETTINGS_WORKSPACE_NAME_REQUIRED"],["name","x".repeat(121),"SETTINGS_WORKSPACE_NAME_TOO_LONG"],
    ["timezone","Europe/Atlantis","SETTINGS_TIMEZONE_INVALID"],["timezone","+04:00","SETTINGS_TIMEZONE_INVALID"],
    ["dateFormat","??","SETTINGS_DATE_FORMAT_INVALID"],["timeFormat","0h","SETTINGS_TIME_FORMAT_INVALID"],
    ...["bad!", "xy", "@@", "x".repeat(65)].map(v=>["vaultUploadRecipient",v,"SETTINGS_VAULT_UPLOAD_RECIPIENT_INVALID"])
  ]) {
    await assert.rejects(updateWorkspaceSettings({...f,expectedRevision:initial.revision,patch:{name:"Uncommitted",[field]:value}}),
      {status:400,code,field});
  }
  assert.deepEqual(await getWorkspaceSettings(f),initial);
});
