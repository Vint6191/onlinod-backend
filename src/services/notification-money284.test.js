"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { normalizeObservation } = require("./notification-source-ledger-service");
const { normalizeEvent } = require("./notification-facts-service");
const free = { normalizerVersion: "notification-source-v3", identityKey: "notification:one", notificationId: "one",
  category: "subscriptions", sourceType: "subscribed", eventType: "free_subscribed", amountCents: 0, currency: "USD",
  occurredAt: "2026-11-01T01:02:03.000Z", disposition: "FACT", targetState: "NOT_APPLICABLE" };

test("NT-02 explicit free on a matching USD subscription only, including replacement tokens", () => {
  for (const sourceEvidence of [{amount:"free"},{price:" FREE "},{replacePairs:{"{PRICE}":"free"}}]) {
    assert.equal(normalizeObservation({...free,sourceEvidence}).disposition,"FACT");
    for(const overrides of [{currency:"EUR"},{currency:undefined},{amountCents:1},{category:"tips"},{eventType:"paid_subscribed"}]) {
      assert.equal(normalizeObservation({...free,sourceEvidence,...overrides}).disposition,"REJECTED");
    }
  }
  for (const amount of ["USD free","€free","freebie","free CAD"]) {
    assert.equal(normalizeObservation({...free,sourceEvidence:{amount}}).disposition,"REJECTED");
  }
  const result = normalizeEvent(free,"creator");
  assert.equal(result.eventType,"SUBSCRIBED_FREE");
  assert.equal(result.observedPriceCents,0);
});
