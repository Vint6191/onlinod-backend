"use strict";
const { test, after } = require("node:test");
const { randomUUID } = require("node:crypto");
const assert = require("node:assert/strict");
const url = process.env.ONLINOD_NATIVE_TEST_DATABASE_URL;
if (!url) {
  test("VS-04 | PostgreSQL retry budget", { skip: "local Core fixture required" }, () => {});
  return;
}
const target = new URL(url);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(target.hostname) && /^\/onlinod_test_[a-z0-9_]+$/.test(target.pathname));
process.env.DATABASE_URL = url;
const db = require("../../src/prisma");
const { scope } = require("./analytics-traffic/fixture.cjs");
const { claimDialogHistoryBatch, completeDialogHistoryBatch } = require("../../src/services/dialog-history-batch-service");
after(() => db.$disconnect());

test("VS-04 | retries across PCs, deadline, exhausted, new generation and explicit closure", async () => {
  const agencyId = randomUUID(), creatorId = randomUUID(), userId = randomUUID();
  await scope(db, { agencyId, creatorId, userId });
  const member = await db.agencyMember.findUnique({ where: { id: "member-" + agencyId } });
  const devices = [randomUUID(), randomUUID()];
  await db.workerDevice.createMany({ data: devices.map(id => ({ id, userId, agencyId })) });
  const plan = generation => db.dialogScanRun.create({
    data: { agencyId, creatorId, generation, dialogId: "__dialog_discovery__", mode: "discovery", status: "COMPLETED",
      progress: { hasMore: false, dialogsFound: 1 }, pagesProcessed: 1, completedAt: new Date() },
  });
  await plan(1);
  const { id } = await db.dialogScanState.create({ data: { agencyId, creatorId, dialogId: "42", status: "PLANNED", generation: 1 } });
  const read = () => db.dialogScanState.findUnique({ where: { id } });
  const actor = i => ({ agencyId, userId, memberId: member.id, accessEpoch: member.accessEpoch, deviceId: devices[i % 2] });
  const claim = async i => (await claimDialogHistoryBatch({ ...actor(i), creatorIds: [creatorId], batchSize: 1 })).batch;
  const report = async (i, result) => {
    const batch = await claim(i);
    assert.ok(batch);
    const body = { ...actor(i), batchId: batch.id, leaseToken: batch.leaseToken, results: [{ dialogId: "42", ok: false, ...result }] };
    await completeDialogHistoryBatch(body);
    assert.equal((await completeDialogHistoryBatch(body)).replayed, true);
    return read();
  };
  for (const i of [1,2,3]) {
    const row = await report(i, { code: "DIALOG_UNAVAILABLE", unavailable: true, retryable: false, status: 429 });
    assert.equal(row.dialogRetryState.attempts, i);
    assert.equal(await claim(i + 1), null);
    if (i === 3) {
      assert.equal(row.status, "FAILED");
      assert.equal(row.lastError, "DIALOG_TEMPORARY_EXHAUSTED:HTTP_429");
    } else {
      assert.equal(row.status, "PLANNED");
      const [clock] = await db.$queryRawUnsafe('SELECT clock_timestamp() AS now');
      const left = row.dialogRetryState.nextAtMs - clock.now.getTime();
      const delay = i === 1 ? 30000 : 120000;
      assert.ok(left > 0 && left <= delay);
      // Advance the persisted fixture deadline only. PC clocks are irrelevant.
      await db.dialogScanState.update({ where: { id }, data: {dialogRetryState:{...row.dialogRetryState,nextAtMs:0}} });
    }
  }
  await plan(2);
  await db.dialogScanState.update({ where: { id }, data: { generation: 2, status: "PLANNED" } });
  const terminal = await report(4, { code: "DIALOG_UNAVAILABLE_FAN_DELETED", status: 410, retryable: false,
    unavailable: true, localMessageCount: 5, usageDialogId: "42", usageEpoch: "sqlite:one", usageRevision: "18" });
  assert.equal(terminal.status, "UNAVAILABLE");
  assert.equal(terminal.dialogRetryState.knownCount, 5);
  assert.equal(terminal.dialogRetryState.attempts, 1);
  assert.equal(terminal.dialogRetryState.generation, 2);
  const manifest = await db.creatorMediaUsageSourceState.findFirst({where:{agencyId,creatorId}});
  assert.equal(manifest.coverage.expected.revision, "18");
  assert.equal(manifest.coverage.expected.epoch, "sqlite:one");
});
