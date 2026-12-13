"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const pinned = require("./automation-settings.lock.json");
const rules = require("./automation-settings-contract");

test("Automation contract matches the declared shared version and digests", () => {
  assert.equal(pinned.source, "@nod/shared");
  assert.equal(rules.AUTOMATION_SETTINGS_VERSION, pinned.version);
  assert.match(pinned.sourceSHA256, /^[a-f0-9]{64}$/);
  assert.equal(rules.sourceSHA256, pinned.sourceSHA256);
  const text = readFileSync(require.resolve("./automation-settings-contract"), "utf8").replaceAll("\r\n", "\n");
  assert.equal(createHash("sha256").update(text).digest("hex"), pinned.artifactSHA256);
  for (const section of Object.keys(rules.AUTOMATION_RULES)) {
    const defaults = rules.automationDefaults(section);
    assert.deepEqual(rules.validateAutomationPatch(section, defaults), defaults);
  }
});
