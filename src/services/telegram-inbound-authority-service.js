"use strict";
const { classifyCommitConflict } = require("./db-commit-kernel");
const { runDbTransaction } = require("./db-transaction-service");


const { decisionRevision, decisionGuard, manualSkip, automaticProjectionAllowed, appliedAutomatically } = require("./telegram-inbound-decision");
const { audit } = require("./audit-service");
const { assertTelegramInboundRuntimeLease } = require("./telegram-execution-runtime");
const { allowedCreatorScope, canAccessCreator, requireCreatorAccess } = require("../middleware/automation-permissions");
const { canUsePermission } = require("./team-access-control");
const { resolveTelegramAccountId } = require("./custom-order-reminders");
const { createCustomContentSubmissionFromInboundEvent, assignCustomContentSubmission } = require("./custom-content-submissions-service");
const { providerMessageEventId, resolveTelegramCustomThread, targetAllowedByThreadContext } = require("./custom-telegram-thread-authority-service");
const { lockAgencyPipelineLifecycle, lockCreatorPipelineLifecycle } = require("./custom-content-pipeline-authority-service");
const { assertCustomManagementCreatorAccess, lockCurrentAgencyMember } = require("./custom-management-access-authority-service");

function fail(code, message, status = 400) { return Object.assign(new Error(message), { code, status }); }
function clean(value, max = 4000) { const text = String(value == null ? "" : value).trim(); return text ? text.slice(0, max) : ""; }
function positiveInt(value, field, nullable = false) {
  if ((value === null || value === undefined || value === "") && nullable) return null;
  const n = Number(value); if (!Number.isSafeInteger(n) || n <= 0) throw fail("TELEGRAM_INBOUND_MESSAGE_ID_INVALID", `${field} must be a positive Telegram message id`); return n;
}
function sentAt(value, now) { const d = new Date(String(value || "")); if (!Number.isFinite(d.getTime())) return new Date(now); return d; }
function eventId(input) { return providerMessageEventId(input); }

async function resolveThreadContext({ agencyId, accountId, senderTelegramUserId, replyToMessageId = null, eventSentAt = null, db }) {
  return resolveTelegramCustomThread({ agencyId, accountId, senderTelegramUserId, replyToMessageId, eventSentAt, db });
}

function threadResolutionProjection(context) {
  const type = String(context?.type || "NO_ACTIVE_THREAD");
  if (type === "DIRECT_REPLY" || type === "UNIQUE_ACTIVE_THREAD") {
    return {
      creatorId: context.thread?.creatorId ? String(context.thread.creatorId) : null,
      customOrderId: context.thread?.customOrderId ? String(context.thread.customOrderId) : null,
      threadAnchorIntentId: context.thread?.anchorIntentId ? String(context.thread.anchorIntentId) : null,
      threadResolutionType: type,
      conflict: false,
    };
  }
  return { creatorId: null, customOrderId: null, threadAnchorIntentId: null, threadResolutionType: type, conflict: Boolean(context?.conflict) };
}

async function updateFreshProjection({ agencyId, creatorId, orderId, messageId, observedAt, db }) {
  if (!creatorId || !orderId) return;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const row = await db.customOrder.findFirst({ where: { id: orderId, agencyId, creatorId }, select: { id: true, telegramLastModelMessageId: true, telegramLastModelMessageAt: true, updatedAt: true } });
    if (!row) return;
    const previousAt = row.telegramLastModelMessageAt ? new Date(row.telegramLastModelMessageAt).getTime() : -1;
    const nextAt = observedAt.getTime(); const previousId = Number(row.telegramLastModelMessageId || 0);
    if (previousAt > nextAt || (previousAt === nextAt && previousId >= messageId)) return;
    const changed = await db.customOrder.updateMany({ where: { id: row.id, agencyId, updatedAt: row.updatedAt }, data: { telegramLastModelMessageId: messageId, telegramLastModelMessageAt: observedAt } });
    if (Number(changed?.count || 0) === 1) return;
  }
}



function boundedLimit(value, fallback = 50, max = 200) {
  return Math.max(1, Math.min(max, Math.floor(Number(value) || fallback)));
}
function creatorScopeWhere(scope) {
  if (scope?.broad) return {};
  const ids = Array.isArray(scope?.creatorIds) ? scope.creatorIds.map(String).filter(Boolean) : [];
  return { creatorId: { in: ids.length ? ids : ["__none__"] } };
}
async function requireInboundReviewView({ agencyId, member, db }) {
  if (!agencyId || !member?.id) throw fail("TELEGRAM_INBOUND_REVIEW_ACTOR_REQUIRED", "Agency membership is required", 403);
  if (!await canUsePermission({ member, key: "team.analytics.view", db })) throw fail("TELEGRAM_INBOUND_REVIEW_VIEW_FORBIDDEN", "team.analytics.view permission is required", 403);
}
async function requireInboundReviewWrite({ agencyId, member, db }) {
  if (!agencyId || !member?.id) throw fail("TELEGRAM_INBOUND_REVIEW_ACTOR_REQUIRED", "Agency membership is required", 403);
  if (!await canUsePermission({ member, key: "content.review_customs", db })) throw fail("TELEGRAM_INBOUND_REVIEW_FORBIDDEN", "content.review_customs permission is required", 403);
}
async function authorizeTelegramInboundException({ agencyId, member, row, write = false, db }) {
  if (write) await requireInboundReviewWrite({ agencyId, member, db });
  else await requireInboundReviewView({ agencyId, member, db });
  const scope = await allowedCreatorScope({ agencyId, member, db });
  const context = await resolveThreadContext({
    agencyId, accountId: row.accountId, senderTelegramUserId: row.senderTelegramUserId, replyToMessageId: row.replyToMessageId, eventSentAt: row.sentAt, db,
  });
  const creatorIds = Array.from(new Set((context.creatorIds || []).map(String).filter(Boolean)));
  if (scope?.broad) return { scope, context, creatorIds };
  const allowed = new Set((scope?.creatorIds || []).map(String));
  if (!creatorIds.length || creatorIds.some((id) => !allowed.has(id))) {
    throw fail("TELEGRAM_INBOUND_REVIEW_SCOPE_UNRESOLVED", "Current Telegram thread context is outside this member's creator scope", 403);
  }
  return { scope, context, creatorIds };
}
function reviewResolution(value) {
  const mode = clean(value, 60).toUpperCase();
  if (!["RETRY_AFTER_REPAIR", "ASSIGN_TO_CONTENT_ORDER", "SKIP"].includes(mode)) {
    throw fail("TELEGRAM_INBOUND_REVIEW_RESOLUTION_INVALID", "resolution must be RETRY_AFTER_REPAIR, ASSIGN_TO_CONTENT_ORDER or SKIP");
  }
  return mode;
}
function reviewReason(value) {
  const reason = clean(value, 400);
  if (!reason) throw fail("TELEGRAM_INBOUND_REVIEW_REASON_REQUIRED", "A management resolution reason is required");
  return reason;
}
function reviewCreatorSummary(row) {
  return row ? { id: String(row.id), displayName: row.displayName || null, username: row.username || null, avatarUrl: row.avatarUrl || null } : null;
}
function reviewOrderSummary(row) {
  return row ? {
    customOrderId: String(row.id), creatorId: String(row.creatorId), scenario: row.scenario || "", type: String(row.type || "CONTENT"), status: String(row.status || "PENDING"),
    dueAt: row.dueAt ? new Date(row.dueAt).toISOString() : null, createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
  } : null;
}
async function runInboundReviewTransaction(client, operation) {
  if (typeof client?.$transaction !== "function") {
    throw fail("TELEGRAM_INBOUND_REVIEW_TRANSACTION_REQUIRED", "Telegram inbound review resolution requires transactional storage", 500);
  }
  try {
    return await runDbTransaction(client, operation, { isolationLevel: "Serializable" });
  } catch (error) {
    if (classifyCommitConflict(error)) {
      throw fail("TELEGRAM_INBOUND_REVIEW_RACE", "Telegram inbound review changed concurrently; refresh the queue", 409);
    }
    throw error;
  }
}
async function loadReviewCandidateOrders({ agencyId, creatorIds, db }) {
  const ids = Array.from(new Set((creatorIds || []).map(String).filter(Boolean)));
  const byCreator = new Map();
  // REVIEW_REQUIRED is an exception queue, so correctness beats one globally-truncated query.
  // Fetch a bounded top-20 per creator with bounded concurrency; one creator with hundreds of
  // pending Customs must never starve another creator's only valid human-resolution target.
  for (let offset = 0; offset < ids.length; offset += 8) {
    const batch = ids.slice(offset, offset + 8);
    const groups = await Promise.all(batch.map(async (creatorId) => {
      const rows = await db.customOrder.findMany({
        where: { agencyId, creatorId, type: "CONTENT", status: "PENDING" },
        select: { id: true, creatorId: true, scenario: true, type: true, status: true, dueAt: true, createdAt: true },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: 20,
      });
      return [creatorId, (rows || []).map(reviewOrderSummary)];
    }));
    for (const [creatorId, rows] of groups) byCreator.set(creatorId, rows);
  }
  return byCreator;
}
async function convergeLinkedSubmissionState({ row, now = new Date(), db }) {
  if (!row?.submissionId || row.projectionState === "APPLIED" || !appliedAutomatically(row)) return row;
  await db.telegramInboundEvent.updateMany({
    where: { id: row.id, agencyId: row.agencyId, submissionId: row.submissionId, projectionState: row.projectionState, ...decisionGuard(row) },
    data: { projectionState: "APPLIED", projectionReason: "SUBMISSION_ALREADY_LINKED", projectedAt: now },
  });
  return db.telegramInboundEvent.findFirst({ where: { id: row.id, agencyId: row.agencyId } }) || row;
}

const PROJECTION_REVIEW_CODES = new Set([
  "CUSTOM_SUBMISSION_SOURCE_ACCOUNT_CONFLICT",
  "CUSTOM_SUBMISSION_SOURCE_USER_CONFLICT",
  "CUSTOM_SUBMISSION_SOURCE_FROZEN",
  "CUSTOM_SUBMISSION_INBOUND_EVENT_REUSED",
  "CUSTOM_SUBMISSION_ORDER_NOT_FOUND",
  "CUSTOM_SUBMISSION_REVISION_DISPATCH_UNCONFIRMED",
  "CUSTOM_SUBMISSION_REVISION_CAUSALITY_UNPROVEN",
  "CUSTOM_SUBMISSION_THREAD_NOT_ACTIVE",
]);

function durableProjectionResult(row, { state, submission = null, reason = null } = {}) {
  const durableState = clean(row?.projectionState, 40) || state || "PENDING";
  const durableReason = clean(row?.projectionReason, 500) || null;
  const durableSubmissionId = clean(row?.submissionId, 180);
  return {
    ok: true,
    state: durableState,
    submission: durableState === "APPLIED" ? (durableSubmissionId ? { id: durableSubmissionId } : submission) : null,
    reason: durableState === "APPLIED" ? null : (durableReason || reason || null),
  };
}

function projectionWhere(row, submissionId = null) {
  return { id: row.id, agencyId: row.agencyId, projectionState: row.projectionState, submissionId, ...decisionGuard(row) };
}

async function projectTelegramInboundEvent({ eventId: inputEventId, actorUserId = null, expectedDecisionRevision, domainWorkClaim = null, now = new Date(), db = null } = {}) {
  const client = db || require("../prisma");
  const row = await client.telegramInboundEvent.findFirst({ where: { id: clean(inputEventId, 180) } });
  if (!row) return { ok: false, state: "MISSING", submission: null, reason: "EVENT_NOT_FOUND" };
  const superseded = (current) => ({ ...durableProjectionResult(current), superseded: true, decisionRevision: decisionRevision(current) });
  if (expectedDecisionRevision !== undefined && expectedDecisionRevision !== decisionRevision(row)) return superseded(row);
  if (domainWorkClaim) {
    // Read the decision first. RETRY publishes a newer DomainWorkItem revision in
    // the same commit. A claim acquired before that commit cannot borrow the new
    // decision even if its first event read is delayed until after RETRY.
    const claim = await client.domainWorkItem.findFirst({
      where: { id: domainWorkClaim.id, agencyId: row.agencyId, objectId: row.id, state: "CLAIMED",
        ownerToken: domainWorkClaim.ownerToken, claimFence: domainWorkClaim.claimFence,
        activeGeneration: domainWorkClaim.activeGeneration,
        claimedRevision: domainWorkClaim.claimedRevision, requestedRevision: domainWorkClaim.claimedRevision },
      select: { id: true },
    });
    if (!claim) return superseded(row);
  }
  if (row.submissionId) {
    return durableProjectionResult(await convergeLinkedSubmissionState({ row, now, db: client }));
  }
  if (!automaticProjectionAllowed(row)) return superseded(row);

  const attempts = Number(row.projectionAttempts || 0) + 1;
  const fresh = async (db) => await db.telegramInboundEvent.findFirst({ where: { id: row.id, agencyId: row.agencyId } }) || row;
  async function finish(state, reason, extra = {}, db = client, submissionId = null) {
    const changed = await db.telegramInboundEvent.updateMany({
      where: projectionWhere(row, submissionId),
      data: { ...extra, projectionState: state, projectionReason: clean(reason, 500) || null,
        projectionAttempts: attempts, projectedAt: ["PENDING","FAILED_RETRYABLE"].includes(state) ? null : now },
    });
    if (changed.count !== 1 && db !== client) {
      throw fail("TELEGRAM_INBOUND_PROJECTION_RACE", "Inbound decision changed before commit", 409);
    }
    const current = await fresh(db);
    return changed.count === 1 ? durableProjectionResult(current) : superseded(current);
  }

  try {
    const context = await resolveThreadContext({
      agencyId: row.agencyId, accountId: row.accountId, senderTelegramUserId: row.senderTelegramUserId,
      replyToMessageId: row.replyToMessageId, eventSentAt: row.sentAt, db: client,
    });
    const resolved = threadResolutionProjection(context);
    if (!resolved.creatorId || !resolved.customOrderId) {
      // Preserve legacy orphan pointers for review instead of dropping evidence.
      if (row.creatorId || row.customOrderId) {
        const [creatorExists, orderExists] = await Promise.all([
          row.creatorId && client.creatorAccount?.findFirst
            ? client.creatorAccount.findFirst({ where: { id: String(row.creatorId), agencyId: row.agencyId }, select: { id: true } })
            : null,
          row.customOrderId && client.customOrder?.findFirst
            ? client.customOrder.findFirst({ where: { id: String(row.customOrderId), agencyId: row.agencyId }, select: { id: true } })
            : null,
        ]);
        if ((row.creatorId && !creatorExists) || (row.customOrderId && !orderExists)) {
          return await finish("REVIEW_REQUIRED", "LEGACY_ORPHAN_BUSINESS_CONTEXT");
        }
      }
      const pointers = { creatorId: null, customOrderId: null, threadResolutionType: resolved.threadResolutionType, threadAnchorIntentId: null };
      if (row.hasMedia !== true) return await finish("SKIPPED", "NO_MEDIA", pointers);
      // Missing proof can still arrive later through the receipt workset.
      if (["NO_ACTIVE_THREAD", "DIRECT_REPLY_UNRESOLVED"].includes(resolved.threadResolutionType)) {
        return await finish("PENDING", "CREATOR_UNRESOLVED", pointers);
      }
      const reason = {
        AMBIGUOUS_ACTIVE_THREADS: "ACTIVE_THREAD_AMBIGUOUS",
        DIRECT_REPLY_CONFLICT: "DIRECT_REPLY_IDENTITY_CONFLICT",
        DIRECT_REPLY_RECIPIENT_CONFLICT: "DIRECT_REPLY_RECIPIENT_CONFLICT",
      }[resolved.threadResolutionType] || "THREAD_UNRESOLVED";
      return await finish("REVIEW_REQUIRED", reason, pointers);
    }

    // Lock in lifecycle order and take the event CAS before mutating the
    // order or album. A failed attach rolls back the whole business operation.
    return await runDbTransaction(client, async (tx) => {
      if (row.hasMedia === true) {
        await lockAgencyPipelineLifecycle({ db: tx, agencyId: row.agencyId });
        await lockCreatorPipelineLifecycle({ db: tx, agencyId: row.agencyId, creatorId: resolved.creatorId });
      }
      const reserved = await tx.telegramInboundEvent.updateMany({
        where: projectionWhere(row),
        data: {
          creatorId: resolved.creatorId, customOrderId: resolved.customOrderId, threadResolutionType: resolved.threadResolutionType,
          threadAnchorIntentId: resolved.threadAnchorIntentId || null,
          resolutionAuthority: resolved.threadResolutionType === "DIRECT_REPLY" ? "PROVIDER_DIRECT_REPLY" : "PROVIDER_ACTIVE_THREAD",
        },
      });
      if (reserved.count !== 1) return superseded(await fresh(tx));
      await updateFreshProjection({ agencyId: row.agencyId, creatorId: resolved.creatorId, orderId: resolved.customOrderId,
        messageId: Number(row.messageId), observedAt: new Date(row.sentAt), db: tx });
      if (row.hasMedia !== true) return finish("SKIPPED", "NO_MEDIA", {}, tx);
      const projected = await createCustomContentSubmissionFromInboundEvent({
        eventId: row.id, expectedDecisionRevision: decisionRevision(row), actorUserId, now, db: tx,
      });
      const submissionId = projected.submission?.id;
      if (!submissionId) return finish("SKIPPED", projected.reason || "NO_SUBMISSION_REQUIRED", {}, tx);
      return finish("APPLIED", null, {}, tx, submissionId);
    });
  } catch (error) {
    const code = clean(error?.code || error?.message, 180) || "INBOUND_PROJECTION_FAILED";
    // Only after the failed transaction rolled back. Use the original CAS,
    // including on errors from stale work.
    if (code === "CUSTOM_SUBMISSION_ORDER_TYPE_INVALID") return finish("SKIPPED", "NON_CONTENT_ORDER");
    if (PROJECTION_REVIEW_CODES.has(code)) return finish("REVIEW_REQUIRED", code);
    return finish("FAILED_RETRYABLE", code);
  }
}

async function listTelegramInboundReviewQueue({ agencyId, member, limit = 50, cursor = null, now = new Date(), db = null } = {}) {
  const client = db || require("../prisma");
  await requireInboundReviewView({ agencyId, member, db: client });
  const take = boundedLimit(limit);
  const startCursor = clean(cursor, 180);
  const maxScan = Math.max(200, Math.min(2_000, take * 10));
  let scanCursor = startCursor || null;
  let scannedRows = 0;
  let sourceExhausted = false;
  const visible = [];

  // R9/A44 sibling contract: authorization is necessarily a post-filter, but it
  // cannot turn a visible limit into an unbounded agency scan.  The cursor moves
  // over every inspected provider row, and incomplete work is returned honestly.
  while (visible.length <= take && scannedRows < maxScan && !sourceExhausted) {
    const remaining = maxScan - scannedRows;
    const pageTake = Math.min(Math.max(200, take * 2), remaining);
    const rows = await client.telegramInboundEvent.findMany({
      where: { agencyId, projectionState: "REVIEW_REQUIRED" },
      orderBy: [{ projectedAt: "asc" }, { observedAt: "asc" }, { id: "asc" }],
      ...(scanCursor ? { cursor: { id: scanCursor }, skip: 1 } : {}),
      take: pageTake,
    });
    if (!rows?.length) { sourceExhausted = true; break; }
    scannedRows += rows.length;
    for (const row of rows) {
      scanCursor = String(row.id);
      try {
        const auth = await authorizeTelegramInboundException({ agencyId, member, row, write: false, db: client });
        visible.push({ row, auth });
        if (visible.length > take) break;
      } catch (error) {
        if (Number(error?.status) === 403) continue;
        throw error;
      }
    }
    if (visible.length > take) break;
    if (rows.length < pageTake) sourceExhausted = true;
  }

  const visibleOverflow = visible.length > take;
  const selected = visible.slice(0, take);
  const scanComplete = sourceExhausted && !visibleOverflow;
  const hasMore = visibleOverflow || !scanComplete;
  // If one extra visible row was inspected, resume after the last returned row so
  // the extra remains reachable. Otherwise every inspected row is either returned
  // or proven inaccessible, so the scan cursor is a lossless continuation.
  const nextCursor = !hasMore ? null
    : visibleOverflow && selected.length ? String(selected[selected.length - 1].row.id)
      : scanCursor;
  const creatorIds = Array.from(new Set(selected.flatMap(({ auth }) => auth.creatorIds || [])));
  const creators = creatorIds.length && client.creatorAccount?.findMany
    ? await client.creatorAccount.findMany({ where: { agencyId, id: { in: creatorIds } }, select: { id: true, displayName: true, username: true, avatarUrl: true, deletedAt: true } })
    : [];
  const creatorById = new Map((creators || []).map((row) => [String(row.id), row]));
  const candidatesByCreator = creatorIds.length && client.customOrder?.findMany
    ? await loadReviewCandidateOrders({ agencyId, creatorIds, db: client })
    : new Map();
  const canResolve = await canUsePermission({ member, key: "content.review_customs", db: client });

  const items = selected.map(({ row, auth }) => {
    const context = auth.context || { type: "NO_ACTIVE_THREAD", threads: [] };
    const candidateOrders = [];
    const seen = new Set();
    for (const creatorId of auth.creatorIds || []) {
      for (const order of candidatesByCreator.get(String(creatorId)) || []) {
        if (seen.has(order.customOrderId)) continue;
        if (context.type !== "NO_ACTIVE_THREAD" && !targetAllowedByThreadContext(context, { id: order.customOrderId })) continue;
        seen.add(order.customOrderId); candidateOrders.push(order);
      }
    }
    const threadCreatorId = context.thread?.creatorId || (auth.creatorIds.length === 1 ? auth.creatorIds[0] : null);
    return {
      decisionRevision: decisionRevision(row), manualDecision: row.manualDecision || null,
      eventId: String(row.id), accountId: String(row.accountId), senderTelegramUserId: String(row.senderTelegramUserId),
      messageId: String(row.messageId), replyToMessageId: row.replyToMessageId == null ? null : String(row.replyToMessageId), groupedId: row.groupedId || null,
      hasMedia: row.hasMedia === true, text: row.text || null, sentAt: new Date(row.sentAt).toISOString(), observedAt: new Date(row.observedAt).toISOString(),
      projectionReason: row.projectionReason || null, projectionAttempts: Number(row.projectionAttempts || 0), projectedAt: row.projectedAt ? new Date(row.projectedAt).toISOString() : null,
      creatorId: threadCreatorId || null, creator: threadCreatorId ? reviewCreatorSummary(creatorById.get(String(threadCreatorId))) : null,
      customOrderId: context.thread?.customOrderId || null,
      customOrder: context.thread?.customOrderId ? reviewOrderSummary({ id: context.thread.customOrderId, creatorId: context.thread.creatorId, type: context.thread.customOrderType, status: context.thread.customOrderStatus }) : null,
      threadContext: {
        type: String(context.type || "NO_ACTIVE_THREAD"),
        creatorIds: auth.creatorIds || [],
        customOrderIds: Array.isArray(context.customOrderIds) ? context.customOrderIds.map(String) : [],
        threads: (context.threads || []).map((thread) => ({
          anchorIntentId: thread.anchorIntentId || null, creatorId: thread.creatorId, customOrderId: thread.customOrderId,
          customOrderType: thread.customOrderType || null, customOrderStatus: thread.customOrderStatus || null,
          confirmationAuthority: thread.confirmationAuthority || null,
        })),
      },
      candidateOrders,
    };
  });
  return { ok: true, items, count: selected.length, nextCursor, hasMore, canResolve: canResolve === true, serverNow: now.toISOString(), scannedRows, scanBudget: maxScan, scanComplete };
}

async function searchTelegramInboundReviewCandidates({ agencyId, member, eventId: inputEventId, query = "", limit = 30, db = null } = {}) {
  const client = db || require("../prisma");
  await requireInboundReviewView({ agencyId, member, db: client });
  const eventId = clean(inputEventId, 180);
  if (!eventId) throw fail("TELEGRAM_INBOUND_REVIEW_EVENT_REQUIRED", "eventId is required");
  const row = await client.telegramInboundEvent.findFirst({ where: { id: eventId, agencyId } });
  if (!row) throw fail("TELEGRAM_INBOUND_REVIEW_NOT_FOUND", "Telegram inbound review event was not found", 404);
  if (row.submissionId) {
    const creatorId = await requireLinkedCreatorAccess({ agencyId, member, row, db: client });
    if (manualSkip(row)) throw fail("TELEGRAM_INBOUND_REVIEW_LINK_CONFLICT", "Inbound decision conflicts with its historical link", 409);
    return { ok: true, eventId, creatorId, items: [], state: "APPLIED" };
  }
  if (String(row.projectionState) !== "REVIEW_REQUIRED") throw fail("TELEGRAM_INBOUND_REVIEW_STATE_CONFLICT", "Telegram inbound event is no longer awaiting management review", 409);

  const auth = await authorizeTelegramInboundException({ agencyId, member, row, write: false, db: client });
  const context = auth.context;
  const rawQuery = clean(query, 200);
  const normalizedQuery = rawQuery.replace(/^#+/, "").trim();
  const take = Math.max(1, Math.min(50, Math.floor(Number(limit) || 30)));
  const proofType = String(context.type || "NO_ACTIVE_THREAD");
  const exactThreadProof = ["DIRECT_REPLY", "UNIQUE_ACTIVE_THREAD", "AMBIGUOUS_ACTIVE_THREADS"].includes(proofType);
  const explicitUnprovenOverride = ["NO_ACTIVE_THREAD", "DIRECT_REPLY_UNRESOLVED"].includes(proofType) && auth.scope?.broad;
  // Candidate search is a read-model, but LIMIT must still follow eligibility. For proven
  // threads, constrain SQL to the exact provider-proven Custom ids before the presentation
  // window. For broad manual override states, keep the intentionally unproven agency search.
  // Other conflict states have no safe candidate surface and remain fail-closed.
  if (!exactThreadProof && !explicitUnprovenOverride) {
    return {
      ok: true, eventId, creatorId: context.thread?.creatorId || null, items: [], state: "REVIEW_REQUIRED", proofState: proofType,
      threadContext: { type: proofType, creatorIds: auth.creatorIds, customOrderIds: context.customOrderIds || [] },
    };
  }
  const where = { agencyId, type: "CONTENT", status: "PENDING" };
  if (exactThreadProof) {
    const exactOrderIds = Array.from(new Set((context.customOrderIds || []).map(String).filter(Boolean)));
    if (!exactOrderIds.length) {
      return {
        ok: true, eventId, creatorId: context.thread?.creatorId || null, items: [], state: "REVIEW_REQUIRED", proofState: proofType,
        threadContext: { type: proofType, creatorIds: auth.creatorIds, customOrderIds: [] },
      };
    }
    where.id = { in: exactOrderIds };
  } else if (auth.creatorIds.length) {
    where.creatorId = { in: auth.creatorIds };
  }
  if (normalizedQuery) {
    where.OR = [
      { id: normalizedQuery },
      { scenario: { contains: normalizedQuery, mode: "insensitive" } },
    ];
  }
  const rows = await client.customOrder.findMany({
    where,
    select: { id: true, creatorId: true, scenario: true, type: true, status: true, dueAt: true, createdAt: true },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }], take,
  });
  const filtered = rows || [];
  return {
    ok: true,
    eventId,
    creatorId: context.thread?.creatorId || (auth.creatorIds.length === 1 ? auth.creatorIds[0] : null),
    items: filtered.map(reviewOrderSummary),
    state: "REVIEW_REQUIRED",
    proofState: context.type,
    threadContext: { type: context.type, creatorIds: auth.creatorIds, customOrderIds: context.customOrderIds || [] },
  };
}

async function requireLinkedCreatorAccess({ agencyId, member, row, db }) {
  // The thread may have moved or closed. Authorize the durable owner, never
  // infer access to a linked submission from the current Telegram thread.
  const submission = await db.customContentSubmission.findFirst({
    where: { id: row.submissionId, agencyId }, select: { creatorId: true },
  });
  if (!submission?.creatorId || (row.creatorId && row.creatorId !== submission.creatorId)) {
    throw fail("TELEGRAM_INBOUND_REVIEW_LINK_CONFLICT", "Telegram review target is unavailable", 409);
  }
  await requireCreatorAccess({ agencyId, member, creatorId: submission.creatorId, db });
  return submission.creatorId;
}

async function authorizedLinkedReview({ agencyId, currentMember, row, now, db }) {
  await requireInboundReviewWrite({ agencyId, member: currentMember, db });
  await requireLinkedCreatorAccess({ agencyId, member: currentMember, row, db });
  const linked = await convergeLinkedSubmissionState({ row, now, db });
  if (manualSkip(linked) || linked?.submissionId !== row.submissionId || linked.projectionState !== "APPLIED") {
    throw fail("TELEGRAM_INBOUND_REVIEW_RACE", "Telegram inbound review changed concurrently; refresh the queue", 409);
  }
  return linked;
}

async function resolveTelegramInboundReview({ agencyId, member, eventId: inputEventId, resolution, reason, customOrderId = null, expectedDecisionRevision = 0, now = new Date(), db = null } = {}) {
  const client = db || require("../prisma");
  await requireInboundReviewWrite({ agencyId, member, db: client });
  const eventId = clean(inputEventId, 180);
  if (!eventId) throw fail("TELEGRAM_INBOUND_REVIEW_EVENT_REQUIRED", "eventId is required");
  const mode = reviewResolution(resolution);
  const justification = reviewReason(reason);
  // Legacy senders without a revision may decide only an untouched event.
  // A repeated read of an already committed link is authorized separately.
  if (!Number.isSafeInteger(expectedDecisionRevision) || expectedDecisionRevision < 0) {
    throw fail("TELEGRAM_INBOUND_REVIEW_REVISION_INVALID", "A non-negative decision revision is required");
  }
  function requireCurrentReview(current) {
    if (decisionRevision(current) !== expectedDecisionRevision || manualSkip(current)) {
      throw fail("TELEGRAM_INBOUND_REVIEW_RACE", "Telegram inbound decision changed; refresh the queue", 409);
    }
  }
  function decisionFields(currentMember) {
    return {
      decisionRevision: expectedDecisionRevision + 1, manualDecision: mode, manualDecisionReason: justification,
      manualDecisionByMemberId: currentMember.id, manualDecisionAt: now,
    };
  }
  function linkedResult(current) {
    const automatic = appliedAutomatically(current);
    if (!automatic && (mode !== "ASSIGN_TO_CONTENT_ORDER" || current.manualDecision !== mode ||
      current.customOrderId !== customOrderId || current.manualDecisionByMemberId !== member.id ||
      current.manualDecisionReason !== justification || decisionRevision(current) !== expectedDecisionRevision + 1)) {
      throw fail("TELEGRAM_INBOUND_REVIEW_RACE", "A different manual decision was already applied; refresh the queue", 409);
    }
    return { ok: true, idempotent: true, state: "APPLIED", eventId, submissionId: current.submissionId,
      projectionReason: current.projectionReason || null, alreadyAppliedAutomatically: automatic,
      manualDecision: current.manualDecision || null, decisionRevision: decisionRevision(current) };
  }
  let row = await client.telegramInboundEvent.findFirst({ where: { id: eventId, agencyId } });
  if (!row) throw fail("TELEGRAM_INBOUND_REVIEW_NOT_FOUND", "Telegram inbound review event was not found", 404);
  const readLinked = (submissionId) => runInboundReviewTransaction(client, async (tx) => {
    const currentMember = await lockCurrentAgencyMember({ agencyId, actorMember: member, db: tx });
    const current = await tx.telegramInboundEvent.findFirst({ where: { id: eventId, agencyId, submissionId } });
    if (!current) throw fail("TELEGRAM_INBOUND_REVIEW_RACE", "Telegram inbound review changed concurrently; refresh the queue", 409);
    return authorizedLinkedReview({ agencyId, currentMember, row: current, now, db: tx });
  });
  if (row.submissionId) {
    row = await readLinked(row.submissionId);
    return linkedResult(row);
  }
  if (String(row.projectionState) !== "REVIEW_REQUIRED") throw fail("TELEGRAM_INBOUND_REVIEW_STATE_CONFLICT", "Telegram inbound event is no longer awaiting management review", 409);
  await authorizeTelegramInboundException({ agencyId, member, row, write: true, db: client });
  requireCurrentReview(row);

  const committed = { manualDecision: mode, decisionRevision: expectedDecisionRevision + 1, alreadyAppliedAutomatically: false };
  const commitHumanReviewState = async ({ data, action }) => {
    const previousReason = row.projectionReason || null;
    const commit = async (tx) => {
      const currentMember = await lockCurrentAgencyMember({ agencyId, actorMember: member, db: tx });
      const freshStart = await tx.telegramInboundEvent.findFirst({ where: { id: row.id, agencyId } });
      if (!freshStart) throw fail("TELEGRAM_INBOUND_REVIEW_NOT_FOUND", "Telegram inbound review event was not found", 404);
      if (freshStart.submissionId) return { linked: true, row: await authorizedLinkedReview({ agencyId, currentMember, row: freshStart, now, db: tx }) };
      if (String(freshStart.projectionState) !== "REVIEW_REQUIRED") throw fail("TELEGRAM_INBOUND_REVIEW_RACE", "Telegram inbound review changed concurrently; refresh the queue", 409);
      await authorizeTelegramInboundException({ agencyId, member: currentMember, row: freshStart, write: true, db: tx });
      requireCurrentReview(freshStart);
      const where = { id: freshStart.id, agencyId, projectionState: "REVIEW_REQUIRED", submissionId: null, ...decisionGuard(freshStart) };
      const changed = await tx.telegramInboundEvent.updateMany({ where, data: { ...data, ...decisionFields(currentMember) } });
      if (Number(changed?.count || 0) !== 1) {
        const raced = await tx.telegramInboundEvent.findFirst({ where: { id: freshStart.id, agencyId } });
        if (raced?.submissionId) return { linked: true, row: await authorizedLinkedReview({ agencyId, currentMember, row: raced, now, db: tx }) };
        throw fail("TELEGRAM_INBOUND_REVIEW_RACE", "Telegram inbound review changed concurrently; refresh the queue", 409);
      }
      const fresh = await tx.telegramInboundEvent.findFirst({ where: { id: freshStart.id, agencyId } });
      await audit({
        agencyId, actorUserId: member.userId || null, action, targetType: "TelegramInboundEvent", targetId: eventId,
        metadata: { creatorId: fresh?.creatorId || null, customOrderId: fresh?.customOrderId || null, previousReason, reason: justification, decisionRevision: decisionRevision(fresh) }, db: tx, required: true,
      });
      return { linked: false, row: fresh };
    };
    try {
      return await runInboundReviewTransaction(client, commit);
    } catch (error) {
      if (error.code !== "TELEGRAM_INBOUND_REVIEW_RACE") throw error;
      // PostgreSQL may abort the losing serializable transaction instead of
      // returning a zero-row CAS. Read the winner in a fresh transaction with
      // current permissions, without retrying the operator's mutation.
      const winner = await client.telegramInboundEvent.findFirst({ where: { id: eventId, agencyId }, select: { submissionId: true } });
      if (!winner?.submissionId) throw error;
      return { linked: true, row: await readLinked(winner.submissionId) };
    }
  };

  if (mode === "SKIP") {
    const changed = await commitHumanReviewState({
      data: { projectionState: "SKIPPED", projectionReason: `MANUAL_SKIP:${justification}`.slice(0, 500), projectedAt: now, resolutionAuthority: "MANUAL_REVIEW_OVERRIDE" },
      action: "custom_order.telegram_inbound_review_skip",
    });
    row = changed.row;
    if (changed.linked) return linkedResult(row);
    return { ok: true, ...committed, idempotent: false, state: "SKIPPED", eventId, submissionId: null, projectionReason: row?.projectionReason || null };
  }

  if (mode === "RETRY_AFTER_REPAIR") {
    const changed = await commitHumanReviewState({
      data: { projectionState: "PENDING", projectionReason: null, projectedAt: null },
      action: "custom_order.telegram_inbound_review_retry",
    });
    row = changed.row;
    if (changed.linked) return linkedResult(row);
    // A transactional trigger already published this RETRY generation. The
    // synchronous projection is only an accelerator and cannot adopt a newer command.
    const result = await projectTelegramInboundEvent({ eventId, expectedDecisionRevision: committed.decisionRevision, actorUserId: member.userId || null, now, db: client });
    if (result.superseded && result.decisionRevision !== committed.decisionRevision) {
      throw fail("TELEGRAM_INBOUND_REVIEW_RACE", "A newer decision superseded this retry; refresh the queue", 409);
    }
    if (result.submission?.id) await readLinked(result.submission.id);
    return { ok: true, ...committed, idempotent: false, state: result.state, eventId, submissionId: result.submission?.id || null, projectionReason: result.reason || null };
  }

  const targetId = clean(customOrderId, 180);
  if (!targetId) throw fail("TELEGRAM_INBOUND_REVIEW_ORDER_REQUIRED", "customOrderId is required for ASSIGN_TO_CONTENT_ORDER");
  const assign = async (tx) => {
    const fresh = await tx.telegramInboundEvent.findFirst({ where: { id: eventId, agencyId } });
    if (!fresh || String(fresh.projectionState) !== "REVIEW_REQUIRED" || fresh.submissionId) throw fail("TELEGRAM_INBOUND_REVIEW_RACE", "Telegram inbound review changed concurrently; refresh the queue", 409);
    const target = await tx.customOrder.findFirst({ where: { id: targetId, agencyId } });
    if (!target) throw fail("TELEGRAM_INBOUND_REVIEW_ORDER_NOT_FOUND", "Target CustomOrder was not found", 404);
    if (String(target.type || "") !== "CONTENT" || String(target.status || "") !== "PENDING") throw fail("TELEGRAM_INBOUND_REVIEW_ORDER_INVALID", "Target must be a pending CONTENT CustomOrder", 409);

    // ASSIGN_TO_CONTENT_ORDER is a Creator-scoped human mutation. Own the same
    // total prefix as every other Customs management command before the actor row:
    //   Agency lifecycle -> target Creator FOR UPDATE -> live User/Member/scope.
    // The old order locked Member first and later re-entered assignment code that
    // locked Creator, which could deadlock against Creator retirement
    // (Creator FOR UPDATE -> affected Member FOR UPDATE).
    const access = await assertCustomManagementCreatorAccess({
      agencyId, actorMember: member, creatorId: target.creatorId, permissionKey: "content.review_customs", db: tx,
    });
    const currentMember = access.member;
    const auth = await authorizeTelegramInboundException({ agencyId, member: currentMember, row: fresh, write: true, db: tx });

    const context = auth.context;
    const explicitUnprovenOverride = ["NO_ACTIVE_THREAD", "DIRECT_REPLY_UNRESOLVED"].includes(String(context.type || "")) && auth.scope?.broad;
    if (!explicitUnprovenOverride && !targetAllowedByThreadContext(context, target)) {
      throw fail("TELEGRAM_INBOUND_REVIEW_THREAD_CONFLICT", "Target CustomOrder is not a current candidate of this Telegram thread context", 409);
    }

    requireCurrentReview(fresh);
    const matchedThread = (context.threads || []).find((thread) => String(thread.customOrderId) === targetId) || null;
    const prepared = await tx.telegramInboundEvent.updateMany({
      where: { id: eventId, agencyId, projectionState: "REVIEW_REQUIRED", submissionId: null, ...decisionGuard(fresh) },
      data: {
        ...decisionFields(currentMember), creatorId: String(target.creatorId), customOrderId: null,
        threadResolutionType: explicitUnprovenOverride ? "MANUAL_OVERRIDE" : String(context.type || "MANUAL_OVERRIDE"),
        threadAnchorIntentId: matchedThread?.anchorIntentId || null,
        resolutionAuthority: "MANUAL_REVIEW_OVERRIDE", projectionReason: "MANUAL_ASSIGN_PREPARED", projectedAt: null,
      },
    });
    if (Number(prepared?.count || 0) !== 1) throw fail("TELEGRAM_INBOUND_REVIEW_RACE", "Telegram inbound review changed while preparing assignment", 409);
    const projected = await createCustomContentSubmissionFromInboundEvent({ eventId, expectedDecisionRevision: committed.decisionRevision, manualAssignment: true, actorUserId: member.userId || null, now, db: tx });
    if (!projected?.submission?.id) throw fail("TELEGRAM_INBOUND_REVIEW_SUBMISSION_REQUIRED", "The inbound event could not be materialized into a Custom submission", 409);
    const assigned = await assignCustomContentSubmission({ agencyId, member: currentMember, submissionId: projected.submission.id, customOrderId: targetId, now, db: tx });
    const finalSubmissionId = assigned?.submission?.id || projected.submission.id;
    const completed = await tx.telegramInboundEvent.updateMany({
      where: { id: eventId, agencyId, projectionState: "REVIEW_REQUIRED", submissionId: finalSubmissionId, ...decisionGuard(committed) },
      data: { creatorId: String(target.creatorId), customOrderId: targetId, projectionState: "APPLIED", projectionReason: `MANUAL_ASSIGN:${justification}`.slice(0, 500), projectedAt: now, resolutionAuthority: "MANUAL_REVIEW_OVERRIDE" },
    });
    if (Number(completed?.count || 0) !== 1) throw fail("TELEGRAM_INBOUND_REVIEW_RACE", "Telegram inbound review changed while finalizing assignment", 409);
    await audit({
      agencyId, actorUserId: member.userId || null, action: "custom_order.telegram_inbound_review_assign", targetType: "TelegramInboundEvent", targetId: eventId,
      metadata: { decisionRevision: committed.decisionRevision, creatorId: String(target.creatorId), customOrderId: targetId, submissionId: finalSubmissionId, previousReason: fresh.projectionReason || null, reason: justification, threadResolutionType: context.type, manualOverride: explicitUnprovenOverride }, db: tx, required: true,
    });
    return { submissionId: finalSubmissionId };
  };
  const assigned = await runInboundReviewTransaction(client, assign);
  return { ok: true, ...committed, idempotent: false, state: "APPLIED", eventId, submissionId: assigned.submissionId, projectionReason: `MANUAL_ASSIGN:${justification}`.slice(0, 500) };
}

async function retryPendingInboundProjections({ agencyId, accountId = null, actorUserId = null, now = new Date(), limit = 50, db = null } = {}) {
  const client = db || require("../prisma");
  const take = Math.max(1, Math.min(500, Math.floor(Number(limit) || 50)));
  const scope = { ...(agencyId ? { agencyId } : {}), ...(accountId ? { accountId: clean(accountId, 180) } : {}) };

  // Never rewrite a historical contradiction with a manual SKIP. Exclude it
  // before LIMIT so it cannot starve unrelated work.
  const linkedRows = await client.telegramInboundEvent.findMany({
    where: { ...scope, submissionId: { not: null }, projectionState: { in: ["PENDING", "FAILED_RETRYABLE", "REVIEW_REQUIRED"] } },
    orderBy: [{ observedAt: "asc" }, { id: "asc" }], take,
  });
  let applied = 0; let skipped = 0; let pending = 0; let reviewRequired = 0;
  for (const linked of linkedRows) {
    const fresh = await convergeLinkedSubmissionState({ row: linked, now, db: client });
    if (String(fresh?.projectionState) === "APPLIED") applied += 1;
  }

  const remaining = Math.max(0, take - linkedRows.length);
  const rows = remaining > 0 ? await client.telegramInboundEvent.findMany({
    where: {
      ...scope,
      submissionId: null,
      OR: [
        { projectionState: "FAILED_RETRYABLE" },
        // PENDING + no reason is the crash window between durable ACK and the first projector.
        // CREATOR_UNRESOLVED is event-driven by a later provider receipt and must not hot-loop.
        { projectionState: "PENDING", projectionReason: null },
      ],
    },
    // Fair retry scheduling: FAILED_RETRYABLE updates its row on every attempt, so
    // updatedAt moves a persistently failing observation behind untouched work. This
    // prevents the oldest poisoned batch from monopolizing every recurring sweep while
    // keeping crash-window PENDING rows (never attempted) naturally oldest.
    orderBy: [{ updatedAt: "asc" }, { observedAt: "asc" }, { id: "asc" }], take: remaining,
  }) : [];
  for (const row of rows) {
    const result = await projectTelegramInboundEvent({ eventId: row.id, expectedDecisionRevision: decisionRevision(row), actorUserId, now, db: client });
    if (result.state === "APPLIED") applied += 1;
    else if (result.state === "SKIPPED") skipped += 1;
    else if (result.state === "REVIEW_REQUIRED") reviewRequired += 1;
    else pending += 1;
  }
  return { ok: true, scanned: linkedRows.length + rows.length, convergedLinked: linkedRows.length, applied, skipped, pending, reviewRequired };
}

async function reconcilePendingInboundForConfirmedDelivery({ agencyId, accountId, senderTelegramUserId = null, replyToMessageId = null, actorUserId = null, now = new Date(), limit = 200, cursor = null, db = null } = {}) {
  const client = db || require("../prisma");
  const normalizedAccountId = clean(accountId, 180);
  const sender = clean(senderTelegramUserId, 40);
  const replyId = positiveInt(replyToMessageId, "replyToMessageId", true);
  if (!agencyId || !normalizedAccountId || (!/^\d{1,20}$/.test(sender) && !replyId)) {
    return { ok: true, reconciled: 0, submissions: 0, scanned: 0, nextCursor: null, hasMore: false, scanComplete: true };
  }
  const candidateOr = [];
  if (/^\d{1,20}$/.test(sender)) candidateOr.push({ senderTelegramUserId: sender });
  if (replyId) candidateOr.push({ replyToMessageId: replyId });
  const pageSize = Math.max(1, Math.min(500, Math.floor(Number(limit) || 200)));
  const afterId = clean(cursor, 180);
  const where = {
    agencyId,
    accountId: normalizedAccountId,
    submissionId: null,
    projectionState: { in: ["PENDING", "FAILED_RETRYABLE"] },
    ...(candidateOr.length === 1 ? candidateOr[0] : { OR: candidateOr }),
    ...(afterId ? { id: { gt: afterId } } : {}),
  };
  // One bounded keyset page only. Durable DomainWork owns continuation; a provider receipt
  // must never synchronously walk an arbitrary tenant history before ACKing the external fact.
  const discovered = await client.telegramInboundEvent.findMany({ where, orderBy: [{ id: "asc" }], take: pageSize + 1 });
  const hasMore = Number(discovered?.length || 0) > pageSize;
  const rows = (discovered || []).slice(0, pageSize);
  let reconciled = 0; let submissions = 0; let scanned = 0;
  const creatorIds = new Set();
  for (const row of rows) {
    scanned += 1;
    const result = await projectTelegramInboundEvent({ eventId: row.id, expectedDecisionRevision: decisionRevision(row), actorUserId, now, db: client });
    if (result.superseded) continue;
    const fresh = await client.telegramInboundEvent.findFirst({ where: { id: row.id, agencyId } });
    if (fresh?.creatorId) creatorIds.add(String(fresh.creatorId));
    if (result?.submission) submissions += 1;
    if (!["PENDING", "FAILED_RETRYABLE"].includes(String(result?.state))) reconciled += 1;
  }
  const nextCursor = hasMore && rows.length ? String(rows[rows.length - 1].id) : null;
  if (reconciled > 0) await audit({
    agencyId, actorUserId, action: "custom_order.telegram_inbound_reconcile_after_delivery_receipt", targetType: "TelegramDeliveryReceipt",
    targetId: `${normalizedAccountId}:${sender || replyId || "unknown"}`,
    metadata: { creatorIds: Array.from(creatorIds), reconciled, submissions, scanned, replyToMessageId: replyId, scanComplete: !hasMore }, db: client,
  });
  return {
    ok: true,
    creatorId: creatorIds.size === 1 ? Array.from(creatorIds)[0] : null,
    reconciled,
    submissions,
    scanned,
    nextCursor,
    hasMore,
    scanComplete: !hasMore,
  };
}

async function reconcilePendingInboundForRecipient({ agencyId, accountId, senderTelegramUserId, actorUserId = null, now = new Date(), limit = 200, cursor = null, db = null } = {}) {
  return reconcilePendingInboundForConfirmedDelivery({ agencyId, accountId, senderTelegramUserId, actorUserId, now, limit, cursor, db });
}

async function ingestTelegramInboundEvent({ agencyId, member, accountId, deviceId, claimToken, handoffVersion = 0, senderTelegramUserId, messageId, replyToMessageId = null, groupedId = null, hasMedia = false, text = null, sentAt: sentAtInput = null, now = new Date(), db = null } = {}) {
  const client = db || require("../prisma"); const normalizedAccountId = clean(accountId, 180); const sender = clean(senderTelegramUserId, 40);
  if (!normalizedAccountId || !/^\d{1,20}$/.test(sender)) throw fail("TELEGRAM_INBOUND_SCOPE_INVALID", "Telegram account and sender identity are required");
  const inboundMessageId = positiveInt(messageId, "messageId"); const replyId = positiveInt(replyToMessageId, "replyToMessageId", true); const observedAt = sentAt(sentAtInput, now);
  await assertTelegramInboundRuntimeLease({ agencyId, member, accountId: normalizedAccountId, deviceId, claimToken, handoffVersion, now, db: client });

  // Correlation can seed the row, but the acceptance boundary is the durable provider event itself.
  // Any business projection after create/find is backend-owned and can never make Desktop retain the observation.
  let creatorId = null; let customOrderId = null; let threadResolutionType = null; let threadAnchorIntentId = null; let resolutionAuthority = null;
  try {
    const context = await resolveThreadContext({ agencyId, accountId: normalizedAccountId, senderTelegramUserId: sender, replyToMessageId: replyId, eventSentAt: observedAt, db: client });
    const resolved = threadResolutionProjection(context);
    creatorId = resolved.creatorId;
    customOrderId = resolved.customOrderId;
    threadResolutionType = resolved.threadResolutionType;
    threadAnchorIntentId = resolved.threadAnchorIntentId;
    resolutionAuthority = resolved.creatorId ? (resolved.threadResolutionType === "DIRECT_REPLY" ? "PROVIDER_DIRECT_REPLY" : "PROVIDER_ACTIVE_THREAD") : null;
  } catch { creatorId = null; customOrderId = null; threadResolutionType = null; threadAnchorIntentId = null; resolutionAuthority = null; }

  const id = eventId({ agencyId, accountId: normalizedAccountId, senderTelegramUserId: sender, messageId: inboundMessageId });
  const existingHint = await client.telegramInboundEvent.findFirst({ where: { id }, select: { id: true } });
  const mediaObservation = hasMedia === true;
  const acceptance = await runDbTransaction(client, async (tx) => {
    // Correlation above is only a hint. Keep the current member and runtime fenced
    // through durable acceptance, including duplicate acknowledgements. Lifecycle
    // locks for media precede member/account locks; business routing is revalidated
    // by the backend-owned projector before a provider fact can become Custom work.
    let agencyRetired = false;
    let creatorRetired = false;
    if (!existingHint && mediaObservation) {
      const agencyLifecycle = await lockAgencyPipelineLifecycle({ db: tx, agencyId, allowDeleted: true });
      agencyRetired = agencyLifecycle?.deletedAt != null;
      if (creatorId) {
        const lifecycle = await lockCreatorPipelineLifecycle({ db: tx, agencyId, creatorId, allowDeleted: true });
        creatorRetired = lifecycle?.deletedAt != null;
      }
    }
    const runtime = await assertTelegramInboundRuntimeLease({ agencyId, member, accountId: normalizedAccountId, deviceId, claimToken, handoffVersion, accountLock: "exclusive", now, db: tx });

    // One account lock serializes all inbound creators/replies for this generation.
    // Find after acquiring it so concurrent retries never need to recover a P2002
    // inside an already-aborted PostgreSQL transaction.
    const existing = await tx.telegramInboundEvent.findFirst({ where: { id, agencyId, accountId: normalizedAccountId } });
    if (existing) return { row: existing, deduped: true };
    // A prior durable row may outlive its creator. Duplicate receipts need current
    // runtime authority, not permission to create new Custom work for that creator.
    // If the hinted row disappeared, retry from a fresh lifecycle snapshot instead
    // of recreating media without the NEW-work fences skipped above.
    if (existingHint) return null;

    // Media is durable Custom-pipeline work before a submission exists. If retirement
    // won first, preserve its provider provenance in the manager exception lane.
    const terminalIntakeReason = agencyRetired ? "AGENCY_RETIRED_DURING_INTAKE"
      : creatorRetired ? "CREATOR_RETIRED_DURING_INTAKE" : null;
    const created = await tx.telegramInboundEvent.create({ data: {
      id, agencyId, accountId: normalizedAccountId, creatorId, customOrderId, senderTelegramUserId: sender, messageId: inboundMessageId,
      replyToMessageId: replyId, groupedId: clean(groupedId, 180) || null, hasMedia: mediaObservation, text: clean(text, 4000) || null,
      sentAt: observedAt, observedAt: now,
      projectionState: terminalIntakeReason ? "REVIEW_REQUIRED" : "PENDING",
      projectionReason: terminalIntakeReason,
      projectedAt: terminalIntakeReason ? now : null,
      intakeAuthority: "PROVIDER_OBSERVATION", threadResolutionType, threadAnchorIntentId, resolutionAuthority,
    } });
    return { row: created, deduped: false, drainOnly: runtime.drainOnly };
  });
  const row = acceptance?.row;
  if (!row) throw fail("TELEGRAM_INBOUND_PERSIST_FAILED", "Telegram inbound event could not be persisted", 500);
  const { deduped } = acceptance;

  // From this point the provider observation is durably accepted. Do not keep the Desktop
  // outbox hostage to business projection latency/failure. The in-process fast path is only an
  // accelerator: PENDING/FAILED_RETRYABLE rows are durably retried by backend-owned work.
  // A shared-account runtime can acknowledge its own provider observations
  // even during drain. It does not need a read of the linked business record.
  const receiptOnly = deduped || acceptance.drainOnly || (row.creatorId && !canAccessCreator(member, row.creatorId));
  const accepted = receiptOnly ? { id: row.id, messageId: String(row.messageId) } : {
    id: row.id, creatorId: row.creatorId || null, customOrderId: row.customOrderId || null,
    messageId: String(row.messageId), replyToMessageId: row.replyToMessageId == null ? null : String(row.replyToMessageId),
    groupedId: row.groupedId || null, hasMedia: row.hasMedia === true, sentAt: new Date(row.sentAt).toISOString(),
    submissionId: row.submissionId || null, projectionState: row.projectionState || "PENDING", projectionReason: row.projectionReason || null,
  };
  setImmediate(() => {
    if (["PENDING", "FAILED_RETRYABLE"].includes(String(row.projectionState || "PENDING"))) {
      void projectTelegramInboundEvent({ eventId: row.id, expectedDecisionRevision: decisionRevision(row), actorUserId: member?.userId || null, now, db: client }).catch(() => undefined);
    }
    void audit({ agencyId, actorUserId: member?.userId || null, action: "custom_order.telegram_inbound_ingest", targetType: "TelegramInboundEvent", targetId: row.id, metadata: { accountId: normalizedAccountId, creatorId: row.creatorId || null, customOrderId: row.customOrderId || null, messageId: inboundMessageId, replyToMessageId: replyId, hasMedia: row.hasMedia === true, submissionId: row.submissionId || null, projectionState: row.projectionState || "PENDING", projectionReason: row.projectionReason || null }, db: client }).catch(() => undefined);
  });
  return { ok: true, accepted: true, deduped, event: accepted };
}

module.exports = {
  ingestTelegramInboundEvent,
  reconcilePendingInboundForRecipient,
  reconcilePendingInboundForConfirmedDelivery,
  retryPendingInboundProjections,
  projectTelegramInboundEvent,
  listTelegramInboundReviewQueue,
  searchTelegramInboundReviewCandidates,
  resolveTelegramInboundReview,
  updateFreshProjection,
};
