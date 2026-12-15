"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const prismaPath = require.resolve("../prisma");
require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: {} };
const { hasBroadCreatorAccess, canAccessCreator, allowedCreatorScope } = require("../middleware/automation-permissions");
const { normalizeAssignedCreators, assignedCreatorsForStorage, validateAssignedCreators } = require("./team-access-control");
const { memberToClient, assertActorCanGrantCreatorScope } = require("./team-administration-service");
const { memberHasCurrentCreatorAccess } = require("./team-pending-read-service");
const { listAccessibleCreatorRows } = require("./desktop-bootstrap-service");

const restricted = { id: "m", agencyId: "a", role: "MANAGER", roleKey: "manager", assignedCreators: null };
const empty = { mode: "scoped", creatorIds: [] };

test("F10-03 NULL or missing non-owner scope is empty for membership and billing", async () => {
  for (const assignedCreators of [null, undefined]) {
    const member = { ...restricted, assignedCreators };
    assert.equal(hasBroadCreatorAccess(member), false);
    assert.equal(canAccessCreator(member, "c"), false);
    assert.deepEqual(await allowedCreatorScope({ agencyId: "a", member, db: {} }),
      { broad: false, creatorIds: [], creator: null });
  }
});

test("F10-03 normalization and storage never convert an absent grant to all", async () => {
  for (const assignedCreators of [null, undefined]) {
    assert.deepEqual(normalizeAssignedCreators(assignedCreators), empty);
    assert.deepEqual(assignedCreatorsForStorage(assignedCreators), []);
    assert.deepEqual(await validateAssignedCreators({ agencyId: "a", assignedCreators, db: {} }),
      { ok: true, value: [], normalized: empty });
  }
});

test("F10-03 membership DTO and delegation agree on no models", () => {
  const row = memberToClient(restricted);
  assert.deepEqual(row.creatorAccess, empty);
  assert.deepEqual(row.assignedCreators, []);
  for (const assignedCreators of ["all", ["c"]]) {
    assert.throws(() => assertActorCanGrantCreatorScope({ actorMember: restricted, assignedCreators }),
      { code: "CREATOR_SCOPE_ESCALATION" });
  }
});

test("F10-03 Desktop catalog has an empty filter even for a creator named __none__", async () => {
  const creators = [{ id: "c" }, { id: "__none__" }];
  const db = { creatorAccount: { findMany: async ({ where }) => creators.filter(c => !where.id || where.id.in.includes(c.id)) } };
  assert.deepEqual(await listAccessibleCreatorRows({ db, agencyId: "a", member: restricted }), []);
  const member = { ...restricted, assignedCreators: ["c"] };
  assert.deepEqual(await listAccessibleCreatorRows({ db, agencyId: "a", member }), [{ id: "c" }]);
});

test("F10-03 operational pending ownership follows the role and explicit assignment", () => {
  assert.equal(memberHasCurrentCreatorAccess(restricted, "c"), false);
  for (const owner of [{ ...restricted, role: "OWNER" }, { ...restricted, roleKey: "owner" }]) {
    assert.equal(canAccessCreator(owner, "c"), true);
    assert.equal(memberHasCurrentCreatorAccess(owner, "c"), true);
    assert.equal(memberHasCurrentCreatorAccess({ ...owner, deactivatedAt: new Date() }, "c"), false);
    assert.equal(memberToClient(owner).assignedCreators, "all");
  }
});

test("F10-03 explicit all and assigned lists retain their meanings", () => {
  for (const assignedCreators of ["all", { mode: "all" }, { all: true }]) {
    const member = { ...restricted, assignedCreators };
    assert.equal(hasBroadCreatorAccess(member), true);
    assert.equal(normalizeAssignedCreators(assignedCreators).mode, "all");
    assert.equal(memberHasCurrentCreatorAccess(member, "c"), true);
  }
  for (const assignedCreators of [["c"], { ids: ["c"] }, { mode: "scoped", creatorIds: ["c"] }]) {
    const member = { ...restricted, assignedCreators };
    assert.equal(hasBroadCreatorAccess(member), false);
    assert.equal(canAccessCreator(member, "c"), true);
    assert.equal(canAccessCreator(member, "d"), false);
    assert.deepEqual(assignedCreatorsForStorage(assignedCreators), ["c"]);
  }
});
