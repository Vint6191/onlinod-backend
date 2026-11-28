"use strict";

// Installs only an isolated test database. No application DB or provider is used.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createScaleSqlRuntime } = require("../test-support/scale-sql-runtime.cjs");
const { scope } = require("./analytics-traffic/fixture.cjs");
const migration = "20261128120000_custom_delivery_message_history";

async function runCustomDeliveryRecoveryProof({ db, nativePostgres = false }) {
    const { normalizeReceiptData } = require("../../src/services/custom-delivery-receipt-authority-service");
    const { vaultSettlementFingerprint } = require("../../src/services/custom-content-pipeline-authority-service");
    const { recordCustomDeliverySend, projectCustomDeliveryFromTeamEvent } = require("../../src/services/custom-content-delivery-tracking-service");
    const { getCustomReadyDelivery } = require("../../src/services/custom-content-delivery-service");
    const { deliveryPhase, commitPayloadFromPreflight, assertCustomManualDeliveryCommitCurrent } = require("../../src/services/custom-manual-delivery-authority-service");
    const s = await scope(db, { agencyId: "custom-recovery-a", creatorId: "custom-recovery-creator-a", userId: "custom-recovery-user-a" });
    const other = await scope(db, { agencyId: "custom-recovery-b", creatorId: "custom-recovery-creator-b", userId: "custom-recovery-user-b" });
    const at = new Date("2026-11-28T20:00:00.000Z");
    const messageIds = Array.from({ length: 205 }, (_, i) => `history-${String(i + 1).padStart(3, "0")}`);
    const order = await db.customOrder.create({ data: {
      id: "custom-recovery-order", agencyId: s.agencyId, creatorId: s.creatorId, dialogId: "700001",
      createdByMemberId: `member-${s.agencyId}`, scenario: "delivery history upgrade", type: "CONTENT", status: "PENDING",
      priceCents: 6000, paidAmountCents: 4000, deliveryOfferedCents: 205,
      deliverySentMediaIds: ["9001"], deliveryMessageIds: messageIds.slice(0, 200),
      updatedAt: new Date("2099-01-01T00:00:00.000Z"),
    } });
    const submission = await db.customContentSubmission.create({ data: {
      id: "custom-recovery-submission", agencyId: s.agencyId, creatorId: s.creatorId, customOrderId: order.id,
      telegramMessageIds: [1001, 1002], ofMediaIds: ["9001", "9002"],
      reviewStatus: "APPROVED", reviewedAt: at, pipelineDisposition: "ACTIVE",
      executionVaultFolderId: "folder-recovery", executionProfileRevision: 1, executionPinnedAt: at,
      vaultSettlementFolderId: "folder-recovery", vaultSettlementProfileRevision: 1, vaultSettlementConfirmedAt: at,
      vaultSettlementConfirmedByDeviceId: "fixture-device",
      vaultSettlementMediaFingerprint: vaultSettlementFingerprint({ folderId: "folder-recovery", profileRevision: 1, mediaIds: ["9001", "9002"] }),
    } });
    await db.creatorMediaAsset.createMany({ data: ["9001", "9002"].map(mediaId => ({
      agencyId: s.agencyId, creatorId: s.creatorId, mediaId, source: "CUSTOM",
      customOrderId: order.id, customSubmissionId: submission.id, customFullPriceCents: 6000,
      catalogActive: true, sortingStatus: "SORTED", folderIds: ["folder-recovery"],
    })) });
    const receiptInput = (messageId, index) => ({
      agencyId: s.agencyId, creatorId: s.creatorId, customOrderId: order.id, submissionId: submission.id,
      dialogId: order.dialogId, messageId, sentMediaIds: ["9001"], approvedMediaIds: ["9001", "9002"],
      matchedMediaIds: ["9001"], newlyDeliveredMediaIds: index === 0 ? ["9001"] : [],
      duplicateMediaIds: index === 0 ? [] : ["9001"], deliveredMediaIdsAfter: ["9001"],
      expectedPriceCents: 2000 - index, actualPriceCents: 1, totalPriceCents: 6000, paidAmountCents: 4000,
      remainingAmountCents: 2000, previousDeliveryOfferedCents: index, deliveryOfferedCents: index + 1,
      paymentStatus: "PARTIAL", paymentMismatch: "UNDERCHARGE", complete: false, occurredAt: new Date(at.getTime() + index),
    });
    await db.customDeliveryReceipt.createMany({ data: messageIds.map((messageId, index) => ({
      id: `receipt-${String(index + 1).padStart(3, "0")}`, ...normalizeReceiptData(receiptInput(messageId, index)),
    })) });
    // Historical corruption cannot let another scope's receipt append to this order.
    await db.customDeliveryReceipt.createMany({ data: [
      { messageId: "foreign-agency", agencyId: other.agencyId },
      { messageId: "foreign-creator", creatorId: other.creatorId },
      { messageId: "foreign-dialog", dialogId: "700002" },
    ].map((override, index) => ({ id: `receipt-foreign-${index}`, ...normalizeReceiptData({ ...receiptInput(override.messageId, 205), ...override }) })) });

    const sql = fs.readFileSync(path.join(__dirname, "../../prisma/migrations", migration, "migration.sql"), "utf8");
    assert.equal(await db.$executeRawUnsafe(sql), 1);
    const upgraded = await db.customOrder.findUnique({ where: { id: order.id } });
    assert.deepEqual(upgraded.deliveryMessageIds, messageIds);
    assert.equal(upgraded.deliveryOfferedCents, 205);
    assert.equal(upgraded.paidAmountCents, 4000);
    assert.equal(upgraded.status, "PENDING");
    assert.equal(upgraded.fanDeliveredAt, null);
    assert.ok(+upgraded.updatedAt > +order.updatedAt, "migration must advance even a future monotonic CAS revision");
    assert.equal(await db.$executeRawUnsafe(sql), 0, "upgrade rerun is a no-op");
    const rerun = await db.customOrder.findUnique({ where: { id: order.id } });
    assert.equal(+rerun.updatedAt, +upgraded.updatedAt);
    assert.deepEqual(rerun.deliveryMessageIds, messageIds);

    const replay = await recordCustomDeliverySend({
      agencyId: s.agencyId, creatorId: s.creatorId, dialogId: order.dialogId, customOrderId: order.id,
      messageId: messageIds.at(-1), mediaIds: ["9001"], priceCents: 9999, enforceAccess: false, db,
    });
    assert.equal(replay.idempotent, true);
    assert.equal(replay.receiptId, "receipt-205");
    assert.equal(replay.actualPriceCents, 1);
    assert.equal((await db.customOrder.findUnique({ where: { id: order.id } })).deliveryOfferedCents, 205);

    const member = await db.agencyMember.findUnique({ where: { id: `member-${s.agencyId}` } });
    const ready = await getCustomReadyDelivery({ agencyId: s.agencyId, member, customOrderId: order.id, db });
    assert.equal(ready.item.deliveryMessageIds.length, 205);
    const payload = commitPayloadFromPreflight({ item: ready.item, attemptedMediaIds: ["9002"], actualPriceCents: 1795 });
    assert.equal(deliveryPhase(upgraded), 205);
    assert.equal(payload.deliveryPhase, 205);
    await assertCustomManualDeliveryCommitCurrent({ db, delivery: { agencyId: s.agencyId, creatorId: s.creatorId, payload } });

    await db.creatorMediaAsset.deleteMany({ where: { agencyId: s.agencyId, creatorId: s.creatorId } });
    const outgoing = {
      agencyId: s.agencyId, creatorId: s.creatorId, dialogId: order.dialogId, messageId: "history-206",
      eventKind: "MESSAGE_SEND_CONFIRMED", actionSource: "MANUAL", lifecycle: "CONFIRMED", priceCents: 1795,
      extra: { mediaIds: ["9002"] }, ts: new Date(at.getTime() + 206),
    };
    for (const wrongScope of [{ agencyId: other.agencyId }, { creatorId: other.creatorId }, { dialogId: "700002" }]) {
      const ignored = await projectCustomDeliveryFromTeamEvent({ ...outgoing, ...wrongScope }, { db });
      assert.equal(ignored.matched, false);
    }
    const complete = await projectCustomDeliveryFromTeamEvent(outgoing, { db });
    assert.equal(complete.complete, true);
    const completed = await db.customOrder.findUnique({ where: { id: order.id } });
    assert.equal(completed.status, "COMPLETED");
    assert.equal(completed.deliveryMessageIds.length, 206);
    assert.equal(completed.deliveryOfferedCents, 2000);
    assert.deepEqual(completed.deliverySentMediaIds, ["9001", "9002"]);
    const lastReplay = await projectCustomDeliveryFromTeamEvent(outgoing, { db });
    assert.equal(lastReplay.idempotent, true);
    assert.equal(await db.customDeliveryReceipt.count({ where: { agencyId: s.agencyId, creatorId: s.creatorId, dialogId: order.dialogId, customOrderId: order.id } }), 206);
    return { ok: true, nativePostgres, migration, checks: [
      "200-to-205 historical receipt repair", "agency/creator/dialog isolation", "migration idempotency",
      "exact last-receipt replay without double money", "ready and manual phase beyond 200", "commit-current phase validation",
      "missing derived assets recover from exact approved submission", "late telemetry replay after completion",
    ] };
}

async function main() {
  const runtime = await createScaleSqlRuntime({ beforeMigration: migration });
  process.env.DATABASE_URL = runtime.url;
  process.env.DIRECT_URL = runtime.url;
  try { console.log(JSON.stringify(await runCustomDeliveryRecoveryProof({ db: runtime.db, nativePostgres: runtime.native === true }), null, 2)); }
  finally { await runtime.close(); }
}

module.exports = { runCustomDeliveryRecoveryProof };
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
