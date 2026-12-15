"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { lockCurrentRefreshSession } = require("./authorization-session-authority-service");

// The source can change while the caller waits for USER/DEVICE locks. These
// synthetic rows represent the state observed *after* the locks are granted.
const identity = { deviceId: "pc-one", authorizationSessionId: "fixture-login" };
const key = { sessionId: "source", tokenHash: "fixture-hash", userId: "u", agencyId: "a" };
async function locked(ms, retryIdentity = identity, overrides = {}) {
  const now = new Date("2035-01-01T00:00:00.000Z");
  const rotatedAt = new Date(now.getTime() - ms);
  const row = {
    id: key.sessionId, userId: key.userId, agencyId: key.agencyId, ...identity,
    revokedAt: rotatedAt, rotatedAt, replacedBySessionId: "replacement",
    expiresAt: new Date(now.getTime() + 60_000), expired: false, ...overrides,
  };
  const db = { $queryRawUnsafe: async sql => {
    if (sql.includes("FOR UPDATE")) return [row];
    assert.match(sql, /SELECT clock_timestamp\(\) AS "authorityNow"/);
    return [{ authorityNow: now }];
  } };
  return lockCurrentRefreshSession(db, { ...key, retryIdentity });
}

test("F10-01 · database clock, inclusive upper bound and no negative ages", async () => {
  for (const ms of [0, 1_000, 119_000, 120_000]) {
    assert.equal((await locked(ms)).replacedBySessionId, "replacement");
  }
  for (const ms of [-1, 120_001, 121_000]) {
    await assert.rejects(locked(ms), { code: "REFRESH_REUSED" });
  }
});

test("F10-01 · no implicit identity, legacy revocation or unlinked retry", async () => {
  for (const retry of [null, {}, { ...identity, deviceId: "pc-two" },
    { ...identity, authorizationSessionId: "other-login" }]) {
    await assert.rejects(locked(1_000, retry), { code: "REFRESH_REUSED" });
  }
  for (const row of [{ rotatedAt: null }, { replacedBySessionId: null },
    { deviceId: null }, { authorizationSessionId: null }]) {
    await assert.rejects(locked(1_000, identity, row), { code: "REFRESH_REUSED" });
  }
  await assert.rejects(locked(1_000, identity, { expired: true }), { code: "REFRESH_INVALID" });
});
