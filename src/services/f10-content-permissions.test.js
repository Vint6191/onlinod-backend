"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { once } = require("node:events");
const { installTrialBillingRows } = require("../../scripts/test-support/billing-execution-fixture");

const db = {
  workerDevice: { findFirst: async ({ where }) => ({ ...where, lastSeenAt: new Date() }) },
  creatorAccount: { findFirst: async ({ where }) => ({ ...where, status: "READY" }) },
  deviceCreatorBinding: { findFirst: async () => ({ id: "binding" }) },
};
installTrialBillingRows(db);
const id = require.resolve("../prisma");
require.cache[id] = { id, filename: id, loaded: true, exports: db };
const gate = require("./of-request-gate-service");
const member = permissions => ({ id: "m", userId: "u", agencyId: "a", accessEpoch: 7, role: "OPERATOR",
  roleKey: "chatter", assignedCreators: ["c"], permissions });
const hide = { "content.delete_posts": true, "content.manage_vault": true };

test("F10-02 Vault hide checks deletion and existing projection permissions, by key and physical request", async () => {
  const acquire = (operation, permissions, physicalRequest) => gate.acquireOfRequestSlot({
    userId: "u", agencyId: "a", deviceId: "d", member: member(permissions), creatorId: "c",
    priority: "critical_write", capability: "write", operation, physicalRequest, timeoutMs: 5000,
  });
  gate._test.reset();
  try {
    for (const key of Object.keys(hide)) {
      const denied = { ...hide, [key]: false };
      await assert.rejects(acquire("vault.hideMedia", denied), { status: 403, code: "VAULT_DELETE_FORBIDDEN" });
      await assert.rejects(acquire("other", denied, { method: "PUT", path: "/api2/v2/vault/media/hidden/" }),
        { status: 403, code: "VAULT_DELETE_FORBIDDEN" });
    }
    assert.ok((await acquire("vault.hideMedia", hide)).permitId);
  } finally { gate._test.reset(); }
});

test("F10-02 media.delete requires both rights in the live command authority, with unchanged ordinary metadata controls", async () => {
  const { permission } = require("./human-control-command-service");
  const { assertManagementCommitAuthority } = require("./management-commit-authority-service");
  const check = (action, permissions) => assertManagementCommitAuthority({
    tx: { agencyMember: { findFirst: async () => member(permissions) } }, agencyId: "a", actorMember: member(hide),
    permissionKey: permission({ action }), creatorIds: ["c"], creatorRowsAlreadyLocked: true, agencyAlreadyLocked: true,
  });
  for (const key of Object.keys(hide)) {
    await assert.rejects(check("media.delete", { ...hide, [key]: false }), { status: 403, code: "MANAGEMENT_PERMISSION_REVOKED" });
  }
  assert.equal((await check("media.delete", hide)).member.id, "m");
  assert.equal((await check("media.metadata", { ...hide, "content.delete_posts": false })).member.id, "m");
});

test("F10-02 native MASS HTTP checks the schedule declaration while preserving immediate sends and cancellation", async t => {
  const authority = require("./programmatic-of-write-authority-service");
  const permits = [];
  t.mock.method(authority, "authorizeNativeMassWrite", async input => { permits.push(input); return { ok: true }; });
  const app = express();
  const rights = { "chats.mass_message": true, "chats.schedule": false };
  app.use(express.json(), (req, res, next) => {
    req.auth = { agencyId: "a", userId: "u", deviceId: "d", membership: member(rights) };
    next();
  }, require("../routes/programmatic-of-writes"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise(resolve => server.close(resolve)));
  async function call(body) {
    const response = await globalThis.fetch(`http://127.0.0.1:${server.address().port}/mass-native/preflight`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ creatorId: "c", deviceId: "d", authorityVersion: "MASS_NATIVE_V3", requestKey: "request",
        operation: "CREATE", ...body }),
    });
    await response.json();
    return response.status;
  }
  assert.equal(await call({ scheduled: true }), 403);
  assert.equal(await call({ scheduled: "false" }), 400);
  assert.equal(await call({}), 426);
  assert.equal(permits.length, 0);
  assert.equal(await call({ scheduled: false }), 200);
  assert.equal(permits.at(-1).scheduled, false);
  assert.equal(await call({ operation: "CANCEL", queueId: "42" }), 200);
  rights["chats.schedule"] = true;
  assert.equal(await call({ scheduled: true }), 200);
  assert.equal(permits.at(-1).scheduled, true);
  assert.equal(await call({ authorityVersion: "MASS_NATIVE_V2" }), 200);
  rights["chats.mass_message"] = false;
  assert.equal(await call({ scheduled: true }), 403);
});
