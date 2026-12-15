"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const {
  ZONES, PUBLIC_PERMISSION_KEYS, publicPermissionZones, resolveEffectivePermissions, canUsePermission,
} = require("./team-access-control");
const db = {
  agencyRoleOverride: { findUnique: async () => null },
  agencySubPermissionOverride: { findMany: async () => [] },
};
test("F10-02 · role editor lists each declared capability exactly once", () => {
  const expected = ZONES.flatMap(z => z.permissions.map(p => p.key)).sort();
  assert.deepEqual([...PUBLIC_PERMISSION_KEYS].sort(), expected);
  const exposed = publicPermissionZones().flatMap(z => z.permissions);
  assert.deepEqual(exposed.map(p => p.key).sort(), expected);
  assert.equal(new Set(expected).size, expected.length);
  for (const key of ["chats.reply","chats.mass_message","chats.schedule","content.manage","content.delete_posts"]) {
    assert.equal(exposed.find(p => p.key === key).ofInterfaceOnly, true, key);
  }
  assert.equal(exposed.find(p => p.key === "chats.read").ofInterfaceOnly, undefined);
});
for (const [name, permissions, expected] of [
  ["nested denial", { chats: { read: false } }, false],
  ["flat over nested", { "chats.read": false, chats: { read: true } }, false],
  ["nested grant", { chats: { read: true } }, true],
]) test("F10-02 · effective flags and backend agree for " + name, async () => {
  const member = { agencyId: "a", role: "OPERATOR", roleKey: expected ? "analyst" : "chatter", permissions };
  const resolved = await resolveEffectivePermissions({ member, db });
  assert.equal(resolved["chats.read"], expected);
  assert.equal(await canUsePermission({ member, key: "chats.read", db }), expected);
});

test("F10-02 · every declared key follows grant, deny and reset in the role and session", async () => {
  const member = { agencyId: "a", role: "OPERATOR", roleKey: "analyst" };
  const defaults = await resolveEffectivePermissions({ member, db });
  for (const { key } of ZONES.flatMap(zone => zone.permissions)) {
    assert.ok(PUBLIC_PERMISSION_KEYS.includes(key), key);
    for (const value of [true, false, null]) {
      const current = {
        ...db, agencySubPermissionOverride: { findMany: async ({ where }) => {
          assert.deepEqual(where, { agencyId: "a", roleKey: "analyst" });
          return value === null ? [] : [{ subPermKey: key, value }];
        } },
      };
      const expected = value ?? defaults[key];
      const flags = await resolveEffectivePermissions({ member, db: current });
      assert.equal(flags[key], expected, key);
      assert.equal(await canUsePermission({ member, key, db: current }), expected, key);
      assert.deepEqual(flags, { ...defaults, [key]: expected });
    }
  }
});
