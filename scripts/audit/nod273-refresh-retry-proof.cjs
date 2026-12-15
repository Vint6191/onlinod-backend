"use strict";

// Explicit, disposable local PostgreSQL only. Install the core schema first.
// NOD273_REFRESH_TEST_URL=postgresql://...@127.0.0.1:.../nod273_rotation node --test scripts/audit/nod273-refresh-retry-proof.cjs
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { sha256 } = require("../../src/utils/crypto");
const target = new URL(process.env.NOD273_REFRESH_TEST_URL);
assert.ok(["postgres:", "postgresql:"].includes(target.protocol) && target.hostname === "127.0.0.1"
  && target.pathname === "/nod273_rotation" && !target.searchParams.has("host"));
process.env.DATABASE_URL = target.href;
process.env.JWT_SECRET = randomUUID() + randomUUID();
const db = require("../../src/prisma");
const auth = require("../../src/services/auth-service");
const writers = require("../../src/services/database-write-contract-service");
const express = require("express");

let fixture, server, url;
before(async () => {
  fixture = await db.$transaction(async tx => {
    await writers.assertTeamControlPlaneWriteAdmission(tx);
    const user = await tx.user.create({ data: {
      email: randomUUID() + "@example.test", passwordHash: "local-test-only", emailVerifiedAt: new Date(),
    } });
    const agency = await tx.agency.create({ data: { name: "NOD_273 local" } });
    const membership = await tx.agencyMember.create({ data: {
      userId: user.id, agencyId: agency.id, role: "OWNER", roleKey: "owner", assignedCreators: "all",
    } });
    const device = await tx.workerDevice.create({ data: {
      userId: user.id, agencyId: agency.id, lastSeenAt: new Date(),
    } });
    return { user, membership, deviceId: device.id };
  });
  const app = express();
  app.use(express.json());
  app.use("/api/auth", require("../../src/routes/auth"));
  server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  url = "http://127.0.0.1:" + server.address().port + "/api/auth";
});
after(async () => {
  if (server) await new Promise(resolve => server.close(resolve));
  await db.$disconnect();
});

async function post(input, path = "/refresh") {
  const res = await fetch(url + path, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input),
  });
  const data = await res.json();
  return { status: res.status, ok: data.ok, code: data.code, refreshToken: data.refreshToken,
    accessToken: data.accessToken, line: data.authorizationSessionId };
}
function check(result, status) {
  assert.equal(result.status, status, result.code);
  assert.equal(result.ok, status === 200);
  if (status === 401) assert.equal(result.code, "REFRESH_REUSED");
}
async function login() {
  const authorizationScopeIncarnation = randomUUID();
  const { refreshToken } = await auth.issueLoginTokens({ ...fixture, authorizationScopeIncarnation });
  return { refreshToken, deviceId: fixture.deviceId, authorizationScopeIncarnation, client: "nod-v2-desktop" };
}
const row = token => db.refreshSession.findUniqueOrThrow({ where: { tokenHash: sha256(token) } });
async function live(input, count) {
  const authorizationSessionId = input.authorizationScopeIncarnation;
  const sessions = await db.refreshSession.findMany({ where: { authorizationSessionId, revokedAt: null } });
  assert.equal(sessions.length, count);
  assert.equal(await db.authorizationSessionBoundary.count({ where: { authorizationSessionId } }), count ? 0 : 1);
  return sessions[0];
}

async function initial() {
  const input = await login();
  const first = await post(input);
  check(first, 200);
  return { input, first };
}

test("F10-01 HTTP · two concurrent first submissions keep one live row", async () => {
  const input = await login();
  const responses = await Promise.all([post(input), post(input)]);
  for (const result of responses) check(result, 200);
  const active = await live(input, 1);
  assert.ok(responses.some(r => active.tokenHash === sha256(r.refreshToken)));
});

test("F10-01 HTTP · lost reply and two concurrent retries preserve only the final replacement", async () => {
  const { input, first } = await initial();
  const retries = await Promise.all([post(input), post(input)]);
  for (const result of retries) check(result, 200);
  assert.ok(retries[0].refreshToken !== retries[1].refreshToken);
  const active = await live(input, 1);
  assert.equal(active.id, (await row(input.refreshToken)).replacedBySessionId);
  assert.ok((await row(first.refreshToken)).revokedAt);
  assert.equal(retries.filter(r => active.tokenHash === sha256(r.refreshToken)).length, 1);
});

for (const age of [1, 119, 121]) {
  test("F10-01 HTTP · retry after " + age + " seconds by PostgreSQL clock", async () => {
    const { input, first } = await initial();
    const old = await row(input.refreshToken);
    const replacement = await row(first.refreshToken);
    assert.equal(old.replacedBySessionId, replacement.id);
    assert.equal(+old.rotatedAt, +old.revokedAt);
    // Move only this synthetic fixture's rotation into the past, without
    // replacing the real DB clock, locks, HTTP handler or transaction kernel.
    const [aged] = await db.$queryRawUnsafe(`
      UPDATE "RefreshSession" SET "rotatedAt" = t.ts, "revokedAt" = t.ts
      FROM (SELECT (clock_timestamp() AT TIME ZONE 'UTC') - $2::int * interval '1 second' AS ts) t
      WHERE "id" = $1 RETURNING "rotatedAt"`, old.id, age);
    const retry = await post(input);
    check(retry, age > 120 ? 401 : 200);
    const active = await live(input, age > 120 ? 0 : 1);
    assert.ok((await row(first.refreshToken)).revokedAt);
    assert.equal(+(await row(input.refreshToken)).rotatedAt, +aged.rotatedAt);
    if (age <= 120) {
      assert.equal(retry.line, input.authorizationScopeIncarnation);
      assert.ok(retry.accessToken && retry.refreshToken && retry.refreshToken !== first.refreshToken);
      assert.equal(active.tokenHash, sha256(retry.refreshToken));
      assert.equal(active.id, (await row(input.refreshToken)).replacedBySessionId);
      check(await post({ ...input, refreshToken: retry.refreshToken }), 200);
    }
  });
}
for (const [name, change] of [
  ["different device", { deviceId: "other-device" }], ["different login", { authorizationScopeIncarnation: randomUUID() }],
  ["no explicit device", { deviceId: null }], ["no explicit login", { authorizationScopeIncarnation: null }],
]) {
  test("F10-01 HTTP · " + name + " retains reuse handling", async () => {
    const { input } = await initial();
    check(await post({ ...input, ...change }), 401);
    await live(input, 0);
  });
}

test("F10-01 HTTP · once the successor rotated, the original can no longer recover", async () => {
  const { input, first } = await initial();
  check(await post({ ...input, refreshToken: first.refreshToken }), 200);
  check(await post(input), 401);
  await live(input, 0);
});

test("F10-01 HTTP · logout after the lost response prevents recovery", async () => {
  const { input } = await initial();
  check(await post(input, "/logout"), 200);
  check(await post(input), 401);
  await live(input, 0);
});

test("F10-01 HTTP · response preparation failure rolls back the retry", async () => {
  const { input, first } = await initial();
  await assert.rejects(auth.refreshAccessToken({ ...input, prepareResponse: async () => {
    throw new Error("fixture preparation failed");
  } }), /fixture preparation failed/);
  const active = await live(input, 1);
  assert.equal(active.tokenHash, sha256(first.refreshToken));
  assert.equal((await row(input.refreshToken)).replacedBySessionId, active.id);
  check(await post(input), 200);
});
