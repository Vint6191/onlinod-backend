"use strict";

const { readAutomationDay } = require("./automation-daily-quota-service");
const { ACTIVE_WRITE_WORKFLOW_STATUSES } = require("./automation-delivery-statuses");
const { unresolvedDeliveryWhere } = require("./automation-outcome-contract");
const { freshLikeWhere } = require("./automation-result-filters");
const { LIKES_MODULE_KEY, LIKE_POST_ACTION_TYPE } = require("./likes-constants");

// New plans reserve against every active row. Existing plans compete only for
// the slots left after irreversible work and prior reservations. Comparing a
// queued row against every other queued row would deadlock a reduced limit.
function priorReservations(delivery) {
  if (!delivery) return { status: { in: ACTIVE_WRITE_WORKFLOW_STATUSES } };
  const fixed = { status: { in: ["COMMITTING", "RECONCILE_REQUIRED", "PAUSED", "CLAIMED", "RUNNING"] } };
  if (!["QUEUED", "RETRY_SCHEDULED"].includes(delivery.status)) return fixed;
  const { id, priority, notBefore, createdAt } = delivery;
  return { OR: [
    fixed,
    { status: { in: ["QUEUED", "RETRY_SCHEDULED"] }, OR: [
      { notBefore: { lt: notBefore } },
      { notBefore, priority: { gt: priority } },
      { notBefore, priority, createdAt: { lt: createdAt } },
      { notBefore, priority, createdAt, id: { lt: id } },
    ] },
  ] };
}

function usageWhere({ agencyId, creatorId, day, delivery, retry }) {
  const finishedAt = { gte: day.start, lt: day.end };
  return {
    agencyId, creatorId, moduleKey: LIKES_MODULE_KEY, originKind: "AUTOMATION", actionType: LIKE_POST_ACTION_TYPE,
    ...(delivery ? { id: { not: delivery.id } } : {}),
    OR: [
      { ...freshLikeWhere(), finishedAt },
      priorReservations(retry ? null : delivery),
      unresolvedDeliveryWhere(),
      // A terminal UNKNOWN can still represent a real effect, but cannot
      // reserve the author's budget permanently after reconciliation closes.
      { status: "FAILED", finishedAt, OR: [
        { failureCode: "outcome_unresolved_do_not_retry" },
        { result: { path: ["outcomeState"], equals: "UNRESOLVED_DO_NOT_RETRY" } },
      ] },
    ],
  };
}

// One grouped query for the whole selection. Only old rows without a stored
// author need the fallback lookup by publication in the same creator scope.
async function usageByFan({ db, where, fanIds }) {
  const ids = [...new Set(fanIds)];
  const counts = new Map();
  if (!ids.length) return counts;
  const rows = await db.automationDelivery.groupBy({
    by: ["fanId"], _count: { _all: true },
    where: { AND: [where, { OR: [{ fanId: { in: ids } }, { fanId: null }] }] },
  });
  for (const row of rows) counts.set(row.fanId, row._count._all);
  if (!counts.has(null)) return counts;
  const legacy = await db.automationDelivery.findMany({
    where: { ...where, fanId: null }, select: { targetId: true, payload: true },
  });
  const post = row => row.targetId || row.payload?.postId;
  const posts = [...new Set(legacy.map(post).filter(Boolean).map(String))];
  const authors = new Map();
  if (posts.length) {
    const candidates = await db.automationContentCandidate.findMany({
      where: {agencyId: where.agencyId, creatorId: where.creatorId, contentType: "post", contentId: {in: posts}},
      select: {contentId: true, ownerFanId: true},
    });
    for (const row of candidates) authors.set(row.contentId, row.ownerFanId);
  }
  for (const row of legacy) {
    const fanId = authors.get(String(post(row))) || row.payload?.authorId;
    if (fanId) counts.set(String(fanId), (counts.get(String(fanId)) || 0) + 1);
  }
  return counts;
}

async function likeDailyBalance({db, agencyId, creatorId, day, settings, delivery = null, retry = false}) {
  const where = usageWhere({agencyId, creatorId, day, delivery, retry});
  let capacity = Math.max(0, settings.dailyLimit - await db.automationDelivery.count({ where }));
  let used;
  return {
    get capacity() { return capacity; },
    async load(fanIds) { used = await usageByFan({db, where, fanIds}); },
    remaining(fanId) { return Math.max(0, settings.postsPerFanMax - (used.get(fanId) || 0)); },
    reason(fanId) { return !this.remaining(fanId) ? "fan_daily_limit" : !capacity ? "daily_limit" : null; },
    reserve(fanId) {
      used.set(fanId, (used.get(fanId) || 0) + 1);
      capacity -= 1;
    },
  };
}

async function checkLikeDailyAdmission({db, delivery, settings, day, retry = false, fanId}) {
  const {agencyId, creatorId} = delivery;
  if (!fanId) {
    const contentId = String(delivery.targetId || delivery.payload?.postId || "");
    const owner = contentId && await db.automationContentCandidate.findFirst({
      where: {agencyId, creatorId, contentId, contentType: "post"},
      select: {id:true, ownerFanId:true, generation:true},
    });
    if (!owner) return {ok:false, terminal:true, status:"SKIPPED", code:"invalid_target"};
    if ((delivery.payload?.candidateId && delivery.payload.candidateId !== owner.id) ||
        (owner.generation ?? 1) !== (delivery.generation ?? 1)) {
      return {ok:false, terminal:true, status:"SKIPPED", code:"stale_candidate"};
    }
    fanId = owner.ownerFanId;
  }
  if (!fanId || (delivery.fanId && delivery.fanId !== fanId) ||
      (delivery.payload?.authorId && String(delivery.payload.authorId) !== fanId)) {
    return {ok:false, terminal:true, status:"SKIPPED", code:"stale_candidate"};
  }
  day ??= await readAutomationDay({db, agencyId});
  const balance = await likeDailyBalance({db, agencyId, creatorId, day, settings, delivery, retry});
  await balance.load([fanId]);
  const code = balance.reason(fanId);
  return code ? {ok:false, terminal:false, code, retryAt:day.end, serverNow:day.now} : {ok:true};
}

module.exports = { likeDailyBalance, checkLikeDailyAdmission };
