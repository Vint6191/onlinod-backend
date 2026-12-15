"use strict";

// F10-02. Only run against three disposable local databases after install-all.js.
// The HTTP middleware supplies a synthetic current member, queried from the core
// database for each request. No login, remote provider, or production data.
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const express = require("express");
for (const [key, name] of [
  ["DATABASE_URL", "core"], ["DIALOGS_DATABASE_URL", "dialogs"], ["CRM_DATABASE_URL", "crm"],
]) {
  const url = new URL(process.env[key]);
  assert.ok(["postgresql:", "postgres:"].includes(url.protocol));
  assert.equal(url.hostname, "127.0.0.1");
  assert.equal(url.pathname, "/nod273_chat_" + name);
  assert.equal(url.search, "");
}
const db = require("../../src/prisma");
const writers = require("../../src/services/database-write-contract-service");
const { resolveEffectivePermissions } = require("../../src/services/team-access-control");
const { newCommandId } = require("../../src/services/conversation-storage/common");
const { databaseShutdownPort } = require("../../src/services/conversation-storage/databases");

async function seed() {
  return db.$transaction(async (tx) => {
    await writers.assertTeamControlPlaneWriteAdmission(tx);
    const agency = await tx.agency.create({ data: { name: "Local CRM test", trialEndsAt: new Date(Date.now() + 86400000) } });
    const agencyId = agency.id;
    const addMember = async (roleKey, assignedCreators) => {
      const user = await tx.user.create({ data: { email: randomUUID() + "@example.test", passwordHash: "no-login-fixture" } });
      const member = await tx.agencyMember.create({ data: {
        agencyId, userId: user.id, roleKey, role: roleKey === "owner" ? "OWNER" : "OPERATOR", assignedCreators,
      } });
      const device = await tx.workerDevice.create({ data: { agencyId, userId: user.id, lastSeenAt: new Date() } });
      return { memberId: member.id, deviceId: device.id };
    };
    const owner = await addMember("owner", "all");
    await writers.authorizeCreatorAccountWrite(tx);
    const creator = await tx.creatorAccount.create({ data: {
      agencyId, displayName: "Synthetic", remoteId: BigInt("0x" + randomUUID().replaceAll("-", "")).toString(), status: "READY",
    } });
    const analyst = await addMember("analyst", [creator.id]);
    return { owner, analyst, creatorId: creator.id, agencyId };
  });
}

async function main() {
  const { owner, analyst, creatorId, agencyId } = await seed();
  const setGrant = value => db.$transaction(async tx => {
    await writers.assertTeamControlPlaneWriteAdmission(tx);
    const key = { agencyId, roleKey: "analyst", subPermKey: "chats.read" };
    await tx.agencySubPermissionOverride.upsert({
      where: { agencyId_roleKey_subPermKey: key }, create: { ...key, value }, update: { value },
    });
  });
  const setMemberRead = value => db.$transaction(async tx => {
    await writers.assertTeamControlPlaneWriteAdmission(tx);
    await tx.agencyMember.update({
      where: { id: analyst.memberId }, data: { permissions: { chats: { read: value } } },
    });
  });
  let actor = owner;
  const app = express();
  app.use(express.json(), async (req, _res, next) => {
    try {
      const membership = await db.agencyMember.findUniqueOrThrow({ where: { id: actor.memberId } });
      req.auth = { ...actor, userId: membership.userId, agencyId, membership };
      next();
    } catch (error) { next(error); }
  });
  app.use("/api/dialog-intelligence", require("../../src/routes/dialog-intelligence"));
  app.use("/api/conversation-storage", require("../../src/routes/conversation-storage"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const base = "http://127.0.0.1:" + server.address().port + "/api/";
    const dialogId = "222";
    const call = async (target, method, args = [{ creatorId, dialogId }]) => {
      const res = target
        ? await fetch(base + "conversation-storage/creators/" + creatorId + "/call", {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ target, method, args, commandId: newCommandId() }),
          })
        : await fetch(base + "dialog-intelligence/creators/" + creatorId + "/dialogs/" + dialogId + "/messages");
      return { status: res.status, data: await res.json() };
    };
    const status = await call("messages", "getStatus");
    assert.equal(status.status, 200);
    const message = { creatorId, dialogId, messageId: "333", text: "F10-02 fixture", sender: "user",
      mediaIds: [], price: 0, createdAt: status.data.value.collectionFromAt };
    const saved = await call("messages", "upsertMessages", [[message]]);
    assert.equal(saved.status, 200, saved.data.code);
    assert.equal(saved.data.value.inserted, 1);
    const read = () => Promise.all([call(), call("messages", "getMessages"), call("crmProfiles", "getPanelSnapshot")]);
    const verify = async (expected) => {
      const results = await read();
      console.log(JSON.stringify({ expected, actual: results.map(r => r.status) }));
      assert.deepEqual(results.map(r => r.status), [expected, expected, expected]);
      const member = await db.agencyMember.findUniqueOrThrow({ where: { id: actor.memberId } });
      const flags = await resolveEffectivePermissions({ member, db });
      assert.equal(flags["chats.read"], expected === 200);
      if (expected === 403) {
        for (const result of results) {
          assert.equal(result.data.code, "CHATS_READ_FORBIDDEN");
          assert.ok(!("items" in result.data || "value" in result.data));
        }
      } else {
        assert.equal(results[0].data.items[0].text, message.text);
        assert.equal(results[1].data.value[0].text, message.text);
        assert.equal(results[2].data.value.recentMessages[0].text, message.text);
      }
    };
    await verify(200);
    actor = analyst;
    await verify(403);
    await setGrant(true);
    await verify(200);
    await setGrant(false);
    await verify(403);
    await setMemberRead(true);
    await verify(200);
    await setGrant(true);
    await setMemberRead(false);
    await verify(403);
    const edit = await call("crmProfiles", "updateProfile", [{ creatorId, dialogId, baseRevision: 0, patch: { preferredName: "blocked" } }]);
    assert.equal(edit.status, 403);
    assert.equal(edit.data.code, "CHATS_READ_FORBIDDEN");
    actor = owner;
    const panel = await call("crmProfiles", "getPanelSnapshot");
    assert.equal(panel.status, 200);
    assert.equal(panel.data.value.revision, 0);
    console.log("F10-02 OK: archive, message RPC, CRM snapshot, grant/revoke and no denied update");
  } finally {
    server.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => databaseShutdownPort(db).$disconnect());
