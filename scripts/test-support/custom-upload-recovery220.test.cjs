"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { runCustomUploadRecoveryPass } = require("./custom-upload-recovery220.cjs");

const diagnostic = (sqlState = "55P03", message = "PHASE2_CREATOR_LIFECYCLE_BUSY agency=fixture creator=fixture table=DomainWorkItem") =>
  `ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "${sqlState}", message: "${message}", severity: "ERROR", detail: None, column: None, hint: None }), transient: false })`;
const uploadError = ({ code = "CUSTOM_SUBMISSION_UPLOAD_WORK_FAILED", status = 500, sqlState, message, invocation = "" } = {}) =>
  Object.assign(new Error(`\nInvalid \`prisma.domainWorkItem.updateMany()\` invocation:\n${invocation}\n\nError occurred during query execution:\n${diagnostic(sqlState, message)}`), { code, status });

test("one recorded upload discovery contention leaves the next pass to the bounded caller", async () => {
  const transientEvents = [];
  const startedAt = Date.now();
  const busy = uploadError();
  const successful = { processed: 1, blocked: null };
  let calls = 0;
  const input = { transientEvents, startedAt, runPass: async () => { calls += 1; if (calls === 1) throw busy; return successful; } };
  assert.equal(await runCustomUploadRecoveryPass(input), null);
  assert.equal(calls, 1, "the helper must not retry or repeat provider work inside a pass");
  assert.equal(transientEvents.length, 1);
  const event = transientEvents[0];
  assert.ok(event.elapsedMs >= 0 && event.elapsedMs <= Date.now() - startedAt);
  assert.deepEqual({ ...event, elapsedMs: 0 }, {
    elapsedMs: 0, code: "CUSTOM_SUBMISSION_UPLOAD_WORK_FAILED", status: 500,
    sqlState: "55P03", marker: "PHASE2_CREATOR_LIFECYCLE_BUSY", retryAllowed: true,
  });
  assert.equal(await runCustomUploadRecoveryPass(input), successful);
  assert.equal(calls, 2);
  assert.equal(transientEvents.length, 1);
});

for (const [name, error] of [
  ["another route error", uploadError({ code: "CUSTOM_SUBMISSION_REVIEW_FAILED" })],
  ["another HTTP status", uploadError({ status: 503 })],
  ["a string rather than numeric status", uploadError({ status: "500" })],
  ["another SQLSTATE with matching words in Prisma arguments", uploadError({ sqlState: "23514", invocation: `  data: { error: '${diagnostic()}' }` })],
  ["another PostgreSQL message with the expected marker later in its text", uploadError({ message: "OTHER_CHECK_FAILED detail=PHASE2_CREATOR_LIFECYCLE_BUSY" })],
  ["a similar but different lifecycle marker", uploadError({ message: "PHASE2_CREATOR_LIFECYCLE_BUSY_EXTRA agency=fixture" })],
  ["a marker without the query diagnostic boundary", Object.assign(new Error(diagnostic()), { code: "CUSTOM_SUBMISSION_UPLOAD_WORK_FAILED", status: 500 })],
  ["a non-Connector diagnostic", Object.assign(new Error(`Error occurred during query execution:\n${diagnostic().replace("ConnectorError(ConnectorError", "OtherError(ConnectorError")}`), { code: "CUSTOM_SUBMISSION_UPLOAD_WORK_FAILED", status: 500 })],
  ["a genuine invariant assertion", new assert.AssertionError({ message: "physical relay count must remain one", actual: 2, expected: 1, operator: "strictEqual" })],
]) {
  test(`upload recovery does not swallow ${name}`, async () => {
    const transientEvents = [];
    let calls = 0;
    await assert.rejects(
      () => runCustomUploadRecoveryPass({ runPass: async () => { calls += 1; throw error; }, transientEvents, startedAt: Date.now() }),
      caught => caught === error,
    );
    assert.equal(calls, 1);
    assert.deepEqual(transientEvents, []);
  });
}

test("systematic upload contention fails on the fourth occurrence and records the rejected retry", async () => {
  const transientEvents = [];
  const error = uploadError();
  const input = { runPass: async () => { throw error; }, transientEvents, startedAt: Date.now() };
  for (let attempt = 0; attempt < 3; attempt += 1) assert.equal(await runCustomUploadRecoveryPass(input), null);
  await assert.rejects(() => runCustomUploadRecoveryPass(input), caught => caught === error);
  assert.deepEqual(transientEvents.map(event => event.retryAllowed), [true, true, true, false]);
});
