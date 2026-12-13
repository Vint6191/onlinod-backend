"use strict";

const { AUTOMATION_RULES } = require("./automation-settings-contract");
const { ACTIVE_WRITE_WORKFLOW_STATUSES } = require("./automation-delivery-statuses");
const { SFS_COMMENT_POST_ACTION_TYPE } = require("./sfs-constants");
const { sfsCandidateWhere } = require("./sfs-mutation-authority-service");

function forbidRepeat(rules) {
  return rules?.forbidSameTemplateBackToBack ?? AUTOMATION_RULES.sfsTemplate.forbidSameTemplateBackToBack.default;
}

// The previous planned comment is authoritative while composing the batch.
// Before writing we substitute the last actual effect for that assumption.
function canFollow(template, lastTemplateId) {
  return !template.forbidSameTemplateBackToBack || template.id !== lastTemplateId;
}

function stamp(row) {
  return {
    deliveryId: row.id, templateId: row.payload?.templateId,
    generation: row.generation, ordinal: row.payload?.sfsActionOrdinal ?? null,
    // Permission order survives a delayed acknowledgement. Only historical
    // deliveries without a write stamp use the server's completion time.
    at: (row.writeCommitAt || row.finishedAt || row.createdAt)?.getTime() ?? 0,
  };
}

function newer(left, right) {
  if (!left) return right;
  if (!right) return left;
  for (const key of ["generation", "at", "ordinal"]) {
    if (left[key] !== right[key]) return left[key] > right[key] ? left : right;
  }
  return left;
}

function scope(candidate) {
  return {
    agencyId: candidate.agencyId, creatorId: candidate.creatorId,
    originKind: "AUTOMATION", moduleKey: "sfs", actionType: SFS_COMMENT_POST_ACTION_TYPE,
    payload: { path: ["candidateId"], equals: candidate.id },
  };
}

const select = { id: true, generation: true, payload: true, status: true,
  writeCommitAt: true, finishedAt: true, createdAt: true, result: true };

function confirmed(row) {
  return row.status === "COMPLETED" && row.result?.code === "commented" && !row.result?.preflight;
}

async function readHistory(db, candidate, delivery = null) {
  const where = scope(candidate);
  const rows = await db.automationDelivery.findMany({
    where: { ...where, generation: candidate.generation }, select,
  });
  let previous = candidate.metadata?.sfsLastComment ?? null;
  let pending = false;
  for (const row of rows) {
    if (row.id === delivery?.id) continue;
    if (confirmed(row)) previous = newer(previous, stamp(row));
    if (!delivery || !ACTIVE_WRITE_WORKFLOW_STATUSES.includes(row.status)) continue;
    const current = delivery.payload?.sfsActionOrdinal, other = row.payload?.sfsActionOrdinal;
    // A like is never a sequence boundary. Legacy comments can lack ordinals.
    const earlier = Number.isSafeInteger(current) && Number.isSafeInteger(other) && current !== other
      ? other < current
      : +row.createdAt < +delivery.createdAt || (+row.createdAt === +delivery.createdAt && row.id < delivery.id);
    if (earlier) pending = true;
  }
  if (!previous && candidate.generation > 1) {
    const retained = await db.automationDelivery.findFirst({
      where: { ...where, generation: { lt: candidate.generation }, status: "COMPLETED", result: { path: ["code"], equals: "commented" } },
      orderBy: [{ generation: "desc" }, { writeCommitAt: { sort: "desc", nulls: "last" } }, { finishedAt: "desc" }, { id: "desc" }], select,
    });
    if (retained && confirmed(retained)) previous = stamp(retained);
  }
  // Older versions persisted the tail of a plan. It must never veto the
  // first entry of its own queue, or turn a failed intermediary into a success.
  const legacy = !rows.length && !candidate.metadata?.scanCompletedAt ? candidate.metadata?.lastTemplateId : null;
  return { lastTemplateId: previous?.templateId ?? legacy ?? null, pending };
}

async function validateSequence({ db, candidate, delivery, now }) {
  const id = delivery.payload.templateId;
  const task = await db.automationTask.findFirst({
    where: { id, agencyId: delivery.agencyId, creatorId: delivery.creatorId, type: "sfs_comment" },
    select: { rules: true },
  });
  if (!task) return { ok: false, terminal: true, code: "template_unavailable" };
  const history = await readHistory(db, candidate, delivery);
  if (history.pending) {
    const retryAt = new Date(Math.max(now.getTime() + 30_000, delivery.notBefore?.getTime() || 0));
    return { ok: false, terminal: false, code: "template_predecessor_pending", retryAt };
  }
  const template = { id, forbidSameTemplateBackToBack: forbidRepeat(task.rules) };
  if (!canFollow(template, history.lastTemplateId)) return { ok: false, terminal: true, code: "template_repeat_forbidden" };
  return null;
}

// A later like or the mandatory unfollow can own the live projection while a
// comment receipt is arriving. The history field belongs to the partner and
// must not move the projection back to that comment or undo a manual decision.
async function recordComment({ db, delivery, authority, outcomeCode }) {
  if (delivery.actionType !== SFS_COMMENT_POST_ACTION_TYPE || outcomeCode !== "commented"
      || delivery.status !== "COMPLETED" || !delivery.payload?.templateId) return;
  const where = sfsCandidateWhere(delivery, { includeCompleted: true });
  const candidate = authority?.candidate || await db.sfsTargetCandidate.findUnique({ where });
  if (!candidate) return;
  const metadata = { ...(authority?.metadata || candidate.metadata) };
  const last = newer(metadata.sfsLastComment, stamp(delivery));
  if (last === metadata.sfsLastComment) return;
  metadata.sfsLastComment = last;
  metadata.lastTemplateId = last.templateId;
  if (authority) authority.metadata = metadata;
  else await db.sfsTargetCandidate.updateMany({ where, data: { metadata } });
}

module.exports = { canFollow, forbidRepeat, readHistory, validateSequence, recordComment };
