"use strict";
const { commitDatabaseFixture } = require("../../scripts/test-support/commit-database-fixture");


const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {
  buildUpdateData,
  createCustomOrder,
  listCustomOrders,
  mediaIdsArray,
  normalizeCreateInput,
  paymentSnapshot,
  resolveOrAbortCustomCreate,
  serializeOrder,
  updateCustomOrder,
} = require(process.env.ONLINOD_AUDIT_SOURCE_ROOT ? require("node:path").join(process.env.ONLINOD_AUDIT_SOURCE_ROOT, "src/services/custom-orders-service.js") : "./custom-orders-service");

function clone(value) {
  return value == null ? value : structuredClone(value);
}

let mutationSeq = 0;
function withCreateIntent(input = {}) {
  mutationSeq += 1;
  return { clientMutationId: `00000000-0000-4000-8000-${String(mutationSeq).padStart(12, "0")}`, ...input };
}

function fakeDb(seed = {}) {
  const creators = seed.creators || [
    { id: "creator-1", agencyId: "agency-1", displayName: "Model A", username: "model_a", avatarUrl: null, telegramContact: "@model_a", telegramUserId: "1001", telegramAccountId: "tg-1", deletedAt: null, status: "READY" },
    { id: "creator-2", agencyId: "agency-1", displayName: "Model B", username: "model_b", avatarUrl: null, telegramContact: "@model_b", telegramUserId: "1002", telegramAccountId: null, deletedAt: null, status: "READY" },
  ];
  const members = {
    "member-1": {
      id: "member-1", userId: "user-1", agencyId: "agency-1", displayName: "Chatter",
      role: "OPERATOR", roleKey: "chatter", assignedCreators: ["creator-1"], accessEpoch: 1,
      deletedAt: null, deactivatedAt: null, user: { name: "Chatter", email: "c@test" },
    },
  };
  if (seed.currentMember) members["member-1"] = { ...members["member-1"], ...clone(seed.currentMember) };
  const rows = (seed.orders || []).map(clone);
  const contentSubmissions = (seed.submissions || []).map(clone);
  const relayWrites = (seed.relayWrites || []).map(clone);
  const accounts = (seed.accounts || [{ id: "tg-1", agencyId: "agency-1", runtimeClaimedByDeviceId: null, runtimeClaimToken: null, runtimeClaimUntil: null }]).map(clone);
  const deliveryIntents = [];
  const createReceipts = (seed.createReceipts || []).map(clone);
  let seq = 0;

  const include = (row) => row ? {
    ...clone(row),
    creator: clone(creators.find((x) => x.id === row.creatorId) || null),
    createdByMember: clone(members[row.createdByMemberId] || null),
  } : null;

  function matches(row, where = {}) {
    if (Array.isArray(where.OR) && where.OR.length && !where.OR.some((candidate) => matches(row, candidate))) return false;
    if (where.id !== undefined && row.id !== where.id) return false;
    if (where.agencyId !== undefined && row.agencyId !== where.agencyId) return false;
    if (where.clientMutationId !== undefined && row.clientMutationId !== where.clientMutationId) return false;
    if (where.telegramTaskMessageId !== undefined && Number(row.telegramTaskMessageId) !== Number(where.telegramTaskMessageId)) return false;
    if (where.telegramReferenceMessageIds?.has !== undefined && !(Array.isArray(row.telegramReferenceMessageIds) && row.telegramReferenceMessageIds.map(Number).includes(Number(where.telegramReferenceMessageIds.has)))) return false;
    if (where.type !== undefined && String(row.type || "CONTENT") !== String(where.type)) return false;
    if (where.creatorId) {
      if (typeof where.creatorId === "string" && row.creatorId !== where.creatorId) return false;
      if (where.creatorId.in && !where.creatorId.in.includes(row.creatorId)) return false;
    }
    if (where.dialogId !== undefined && row.dialogId !== where.dialogId) return false;
    if (where.status !== undefined && row.status !== where.status) return false;
    if (where.dueAt?.lt !== undefined) {
      const due = row.dueAt ? new Date(row.dueAt).getTime() : NaN;
      const before = new Date(where.dueAt.lt).getTime();
      if (!Number.isFinite(due) || !Number.isFinite(before) || due >= before) return false;
    }
    if (where.dueAt?.gte !== undefined) {
      const due = row.dueAt ? new Date(row.dueAt).getTime() : NaN;
      const floor = new Date(where.dueAt.gte).getTime();
      if (!Number.isFinite(due) || !Number.isFinite(floor) || due < floor) return false;
    }
    if (where.dueAt?.lte !== undefined) {
      const due = row.dueAt ? new Date(row.dueAt).getTime() : NaN;
      const ceiling = new Date(where.dueAt.lte).getTime();
      if (!Number.isFinite(due) || !Number.isFinite(ceiling) || due > ceiling) return false;
    }
    if (where.scheduledAt?.lt !== undefined) {
      const scheduled = row.scheduledAt ? new Date(row.scheduledAt).getTime() : NaN;
      const before = new Date(where.scheduledAt.lt).getTime();
      if (!Number.isFinite(scheduled) || !Number.isFinite(before) || scheduled >= before) return false;
    }
    if (where.scheduledAt?.gt !== undefined) {
      const scheduled = row.scheduledAt ? new Date(row.scheduledAt).getTime() : NaN;
      if (!Number.isFinite(scheduled) || scheduled <= new Date(where.scheduledAt.gt).getTime()) return false;
    }
    if (where.scheduledAt?.gte !== undefined) {
      const scheduled = row.scheduledAt ? new Date(row.scheduledAt).getTime() : NaN;
      const floor = new Date(where.scheduledAt.gte).getTime();
      if (!Number.isFinite(scheduled) || !Number.isFinite(floor) || scheduled < floor) return false;
    }
    if (where.scheduledAt?.lte !== undefined) {
      const scheduled = row.scheduledAt ? new Date(row.scheduledAt).getTime() : NaN;
      const ceiling = new Date(where.scheduledAt.lte).getTime();
      if (!Number.isFinite(scheduled) || !Number.isFinite(ceiling) || scheduled > ceiling) return false;
    }
    return true;
  }

  return {
    _rows: rows, _contentSubmissions: contentSubmissions, _relayWrites: relayWrites, _deliveryIntents: deliveryIntents, _createReceipts: createReceipts,
    managementCommandReceipt: {
      async findUnique({ where }) { return clone(createReceipts.find((row) => row.id === where.id) || null); },
      async create({ data }) {
        if (createReceipts.some((row) => row.id === data.id)) throw Object.assign(new Error("duplicate receipt"), { code: "P2002" });
        createReceipts.push(clone(data));
        return clone(data);
      },
    },
    agency: {
      async findFirst({ where }) { return where.id === "agency-1" ? { id: "agency-1", deletedAt: null, status: "ACTIVE" } : null; },
      async findUnique({ where }) { return where.id === "agency-1" ? { id: "agency-1", deletedAt: null, status: "ACTIVE" } : null; },
    },
    workspaceSetting: { async findUnique() { return null; } },
    agencyMember: {
      async findFirst({ where }) {
        const row = members[where.id];
        if (!row || row.id !== where.id || row.userId !== where.userId || row.agencyId !== where.agencyId || row.deletedAt || row.deactivatedAt) return null;
        return clone(row);
      },
    },
    agencyTelegramMtprotoAccount: {
      async findFirst({ where }) {
        const row = accounts.find((candidate) => candidate.id === where.id && candidate.agencyId === where.agencyId);
        return clone(row || null);
      },
      async findMany({ where }) { return accounts.filter((row) => row.agencyId === where.agencyId).map((row) => ({ id: row.id })); },
      async updateMany({ where, data }) {
        const row = accounts.find((candidate) => candidate.id === where.id && candidate.agencyId === where.agencyId
          && (where.runtimeClaimedByDeviceId === undefined || candidate.runtimeClaimedByDeviceId === where.runtimeClaimedByDeviceId)
          && (where.runtimeClaimToken === undefined || candidate.runtimeClaimToken === where.runtimeClaimToken));
        if (!row) return { count: 0 }; Object.assign(row, clone(data)); return { count: 1 };
      },
    },
    creatorAccount: {
      async findFirst({ where }) {
        return clone(creators.find((row) => row.agencyId === where.agencyId && !row.deletedAt
          && (typeof where.id !== "string" || row.id === where.id)
          && (!where.id?.in || where.id.in.includes(row.id))
          && (where.telegramUserId === undefined || String(row.telegramUserId || "") === String(where.telegramUserId))) || null);
      },
      async findMany({ where }) {
        return creators.filter((row) => row.agencyId === where.agencyId && !row.deletedAt
          && (!where.id?.in || where.id.in.includes(row.id))
          && (where.telegramContact?.not !== null || row.telegramContact !== null)).map(clone);
      },
    },
    customContentSubmission: {
      async findFirst({ where }) {
        return clone(contentSubmissions.find((row) =>
          (where.agencyId === undefined || row.agencyId === where.agencyId)
          && (where.customOrderId === undefined || row.customOrderId === where.customOrderId)
        ) || null);
      },
      async findMany({ where = {}, select = null }) {
        const found = contentSubmissions.filter((row) =>
          (where.agencyId === undefined || row.agencyId === where.agencyId)
          && (where.customOrderId === undefined || row.customOrderId === where.customOrderId)
          && (where.pipelineDisposition === undefined || String(row.pipelineDisposition || "ACTIVE") === String(where.pipelineDisposition))
        );
        if (!select) return found.map(clone);
        return found.map((row) => Object.fromEntries(Object.entries(select).filter(([, enabled]) => enabled).map(([key]) => [key, clone(row[key])])));
      },
      async updateMany({ where = {}, data = {} }) {
        let count = 0;
        for (const row of contentSubmissions) {
          if (where.agencyId !== undefined && row.agencyId !== where.agencyId) continue;
          if (where.customOrderId !== undefined && row.customOrderId !== where.customOrderId) continue;
          if (where.id !== undefined && row.id !== where.id) continue;
          if (where.pipelineDisposition !== undefined && String(row.pipelineDisposition || "ACTIVE") !== String(where.pipelineDisposition)) continue;
          Object.assign(row, clone(data));
          count += 1;
        }
        return { count };
      },
    },
    automationDelivery: {
      async findFirst({ where = {} }) {
        const found = relayWrites.find((row) => {
          if (where.agencyId !== undefined && row.agencyId !== where.agencyId) return false;
          if (where.creatorId !== undefined && row.creatorId !== where.creatorId) return false;
          if (where.actionType !== undefined && row.actionType !== where.actionType) return false;
          if (where.targetId !== undefined && row.targetId !== where.targetId) return false;
          if (Array.isArray(where.OR) && where.OR.length) {
            const matched = where.OR.some((candidate) => {
              if (candidate?.status?.in) return candidate.status.in.includes(row.status);
              if (candidate?.status !== undefined && row.status !== candidate.status) return false;
              if (candidate?.failureCode !== undefined && row.failureCode !== candidate.failureCode) return false;
              return candidate?.status !== undefined || candidate?.failureCode !== undefined;
            });
            if (!matched) return false;
          }
          return true;
        });
        return found ? clone(found) : null;
      },
      async updateMany({ where = {}, data = {} }) {
        let count = 0;
        for (const row of relayWrites) {
          if (where.agencyId !== undefined && row.agencyId !== where.agencyId) continue;
          if (where.creatorId !== undefined && row.creatorId !== where.creatorId) continue;
          if (where.actionType !== undefined && row.actionType !== where.actionType) continue;
          if (where.status?.in && !where.status.in.includes(row.status)) continue;
          if (Array.isArray(where.OR) && where.OR.length) {
            const matched = where.OR.some((candidate) => {
              const prefix = candidate?.targetId?.startsWith;
              return typeof prefix === "string" && String(row.targetId || "").startsWith(prefix);
            });
            if (!matched) continue;
          }
          for (const [key, value] of Object.entries(data)) {
            if (value && typeof value === "object" && Number.isFinite(Number(value.increment))) {
              row[key] = Number(row[key] || 0) + Number(value.increment);
            } else {
              row[key] = clone(value);
            }
          }
          count += 1;
        }
        return { count };
      },
    },
    customOrder: {
      async create({ data }) {
        const now = new Date("2026-08-17T20:00:00.000Z");
        const row = { id: `order-${++seq}`, ...clone(data), createdAt: now, updatedAt: now, acceptedAt: null, completedAt: null, deliveredAt: null, cancelledAt: null, cancelReason: null };
        rows.push(row);
        return include(row);
      },
      async findFirst({ where }) { return include(rows.find((row) => matches(row, where)) || null); },
      async updateMany({ where, data }) {
        const row = rows.find((item) => matches(item, where)
          && (where.updatedAt === undefined || new Date(item.updatedAt).getTime() === new Date(where.updatedAt).getTime()));
        if (!row) return { count: 0 };
        Object.assign(row, clone(data), { updatedAt: data.updatedAt ? new Date(data.updatedAt) : new Date(seed.writeNow || "2026-08-17T20:01:00.000Z") });
        return { count: 1 };
      },
      async update({ where, data }) {
        const row = rows.find((item) => item.id === where.id);
        if (!row) throw new Error("not found");
        Object.assign(row, clone(data), { updatedAt: data.updatedAt ? new Date(data.updatedAt) : new Date(seed.writeNow || "2026-08-17T20:01:00.000Z") });
        return include(row);
      },
      async findMany({ where, select, take = 10000, skip = 0 }) {
        const found = rows.filter((row) => matches(row, where)).slice(skip, skip + take);
        if (select) return found.map((row) => Object.fromEntries(Object.keys(select).filter((key) => select[key]).map((key) => [key, clone(row[key])])));
        return found.map(include);
      },
      async count({ where }) { return rows.filter((row) => matches(row, where)).length; },
    },
    telegramDeliveryIntent: {
      async findUnique({ where }) { return clone(deliveryIntents.find((row) => row.logicalKey === where.logicalKey) || null); },
      async findFirst({ where }) {
        const row = deliveryIntents.find((candidate) =>
          (where.id === undefined || candidate.id === where.id)
          && (where.agencyId === undefined || candidate.agencyId === where.agencyId)
          && (where.customOrderId === undefined || candidate.customOrderId === where.customOrderId)
          && (where.kind === undefined || (where.kind?.in ? where.kind.in.includes(candidate.kind) : candidate.kind === where.kind))
          && (where.state === undefined || (where.state?.in ? where.state.in.includes(candidate.state) : candidate.state === where.state))
        );
        return clone(row || null);
      },
      async create({ data }) {
        const row = { id: `telegram-intent-${deliveryIntents.length + 1}`, claimRevision: 0, remoteMessageId: null, remoteSentAt: null, confirmedAt: null, commitStartedAt: null, outcomeReason: null, ...clone(data), updatedAt: new Date("2026-08-17T20:00:00.000Z") };
        deliveryIntents.push(row); return clone(row);
      },
    },
    auditLog: { async create({ data }) { return { id: `audit-${seq}`, ...clone(data) }; } },
    async $executeRawUnsafe() { return 1; },
    async $transaction(fn) { return fn({ ...(this), $transaction: undefined }); },
  };
}

const member = { id: "member-1", userId: "user-1", agencyId: "agency-1", role: "OPERATOR", roleKey: "chatter", assignedCreators: ["creator-1"], accessEpoch: 1 };

test("legacy media id parser stays deterministic but CONTENT manual media truth is retired", () => {
  assert.deepEqual(mediaIdsArray("10 20,20;30"), ["10", "20", "30"]);
  assert.throws(
    () => normalizeCreateInput(withCreateIntent({ creatorId: "c", dialogId: "42", scenario: "hello", mediaIds: ["10", "20", "10"], price: 12.34 })),
    (error) => error?.code === "CUSTOM_ORDER_CONTENT_MEDIA_IDS_RETIRED" && error?.status === 409,
  );
});

test("custom order create is creator-scoped and starts pending", async () => {
  const db = fakeDb();
  const result = await createCustomOrder({
    agencyId: "agency-1",
    member,
    input: withCreateIntent({ creatorId: "creator-1", dialogId: "422411209", scenario: "5 minute custom", dueAt: "2026-08-18T20:00:00Z", price: 150 }),
    db: commitDatabaseFixture(db),
  });
  assert.equal(result.ok, true);
  assert.equal(result.order.status, "PENDING");
  assert.equal(result.order.priceCents, 15000);
  assert.deepEqual(result.order.mediaIds, []);
  assert.equal(result.order.createdBy.name, "Chatter");
  assert.equal("agencyId" in result.order, false);
  assert.equal(result.order.creatorId, "creator-1");
  assert.equal("createdByMemberId" in result.order, false);
  await assert.rejects(() => createCustomOrder({ agencyId: "agency-1", member, input: withCreateIntent({ creatorId: "creator-2", dialogId: "1", scenario: "x" }), db: commitDatabaseFixture(db) }), error => error?.code === "CUSTOM_MANAGEMENT_CREATOR_ACCESS_FORBIDDEN");
});


test("custom payment amounts use integer cents and derive status/remaining instead of persisting flags", async () => {
  assert.deepEqual(paymentSnapshot(6000, 0), { paidAmountCents: 0, paidAmount: 0, remainingAmountCents: 6000, remainingAmount: 60, paymentStatus: "NOT_PAID" });
  assert.deepEqual(paymentSnapshot(6000, 4000), { paidAmountCents: 4000, paidAmount: 40, remainingAmountCents: 2000, remainingAmount: 20, paymentStatus: "PARTIALLY_PAID" });
  assert.deepEqual(paymentSnapshot(6000, 7000), { paidAmountCents: 7000, paidAmount: 70, remainingAmountCents: 0, remainingAmount: 0, paymentStatus: "PAID_IN_FULL" });

  const db = fakeDb();
  const result = await createCustomOrder({
    agencyId: "agency-1", member,
    input: withCreateIntent({ creatorId: "creator-1", dialogId: "422411209", scenario: "paid in parts", price: 60, paidAmount: 40 }),
    db: commitDatabaseFixture(db),
  });
  assert.equal(result.order.priceCents, 6000);
  assert.equal(result.order.paidAmountCents, 4000);
  assert.equal(result.order.paidAmount, 40);
  assert.equal(result.order.remainingAmountCents, 2000);
  assert.equal(result.order.remainingAmount, 20);
  assert.equal(result.order.paymentStatus, "PARTIALLY_PAID");
  assert.equal("remainingAmountCents" in db._rows[0], false, "remaining amount must be derived, not stored");
  assert.equal("paymentStatus" in db._rows[0], false, "payment status must be derived, not stored");
});

test("editing total or paid amount deterministically recomputes payment state and preserves overpayment", async () => {
  const db = fakeDb({ orders: [{
    id: "order-pay", agencyId: "agency-1", creatorId: "creator-1", dialogId: "422", createdByMemberId: "member-1",
    scenario: "payment", internalNote: null, type: "CONTENT", contentKind: "VIDEO", status: "PENDING", dueAt: null, scheduledAt: null, durationMinutes: null, physicalStatus: null,
    acceptedAt: null, completedAt: null, deliveredAt: null, cancelledAt: null, cancelReason: null, mediaIds: "", priceCents: 6000, paidAmountCents: 4000,
    telegramTaskMessageId: null, telegramReferenceMessageIds: [], reminderConfig: null, nextReminderAt: null, lastReminderAt: null, lastReminderKey: null, reminderClaimToken: null, reminderClaimUntil: null,
    createdAt: new Date("2026-08-21T10:00:00.000Z"), updatedAt: new Date("2026-08-21T10:00:00.000Z"),
  }] });
  const raised = await updateCustomOrder({ agencyId: "agency-1", member, orderId: "order-pay", input: { price: 100 }, db: commitDatabaseFixture(db) });
  assert.equal(raised.order.paidAmount, 40);
  assert.equal(raised.order.remainingAmount, 60);
  assert.equal(raised.order.paymentStatus, "PARTIALLY_PAID");

  const overpaid = await updateCustomOrder({ agencyId: "agency-1", member, orderId: "order-pay", input: { paidAmount: 120 }, db: commitDatabaseFixture(db) });
  assert.equal(overpaid.order.paidAmount, 120);
  assert.equal(overpaid.order.remainingAmount, 0);
  assert.equal(overpaid.order.paymentStatus, "PAID_IN_FULL");
});

test("paid amount can be corrected after finalization without reopening immutable production fields", async () => {
  const db = fakeDb({ orders: [{
    id: "order-final-pay", agencyId: "agency-1", creatorId: "creator-1", dialogId: "422", createdByMemberId: "member-1", scenario: "done", internalNote: null,
    type: "CONTENT", contentKind: "PHOTO", status: "COMPLETED", dueAt: null, scheduledAt: null, durationMinutes: null, physicalStatus: null, acceptedAt: null,
    completedAt: new Date("2026-08-21T10:30:00.000Z"), deliveredAt: null, cancelledAt: null, cancelReason: null, mediaIds: "44", priceCents: 6000, paidAmountCents: 2000,
    telegramTaskMessageId: null, telegramReferenceMessageIds: [], reminderConfig: null, nextReminderAt: null, lastReminderAt: null, lastReminderKey: null, reminderClaimToken: null, reminderClaimUntil: null,
    createdAt: new Date("2026-08-21T10:00:00.000Z"), updatedAt: new Date("2026-08-21T10:30:00.000Z"),
  }] });
  const corrected = await updateCustomOrder({ agencyId: "agency-1", member, orderId: "order-final-pay", input: { paidAmount: 60 }, db: commitDatabaseFixture(db) });
  assert.equal(corrected.order.status, "COMPLETED");
  assert.equal(corrected.order.paymentStatus, "PAID_IN_FULL");
  assert.equal(corrected.order.remainingAmount, 0);
  await assert.rejects(
    () => updateCustomOrder({ agencyId: "agency-1", member, orderId: "order-final-pay", input: { price: 80 } , db: commitDatabaseFixture(db) }),
    (error) => error?.code === "CUSTOM_ORDER_ALREADY_FINALIZED" && error?.status === 409,
  );
});



test("completed/cancelled transitions own their timestamps and cancellation requires reason", () => {
  const now = new Date("2026-08-17T21:00:00Z");
  const base = { status: "PENDING", completedAt: null, cancelledAt: null, cancelReason: null, priceCents: 0 };
  const completed = buildUpdateData(base, { status: "COMPLETED", completedAt: "2000-01-01T00:00:00Z", mediaIds: ["100", "101"] }, now);
  assert.equal(completed.completedAt.toISOString(), now.toISOString(), "client cannot forge completedAt");
  assert.equal(completed.cancelledAt, null);
  assert.equal(completed.mediaIds, "100 101");
  assert.throws(() => buildUpdateData(base, { status: "CANCELLED" }, now), /cancelReason is required/);
  const cancelled = buildUpdateData(base, { status: "CANCELLED", cancelReason: "fan changed mind", cancelledAt: "2000-01-01T00:00:00Z" }, now);
  assert.equal(cancelled.cancelledAt.toISOString(), now.toISOString(), "client cannot forge cancelledAt");
  assert.equal(cancelled.cancelReason, "fan changed mind");
});

test("PENDING Custom mutations are fenced after CUSTOM_MANUAL_SEND crosses the physical commit boundary", async () => {
  const updatedAt = new Date("2026-08-21T10:00:00.000Z");
  const baseOrder = {
    id: "order-manual-inflight", agencyId: "agency-1", creatorId: "creator-1", dialogId: "422", createdByMemberId: "member-1",
    scenario: "manual delivery", internalNote: null, type: "CONTENT", contentKind: "VIDEO", status: "PENDING",
    dueAt: null, scheduledAt: null, durationMinutes: null, physicalStatus: null, acceptedAt: null, completedAt: null,
    deliveredAt: null, fanDeliveredAt: null, cancelledAt: null, cancelReason: null, mediaIds: "", priceCents: 6000, paidAmountCents: 1000,
    deliveryOfferedCents: 0, deliverySentMediaIds: [], deliveryMessageIds: [], telegramTaskMessageId: null, telegramReferenceMessageIds: [],
    reminderConfig: null, nextReminderAt: null, lastReminderAt: null, lastReminderKey: null, reminderClaimToken: null, reminderClaimUntil: null,
    createdAt: updatedAt, updatedAt,
  };
  const cases = [
    { status: "COMMITTING", failureCode: null },
    { status: "RECONCILE_REQUIRED", failureCode: null },
    { status: "FAILED", failureCode: "outcome_unresolved_do_not_retry" },
  ];
  for (const state of cases) {
    const db = fakeDb({ orders: [baseOrder], relayWrites: [{
      id: `manual-${state.status}`, agencyId: "agency-1", creatorId: "creator-1", actionType: "CUSTOM_MANUAL_SEND",
      targetId: "order-manual-inflight", status: state.status, failureCode: state.failureCode,
      createdAt: updatedAt, updatedAt,
    }] });
    await assert.rejects(
      () => updateCustomOrder({ agencyId: "agency-1", member, orderId: "order-manual-inflight", input: { price: 70 }, db: commitDatabaseFixture(db) }),
      (error) => error?.code === "CUSTOM_DELIVERY_COMMIT_IN_FLIGHT" && error?.status === 409,
      `${state.status} must block business mutation until the remote outcome is settled`,
    );
    assert.equal(db._rows[0].priceCents, 6000);
  }
});

test("precommit CUSTOM_MANUAL_SEND does not freeze a PENDING Custom; commit-time current-state recheck owns staleness", async () => {
  const updatedAt = new Date("2026-08-21T10:00:00.000Z");
  const db = fakeDb({ orders: [{
    id: "order-manual-precommit", agencyId: "agency-1", creatorId: "creator-1", dialogId: "422", createdByMemberId: "member-1",
    scenario: "manual delivery", internalNote: null, type: "CONTENT", contentKind: "VIDEO", status: "PENDING",
    dueAt: null, scheduledAt: null, durationMinutes: null, physicalStatus: null, acceptedAt: null, completedAt: null,
    deliveredAt: null, fanDeliveredAt: null, cancelledAt: null, cancelReason: null, mediaIds: "", priceCents: 6000, paidAmountCents: 1000,
    deliveryOfferedCents: 0, deliverySentMediaIds: [], deliveryMessageIds: [], telegramTaskMessageId: null, telegramReferenceMessageIds: [],
    reminderConfig: null, nextReminderAt: null, lastReminderAt: null, lastReminderKey: null, reminderClaimToken: null, reminderClaimUntil: null,
    createdAt: updatedAt, updatedAt,
  }], relayWrites: [{
    id: "manual-running", agencyId: "agency-1", creatorId: "creator-1", actionType: "CUSTOM_MANUAL_SEND",
    targetId: "order-manual-precommit", status: "RUNNING", failureCode: null, createdAt: updatedAt, updatedAt,
  }] });
  const result = await updateCustomOrder({ agencyId: "agency-1", member, orderId: "order-manual-precommit", input: { price: 70 }, db: commitDatabaseFixture(db) });
  assert.equal(result.order.priceCents, 7000);
});

test("CONTENT cancellation atomically terminalizes only proven-precommit relay writes and preserves COMMITTING for reconciliation", async () => {
  const updatedAt = new Date("2026-08-21T10:00:00.000Z");
  const db = fakeDb({
    orders: [{
      id: "order-cancel-content", agencyId: "agency-1", creatorId: "creator-1", dialogId: "422", createdByMemberId: "member-1",
      scenario: "cancel while media relay is in flight", internalNote: null, type: "CONTENT", contentKind: "BOTH", status: "PENDING",
      dueAt: null, scheduledAt: null, durationMinutes: null, physicalStatus: null, acceptedAt: null, completedAt: null,
      deliveredAt: null, fanDeliveredAt: null, cancelledAt: null, cancelReason: null, mediaIds: "", priceCents: 0, paidAmountCents: 0,
      telegramTaskMessageId: null, telegramReferenceMessageIds: [], reminderConfig: null, nextReminderAt: null, lastReminderAt: null,
      lastReminderKey: null, reminderClaimToken: null, reminderClaimUntil: null, contentBoundAt: updatedAt,
      createdAt: updatedAt, updatedAt,
    }],
    submissions: [{
      id: "submission-cancel-content", agencyId: "agency-1", creatorId: "creator-1", customOrderId: "order-cancel-content",
      pipelineDisposition: "ACTIVE", pipelineDispositionReason: null, pipelineDispositionChangedAt: null,
    }],
    relayWrites: [
      { id: "relay-claimed", agencyId: "agency-1", creatorId: "creator-1", actionType: "CUSTOM_RELAY_SEND", targetId: "submission-cancel-content:0", status: "CLAIMED", leaseRevision: 2, claimedByDeviceId: "device-a", claimUntil: new Date("2026-08-21T10:05:00Z") },
      { id: "relay-running", agencyId: "agency-1", creatorId: "creator-1", actionType: "CUSTOM_RELAY_SEND", targetId: "submission-cancel-content:1", status: "RUNNING", leaseRevision: 3, claimedByDeviceId: "device-a", claimUntil: new Date("2026-08-21T10:05:00Z") },
      { id: "relay-committing", agencyId: "agency-1", creatorId: "creator-1", actionType: "CUSTOM_RELAY_SEND", targetId: "submission-cancel-content:2", status: "COMMITTING", leaseRevision: 4, claimedByDeviceId: "device-a", claimUntil: new Date("2026-08-21T10:05:00Z") },
    ],
  });

  const result = await updateCustomOrder({
    agencyId: "agency-1", member, orderId: "order-cancel-content",
    input: { status: "CANCELLED", cancelReason: "fan changed mind" },
    now: new Date("2026-08-21T10:01:00.000Z"), db: commitDatabaseFixture(db),
  });

  assert.equal(result.order.status, "CANCELLED");
  assert.equal(db._contentSubmissions[0].pipelineDisposition, "SALVAGE");
  const byId = new Map(db._relayWrites.map((row) => [row.id, row]));
  assert.equal(byId.get("relay-claimed").status, "CANCELED");
  assert.equal(byId.get("relay-running").status, "CANCELED");
  assert.equal(byId.get("relay-claimed").claimedByDeviceId, null);
  assert.equal(byId.get("relay-running").claimedByDeviceId, null);
  assert.equal(byId.get("relay-committing").status, "COMMITTING", "already-crossed commit boundary must survive cancellation for reconciliation");
});

test("list applies member creator scope and reports pending/overdue counters", async () => {
  const db = fakeDb({ orders: [
    { id: "a", agencyId: "agency-1", creatorId: "creator-1", dialogId: "1", createdByMemberId: "member-1", scenario: "A", internalNote: null, status: "PENDING", dueAt: new Date("2026-08-17T19:00:00Z"), acceptedAt: null, completedAt: null, deliveredAt: null, cancelledAt: null, cancelReason: null, mediaIds: "", priceCents: 1000, createdAt: new Date("2026-08-17T18:00:00Z"), updatedAt: new Date("2026-08-17T18:00:00Z") },
    { id: "b", agencyId: "agency-1", creatorId: "creator-2", dialogId: "2", createdByMemberId: "member-1", scenario: "B", internalNote: null, status: "PENDING", dueAt: new Date("2026-08-18T19:00:00Z"), acceptedAt: null, completedAt: null, deliveredAt: null, cancelledAt: null, cancelReason: null, mediaIds: "", priceCents: 2000, createdAt: new Date("2026-08-17T18:00:00Z"), updatedAt: new Date("2026-08-17T18:00:00Z") },
  ] });
  const result = await listCustomOrders({ agencyId: "agency-1", member, pendingOnly: true, now: new Date("2026-08-17T20:00:00Z"), db: commitDatabaseFixture(db) });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].creator.name, "Model A");
  assert.deepEqual(result.counts, { pending: 1, completed: 0, missed: 0, cancelled: 0, overdue: 1, dueSoon: 0 });
});

test("CALL manual completion preserves the journal row while CONTENT uses the delivery projector only", async () => {
  const db = fakeDb({ orders: [
    { id: "order-x", agencyId: "agency-1", creatorId: "creator-1", dialogId: "422", createdByMemberId: "member-1", scenario: "old", internalNote: null, type: "CALL", contentKind: null, status: "PENDING", dueAt: null, scheduledAt: new Date("2026-08-17T21:00:00Z"), durationMinutes: 30, acceptedAt: null, completedAt: null, deliveredAt: null, cancelledAt: null, cancelReason: null, mediaIds: "", priceCents: 0, telegramTaskMessageId: null, createdAt: new Date("2026-08-17T18:00:00Z"), updatedAt: new Date("2026-08-17T18:00:00Z") },
  ] });
  const result = await updateCustomOrder({ agencyId: "agency-1", member, orderId: "order-x", input: { status: "COMPLETED", scenario: "done" }, now: new Date("2026-08-17T22:00:00Z"), db: commitDatabaseFixture(db) });
  assert.equal(result.order.status, "COMPLETED");
  assert.equal(result.order.scenario, "done");
  assert.deepEqual(result.order.mediaIds, []);
  assert.equal(result.order.completedAt, "2026-08-17T22:00:00.000Z");
  assert.equal(serializeOrder(db._rows[0], new Date("2026-08-17T23:00:00Z")).status, "COMPLETED");
});


test("terminal custom orders are immutable and duplicate finalization is idempotent", async () => {
  const db = fakeDb({ orders: [
    { id: "order-done", agencyId: "agency-1", creatorId: "creator-1", dialogId: "422", createdByMemberId: "member-1", scenario: "done", internalNote: null, type: "CALL", contentKind: null, status: "COMPLETED", dueAt: null, scheduledAt: new Date("2026-08-17T20:00:00Z"), durationMinutes: 30, acceptedAt: null, completedAt: new Date("2026-08-17T21:00:00Z"), deliveredAt: null, cancelledAt: null, cancelReason: null, mediaIds: "", priceCents: 1000, createdAt: new Date("2026-08-17T18:00:00Z"), updatedAt: new Date("2026-08-17T21:00:00Z") },
  ] });
  const retry = await updateCustomOrder({ agencyId: "agency-1", member, orderId: "order-done", input: { creatorId: "creator-1", status: "COMPLETED" }, db: commitDatabaseFixture(db) });
  assert.equal(retry.order.status, "COMPLETED");
  await assert.rejects(
    () => updateCustomOrder({ agencyId: "agency-1", member, orderId: "order-done", input: { creatorId: "creator-1", status: "CANCELLED", cancelReason: "late" }, db: commitDatabaseFixture(db) }),
    (error) => error?.code === "CUSTOM_ORDER_ALREADY_FINALIZED" && error?.status === 409,
  );
  await assert.rejects(
    () => updateCustomOrder({ agencyId: "agency-1", member, orderId: "order-done", input: { creatorId: "creator-1", scenario: "rewrite history" }, db: commitDatabaseFixture(db) }),
    (error) => error?.code === "CUSTOM_ORDER_ALREADY_FINALIZED",
  );
});

test("business-critical text and media limits reject instead of silently truncating", () => {
  assert.throws(
    () => normalizeCreateInput(withCreateIntent({ creatorId: "c", dialogId: "42", scenario: "x".repeat(12_001) })),
    (error) => error?.code === "CUSTOM_ORDER_SCENARIO_TOO_LONG",
  );
  assert.throws(
    () => normalizeCreateInput(withCreateIntent({ creatorId: "c", dialogId: "42", scenario: "ok", internalNote: "n".repeat(4_001) })),
    (error) => error?.code === "CUSTOM_ORDER_INTERNALNOTE_TOO_LONG",
  );
  assert.throws(
    () => normalizeCreateInput(withCreateIntent({ creatorId: "c", dialogId: "42", scenario: "ok", mediaIds: Array.from({ length: 201 }, (_, index) => String(index + 1)) })),
    (error) => error?.code === "CUSTOM_ORDER_MEDIA_IDS_LIMIT",
  );
  assert.throws(
    () => normalizeCreateInput(withCreateIntent({ creatorId: "c", dialogId: "42", scenario: "ok", priceCents: 2_147_483_648 })),
    (error) => error?.code === "CUSTOM_ORDER_PRICE_TOO_LARGE",
  );
});


test("V2 types keep one CustomOrder row and do not arm reminders before canonical Telegram TASK confirmation", async () => {
  const db = fakeDb();
  const call = await createCustomOrder({
    agencyId: "agency-1",
    member,
    now: new Date("2026-08-19T12:00:00.000Z"),
    input: withCreateIntent({
      creatorId: "creator-1",
      dialogId: "422411209",
      scenario: "Private call",
      type: "CALL",
      scheduledAt: "2026-08-19T15:00:00.000Z",
      durationMinutes: 45,
      reminderConfig: { enabled: true, offsetsMinutes: [135, 47, 5] },
      price: 200,
    }),
    db: commitDatabaseFixture(db),
  });
  assert.equal(call.order.type, "CALL");
  assert.equal(call.order.contentKind, null);
  assert.equal(call.order.durationMinutes, 45);
  assert.equal(call.order.nextReminderAt, null, "reminder schedule must remain unarmed until canonical Telegram TASK confirmation");

  const physical = await createCustomOrder({
    agencyId: "agency-1",
    member,
    now: new Date("2026-08-19T12:00:00.000Z"),
    input: withCreateIntent({ creatorId: "creator-1", dialogId: "422411209", scenario: "Panties sale", type: "PHYSICAL", price: 80 }),
    db: commitDatabaseFixture(db),
  });
  assert.equal(physical.order.type, "PHYSICAL");
  assert.equal(physical.order.physicalStatus, "WAITING");
  assert.equal(physical.order.nextReminderAt, null, "physical reminders are off by default");
});


test("ordinary edits preserve the current reminder while policy edits reproject from the provider-confirmed model obligation", async () => {
  const nextAt = new Date("2026-08-19T13:00:00.000Z");
  const db = fakeDb({ orders: [{
    id: "order-timer", agencyId: "agency-1", creatorId: "creator-1", dialogId: "422", createdByMemberId: "member-1",
    scenario: "before", internalNote: null, type: "CONTENT", contentKind: "PHOTO", status: "PENDING", dueAt: null,
    scheduledAt: null, durationMinutes: null, physicalStatus: null, acceptedAt: null, completedAt: null, deliveredAt: new Date("2026-08-19T12:05:00.000Z"),
    cancelledAt: null, cancelReason: null, mediaIds: "", priceCents: 0, telegramTaskMessageId: 501, telegramReferenceMessageIds: [],
    reminderConfig: null, nextReminderAt: nextAt, lastReminderAt: null, lastReminderKey: null, reminderClaimToken: null, reminderClaimUntil: null,
    createdAt: new Date("2026-08-19T10:00:00.000Z"), updatedAt: new Date("2026-08-19T12:05:00.000Z"),
  }] });
  db._deliveryIntents.push({
    id: "task-order-timer", agencyId: "agency-1", creatorId: "creator-1", customOrderId: "order-timer",
    kind: "TASK", state: "CONFIRMED", accountId: "tg-1", remoteMessageId: 501, remoteRecipientTelegramUserId: "1001",
    remoteSentAt: new Date("2026-08-19T12:05:00.000Z"), confirmedAt: new Date("2026-08-19T12:05:01.000Z"), createdAt: new Date("2026-08-19T12:05:00.000Z"),
  });
  const edited = await updateCustomOrder({ agencyId: "agency-1", member, orderId: "order-timer", input: { internalNote: "internal only" }, now: new Date("2026-08-19T12:20:00.000Z"), db: commitDatabaseFixture(db) });
  assert.equal(edited.order.nextReminderAt, nextAt.toISOString(), "internal edit must not move the reminder clock");
  await assert.rejects(
    () => updateCustomOrder({ agencyId: "agency-1", member, orderId: "order-timer", input: { scenario: "after" }, now: new Date("2026-08-19T12:21:00.000Z"), db: commitDatabaseFixture(db) }),
    (error) => error?.code === "CUSTOM_ORDER_TELEGRAM_TASK_FIELDS_IMMUTABLE",
  );

  const policyEdited = await updateCustomOrder({
    agencyId: "agency-1", member, orderId: "order-timer",
    input: { reminderConfig: { enabled: true, firstAfterMinutes: 90, repeatEveryMinutes: 120 } },
    now: new Date("2026-08-19T12:30:00.000Z"), db: commitDatabaseFixture(db),
  });
  assert.equal(policyEdited.order.nextReminderAt, "2026-08-19T13:35:00.000Z", "policy changes recompute timing from the canonical TASK provider receipt instead of inventing a new instruction clock");
});

test("confirmed Telegram TASK freezes every model-visible task field but keeps internal/payment edits writable", async () => {
  const base = {
    id: "order-frozen", agencyId: "agency-1", creatorId: "creator-1", dialogId: "422", createdByMemberId: "member-1",
    scenario: "original", internalNote: null, type: "CONTENT", contentKind: "VIDEO", status: "PENDING", dueAt: new Date("2026-08-20T18:00:00Z"),
    scheduledAt: null, durationMinutes: null, physicalStatus: null, acceptedAt: null, completedAt: null, deliveredAt: new Date("2026-08-19T12:05:00Z"),
    cancelledAt: null, cancelReason: null, mediaIds: "", priceCents: 10000, paidAmountCents: 2000, telegramTaskMessageId: 501, telegramReferenceMessageIds: [],
    reminderConfig: null, nextReminderAt: null, lastReminderAt: null, lastReminderKey: null,
    createdAt: new Date("2026-08-19T10:00:00Z"), updatedAt: new Date("2026-08-19T12:05:00Z"),
  };
  for (const input of [
    { scenario: "changed" },
    { type: "CALL", scheduledAt: "2026-08-20T19:00:00Z", durationMinutes: 30 },
    { contentKind: "PHOTO" },
    { dueAt: "2026-08-20T20:00:00Z" },
  ]) {
    const db = fakeDb({ orders: [clone(base)] });
    await assert.rejects(
      () => updateCustomOrder({ agencyId: "agency-1", member, orderId: "order-frozen", input, db: commitDatabaseFixture(db) }),
      (error) => ["CUSTOM_ORDER_TELEGRAM_TASK_FIELDS_IMMUTABLE", "CUSTOM_ORDER_TELEGRAM_TASK_TYPE_IMMUTABLE"].includes(error?.code),
    );
  }
  const db = fakeDb({ orders: [clone(base)] });
  const allowed = await updateCustomOrder({ agencyId: "agency-1", member, orderId: "order-frozen", input: { internalNote: "manager note", paidAmount: 100 }, db: commitDatabaseFixture(db) });
  assert.equal(allowed.order.internalNote, "manager note");
  assert.equal(allowed.order.paymentStatus, "PAID_IN_FULL");
});

test("TASK COMMITTING/RECONCILE_REQUIRED fences model-visible edits before provider receipt projection", async () => {
  for (const state of ["COMMITTING", "RECONCILE_REQUIRED"]) {
    const db = fakeDb({ orders: [{
      id: `order-${state}`, agencyId: "agency-1", creatorId: "creator-1", dialogId: "422", createdByMemberId: "member-1",
      scenario: "original task", internalNote: null, type: "CONTENT", contentKind: "VIDEO", status: "PENDING", dueAt: new Date("2026-08-22T10:00:00.000Z"), scheduledAt: null, durationMinutes: null, physicalStatus: null,
      acceptedAt: null, completedAt: null, deliveredAt: null, cancelledAt: null, cancelReason: null, mediaIds: "", priceCents: 6000, paidAmountCents: 0,
      telegramTaskMessageId: null, telegramReferenceMessageIds: [], reminderConfig: null, nextReminderAt: null, lastReminderAt: null, lastReminderKey: null,
      createdAt: new Date("2026-08-21T10:00:00.000Z"), updatedAt: new Date("2026-08-21T10:00:00.000Z"),
    }] });
    db._deliveryIntents.push({
      id: `task-${state}`, agencyId: "agency-1", customOrderId: `order-${state}`, kind: "TASK", state,
      commitStartedAt: new Date("2026-08-21T10:05:00.000Z"), createdAt: new Date("2026-08-21T10:00:00.000Z"),
    });
    await assert.rejects(
      () => updateCustomOrder({ agencyId: "agency-1", member, orderId: `order-${state}`, input: { scenario: "silently diverged task" }, db: commitDatabaseFixture(db) }),
      (error) => error?.code === "CUSTOM_ORDER_TELEGRAM_TASK_FIELDS_IMMUTABLE" && error?.status === 409,
    );
    const internal = await updateCustomOrder({ agencyId: "agency-1", member, orderId: `order-${state}`, input: { internalNote: "manager-only note" }, db: commitDatabaseFixture(db) });
    assert.equal(internal.order.internalNote, "manager-only note");
  }
});

test("CONTENT generic update cannot forge completion or OF media provenance", async () => {
  const row = {
    id: "order-content-authority", agencyId: "agency-1", creatorId: "creator-1", dialogId: "422", createdByMemberId: "member-1", scenario: "content",
    internalNote: null, type: "CONTENT", contentKind: "VIDEO", status: "PENDING", dueAt: null, scheduledAt: null, durationMinutes: null, physicalStatus: null,
    acceptedAt: null, completedAt: null, deliveredAt: null, fanDeliveredAt: null, cancelledAt: null, cancelReason: null, mediaIds: "", priceCents: 0, paidAmountCents: 0,
    telegramTaskMessageId: null, telegramReferenceMessageIds: [], reminderConfig: null, nextReminderAt: null, lastReminderAt: null, lastReminderKey: null,
    createdAt: new Date("2026-08-19T10:00:00Z"), updatedAt: new Date("2026-08-19T10:00:00Z"),
  };
  let db = fakeDb({ orders: [clone(row)] });
  await assert.rejects(
    () => updateCustomOrder({ agencyId: "agency-1", member, orderId: row.id, input: { status: "COMPLETED" }, db: commitDatabaseFixture(db) }),
    (error) => error?.code === "CUSTOM_ORDER_CONTENT_COMPLETION_AUTHORITY" && error?.status === 409,
  );
  db = fakeDb({ orders: [clone(row)] });
  await assert.rejects(
    () => updateCustomOrder({ agencyId: "agency-1", member, orderId: row.id, input: { mediaIds: ["999"] }, db: commitDatabaseFixture(db) }),
    (error) => error?.code === "CUSTOM_ORDER_CONTENT_MEDIA_IDS_RETIRED" && error?.status === 409,
  );
});

test("CONTENT type becomes immutable after submission binding, including legacy relation fallback", async () => {
  const base = {
    id: "order-content-bound", agencyId: "agency-1", creatorId: "creator-1", dialogId: "422", createdByMemberId: "member-1", scenario: "content",
    internalNote: null, type: "CONTENT", contentKind: "VIDEO", status: "PENDING", dueAt: null, scheduledAt: null, durationMinutes: null, physicalStatus: null,
    acceptedAt: null, completedAt: null, deliveredAt: null, fanDeliveredAt: null, cancelledAt: null, cancelReason: null, mediaIds: "", priceCents: 0, paidAmountCents: 0,
    telegramTaskMessageId: null, telegramReferenceMessageIds: [], reminderConfig: null, nextReminderAt: null, lastReminderAt: null, lastReminderKey: null,
    contentBoundAt: new Date("2026-08-19T10:05:00Z"), createdAt: new Date("2026-08-19T10:00:00Z"), updatedAt: new Date("2026-08-19T10:05:00Z"),
  };
  let db = fakeDb({ orders: [clone(base)] });
  await assert.rejects(
    () => updateCustomOrder({ agencyId: "agency-1", member, orderId: base.id, input: { type: "CALL", scheduledAt: "2026-08-20T18:00:00Z", durationMinutes: 30 }, db: commitDatabaseFixture(db) }),
    (error) => error?.code === "CUSTOM_ORDER_CONTENT_TYPE_BOUND" && error?.status === 409,
  );

  const legacy = { ...clone(base), id: "order-content-legacy-bound", contentBoundAt: null };
  db = fakeDb({ orders: [legacy], submissions: [{ id: "submission-legacy", agencyId: "agency-1", creatorId: "creator-1", customOrderId: legacy.id }] });
  await assert.rejects(
    () => updateCustomOrder({ agencyId: "agency-1", member, orderId: legacy.id, input: { type: "PHYSICAL", physicalStatus: "WAITING" }, db: commitDatabaseFixture(db) }),
    (error) => error?.code === "CUSTOM_ORDER_CONTENT_TYPE_BOUND" && error?.status === 409,
  );

  const pristine = { ...clone(base), id: "order-content-pristine", contentBoundAt: null };
  db = fakeDb({ orders: [pristine] });
  const changed = await updateCustomOrder({
    agencyId: "agency-1", member, orderId: pristine.id,
    input: { type: "CALL", scheduledAt: "2026-08-20T18:00:00Z", durationMinutes: 30 }, db: commitDatabaseFixture(db),
  });
  assert.equal(changed.order.type, "CALL", "an unused CONTENT draft may still change type before any submission lifecycle binds it");
});



test("CustomOrder create retries with the same stable clientMutationId return the same order and conflicting payload is rejected", async () => {
  const db = fakeDb();
  const input = withCreateIntent({ creatorId: "creator-1", dialogId: "422", scenario: "stable create" });
  const first = await createCustomOrder({ agencyId: "agency-1", member, input, db: commitDatabaseFixture(db) });
  const replay = await createCustomOrder({ agencyId: "agency-1", member, input: { ...input }, db: commitDatabaseFixture(db) });
  assert.equal(replay.idempotent, true);
  assert.equal(replay.order.id, first.order.id);
  await assert.rejects(
    () => createCustomOrder({ agencyId: "agency-1", member, input: { ...input, scenario: "different intent" }, db: commitDatabaseFixture(db) }),
    (error) => error?.code === "CUSTOM_ORDER_CLIENT_MUTATION_CONFLICT" && error?.status === 409,
  );
});


test("cross-type generic PATCH cannot turn CALL/PHYSICAL into forged completed CONTENT or attach manual media IDs", async () => {
  for (const type of ["CALL", "PHYSICAL"]) {
    const row = {
      id: `order-${type.toLowerCase()}-to-content`, agencyId: "agency-1", creatorId: "creator-1", dialogId: "422", createdByMemberId: "member-1", scenario: "legacy type",
      internalNote: null, type, contentKind: null, status: "PENDING", dueAt: null,
      scheduledAt: type === "CALL" ? new Date("2026-08-20T18:00:00Z") : null, durationMinutes: type === "CALL" ? 30 : null,
      physicalStatus: type === "PHYSICAL" ? "WAITING" : null, acceptedAt: null, completedAt: null, deliveredAt: null, fanDeliveredAt: null,
      cancelledAt: null, cancelReason: null, mediaIds: "", priceCents: 0, paidAmountCents: 0, telegramTaskMessageId: null, telegramReferenceMessageIds: [],
      reminderConfig: null, nextReminderAt: null, lastReminderAt: null, lastReminderKey: null,
      createdAt: new Date("2026-08-19T10:00:00Z"), updatedAt: new Date("2026-08-19T10:00:00Z"),
    };
    let db = fakeDb({ orders: [clone(row)] });
    await assert.rejects(
      () => updateCustomOrder({ agencyId: "agency-1", member, orderId: row.id, input: { type: "CONTENT", contentKind: "VIDEO", status: "COMPLETED" }, db: commitDatabaseFixture(db) }),
      (error) => error?.code === "CUSTOM_ORDER_CONTENT_COMPLETION_AUTHORITY" && error?.status === 409,
    );
    db = fakeDb({ orders: [clone(row)] });
    await assert.rejects(
      () => updateCustomOrder({ agencyId: "agency-1", member, orderId: row.id, input: { type: "CONTENT", contentKind: "VIDEO", mediaIds: ["999"] }, db: commitDatabaseFixture(db) }),
      (error) => error?.code === "CUSTOM_ORDER_CONTENT_MEDIA_IDS_RETIRED" && error?.status === 409,
    );
  }
});

test("historical no-TASK committed REVISION_REQUEST freezes model-visible Custom fields", async () => {
  const updatedAt = new Date("2026-09-07T18:00:00.000Z");
  const db = fakeDb({ orders: [{
    id: "order-revision-frozen", agencyId: "agency-1", creatorId: "creator-1", dialogId: "422", createdByMemberId: "member-1",
    scenario: "original historical custom", internalNote: null, type: "CONTENT", contentKind: "VIDEO", status: "PENDING", dueAt: new Date("2026-09-08T18:00:00Z"),
    scheduledAt: null, durationMinutes: null, physicalStatus: null, acceptedAt: null, completedAt: null, deliveredAt: null, fanDeliveredAt: null,
    cancelledAt: null, cancelReason: null, mediaIds: "", priceCents: 5000, paidAmountCents: 0, telegramTaskMessageId: null, telegramReferenceMessageIds: [],
    reminderConfig: null, nextReminderAt: null, lastReminderAt: null, lastReminderKey: null, createdAt: updatedAt, updatedAt,
  }] });
  db._deliveryIntents.push({
    id: "revision-committed-no-task", agencyId: "agency-1", creatorId: "creator-1", customOrderId: "order-revision-frozen", customSubmissionId: "v1",
    kind: "REVISION_REQUEST", state: "CONFIRMED", accountId: "tg-old", remoteMessageId: 9901, remoteRecipientTelegramUserId: "900001",
    confirmedAt: new Date("2026-09-07T18:05:00Z"), createdAt: new Date("2026-09-07T18:04:00Z"),
  });
  await assert.rejects(
    () => updateCustomOrder({ agencyId: "agency-1", member, orderId: "order-revision-frozen", input: { scenario: "silently rewritten while model works" }, db: commitDatabaseFixture(db) }),
    (error) => error?.code === "CUSTOM_ORDER_TELEGRAM_TASK_FIELDS_IMMUTABLE" && error?.status === 409,
  );
  assert.equal(db._rows[0].scenario, "original historical custom");
});

test("commit-time CustomOrder create rejects a stale creator-scope snapshot and creates no order or Telegram work", async () => {
  const db = fakeDb({ currentMember: { ...member, accessEpoch: 2, assignedCreators: [] } });
  await assert.rejects(
    () => createCustomOrder({
      agencyId: "agency-1",
      member,
      input: withCreateIntent({ creatorId: "creator-1", dialogId: "scope-race", scenario: "must not commit after revoke" }),
      db: commitDatabaseFixture(db),
    }),
    (error) => error?.code === "CUSTOM_MANAGEMENT_ACCESS_STALE" && error?.status === 409,
  );
  assert.equal(db._rows.length, 0, "stale create must not create a CustomOrder");
  assert.equal(db._deliveryIntents.length, 0, "stale create must not plan Telegram work");
});

test("commit-time pending CustomOrder update rejects stale management access before mutation", async () => {
  const updatedAt = new Date("2026-08-21T10:00:00.000Z");
  const original = {
    id: "order-stale-update", agencyId: "agency-1", creatorId: "creator-1", dialogId: "422", createdByMemberId: "member-1",
    scenario: "before revoke", internalNote: null, type: "CONTENT", contentKind: "VIDEO", status: "PENDING",
    dueAt: null, scheduledAt: null, durationMinutes: null, physicalStatus: null, acceptedAt: null, completedAt: null,
    deliveredAt: null, fanDeliveredAt: null, cancelledAt: null, cancelReason: null, mediaIds: "", priceCents: 6000, paidAmountCents: 0,
    deliveryOfferedCents: 0, deliverySentMediaIds: [], deliveryMessageIds: [], telegramTaskMessageId: null, telegramReferenceMessageIds: [],
    reminderConfig: null, nextReminderAt: null, lastReminderAt: null, lastReminderKey: null, reminderClaimToken: null, reminderClaimUntil: null,
    createdAt: updatedAt, updatedAt,
  };
  const db = fakeDb({ orders: [original], currentMember: { ...member, accessEpoch: 2, assignedCreators: [] } });
  await assert.rejects(
    () => updateCustomOrder({ agencyId: "agency-1", member, orderId: original.id, input: { internalNote: "stale write" }, db: commitDatabaseFixture(db) }),
    (error) => error?.code === "CUSTOM_MANAGEMENT_ACCESS_STALE" && error?.status === 409,
  );
  assert.equal(db._rows[0].internalNote, null);
  assert.equal(db._rows[0].updatedAt.getTime(), updatedAt.getTime());
});

test("commit-time terminal payment correction also rejects stale management access", async () => {
  const updatedAt = new Date("2026-08-21T10:30:00.000Z");
  const original = {
    id: "order-stale-terminal-payment", agencyId: "agency-1", creatorId: "creator-1", dialogId: "422", createdByMemberId: "member-1",
    scenario: "completed", internalNote: null, type: "CONTENT", contentKind: "VIDEO", status: "COMPLETED",
    dueAt: null, scheduledAt: null, durationMinutes: null, physicalStatus: null, acceptedAt: null, completedAt: updatedAt,
    deliveredAt: updatedAt, fanDeliveredAt: updatedAt, cancelledAt: null, cancelReason: null, mediaIds: "", priceCents: 6000, paidAmountCents: 2000,
    deliveryOfferedCents: 6000, deliverySentMediaIds: ["9001"], deliveryMessageIds: ["message-1"], telegramTaskMessageId: null, telegramReferenceMessageIds: [],
    reminderConfig: null, nextReminderAt: null, lastReminderAt: null, lastReminderKey: null, reminderClaimToken: null, reminderClaimUntil: null,
    createdAt: new Date("2026-08-21T10:00:00.000Z"), updatedAt,
  };
  const db = fakeDb({ orders: [original], currentMember: { ...member, accessEpoch: 2, assignedCreators: [] } });
  await assert.rejects(
    () => updateCustomOrder({ agencyId: "agency-1", member, orderId: original.id, input: { paidAmount: 60 }, db: commitDatabaseFixture(db) }),
    (error) => error?.code === "CUSTOM_MANAGEMENT_ACCESS_STALE" && error?.status === 409,
  );
  assert.equal(db._rows[0].paidAmountCents, 2000);
});

for (const [name, live, code] of [
  ["membership revoked", null, "CUSTOM_MANAGEMENT_ACCESS_REVOKED"],
  ["epoch advanced", { ...member, accessEpoch: 2 }, "CUSTOM_MANAGEMENT_ACCESS_STALE"],
  ["creator scope removed", { ...member, assignedCreators: [] }, "CUSTOM_MANAGEMENT_CREATOR_ACCESS_FORBIDDEN"],
]) test(`D5 create replay and intent readback reject ${name} after the original commit`, async () => {
  const db = commitDatabaseFixture(fakeDb()), input = withCreateIntent({ creatorId: "creator-1", dialogId: "42", scenario: "recover" });
  await createCustomOrder({ agencyId: "agency-1", member, input, db });
  const deliveryCount = db._deliveryIntents.length;
  db.agencyMember.findFirst = async () => live;
  await assert.rejects(createCustomOrder({ agencyId: "agency-1", member, input, db }), e => e.code === code);
  const { getCustomOrderByClientMutationId } = require("./custom-orders-service");
  await assert.rejects(getCustomOrderByClientMutationId({ agencyId: "agency-1", member, clientMutationId: input.clientMutationId, db }), e => e.code === code);
  assert.equal(db._rows.length, 1); assert.equal(db._deliveryIntents.length, deliveryCount);
});

test("D5 two admitted creates recheck the intent after waiting for its transaction owner", async () => {
  const db = fakeDb(), input = withCreateIntent({ creatorId: "creator-1", dialogId: "42", scenario: "parallel" });
  let tail = Promise.resolve(), aborted = false, transactions = 0;
  const create = db.customOrder.create, read = db.customOrder.findFirst;
  db.customOrder.create = async args => {
    if (db._rows.some(x => x.clientMutationId === args.data.clientMutationId)) { aborted = true; throw Object.assign(Error("unique"), {code:"P2002"}); }
    return create(args);
  };
  db.customOrder.findFirst = async args => { if (aborted) throw Error("current transaction is aborted"); return read(args); };
  db.$transaction = async work => {
    const prior = tail; let release; tail = new Promise(resolve => { release = resolve; });
    await prior; aborted = false; transactions++;
    try { return await work({ ...db, $transaction: undefined }); } finally { release(); }
  };
  const args = { agencyId: "agency-1", member, input, db: commitDatabaseFixture(db) };
  const result = await Promise.all([createCustomOrder(args), createCustomOrder(args)]);
  assert.equal(result[0].order.id, result[1].order.id); assert.equal(transactions, 2);
  assert.equal(result.filter(x => x.idempotent).length, 1); assert.equal(db._rows.length, 1); assert.ok(db._deliveryIntents.length <= 1);
});

test("D5 create-intent readback refreshes the order after acquiring creator authority", async()=>{
  const db=commitDatabaseFixture(fakeDb()),input=withCreateIntent({creatorId:"creator-1",dialogId:"42",scenario:"readback"});
  const first=await createCustomOrder({agencyId:"agency-1",member,input,db});
  const creatorRead=db.creatorAccount.findFirst;
  db.creatorAccount.findFirst=async args=>{db._rows[0].status="CANCELLED";db._rows[0].cancelledAt=new Date();db._rows[0].cancelReason="Concurrent cancellation";return creatorRead(args);};
  const result=await require("./custom-orders-service").getCustomOrderByClientMutationId({agencyId:"agency-1",member,clientMutationId:input.clientMutationId,db});
  assert.equal(result.order.id,first.order.id);assert.equal(result.order.status,"CANCELLED");
});

function lifecycleOrder(overrides = {}) {
  return {
    id: "order-lifecycle", agencyId: "agency-1", creatorId: "creator-1", dialogId: "422", createdByMemberId: "member-1",
    scenario: "Custom instructions", internalNote: null, type: "CONTENT", contentKind: "VIDEO", status: "PENDING",
    dueAt: new Date("2026-11-30T10:00:00Z"), scheduledAt: null, durationMinutes: null, physicalStatus: null,
    physicalStatusChangedAt: null, priceCents: 10000, paidAmountCents: 2000, mediaIds: "", reminderConfig: null,
    telegramTaskMessageId: null, telegramReferenceMessageIds: [], nextReminderAt: null, lastReminderAt: null,
    createdAt: new Date("2026-11-28T10:00:00Z"), updatedAt: new Date("2026-11-28T10:00:00Z"),
    completedAt: null, cancelledAt: null, cancelReason: null, ...overrides,
  };
}

test("Custom PATCH preserves omitted dates and accepts an explicit precommit deadline removal", async () => {
  const original = lifecycleOrder();
  const db = commitDatabaseFixture(fakeDb({ orders: [original] }));
  const saved = await updateCustomOrder({ agencyId: "agency-1", member, orderId: original.id,
    input: { type: "CONTENT", internalNote: "Updated note" }, db });
  assert.equal(saved.order.dueAt, original.dueAt.toISOString(), "repeating the current type must preserve an omitted deadline");
  const cleared = await updateCustomOrder({ agencyId: "agency-1", member, orderId: original.id, input: { dueAt: null }, db });
  assert.equal(cleared.order.dueAt, null, "explicit null must remove an optional deadline");
  assert.equal(cleared.order.internalNote, "Updated note");
});

test("repeating CONTENT type cannot silently erase a provider-committed model deadline", async () => {
  const original = lifecycleOrder({ telegramTaskMessageId: 501, deliveredAt: new Date("2026-11-28T10:01:00Z") });
  const db = commitDatabaseFixture(fakeDb({ orders: [original] }));
  const saved = await updateCustomOrder({ agencyId: "agency-1", member, orderId: original.id,
    input: { type: "CONTENT", internalNote: "Private note", paidAmountCents: 3000 }, db });
  assert.equal(saved.order.dueAt, original.dueAt.toISOString());
  assert.equal(saved.order.paidAmountCents, 3000);
  await assert.rejects(() => updateCustomOrder({ agencyId: "agency-1", member, orderId: original.id,
    input: { dueAt: null }, db }), (error) => error.code === "CUSTOM_ORDER_TELEGRAM_TASK_FIELDS_IMMUTABLE");
  assert.equal(db._rows[0].dueAt.toISOString(), original.dueAt.toISOString());
});

test("repeating PHYSICAL type preserves status age and does not restart the reminder interval", async () => {
  const original = lifecycleOrder({ type: "PHYSICAL", contentKind: null, dueAt: null, physicalStatus: "SHIPPED",
    physicalStatusChangedAt: new Date("2026-11-27T10:00:00Z"), telegramTaskMessageId: 501,
    deliveredAt: new Date("2026-11-28T10:00:00Z"), reminderConfig: { enabled: true, repeatEveryMinutes: 1440 },
    nextReminderAt: new Date("2026-11-29T10:00:00Z") });
  const db = commitDatabaseFixture(fakeDb({ orders: [original] }));
  const saved = await updateCustomOrder({ agencyId: "agency-1", member, orderId: original.id,
    input: { type: "PHYSICAL", internalNote: "Tracking checked" }, now: new Date("2026-11-28T12:00:00Z"), db });
  assert.equal(saved.order.physicalStatusChangedAt, original.physicalStatusChangedAt.toISOString());
  assert.equal(saved.order.nextReminderAt, original.nextReminderAt.toISOString());
});

test("CALL PATCH distinguishes clearing optional duration from deleting the required scheduled time", async () => {
  const original = lifecycleOrder({ type: "CALL", contentKind: null, dueAt: null,
    scheduledAt: new Date("2026-11-30T10:00:00Z"), durationMinutes: 30 });
  const db = commitDatabaseFixture(fakeDb({ orders: [original] }));
  const saved = await updateCustomOrder({ agencyId: "agency-1", member, orderId: original.id, input: { durationMinutes: null }, db });
  assert.equal(saved.order.durationMinutes, null);
  await assert.rejects(() => updateCustomOrder({ agencyId: "agency-1", member, orderId: original.id,
    input: { scheduledAt: null }, db }), (error) => error.code === "CUSTOM_ORDER_SCHEDULEDAT_REQUIRED");
  assert.equal(db._rows[0].scheduledAt.toISOString(), original.scheduledAt.toISOString());
});

test("changing Custom type does not reuse the former type's enabled reminder override", async () => {
  const original = lifecycleOrder({ reminderConfig: { enabled: true, firstAfterMinutes: 30, repeatEveryMinutes: 60 } });
  const db = commitDatabaseFixture(fakeDb({ orders: [original] }));
  const saved = await updateCustomOrder({ agencyId: "agency-1", member, orderId: original.id,
    input: { type: "CALL", scheduledAt: "2026-11-30T10:00:00Z", durationMinutes: 30 }, db });
  assert.equal(saved.order.reminderConfig, null);
  assert.equal(saved.order.dueAt, null);
  assert.equal(saved.order.nextReminderAt, null);
  const explicit = buildUpdateData(original, { type: "PHYSICAL", reminderConfig: { enabled: true, repeatEveryMinutes: 90 } });
  assert.deepEqual(explicit.reminderConfig, { enabled: true, repeatEveryMinutes: 90 });
});

test("CALL duration below one minute cannot round into a stored zero-minute call", () => {
  for (const durationMinutes of [0.1, 0.49, 0.9]) {
    assert.throws(() => normalizeCreateInput(withCreateIntent({ creatorId: "creator-1", dialogId: "422",
      scenario: "call", type: "CALL", scheduledAt: "2026-11-30T10:00:00Z", durationMinutes })),
    (error) => error.code === "CUSTOM_ORDER_DURATION_INVALID");
  }
});

for (const status of ["PENDING", "COMPLETED"]) {
  test(`two ${status} payment edits admitted at one millisecond cannot both overwrite the same revision`, async () => {
    const revision = new Date("2026-11-28T10:00:00.000Z");
    const original = lifecycleOrder({ status, updatedAt: revision, ...(status === "COMPLETED" ? { completedAt: revision } : {}) });
    const db = commitDatabaseFixture(fakeDb({ orders: [original], writeNow: revision }));
    const results = await Promise.allSettled([3000, 4000].map((paidAmountCents) => updateCustomOrder({
      agencyId: "agency-1", member, orderId: original.id, input: { paidAmountCents }, now: revision, db,
    })));
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    const rejected = results.find((result) => result.status === "rejected");
    assert.equal(rejected.reason.code, "CUSTOM_ORDER_CONFLICT");
    const accepted = results.find((result) => result.status === "fulfilled").value.order;
    assert.equal(db._rows[0].paidAmountCents, accepted.paidAmountCents);
    assert.ok(new Date(accepted.updatedAt).getTime() > revision.getTime());
  });
}

test("create resolution returns the committed order after a lost response without re-planning provider work", async () => {
  const db = commitDatabaseFixture(fakeDb());
  const input = withCreateIntent({ creatorId: "creator-1", dialogId: "422", scenario: "Lost response" });
  const created = await createCustomOrder({ agencyId: "agency-1", member, input, db });
  const originalProviderWork = clone(db._deliveryIntents);
  const resolved = await resolveOrAbortCustomCreate({ agencyId: "agency-1", member, input, db });
  assert.equal(resolved.state, "COMMITTED");
  assert.equal(resolved.order.id, created.order.id);
  assert.equal(db._rows.length, 1);
  assert.deepEqual(db._deliveryIntents, originalProviderWork);
  assert.equal(db._createReceipts.length, 0);
});

test("durable aborted create rejects a delayed POST and cannot be rebound to another dialog", async () => {
  const db = commitDatabaseFixture(fakeDb());
  const input = withCreateIntent({ creatorId: "creator-1", dialogId: "422", scenario: "Delayed original request" });
  const first = await resolveOrAbortCustomCreate({ agencyId: "agency-1", member, input, db });
  const retry = await resolveOrAbortCustomCreate({ agencyId: "agency-1", member, input, db });
  assert.equal(first.state, "ABORTED");
  assert.equal(retry.state, "ABORTED");
  assert.equal(db._createReceipts.length, 1);
  await assert.rejects(() => createCustomOrder({ agencyId: "agency-1", member, input, db }),
    (error) => error.code === "CUSTOM_ORDER_CREATE_ABORTED");
  await assert.rejects(() => resolveOrAbortCustomCreate({ agencyId: "agency-1", member, input: { ...input, dialogId: "other" }, db }),
    (error) => error.code === "CUSTOM_ORDER_CLIENT_MUTATION_CONFLICT");
  assert.equal(db._rows.length, 0);
  assert.equal(db._deliveryIntents.length, 0);
  assert.equal(db._createReceipts.length, 1);
});

test("PHYSICAL creation cannot leave a completed fulfillment inside an unfinished new order", async () => {
  const db = commitDatabaseFixture(fakeDb());
  await assert.rejects(() => createCustomOrder({ agencyId: "agency-1", member, db,
    input: withCreateIntent({ creatorId: "creator-1", dialogId: "422", scenario: "Postcard", type: "PHYSICAL", physicalStatus: "COMPLETED" }),
  }), (error) => error.code === "CUSTOM_ORDER_PHYSICAL_INITIAL_STATUS_INVALID");
  assert.equal(db._rows.length, 0);
  assert.equal(db._deliveryIntents.length, 0);
});

test("conflicting physical completion and cancellation cannot silently complete the order", async () => {
  const original = lifecycleOrder({ type: "PHYSICAL", contentKind: null, dueAt: null, physicalStatus: "SHIPPED" });
  const db = commitDatabaseFixture(fakeDb({ orders: [original] }));
  await assert.rejects(() => updateCustomOrder({ agencyId: "agency-1", member, orderId: original.id, db,
    input: { status: "CANCELLED", physicalStatus: "COMPLETED", cancelReason: "Fan cancelled" },
  }), (error) => error.code === "CUSTOM_ORDER_STATUS_CONFLICT");
  assert.equal(db._rows[0].status, "PENDING");
  assert.equal(db._rows[0].physicalStatus, "SHIPPED");
  // Legacy inconsistent rows must still have a deliberate cancellation path.
  db._rows[0].physicalStatus = "COMPLETED";
  const cancelled = await updateCustomOrder({ agencyId: "agency-1", member, orderId: original.id, db,
    input: { status: "CANCELLED", cancelReason: "Resolve legacy state" } });
  assert.equal(cancelled.order.status, "CANCELLED");
  assert.equal(cancelled.order.completedAt, null);
});
