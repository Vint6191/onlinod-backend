"use strict";
const { knownFailureWhere, withoutMarker } = require("./automation-result-filters");
const { runDbTransaction } = require("./db-transaction-service");

const { runRootCommit } = require("./db-commit-kernel");

const { partitionAutomationDeliveryHardDeleteCandidates, isSfsFollowProof, sfsCandidateId, isBumpSendProof } = require("./automation-delivery-hard-delete-guard");

const { createHash } = require("node:crypto");
const { lockAgencyLifecycleBarrier } = require("./agency-lifecycle-barrier-service");
const { adminError } = require("./admin-command-contract");

const TERMINAL_STATUSES = ["COMPLETED", "FAILED", "SKIPPED", "CANCELED"];

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function monthStart(value) {
  const date = value instanceof Date ? value : new Date(value);
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1));
}

function counterShape() {
  return {
    total: 0,
    completed: 0,
    failed: 0,
    unknown: 0,
    already: 0,
    skipped: 0,
    canceled: 0,
    sent: 0,
    replied: 0,
    followed: 0,
    unfollowed: 0,
    liked: 0,
    commented: 0,
  };
}

function classifyAutomationDelivery(row) {
  const counters = counterShape();
  counters.total = 1;
  const status = String(row?.status || "").toUpperCase();
  const action = String(row?.actionType || "").toUpperCase();
  const result = object(row?.result);
  if (status === "FAILED" && (row.failureCode === "outcome_unresolved_do_not_retry" || result.outcomeState === "UNRESOLVED_DO_NOT_RETRY")) {
    counters.unknown = 1;
    return counters;
  }
  if (status === "COMPLETED" && action === "LIKE_POST" &&
      [row.failureCode, result.code, result.validationCode].includes("already_liked")) {
    counters.already = 1;
    return counters;
  }
  if (status === "COMPLETED") counters.completed = 1;
  if (status === "FAILED") counters.failed = 1;
  if (status === "SKIPPED") counters.skipped = 1;
  if (status === "CANCELED") counters.canceled = 1;

  if (status === "COMPLETED" && action === "SEND_MESSAGE") counters.sent = 1;
  if (result.replied === true || result.code === "replied") counters.replied = 1;
  if (status === "COMPLETED" && ["FOLLOW_BACK", "FOLLOW_FAN", "SFS_FOLLOW_TARGET"].includes(action)) counters.followed = 1;
  if (status === "COMPLETED" && ["UNFOLLOW_FAN", "SFS_UNFOLLOW_TARGET"].includes(action)) counters.unfollowed = 1;
  if (status === "COMPLETED" && ["LIKE_POST", "SFS_LIKE_COMMENT"].includes(action)) counters.liked = 1;
  if (status === "COMPLETED" && action === "SFS_COMMENT_POST") counters.commented = 1;
  return counters;
}

function addCounters(target, source) {
  for (const key of Object.keys(counterShape())) target[key] = Number(target[key] || 0) + Number(source?.[key] || 0);
  return target;
}

function aggregateKey(row) {
  const period = monthStart(row.finishedAt || row.updatedAt || row.createdAt);
  return `${row.agencyId}\u0000${row.creatorId}\u0000${row.moduleKey}\u0000${row.actionType}\u0000${period.toISOString()}`;
}

function groupDeliveriesForArchive(rows) {
  const groups = new Map();
  for (const row of rows || []) {
    const key = aggregateKey(row);
    let group = groups.get(key);
    const at = row.finishedAt || row.updatedAt || row.createdAt;
    if (!group) {
      group = {
        agencyId: row.agencyId,
        creatorId: row.creatorId,
        moduleKey: row.moduleKey,
        actionType: row.actionType,
        periodStart: monthStart(at),
        firstAt: at,
        lastAt: at,
        ...counterShape(),
      };
      groups.set(key, group);
    }
    addCounters(group, classifyAutomationDelivery(row));
    if (new Date(at) < new Date(group.firstAt)) group.firstAt = at;
    if (new Date(at) > new Date(group.lastAt)) group.lastAt = at;
  }
  return [...groups.values()];
}

// Caller owns the transaction. Selection is bounded, and only DELETE RETURNING
// owns a history contribution. Absence after another process deletes is not proof.
async function archiveAutomationDeliveryBatch({ tx, rows, olderThan, strict = false, commitGuard = null }) {
  if (!Array.isArray(rows) || rows.length > 500 || !Number.isFinite(new Date(olderThan).getTime())) throw new TypeError("Invalid bounded archive selection");
  if (commitGuard) await commitGuard(tx);
  const agencies = [...new Set(rows.map(row => row.agencyId))].sort();
  const liveAgencies = new Set();
  for (const agencyId of agencies) {
    const lifecycle = await lockAgencyLifecycleBarrier({ db: tx, agencyId });
    if (lifecycle.row && !lifecycle.row.deletedAt) {
      // The lifecycle barrier is already held; take the billing row lock before
      // creator rows without repeating the lifecycle queries for this agency.
      const admitted = await tx.$queryRawUnsafe('SELECT "id" FROM "Agency" WHERE "id"=$1 FOR SHARE', agencyId);
      if (admitted.length) liveAgencies.add(agencyId);
    }
  }
  const creatorIds = [...new Set(rows.filter(row => liveAgencies.has(row.agencyId)).map(row => row.creatorId))].sort();
  const creators = creatorIds.length ? await tx.$queryRawUnsafe('SELECT "id", "agencyId", "deletedAt" FROM "CreatorAccount" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR SHARE', creatorIds) : [];
  const liveCreators = new Map(creators.filter(row => !row.deletedAt).map(row => [row.id, row.agencyId]));
  const eligible = rows.filter(row => liveCreators.get(row.creatorId) === row.agencyId);
  // Join execution before taking candidate/delivery rows or reading Bump
  // consumers. The fence remains held until the proof deletion commits.
  const proofCreators = [...new Set(eligible.filter(row => row.moduleKey === 'sfs' || isBumpSendProof(row)).map(row => row.creatorId))].sort();
  await require('./automation-write-commit-fence-service').lockAutomationWriteCommitFences({
    db: tx, scopes: proofCreators.map(creatorId => ({ agencyId: liveCreators.get(creatorId), creatorId })),
  });
  // SFS settlement locks candidate before delivery. Preserve that order and
  // retain missing/malformed candidate proofs conservatively.
  const candidateIds = [...new Set(eligible.filter(row=>isSfsFollowProof(row)).map(sfsCandidateId).filter(Boolean))].sort();
  const lockedCandidates = candidateIds.length ? await tx.$queryRawUnsafe('SELECT "id" FROM "SfsTargetCandidate" WHERE "id" = ANY($1::text[]) ORDER BY "id" FOR SHARE', candidateIds) : [];
  const knownCandidates = new Set(lockedCandidates.map(row => row.id));
  const manifest = eligible.map(row => ({ id: row.id, agencyId: row.agencyId, creatorId: row.creatorId, expectedUpdatedAt: row.updatedAt }));
  const locked = manifest.length ? await tx.$queryRawUnsafe(`
    SELECT d.* FROM "AutomationDelivery" d JOIN jsonb_to_recordset($1::jsonb)
      AS m(id text, "agencyId" text, "creatorId" text, "expectedUpdatedAt" timestamp)
      ON d."id"=m.id AND d."agencyId"=m."agencyId" AND d."creatorId"=m."creatorId" AND d."updatedAt"=m."expectedUpdatedAt"
    ORDER BY d."id" FOR UPDATE OF d`, JSON.stringify(manifest)) : [];
  const proofSafe = locked.filter(row => !isSfsFollowProof(row) || knownCandidates.has(sfsCandidateId(row)));
  const partition = await partitionAutomationDeliveryHardDeleteCandidates({ db: tx, rows: proofSafe });
  const ids = partition.deletable.map(row => row.id);
  const deletedRows = ids.length ? await tx.$queryRawUnsafe(`
    DELETE FROM "AutomationDelivery" d WHERE d."id" = ANY($1::text[])
      AND d."originKind" = 'AUTOMATION' AND d."status" IN ('COMPLETED','FAILED','SKIPPED','CANCELED')
      AND d."finishedAt" IS NOT NULL AND d."finishedAt" < $2::timestamp
      AND d."failureCode" IS DISTINCT FROM 'outcome_unresolved_do_not_retry'
      AND d."result"->>'outcomeState' IS DISTINCT FROM 'UNRESOLVED_DO_NOT_RETRY'
      AND (d."remoteLifecycleState" IS NULL OR d."remoteLifecycleState" = 'SETTLED')
      AND (d."actionType" <> 'MASS_QUEUE_CREATE' OR d."intentAcknowledgedAt" IS NOT NULL)
    RETURNING d.*`, ids, new Date(olderThan)) : [];
  if (strict && deletedRows.length !== rows.length) throw adminError("ADMIN_ARCHIVE_SELECTION_CHANGED", "Selection changed, is outside scope, or contains protected/live records; reload before archiving", 409);
  const groups = groupDeliveriesForArchive(deletedRows).sort((a,b) => JSON.stringify([a.creatorId,a.moduleKey,a.actionType,a.periodStart]).localeCompare(JSON.stringify([b.creatorId,b.moduleKey,b.actionType,b.periodStart])));
  if (groups.length) {
    // The existing monthly table stores technical terminal counts. For
    // LIKE_POST, liked now measures actual likes and completed includes both
    // new and pre-existing reactions. Unknown outcomes stay in the live table.
    const data = groups.map(({ unknown, already, ...group }) => ({ ...group, completed: group.completed + already, id: "ama_" + createHash("sha256").update(JSON.stringify([group.creatorId, group.moduleKey, group.actionType, group.periodStart])).digest("hex") }));
    const counters = Object.keys(counterShape()).filter(key => key !== "unknown" && key !== "already");
    const names = ['id','agencyId','creatorId','moduleKey','actionType','periodStart','firstAt','lastAt',...counters];
    const quoted = names.map(name => '"' + name + '"').join(',');
    const types = names.map(name => '"' + name + '" ' + (counters.includes(name) ? 'integer' : ['periodStart','firstAt','lastAt'].includes(name) ? 'timestamp' : 'text')).join(',');
    const increments = counters.map(name => '"' + name + '" = a."' + name + '" + EXCLUDED."' + name + '"').join(',');
    const written = await tx.$queryRawUnsafe(`
      INSERT INTO "AutomationMonthlyAggregate" AS a (${quoted},"createdAt","updatedAt")
      SELECT ${quoted}, clock_timestamp(), clock_timestamp() FROM jsonb_to_recordset($1::jsonb) AS g(${types})
      ORDER BY "creatorId","moduleKey","actionType","periodStart"
      ON CONFLICT ("creatorId","moduleKey","actionType","periodStart") DO UPDATE SET ${increments},
        "firstAt"=LEAST(a."firstAt",EXCLUDED."firstAt"), "lastAt"=GREATEST(a."lastAt",EXCLUDED."lastAt"), "updatedAt"=clock_timestamp()
      WHERE a."agencyId"=EXCLUDED."agencyId" RETURNING a."id"`, JSON.stringify(data));
    if (written.length !== groups.length) throw adminError("AUTOMATION_ARCHIVE_SCOPE_CONFLICT", "Archive agency differs from its creator; explicit repair is required", 409);
  }
  if (commitGuard) await commitGuard(tx);
  return { archived: deletedRows.length, aggregateUpdates: groups.length, protected: rows.length - deletedRows.length };
}

async function compactAutomationDeliveries({ olderThan, batchSize = 500, db = null, commitGuard = null }) {
  db = db || require("../prisma");
  let archived = 0;
  let aggregateUpdates = 0;
  const take = Math.max(1, Math.min(500, Math.floor(Number(batchSize) || 500)));
  let cursor = null;
  let batches = 0;
  let hasMore = false;
  for (; batches < 4; batches += 1) {
    const lifecycleGuards = [
      withoutMarker("outcomeState", "UNRESOLVED_DO_NOT_RETRY"),
      { OR: [{ failureCode: null }, { failureCode: { not: "outcome_unresolved_do_not_retry" } }] },
      { OR: [{ remoteLifecycleState: null }, { remoteLifecycleState: "SETTLED" }] },
      { OR: [{ actionType: { not: "MASS_QUEUE_CREATE" } }, { intentAcknowledgedAt: { not: null } }] },
    ];
    if (cursor) lifecycleGuards.push({
      OR: [
        { finishedAt: { gt: cursor.finishedAt, lt: olderThan } },
        { finishedAt: cursor.finishedAt, id: { gt: cursor.id } },
      ],
    });
    const rows = await db.automationDelivery.findMany({
      where: {
        originKind: "AUTOMATION",
        status: { in: TERMINAL_STATUSES },
        AND: lifecycleGuards,
        finishedAt: { not: null, lt: olderThan },
      },
      orderBy: [{ finishedAt: "asc" }, { id: "asc" }],
      take,
      select: {
        id: true,
        agencyId: true,
        creatorId: true,
        moduleKey: true,
        actionType: true,
        payload: true,
        generation: true,
        fanId: true,
        targetId: true,
        status: true,
        result: true,
        createdAt: true,
        updatedAt: true,
        finishedAt: true,
      },
    });
    if (!rows.length) { hasMore = false; break; }
    cursor = { finishedAt: rows[rows.length - 1].finishedAt, id: rows[rows.length - 1].id };
    const committed = await runRootCommit(db, ({ tx }) => archiveAutomationDeliveryBatch({ tx, rows, olderThan, commitGuard }), { profile: "RETENTION_MUTATION", authority: { kind: "RETENTION_ARCHIVE" } });
    archived += committed.archived;
    aggregateUpdates += committed.aggregateUpdates;
    hasMore = rows.length >= take;
    if (!hasMore) break;
  }
  return { label: "automationDelivery.compacted", archived, deleted: archived, aggregateUpdates, hasMore };
}

function normalizeRange({ from = null, to = null, months = 12 } = {}) {
  const end = to ? new Date(to) : new Date();
  const start = from ? new Date(from) : new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - Math.max(1, Math.min(60, Number(months) || 12)) + 1, 1));
  if (!Number.isFinite(start.getTime()) || !Number.isFinite(end.getTime()) || start > end) {
    const error = new Error("Invalid metrics date range");
    error.code = "INVALID_DATE_RANGE";
    error.status = 400;
    throw error;
  }
  return { start, end };
}

// Both APIs use the same classification. The raw TIMESTAMP columns hold UTC.
// Explicit conversions keep the database session timezone out of the buckets.
function metricRows(tx, filter, start, end, timezone = null) {
  return tx.$queryRawUnsafe(`SELECT "moduleKey",to_char(("finishedAt" AT TIME ZONE 'UTC') AT TIME ZONE $5, $6) period,
      count(*)::bigint total,
      count(*) FILTER(WHERE status='COMPLETED' AND NOT existing_like)::bigint completed,
      count(*) FILTER(WHERE status='FAILED' AND NOT unresolved)::bigint failed,
      count(*) FILTER(WHERE unresolved)::bigint "unknown",
      count(*) FILTER(WHERE existing_like)::bigint already,
      count(*) FILTER(WHERE status='SKIPPED')::bigint skipped,
      count(*) FILTER(WHERE status='CANCELED')::bigint canceled,
      count(*) FILTER(WHERE status='COMPLETED' AND "actionType"='SEND_MESSAGE')::bigint sent,
      count(*) FILTER(WHERE NOT unresolved AND NOT existing_like AND (result->>'replied'='true' OR result->>'code'='replied'))::bigint replied,
      count(*) FILTER(WHERE status='COMPLETED' AND "actionType" IN ('FOLLOW_BACK','FOLLOW_FAN','SFS_FOLLOW_TARGET'))::bigint followed,
      count(*) FILTER(WHERE status='COMPLETED' AND "actionType" IN ('UNFOLLOW_FAN','SFS_UNFOLLOW_TARGET'))::bigint unfollowed,
      count(*) FILTER(WHERE status='COMPLETED' AND NOT existing_like AND "actionType" IN ('LIKE_POST','SFS_LIKE_COMMENT'))::bigint liked,
      count(*) FILTER(WHERE status='COMPLETED' AND "actionType"='SFS_COMMENT_POST')::bigint commented
      FROM (
        SELECT "moduleKey", "finishedAt", status, "actionType", result,
          status='FAILED' AND COALESCE("failureCode"='outcome_unresolved_do_not_retry'
            OR result->>'outcomeState'='UNRESOLVED_DO_NOT_RETRY',false) AS unresolved,
          status='COMPLETED' AND "actionType"='LIKE_POST' AND COALESCE("failureCode"='already_liked'
            OR result->>'code'='already_liked' OR result->>'validationCode'='already_liked',false) AS existing_like
        FROM "AutomationDelivery" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "originKind"='AUTOMATION'
        AND status IN ('COMPLETED','FAILED','SKIPPED','CANCELED') AND "finishedAt">=($3::timestamptz AT TIME ZONE 'UTC')
        AND "finishedAt"<=($4::timestamptz AT TIME ZONE 'UTC')
        AND ($7::text IS NULL OR "moduleKey"=$7)
        AND ($8::text IS NULL OR "actionType"=$8)
        AND ($9::text IS NULL OR "claimedByDeviceId"=$9)
        AND ($10::text IS NULL OR "fanId" ILIKE '%' || $10 || '%' OR "targetId" ILIKE '%' || $10 || '%')
      ) outcomes
      WHERE $11::text IS NULL OR $11 = CASE WHEN unresolved THEN 'UNKNOWN'
        WHEN existing_like THEN 'ALREADY_LIKED' ELSE status END
      GROUP BY "moduleKey",period`, filter.agencyId, filter.creatorId, start, end,
    timezone || "UTC", timezone ? "YYYY-MM-DD" : "YYYY-MM",
    filter.moduleKey || null, filter.actionType || null, filter.deviceId || null,
    filter.fan || null, filter.status || null);
}

function archiveSpan(row) {
  const start = monthStart(row.periodStart);
  const end = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 1) - 1);
  // Older aggregates may lack one or both bounds. Never infer a shorter
  // covered interval than the one we can prove.
  const first = row.firstAt ? new Date(row.firstAt) : start;
  const last = row.lastAt ? new Date(row.lastAt) : end;
  if (first >= start && last <= end && first <= last) return { first, last };
  return { first: start, last: end };
}

function archiveCounters(row, status = null) {
  // The archive stores the technical count as completed, and only new
  // LIKE_POST reactions as liked. Unknown outcomes are never compacted.
  const already = row.actionType === "LIKE_POST" ? Math.max(0, row.completed - row.liked) : 0;
  const all = addCounters(counterShape(), { ...row, already, completed: row.completed - already });
  if (!status) return all;
  const outcome = { ALREADY_LIKED: "already", COMPLETED: "completed", FAILED: "failed",
    UNKNOWN: "unknown", SKIPPED: "skipped", CANCELED: "canceled" }[status];
  const filtered = counterShape();
  filtered.total = filtered[outcome] = all[outcome];
  if (outcome === "completed") {
    for (const key of ["sent", "followed", "unfollowed", "liked", "commented"]) filtered[key] = all[key];
  }
  return filtered;
}

async function historyDays(tx, agencyId, period) {
  const { now, timezone } = await require("./automation-daily-quota-service").readAutomationReportClock({ db: tx, agencyId });
  // Generate local dates, then convert BOTH edges independently. Subtracting
  // 24-hour durations would skip or duplicate data on 23/25-hour days.
  const rows = await tx.$queryRawUnsafe(`
    WITH agency AS (SELECT date_trunc('day', $1::timestamptz AT TIME ZONE $2) AS today)
    SELECT to_char(d,'YYYY-MM-DD') AS day, d AT TIME ZONE $2 AS "from",
      (d + interval '1 day') AT TIME ZONE $2 AS "toExclusive"
    FROM agency, generate_series(CASE $3::text
      WHEN 'today' THEN today WHEN 'week' THEN date_trunc('week', today)
      WHEN 'month' THEN date_trunc('month', today)
      WHEN 'last7' THEN today - interval '6 days'
      WHEN 'last30' THEN today - interval '29 days' END,
      today, interval '1 day') AS dates(d) ORDER BY d`, now, timezone, period);
  if (!rows.length) throw adminError("AUTOMATION_HISTORY_PERIOD_INVALID", "Выберите период отчёта", 400);
  const series = rows.map(row => ({ day: row.day, from: new Date(row.from),
    toExclusive: new Date(row.toExclusive), summary: counterShape() }));
  return { timezone, series, from: series[0].from, toExclusive: series.at(-1).toExclusive };
}

async function getAutomationHistoryPage({ db = null, period, ...input }) {
  const { agencyId, creatorId, moduleKey, actionType, deviceId, status } = input;
  if (!agencyId || !creatorId || input.view !== "history") {
    throw adminError("AUTOMATION_HISTORY_SCOPE_REQUIRED", "Для отчёта выберите историю одной модели.", 400);
  }
  const fan = require("./automation-search").automationSearch(input.fan);
  const filter = { ...input, fan };
  return runDbTransaction(db || require("../prisma"), async tx => {
    const calendar = await historyDays(tx, agencyId, period);
    const { timezone, from, toExclusive, series } = calendar;
    const page = await require("./automation-action-delivery-service").listActionDeliveries({
      ...filter, db: tx, finishedAt: { gte: from, lt: toExclusive },
    });
    const through = new Date(toExclusive.getTime() - 1); // Prisma timestamp(3)
    const live = await metricRows(tx, filter, from, through, timezone);
    const archived = await tx.automationMonthlyAggregate.findMany({
      where: { agencyId, creatorId, periodStart: { gte: monthStart(from), lte: through },
        ...(moduleKey ? { moduleKey } : {}), ...(actionType ? { actionType } : {}) },
    });

    const summary = counterShape(), byModule = Object.create(null);
    function include(key, counters) {
      addCounters(summary, counters);
      addCounters(byModule[key] ||= counterShape(), counters);
    }
    const days = new Map(series.map(day => [day.day, day]));
    for (const row of live) {
      include(row.moduleKey, row);
      addCounters(days.get(row.period).summary, row);
    }
    if (summary.total !== page.count) {
      throw adminError("AUTOMATION_HISTORY_COUNT_MISMATCH", "Итоги и список действий расходятся. Обновите отчёт.", 409);
    }

    let exact = true, archivedCount = 0;
    for (const row of archived) {
      const { first, last } = archiveSpan(row);
      if (last < from || first >= toExclusive) continue;
      const counters = archiveCounters(row, status);
      if (!counters.total) continue;
      // The archive has module/action dimensions, but no fan or device.
      const covered = first >= from && last < toExclusive && !fan && !deviceId;
      if (covered) {
        include(row.moduleKey, counters);
        archivedCount += counters.total;
      } else exact = false;
      for (const day of series) {
        if (last < day.from || first >= day.toExclusive || !day.summary) continue;
        if (covered && first >= day.from && last < day.toExclusive) addCounters(day.summary, counters);
        else day.summary = null; // no invented per-day allocation of a monthly total
      }
    }
    const coverage = { exact, chartExact: series.every(day => day.summary !== null),
      archivedCount: exact ? archivedCount : null, detailComplete: exact && !archivedCount };
    return { ...page, history: { ...calendar, period, coverage,
      summary: exact ? summary : null, byModule: exact ? byModule : {} } };
  }, { isolationLevel: "RepeatableRead", maxWait: 5000, timeout: 15000 });
}

async function getAutomationMetrics({ agencyId, creatorId, from = null, to = null, months = 12, db = null }) {
  db = db || require("../prisma");
  const { start, end } = normalizeRange({ from, to, months });
  const [archived, liveRows, failures] = await runDbTransaction(db, tx => Promise.all([
    tx.automationMonthlyAggregate.findMany({
      where: { agencyId, creatorId, periodStart: { gte: monthStart(start), lte: end } },
      orderBy: [{ periodStart: "asc" }, { moduleKey: "asc" }, { actionType: "asc" }],
    }),
    metricRows(tx, { agencyId, creatorId }, start, end),
    tx.automationDelivery.groupBy({
      by: ["moduleKey", "failureCode"],
      where: { agencyId, creatorId, originKind: "AUTOMATION", ...knownFailureWhere(), finishedAt: { gte: start, lte: end } },
      _count: { _all: true },
    }),
  ]), { isolationLevel: "RepeatableRead", maxWait: 5000, timeout: 15000 });

  const summary = counterShape();
  const byModule = {};
  const byMonth = {};
  const add = (moduleKey, period, counters) => {
    addCounters(summary, counters);
    byModule[moduleKey] = addCounters(byModule[moduleKey] || counterShape(), counters);
    byMonth[period] = addCounters(byMonth[period] || counterShape(), counters);
  };

  const coarse = [];
  let archivedMonths = 0;
  for (const row of archived) {
    const { first, last } = archiveSpan(row);
    if (last < start || first > end) continue;
    archivedMonths++;
    if (start <= first && end >= last) {
      add(row.moduleKey, monthStart(row.periodStart).toISOString().slice(0,7), archiveCounters(row));
    } else coarse.push({ moduleKey: row.moduleKey, actionType: row.actionType, from: first, to: last });
  }
  for (const row of liveRows) add(row.moduleKey, row.period, row);
  const exact = coarse.length === 0;

  return {
    ok: true,
    range: { from: start, to: end },
    coverage: { exact, reason: exact ? null : "ARCHIVED_MONTH_PARTIAL_RANGE", coarsePeriods: coarse },
    // The exact subtotal remains explicit; it is never labelled as the whole range.
    knownSubtotal: { summary, byModule },
    summary: exact ? summary : null,
    byModule: exact ? byModule : {},
    byMonth: Object.entries(exact ? byMonth : {}).sort(([a], [b]) => a.localeCompare(b)).map(([period, counters]) => ({ period, ...counters })),
    archivedMonths,
    recentFailureCodes: failures
      .map((row) => ({ moduleKey: row.moduleKey, failureCode: row.failureCode || "unknown", count: row._count._all }))
      .sort((a, b) => b.count - a.count || a.moduleKey.localeCompare(b.moduleKey))
      .slice(0, 25),
  };
}


async function listAutomationAudit({ agencyId, creatorId, moduleKey = null, cursor = null, limit = 100, db = null }) {
  db = db || require("../prisma");
  const take = Math.max(1, Math.min(250, Number(limit) || 100));
  const scope = createHash("sha256").update(JSON.stringify([agencyId,creatorId,moduleKey || null])).digest("hex").slice(0,24);
  let after = null;
  if (cursor) {
    try {
      if (typeof cursor !== "string" || !cursor.startsWith("audit.v1.") || cursor.length > 2048) throw new Error();
      const bytes = Buffer.from(cursor.slice(9), "base64url");
      if (bytes.toString("base64url") !== cursor.slice(9)) throw new Error();
      after = JSON.parse(bytes.toString("utf8"));
      if (after.scope !== scope || typeof after.id !== "string" || !after.id || after.id.length > 180
        || typeof after.at !== "string" || new Date(after.at).toISOString() !== after.at) throw new Error();
    } catch { throw Object.assign(new Error("Invalid audit cursor; reload from the first page"), { code:"AUTOMATION_AUDIT_CURSOR_INVALID",status:400 }); }
  }
  const where = {
    agencyId,
    action: { startsWith: "automation." },
    NOT: { action: { startsWith: "automation.mutation." } },
    OR: [
      { targetId: creatorId, NOT: { targetType: "template" } },
      { targetId: creatorId, targetType: null },
      { action: "automation.control.updated", targetType: "workspace", targetId: agencyId },
      { metadata: { path: ["creatorId"], equals: creatorId } },
    ],
    AND: after ? [{ OR: [{ createdAt: { lt: new Date(after.at) } }, { createdAt: new Date(after.at), id: { lt: after.id } }] }] : [],
  };
  if (moduleKey) {
    where.AND.push({ metadata: { path: ["moduleKey"], equals: moduleKey } });
  }
  const rows = await db.auditLog.findMany({
    where,
    include: { actor: { select: { id: true, email: true, name: true } } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: take + 1,
  });
  const more = rows.length > take;
  rows.length = Math.min(rows.length,take);
  const last = rows.at(-1);
  return {
    ok: true,
    items: rows.map((row) => ({
      id: row.id, action: row.action, targetType: row.targetType, targetId: row.targetId,
      metadata: row.metadata || {}, createdAt: row.createdAt,
      actor: row.actor ? { id: row.actor.id, email: row.actor.email, name: row.actor.name } : null,
    })),
    nextCursor: more && last ? "audit.v1." + Buffer.from(JSON.stringify({scope,at:last.createdAt.toISOString(),id:last.id})).toString("base64url") : null,
  };
}
module.exports = {
  TERMINAL_STATUSES,
  monthStart,
  counterShape,
  classifyAutomationDelivery,
  addCounters,
  groupDeliveriesForArchive,
  archiveAutomationDeliveryBatch,
  compactAutomationDeliveries,
  normalizeRange,
  getAutomationMetrics,
  getAutomationHistoryPage,
  listAutomationAudit,
};
