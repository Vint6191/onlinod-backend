"use strict";

// Real Prisma/SQL proof. The caller supplies a disposable database installed
// from the current migrations, with a pool of at least two connections.
// This module never reads DATABASE_URL, starts a server, or contacts a provider.
// Synthetic fixtures remain available for inspection until the caller drops
// its disposable database. The temporary rejection constraint is always removed.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const {
  createCustomOrder,
  updateCustomOrder,
  resolveOrAbortCustomCreate,
} = require("../../src/services/custom-orders-service");
const { withProductBilling } = require("../../src/services/product-billing-context-service");
const { assertTeamControlPlaneWriteAdmission, authorizeCreatorAccountWrite } = require("../../src/services/database-write-contract-service");

function initialReadBarrier(db, orderId) {
  let arrived = 0;
  let release;
  let reject;
  const observations = [];
  const ready = new Promise((resolve, fail) => { release = resolve; reject = fail; });
  const timer = setTimeout(() => reject(new Error("Two initial Custom order reads did not reach the barrier")), 10_000);
  // Both responses are actual Prisma results. Only their delivery to the
  // service is delayed; transaction reads, locks, CAS and rollback remain real.
  const delegate = new Proxy(db.customOrder, {
    get(target, property) {
      if (property === "findFirst") return async (args) => {
        const row = await target.findFirst(args);
        if (args?.where?.id === orderId && args.include && arrived < 2) {
          arrived += 1;
          observations.push(row?.updatedAt?.toISOString());
          if (arrived === 2) { clearTimeout(timer); release(); }
          await ready;
        }
        return row;
      };
      const value = target[property];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const client = new Proxy(db, {
    get(target, property) {
      if (property === "customOrder") return delegate;
      const value = target[property];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { client, observations, dispose() { clearTimeout(timer); } };
}

function sqlIdentifier(value) { return `"${String(value).replace(/"/g, '""')}"`; }
function sqlLiteral(value) { return `'${String(value).replace(/'/g, "''")}'`; }

async function runCustomOrderCommandsProof({ db } = {}) {
  assert.equal(typeof db?.$transaction, "function", "A real Prisma client for an isolated database is required");
  assert.equal(typeof db?.$queryRawUnsafe, "function", "The proof requires SQL storage");
  const checks = [];
  const prefix = `custom-commands220-${crypto.randomUUID()}`;
  const revision = new Date("2098-11-28T10:00:00.000Z");
  const dueAt = new Date("2098-11-30T10:00:00.000Z");
  const createdAt = new Date("2026-11-28T10:00:00.000Z");
  const trialEndsAt = new Date(Date.now() + 30 * 86_400_000);

  // Fixture writes use the same transaction-local writer contracts as current
  // production owners. All installed database guard triggers remain enabled.
  const seed = (work) => db.$transaction(async (tx) => {
    await assertTeamControlPlaneWriteAdmission(tx);
    await authorizeCreatorAccountWrite(tx);
    return work(tx);
  });

  async function check(name, work) {
    try {
      const details = await work();
      checks.push({ name, ok: true, ...(details || {}) });
      console.log("PASS custom-order-commands220:", name);
    } catch (error) {
      checks.push({ name, ok: false, code: error?.code || null, error: error?.message || String(error) });
      error.proofResult = { ok: false, checks };
      throw error;
    }
  }

  async function createScope(label) {
    return seed(async (tx) => {
      const agency = await tx.agency.create({ data: { name: `${prefix}-${label}`, trialEndsAt } });
      const user = await tx.user.create({ data: { email: `${prefix}-${label}@example.test`, passwordHash: "synthetic-proof-only" } });
      const member = await tx.agencyMember.create({ data: {
        agencyId: agency.id, userId: user.id, role: "OWNER", roleKey: "owner", assignedCreators: "all",
      } });
      const creator = await tx.creatorAccount.create({ data: { agencyId: agency.id, displayName: `${label} synthetic creator`, status: "READY" } });
      return { agencyId: agency.id, member, creatorId: creator.id };
    });
  }

  const scope = await createScope("primary");
  const foreign = await createScope("foreign");
  const command = (method, args, client = db, actor = scope) => withProductBilling(actor.agencyId,
    () => method({ agencyId: actor.agencyId, member: actor.member, db: client, ...args }));
  async function seedOrder(overrides = {}, actor = scope) {
    return db.customOrder.create({ data: {
      agencyId: actor.agencyId, creatorId: actor.creatorId, createdByMemberId: actor.member.id,
      dialogId: "220001", scenario: "Synthetic custom instructions", type: "CONTENT", contentKind: "VIDEO",
      status: "PENDING", priceCents: 10000, paidAmountCents: 2000, dueAt, createdAt, updatedAt: revision,
      ...overrides,
    } });
  }

  for (const status of ["PENDING", "COMPLETED"]) {
    await check(`${status}: concurrent payment edits share one revision and exactly one commits`, async () => {
      const order = await seedOrder({ status, ...(status === "COMPLETED" ? { completedAt: createdAt } : {}) });
      const barrier = initialReadBarrier(db, order.id);
      let outcomes;
      try {
        outcomes = await Promise.allSettled([3000, 4000].map((paidAmountCents) => command(updateCustomOrder,
          { orderId: order.id, input: { paidAmountCents }, now: revision }, barrier.client)));
      } finally { barrier.dispose(); }
      assert.deepEqual(barrier.observations, [revision.toISOString(), revision.toISOString()]);
      const accepted = outcomes.filter((outcome) => outcome.status === "fulfilled");
      const rejected = outcomes.filter((outcome) => outcome.status === "rejected");
      assert.equal(accepted.length, 1);
      assert.equal(rejected.length, 1);
      assert.equal(rejected[0].reason.code, "CUSTOM_ORDER_CONFLICT");
      const persisted = await db.customOrder.findUniqueOrThrow({ where: { id: order.id } });
      assert.equal(persisted.paidAmountCents, accepted[0].value.order.paidAmountCents);
      assert.equal(persisted.updatedAt.getTime(), revision.getTime() + 1);
      assert.equal(persisted.status, status);
      const auditCount = await db.auditLog.count({ where: { agencyId: scope.agencyId, targetId: order.id,
        action: status === "PENDING" ? "custom_order.update" : "custom_order.payment_update" } });
      assert.equal(auditCount, 1);
      return { conflictCode: rejected[0].reason.code, committedWrites: 1, auditCount, revisionDeltaMs: 1 };
    });
  }

  await check("same-type note/payment edit preserves a sent model deadline and rejects clearing it", async () => {
    const order = await seedOrder({ telegramTaskMessageId: 501, deliveredAt: createdAt });
    const saved = await command(updateCustomOrder, { orderId: order.id,
      input: { type: "CONTENT", internalNote: "Private note", paidAmountCents: 3000 }, now: revision });
    assert.equal(saved.order.dueAt, dueAt.toISOString());
    assert.equal(saved.order.internalNote, "Private note");
    assert.equal(saved.order.paidAmountCents, 3000);
    await assert.rejects(() => command(updateCustomOrder, { orderId: order.id, input: { dueAt: null }, now: revision }),
      (error) => error.code === "CUSTOM_ORDER_TELEGRAM_TASK_FIELDS_IMMUTABLE");
    const persisted = await db.customOrder.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(persisted.dueAt.toISOString(), dueAt.toISOString());
    assert.equal(persisted.updatedAt.toISOString(), saved.order.updatedAt);
  });

  await check("precommit deadline clearing preserves the single planned TASK and keeps reminders unarmed", async () => {
    const creator = await seed(async (tx) => {
      const account = await tx.agencyTelegramMtprotoAccount.create({ data: {
        agencyId: scope.agencyId, apiId: 220, encryptedPayload: "synthetic-not-a-telegram-session", iv: "synthetic", tag: "synthetic",
      } });
      return tx.creatorAccount.create({ data: {
        agencyId: scope.agencyId, displayName: "Synthetic planned-task creator", status: "READY",
        telegramContact: "@custom_commands220_fixture", telegramUserId: "220001", telegramAccountId: account.id,
      } });
    });
    const input = { creatorId: creator.id, dialogId: "220002", clientMutationId: crypto.randomUUID(),
      scenario: "Synthetic planned task", type: "CONTENT", contentKind: "PHOTO", dueAt: dueAt.toISOString(), priceCents: 5000 };
    const created = await command(createCustomOrder, { input, now: revision });
    const before = await db.telegramDeliveryIntent.findMany({ where: { agencyId: scope.agencyId, customOrderId: created.order.id } });
    assert.equal(before.length, 1);
    assert.equal(before[0].kind, "TASK");
    assert.equal(before[0].state, "PLANNED");
    const saved = await command(updateCustomOrder, { orderId: created.order.id, input: { dueAt: null }, now: revision });
    assert.equal(saved.order.dueAt, null);
    assert.equal(saved.order.nextReminderAt, null);
    const after = await db.telegramDeliveryIntent.findMany({ where: { agencyId: scope.agencyId, customOrderId: created.order.id } });
    assert.equal(after.length, 1);
    assert.equal(after[0].id, before[0].id);
    assert.equal(after[0].state, "PLANNED");
    assert.equal(after[0].commitStartedAt, null);
    assert.equal(await db.domainWorkItem.count({ where: { agencyId: scope.agencyId, parentObjectId: created.order.id,
      workClass: "CUSTOM_REMINDER", isOutstanding: true } }), 0);
    const resolved = await command(resolveOrAbortCustomCreate, { input, now: revision });
    assert.equal(resolved.state, "COMMITTED");
    assert.equal(resolved.order.id, created.order.id);
    assert.equal(resolved.order.dueAt, null);
  });

  await check("durable create abandonment blocks a delayed original request without an order or TASK", async () => {
    const input = { creatorId: scope.creatorId, dialogId: "220003", clientMutationId: crypto.randomUUID(), scenario: "Delayed synthetic create" };
    const resolved = await command(resolveOrAbortCustomCreate, { input, now: revision });
    assert.equal(resolved.state, "ABORTED");
    await assert.rejects(() => command(createCustomOrder, { input, now: revision }),
      (error) => error.code === "CUSTOM_ORDER_CREATE_ABORTED");
    assert.equal(await db.customOrder.count({ where: { agencyId: scope.agencyId, clientMutationId: input.clientMutationId } }), 0);
    const receipt = await db.managementCommandReceipt.findUniqueOrThrow({ where: { id: `custom-create:${scope.agencyId}:${input.clientMutationId}` } });
    assert.equal(receipt.status, "ABANDONED");
  });

  await check("physical fulfillment timestamps, finalization and terminal payment correction stay consistent", async () => {
    const input = { creatorId: scope.creatorId, dialogId: "220004", clientMutationId: crypto.randomUUID(),
      scenario: "Synthetic postcard", type: "PHYSICAL", physicalStatus: "WAITING", priceCents: 5000 };
    const created = await command(createCustomOrder, { input, now: revision });
    let previousRevision = new Date(created.order.updatedAt).getTime();
    let completed;
    for (const [index, physicalStatus] of ["READY", "SHIPPED", "COMPLETED"].entries()) {
      const at = new Date(revision.getTime() + (index + 1) * 1000);
      const result = await command(updateCustomOrder, { orderId: created.order.id, input: { physicalStatus }, now: at });
      assert.equal(result.order.physicalStatus, physicalStatus);
      assert.equal(result.order.status, physicalStatus === "COMPLETED" ? "COMPLETED" : "PENDING");
      assert.equal(result.order.physicalStatusChangedAt, at.toISOString());
      assert.ok(new Date(result.order.updatedAt).getTime() > previousRevision);
      previousRevision = new Date(result.order.updatedAt).getTime();
      if (physicalStatus === "COMPLETED") { assert.equal(result.order.completedAt, at.toISOString()); completed = result.order; }
    }
    const corrected = await command(updateCustomOrder, { orderId: created.order.id,
      input: { paidAmountCents: 5000 }, now: new Date(revision.getTime() + 4000) });
    assert.equal(corrected.order.status, "COMPLETED");
    assert.equal(corrected.order.completedAt, completed.completedAt);
    assert.equal(corrected.order.remainingAmountCents, 0);
    await assert.rejects(() => command(updateCustomOrder, { orderId: created.order.id, input: { status: "PENDING" } }),
      (error) => error.code === "CUSTOM_ORDER_ALREADY_FINALIZED");
    await assert.rejects(() => command(createCustomOrder, { input: { ...input, clientMutationId: crypto.randomUUID(), physicalStatus: "COMPLETED" } }),
      (error) => error.code === "CUSTOM_ORDER_PHYSICAL_INITIAL_STATUS_INVALID");
  });

  await check("membership creator scope and agency isolation reject writes without changing either tenant", async () => {
    const target = await seedOrder();
    const foreignOrder = await seedOrder({}, foreign);
    const scopedMember = await seed(async (tx) => {
      const scopedUser = await tx.user.create({ data: { email: `${prefix}-restricted@example.test`, passwordHash: "synthetic-proof-only" } });
      return tx.agencyMember.create({ data: {
        agencyId: scope.agencyId, userId: scopedUser.id, role: "OPERATOR", roleKey: "chatter", assignedCreators: [],
      } });
    });
    await assert.rejects(() => command(updateCustomOrder, { orderId: target.id, input: { paidAmountCents: 9999 } }, db,
      { ...scope, member: scopedMember }), (error) => error.code === "CREATOR_ACCESS_FORBIDDEN");
    await assert.rejects(() => command(updateCustomOrder, { orderId: foreignOrder.id, input: { paidAmountCents: 9999 } }),
      (error) => error.code === "CUSTOM_ORDER_NOT_FOUND");
    const rows = await db.customOrder.findMany({ where: { id: { in: [target.id, foreignOrder.id] } } });
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.paidAmountCents, 2000);
      assert.equal(row.updatedAt.toISOString(), revision.toISOString());
    }
  });

  await check("SQL submission rejection rolls cancellation, reminder work and audit back atomically", async () => {
    const order = await seedOrder();
    const submission = await db.customContentSubmission.create({ data: {
      agencyId: scope.agencyId, creatorId: scope.creatorId, customOrderId: order.id,
      pipelineDisposition: "ACTIVE", reviewStatus: "WAITING_REVIEW", receivedAt: createdAt,
    } });
    const beforeOrder = await db.customOrder.findUniqueOrThrow({ where: { id: order.id } });
    const beforeWork = await db.domainWorkItem.findMany({ where: { agencyId: scope.agencyId, parentObjectId: order.id }, orderBy: { id: "asc" } });
    const beforeAuditCount = await db.auditLog.count({ where: { agencyId: scope.agencyId, targetId: order.id } });
    const constraint = `proof_custom220_${crypto.randomBytes(8).toString("hex")}`;
    let installed = false;
    let rejected;
    try {
      // This fixture-only CHECK produces a real PostgreSQL write rejection at
      // the submission update, after the service has already written the order.
      await db.$executeRawUnsafe(`ALTER TABLE "CustomContentSubmission" ADD CONSTRAINT ${sqlIdentifier(constraint)}
        CHECK ("id" <> ${sqlLiteral(submission.id)} OR "pipelineDisposition" <> 'SALVAGE') NOT VALID`);
      installed = true;
      try {
        await command(updateCustomOrder, { orderId: order.id, input: { status: "CANCELLED", cancelReason: "Synthetic cancellation" }, now: revision });
      } catch (error) { rejected = error; }
      assert.ok(rejected, "The submission CHECK must reject the cancellation transaction");
      assert.ok(String(rejected.message).includes(constraint), "Failure must come from the intended SQL submission constraint");
      const afterOrder = await db.customOrder.findUniqueOrThrow({ where: { id: order.id } });
      const afterSubmission = await db.customContentSubmission.findUniqueOrThrow({ where: { id: submission.id } });
      const afterWork = await db.domainWorkItem.findMany({ where: { agencyId: scope.agencyId, parentObjectId: order.id }, orderBy: { id: "asc" } });
      assert.deepEqual(afterOrder, beforeOrder);
      assert.equal(afterSubmission.pipelineDisposition, "ACTIVE");
      assert.deepEqual(afterWork, beforeWork);
      assert.equal(await db.auditLog.count({ where: { agencyId: scope.agencyId, targetId: order.id } }), beforeAuditCount);
    } finally {
      if (installed) await db.$executeRawUnsafe(`ALTER TABLE "CustomContentSubmission" DROP CONSTRAINT ${sqlIdentifier(constraint)}`);
    }
    const cancelled = await command(updateCustomOrder, { orderId: order.id,
      input: { status: "CANCELLED", cancelReason: "Retry after removing synthetic rejection" }, now: revision });
    assert.equal(cancelled.order.status, "CANCELLED");
    assert.equal(cancelled.order.nextReminderAt, null);
    assert.equal((await db.customContentSubmission.findUniqueOrThrow({ where: { id: submission.id } })).pipelineDisposition, "SALVAGE");
    return { databaseRejectionCode: rejected.code, rollbackVerified: true, retryCommitted: true };
  });

  return { ok: true, checks };
}

module.exports = { runCustomOrderCommandsProof };

if (require.main === module) {
  console.error("Import runCustomOrderCommandsProof({db}) from an isolated, migrated PostgreSQL proof runner; this module never opens DATABASE_URL.");
  process.exitCode = 1;
}
