"use strict";
const { runDbTransaction } = require("./db-transaction-service");
const { dbAuthorityNow } = require("./db-time-authority-service");


const { audit } = require("./audit-service");
const { requireCreatorAccess } = require("../middleware/automation-permissions");
const { canUsePermission } = require("./team-access-control");
const { paymentSnapshot } = require("./custom-orders-service");
const { lockAutomationWriteCommitFence } = require("./automation-write-commit-fence-service");
const { FAILURE_CATEGORIES } = require("./automation-failure-taxonomy");
const { isProviderStatusProvenNoEffect, isProviderStatusProvenSuccess } = require("./provider-http-outcome-proof");
const { createCustomDeliveryReceipt } = require("./custom-delivery-receipt-authority-service");
const { uniqueDeliveryMessageIds } = require("./custom-delivery-message-history");
const customAttempts = require("./custom-manual-attempt-service");

function fail(code, message, status = 400) { return Object.assign(new Error(message), { code, status }); }
function object(value) { return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
function clean(value, max = 220) { const text = String(value == null ? "" : value).trim(); return text ? text.slice(0, max) : ""; }
function uniqueIds(values, max = 200) {
  const source = Array.isArray(values) ? values : [];
  const out = []; const seen = new Set();
  for (const value of source) {
    const id = clean(value, 100);
    if (!id || seen.has(id)) continue;
    seen.add(id); out.push(id);
    if (out.length >= max) break;
  }
  return out;
}
function nonNegativeInt(value, fallback = 0) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return fallback;
  return Math.min(2_147_483_647, Math.round(numeric));
}
function dateValue(value, fallback = new Date()) {
  const parsed = value instanceof Date ? new Date(value.getTime()) : new Date(String(value || ""));
  return Number.isFinite(parsed.getTime()) ? parsed : new Date(fallback);
}
function arraysEqualAsSet(a, b) {
  const left = uniqueIds(a); const right = uniqueIds(b);
  return left.length === right.length && left.every((id) => right.includes(id));
}
function intersection(a, b) { const set = new Set(uniqueIds(b)); return uniqueIds(a).filter((id) => set.has(id)); }
function allDelivered(approved, delivered) { const set = new Set(uniqueIds(delivered)); const ids = uniqueIds(approved); return ids.length > 0 && ids.every((id) => set.has(id)); }

async function requireDirectAccess({ agencyId, member, creatorId, db }) {
  if (!agencyId || !member?.id) throw fail("CUSTOM_DELIVERY_ACTOR_REQUIRED", "Agency membership is required", 403);
  if (!await canUsePermission({ member, key: "chats.reply", db })) {
    throw fail("CUSTOM_DELIVERY_FORBIDDEN", "chats.reply permission is required", 403);
  }
  await requireCreatorAccess({ agencyId, member, creatorId, db });
}

const TRACK_INCLUDE = {
  customOrder: {
    select: {
      id: true, agencyId: true, creatorId: true, dialogId: true, type: true, status: true,
      priceCents: true, paidAmountCents: true, fanDeliveredAt: true,
      deliverySentMediaIds: true, deliveryMessageIds: true, deliveryOfferedCents: true,
      completedAt: true, updatedAt: true,
    },
  },
};

function eligibleSubmission(row, creatorId, dialogId) {
  const order = row?.customOrder;
  return Boolean(order
    && String(row.reviewStatus || "") === "APPROVED"
    && row.reviewedAt
    && String(order.type || "") === "CONTENT"
    && String(order.creatorId || "") === creatorId
    && String(order.dialogId || "") === dialogId);
}

async function findExplicitSubmission(client, agencyId, customOrderId) {
  return client.customContentSubmission.findFirst({
    where: { agencyId, customOrderId, reviewStatus: "APPROVED", reviewedAt: { not: null } },
    include: TRACK_INCLUDE,
  });
}

async function discoverSubmission(client, { agencyId, creatorId, dialogId, sentMediaIds }) {
  // A complete typed asset projection resolves the approved source immediately.
  // It is a derived view: a missing/rebuilt asset must not consume a proven
  // outgoing event as NO_MATCH while its canonical submission still exists.
  if (client.creatorMediaAsset?.findMany) {
    const assets = await client.creatorMediaAsset.findMany({
      where: {
        agencyId,
        creatorId,
        source: "CUSTOM",
        mediaId: { in: uniqueIds(sentMediaIds) },
        customOrderId: { not: null },
      },
      select: { mediaId: true, customOrderId: true },
      take: Math.max(1, uniqueIds(sentMediaIds).length),
    });
    const byOrder = new Map();
    for (const asset of assets || []) {
      const orderId = clean(asset.customOrderId, 180);
      const mediaId = clean(asset.mediaId, 100);
      if (!orderId || !mediaId) continue;
      if (!byOrder.has(orderId)) byOrder.set(orderId, new Set());
      byOrder.get(orderId).add(mediaId);
    }
    const projectedMediaIds = new Set([...byOrder.values()].flatMap((ids) => [...ids]));
    const completeProjection = uniqueIds(sentMediaIds).every((mediaId) => projectedMediaIds.has(mediaId));
    const ranked = [...byOrder.entries()]
      .map(([orderId, ids]) => ({ orderId, matched: ids.size }))
      .sort((a, b) => b.matched - a.matched || a.orderId.localeCompare(b.orderId));
    if (completeProjection && ranked.length > 1 && ranked[0].matched === ranked[1].matched) return { row: null, ambiguous: true };
    if (completeProjection && ranked.length) {
      const row = await findExplicitSubmission(client, agencyId, ranked[0].orderId);
      if (row && eligibleSubmission(row, creatorId, dialogId) && intersection(sentMediaIds, row.ofMediaIds).length) {
        return { row, ambiguous: false };
      }
    }
  }

  // Exact fallback is constrained to this fan conversation and these media ids,
  // never a creator's first N reviewed submissions. Historical approved source
  // facts remain eligible after cancellation/completion so late external proof
  // is preserved without reopening the order's business lifecycle.
  const scored = [];
  let afterId = null;
  for (;;) {
    const rows = await client.customContentSubmission.findMany({
      where: {
        agencyId, creatorId, reviewStatus: "APPROVED", reviewedAt: { not: null }, customOrderId: { not: null },
        ofMediaIds: { hasSome: uniqueIds(sentMediaIds) },
        ...(afterId ? { id: { gt: afterId } } : {}),
        customOrder: {
          is: { creatorId, dialogId, type: "CONTENT" },
        },
      },
      include: TRACK_INCLUDE,
      orderBy: { id: "asc" },
      take: 100,
    });
    for (const row of rows) {
      if (!eligibleSubmission(row, creatorId, dialogId)) continue;
      const matched = intersection(sentMediaIds, row.ofMediaIds);
      if (matched.length) scored.push({ row, matched });
    }
    if (rows.length < 100) break;
    const next = clean(rows[rows.length - 1]?.id, 180);
    if (!next || (afterId && next <= afterId)) throw fail("CUSTOM_DELIVERY_DISCOVERY_STALLED", "Custom delivery source discovery did not advance", 503);
    afterId = next;
  }
  scored.sort((a, b) => b.matched.length - a.matched.length);
  if (!scored.length) return { row: null, ambiguous: false };
  if (scored.length > 1 && scored[0].matched.length === scored[1].matched.length) return { row: null, ambiguous: true };
  return { row: scored[0].row, ambiguous: false };
}

async function actorUserId(client, memberId, fallback = null) {
  if (fallback) return fallback;
  if (!memberId || !client.agencyMember?.findFirst) return null;
  const row = await client.agencyMember.findFirst({ where: { id: memberId }, select: { userId: true } });
  return row?.userId || null;
}

async function writeAudit(client, input) {
  try { await audit({ ...input, db: client }); } catch (_) { /* delivery state must not roll back on audit transport/schema drift */ }
}

async function loadExistingDeliveryReceipt(client, { agencyId, creatorId, messageId }) {
  if (!client?.customDeliveryReceipt?.findFirst) return null;
  return client.customDeliveryReceipt.findFirst({
    where: { agencyId: String(agencyId), creatorId: String(creatorId), messageId: String(messageId) },
  });
}

function idempotentDeliveryProjection({ receipt, order, submission, messageId, deliveredMediaIds, fallbackExpectedPriceCents, fallbackActualPriceCents, fallbackPaymentStatus }) {
  const hasReceipt = Boolean(receipt?.id);
  const complete = hasReceipt ? receipt.complete === true : Boolean(order?.fanDeliveredAt);
  return {
    ok: true, matched: true, idempotent: true, customOrderId: String(order.id), submissionId: String(submission.id),
    messageId: String(messageId),
    ...(hasReceipt ? { receiptId: String(receipt.id) } : {}),
    deliveredMediaIds: hasReceipt && uniqueIds(receipt.deliveredMediaIdsAfter).length
      ? uniqueIds(receipt.deliveredMediaIdsAfter)
      : uniqueIds(deliveredMediaIds),
    newlyDeliveredMediaIds: hasReceipt ? uniqueIds(receipt.newlyDeliveredMediaIds) : [],
    duplicateMediaIds: hasReceipt ? uniqueIds(receipt.duplicateMediaIds) : [],
    complete,
    fanDeliveredAt: complete && order?.fanDeliveredAt ? new Date(order.fanDeliveredAt).toISOString() : null,
    expectedPriceCents: hasReceipt ? nonNegativeInt(receipt.expectedPriceCents, 0) : fallbackExpectedPriceCents,
    actualPriceCents: hasReceipt ? nonNegativeInt(receipt.actualPriceCents, 0) : fallbackActualPriceCents,
    paymentStatus: hasReceipt ? (clean(receipt.paymentStatus, 80) || fallbackPaymentStatus) : fallbackPaymentStatus,
    ...(hasReceipt && receipt.paymentMismatch ? { paymentMismatch: clean(receipt.paymentMismatch, 80) } : {}),
  };
}

async function recordCustomDeliverySendInClient({
  agencyId,
  member = null,
  actorMemberId = null,
  actorUserId: explicitActorUserId = null,
  customOrderId = null,
  creatorId,
  dialogId,
  messageId,
  mediaIds,
  priceCents = 0,
  currency,
  occurredAt = new Date(),
  overrideReason = null,
  duplicateOverride = false,
  guardMetadata = null,
  enforceAccess = true,
  db = null,
} = {}) {
  require("./usd-money-contract").requireUsdCurrency(currency, { allowMissing: true });
  const client = db || require("../prisma");
  const creator = clean(creatorId, 180); const dialog = clean(dialogId, 180); const message = clean(messageId, 220);
  if (!agencyId || !creator || !dialog || !message) throw fail("CUSTOM_DELIVERY_CONFIRM_INVALID", "creatorId, dialogId and messageId are required");
  const sentMediaIds = uniqueIds(mediaIds);
  if (!sentMediaIds.length) return { ok: true, matched: false, reason: "NO_MEDIA", customOrderId: null };
  if (enforceAccess) await requireDirectAccess({ agencyId, member, creatorId: creator, db: client });

  const explicitOrderId = clean(customOrderId, 180) || null;
  const selected = explicitOrderId
    ? { row: await findExplicitSubmission(client, agencyId, explicitOrderId), ambiguous: false }
    : await discoverSubmission(client, { agencyId, creatorId: creator, dialogId: dialog, sentMediaIds });
  if (selected.ambiguous) return { ok: true, matched: false, reason: "AMBIGUOUS_CUSTOM", customOrderId: null };
  const submission = selected.row;
  if (!submission || !eligibleSubmission(submission, creator, dialog)) {
    if (explicitOrderId) throw fail("CUSTOM_DELIVERY_NOT_READY", "Approved custom delivery was not found", 409);
    return { ok: true, matched: false, reason: "NO_MATCH", customOrderId: null };
  }

  const approvedMediaIds = uniqueIds(submission.ofMediaIds);
  const matchedMediaIds = intersection(sentMediaIds, approvedMediaIds);
  if (!matchedMediaIds.length) {
    if (explicitOrderId) throw fail("CUSTOM_DELIVERY_MEDIA_MISMATCH", "Outgoing message does not contain approved media for this custom", 409);
    return { ok: true, matched: false, reason: "NO_MATCH", customOrderId: null };
  }

  const order = submission.customOrder;
  const guard = guardMetadata && typeof guardMetadata === "object" && !Array.isArray(guardMetadata) ? guardMetadata : null;
  const guardMatchesOrder = clean(guard?.customOrderId, 180) === String(order.id);
  // Guard metadata is audit context only. Canonical delivery/order selection
  // above is always derived from durable media provenance; client metadata can
  // never select or resurrect a Custom.
  const effectiveOverrideReason = guardMatchesOrder ? (clean(guard?.overrideReason, 500) || null) : (clean(overrideReason, 500) || null);
  const effectiveDuplicateOverride = guardMatchesOrder ? guard?.duplicateOverride === true : duplicateOverride === true;
  const existingMessageIds = uniqueDeliveryMessageIds(order.deliveryMessageIds);
  const existingDeliveredIds = uniqueIds(order.deliverySentMediaIds);
  const alreadyRecorded = existingMessageIds.includes(message);
  const previousOffered = nonNegativeInt(order.deliveryOfferedCents, 0);
  const actualPriceCents = nonNegativeInt(priceCents, 0);
  const payment = paymentSnapshot(order.priceCents, order.paidAmountCents);
  const expectedPriceCents = Math.max(payment.remainingAmountCents - previousOffered, 0);
  const duplicateMediaIds = matchedMediaIds.filter((id) => existingDeliveredIds.includes(id));
  const newMediaIds = matchedMediaIds.filter((id) => !existingDeliveredIds.includes(id));

  const receipt = await loadExistingDeliveryReceipt(client, { agencyId, creatorId: creator, messageId: message });
  if (receipt && (String(receipt.customOrderId) !== String(order.id)
      || String(receipt.submissionId) !== String(submission.id) || String(receipt.dialogId) !== dialog)) {
    throw fail("CUSTOM_DELIVERY_RECEIPT_CONFLICT", "Provider message identity is already bound to another Custom delivery", 409);
  }
  if (alreadyRecorded || receipt) {
    // New-format deliveries have a typed receipt with the original send-time facts.
    // Replays must not silently recompute price/duplicate/completion semantics from a
    // later aggregate state (for example after a second partial send completed the order).
    return idempotentDeliveryProjection({
      receipt, order, submission, messageId: message, deliveredMediaIds: existingDeliveredIds,
      fallbackExpectedPriceCents: expectedPriceCents, fallbackActualPriceCents: actualPriceCents, fallbackPaymentStatus: payment.paymentStatus,
    });
  }

  const nextDeliveredIds = uniqueIds([...existingDeliveredIds, ...newMediaIds]);
  const nextMessageIds = uniqueDeliveryMessageIds([...existingMessageIds, message]);
  const complete = allDelivered(approvedMediaIds, nextDeliveredIds);
  const sentAt = dateValue(occurredAt);
  const effectiveFanDeliveredAt = complete ? (order.fanDeliveredAt ? new Date(order.fanDeliveredAt) : sentAt) : null;
  const nextOffered = Math.min(2_147_483_647, previousOffered + actualPriceCents);
  const updateData = {
    deliverySentMediaIds: nextDeliveredIds,
    deliveryMessageIds: nextMessageIds,
    deliveryOfferedCents: nextOffered,
    ...(complete && !order.fanDeliveredAt ? { fanDeliveredAt: sentAt } : {}),
    ...(complete && String(order.status || "") === "PENDING" ? { status: "COMPLETED", completedAt: order.completedAt || sentAt } : {}),
  };

  const changed = await client.customOrder.updateMany({
    where: { id: order.id, agencyId, updatedAt: order.updatedAt },
    data: updateData,
  });
  if (Number(changed?.count || 0) !== 1) {
    // Concurrent/manual telemetry replay: reload once. If this message already
    // won the race, treat it as an idempotent success rather than duplicating it.
    const fresh = await client.customOrder.findFirst({ where: { id: order.id, agencyId } });
    if (fresh && uniqueDeliveryMessageIds(fresh.deliveryMessageIds).includes(message)) {
      const receipt = await loadExistingDeliveryReceipt(client, { agencyId, creatorId: creator, messageId: message });
      return idempotentDeliveryProjection({
        receipt, order: fresh, submission, messageId: message, deliveredMediaIds: fresh.deliverySentMediaIds,
        fallbackExpectedPriceCents: expectedPriceCents, fallbackActualPriceCents: actualPriceCents, fallbackPaymentStatus: payment.paymentStatus,
      });
    }
    throw fail("CUSTOM_DELIVERY_CONFLICT", "Custom delivery changed concurrently; retry", 409);
  }

  const memberId = member?.id || clean(actorMemberId, 180) || null;
  const userId = await actorUserId(client, memberId, member?.userId || explicitActorUserId || null);
  const paymentMismatch = actualPriceCents === expectedPriceCents ? null : actualPriceCents > expectedPriceCents ? "OVERCHARGE" : "UNDERCHARGE";
  const priceMismatchOverrideConfirmed = guardMatchesOrder ? guard?.priceMismatchOverride === true : Boolean(effectiveOverrideReason);
  const totalPriceCents = Math.max(0, Number(order.priceCents || 0));
  const receiptResult = await createCustomDeliveryReceipt({ db: client, input: {
    agencyId, creatorId: creator, customOrderId: String(order.id), submissionId: String(submission.id),
    writeId: guardMatchesOrder ? clean(guard?.writeId, 180) || null : null,
    writeCommitRevision: guardMatchesOrder ? Number(guard?.writeCommitRevision || 0) || null : null,
    idempotencyKey: guardMatchesOrder ? clean(guard?.idempotencyKey, 500) || null : null,
    dialogId: dialog, messageId: message, actorMemberId: memberId, actorUserId: userId,
    sentMediaIds, approvedMediaIds, matchedMediaIds, newlyDeliveredMediaIds: newMediaIds, deliveredMediaIdsAfter: nextDeliveredIds, duplicateMediaIds,
    expectedPriceCents, actualPriceCents, totalPriceCents, paidAmountCents: payment.paidAmountCents,
    remainingAmountCents: payment.remainingAmountCents, previousDeliveryOfferedCents: previousOffered, deliveryOfferedCents: nextOffered,
    paymentStatus: payment.paymentStatus, paymentMismatch, overrideReason: effectiveOverrideReason,
    duplicateOverrideConfirmed: effectiveDuplicateOverride, priceMismatchOverrideConfirmed, complete, occurredAt: sentAt,
  } });
  const commonMetadata = {
    creatorId: creator, dialogId: dialog, submissionId: String(submission.id), messageId: message, receiptId: String(receiptResult.receipt.id),
    approvedMediaCount: approvedMediaIds.length, matchedMediaIds, newlyDeliveredMediaIds: newMediaIds,
    duplicateMediaIds, expectedPriceCents, actualPriceCents,
    totalPriceCents, paidAmountCents: payment.paidAmountCents, remainingAmountCents: payment.remainingAmountCents,
    previousDeliveryOfferedCents: previousOffered, deliveryOfferedCents: nextOffered, complete,
  };
  const auditEvents = [
    { agencyId, actorUserId: userId, action: "custom_order.fan_delivery_send", targetType: "CustomOrder", targetId: order.id, metadata: commonMetadata },
  ];
  if (duplicateMediaIds.length) auditEvents.push({
    agencyId, actorUserId: userId, action: "CUSTOM_DELIVERY_DUPLICATE_ATTEMPT", targetType: "CustomOrder", targetId: order.id,
    metadata: { ...commonMetadata, overrideConfirmed: effectiveDuplicateOverride },
  });
  if (actualPriceCents > expectedPriceCents) auditEvents.push({
    agencyId, actorUserId: userId, action: "CUSTOM_PAYMENT_OVERRIDE", targetType: "CustomOrder", targetId: order.id,
    metadata: { ...commonMetadata, reason: effectiveOverrideReason },
  });
  else if (actualPriceCents < expectedPriceCents) auditEvents.push({
    agencyId, actorUserId: userId, action: "CUSTOM_PAYMENT_UNDERCHARGE", targetType: "CustomOrder", targetId: order.id,
    metadata: { ...commonMetadata, shortfallCents: expectedPriceCents - actualPriceCents },
  });

  return {
    ok: true, matched: true, idempotent: false, customOrderId: String(order.id), submissionId: String(submission.id), messageId: message,
    receiptId: String(receiptResult.receipt.id), deliveredMediaIds: nextDeliveredIds, newlyDeliveredMediaIds: newMediaIds, duplicateMediaIds,
    complete, fanDeliveredAt: effectiveFanDeliveredAt ? effectiveFanDeliveredAt.toISOString() : null,
    expectedPriceCents, actualPriceCents, paymentStatus: payment.paymentStatus, paymentMismatch, _auditEvents: auditEvents,
  };
}

function publicProjection(result) {
  if (!result || typeof result !== "object") return result;
  const { _auditEvents, ...publicResult } = result;
  return publicResult;
}

async function emitDeliveryAudits(client, result) {
  for (const event of Array.isArray(result?._auditEvents) ? result._auditEvents : []) await writeAudit(client, event);
}

async function recordCustomDeliverySend(input = {}) {
  require("./usd-money-contract").requireUsdCurrency(input.currency, { allowMissing: true });
  const client = input.db || require("../prisma");
  const run = (tx) => recordCustomDeliverySendInClient({ ...input, db: tx });
  const result = await runDbTransaction(client, run, { timeout: 30_000 });
  if (input.suppressAudit !== true) await emitDeliveryAudits(client, result);
  return publicProjection(result);
}


async function settleCustomManualDeliveryWriteFromTeamEvent({ client, row, projection }) {
  const guard = object(row?.extra?.metadata?.customDeliveryGuard);
  if (clean(guard.authorityVersion, 80) !== "CUSTOM_MANUAL_V1") return { required: false, settled: false };
  const writeId = clean(guard.writeId, 180);
  const idempotencyKey = clean(guard.idempotencyKey, 500);
  const guardedOrderId = clean(guard.customOrderId, 180);
  const guardedRevision = Number(guard.writeCommitRevision);
  if (!writeId || !idempotencyKey || !guardedOrderId || !Number.isInteger(guardedRevision) || guardedRevision <= 0) {
    throw fail("CUSTOM_DELIVERY_WRITE_PROOF_INVALID", "Canonical Custom delivery event is missing its server commit authority binding", 409);
  }
  if (!client.automationDelivery?.findUnique || !client.automationDelivery?.updateMany) {
    throw fail("CUSTOM_DELIVERY_WRITE_AUTHORITY_UNAVAILABLE", "AutomationDelivery authority is unavailable for Custom delivery settlement", 500);
  }
  const delivery = await client.automationDelivery.findUnique({ where: { id: writeId } });
  if (!delivery) throw fail("CUSTOM_DELIVERY_WRITE_NOT_FOUND", "Physical Custom delivery commit authority was not found", 409);
  const payload = object(delivery.payload);
  const result = object(delivery.result);
  const actualMediaIds = uniqueIds(row?.extra?.mediaIds);
  const boundMediaIds = uniqueIds(payload.attemptedMediaIds);
  const bindingValid = String(delivery.agencyId || "") === String(row.agencyId || "")
    && String(delivery.creatorId || "") === String(row.creatorId || "")
    && String(delivery.actionType || "") === "CUSTOM_MANUAL_SEND"
    && String(delivery.originKind || "") === "INTERACTIVE"
    && String(result.programmaticWriteKind || "") === "CUSTOM_MANUAL_SEND"
    && String(delivery.idempotencyKey || "") === idempotencyKey
    && String(delivery.targetId || "") === guardedOrderId
    && String(payload.customOrderId || "") === guardedOrderId
    && String(payload.customOrderId || "") === String(projection?.customOrderId || "")
    && String(payload.submissionId || "") === String(projection?.submissionId || "")
    && String(payload.creatorId || "") === String(row.creatorId || "")
    && String(payload.dialogId || "") === String(row.dialogId || "")
    && arraysEqualAsSet(boundMediaIds, actualMediaIds);
  if (!bindingValid) throw fail("CUSTOM_DELIVERY_WRITE_BINDING_MISMATCH", "Canonical Team event does not match the reserved physical Custom delivery", 409);

  const messageId = clean(row.messageId, 220);
  if (String(delivery.status || "") === "COMPLETED") {
    const completedMessageId = clean(delivery.messageId || result.messageId, 220);
    if (completedMessageId !== messageId) throw fail("CUSTOM_DELIVERY_WRITE_RESULT_CONFLICT", "Physical Custom delivery authority is already completed with another remote message", 409);
    return { required: true, settled: true, idempotent: true, writeId };
  }

  const lateUnresolved = String(delivery.status || "") === "FAILED" && String(delivery.failureCode || "") === "outcome_unresolved_do_not_retry";
  if (!new Set(["COMMITTING", "RECONCILE_REQUIRED"]).has(String(delivery.status || "")) && !lateUnresolved) {
    throw fail("CUSTOM_DELIVERY_WRITE_STATE_INVALID", `Physical Custom delivery authority is ${String(delivery.status || "UNKNOWN")}, not committed/unknown`, 409);
  }
  if (Number(delivery.writeCommitRevision || 0) !== guardedRevision) {
    throw fail("CUSTOM_DELIVERY_WRITE_REVISION_MISMATCH", "Physical Custom delivery commit revision changed before proof settlement", 409);
  }
  const now = new Date();
  const changed = await client.automationDelivery.updateMany({
    where: { id: writeId, status: String(delivery.status), writeCommitRevision: guardedRevision },
    data: {
      status: "COMPLETED",
      failureCode: null, failureCategory: null, lastError: null, error: null,
      messageId,
      result: {
        ...result,
        messageId,
        mediaIds: actualMediaIds,
        customOrderId: String(projection.customOrderId),
        submissionId: String(projection.submissionId),
        outcomeState: "PROVEN_SUCCESS",
        teamEventSettledAt: now.toISOString(),
      },
      finishedAt: now, claimUntil: null, leaseTokenHash: null, lastCheckedAt: now,
    },
  });
  if (Number(changed?.count || 0) !== 1) throw fail("CUSTOM_DELIVERY_WRITE_SETTLE_RACE", "Physical Custom delivery authority changed while canonical proof was settling", 409);
  return { required: true, settled: true, idempotent: false, writeId };
}


async function settleCustomManualDeliveryWithCapability(input, { db = null } = {}) {
  const client = db || require("../prisma");
  const writeId = clean(input?.writeId, 180);
  const settlementToken = clean(input?.settlementToken, 500);
  const deviceId = clean(input?.deviceId, 180);
  const networkRequestId = clean(input?.networkRequestId, 220);
  const revision = Number(input?.writeCommitRevision);
  const outcome = clean(input?.outcome, 40).toUpperCase();
  const providerStatus = Number(input?.providerStatus);
  const messageId = clean(input?.messageId, 220);
  if (!writeId || !settlementToken || !deviceId || !networkRequestId || !Number.isInteger(revision) || revision < 1
      || !["PROVEN_SUCCESS", "PROVEN_NO_EFFECT"].includes(outcome) || !Number.isInteger(providerStatus)) {
    throw fail("CUSTOM_DELIVERY_SETTLEMENT_INVALID", "Exact Custom settlement proof is incomplete", 400);
  }
  if (outcome === "PROVEN_SUCCESS" && !messageId) throw fail("CUSTOM_DELIVERY_SETTLEMENT_MESSAGE_REQUIRED", "Confirmed Custom settlement requires the exact provider message id", 400);
  if (outcome === "PROVEN_SUCCESS" && !isProviderStatusProvenSuccess(providerStatus)) throw fail("CUSTOM_DELIVERY_SETTLEMENT_STATUS_INVALID", `HTTP ${providerStatus} does not prove Custom send success`, 409);
  if (outcome === "PROVEN_NO_EFFECT" && !isProviderStatusProvenNoEffect(providerStatus)) throw fail("CUSTOM_DELIVERY_SETTLEMENT_STATUS_AMBIGUOUS", `HTTP ${providerStatus} does not prove that no Custom send effect occurred`, 409);

  const receipt = customAttempts.canonicalReceipt({ ...input, outcome, providerStatus, messageId });
  const settle = async (tx) => {
    let attempt = await customAttempts.readAttempt(tx, writeId, revision);
    const initial = attempt ? null : await tx.automationDelivery.findUnique({ where: { id: writeId } });
    if (!attempt && !initial) throw fail("CUSTOM_DELIVERY_WRITE_NOT_FOUND", "Physical Custom delivery commit authority was not found", 404);
    const scope = attempt || initial;
    await lockAutomationWriteCommitFence({ db: tx, agencyId: scope.agencyId, creatorId: scope.creatorId });
    let delivery = await tx.automationDelivery.findUnique({ where: { id: writeId } });
    attempt = await customAttempts.readAttempt(tx, writeId, revision, true);
    if (!attempt && delivery && Number(delivery.writeCommitRevision) === revision
        && delivery.actionType === "CUSTOM_MANUAL_SEND" && delivery.originKind === "INTERACTIVE"
        && object(delivery.result).programmaticWriteKind === "CUSTOM_MANUAL_SEND") {
      attempt = await customAttempts.ensureAttempt(tx, delivery);
    }
    customAttempts.assertCapability(attempt, { settlementToken, deviceId, networkRequestId, writeCommitRevision: revision });
    if (attempt.binding?.payload?.permissionProtocol === "CUSTOM_MANUAL_LIVE_V1") {
      const [live] = await tx.$queryRawUnsafe('SELECT stage FROM "CustomManualPermissionLifecycle" WHERE "writeId"=$1::text AND "writeCommitRevision"=$2::integer', writeId, revision);
      if (live?.stage !== "RELEASED") throw fail("CUSTOM_DELIVERY_NOT_RELEASED", "Physical release is not established for this revision", 409);
    }
    if (attempt.receipt) {
      customAttempts.assertSameReceipt(attempt, receipt);
      return { ...attempt.acknowledgement, duplicate: true };
    }

    const now = await dbAuthorityNow({db:tx});
    const occurredAt = dateValue(input.occurredAt || now, now);
    const binding = object(attempt.binding), payload = object(binding.payload), legacy = object(binding.legacyOutcome);
    // Only a verifiable pre-upgrade CURRENT tuple can be imported. A known
    // historical terminal fact is replayed without touching any newer attempt.
    if (["PROVEN_SUCCESS", "PROVEN_NO_EFFECT"].includes(legacy.outcome)) {
      if (legacy.outcome !== outcome || (legacy.providerStatus != null && Number(legacy.providerStatus) !== providerStatus)
          || (outcome === "PROVEN_SUCCESS" && clean(legacy.messageId, 220) !== messageId)) {
        throw fail("CUSTOM_DELIVERY_WRITE_RESULT_CONFLICT", "Custom receipt conflicts with the known legacy attempt outcome", 409);
      }
      const ack = customAttempts.acknowledgement(attempt, receipt);
      await customAttempts.acceptReceipt(tx, attempt, receipt, ack, legacy.settledAt ? new Date(legacy.settledAt) : now);
      return { ...ack, duplicate: true };
    }
    if (!delivery || Number(delivery.writeCommitRevision) !== revision || !delivery.writeCommitAt) {
      throw fail("CUSTOM_DELIVERY_WRITE_BINDING_MISMATCH", "Unsettled historical Custom attempt has no matching physical commit", 403);
    }
    if (!["COMMITTING", "RECONCILE_REQUIRED"].includes(String(delivery.status || ""))
        && !(String(delivery.status || "") === "FAILED" && String(delivery.failureCode || "") === "outcome_unresolved_do_not_retry")) {
      throw fail("CUSTOM_DELIVERY_WRITE_STATE_INVALID", `Physical Custom delivery authority is ${String(delivery.status || "UNKNOWN")}, not settleable`, 409);
    }
    const result = object(delivery.result);
    if (outcome === "PROVEN_NO_EFFECT") {
      const changed = await tx.automationDelivery.updateMany({
        where: { id: writeId, status: String(delivery.status), writeCommitRevision: revision },
        data: {
          status: "RETRY_SCHEDULED", failureCode: "provider_rejected_no_effect", failureCategory: FAILURE_CATEGORIES.DEFINITE_NO_WRITE_RETRYABLE,
          lastError: null, error: null, writeCommitAt: null,
          result: { ...result, outcomeState: "PROVEN_NO_EFFECT", providerStatus, providerRejectedAt: now.toISOString() },
          notBefore: now, finishedAt: null, claimUntil: null, leaseTokenHash: null, lastCheckedAt: now,
        },
      });
      if (Number(changed?.count || 0) !== 1) throw fail("CUSTOM_DELIVERY_WRITE_SETTLE_RACE", "Physical Custom delivery authority changed while rejection proof was settling", 409);
      return customAttempts.acceptReceipt(tx, attempt, receipt, customAttempts.acknowledgement(attempt, receipt), now);
    }
    const mediaIds = uniqueIds(payload.attemptedMediaIds);
    if (!mediaIds.length) throw fail("CUSTOM_DELIVERY_WRITE_PROOF_INVALID", "Committed Custom delivery has no bound media ids", 409);
    const guardMetadata = {
      customOrderId: clean(payload.customOrderId, 180), overrideReason: clean(payload.overrideReason, 500) || null,
      duplicateOverride: payload.duplicateOverride === true, priceMismatchOverride: payload.priceMismatchOverride === true,
      authorityVersion: "CUSTOM_MANUAL_V2", writeId, idempotencyKey: String(binding.idempotencyKey || ""), writeCommitRevision: revision,
    };
    const projection = await recordCustomDeliverySendInClient({
      agencyId: attempt.agencyId, actorMemberId: attempt.actorMemberId, actorUserId: attempt.actorUserId,
      customOrderId: clean(payload.customOrderId, 180), creatorId: attempt.creatorId, dialogId: clean(payload.dialogId, 180),
      messageId, mediaIds, priceCents: nonNegativeInt(payload.actualPriceCents, 0), occurredAt,
      guardMetadata, enforceAccess: false, db: tx,
    });
    if (!projection?.matched) throw fail("CUSTOM_DELIVERY_WRITE_PROJECTION_REQUIRED", "Settlement proof did not project to its reserved Custom order", 409);
    const changed = await tx.automationDelivery.updateMany({
      where: { id: writeId, status: String(delivery.status), writeCommitRevision: revision },
      data: {
        status: "COMPLETED", failureCode: null, failureCategory: null, lastError: null, error: null, messageId,
        result: { ...result, messageId, mediaIds, customOrderId: String(projection.customOrderId), submissionId: String(projection.submissionId), outcomeState: "PROVEN_SUCCESS", capabilitySettledAt: now.toISOString(), providerStatus },
        finishedAt: now, claimUntil: null, leaseTokenHash: null, lastCheckedAt: now,
      },
    });
    if (Number(changed?.count || 0) !== 1) throw fail("CUSTOM_DELIVERY_WRITE_SETTLE_RACE", "Physical Custom delivery authority changed while exact proof was settling", 409);
    const ack = customAttempts.acknowledgement(attempt, receipt, { projection: publicProjection(projection) });
    await customAttempts.acceptReceipt(tx, attempt, receipt, ack, now);
    return { ...ack, projection };
  };
  if (typeof client.$transaction === "function") {
    const result = await runDbTransaction(client, settle, { timeout: 30_000 });
    if (result?.projection) await emitDeliveryAudits(client, result.projection);
    if (result?.projection) result.projection = publicProjection(result.projection);
    return result;
  }
  const result = await runDbTransaction(client, settle, { timeout: 30_000 });
  if (result?.projection) result.projection = publicProjection(result.projection);
  return result;
}

async function acknowledgeCustomManualAttempt(input, { db = null } = {}) {
  const client = db || require("../prisma");
  const writeId = clean(input?.writeId, 180), revision = Number(input?.writeCommitRevision);
  return runDbTransaction(client, async tx => {
    const initial = await customAttempts.readAttempt(tx, writeId, revision);
    if (!initial) throw fail("CUSTOM_DELIVERY_ATTEMPT_HISTORY_EXPIRED", "Consumed Custom attempt history is no longer retained", 410);
    await lockAutomationWriteCommitFence({ db: tx, agencyId: initial.agencyId, creatorId: initial.creatorId });
    const attempt = await customAttempts.readAttempt(tx, writeId, revision, true);
    if (!attempt) throw fail("CUSTOM_DELIVERY_ATTEMPT_HISTORY_EXPIRED", "Consumed Custom attempt history is no longer retained", 410);
    customAttempts.assertCapability(attempt, input);
    if (!attempt.receipt || !attempt.acknowledgement) throw fail("CUSTOM_DELIVERY_ATTEMPT_NOT_SETTLED", "An unaccepted provider receipt cannot be acknowledged as consumed", 409);
    await tx.$executeRawUnsafe(`UPDATE "CustomManualWriteAttempt" SET "clientAcknowledgedAt"=COALESCE("clientAcknowledgedAt",clock_timestamp() AT TIME ZONE 'UTC') WHERE "writeId"=$1 AND "writeCommitRevision"=$2`, writeId, revision);
    return { ok: true, acknowledged: true, authorityVersion: "CUSTOM_MANUAL_V2", writeId, writeCommitRevision: revision,
      deviceId: attempt.deviceId, networkRequestId: attempt.binding.networkRequestId };
  }, { timeout: 30_000 });
}

async function projectCustomDeliveryFromTeamEvent(row, { db = null } = {}) {
  if (!row || String(row.eventKind || "") !== "MESSAGE_SEND_CONFIRMED" || String(row.actionSource || "") !== "MANUAL" || String(row.lifecycle || "") !== "CONFIRMED") return null;
  const mediaIds = uniqueIds(row?.extra?.mediaIds);
  if (!row.agencyId || !row.creatorId || !row.dialogId || !row.messageId || !mediaIds.length) return null;
  const client = db || require("../prisma");
  const guard = object(row?.extra?.metadata?.customDeliveryGuard);
  const requiresCommitSettlement = clean(guard.authorityVersion, 80) === "CUSTOM_MANUAL_V1";
  const projection = await recordCustomDeliverySend({
    agencyId: row.agencyId,
    actorMemberId: row.memberId || null,
    actorUserId: row.userId || null,
    customOrderId: requiresCommitSettlement ? (clean(guard.customOrderId, 180) || null) : null,
    creatorId: row.creatorId,
    dialogId: row.dialogId,
    messageId: row.messageId,
    mediaIds,
    priceCents: row.priceCents || 0,
    currency: row.currency,
    occurredAt: row.ts,
    guardMetadata: guard,
    enforceAccess: false,
    db: client,
  });
  // A V1 event is the canonical proof that releases a server-visible physical
  // commit fence. It may never be durably ACKed as an unrelated/unmatched Team
  // event, otherwise the AutomationDelivery would remain COMMITTING while the
  // canonical replay source has already been consumed. Legacy telemetry remains
  // permissive because it predates the server commit binding.
  if (requiresCommitSettlement && !projection?.matched) {
    throw fail("CUSTOM_DELIVERY_WRITE_PROJECTION_REQUIRED", "Server-bound Custom delivery proof did not project to its reserved Custom order", 409);
  }
  if (projection?.matched) await settleCustomManualDeliveryWriteFromTeamEvent({ client, row, projection });
  return projection;
}

module.exports = {
  allDelivered,
  projectCustomDeliveryFromTeamEvent,
  recordCustomDeliverySend,
  settleCustomManualDeliveryWriteFromTeamEvent,
  settleCustomManualDeliveryWithCapability,
  acknowledgeCustomManualAttempt,
};
