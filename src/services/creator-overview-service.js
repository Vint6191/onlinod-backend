"use strict";

const prisma = require("../prisma");
const { readCreatorLedgerOverview } = require("./creator-analytics-ledger-service");
const { normalizeCreatorOverviewRangeKey } = require("./analytics-range-contract");
const { evaluateDurableCollectorState, stateVocabulary } = require("./analytics-state-evaluator");
const { evaluateCampaignCollectionState } = require("./campaign-freshness-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const {
  NOTIFICATION_COLLECTION_FRESHNESS_MS,
  FINANCIAL_COLLECTION_FRESHNESS_MS,
  trustedCollectionTimestamp,
} = require("./analytics-freshness-policy");

const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVITY_RETENTION_DAYS = 30;

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function text(value, max = 500) {
  if (value === null || value === undefined) return null;
  const out = String(value).trim();
  return out ? out.slice(0, max) : null;
}
function number(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}
function int(value) {
  return Math.max(0, Math.floor(number(value)));
}
function cents(value) {
  return Math.round(number(value));
}
function iso(value) {
  if (!value) return null;
  const d = value instanceof Date ? value : new Date(value);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}
const { deriveJobPhase } = require("./job-phase");

const JOB_LABELS = Object.freeze({
  catchup_notifications_scan: "Activity history",
  financial_transactions_scan: "Financial history",
  fetch_campaigns: "Campaigns",
  fetch_earnings: "Earnings analytics",
  fan_data_point_refresh: "Fan data",
  subscriber_directory_scan: "Subscribers directory",
  dialog_intelligence_scan: "Dialog history",
  vault_unsorted_scan: "Media catalog",
  traffic_sources_scan: "Traffic sources",
  likes_content_discovery: "Content discovery",
  sfs_target_discovery: "SFS discovery",
  sfs_target_scan: "SFS scan",
});

function jobLabel(jobKey, params = {}) {
  if (jobKey === "dialog_intelligence_scan" && ["targeted", "reconcile"].includes(params.mode)) return "Message reconciliation";
  if (jobKey === "financial_transactions_scan" && params.moneyResolutionVersion === 1) return "Transaction verification";
  const base = JOB_LABELS[jobKey] || String(jobKey || "Background task").replaceAll("_", " ");
  const syncKind = text(params.analyticsSyncKind, 40);
  const mode = text(params.financialMode || params.campaignMode || params.notificationMode, 40);
  if (syncKind === "initial") return `Initial sync · ${base}`;
  if (syncKind === "catchup" || mode === "catchup") return `Catch-up · ${base}`;
  return base;
}

function progressSnapshot(progress) {
  const row = object(progress);
  let percent = Number(row.percent);
  if (!Number.isFinite(percent)) {
    const current = Number(row.current ?? row.processed ?? row.completed ?? row.fetched ?? row.pages);
    const total = Number(row.total ?? row.requested ?? row.discovered ?? row.totalPages);
    if (Number.isFinite(current) && Number.isFinite(total) && total > 0) percent = current / total * 100;
  }
  if (!Number.isFinite(percent)) percent = 0;
  percent = Math.max(0, Math.min(100, Math.round(percent * 10) / 10));
  const message = text(row.message || row.phase || row.stage || row.waitReason, 500);
  const current = Number(row.current ?? row.processed ?? row.completed ?? row.fetched ?? row.pages);
  const total = Number(row.total ?? row.requested ?? row.discovered ?? row.totalPages);
  return {
    percent,
    message,
    current: Number.isFinite(current) && current >= 0 ? Math.floor(current) : null,
    total: Number.isFinite(total) && total >= 0 ? Math.floor(total) : null,
  };
}

async function readCreatorCurrentTask({ db = prisma, creatorId }) {
  const now = await dbAuthorityNow({ db });
  const initialCollection = await require("./initial-collection-readiness-service").readInitialCollectionReadiness({ db, creatorId, now });
  const first = await db.jobInstance.findFirst({
    where: { creatorId, status: { in: ["CLAIMED", "PUBLISHING"] } },
    orderBy: [{ lastProgressAt: { sort: "desc", nulls: "last" } }, { priority: "desc" }, { claimedAt: { sort: "desc", nulls: "last" } }],
  });
  const live = first && deriveJobPhase(first, now).leaseExpired ? await db.jobInstance.findFirst({
    where: { creatorId, OR: [{ status: "CLAIMED", leaseUntil: { gt: now } }, { status: "PUBLISHING" }] },
    orderBy: [{ lastProgressAt: { sort: "desc", nulls: "last" } }, { priority: "desc" }, { claimedAt: { sort: "desc", nulls: "last" } }],
  }) : null;
  const job = live || first || await db.jobInstance.findFirst({
    where: { creatorId, status: { in: ["PAUSED", "SCHEDULED"] } },
    orderBy: [{ priority: "desc" }, { nextRunAt: "asc" }, { createdAt: "asc" }],
  });
  if (!job) {
    const problem = initialCollection.sources.find(source => ["STOPPED", "PARTIAL", "VERIFICATION_FAILED"].includes(source.state));
    return { active: false, status: problem ? "PARTIAL" : initialCollection.ready ? "IDLE" : "WAITING",
      label: initialCollection.ready ? "Initial data collection complete" : "Initial data collection incomplete",
      error: problem?.reason || null, initialCollection,
      progress: { percent: initialCollection.completed / initialCollection.total * 100,
        message: problem?.reason || (initialCollection.ready ? "Required sources have saved results" : "Waiting for required source results"),
        current: initialCollection.completed, total: initialCollection.total } };
  }
  const params = object(job.params);
  const progress = progressSnapshot(job.progress);
  return {
    initialCollection,
    ...deriveJobPhase(job, now),
    id: job.id,
    jobKey: job.jobKey,
    label: jobLabel(job.jobKey, params),
    mode: text(params.analyticsSyncKind || params.financialMode || params.campaignMode || params.notificationMode || params.mode, 80),
    stage: text(params.analyticsSyncStage, 80),
    progress,
    startedAt: iso(job.startedAt || job.claimedAt),
    lastProgressAt: iso(job.lastProgressAt),
    scheduledAt: iso(job.scheduledAt),
    nextRunAt: iso(job.nextRunAt),
    error: text(job.lastError, 2000),
  };
}

async function readCreatorTaskActivityDays({ db = prisma, creatorId, now = new Date(), authorityResolved = false }) {
  if (!authorityResolved) now = await dbAuthorityNow({ db, fallbackNow: now });
  const cutoff = new Date(now.getTime() - ACTIVITY_RETENTION_DAYS * DAY_MS);
  if (typeof db?.$queryRawUnsafe === "function") {
    try {
      const rows = await db.$queryRawUnsafe(`
        SELECT to_char("updatedAt"::date, 'YYYY-MM-DD') AS day
        FROM "CreatorTaskActivity"
        WHERE "creatorId" = $1 AND "updatedAt" >= $2
        GROUP BY 1
        ORDER BY 1 DESC
        LIMIT 30
      `, creatorId, cutoff);
      return (rows || []).map((row) => text(row.day, 10)).filter(Boolean);
    } catch {
      // Rolling deploy fallback below.
    }
  }
  if (!db?.creatorTaskActivity?.findMany) {
    throw new Error("CreatorTaskActivity Prisma delegate is required by the current Creator Overview contract");
  }
  const rows = await db.creatorTaskActivity.findMany({
    where: { creatorId, updatedAt: { gte: cutoff } },
    orderBy: [{ updatedAt: "desc" }],
    take: 5000,
    select: { updatedAt: true },
  });
  return [...new Set(rows.map((row) => iso(row.updatedAt)?.slice(0, 10)).filter(Boolean))].slice(0, 30);
}

// Activity remains the ordered, retained source. Load only outcome coordinates
// of the selected rows. Do not send provider values or page snapshots to UI.
async function activityEvidence(db, creatorId, rows) {
  const keys = new Set(["fan_data_point_refresh", "likes_content_discovery", "sfs_target_discovery", "fetch_earnings"]);
  const ids = rows.filter(row => keys.has(row.jobKey) || ["CLAIMED", "SCHEDULED"].includes(row.status)).map(row => row.jobId);
  if (ids.length === 0 || typeof db.$queryRawUnsafe !== "function") return new Map();
  const found = await db.$queryRawUnsafe(`
    SELECT id,"creatorId","agencyId","jobKey",status,"nextRunAt","leaseUntil",
      jsonb_build_object('driverPhase', continuation->>'driverPhase') AS continuation,
      CASE WHEN jsonb_typeof(params->'fanIds')='array' THEN jsonb_array_length(params->'fanIds') END AS "fanCount",
      jsonb_build_object('refreshFields',params->'refreshFields') AS params,
      jsonb_build_object('coverage',result->'coverage','complete',result->'complete','requested',result->'requested',
       'errors',result->'errors','failures',CASE WHEN jsonb_typeof(result->'failures')='array' THEN
        jsonb_build_object('length',jsonb_array_length(result->'failures')) END,'unavailable',result->'unavailable','refreshed',result->'refreshed',
       'reused',result->'reused','reusedUnavailable',result->'reusedUnavailable',
       'retryAt',result->'retryAt') AS result
    FROM "JobInstance" WHERE "creatorId"=$1 AND id=ANY($2::text[])`, creatorId, ids);
  return new Map(found.map(row => [row.id, row]));
}

function activityOutcome(row, job, now) {
  const same = job && job.jobKey === row.jobKey && job.agencyId === row.agencyId &&
    job.creatorId === row.creatorId && job.status === row.status;
  const result = object(same ? job.result : null);
  const fanData = row.jobKey === "fan_data_point_refresh";
  const proof = object(result.coverage);
  const isTerminal = ["DONE","PARTIAL","FAILED"].includes(row.status);
  const phase = deriveJobPhase(same ? { ...job, lastError: row.lastError } : row, now);
  let status = phase.status === "DONE" ? "COMPLETE" : phase.status;
  const coverage = isTerminal && Object.keys(proof).length
    ? { requested: int(proof.requested ?? proof.total), confirmed: int(proof.confirmed),
        failed: int(proof.failed), unavailable: int(proof.unavailable), partial: int(proof.partial), quarantined: int(proof.quarantined) }
    : null;
  if (fanData && row.status === "DONE") {
    // Older workers could report complete=false after exhausting all five
    // requests. A 404/410 is a confirmed observation, not a transport error.
    const failed = int(coverage?.failed ?? result.errors);
    const unavailable = int(coverage?.unavailable ?? result.unavailable);
    const confirmed = int(coverage?.confirmed ?? result.refreshed) +
      (coverage ? 0 : Math.max(0, int(result.reused) - int(result.reusedUnavailable)));
    if (failed || proof.status === "FAILED" || proof.status === "PARTIAL")
      status = (confirmed || unavailable || proof.status === "PARTIAL") ? "PARTIAL" : "FAILED";
    else if (unavailable || proof.status === "UNAVAILABLE") status = "UNAVAILABLE";
    else {
      const fanCount = same ? int(job.fanCount) : 0;
      const proven = coverage
        ? proof.status === "COMPLETE" && result.complete !== false && confirmed > 0 && confirmed === coverage.requested &&
          (!fanCount || confirmed === fanCount)
        : fanCount > 0 && require("./fan-point-coverage").legacyCovered(result, fanCount, object(job.params));
      if (!proven) status = "PARTIAL";
    }
  }
  const retryAt = same && ["PUBLISHING", "SCHEDULED"].includes(row.status) && row.lastError
    ? iso(job.nextRunAt) : iso(proof.retryAt || result.retryAt);
  return { ...phase, status, coverage, retryAt: phase.retryAt || retryAt };
}

async function readCreatorTaskActivity({ db = prisma, creatorId, now = new Date(), day = null, limit = 240, authorityResolved = false }) {
  if (!authorityResolved) now = await dbAuthorityNow({ db, fallbackNow: now });
  const cutoff = new Date(now.getTime() - ACTIVITY_RETENTION_DAYS * DAY_MS);
  const take = Math.max(1, Math.min(5000, Number(limit) || 240));
  const where = { creatorId, updatedAt: { gte: cutoff } };
  if (day && /^\d{4}-\d{2}-\d{2}$/.test(String(day))) {
    const start = new Date(`${day}T00:00:00.000Z`);
    const end = new Date(start.getTime() + DAY_MS);
    where.updatedAt = { gte: start, lt: end };
  }
  if (!db?.creatorTaskActivity?.findMany) {
    throw new Error("CreatorTaskActivity Prisma delegate is required by the current Creator Overview contract");
  }
  const rows = await db.creatorTaskActivity.findMany({ where, orderBy: [{ updatedAt: "desc" }, { id: "desc" }], take });
  const evidence = await activityEvidence(db, creatorId, rows);
  return rows.map((row) => {
    const params = { analyticsSyncKind: row.mode, analyticsSyncStage: row.stage };
    // The list is selected and ordered by its last status update. Use the same
    // timestamp for its displayed day; completion remains available separately.
    const at = row.updatedAt || row.completedAt || row.startedAt || row.createdAt;
    return {
      id: row.id,
      jobId: row.jobId,
      jobKey: row.jobKey,
      label: jobLabel(row.jobKey, params),
      ...activityOutcome(row, evidence.get(row.jobId), now),
      mode: row.mode || null,
      stage: row.stage || null,
      detail: text(row.detail, 500),
      error: text(row.lastError, 2000),
      startedAt: iso(row.startedAt),
      completedAt: iso(row.completedAt),
      at: iso(at),
      day: iso(at)?.slice(0, 10) || null,
      durationMs: row.startedAt && row.completedAt
        ? Math.max(0, new Date(row.completedAt).getTime() - new Date(row.startedAt).getTime())
        : null,
    };
  });
}

function subscriptionSummary(groups) {
  const out = { newSubscribers: 0, paidStarts: 0, freeStarts: 0, unknownStarts: 0, renewals: 0, expired: 0, autoRenewDisabled: 0, refunded: 0 };
  for (const row of groups || []) {
    const type = String(row.eventType || "").toUpperCase();
    const count = int(row?._count?._all);
    if (type.startsWith("SUBSCRIBED_")) out.newSubscribers += count;
    if (type === "SUBSCRIBED_PAID") out.paidStarts += count;
    if (type === "SUBSCRIBED_FREE") out.freeStarts += count;
    if (type === "SUBSCRIBED_UNKNOWN") out.unknownStarts += count;
    if (type === "RENEWED") out.renewals += count;
    if (type === "EXPIRED") out.expired += count;
    if (type === "AUTO_RENEW_DISABLED") out.autoRenewDisabled += count;
    if (type === "REFUNDED") out.refunded += count;
  }
  return out;
}

function normalizeTransactionType(type) {
  const value = String(type || "other").trim().toLowerCase();
  if (value === "message" || value === "chat_message" || value === "chat_messages") return "messages";
  if (value === "tip" || value === "tips") return "tips";
  if (value.startsWith("subscription")) return "subscriptions";
  if (value === "post") return "posts";
  if (value === "stream" || value === "streams") return "streams";
  return "other";
}

function financeSummary(groups) {
  const types = new Map();
  let grossCents = 0;
  let netCents = 0;
  let transactions = 0;
  let refundGrossCents = 0;
  let refundNetCents = 0;
  let refundTransactions = 0;
  let payoutPendingNetCents = 0;
  let payoutPendingTransactions = 0;
  for (const row of groups || []) {
    const status = String(row.transactionStatus || "").trim().toLowerCase();
    const count = int(row?._count?._all);
    const gross = cents(row?._sum?.amountCents);
    const net = cents(row?._sum?.netCents);
    const key = normalizeTransactionType(row.transactionType);
    if (status === "undo") {
      refundGrossCents += gross;
      refundNetCents += net;
      refundTransactions += count;
      continue;
    }
    if (!types.has(key)) types.set(key, { key, grossCents: 0, netCents: 0, transactions: 0 });
    const bucket = types.get(key);
    grossCents += gross;
    netCents += net;
    transactions += count;
    bucket.grossCents += gross;
    bucket.netCents += net;
    bucket.transactions += count;
    if (status === "loading") {
      payoutPendingNetCents += net;
      payoutPendingTransactions += count;
    }
  }
  return {
    grossCents,
    netCents,
    transactions,
    refundGrossCents,
    refundNetCents,
    refundTransactions,
    payoutPendingNetCents,
    payoutPendingTransactions,
    types: [...types.values()].sort((a, b) => b.netCents - a.netCents || b.transactions - a.transactions),
  };
}

function collectorStatePayload(state) {
  return {
    complete: state.complete === true,
    proven: state.proven === true,
    fresh: state.fresh === true,
    stale: state.stale === true,
    due: state.due === true,
    deferred: state.deferred === true,
    failed: state.failed === true,
    collecting: state.collecting === true,
    state: stateVocabulary(state),
    lastVerifiedAt: iso(state.lastVerifiedAt),
    retryAfterAt: iso(state.retryAfterAt),
    ...(state.freshnessAuthority ? { freshnessAuthority: state.freshnessAuthority,
      directoryDue: state.directoryDue, frontierDue: state.frontierDue, fanRefreshPending: state.fanRefreshPending,
      directoryNextDueAt: iso(state.directoryNextDueAt), frontierNextDueAt: iso(state.frontierNextDueAt) } : {}),
  };
}

async function readCreatorOverview(input) {
  const db = input.db || prisma;
  const kernel = require("./db-commit-kernel");
  const context = kernel.currentCommitContext();
  if (context) {
    if (db !== context.tx) throw Object.assign(new Error("FINANCIAL_READ_SCOPE_MISMATCH"), { code: "FINANCIAL_READ_SCOPE_MISMATCH" });
    return kernel.joinCommit(context, { isolationLevel: "RepeatableRead" }, () => readCreatorOverviewSnapshot({ ...input, db }));
  }
  // The HTTP viewer already supplies RR and performs its post-read access
  // recheck. Direct internal consumers must obey the same snapshot invariant.
  return kernel.runRootCommit(db, ({ tx }) => readCreatorOverviewSnapshot({ ...input, db: tx }), {
    profile: "COMMAND", isolationLevel: "RepeatableRead", authority: { kind: "FINANCIAL_OVERVIEW_READ", creatorId: input.creatorId },
  });
}

async function readCreatorOverviewSnapshot({ db, creatorId, rangeKey = "30d", now = new Date() }) {
  now = await dbAuthorityNow({ db, fallbackNow: now });
  const range = normalizeCreatorOverviewRangeKey(rangeKey);
  const ledger = await readCreatorLedgerOverview({ db, creatorId, rangeKey: range, now, includeMessages: false, includeCoveragePage: false, authorityResolved: true });
  const start = new Date(ledger.range.startAt);
  const end = new Date(ledger.range.endAt);
  const eventBetween = { gte: start, lte: end };

  const [creator, publishedFinancial, campaignPage, financialCollectionState, campaignCollectionState, audience, fanLtv] = await Promise.all([
    db.creatorAccount.findUnique({ where: { id: creatorId }, select: { id: true, createdAt: true, updatedAt: true } }),
    require("./published-financial-read-repository").readPublishedFinancialSummary({ db, creatorId, from: start, to: end }),
    require("./campaign-read-repository").readCampaignPage({ db, creatorId, rangeKey: range, now }),
    db.creatorFinancialCollectionState?.findUnique ? db.creatorFinancialCollectionState.findUnique({ where: { creatorId } }) : Promise.resolve(null),
    db.creatorCampaignCollectionState?.findUnique ? db.creatorCampaignCollectionState.findUnique({ where: { creatorId } }) : Promise.resolve(null),
    require("./published-subscriber-summary").readCreatorAudience({ db, creatorId, now }),
    require("./fan-ltv-read-repository").readFanLtv({ db, creatorId, rangeKey: range, now }),
  ]);

  const currentNotificationParser = ledger.notificationSync?.normalizerVersion === "notification-source-v3";
  const notificationBaselineAtRaw = currentNotificationParser ? ledger.notificationSync?.fullBackfillVerifiedAt || null : null;
  const notificationBaselineAt = trustedCollectionTimestamp(notificationBaselineAtRaw, now);
  const notificationCollection = evaluateDurableCollectorState({
    status: ledger.notificationSync?.status,
    baselineCompletedAt: ledger.notificationSync?.fullBackfillCompletedAt,
    baselineVerifiedAt: notificationBaselineAtRaw,
    lastVerifiedAt: currentNotificationParser ? ledger.notificationSync?.lastCatchupVerifiedAt : null,
    baselineObservedAt: ledger.notificationSync?.fullBackfillObservedAt,
    lastObservedAt: ledger.notificationSync?.lastCatchupObservedAt,
    retryAfterAt: ledger.notificationSync?.retryAfterAt,
    now,
    freshnessMs: NOTIFICATION_COLLECTION_FRESHNESS_MS,
  });
  const financialAuthority = require("./financial-receipt-authority");
  const financialCollection = financialAuthority.evaluateCollection(financialCollectionState, now, FINANCIAL_COLLECTION_FRESHNESS_MS);
  const financialCoverage = financialAuthority.coverageView(financialCollectionState, now);
  const campaignCollection = evaluateCampaignCollectionState(campaignCollectionState, now, campaignPage?.sourceCoverage?.campaigns?.refreshDebt);
  const oldestNotificationAt = ledger.notificationSync?.oldestOccurredAt ? new Date(ledger.notificationSync.oldestOccurredAt) : null;
  const oneYearStart = new Date(now.getTime() - 365 * DAY_MS);
  const accumulatedFromInitialHalfYear = notificationBaselineAt && notificationBaselineAt.getTime() <= now.getTime() - 185 * DAY_MS;
  const explicitOneYearSpan = oldestNotificationAt && oldestNotificationAt <= oneYearStart;
  const oneYearAvailable = Boolean(notificationCollection.proven === true && (accumulatedFromInitialHalfYear || explicitOneYearSpan));

  const activity = subscriptionSummary(ledger.subscriptions);
  activity.likes = int(ledger.totals.likesCount);
  activity.comments = int(ledger.totals.commentsCount);

  const finance = publishedFinancial.finance;
  const { comparison, financialRange } = await require("./creator-overview-comparison").readCreatorFinancialReadState({
    db, creatorId, range, now, current: publishedFinancial,
  });

  return {
    ok: true,
    creatorId,
    range: ledger.range,
    ranges: [
      { key: "7d", label: "7D", enabled: true },
      { key: "30d", label: "30D", enabled: true },
      { key: "90d", label: "3M", enabled: true },
      { key: "180d", label: "6M", enabled: true },
      { key: "365d", label: "1Y", enabled: oneYearAvailable, reason: oneYearAvailable ? null : "Available after NOD has accumulated a full year of activity coverage" },
    ],
    coverage: {
      financialRange,
      notificationVerified: notificationCollection.proven === true,
      financialWindows: financialCoverage,
      factPublicationReady: ledger.factPublication?.ready === true,
      factPublicationState: ledger.factPublication?.state || "REBUILDING",
      factPublication: {
        activity: ledger.factPublication?.scopes?.activity || { ready: false, state: "REBUILDING" },
        financial: { ready: publishedFinancial.ready, state: publishedFinancial.state },
      },
      earningsVerified: ledger.verification.officialEarnings,
      earningsComplete: ledger.verification.earningsComplete === true,
      earningsProven: ledger.verification.earningsProven === true,
      earningsFresh: ledger.verification.earningsFresh === true,
      earningsStale: ledger.verification.earningsStale === true,
      earningsDue: ledger.verification.earningsDue === true,
      earningsDeferred: ledger.verification.earningsDeferred === true,
      earningsState: String(ledger.verification.earningsState || "UNAVAILABLE"),
      collectors: {
        notifications: collectorStatePayload(notificationCollection),
        financial: collectorStatePayload(financialCollection),
        campaigns: collectorStatePayload(campaignCollection),
      },
      activityFromAt: iso(ledger.availability?.activityFromAt),
      activityToAt: iso(ledger.availability?.activityToAt),
      oneYearAvailable,
      creatorStoredSinceAt: iso(creator?.createdAt),
    },
    activity,
    finance,
    fanLtv,
    comparison,
    audience,
    campaigns: campaignPage,
    daily: {
      metrics: (ledger.daily?.metrics || []).map((row) => ({
        date: row.date,
        likes: int(row.likes),
        comments: int(row.comments),
        newSubscribers: int(row.newSubscribers),
        renewals: int(row.renewals),
      })),
      earnings: (ledger.daily?.earnings || []).map((row) => ({ date: row.date, totalCents: cents(row.totalCents) })),
    },
  };
}

module.exports = {
  ACTIVITY_RETENTION_DAYS,
  readCreatorOverview,
  readCreatorCurrentTask,
  readCreatorTaskActivity,
  readCreatorTaskActivityDays,
  progressSnapshot,
  jobLabel,
};
