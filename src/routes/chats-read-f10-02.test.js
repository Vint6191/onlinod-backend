"use strict";
const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");
const { newCommandId } = require("../services/conversation-storage/common");

// Real HTTP routers, membership scopes, device binding and role/override resolution.
// Replace the two persistence ports only. A forbidden request must not invoke
// the archive at all, even when a write would return a populated CRM snapshot.
let server, url, membership, deviceId, roleOverrides, calls;
const standard = {
  id: "member", userId: "user", agencyId: "agency", role: "CHATTER",
  roleKey: "analyst", assignedCreators: ["creator"], accessEpoch: 1, permissions: {},
};
const db = {
  creatorAccount: { async findFirst({ where }) {
    return where.id === "creator" && where.agencyId === "agency"
      ? { id: where.id, agencyId: where.agencyId, remoteId: "111" } : null;
  } },
  agencyRoleOverride: { findUnique: async () => null },
  agencySubPermissionOverride: { findMany: async () => roleOverrides },
};
const archive = {
  check: async domain => calls.push(domain),
  dialogs: {
    getMessages: async () => [{ text: "fixture" }],
    count: async () => ({ messages: 1 }),
    getStatus: async () => ({}),
  },
  call: async (ctx, target, method) => {
    calls.push([target, method, ctx.canViewMoney]);
    return { text: "fixture" };
  },
};
before(async () => {
  const moduleId = require.resolve("../prisma");
  require.cache[moduleId] = { id: moduleId, filename: moduleId, loaded: true, exports: db };
  require("../services/conversation-storage/runtime").runtime = () => archive;
  const app = express();
  app.use(express.json(), (req, _res, next) => {
    req.auth = { userId: membership.userId, agencyId: membership.agencyId, membership, deviceId };
    next();
  });
  app.use("/api/dialog-intelligence", require("./dialog-intelligence"));
  app.use("/api/conversation-storage", require("./conversation-storage"));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = "http://127.0.0.1:" + server.address().port;
});
beforeEach(() => {
  membership = { ...standard };
  roleOverrides = [];
  deviceId = "device";
  calls = [];
});
after(() => server?.close());

async function request(target, method) {
  const response = target
    ? await globalThis.fetch(url + "/api/conversation-storage/creators/creator/call", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ target, method, args: [{ dialogId: "222" }], commandId: newCommandId() }),
      })
    : await globalThis.fetch(url + "/api/dialog-intelligence/creators/creator/dialogs/222/messages");
  return [response.status, await response.json()];
}
async function denied(target, method, code = "CHATS_READ_FORBIDDEN", status = 403) {
  const [actual, body] = await request(target, method);
  assert.equal(actual, status);
  assert.equal(body.code, code);
  assert.equal(body.ok, false);
  assert.deepEqual(calls, []);
}
test("F10-02 analyst cannot read stored dialog-intelligence messages", async () => denied());
for (const [target, method] of [
  ["messages", "getMessages"], ["messages", "getMessagePage"], ["messages", "getState"],
  ["history", "readPage"], ["stats", "getThreadRow"], ["readModels", "listMediaUsageRows"],
  ["crmProfiles", "getPanelSnapshot"], ["crmProfiles", "updateProfile"],
  ["campaignProfiles", "readPage"], ["analysis", "readNextPage"], ["analysis", "beginReplies"],
  ["persona", "get"], ["receipts", "lookupReceipt"],
]) {
  test(`F10-02 analyst cannot open ${target}.${method}`, async () => denied(target, method));
}
test("F10-02 a revoked sub-permission takes effect for the next archive request", async () => {
  membership.roleKey = "supervisor";
  const [status, body] = await request();
  assert.equal(status, 200);
  assert.equal(body.items[0].text, "fixture");
  assert.deepEqual(calls, ["dialogs"]);
  calls.length = 0;
  roleOverrides = [{ subPermKey: "chats.read", value: false }];
  await denied();
  await denied("history", "readPage");
});
test("F10-02 direct flat and nested restrictions take precedence over a role grant", async () => {
  membership.roleKey = "manager";
  for (const permissions of [{ "chats.read": false }, { chats: { read: false } }]) {
    membership.permissions = permissions;
    await denied("crmProfiles", "getPanelSnapshot");
  }
});
test("F10-02 explicit analyst read grant works; financial access is still resolved separately", async () => {
  roleOverrides = [{ subPermKey: "chats.read", value: true }];
  membership.permissions = { "money.view_earnings": false };
  assert.equal((await request("crmProfiles", "getPanelSnapshot"))[0], 200);
  assert.deepEqual(calls, [["crmProfiles", "getPanelSnapshot", false]]);
});
test("F10-02 read grant still requires the creator assignment and a bound device", async () => {
  membership.permissions = { "chats.read": true };
  membership.assignedCreators = [];
  await denied("messages", "getMessages", "CREATOR_ACCESS_FORBIDDEN");
  membership.assignedCreators = ["creator"];
  deviceId = null;
  await denied("messages", "getMessagePage", "DEVICE_BOUND_TOKEN_REQUIRED", 401);
});
test("F10-02 non-conversation identity, quota status and daily aggregates keep their existing scope", async () => {
  for (const [target, method] of [
    ["scope", "getIdentity"], ["messages", "getStatus"], ["readModels", "getDailyMessageMetricsRows"],
    ["stats", "emptyCrmStats"],
  ]) {
    assert.equal((await request(target, method))[0], 200);
    assert.deepEqual(calls.pop(), [target, method, undefined]);
  }
  membership.assignedCreators = [];
  await denied("scope", "getIdentity", "CREATOR_ACCESS_FORBIDDEN");
});
