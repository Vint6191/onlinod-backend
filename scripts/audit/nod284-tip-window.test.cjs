"use strict";
const { test, after, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { setTimeout: sleep } = require("node:timers/promises");
const express = require("express");

const url = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;
if (!url) {
  test("TS-04 | PostgreSQL and HTTP", { skip: "Local Core fixture required" }, () => {});
  return;
}
const host = new URL(url);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(host.hostname) &&
  /^\/onlinod_test_[a-z0-9_]+$/.test(host.pathname));

const db = new (require("@prisma/client").PrismaClient)({ datasourceUrl: url });
require.cache[require.resolve("../../src/prisma")] = { exports: db };
const { scope } = require("./analytics-traffic/fixture.cjs");
const auth = require("../../src/middleware/auth");
const originalAuth = auth.authRequired;
auth.authRequired = (_req, _res, next) => next(); // Local fixture supplies the admitted principal.
const commands = require("../../src/routes/management-commands");
auth.authRequired = originalAuth;
const claims = require("../../src/routes/team-claims");
const legacy = require("../../src/services/money-attribution-service");
const retired = require("../../src/middleware/retired-management-writes");
const hour = 3_600_000, age = 48 * hour;
const systemNow = Date.now;
let pinned, clockReads, legacyReads;
db.$use(async (params, next) => {
  if (params.model === "MoneyAttribution" && params.action === "findMany") legacyReads++;
  if (params.action === "queryRaw" && (params.args.query ?? params.args[0]) === 'SELECT clock_timestamp() AS "authorityNow"') {
    clockReads++;
    if (pinned === "down") throw new Error("test clock outage");
    if (pinned !== undefined) return [{ authorityNow: new Date(pinned) }];
  }
  return next(params);
});
afterEach(() => { Date.now = systemNow; pinned = undefined; });
after(() => db.$disconnect());
async function nowMs() {
  const [row] = await db.$queryRawUnsafe("SELECT clock_timestamp() AS t");
  return row.t.getTime();
}
async function fixture(t) {
  const { agencyId, userId, creatorId } = await scope(db, {
    agencyId: randomUUID(), userId: randomUUID(), creatorId: randomUUID(),
  });
  const membership = await db.agencyMember.findFirst({ where: { agencyId } });
  const app = express();
  let dropResponseFor;
  app.use(express.json(), retired, (req, res, next) => {
    req.auth = { agencyId, userId, membership, deviceId: req.headers["x-fixture-pc"] || "pc1" };
    if (dropResponseFor && req.body?.commandId === dropResponseFor) {
      const send = res.json.bind(res);
      res.json = result => {
        if (result.ok && result.commandId === dropResponseFor) {
          dropResponseFor = undefined;
          return res.destroy(); // command committed, no HTTP response reaches the client
        }
        return send(result);
      };
    }
    next();
  });
  app.use("/api/team/claims", claims);
  app.use("/api/management/commands", commands);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const request = async (path, body, pc = "pc1") => {
    const response = await fetch("http://127.0.0.1:" + server.address().port + path, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", "x-fixture-pc": pc },
      body: JSON.stringify(body),
    });
    return { status: response.status, ...(await response.json()) };
  };
  const seed = (eventHash, received, extra = {}) => db.teamTipLedger.create({
    data: { agencyId, creatorId, eventHash, receivedAt: new Date(received), amountCents: 1350, tipId: eventHash, ...extra },
  });
  const old = (eventHash, received, extra = {}) => db.moneyAttribution.create({
    data: { agencyId, creatorId, eventHash, occurredAt: new Date(received), amountCents: 1350, eventType: "tip_received", ...extra },
  });
  const read = (part = "disputable") => request("/api/team/claims/" + part);
  const post = (body, pc) => request("/api/management/commands/v1", body, pc);
  const check = row => db.teamTipLedger.findUniqueOrThrow({ where: { id: row.id } });
  const loseNextResponse = cmd => { dropResponseFor = cmd.commandId; };
  return { agencyId, memberId: membership.id, seed, old, read, post, check, request, loseNextResponse };
}
function decide(row, targetMemberId = null, action = "manager_override") {
  return { action: "claims.tip", targetId: row.eventHash, commandId: randomUUID(),
    payload: { expectedUpdatedAt: row.updatedAt.toISOString(), action, targetMemberId, reason: "tip proof" } };
}
function hashes(result) {
  assert.equal(result.status, 200, JSON.stringify(result));
  return result.attributions.map(r => r.eventHash).sort();
}
test("TS-04 | time skew on two ledgers and HTTP resolution in both directions", async t => {
  const f = await fixture(t), T = await nowMs();
  for (const h of [47,49]) {
    await f.seed("tip" + h, T - h * hour);
    await f.old("old" + h, T - h * hour);
  }
  for (const skew of [-2, 0, 2]) {
    Date.now = () => T + skew * hour;
    clockReads = 0;
    const r = await f.read();
    assert.deepEqual(hashes(r), ["old47", "tip47"]);
    assert.ok(r.attributions.every(row => row.locked === false));
    assert.equal(clockReads, 1);
    const list = await f.read("audit");
    assert.deepEqual(hashes(list), ["old47", "old49", "tip47", "tip49"]);
    for (const row of list.attributions) assert.equal(row.locked, row.eventHash.endsWith("49"));
    assert.equal((await f.read("audit?eventHash=old49")).attribution.locked, true);
  }
  Date.now = () => T - 2 * hour;
  const expired = await f.seed("expired", T - 49 * hour);
  const denied = await f.post(decide(expired, f.memberId));
  assert.equal(denied.code, "ATTRIBUTION_LOCKED", JSON.stringify(denied));
  assert.equal(denied.status, 409);
  Date.now = () => T + 2 * hour;
  const live = await f.seed("live", T - 47 * hour);
  const accepted = await f.post(decide(live, f.memberId));
  assert.equal(accepted.status, 200, JSON.stringify(accepted));
  const record = await f.check(live);
  assert.ok(+record.resolvedAt >= T && +record.resolvedAt <= await nowMs());
  assert.equal(record.history.at(-1).ts, +record.resolvedAt);
  assert.equal(record.result.manualResolution.resolvedAt, record.resolvedAt.toISOString());
  assert.equal((await f.request("/api/team/claims/override", {})).status, 410);
});

test("TS-04 | strict millisecond cutoff, legacy sweep and history share the database clock", async t => {
  const f = await fixture(t), T = await nowMs();
  pinned = T;
  Date.now = () => T;
  const tips = [];
  for (const delta of [-1, 0, 1]) {
    tips.push(await f.seed("t" + delta, T - age + delta));
    await f.old("l" + delta, T - age + delta);
  }
  await f.old("sealed", T - hour, { locked: true, lockedAt: new Date(T - 17) });
  const list = await f.read();
  assert.deepEqual(hashes(list), ["l1", "t1"]);
  assert.equal(list.attributions.find(x => x.eventHash === "t1").expiresAt, T + 1);
  assert.equal(list.attributions.find(x => x.eventHash === "l1").expiresAt, new Date(T + 1).toISOString());
  clockReads = 0;
  const audit = await f.read("audit");
  assert.equal(clockReads, 1);
  assert.equal(audit.attributions.length, 7);
  for (const row of audit.attributions) assert.equal(row.locked, !["t1", "l1"].includes(row.eventHash));
  Date.now = () => T - hour;
  assert.equal((await legacy.sweepLocks({ agencyId: f.agencyId })).locked, 2);
  const oldRows = await db.moneyAttribution.findMany({ where: { agencyId: f.agencyId } });
  for (const row of oldRows) {
    assert.equal(row.locked, row.eventHash !== "l1");
    assert.equal(row.lockedAt?.getTime(), row.eventHash === "sealed" ? T - 17 : row.locked ? T : undefined);
  }
  for (const row of tips) {
    const result = await f.post(decide(row, f.memberId));
    if (row.eventHash === "t1") assert.equal(result.status, 200, JSON.stringify(result));
    else assert.equal(result.code, "ATTRIBUTION_LOCKED", JSON.stringify(result));
  }
});

test("TS-04 | failed clock is temporary and never authorizes a write or legacy fallback", async t => {
  const f = await fixture(t), T = await nowMs();
  const tip = await f.seed("outage", T - hour);
  await f.old("old", T - hour);
  pinned = "down";
  legacyReads = 0;
  for (const lane of ["disputable", "audit", "audit?eventHash=outage"]) {
    const result = await f.read(lane);
    assert.equal(result.status, 503);
    assert.equal(result.code, "TEAM_CLAIMS_DATA_UNAVAILABLE");
  }
  assert.equal(legacyReads, 0);
  assert.equal((await f.post(decide(tip, f.memberId))).status, 503);
  assert.deepEqual((await f.check(tip)).history, []);
  assert.equal(await db.managementCommandReceipt.count({ where: { agencyId: f.agencyId } }), 0);
});

test("TS-04 | a decision waiting behind a PostgreSQL row lock must recheck expiry", async t => {
  const f = await fixture(t);
  const start = await nowMs();
  const row = await f.seed("cross", start - age + 700, { candidates: [{ memberId: f.memberId }] });
  Date.now = () => start; // Node remains before the deadline, PostgreSQL advances.
  let pending;
  await db.$transaction(async tx => {
    await tx.$queryRawUnsafe('SELECT id FROM "TeamTipLedger" WHERE id=$1 FOR UPDATE', row.id);
    const [held] = await tx.$queryRawUnsafe("SELECT pg_backend_pid() AS pid");
    pending = f.post(decide(row));
    let observed = false;
    for (let i = 0; i < 80; i++) {
      const [waiting] = await db.$queryRawUnsafe(
        "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1::integer=ANY(pg_blocking_pids(pid))) AS waits", held.pid
      );
      if (waiting.waits) { observed = true; break; }
      await sleep(10);
    }
    assert.ok(observed, "command must reach the held row before the lock is released");
    await sleep(Math.max(0, start + 730 - await nowMs()));
  });
  const result = await pending;
  assert.equal(result.code, "ATTRIBUTION_LOCKED", JSON.stringify(result));
  assert.equal(result.status, 409);
  const unchanged = await f.check(row);
  assert.equal(unchanged.resolvedAt, null);
  assert.deepEqual(unchanged.history, []);
  assert.equal(await db.teamActivityEvent.count({ where: { agencyId: f.agencyId } }), 0);
});

test("TS-04 | lost HTTP response then expired replay stays committed once and stale PC loses CAS", async t => {
  const f = await fixture(t), T = await nowMs();
  pinned = T;
  const row = await f.seed("race", T - age + 1200, { candidates: [{ memberId: f.memberId }] });
  const mine = decide(row), stale = decide(row, f.memberId);
  f.loseNextResponse(mine);
  await assert.rejects(f.post(mine), /fetch failed|socket|reset/i);
  assert.equal((await f.check(row)).history.length, 1);
  assert.equal((await f.post(stale, "pc2")).code, "CLAIM_VERSION_CONFLICT");
  pinned = T + 1300;
  const replay = await f.post(mine);
  assert.equal(replay.replayed, true, JSON.stringify(replay));
  assert.equal(replay.resultUnavailable, true);
  assert.equal(replay.result, null);
  const current = await f.check(row);
  assert.equal(current.history.length, 1);
  assert.equal(current.attributedMemberId, null);
  assert.equal(await db.managementCommandReceipt.count({ where: { agencyId: f.agencyId } }), 1);
  assert.equal(await db.teamActivityEvent.count({ where: { agencyId: f.agencyId, type: "tip_claim_resolution_notice" } }), 1);
  assert.equal((await f.read("audit?eventHash=race")).attribution.locked, true);
});

test("TS-04 | only the two manual review lanes may resolve a dated historical conflict once", async t => {
  const f = await fixture(t), T = await nowMs();
  const old = T - 72 * hour;
  const positive = [
    await f.seed("migration", old, { status: "conflict", resolvedSource: "manual_legacy_money_attribution_ambiguous_requires_review" }),
    await f.seed("identity", old, { status: "conflict", attributionBasis: "FINANCIAL_IDENTITY_AMBIGUOUS" }),
  ];
  await f.seed("ordinary", old, { status: "conflict" });
  const result = await f.read();
  assert.deepEqual(hashes(result), ["identity", "migration"]);
  assert.ok(result.attributions.every(x => x.requiresManualReview && x.locked));
  for (const row of positive) {
    for (const action of ["claim", "release"]) {
      assert.equal((await f.post(decide(row, null, action))).code, "ATTRIBUTION_LOCKED");
    }
    const resolved = await f.post(decide(row));
    assert.equal(resolved.status, 200, JSON.stringify(resolved));
    const second = await f.post(decide(await f.check(row)));
    assert.equal(second.code, "ATTRIBUTION_LOCKED");
  }
  const unknown = await f.seed("missing", 0, { status: "conflict", attributionBasis: "FINANCIAL_IDENTITY_AMBIGUOUS" });
  assert.equal((await f.post(decide(unknown))).code, "ATTRIBUTION_LOCKED");
  assert.deepEqual((await f.check(unknown)).history, []);
});

test("TS-04 | simultaneous PCs get one commit and one stale revision, never a second effect", async t => {
  const f = await fixture(t);
  const row = await f.seed("parallel", await nowMs() - hour);
  const attempts = [decide(row), decide(row, f.memberId)];
  const results = await Promise.all(attempts.map((cmd, index) => f.post(cmd, "pc" + index)));
  const winner = results.findIndex(x => x.status === 200);
  assert.notEqual(winner, -1, JSON.stringify(results));
  const other = results[1 - winner];
  assert.deepEqual([other.status, other.code], [409, "CLAIM_VERSION_CONFLICT"]);
  const current = await f.check(row);
  assert.equal(current.history.length, 1);
  assert.equal(current.attributedMemberId, attempts[winner].payload.targetMemberId);
  assert.equal(await db.managementCommandReceipt.count({ where: { agencyId: f.agencyId, status: "COMMITTED" } }), 1);
});
