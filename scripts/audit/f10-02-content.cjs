"use strict";
// Disposable localhost database only. Installs no schema, commits test rows.
// NOD_CONTENT_TEST_URL=postgresql://...@127.0.0.1:.../nod273_content_test node scripts/audit/f10-02-content.cjs
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const express = require("express");
const url = new URL(process.env.NOD_CONTENT_TEST_URL);
assert.ok(["postgresql:", "postgres:"].includes(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
assert.ok(url.pathname === "/nod273_content_test" && !url.search);
process.env.DATABASE_URL = url.href;
const db = require("../../src/prisma");
const { assertTeamControlPlaneWriteAdmission, authorizeCreatorAccountWrite } = require("../../src/services/database-write-contract-service");
const { executeManagementCommand } = require("../../src/services/management-command-service");
const gate = require("../../src/services/of-request-gate-service");

async function fixture(allowed) {
  return db.$transaction(async tx => {
    await assertTeamControlPlaneWriteAdmission(tx);
    await authorizeCreatorAccountWrite(tx);
    const agency = await tx.agency.create({ data: { name: "F10-02", trialEndsAt: new Date("2099-01-01") } });
    const agencyId = agency.id;
    const owner = await tx.user.create({ data: { email: randomUUID() + "@example.test", passwordHash: "fixture" } });
    await tx.agencyMember.create({ data: { agencyId, userId: owner.id, role: "OWNER", roleKey: "owner", assignedCreators: "all" } });
    const user = await tx.user.create({ data: { email: randomUUID() + "@example.test", passwordHash: "fixture" } });
    const userId = user.id;
    const creator = await tx.creatorAccount.create({ data: { agencyId, displayName: "Model", status: "READY" } });
    const creatorId = creator.id;
    const membership = await tx.agencyMember.create({ data: {
      agencyId, userId, role: "OPERATOR", roleKey: "chatter", assignedCreators: [creatorId],
      permissions: { "content.manage_vault": true, "content.delete_posts": allowed,
        "chats.mass_message": true, "chats.schedule": allowed },
    } });
    const lastSeenAt = new Date();
    const device = await tx.workerDevice.create({ data: { agencyId, userId, lastSeenAt } });
    const deviceId = device.id;
    await tx.deviceCreatorBinding.create({ data: { agencyId, creatorId, deviceId, sessionReadReady: true, sessionWriteReady: true, lastSeenAt } });
    await tx.creatorMediaAsset.create({ data: { agencyId, creatorId, mediaId: "12", catalogActive: true } });
    await tx.$executeRawUnsafe("SET CONSTRAINTS ALL IMMEDIATE");
    return { agencyId, userId, membership, deviceId, creatorId };
  });
}

async function check(allowed) {
  const { agencyId, userId, membership, deviceId, creatorId } = await fixture(allowed);
  const app = express();
  app.use(express.json(), (req, res, next) => {
    // A fixed principal per fixture replaces login only. Real product middleware,
    // HTTP handlers, leases, commands and PostgreSQL commits run below.
    req.auth = { agencyId, userId, membership, deviceId };
    next();
  });
  app.use("/mass", require("../../src/routes/programmatic-of-writes"));
  app.use("/gate", require("../../src/routes/of-request-gate"));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  async function post(path, body, status) {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ creatorId, deviceId, ...body }),
    });
    const result = await response.json();
    assert.equal(response.status, status, path + " " + (result.code || ""));
    return result;
  }
  try {
    const permit = await post("/gate/acquire", {
      operation: "vault.hideMedia", priority: "critical_write", capability: "write",
      physicalRequest: { method: "PUT", path: "/api2/v2/vault/media/hidden" },
    }, allowed ? 200 : 403);
    if (allowed) await post("/gate/cancel", { permitId: permit.permitId, capability: "write" }, 200);
    else assert.equal(permit.code, "VAULT_DELETE_FORBIDDEN");

    const command = { commandId: randomUUID(), targetId: creatorId, action: "media.delete", payload: { mediaIds: ["12"] } };
    const execute = () => executeManagementCommand({ db, agencyId, userId, actorMember: membership, deviceId, input: command });
    if (allowed) {
      assert.equal((await execute()).result.deleted, 1);
      assert.equal((await execute()).replayed, true);
    } else await assert.rejects(execute(), { status: 403, code: "MANAGEMENT_PERMISSION_REVOKED" });
    const receipts = await db.$queryRawUnsafe('SELECT "id" FROM "ManagementCommandReceipt" WHERE "agencyId"=$1 AND "action"=$2', agencyId, command.action);
    assert.equal(receipts.length, +allowed);
    assert.equal(await db.creatorMediaAsset.count({ where: { agencyId, creatorId } }), allowed ? 0 : 1);
    console.log("PASS F10-02 Vault gate, media.delete and SQL receipt", { allowed, receipts: receipts.length });

    const request = { authorityVersion: "MASS_NATIVE_V3", operation: "CREATE", requestKey: randomUUID() };
    if (!allowed) {
      await post("/mass/mass-native/preflight", { ...request, scheduled: true }, 403);
      await post("/mass/mass-native/preflight", request, 426);
      assert.equal(await db.automationDelivery.count({ where: { agencyId, creatorId } }), 0);
    }
    const body = { ...request, scheduled: allowed };
    const grant = await post("/mass/mass-native/preflight", body, 200);
    const second = await post("/mass/mass-native/preflight", body, 200);
    assert.equal(second.writeId, grant.writeId);
    const rows = await db.automationDelivery.findMany({ where: { agencyId, creatorId }, select: { status: true, payload: true } });
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payload.nativeScheduled, allowed);
    assert.equal(rows[0].status, "COMMITTING");
    console.log("PASS F10-02 native MASS timing and duplicate preflight", { scheduled: allowed, rows: rows.length });
  } finally { await new Promise(resolve => server.close(resolve)); }
}

(async () => { await check(false); await check(true); })()
  .catch(error => { console.error(error); process.exitCode = 1; })
  .finally(async () => { await gate.stopOfRequestGate(); await db.$disconnect(); });
