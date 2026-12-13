"use strict";

const { digest } = require("./team-command-contract");
const { retryConflict } = require("./automation-safe-retry");
const conflict = (code, message, status = 409) => Object.assign(new Error(message), { code, status });
const itemAction = "automation.result.v1";
const scopeKey = (agencyId, userId, commandId) => digest([agencyId, userId, commandId]);
const receiptId = token => "management_v1_" + token;
const rowPrefix = series => "automation_result_v1_" + series + "_";
const rowId = (series, token, i) => rowPrefix(series) + token + "_" + i;
const spentId = token => "automation_continued_v1_" + token;
const tooLarge = data => Buffer.byteLength(JSON.stringify(data)) > 6000;
const validCode = code => typeof code === "string" && /^[A-Za-z][A-Za-z_0-9.-]{0,39}$/.test(code);

// A cursor identifies the preceding committed page, not an offset in the
// shrinking FAILED list. Bind it to the actor, scope and module. A used cursor
// cannot branch; replay of the same command is handled before apply().
async function retryWindow(db, agencyId, creatorId, input, userId) {
  if (!input.cursor) return { input, series: null };
  const prior = await db.managementCommandReceipt.findUnique({ where: { id: receiptId(input.cursor) } });
  const ref = prior?.reference?.humanReference;
  if (!prior || prior.agencyId !== agencyId || (userId && prior.userId !== userId) ||
      prior.targetId !== creatorId || prior.action !== "operation.control" || prior.status !== "COMMITTED" ||
      !ref?.series || ref.outcome?.nextCursor !== input.cursor || ref.moduleKey !== (input.moduleKey || null) ||
      await db.managementCommandReceipt.findUnique({ where: { id: spentId(input.cursor) }, select: { id: true } }))
    throw retryConflict();
  // Only return the IDs to the application. Long explanations stay in the DB.
  const visited = await db.$queryRawUnsafe(
    `SELECT "reference"->>'deliveryId' AS id FROM "ManagementCommandReceipt"
      WHERE "agencyId"=$1 AND "userId"=$2 AND "targetId"=$3 AND "action"=$4 AND fingerprint=$5
        AND id >= $6 AND id < $7`,
    agencyId, prior.userId, creatorId, itemAction, ref.series,
    rowPrefix(ref.series) + "0", rowPrefix(ref.series) + "g",
  );
  if (visited.length !== ref.visited || visited.some(x => !x.id)) throw retryConflict();
  return { input: { ...input, excludeIds: visited.map(x => x.id) }, series: ref.series };
}

function singleResult(p, value) {
  const i = p.input;
  const operation = p.family === "automation_candidate" ? i.action : p.operation;
  const candidate = i.candidateId ? { candidateId: i.candidateId } : {};
  if (["retry", "cancel", "release"].includes(operation)) {
    const d = value.delivery;
    if (!d?.id || !d.status || (i.deliveryId && i.deliveryId !== d.id)) throw retryConflict();
    if (operation === "retry" && ["fan_daily_limit","daily_limit"].includes(value.skippedReason))
      return { ...candidate, deliveryId:d.id, status:d.status, outcome:"SKIPPED", code:value.skippedReason };
    const next = operation === "cancel" ? "CANCELED" : "QUEUED";
    if (!value.duplicate && next !== d.status) throw retryConflict();
    const code = value.duplicate
      ? operation === "retry" ? (d.status === "COMPLETED" ? "already_liked" : "already_followed")
        : operation === "release" ? "not_claimed" : "already_" + d.status.toLowerCase()
      : { cancel: "canceled", retry: "queued", release: "released" }[operation];
    return { ...candidate, deliveryId: d.id, status: d.status, outcome: value.duplicate ? "SKIPPED" : "APPLIED", code };
  }
  if (["ignore","restore","block"].includes(operation)) {
    const code = { ignore: "ignored", restore: "restored", block: "blocked" }[operation];
    return { ...candidate, status: value.candidate?.state || code.toUpperCase(), outcome: "APPLIED", code };
  }
  const summary = value.summary || value;
  const count = summary.planned ?? summary.created;
  const reasons = summary.skipped;
  const reason = Array.isArray(reasons) ? reasons[0]?.reason
    : Object.keys(reasons || {}).find(k => reasons[k] > 0);
  const applied = Number(count) > 0;
  const code = applied ? "queued" : summary.existing > 0 ? "active_delivery"
    : reason || value.reason || "no_eligible_candidates";
  return { ...candidate, status: applied ? "QUEUED" : "NOT_QUEUED", outcome: applied ? "APPLIED" : "SKIPPED",
    code: validCode(code) ? code : "no_eligible_candidates" };
}

function isDiscovery(p) {
  return p?.family === "automation_plan" && ["likes_discover","sfs_discover"].includes(p.operation);
}

// One immutable row per affected job. Deferred targets have no job ID and
// therefore their count is deliberately outside the job row totals.
function discoveryRows(value) {
  function row(job, created) {
    return { id: job.id, jobId: job.id, runId:job.runId, batchIndex:job.batchIndex, batchSize:job.batchSize,
      status:job.phase, retryAt:job.retryAt, code:created ? "scheduled" : job.reason || "already_running",
      outcome:created ? "APPLIED" : "SKIPPED" };
  }
  const rows = [...value.jobs.map(job => row(job, true)), ...value.existingJobs.map(job => row(job, false))];
  if (new Set(rows.map(job => job.id)).size !== rows.length) throw retryConflict();
  return rows;
}

async function operationReference({ db, agencyId, creatorId, userId, commandId, p, value, base, window }) {
  const batch = p.operation === "retry_safe";
  const discovery = isDiscovery(p);
  const rows = discovery ? discoveryRows(value) : batch ? value.results : [singleResult(p, value)];
  const reasonCounts = Object.create(null);
  const counts = { applied: 0, skipped: 0, rejected: 0, unknown: 0 };
  for (const row of rows) {
    const name = row.outcome.toLowerCase();
    if (!Object.hasOwn(counts, name) || !validCode(row.code)) throw retryConflict();
    counts[name]++;
    const reason = validCode(row.reason) ? row.reason : row.code;
    reasonCounts[reason] = (reasonCounts[reason] || 0) + 1;
  }
  const token = scopeKey(agencyId, userId, commandId);
  const outcome = { ...base, commandId, requested: rows.length, ...counts, reasonCounts, detailsAvailable: false };
  if (batch || p.operation === "retry" || p.input.action === "retry") outcome.retried = counts.applied;
  if (p.operation === "cancel") outcome.canceled = counts.applied;
  if (p.operation === "release") outcome.released = counts.applied;
  if (batch) Object.assign(outcome, { moduleKey: p.input.moduleKey || null, remaining: value.remaining, hasMore: value.hasMore, nextCursor: value.hasMore ? token : null });
  else if (discovery) {
    Object.assign(outcome, { created:counts.applied > 0, createdCount:counts.applied, existingCount:counts.skipped,
      delayedJobCount:value.delayedJobCount, delayedUntil:value.delayedUntil, deferredCount:value.deferredCount,
      expiredJobCount:value.expiredJobCount,
      reason:value.reason, retryAt:value.retryAt, runId:value.runId || null });
    if (p.operation === "sfs_discover" && rows.length) outcome.job = {id:rows[0].id, status:rows[0].status};
  }
  else Object.assign(outcome, { status: rows[0].status, duplicate: !!value.duplicate,
    ...(rows[0].deliveryId ? { deliveryId: rows[0].deliveryId } : {}) });
  const list = discovery ? "jobs" : "results";
  if (!tooLarge({ ...outcome, [list]:rows })) outcome[list] = rows;
  else outcome.detailsAvailable = true;
  if (tooLarge(outcome)) throw conflict("OPERATION_RECEIPT_LIMIT", "Operation summary exceeds limit", 413);
  const ref = { outcome };
  if (batch || outcome.detailsAvailable) {
    const series = window?.series || token;
    if (discovery) ref.series = series;
    const common = { agencyId, userId, targetId: creatorId, fingerprint: series, status: "COMMITTED" };
    // Internal fragments have their own key namespace, distinct from a replayable
    // command. Each stores only an allowed row result, never a delivery payload.
    const data = rows.map((reference, index) => ({ ...common, action: itemAction, id: rowId(series, token, index), reference }));
    if (batch) {
      Object.assign(ref, { series, moduleKey: p.input.moduleKey || null,
        visited: (window.input.excludeIds?.length || 0) + rows.length });
      if (p.input.cursor) data.push({ ...common, id: spentId(p.input.cursor),
        action: "automation.continued.v1", reference: { commandId } });
    }
    if (data.length) {
      const saved = await db.managementCommandReceipt.createMany({ data, skipDuplicates: true });
      if (saved.count !== data.length) throw retryConflict();
    }
  }
  return { humanReference: ref };
}

async function readResults(db, agencyId, userId, { creatorId, commandId, offset = 0, limit = 25 }) {
  const token = scopeKey(agencyId, userId, commandId);
  const receipt = await db.managementCommandReceipt.findUnique({ where: { id: receiptId(token) } });
  const outcome = receipt?.reference?.humanReference?.outcome;
  if (!receipt || receipt.agencyId !== agencyId || receipt.userId !== userId || receipt.targetId !== creatorId ||
      receipt.action !== "operation.control" || receipt.status !== "COMMITTED" || outcome?.commandId !== commandId ||
      (!["automation_candidate", "automation_delivery"].includes(outcome.family) && !isDiscovery(outcome)))
    throw conflict("OPERATION_RESULTS_NOT_FOUND", "Results unavailable", 404);
  const total = outcome.requested;
  const end = Math.min(offset + limit, total);
  let results = (isDiscovery(outcome) ? outcome.jobs : outcome.results)?.slice(offset, end) || [];
  if (outcome.detailsAvailable && offset < end) {
    const ids = Array.from({length: end - offset}, (_, i) => rowId(receipt.reference.humanReference.series, token, offset + i));
    const rows = await db.managementCommandReceipt.findMany({
      where: { agencyId, userId, targetId: creatorId, action: itemAction, id: { in: ids } },
      select: { id: true, reference: true },
    });
    if (rows.length !== ids.length) throw conflict("OPERATION_RESULTS_UNAVAILABLE", "Incomplete results", 503);
    const byId = new Map(rows.map(row => [row.id, row.reference]));
    results = ids.map(id => byId.get(id));
  }
  return { ok: true, commandId, results, offset, total, nextOffset: end < total ? end : null };
}

module.exports = { retryWindow, operationReference, readResults, singleResult, isDiscovery };
