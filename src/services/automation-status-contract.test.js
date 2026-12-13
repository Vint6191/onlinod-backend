"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const pinned = require("./automation-status.lock.json");
const rules = require("./automation-status-contract");

test("Automation status contract matches the declared shared version and digests", () => {
  assert.equal(pinned.source, "@nod/shared");
  assert.equal(rules.AUTOMATION_STATUS_VERSION, pinned.version);
  assert.match(pinned.sourceSHA256, /^[a-f0-9]{64}$/);
  assert.equal(rules.sourceSHA256, pinned.sourceSHA256);
  const text = readFileSync(require.resolve("./automation-status-contract"), "utf8").replaceAll("\r\n", "\n");
  assert.equal(createHash("sha256").update(text).digest("hex"), pinned.artifactSHA256);
  assert.equal(rules.AUTOMATION_STATUS_LABELS.UNKNOWN,'Исход неизвестен');
});
