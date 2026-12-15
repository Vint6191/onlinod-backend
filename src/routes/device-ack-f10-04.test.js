"use strict";
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const express = require("express");
const { randomUUID } = require("node:crypto");
const fixtureId = randomUUID();
const command = { id: fixtureId, deviceId: "pc-a", agencyId: "fixture", command: "TEST" };
let server, url, deviceId, writes, postgres, stored, closeFixture;
const db = {
  deviceCommand: {
    findUnique: async ({ where }) => {
      if (where.id === "internal") throw new Error("fixture failure");
      if (where.id !== fixtureId) return null;
      return postgres ? postgres.deviceCommand.findUnique({ where }) : stored;
    },
    update: async ({ where, data }) => {
      writes++;
      assert.equal(where.id, fixtureId);
      if (postgres) return postgres.deviceCommand.update({ where, data });
      return (stored = { ...stored, ...data });
    },
  },
  workerDevice: { findFirst: async ({ where }) => where.id === "pc-a" && where.userId === "member-a" ? { id: "pc-a" } : null },
};

before(async () => {
  // Optional real command persistence on a disposable local database.
  const local = process.env.NOD273_ACK_TEST_URL;
  if (local) {
    const target = new URL(local);
    assert.ok(["127.0.0.1", "localhost"].includes(target.hostname) && /^\/nod273(_[a-z]+)?$/.test(target.pathname));
    const client = new (require("@prisma/client").PrismaClient)({ datasourceUrl: local });
    const rollback = new Error("fixture rollback");
    const ready = Promise.withResolvers(), finish = Promise.withResolvers();
    const task = client.$transaction(async tx => {
      await require("../services/database-write-contract-service").assertTeamControlPlaneWriteAdmission(tx);
      const agency = await tx.agency.create({ data: { name: "F10-04" } });
      command.agencyId = agency.id;
      await tx.deviceCommand.create({ data: command });
      ready.resolve(tx);
      await finish.promise;
      throw rollback;
    }, { timeout: 30000 }).catch(error => {
      if (error !== rollback) { ready.reject(error); throw error; }
    });
    closeFixture = async () => {
      finish.resolve();
      try { await task; } finally { await client.$disconnect(); }
    };
    postgres = await ready.promise;
  }
  const id = require.resolve("../prisma");
  require.cache[id] = { id, filename: id, loaded: true, exports: db };
  // Authentication is a fixture. The route uses the real requireAuthDevice.
  require("../middleware/auth").authRequired = (req, _res, next) => {
    req.auth = { deviceId, userId: "member-a", agencyId: command.agencyId };
    next();
  };
  stored = { ...command, ackedAt: null, result: null };
  const app = express().use(express.json()).use("/api/devices", require("./devices"));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = "http://127.0.0.1:" + server.address().port;
});
after(async () => {
  server?.close();
  await closeFixture?.();
});
async function ack(device, id = fixtureId) {
  deviceId = device;
  writes = 0;
  const res = await globalThis.fetch(url + "/api/devices/commands/" + id + "/ack", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ result: { done: true } }),
  });
  return { status: res.status, body: await res.json() };
}
for (const [name, device, id, status, code] of [
  ["device mismatch", "pc-b", fixtureId, 403, "DEVICE_IDENTITY_MISMATCH"],
  ["unbound", null, fixtureId, 401, "DEVICE_BOUND_TOKEN_REQUIRED"],
  ["missing", "pc-a", "missing", 404, "COMMAND_NOT_FOUND"],
  ["storage failure", "pc-a", "internal", 500, "COMMAND_ACK_FAILED"],
]) test("F10-04 · " + name, async () => {
  const result = await ack(device, id);
  assert.equal(writes, 0);
  const row = await db.deviceCommand.findUnique({ where: { id: fixtureId } });
  assert.equal(row.ackedAt, null);
  assert.equal(row.result, null);
  assert.equal(result.status, status);
  assert.equal(result.body.code, code);
  assert.equal(result.body.ok, false);
});
test("F10-04 · bound device can acknowledge once", async () => {
  const result = await ack("pc-a");
  assert.equal(result.status, 200);
  assert.equal(writes, 1);
  assert.deepEqual(result.body.command.result, { done: true });
  assert.ok(result.body.command.ackedAt);
});
