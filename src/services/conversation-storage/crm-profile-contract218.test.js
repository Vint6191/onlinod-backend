"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { CrmRepository } = require("./crm-repository");

const ctx = { creatorId: "creator", agencyId: "agency", scopeId: "scope", actorId: "member", deviceId: "device" };
// Public mutation policy tests. Native PostgreSQL acceptance separately covers
// transaction/receipt SQL, replay, pagination and the installed store catalog.
function fixture({ profile = {}, revision = 3, versions = {}, manual = [] } = {}) {
  const before = { profile: structuredClone(profile), revision, field_versions: versions, manual_fields: manual };
  const writes = [];
  let payload;
  const tx = { $executeRawUnsafe: async (sql, ...params) => { writes.push({ sql, params }); return 1; } };
  const crm = new CrmRepository(tx, {});
  crm.command = async (_ctx, _id, value, fn) => { payload = value; return fn(tx); };
  crm.ensure = async () => before;
  crm.touch = async () => undefined;
  crm.getPanelSnapshot = async () => ({ ok: true, creatorId: ctx.creatorId, dialogId: "42", profile: { revision: revision + 1 } });
  return { crm, tx, writes, payload: () => payload };
}

test("legacy CRM aliases use their matching field bases without changing receipt identity", async () => {
  const f = fixture({ versions: { preferredName: 2, manualAlias: 1 } });
  const fieldBaseRevisions = { fanName: 2, fanUsername: 1 };
  const value = await f.crm.updateProfile(ctx, { dialogId: "42", baseRevision: 3,
    patch: { fanName: "Preferred", fanUsername: "Operator alias" }, fieldBaseRevisions }, "command");
  assert.equal(value.mutation.committedRevision, 4);
  assert.deepEqual(f.payload().fieldBaseRevisions, fieldBaseRevisions);
  assert.deepEqual(f.payload().patch, { preferredName: "Preferred", manualAlias: "Operator alias" });
  const saved = JSON.parse(f.writes[0].params[3]);
  assert.equal(saved.preferredName, "Preferred"); assert.equal(saved.manualAlias, "Operator alias");
});

test("a stale legacy alias still conflicts with a newer edit to its canonical field", async () => {
  const f = fixture({ versions: { preferredName: 2 } });
  await assert.rejects(f.crm.updateProfile(ctx, { dialogId: "42", baseRevision: 3,
    patch: { fanName: "Stale" }, fieldBaseRevisions: { fanName: 1 } }, "command"), { code: "CRM_EDIT_CONFLICT" });
  assert.equal(f.writes.length, 0);
});

test("contradictory legacy and canonical field bases reject without applying either edit", async () => {
  const f = fixture();
  await assert.rejects(f.crm.updateProfile(ctx, { dialogId: "42", baseRevision: 3,
    patch: { fanName: "Legacy", preferredName: "Canonical" }, fieldBaseRevisions: { fanName: 1, preferredName: 2 } }, "command"),
  { code: "CRM_FIELD_BASE_INVALID" });
  assert.equal(f.writes.length, 0);
});

test("matching alias and canonical field bases remain compatible", async () => {
  const f = fixture({ versions: { preferredName: 2 } });
  await f.crm.updateProfile(ctx, { dialogId: "42", baseRevision: 3,
    patch: { fanName: "Name" }, fieldBaseRevisions: { fanName: 2, preferredName: 2 } }, "command");
  assert.equal(f.writes.length, 1);
});

test("malformed field bases cannot fall back to the broader profile revision", async () => {
  for (const invalid of [null, false, "2", -1, 4, 1.5]) {
    const f = fixture();
    await assert.rejects(f.crm.updateProfile(ctx, { dialogId: "42", baseRevision: 3,
      patch: { preferredName: "Name" }, fieldBaseRevisions: { preferredName: invalid } }, "command"),
    { code: "CRM_FIELD_BASE_INVALID" });
    assert.equal(f.writes.length, 0);
  }
});

test("either manual USD budget bound protects the existing pair and preserves unrelated AI facts", async () => {
  for (const profile of [{ budgetMin: null, budgetMax: 10 }, { budgetMin: 50, budgetMax: null }]) {
    const manual = [profile.budgetMin === null ? "budgetMax" : "budgetMin"];
    const f = fixture({ profile: { ...profile, fanCity: "Old city" }, manual });
    await f.crm.applyAiPatch(ctx, "42", { budgetMin: 20, budgetMax: 30, fanCity: "Lisbon" }, f.tx);
    const saved = JSON.parse(f.writes[0].params[2]);
    assert.equal(saved.budgetMin, profile.budgetMin); assert.equal(saved.budgetMax, profile.budgetMax);
    assert.equal(saved.fanCity, "Lisbon");
  }
});

test("AI may replace an unprotected budget with unknown or explicit USD zero", async () => {
  for (const value of [null, 0]) {
    const f = fixture({ profile: { budgetMin: 20, budgetMax: 30 } });
    await f.crm.applyAiPatch(ctx, "42", { budgetMin: value, budgetMax: value }, f.tx);
    const saved = JSON.parse(f.writes[0].params[2]);
    assert.equal(saved.budgetMin, value); assert.equal(saved.budgetMax, value);
  }
});

test("manual protection does not admit an invalid AI budget result", async () => {
  const f = fixture({ profile: { budgetMin: null, budgetMax: 10 }, manual: ["budgetMax"] });
  await assert.rejects(f.crm.applyAiPatch(ctx, "42", { budgetMin: 30, budgetMax: 20, fanCity: "Lisbon" }, f.tx),
  { code: "CRM_BUDGET_INVALID" });
  assert.equal(f.writes.length, 0);
});
