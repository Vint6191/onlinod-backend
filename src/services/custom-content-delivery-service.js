"use strict";

const { createHash } = require("node:crypto");
const { allowedCreatorScope } = require("../middleware/automation-permissions");
const { canUsePermission } = require("./team-access-control");
const { isCompleteSubmission, uniqueMediaIds } = require("./custom-content-library-service");
const { paymentSnapshot } = require("./custom-orders-service");
const { resolveCustomMediaProvenance, classifyProgrammaticCustomMediaProvenance } = require("./custom-media-provenance-authority-service");
const { hasCurrentVaultSettlement, customAssetMatchesPipelineProjection, derivePipelineStage } = require("./custom-content-pipeline-authority-service");
const { uniqueDeliveryMessageIds } = require("./custom-delivery-message-history");

const CUSTOM_DELIVERY_OVERDUE_MS = 2 * 60 * 60 * 1000;
const READY_SCAN_BATCH = 200;
const READY_SCAN_BUDGET = 600;

function fail(code, message, status = 400) { return Object.assign(new Error(message), { code, status }); }
function clean(value, max = 500) { return String(value == null ? "" : value).trim().slice(0, max); }
function scopeWhere(scope) {
  if (scope?.broad) return {};
  const ids = Array.isArray(scope?.creatorIds) ? scope.creatorIds.map(String).filter(Boolean) : [];
  return { creatorId: { in: ids.length ? ids : ["__none__"] } };
}

function readyCursorScope(agencyId, member, scope) {
  return createHash("sha256").update(JSON.stringify([String(agencyId), String(member.id),
    scope?.broad === true ? "all" : [...new Set((scope?.creatorIds || []).map(String))].sort()])).digest("hex").slice(0, 32);
}
function readyCursor(row, scopeKey) {
  return "ready1." + Buffer.from(JSON.stringify({ s: scopeKey, t: new Date(row.reviewedAt).toISOString(), i: String(row.id) })).toString("base64url");
}
async function parseReadyCursor(cursor, scopeKey, client, where) {
  if (cursor == null || cursor === "") return null;
  if (typeof cursor !== "string" || cursor.length > 1024) throw fail("CUSTOM_DELIVERY_CURSOR_INVALID", "Invalid ready-delivery continuation", 400);
  if (!cursor.startsWith("ready1.")) {
    // Rolling deployment: resolve old row-id cursors under the current access
    // predicate. A disappeared anchor must request a restart, never a false EOF.
    if (!cursor.trim() || cursor.length > 180) throw fail("CUSTOM_DELIVERY_CURSOR_INVALID", "Invalid legacy ready-delivery continuation", 400);
    const row = await client.customContentSubmission.findFirst({ where: { ...where, id: cursor }, select: { id: true, reviewedAt: true } });
    if (!row?.reviewedAt) throw fail("CUSTOM_DELIVERY_CURSOR_STALE", "Ready-delivery continuation must restart", 409);
    return { id: String(row.id), reviewedAt: new Date(row.reviewedAt) };
  }
  let parsed;
  try {
    const encoded = cursor.slice(7);
    if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error("encoding");
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!parsed || typeof parsed.i !== "string" || !parsed.i || parsed.i.length > 180
        || typeof parsed.s !== "string" || typeof parsed.t !== "string"
        || !Number.isFinite(Date.parse(parsed.t)) || new Date(parsed.t).toISOString() !== parsed.t) throw new Error("shape");
  } catch { throw fail("CUSTOM_DELIVERY_CURSOR_INVALID", "Invalid ready-delivery continuation", 400); }
  if (parsed.s !== scopeKey) throw fail("CUSTOM_DELIVERY_CURSOR_STALE", "Ready-delivery access scope changed; restart discovery", 409);
  return { id: parsed.i, reviewedAt: new Date(parsed.t) };
}

async function requireDeliveryAccess({ agencyId, member, db }) {
  if (!agencyId || !member?.id) throw fail("CUSTOM_DELIVERY_ACTOR_REQUIRED", "Agency membership is required", 403);
  if (!await canUsePermission({ member, key: "chats.reply", db })) {
    throw fail("CUSTOM_DELIVERY_FORBIDDEN", "chats.reply permission is required", 403);
  }
}

const DELIVERY_INCLUDE = {
  creator: { select: { id: true, displayName: true, username: true, avatarUrl: true } },
  customOrder: {
    select: {
      id: true, creatorId: true, dialogId: true, scenario: true, internalNote: true, type: true, contentKind: true,
      status: true, deliveredAt: true, fanDeliveredAt: true, deliverySentMediaIds: true, deliveryMessageIds: true, deliveryOfferedCents: true,
      priceCents: true, paidAmountCents: true, createdAt: true,
      creator: { select: { id: true, displayName: true, username: true, avatarUrl: true } },
    },
  },
};

function assetKey(creatorId, mediaId) { return `${creatorId}\n${mediaId}`; }

async function loadAssets(db, agencyId, rows) {
  const byCreator = new Map();
  for (const row of rows || []) {
    const creatorId = clean(row?.creatorId, 180);
    if (!creatorId) continue;
    let ids = byCreator.get(creatorId);
    if (!ids) { ids = new Set(); byCreator.set(creatorId, ids); }
    for (const mediaId of uniqueMediaIds(row?.ofMediaIds)) ids.add(mediaId);
  }
  const groups = [...byCreator.entries()].filter(([, ids]) => ids.size).map(([creatorId, ids]) => ({ creatorId, mediaId: { in: [...ids] } }));
  const map = new Map();
  for (let offset = 0; offset < groups.length; offset += 50) {
    const or = groups.slice(offset, offset + 50);
    const take = or.reduce((sum, group) => sum + group.mediaId.in.length, 0);
    const assets = await db.creatorMediaAsset.findMany({
      where: { agencyId, source: "CUSTOM", OR: or },
      select: {
        creatorId: true, mediaId: true, source: true, customOrderId: true, customSubmissionId: true, customFullPriceCents: true,
        mediaType: true, thumbUrl: true, previewUrl: true, fullUrl: true, folderIds: true, sortingStatus: true, catalogActive: true,
      },
      take,
    });
    for (const asset of assets || []) map.set(assetKey(asset.creatorId, asset.mediaId), asset);
  }
  return map;
}

function isReady(row, assets) {
  const order = row?.customOrder;
  if (!order || !row?.reviewedAt) return false;
  const ids = uniqueMediaIds(row.ofMediaIds);
  if (!ids.length) return false;
  const finalized = hasCurrentVaultSettlement(row)
    && isCompleteSubmission(row)
    && ids.every((mediaId) => customAssetMatchesPipelineProjection(row, assets.get(assetKey(row.creatorId, mediaId)), order));
  return derivePipelineStage({
    submission: row,
    order,
    finalized,
    blockedCode: row.pipelineBlockedCode,
  }) === "APPROVED_DELIVERY_READY";
}

// This is a display projection of authorized orders, never an admission grant.
// READY still requires the full proof used by getCustomReadyDelivery. An old
// response with the same order.updatedAt can arrive after the worker has run.
async function attachMediaProjectionSummaries({ db, agencyId, rows }) {
  const orders = new Map(rows.filter(row => row.type === "CONTENT" && row.status === "PENDING" && !row.fanDeliveredAt)
    .map(row => [row.id, row]));
  if (!orders.size || !db.customContentSubmission?.findMany) return;
  const approved = await db.customContentSubmission.findMany({
    where: { agencyId, customOrderId: { in: [...orders.keys()] }, pipelineDisposition: "ACTIVE",
      reviewStatus: "APPROVED", reviewedAt: { not: null } },
    select: {
      id: true, creatorId: true, customOrderId: true, pipelineDisposition: true, reviewStatus: true,
      reviewedAt: true, pipelineBlockedCode: true, ofMediaIds: true, telegramMessageIds: true,
      executionVaultFolderId: true, executionProfileRevision: true, executionPinnedAt: true,
      vaultSettlementFolderId: true, vaultSettlementProfileRevision: true, vaultSettlementMediaFingerprint: true,
      vaultSettlementConfirmedAt: true, vaultSettlementConfirmedByDeviceId: true,
    },
  });
  const selected = approved.filter(row => row.reviewStatus === "APPROVED" && row.reviewedAt
    && orders.has(row.customOrderId) && row.creatorId === orders.get(row.customOrderId).creatorId);
  if (!selected.length) return;
  const [work, attempts] = await Promise.all([
    db.domainWorkItem.findMany({
      where: { agencyId, workClass: "CUSTOM_SOURCE_PIPELINE", objectType: "CustomContentSubmission",
        objectId: { in: selected.map(row => row.id) } },
      select: { objectId: true, requestedRevision: true, state: true, isOutstanding: true },
    }),
    db.automationDelivery.findMany({
      where: { agencyId, actionType: "CUSTOM_MANUAL_SEND", targetId: { in: selected.map(row => row.customOrderId) },
        OR: [{ status: { in: ["COMMITTING", "RECONCILE_REQUIRED"] } },
          { status: "FAILED", failureCode: "outcome_unresolved_do_not_retry" }] },
      select: { creatorId: true, targetId: true, status: true },
    }),
  ]);
  const bySubmission = new Map(work.map(item => [item.objectId, item]));
  const sending = new Map();
  for (const attempt of attempts) {
    if (orders.get(attempt.targetId)?.creatorId !== attempt.creatorId) continue;
    if (attempt.status !== "COMMITTING") sending.set(attempt.targetId, "RECONCILE_REQUIRED");
    else if (!sending.has(attempt.targetId)) sending.set(attempt.targetId, "CUSTOM_DELIVERY_COMMIT_IN_FLIGHT");
  }
  const assets = await loadAssets(db, agencyId, selected);
  for (const row of selected) {
    const order = orders.get(row.customOrderId);
    const item = bySubmission.get(row.id);
    const ready = isReady({ ...row, customOrder: order }, assets);
    const block = sending.get(order.id) || (!ready && projectionBlock(row, item)) || null;
    order.mediaProjectionState = block ? "BLOCKED" : ready ? "READY" : "UPDATING";
    order.mediaProjectionBlockedCode = block;
    // Requested revision is durable and monotone per submission. The low bit
    // distinguishes successful projection even when the order did not change.
    order.mediaProjectionRevision = String(BigInt(item?.requestedRevision ?? 0) * 2n + (ready ? 1n : 0n));
  }
}

function projectionBlock(row, item) {
  if (row.pipelineBlockedCode) return row.pipelineBlockedCode;
  if (item?.state === "RECONCILE_REQUIRED") return "RECONCILE_REQUIRED";
  if (item?.state === "BLOCKED") return "CUSTOM_SOURCE_BLOCKED";
  if (!item?.isOutstanding) return "CUSTOM_PROJECTION_REPAIR_REQUIRED";
  return null;
}

function serializeDelivery(row, assets, nowInput = new Date()) {
  const order = row.customOrder;
  const creator = order.creator || row.creator || null;
  const payment = paymentSnapshot(order.priceCents, order.paidAmountCents);
  const now = nowInput instanceof Date ? nowInput : new Date(nowInput);
  const readyAtDate = new Date(row.reviewedAt);
  const overdueAtDate = new Date(readyAtDate.getTime() + CUSTOM_DELIVERY_OVERDUE_MS);
  const overdueForSeconds = Math.max(0, Math.floor((now.getTime() - overdueAtDate.getTime()) / 1000));
  const approvedMediaIds = uniqueMediaIds(row.ofMediaIds);
  const deliveredMediaIds = uniqueMediaIds(order.deliverySentMediaIds);
  const remainingMediaIds = approvedMediaIds.filter((mediaId) => !deliveredMediaIds.includes(mediaId));
  const deliveryOfferedCents = Math.max(0, Math.round(Number(order.deliveryOfferedCents) || 0));
  const deliveryPriceCents = Math.max(payment.remainingAmountCents - deliveryOfferedCents, 0);
  const media = remainingMediaIds.map((mediaId) => {
    const asset = assets.get(assetKey(row.creatorId, mediaId)) || {};
    return {
      mediaId,
      mediaType: String(asset.mediaType || "unknown"),
      thumbUrl: asset.thumbUrl || null,
      previewUrl: asset.previewUrl || null,
      fullUrl: asset.fullUrl || null,
    };
  });
  return {
    submissionId: String(row.id),
    customOrderId: String(order.id),
    creatorId: String(row.creatorId),
    dialogId: String(order.dialogId),
    creator: creator ? {
      displayName: creator.displayName || null,
      username: creator.username || null,
      avatarUrl: creator.avatarUrl || null,
    } : null,
    scenario: String(order.scenario || ""),
    contentKind: order.contentKind || null,
    totalPriceCents: Math.max(0, Math.round(Number(order.priceCents) || 0)),
    paidAmountCents: payment.paidAmountCents,
    remainingAmountCents: payment.remainingAmountCents,
    paymentStatus: payment.paymentStatus,
    deliveryPriceCents,
    freeDelivery: deliveryPriceCents === 0,
    media,
    mediaCount: media.length,
    approvedMediaCount: approvedMediaIds.length,
    deliveredMediaIds,
    deliveredMediaCount: deliveredMediaIds.filter((id) => approvedMediaIds.includes(id)).length,
    deliveryMessageIds: uniqueDeliveryMessageIds(order.deliveryMessageIds),
    deliveryOfferedCents,
    readyAt: readyAtDate.toISOString(),
    overdueAt: overdueAtDate.toISOString(),
    overdue: overdueForSeconds > 0,
    overdueForSeconds,
    vaultFolderId: clean(row.executionVaultFolderId, 180) || null,
  };
}

async function listCustomReadyDeliveries({ agencyId, member, limit = 100, cursor = null, db = null } = {}) {
  const client = db || require("../prisma");
  await requireDeliveryAccess({ agencyId, member, db: client });
  const scope = await allowedCreatorScope({ agencyId, member, db: client });
  const take = Math.max(1, Math.min(100, Math.floor(Number(limit) || 100)));
  const items = [];
  const serverNow = new Date();
  const where = {
    agencyId, pipelineDisposition: "ACTIVE", reviewStatus: "APPROVED", reviewedAt: { not: null },
    customOrderId: { not: null }, customOrder: { is: { type: "CONTENT", status: "PENDING", fanDeliveredAt: null } },
    ...scopeWhere(scope),
  };
  const scopeKey = readyCursorScope(agencyId, member, scope);
  let position = await parseReadyCursor(cursor, scopeKey, client, where);
  let nextCursor = null;
  let scanned = 0;
  const response = (next) => ({ ok: true, items, count: items.length, nextCursor: next, serverNow: serverNow.toISOString() });
  while (items.length < take && scanned < READY_SCAN_BUDGET) {
    const batchSize = Math.min(READY_SCAN_BATCH, READY_SCAN_BUDGET - scanned);
    const rows = await client.customContentSubmission.findMany({
      where: {
        ...where,
        ...(position ? { OR: [{ reviewedAt: { gt: position.reviewedAt } },
          { reviewedAt: position.reviewedAt, id: { gt: position.id } }] } : {}),
      },
      include: DELIVERY_INCLUDE,
      orderBy: [{ reviewedAt: "asc" }, { id: "asc" }],
      take: batchSize,
    });
    if (!rows.length) return response(null);

    const candidates = rows.filter((row) => row.customOrder
      && String(row.customOrder.type || "") === "CONTENT"
      && String(row.customOrder.status || "") === "PENDING"
      && !row.customOrder.fanDeliveredAt
      && isCompleteSubmission(row));
    const assets = await loadAssets(client, agencyId, candidates);
    const candidateIds = new Set(candidates.map((row) => String(row.id)));

    for (const row of rows) {
      const nextPosition = { id: String(row.id), reviewedAt: new Date(row.reviewedAt) };
      if (position && (+nextPosition.reviewedAt < +position.reviewedAt
          || (+nextPosition.reviewedAt === +position.reviewedAt && nextPosition.id <= position.id))) {
        throw fail("CUSTOM_DELIVERY_CURSOR_LOOP", "Ready-delivery cursor did not advance", 500);
      }
      position = nextPosition;
      nextCursor = readyCursor(row, scopeKey);
      scanned += 1;
      if (candidateIds.has(String(row.id)) && isReady(row, assets)) items.push(serializeDelivery(row, assets, serverNow));
      if (items.length >= take) {
        // Carry values from the last inspected row, never a live row dependency.
        return response(nextCursor);
      }
    }
    if (rows.length < batchSize) return response(null);
  }
  // An empty page with continuation is unfinished inspection, not an empty
  // queue. Bounded readers must resume it, including through poisoned history.
  return response(nextCursor);
}

async function getCustomReadyDelivery({ agencyId, member, customOrderId, db = null } = {}) {
  const client = db || require("../prisma");
  await requireDeliveryAccess({ agencyId, member, db: client });
  const orderId = clean(customOrderId, 180);
  if (!orderId) throw fail("CUSTOM_DELIVERY_ORDER_REQUIRED", "customOrderId is required");
  const scope = await allowedCreatorScope({ agencyId, member, db: client });
  const row = await client.customContentSubmission.findFirst({
    where: {
      agencyId,
      pipelineDisposition: "ACTIVE",
      customOrderId: orderId,
      reviewStatus: "APPROVED",
      reviewedAt: { not: null },
      customOrder: { is: { type: "CONTENT", status: "PENDING", fanDeliveredAt: null } },
      ...scopeWhere(scope),
    },
    include: DELIVERY_INCLUDE,
  });
  if (!row) throw fail("CUSTOM_DELIVERY_NOT_READY", "Approved custom delivery was not found", 404);
  const assets = await loadAssets(client, agencyId, [row]);
  if (!isReady(row, assets)) {
    const item = await client.domainWorkItem?.findFirst?.({
      where: { agencyId, workClass: "CUSTOM_SOURCE_PIPELINE", objectType: "CustomContentSubmission", objectId: row.id },
      select: { state: true, isOutstanding: true },
    });
    if (!projectionBlock(row, item)) throw fail("CUSTOM_DELIVERY_UPDATING", "Custom media projection is updating", 409);
    throw fail("CUSTOM_DELIVERY_NOT_READY", "Custom content is not ready for chatter delivery", 409);
  }
  const serverNow = new Date();
  return { ok: true, item: serializeDelivery(row, assets, serverNow), serverNow: serverNow.toISOString() };
}

async function resolveAttemptedCustomMedia({ client, agencyId, creatorId, attemptedMediaIds }) {
  return resolveCustomMediaProvenance({ agencyId, creatorId, mediaIds: attemptedMediaIds, db: client, maxMediaIds: 500 });
}

async function preflightProgrammaticCustomMedia({ agencyId, member, creatorId, mediaIds, db = null } = {}) {
  const client = db || require("../prisma");
  const creator = clean(creatorId, 180);
  if (!creator) throw fail("CUSTOM_DELIVERY_PREFLIGHT_CONTEXT_REQUIRED", "creatorId is required");
  await allowedCreatorScope({ agencyId, member, requestedCreatorId: creator, db: client });
  return classifyProgrammaticCustomMediaProvenance({ agencyId, creatorId: creator, mediaIds, db: client });
}

async function classifyDialogComposerMediaAvailability({ agencyId, member, creatorId, dialogId, mediaIds, db = null } = {}) {
  const client = db || require("../prisma");
  await requireDeliveryAccess({ agencyId, member, db: client });
  const creator = clean(creatorId, 180);
  const dialog = clean(dialogId, 180);
  const rawAttempted = Array.isArray(mediaIds) ? mediaIds : [];
  const attemptedMediaIds = [];
  const seenAttempted = new Set();
  for (const raw of rawAttempted) {
    const mediaId = clean(raw, 240);
    if (!mediaId || seenAttempted.has(mediaId)) continue;
    seenAttempted.add(mediaId);
    attemptedMediaIds.push(mediaId);
  }
  if (attemptedMediaIds.length > 500) throw fail("CUSTOM_DELIVERY_MEDIA_LIMIT", "Too many media IDs for one dialog-composer availability read (max 500)", 413);
  if (!creator || !dialog) throw fail("CUSTOM_DELIVERY_PREFLIGHT_CONTEXT_REQUIRED", "creatorId and dialogId are required");
  if (!attemptedMediaIds.length) {
    return { ok: true, creatorId: creator, dialogId: dialog, matched: false, items: [], customMediaIds: [], blockedMediaIds: [] };
  }
  await allowedCreatorScope({ agencyId, member, requestedCreatorId: creator, db: client });

  const provenance = await resolveAttemptedCustomMedia({
    client, agencyId, creatorId: creator, attemptedMediaIds,
  });
  const { customAssets, provenanceRows, customIds, referencesByMedia: refsByMedia } = provenance;
  if (!customIds.size) {
    return {
      ok: true, creatorId: creator, dialogId: dialog, matched: false,
      items: attemptedMediaIds.map((mediaId) => ({ mediaId, custom: false, allow: true, code: null })),
      customMediaIds: [], blockedMediaIds: [],
    };
  }


  const submissionIds = [...new Set([...refsByMedia.values()].flatMap((refs) => [...refs.values()].map((ref) => ref.submissionId)))];
  const rows = submissionIds.length ? await client.customContentSubmission.findMany({
    where: { agencyId, creatorId: creator, id: { in: submissionIds } },
    include: DELIVERY_INCLUDE,
    take: submissionIds.length,
  }) : [];
  const rowById = new Map((rows || []).map((row) => [clean(row.id, 180), row]));
  const assets = await loadAssets(client, agencyId, rows || []);

  const items = attemptedMediaIds.map((mediaId) => {
    if (!customIds.has(mediaId)) return { mediaId, custom: false, allow: true, code: null };
    const refs = refsByMedia.get(mediaId);
    if (!refs || refs.size !== 1) {
      return { mediaId, custom: true, allow: false, code: "CUSTOM_DELIVERY_AMBIGUOUS_MEDIA" };
    }
    const ref = [...refs.values()][0];
    const row = rowById.get(ref.submissionId);
    if (!row || (ref.orderId && clean(row.customOrderId, 180) !== ref.orderId)) {
      return { mediaId, custom: true, allow: false, code: "CUSTOM_DELIVERY_NOT_READY" };
    }
    if (!isReady(row, assets)) {
      return { mediaId, custom: true, allow: false, code: "CUSTOM_DELIVERY_NOT_READY" };
    }
    const order = row.customOrder;
    if (!order || clean(order.dialogId, 180) !== dialog) {
      return { mediaId, custom: true, allow: false, code: "CUSTOM_DELIVERY_CONTEXT_MISMATCH" };
    }
    if (!uniqueMediaIds(row.ofMediaIds).includes(mediaId)) {
      return { mediaId, custom: true, allow: false, code: "CUSTOM_DELIVERY_STALE_MEDIA" };
    }
    return { mediaId, custom: true, allow: true, code: null, customOrderId: clean(order.id, 180), submissionId: clean(row.id, 180) };
  });
  return {
    ok: true, creatorId: creator, dialogId: dialog, matched: true, items,
    customMediaIds: items.filter((item) => item.custom).map((item) => item.mediaId),
    blockedMediaIds: items.filter((item) => item.custom && !item.allow).map((item) => item.mediaId),
  };
}

async function preflightCustomManualSend({ agencyId, member, creatorId, dialogId, mediaIds, db = null } = {}) {
  const client = db || require("../prisma");
  await requireDeliveryAccess({ agencyId, member, db: client });
  const creator = clean(creatorId, 180);
  const dialog = clean(dialogId, 180);
  const rawAttempted = Array.isArray(mediaIds) ? mediaIds : [];
  const attemptedMediaIds = [];
  const seenAttempted = new Set();
  for (const raw of rawAttempted) {
    const mediaId = clean(raw, 240);
    if (!mediaId || seenAttempted.has(mediaId)) continue;
    seenAttempted.add(mediaId);
    attemptedMediaIds.push(mediaId);
  }
  if (attemptedMediaIds.length > 200) throw fail("CUSTOM_DELIVERY_MEDIA_LIMIT", "Too many media IDs for one manual send (max 200)", 413);
  if (!creator || !dialog) throw fail("CUSTOM_DELIVERY_PREFLIGHT_CONTEXT_REQUIRED", "creatorId and dialogId are required");
  if (!attemptedMediaIds.length) return { ok: true, matched: false, allow: true, code: null };
  await allowedCreatorScope({ agencyId, member, requestedCreatorId: creator, db: client });

  const provenance = await resolveAttemptedCustomMedia({
    client, agencyId, creatorId: creator, attemptedMediaIds,
  });
  const { customIds, referencesByMedia } = provenance;
  if (!customIds.size) return { ok: true, matched: false, allow: true, code: null };
  if (customIds.size !== attemptedMediaIds.length) {
    return { ok: true, matched: true, allow: false, code: "CUSTOM_DELIVERY_MIXED_MEDIA", error: "Custom content cannot be mixed with unrelated media in one manual send" };
  }
  const exactRefs = attemptedMediaIds.flatMap((mediaId) => [...(referencesByMedia.get(mediaId)?.values() || [])]);
  const orderIds = new Set(exactRefs.map((ref) => clean(ref.orderId, 180)).filter(Boolean));
  const submissionIds = new Set(exactRefs.map((ref) => clean(ref.submissionId, 180)).filter(Boolean));
  if (orderIds.size !== 1 || submissionIds.size !== 1) {
    return { ok: true, matched: true, allow: false, code: "CUSTOM_DELIVERY_AMBIGUOUS_MEDIA", error: "Selected Custom media do not resolve to one exact approved submission" };
  }

  const customOrderId = [...orderIds][0];
  const customSubmissionId = [...submissionIds][0];
  let current;
  try {
    current = await getCustomReadyDelivery({ agencyId, member, customOrderId, db: client });
  } catch (error) {
    if (error?.code === "CUSTOM_DELIVERY_UPDATING") {
      return { ok: true, matched: true, allow: false, code: error.code, error: error.message, customOrderId };
    }
    if (error?.code === "CUSTOM_DELIVERY_NOT_READY") {
      return { ok: true, matched: true, allow: false, code: "CUSTOM_DELIVERY_NOT_READY", error: "Custom is no longer ready for manual delivery", customOrderId };
    }
    throw error;
  }
  const item = current.item;
  if (String(item.creatorId) !== creator || String(item.dialogId) !== dialog || String(item.submissionId) !== customSubmissionId) {
    return { ok: true, matched: true, allow: false, code: "CUSTOM_DELIVERY_CONTEXT_MISMATCH", error: "Custom media no longer belong to this creator/dialog/current approved submission", customOrderId };
  }
  const approved = new Set([...(item.deliveredMediaIds || []), ...(item.media || []).map((media) => String(media.mediaId || "").trim())].filter(Boolean));
  if (attemptedMediaIds.some((mediaId) => !approved.has(mediaId))) {
    return { ok: true, matched: true, allow: false, code: "CUSTOM_DELIVERY_STALE_MEDIA", error: "Selected Custom media are not part of the current approved media set", customOrderId };
  }
  return { ok: true, matched: true, allow: true, code: null, item, attemptedCustomMediaIds: attemptedMediaIds };
}

module.exports = {
  attachMediaProjectionSummaries,
  listCustomReadyDeliveries,
  getCustomReadyDelivery,
  preflightCustomManualSend,
  preflightProgrammaticCustomMedia,
  classifyProgrammaticCustomMediaProvenance,
  classifyDialogComposerMediaAvailability,
  CUSTOM_DELIVERY_OVERDUE_MS,
  loadAssets,
  isReady,
  serializeDelivery,
};
