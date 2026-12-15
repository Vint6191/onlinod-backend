"use strict";

const crypto = require("node:crypto");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { runDbTransaction, lockDbAdvisoryXact } = require("./db-transaction-service");
const { FAN_DATA_REFRESH_SCHEDULE_LOCK_KEY } = require("./provider-capacity-authority-service");
const { boundedFanIds } = require("./fan-data-input");
const { targetsFor, commonFields } = require("./fan-refresh-targets");
const { compatibleFieldsSatisfied, requestsValue } = require("./fan-data-batch-authority");

const { TOTAL } = require("./fan-value-field-authority");
const budget = require("./fan-audience-budget");
const FRESH_MS = 120_000;
const RETRY_MS = 60_000;
const POINT_KEY = "fan_data_point_refresh";
const PENDING = new Set(["SCHEDULED", "CLAIMED", "PUBLISHING"]);
const stamp = (at, ms) => new Date(+at + ms);
const iso = value => value ? new Date(value).toISOString() : null;
const digest = value => crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fields = params => [...new Set(params.refreshFields || [])].sort();
const reused = outcome => outcome === "REUSED" || outcome === "REUSED_UNAVAILABLE";
const unavailable = outcome => outcome === "UNAVAILABLE" || outcome === "REUSED_UNAVAILABLE";

// Only facts comparable with this request count. The members of the batch,
// priority, trigger, actor and dispatch time are deliberately not coordinates.
function demandsFor(params) {
  const barriers = new Map((params.causalBarriers || []).map(item => [item.fanId, item.key]));
  const target = targetsFor(params);
  return id => {
    const { refreshFields, generation, snapshotRunId, attempt } = target(id);
    const coordinates = [
      params.consumer || null, refreshFields, params.sourceDeliveryId || null,
      params.effectCausalLowerAt || null, params.effectCausalUpperAt || null,
      generation, snapshotRunId, params.collectionGeneration ?? null,
      params.requestedRevision ?? null, params.requestedFreshnessCutoffAt ?? null,
      params.campaignRefreshQueueVersion ?? null,
    ];
    if (attempt) coordinates.push(attempt.requirementId, attempt.revision);
    return digest([coordinates, barriers.has(id) ? barriers.get(id) : params.causalBarrierKey || null]);
  };
}

// An old complete=true can certify an entire set only with an exact count,
// zero errors, no unknowns and no opaque reuse. A bare DONE is not evidence.
function legacyCovered(result, count, params = {}) {
  return result?.complete === true && !result.coverage && !fields(params).length && !params.refreshTargets && !params.sourceDeliveryId
    && result.refreshed === count && (result.requested ?? count) === count
    && !(result.errors || result.unavailable || result.reused || result.failures?.length);
}
function disposition(id, job, receipt, now) {
  const active = PENDING.has(job.status);
  const reason = (reason, extra = {}) => ({
    fanId: id, reason, jobId: job.id, refreshScheduled: reason === "already_in_flight", retryAt: null, ...extra,
  });
  if (receipt && receipt.outcome !== "PENDING") {
    // A terminal prefix is no longer owned by a still active tail. Neither an
    // expired confirmation nor an expired delay may turn back into a lease.
    if (receipt.outcome === "FAILED") return +new Date(receipt.retryAt) > +now
      ? reason("retry_delayed", { coverage: "FAILED", code: receipt.code, retryAt: iso(receipt.retryAt) })
      : null;
    return +new Date(receipt.freshUntil) > +now
      ? reason("recently_done", { coverage: unavailable(receipt.outcome) ? "UNAVAILABLE" : "CONFIRMED",
        freshUntil: iso(receipt.freshUntil) })
      : null;
  }
  if (active) return reason("already_in_flight");
  const at = job.completedAt || job.updatedAt;
  if (job.status === "DONE" && legacyCovered(job.result, job.params.fanIds.length, job.params))
    return +at + FRESH_MS > +now
      ? reason("recently_done", { coverage: "CONFIRMED", freshUntil: iso(stamp(at, FRESH_MS)) })
      : null;
  if (["FAILED","PARTIAL","DONE"].includes(job.status) && +at + RETRY_MS > +now)
    return reason(job.completedAt ? "retry_delayed" : "same_bucket_failed",
      { coverage: "FAILED", retryAt: iso(stamp(at, RETRY_MS)) });
  return null;
}

// One snapshot covers dispatch and publication. For each requested identity
// only the newest matching entry matters, including a deferred reservation.
// The legacy branch is restricted to old active or recently settled jobs.
const LOOKUP_SQL = `
  WITH wanted AS (
    SELECT * FROM jsonb_to_recordset($3::jsonb) AS w("fanId" text, "demandKey" text)
  )
  SELECT w."fanId", p.* FROM wanted w
  CROSS JOIN LATERAL (
    SELECT j.id, j.status, j."completedAt", j."updatedAt", r."audienceAttempt",
      CASE WHEN r.outcome='PENDING' AND j.status='DONE' THEN j.params END AS params,
      CASE WHEN r.outcome='PENDING' AND j.status='DONE' THEN j.result END AS result,
      r.outcome, r."freshUntil", r."retryAt", r.code
    FROM "FanPointReceipt" r JOIN "JobInstance" j ON j.id=r."jobId"
    WHERE r."agencyId"=$1 AND r."creatorId"=$2 AND r."demandKey"=w."demandKey" AND r."fanId"=w."fanId"
      AND j."agencyId"=$1 AND j."creatorId"=$2 AND j."jobKey"='fan_data_point_refresh'
      AND (r.outcome <> 'PENDING' OR j.status <> 'CANCELLED' OR r."audienceGrantedAt" IS NOT NULL)
    ORDER BY r."confirmedAt" DESC, r."jobId" DESC LIMIT 1
  ) p
  UNION ALL (
    SELECT null, j.id, j.status, j."completedAt", j."updatedAt", null::smallint, j.params, j.result,
      null, null, null, null
    FROM "JobInstance" j
    WHERE j."jobKey"='fan_data_point_refresh' AND j."agencyId"=$1 AND j."creatorId"=$2
      AND (j.status IN ('SCHEDULED','CLAIMED','PUBLISHING') OR
        (j.status IN ('DONE','FAILED','PARTIAL') AND
          (j."completedAt" > $4 OR (j."completedAt" IS NULL AND j."updatedAt" > $4))))
      AND (j.params->>'fanPointCoverageVersion') IS NULL
      AND (j.params->>'campaignRefreshQueueVersion') IS NULL
      AND (j.params->'fanIds') ?| ARRAY(SELECT "fanId" FROM wanted)
    ORDER BY (j.status IN ('SCHEDULED','CLAIMED','PUBLISHING')) DESC,
      COALESCE(j."completedAt",j."updatedAt") DESC, j.id DESC
  )`;

async function findCoverage(db, { agencyId, creatorId, params, ids, now }) {
  const expected = demandsFor(params);
  const wanted = ids.map(fanId => ({ fanId, demandKey: expected(fanId) }));
  const rows = await db.$queryRawUnsafe(LOOKUP_SQL, agencyId, creatorId, JSON.stringify(wanted), stamp(now, -FRESH_MS));
  const matches = new Map(), observed = new Set(), attempts = new Map();
  const target = targetsFor(params);
  for (const id of ids) if (budget.applies(params, target(id))) attempts.set(id,1);
  function consider(id, job, receipt) {
    if (observed.has(id)) return;
    observed.add(id);
    const prior = attempts.has(id) && receipt && budget.failure(receipt, now);
    if (prior) {
      if (prior.next) attempts.set(id,prior.next);
      else matches.set(id,prior);
      return;
    }
    const item = disposition(id, job, receipt, now);
    if (item) matches.set(id, item);
  }
  for (const row of rows) if (row.fanId) consider(row.fanId, row, row);
  const interested = new Set(ids);
  for (const job of rows) {
    if (job.fanId || !Array.isArray(job.params?.fanIds)) continue;
    const lookup = demandsFor(job.params);
    for (const id of job.params.fanIds) {
      if (interested.has(id) && lookup(id) === expected(id)) consider(id, job, null);
    }
  }
  return { matches, attempts, missing: ids.filter(id => !matches.has(id)) };
}

function decision(outcomes, created) {
  const current = outcomes.find(item => item.reason === "scheduled")
    || outcomes.find(item => item.refreshScheduled) || outcomes[0];
  const deadlines = outcomes.map(item => item.retryAt).filter(Boolean).sort();
  return {
    created, jobId: current?.jobId || null,
    reason: outcomes.every(item => item.reason === current.reason) ? current.reason : "mixed",
    refreshScheduled: outcomes.some(item => item.refreshScheduled), retryAt: deadlines[0] || null, outcomes,
  };
}

async function scheduleFanPoint({ db, agencyId, creatorId, params, priority, now }) {
  const ids = boundedFanIds(params?.fanIds ?? [], "FAN_DATA_POINT_REFRESH_TOO_LARGE").sort();
  if (!ids.length) return { created: false, reason: "no_fan_ids", refreshScheduled: false, outcomes: [] };
  const { createPlannedJob } = require("./job-planning-repository");
  return runDbTransaction(db, async tx => {
    if (!await require("./fan-refresh-retirement-service").lockRefreshCreator(tx, creatorId, agencyId)) {
      return decision(ids.map(fanId => ({ fanId, reason: "creator_retired", jobId: null,
        refreshScheduled: false, retryAt: null })), false);
    }
    // Share NOD_263 admission order even when no insertion proves necessary.
    await lockDbAdvisoryXact({ db: tx, key: FAN_DATA_REFRESH_SCHEDULE_LOCK_KEY });
    const at = now ?? await dbAuthorityNow({ db: tx });
    const { matches, attempts, missing } = await findCoverage(tx, { agencyId, creatorId, params, ids, now: at });
    let created = false;
    if (missing.length) {
      const key = demandsFor(params);
      const rangeKey = "fan-data:targets:" + digest(missing.map(id => [id, key(id)]));
      const pending = { ...params, rangeKey, fanIds: missing, fanPointCoverageVersion: 1 };
      if (missing.some(id => attempts.has(id))) {
        // The retry schedule belongs to the server, not the inner Desktop loop.
        pending.audienceBudgetVersion = 1;
        pending.fanDataProfileMaxAttempts = 1;
      }
      const selected = new Set(missing);
      if (params.refreshTargets) {
        pending.refreshTargets = params.refreshTargets.filter(item => selected.has(item.fanId));
        pending.refreshFields = commonFields(pending.refreshTargets);
      }
      if (params.campaignRefreshAttempts) {
        pending.campaignRefreshAttempts = params.campaignRefreshAttempts.filter(item => selected.has(item.fanId));
      }
      if (params.causalBarriers) {
        pending.causalBarriers = params.causalBarriers.filter(item => selected.has(item.fanId));
      }
      // A new dispatch has its own immutable row. Semantic exclusion is the
      // locked comparison above, including overlapping, not just equal, sets.
      const job = await createPlannedJob({
        db: tx, agencyId, creatorId, jobKey: POINT_KEY, scope: "creator", priority,
        idempotencyKey: POINT_KEY + ":" + rangeKey + ":" + crypto.randomUUID(),
        params: pending, scheduledAt: at, nextRunAt: at,
      });
      if (!job?.id || !PENDING.has(job.status)) throw new Error("FAN_DATA_POINT_JOB_NOT_ACTIVE");
      await tx.$executeRawUnsafe(`
        INSERT INTO "FanPointReceipt" ("jobId","agencyId","creatorId","fanId","demandKey",outcome,"confirmedAt","audienceAttempt")
        SELECT $1,$2,$3,x."fanId",x."demandKey",'PENDING',$4::timestamptz,x.attempt
        FROM jsonb_to_recordset($5::jsonb) AS x("fanId" text,"demandKey" text, attempt smallint)`,
        job.id, agencyId, creatorId, at, JSON.stringify(missing.map(fanId => ({ fanId, demandKey:key(fanId), attempt:attempts.get(fanId) }))));
      created = true;
      for (const fanId of missing) matches.set(fanId, {
        fanId, reason: "scheduled", jobId: job.id,
        refreshScheduled: true, retryAt: null,
      });
    }
    return decision(ids.map(id => matches.get(id)), created);
  });
}

function safeCode(code, fallback) {
  return typeof code === "string" && /^[A-Z][A-Z_0-9]{0,79}$/.test(code) ? code : fallback;
}

// Called after projection in the same transaction as the checked prefix.
// The pending MALFORMED item, if any, is outside chunkResult.fanIds.
async function recordFanPoint({ db, job, chunkResult, failureReceipt, now, acceptedFieldsByFan, fieldIssues = [] }) {
  const ids = chunkResult.fanIds || [];
  if (!ids.length) return;
  const key = demandsFor(job.params);
  const target = targetsFor(job.params);
  const quarantined = new Set(failureReceipt?.quarantinedFanIds || []);
  const failure = new Map((chunkResult.terminalFailures || []).map(item => [item.fanId, item.code]));
  const cached = new Set(chunkResult.reusedFanIds || []), missing = new Set(chunkResult.reusedUnavailableFanIds || []);
  const current = await db.creatorFan.findMany({
    where: { creatorId: job.creatorId, onlyFansUserId: { in: ids } }, include: { relationshipCurrent:true, valueCurrent:true, fieldIssueState:true },
  });
  const byId = new Map(current.map(fan => [fan.onlyFansUserId,fan]));
  const { campaignFanRefreshIsFresh } = require("./campaign-fan-refresh-queue-service");
  const reads = new Map();
  if (job.params?.audienceBudgetVersion === 1) {
    const rows = await db.$queryRawUnsafe(`SELECT "fanId","audienceAttempt" FROM "FanPointReceipt"
      WHERE "jobId"=$1 AND "fanId"=ANY($2::text[]) AND "audienceAttempt" IS NOT NULL`,job.id,ids);
    for (const row of rows) reads.set(row.fanId,row.audienceAttempt);
  }
  const records = ids.map(fanId => {
    const reuse = cached.has(fanId);
    const required = target(fanId).refreshFields;
    const monetary = requestsValue(required);
    const fan = byId.get(fanId);
    const unavailableValue = monetary && (reuse ? missing.has(fanId) : fan?.valueCurrent?.availability === "UNAVAILABLE");
    // The lease has already revalidated campaign reuse against its own
    // potentially earlier cutoff. Fresh reads additionally need the accepted
    // field mask: an older saved value cannot certify a rejected total.
    const accepted = Array.isArray(acceptedFieldsByFan?.[fanId]) ? acceptedFieldsByFan[fanId] : [];
    const fields = required.length ? required : ["value"];
    const problem = fieldIssues.find(issue => issue.onlyFansUserId === fanId
      && ((monetary && issue.field === TOTAL) || fields.includes(issue.field))
      && !accepted.includes(issue.field));
    const backed = !problem && (reuse && !required.length
      || ((!monetary || reuse || accepted.includes(unavailableValue ? "availability" : TOTAL))
        && compatibleFieldsSatisfied(fan, fields, job.createdAt, now, campaignFanRefreshIsFresh, job.params)));
    let outcome, code = null;
    if (!backed || (failure.has(fanId) && (monetary || failure.get(fanId) !== "OF_PROFILE_VALUE_MALFORMED"))) {
      outcome = "FAILED";
      code = safeCode(problem?.code ?? failure.get(fanId), failure.has(fanId) ? "FAN_PROFILE_FAILED" : "FAN_FIELDS_MISSING");
    } else if (reuse) outcome = unavailableValue ? "REUSED_UNAVAILABLE" : "REUSED";
    else outcome = unavailableValue ? "UNAVAILABLE" : "CONFIRMED";
    // Reusing a canonical fact never turns this dispatch into a new read.
    // The job creation lower bound is conservative for explicit rechecks.
    const freshFrom = reuse ? job.createdAt : now;
    return { fanId, outcome, code, demandKey:key(fanId),
      freshUntil: outcome === "FAILED" ? null : stamp(freshFrom, FRESH_MS),
      retryAt: outcome === "FAILED" && !quarantined.has(fanId)
        ? reads.has(fanId) ? budget.retryAt(now,reads.get(fanId)) : stamp(now, RETRY_MS)
        : null };
  });
  await saveReceipts(db, job, records, now);
  if (job.params.relationshipRecheckVersion === 1)
    await require("./fan-relationship-recheck").settleRelationshipRead(db, job);
}

async function saveReceipts(db, job, records, now) {
  if (!records.length) return;
  await db.$executeRawUnsafe(`
    INSERT INTO "FanPointReceipt" ("jobId","agencyId","creatorId","fanId","demandKey",outcome,
      "confirmedAt","freshUntil","retryAt",code)
    SELECT $1,$2,$3, x."fanId",x."demandKey",x.outcome,$4::timestamptz,x."freshUntil",x."retryAt",x.code
    FROM jsonb_to_recordset($5::jsonb) AS x("fanId" text, "demandKey" text, outcome text,
      "freshUntil" timestamptz, "retryAt" timestamptz, code text)
    ON CONFLICT ("jobId","fanId") DO UPDATE SET "demandKey"=EXCLUDED."demandKey",
      outcome=EXCLUDED.outcome, "confirmedAt"=EXCLUDED."confirmedAt", "freshUntil"=EXCLUDED."freshUntil",
      "retryAt"=EXCLUDED."retryAt", code=EXCLUDED.code`,
    job.id, job.agencyId, job.creatorId, now, JSON.stringify(records));

  // Failed reads need a FAN revision even when there is no profile, changed
  // amount or campaign demand. The owner transaction coalesces these hints
  // with field writes. Pure SQL importers have no live commit journal.
  if (require("./db-commit-kernel").isCommitTransaction(db)) {
    const plain = demandsFor({});
    const changes = records.filter(row => row.demandKey === plain(row.fanId)).map(row => {
      const dataVersion = digest([job.id, row.outcome, row.code, row.retryAt, row.freshUntil]);
      return { entityType: "FAN", entityId: row.fanId, sourceIdentity: "FanPointReceipt",
        sourceVersion: dataVersion, payload: { fanOnlyFansUserId: row.fanId, reason: "FAN_READ_SETTLED", dataVersion } };
    });
    if (changes.length) await require("./creator-entity-change-service").publishEntityChanges({
      db, agencyId: job.agencyId, creatorId: job.creatorId, changes,
    });
  }
}

async function finishFanPoint({ db, job, demandCoverage }) {
  const now = await dbAuthorityNow({ db });
  const ids = boundedFanIds(job.params?.fanIds || []);
  const key = demandsFor(job.params);
  const rows = await db.$queryRawUnsafe(`
    UPDATE "FanPointReceipt" SET
      "freshUntil"=CASE WHEN outcome IN ('CONFIRMED','UNAVAILABLE') AND "freshUntil">$4::timestamptz
        THEN $5::timestamptz ELSE "freshUntil" END
    WHERE "jobId"=$1 AND "agencyId"=$2 AND "creatorId"=$3
    RETURNING "fanId",outcome,"retryAt",code,"demandKey","audienceAttempt"`,
    job.id,job.agencyId,job.creatorId,now,stamp(now,FRESH_MS));
  const receipts = new Map(rows.map(r => [r.fanId, r]));
  const campaign = !!job.params?.campaignRefreshQueueVersion;
  const verifiedLegacy = !campaign && !job.params?.fanPointCoverageVersion && !rows.length
    && job.continuation?.driverPhase === "complete"
    && legacyCovered(job.continuation.result, ids.length, job.params);
  // Campaign owns the delay (or quarantine) of its demand. It may reject a
  // reading at final reconciliation despite a successful provider response.
  const rejected = new Set(demandCoverage?.failedFanIds || []);
  const target = targetsFor(job.params);
  const failedDemand = campaign && rejected.size ? await db.creatorFanRefreshDemand.findMany({
    where: { agencyId:job.agencyId, creatorId:job.creatorId, onlyFansUserId:{in:[...rejected]}, status:"FAILED" },
    select:{ id:true, onlyFansUserId:true, requestedRevision:true, nextRetryAt:true, quarantinedAt:true },
  }) : [];
  const debt = new Map();
  for (const item of failedDemand) {
    const { attempt } = target(item.onlyFansUserId);
    if (job.params.campaignRefreshAttempts == null ||
        (attempt?.requirementId === item.id && attempt.revision === item.requestedRevision))
      debt.set(item.onlyFansUserId, item);
  }
  const summary = { requested:ids.length, confirmed:0, unavailable:0, failed:0, quarantined:0 };
  let refreshed=0, cached=0;
  const failures = [], retryTimes = [], amendments = [];
  for (const fanId of ids) {
    const row = receipts.get(fanId);
    const unique = { fanId, demandKey:key(fanId) };
    if (!row && verifiedLegacy) {
      amendments.push({ ...unique, outcome:"CONFIRMED", freshUntil:stamp(now,FRESH_MS) });
      summary.confirmed++; refreshed++; continue;
    }
    const missing = !row || row.outcome === "PENDING" || row.demandKey !== unique.demandKey;
    if (missing || row.outcome === "FAILED" || rejected.has(fanId)) {
      summary.failed++;
      const code = missing ? "FAN_REFRESH_EVIDENCE_MISSING" : row.code || "FAN_REFRESH_DEMAND_UNSATISFIED";
      const demand = debt.get(fanId);
      const externalBudget = campaign || job.params?.relationshipRecheckVersion === 1;
      const retryAt = row?.audienceAttempt ? (missing ? budget.retryAt(now,row.audienceAttempt) : row.retryAt)
        : demand ? demand.nextRetryAt : row?.retryAt || (externalBudget ? null : stamp(now,RETRY_MS));
      if (demand?.quarantinedAt || (campaign && !demand && row?.outcome === "FAILED" && !retryAt)) summary.quarantined++;
      if (retryAt) retryTimes.push(retryAt);
      if (failures.length < 10) failures.push({ fanId, code });
      // Never re-arm a previous failure at completion of a long batch.
      if (missing || rejected.has(fanId))
        amendments.push({ ...unique, outcome:"FAILED", code, retryAt });
      continue;
    }
    if (reused(row.outcome)) cached++;
    if (unavailable(row.outcome)) summary.unavailable++;
    else { summary.confirmed++; if (!reused(row.outcome)) refreshed++; }
  }
  await saveReceipts(db, job, amendments, now);
  const jobStatus = summary.failed ? (summary.failed === ids.length ? "FAILED" : "PARTIAL") : "DONE";
  const unavailableOnly = jobStatus === "DONE" && summary.unavailable > 0;
  const coverageStatus = jobStatus !== "DONE" ? jobStatus : unavailableOnly ? "UNAVAILABLE" : "COMPLETE";
  const jobError = coverageStatus === "COMPLETE" ? null : "FAN_DATA_POINT_REFRESH_" + coverageStatus;
  const retryAt = retryTimes.length ? new Date(Math.min(...retryTimes.map(Number))).toISOString() : null;
  const coverage = { ...summary, status:coverageStatus, retryAt };
  return { jobStatus, jobError, retryAt, pointCompletedAt:now,
    pointResult: { requested:ids.length, refreshed, reused:cached, unavailable:summary.unavailable,
      errors:summary.failed, failures, complete:coverageStatus === "COMPLETE", coverage, retryAt } };
}

// Screen reads reuse the exact fan/generation/field coordinates without
// reserving jobs, bumping attempts or changing planner cursors.
async function audienceProgress(db, scope, consumer, refreshTargets, now) {
  if (!refreshTargets.length || typeof db.$queryRawUnsafe !== "function") return new Map();
  const ids = refreshTargets.map(target => target.fanId);
  const { matches } = await findCoverage(db, { ...scope, ids, now, params:{ consumer, refreshTargets } });
  return new Map(ids.map(id => {
    const row = matches.get(id);
    const reason = ["retry_delayed", "already_in_flight", "clarification_exhausted"].includes(row?.reason)
      ? row.reason : "clarification_required";
    return [id, { reason, retryAt:row?.retryAt || null }];
  }));
}

module.exports = { demandsFor, disposition, audienceProgress, scheduleFanPoint, recordFanPoint, finishFanPoint, legacyCovered };
