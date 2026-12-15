"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const pinned = require("./currency.lock.json");
const contract = require("./currency-contract");

test("Currency contract matches the declared shared version and digests", () => {
  assert.equal(pinned.source, "@nod/shared");
  assert.equal(contract.USD_CONTRACT_VERSION, pinned.version);
  assert.match(pinned.sourceSHA256, /^[a-f0-9]{64}$/);
  assert.equal(contract.sourceSHA256, pinned.sourceSHA256);
  const source = readFileSync(require.resolve("./currency-contract"), "utf8").replaceAll("\r\n", "\n");
  assert.equal(createHash("sha256").update(source).digest("hex"), pinned.artifactSHA256);
  assert.equal(contract.decimalUsdCents("1.005"), 101);
  assert.equal(contract.decimalUsdCents("-1.005"), -101);
  assert.equal(contract.fanUsdCents(null, "cents"), null);
});
