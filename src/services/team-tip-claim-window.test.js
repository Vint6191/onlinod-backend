"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { tipRowForClaims } = require("./team-tip-ledger-service");
const { isLocked } = require("./money-attribution-service");

test("TS-04 | both ledgers close at the exact same instant and keep the stored legacy lock", () => {
  const receivedAt = new Date("2026-10-24T23:30:00.000Z");
  const deadline = Date.parse("2026-10-26T23:30:00.000Z");
  for (const offset of [-1, 0, 1]) {
    const t = new Date(deadline + offset);
    const row = tipRowForClaims({ receivedAt }, new Map(), t);
    assert.equal(row.expiresAt, deadline);
    assert.equal(row.locked, offset >= 0);
    assert.equal(isLocked({ occurredAt: receivedAt }, t), offset >= 0);
    assert.equal(isLocked({ occurredAt: receivedAt, locked: true }, t), true);
  }
});

test("TS-04 | missing event date never enables an override or manufactures an expiry", () => {
  const t = new Date("2026-10-24T23:30:00.000Z");
  for (const receivedAt of [undefined, null, 0, "0", new Date(0), "bad", new Date(NaN)]) {
    const row = tipRowForClaims({ receivedAt, status: "conflict", attributionBasis: "FINANCIAL_IDENTITY_AMBIGUOUS" }, new Map(), t);
    assert.equal(row.expiresAt, null);
    assert.equal(row.locked, true);
    assert.equal(row.requiresManualReview, false);
    assert.equal(row.reviewLane, null);
    assert.equal(isLocked({ occurredAt: receivedAt }, t), true);
  }
  assert.equal(tipRowForClaims({ receivedAt: t }).locked, true);
});
