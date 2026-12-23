/* src/routes/stats.js
   Current relational Creator Analytics/Stats routes plus explicit 410 tombstones
   for the retired snapshot generation. Mounted at /api/stats; auth/access is
   resolved per creator and current analytics ranges use analytics-range-contract.
*/

"use strict";

const express = require("express");
const { z } = require("zod");
const prisma = require("../prisma");
const { requireAuthDevice } = require("../middleware/auth");
const { resolveEffectivePermissions } = require("../services/team-access-control");
const { requireCreatorAccess, allowedCreatorScope } = require("../middleware/automation-permissions");
const { readCampaignFans } = require("../services/creator-analytics-ledger-service");
const { readCreatorOverview, readCreatorCurrentTask, readCreatorTaskActivity, readCreatorTaskActivityDays } = require("../services/creator-overview-service");
const { refreshCreatorAnalytics } = require("../services/creator-analytics-sync-orchestrator");
const { normalizeCreatorOverviewRangeKey } = require("../services/analytics-range-contract");
const { dbAuthorityNow } = require("../services/db-time-authority-service");
const { capabilityFreshnessWindow } = require("../services/capability-freshness-authority-service");
const { withRealtimeIngestGenerationFence } = require("../services/realtime-ingest-generation-fence-service");
const {
  startManualNotificationScan,
  stopManualNotificationScan,
  readManualNotificationScan,
} = require("../services/notification-scan-control-service");
const {
  startManualFinancialTransactionScan,
  stopManualFinancialTransactionScan,
  readManualFinancialTransactionScan,
} = require("../services/financial-transaction-scan-control-service");
const {
  startManualCampaignScan,
  stopManualCampaignScan,
  readManualCampaignScan,
} = require("../services/campaign-scan-control-service");

const router = express.Router();


function requireEarningsPermission(res, member) {
  if (member?.permissions?.["money.view_earnings"] === true) return true;
  res.status(403).json({ ok: false, code: "FEATURE_FORBIDDEN", permission: "money.view_earnings", error: "money.view_earnings permission is required" });
  return false;
}

function requireRefreshPermission(res, member) {
  if (member?.permissions?.["creator_analytics.refresh"] === true) return true;
  res.status(403).json({ ok: false, code: "FEATURE_FORBIDDEN", permission: "creator_analytics.refresh", error: "creator_analytics.refresh permission is required" });
  return false;
}


function actorUserId(req) {
  return req.auth?.userId || req.user?.id || null;
}

// ════════════════════════════════════════════════════════════
// Helpers
// ════════════════════════════════════════════════════════════

function validationError(res, err) {
  return res.status(400).json({
    ok: false,
    code: "VALIDATION_ERROR",
    error: err.issues?.[0]?.message || "Validation error",
    issues: err.issues || [],
  });
}

async function effectiveCurrentMember(req) {
  const member = req.auth?.membership || req.member || null;
  if (!member || String(member.agencyId || "") !== String(req.auth?.agencyId || "")) return null;
  return { ...member, permissions: await resolveEffectivePermissions({ member, db: prisma }) };
}

// Creator-level Stats always uses the canonical assigned creator authority.
async function loadCreatorWithAccess(req, res, creatorId) {
  try {
    const member = await effectiveCurrentMember(req);
    if (!member) {
      res.status(403).json({ ok: false, code: "NOT_A_MEMBER", error: "Not a current member of this agency" });
      return null;
    }
    const creator = await requireCreatorAccess({
      agencyId: req.auth.agencyId,
      member,
      creatorId: String(creatorId || ""),
      db: prisma,
    });
    const fullCreator = await prisma.creatorAccount.findFirst({ where: { id: creator.id, agencyId: req.auth.agencyId, deletedAt: null } });
    return { creator: fullCreator || creator, member };
  } catch (error) {
    res.status(Number(error?.status) || 403).json({
      ok: false,
      code: error?.code || "CREATOR_ACCESS_FORBIDDEN",
      error: error?.message || "Creator access denied",
    });
    return null;
  }
}

function readStatsSnapshot(req, ctx, read) {
  return require("../services/analytics-viewer-read-service").readWithAnalyticsViewer({
    db: prisma, userId: actorUserId(req), creatorId: ctx.creator.id, member: ctx.member, permission: "money.view_earnings",
  }, read);
}

// Agency convenience endpoints are still member-scoped: membership never
// implies access to every creator in the agency.
async function loadAgencyAccess(req, res, agencyId) {
  if (String(agencyId || "") !== String(req.auth?.agencyId || "")) {
    res.status(403).json({ ok: false, code: "AGENCY_FORBIDDEN", error: "No access to agency" });
    return null;
  }
  const agency = await prisma.agency.findFirst({ where: { id: req.auth.agencyId, deletedAt: null } });
  if (!agency) {
    res.status(404).json({ ok: false, code: "AGENCY_NOT_FOUND", error: "Agency not found" });
    return null;
  }
  const member = await effectiveCurrentMember(req);
  if (!member) {
    res.status(403).json({ ok: false, code: "NOT_A_MEMBER", error: "Not a current member of this agency" });
    return null;
  }
  const scope = await allowedCreatorScope({ agencyId: agency.id, member, db: prisma });
  return { agency, member, scope };
}

// ════════════════════════════════════════════════════════════
// Retired snapshot-era Stats generation.
// These endpoints intentionally remain mounted as explicit 410 tombstones so
// old clients cannot mutate or accidentally read a second analytics truth.
// ════════════════════════════════════════════════════════════

function legacyStatsGone(_req, res) {
  return res.status(410).json({
    ok: false,
    code: "ANALYTICS_LEGACY_STATS_RETIRED",
    error: "This snapshot-era Analytics endpoint has been retired. Use the current analytics read model.",
  });
}

router.post("/earnings/upsert", legacyStatsGone);
router.post("/campaigns/upsert", legacyStatsGone);
router.get("/creators/:creatorId/earnings", legacyStatsGone);
function requireCampaignReadVersion(req,res,next) {
  if(String(req.query.campaignReadVersion||'')!=='1') return res.status(409).json({ok:false,code:'CAMPAIGN_READ_CLIENT_UPDATE_REQUIRED',error:'Update Desktop and Backend together for Campaign analytics.'});
  next();
}
router.get("/creators/:creatorId/campaigns", requireCampaignReadVersion, async (req,res)=>{
  try {
    const ctx=await loadCreatorWithAccess(req,res,String(req.params.creatorId||''));
    if(!ctx||!requireEarningsPermission(res,ctx.member))return;
    const page=await readStatsSnapshot(req,ctx,({db})=>require('../services/campaign-read-repository').readCampaignPage({
      db,creatorId:ctx.creator.id,rangeKey:req.query.range||'all',cursor:req.query.cursor||null,limit:req.query.limit,offset:req.query.offset||0,
    }));
    return res.json(page);
  }catch(error){return res.status(Number(error?.status)||500).json({ok:false,code:error?.code||'CAMPAIGN_READ_FAILED',error:error.message});}
});
router.get("/creators/:creatorId/overview", legacyStatsGone);
router.get("/agencies/:agencyId/earnings/summary", legacyStatsGone);
router.post("/agencies/:agencyId/refresh", legacyStatsGone);
router.get("/creators/:creatorId/ledger-overview", legacyStatsGone);
router.get("/creators/:creatorId/ledger-coverage", legacyStatsGone);
router.post("/creators/:creatorId/messages-daily", legacyStatsGone);

// Both the compatibility HTTP route and the durable desktop command refresh
// the same financial generation consumed by Overview and Home.
router.post("/creators/:creatorId/refresh", async (req, res) => {
  try {
    const ctx = await loadCreatorWithAccess(req, res, req.params.creatorId);
    if (!ctx) return;
    if (!requireRefreshPermission(res, ctx.member)) return;
    const { creator } = ctx;
    let range;
    try {
      range = normalizeCreatorOverviewRangeKey(req.body?.rangeKey || req.query?.rangeKey || "30d");
    } catch {
      return res.status(400).json({
        ok: false, code: "INVALID_OVERVIEW_RANGE",
        error: `Invalid overview range: ${String(req.body?.rangeKey || req.query?.rangeKey || "")}`,
      });
    }
    const now = new Date();
    const { earnings, analyticsCatchups, subscribers } = await refreshCreatorAnalytics({
      db: prisma, creatorId: creator.id, agencyId: creator.agencyId,
      requestedByUserId: actorUserId(req), rangeKey: range, now,
    });
    return res.json({
      ok: true,
      rangeKey: earnings.rangeKey,
      earnings: {
        dueDays: earnings.dueDays,
        windows: earnings.windows,
        created: earnings.created,
        reused: earnings.reused,
        jobs: earnings.jobs.map((job) => ({ id: job?.id || null, status: job?.status || null })),
      },
      analyticsCatchups: {
        ready: analyticsCatchups.ready === true,
        created: analyticsCatchups.created || [],
        skipped: analyticsCatchups.skipped || [],
        initial: analyticsCatchups.initial || null,
      },
      subscriberJobId: subscribers.job?.id || subscribers.run?.jobId || null,
    });
  } catch (err) {
    const status = Number(err?.status) || (err?.code === "ANALYTICS_RANGE_INVALID" ? 400 : 500);
    console.error("[stats/refresh-creator] failed:", err);
    return res.status(status).json({ ok: false, code: err?.code || "REFRESH_FAILED", error: err?.message || "Failed" });
  }
});

const liveNotificationSchema = z.object({
  deviceId: z.string().min(3).max(160),
  batchId: z.string().min(8).max(80).regex(/^[A-Za-z0-9._-]+$/),
  observedAt: z.string().datetime({ offset: true }),
  sourceTimezone: z.literal("UTC").default("UTC"),
  events: z.array(z.record(z.unknown())).min(1).max(100),
  normalizerUpgradeProtocol: z.literal(1).optional(),
  subscriptionOutcomeVersion: z.literal(1).optional(),
  delivery: z.object({ version: z.literal(1), sessionId: z.string().min(16).max(80),
    entries: z.array(z.object({ seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), capturedAt: z.string().datetime({offset:true}) })).min(1).max(100) }).optional(),
});

router.get("/creators/:creatorId/overview-v2", requireCampaignReadVersion, async (req, res) => {
  try {
    const ctx = await loadCreatorWithAccess(req, res, String(req.params.creatorId || ""));
    if (!ctx) return;
    if (!requireEarningsPermission(res, ctx.member)) return;
    let rangeKey;
    try {
      rangeKey = normalizeCreatorOverviewRangeKey(req.query.range || "30d");
    } catch {
      return res.status(400).json({ ok: false, code: "INVALID_OVERVIEW_RANGE", error: `Invalid overview range: ${String(req.query.range || "")}` });
    }
    const overview = await readStatsSnapshot(req, ctx, ({ db }) =>
      require("../services/operational-command-service").withOperationView(db, ctx.creator.agencyId, ctx.creator.id, "analytics_refresh",
        () => readCreatorOverview({ db, creatorId: ctx.creator.id, rangeKey })));
    require("../services/recovery-runtime-observer").observeRecoveryRuntime({
      db: prisma, agencyId: ctx.creator.agencyId, creatorId: ctx.creator.id,
      traceId: req.traceId, startupTraceId: req.startupTraceId, trigger: "overview-v2",
    });
    return res.json(overview);
  } catch (error) {
    console.error("[stats/overview-v2] failed:", error);
    return res.status(Number(error?.status) || 500).json({ ok: false, code: error?.code || "CREATOR_OVERVIEW_FAILED", error: error?.message || "Failed" });
  }
});

router.get("/creators/:creatorId/current-task", async (req, res) => {
  try {
    const ctx = await loadCreatorWithAccess(req, res, String(req.params.creatorId || ""));
    if (!ctx) return;
    if (!requireEarningsPermission(res, ctx.member)) return;
    const task = await readStatsSnapshot(req, ctx, ({ db }) => readCreatorCurrentTask({ db, creatorId: ctx.creator.id }));
    require("../services/recovery-runtime-observer").observeRecoveryRuntime({
      db: prisma, agencyId: ctx.creator.agencyId, creatorId: ctx.creator.id, jobId: task?.id,
      traceId: req.traceId, startupTraceId: req.startupTraceId, trigger: "current-task",
    });
    return res.json({ ok: true, creatorId: ctx.creator.id, task });
  } catch (error) {
    console.error("[stats/current-task] failed:", error);
    return res.status(Number(error?.status) || 500).json({ ok: false, code: error?.code || "CREATOR_CURRENT_TASK_FAILED", error: error?.message || "Failed" });
  }
});

router.get("/creators/:creatorId/task-activity", async (req, res) => {
  try {
    const ctx = await loadCreatorWithAccess(req, res, String(req.params.creatorId || ""));
    if (!ctx) return;
    if (!requireEarningsPermission(res, ctx.member)) return;
    const day = String(req.query.day || "").trim() || null;
    if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      return res.status(400).json({ ok: false, code: "INVALID_ACTIVITY_DAY", error: "day must be YYYY-MM-DD" });
    }
    const limit = Math.max(1, Math.min(5000, Number.parseInt(String(req.query.limit || "240"), 10) || 240));
    const [items, days] = await readStatsSnapshot(req, ctx, ({ db }) => Promise.all([
      readCreatorTaskActivity({ db, creatorId: ctx.creator.id, day, limit }),
      readCreatorTaskActivityDays({ db, creatorId: ctx.creator.id }),
    ]));
    return res.json({ ok: true, creatorId: ctx.creator.id, retentionDays: 30, days, items });
  } catch (error) {
    console.error("[stats/task-activity] failed:", error);
    return res.status(Number(error?.status) || 500).json({ ok: false, code: error?.code || "CREATOR_TASK_ACTIVITY_FAILED", error: error?.message || "Failed" });
  }
});

router.get("/creators/:creatorId/campaigns/:campaignId/fans", requireCampaignReadVersion, async (req, res) => {
  try {
    const ctx = await loadCreatorWithAccess(req, res, String(req.params.creatorId || ""));
    if (!ctx) return;
    if (!requireEarningsPermission(res, ctx.member)) return;
    const limit = Math.max(1, Math.min(100, Number.parseInt(String(req.query.limit || "50"), 10) || 50));
    const offset = Math.max(0, Math.min(1_000_000, Number.parseInt(String(req.query.offset || "0"), 10) || 0));
    const campaignId = String(req.params.campaignId || "");
    if (!campaignId || campaignId.length > 220) {
      return res.status(400).json({ ok: false, code: "INVALID_CAMPAIGN_ID", error: "Invalid campaign id" });
    }
    let rangeKey = null;
    if (String(req.query.range || "").trim()) {
      try {
        rangeKey = require("../services/campaign-read-repository").rangeKey(req.query.range);
      } catch {
        return res.status(400).json({ ok: false, code: "INVALID_CAMPAIGN_FAN_RANGE", error: `Invalid campaign fan range: ${String(req.query.range || "")}` });
      }
    }
    const result = await readStatsSnapshot(req, ctx, ({ db }) => readCampaignFans({
      db, creatorId: ctx.creator.id,
      campaignId,
      limit,
      offset,
      rangeKey,
      cursor: req.query.cursor || null,
      filter: String(req.query.filter || "ALL"),
    }));
    if (!result) return res.status(404).json({ ok: false, code: "CAMPAIGN_NOT_FOUND", error: "Campaign not found for this creator" });
    return res.json({ ok: true, creatorId: ctx.creator.id, ...result });
  } catch (error) {
    console.error("[stats/campaign-fans] failed:", error);
    return res.status(Number(error?.status) || 500).json({ ok: false, code: error?.code || "CAMPAIGN_FANS_FAILED", error: error?.message || "Failed" });
  }
});


// Manual Notifications ALL scanner used by the Creator Analytics development
// workspace. These endpoints deliberately schedule only the existing
// catchup_notifications_scan JobInstance; they do not start earnings,
// campaigns, subscribers, message aggregation, or any private worker loop.
router.get("/creators/:creatorId/notification-scan", async (req, res) => {
  try {
    const ctx = await loadCreatorWithAccess(req, res, String(req.params.creatorId || ""));
    if (!ctx) return;
    if (!requireEarningsPermission(res, ctx.member)) return;
    const outcome = String(req.query.outcome || "ALL").trim().toUpperCase();
    const limit = Math.max(1, Math.min(200, Number.parseInt(String(req.query.limit || "100"), 10) || 100));
    const offset = Math.max(0, Math.min(1_000_000, Number.parseInt(String(req.query.offset || "0"), 10) || 0));
    const result = await readStatsSnapshot(req, ctx, ({ db, creator }) =>
      require("../services/operational-command-service").withOperationView(db, ctx.creator.agencyId, ctx.creator.id, "notification",
        () => readManualNotificationScan({ db, creator, outcome, limit, offset })));
    return res.json(result);
  } catch (error) {
    const message = error?.message || "Failed";
    const validation = /invalid notification scan outcome/i.test(message);
    console.error("[stats/notification-scan] failed:", error);
    return res.status(Number(error?.status) || (validation ? 400 : 500)).json({
      ok: false,
      code: error?.code || (validation ? "INVALID_NOTIFICATION_SCAN_FILTER" : "NOTIFICATION_SCAN_READ_FAILED"),
      error: message,
    });
  }
});

router.post("/creators/:creatorId/notification-scan/start", async (req, res) => {
  try {
    const ctx = await loadCreatorWithAccess(req, res, String(req.params.creatorId || ""));
    if (!ctx) return;
    if (!requireRefreshPermission(res, ctx.member)) return;
    const started = await startManualNotificationScan({
      creator: ctx.creator,
      requestedByUserId: actorUserId(req),
      now: new Date(),
      forceFull: req.body?.forceFull === true,
    });
    const result = await readManualNotificationScan({ creator: ctx.creator, outcome: "ALL", limit: 100, offset: 0 });
    return res.json({ ...result, action: started.action });
  } catch (error) {
    console.error("[stats/notification-scan/start] failed:", error);
    return res.status(500).json({ ok: false, code: "NOTIFICATION_SCAN_START_FAILED", error: error?.message || "Failed" });
  }
});

router.post("/creators/:creatorId/notification-scan/stop", async (req, res) => {
  try {
    const ctx = await loadCreatorWithAccess(req, res, String(req.params.creatorId || ""));
    if (!ctx) return;
    if (!requireRefreshPermission(res, ctx.member)) return;
    const stopped = await stopManualNotificationScan({ creatorId: ctx.creator.id, now: new Date() });
    const result = await readManualNotificationScan({ creator: ctx.creator, outcome: "ALL", limit: 100, offset: 0 });
    return res.json({ ...result, action: stopped.action });
  } catch (error) {
    console.error("[stats/notification-scan/stop] failed:", error);
    return res.status(500).json({ ok: false, code: "NOTIFICATION_SCAN_STOP_FAILED", error: error?.message || "Failed" });
  }
});


// Manual all-time payout transaction scanner. It is intentionally separate
// from Notifications so transaction experiments never rescan notification history.
router.get("/creators/:creatorId/financial-transaction-scan", async (req, res) => {
  try {
    const ctx = await loadCreatorWithAccess(req, res, String(req.params.creatorId || ""));
    if (!ctx) return;
    if (!requireEarningsPermission(res, ctx.member)) return;
    const limit = Math.max(1, Math.min(200, Number.parseInt(String(req.query.limit || "100"), 10) || 100));
    const offset = Math.max(0, Math.min(1_000_000, Number.parseInt(String(req.query.offset || "0"), 10) || 0));
    return res.json(await readStatsSnapshot(req, ctx, ({ db, creator }) =>
      require("../services/operational-command-service").withOperationView(db, ctx.creator.agencyId, ctx.creator.id, "financial",
        () => readManualFinancialTransactionScan({ db, creator, limit, offset, cursor: req.query.cursor || null }))));
  } catch (error) {
    console.error("[stats/financial-transaction-scan] failed:", error);
    return res.status(Number(error?.status) || 500).json({ ok: false, code: error?.code || "FINANCIAL_TRANSACTION_SCAN_READ_FAILED", error: error?.message || "Failed" });
  }
});

router.post("/creators/:creatorId/financial-transaction-scan/start", async (req, res) => {
  try {
    const ctx = await loadCreatorWithAccess(req, res, String(req.params.creatorId || ""));
    if (!ctx) return;
    if (!requireEarningsPermission(res, ctx.member)) return;
    if (!requireRefreshPermission(res, ctx.member)) return;
    const started = await startManualFinancialTransactionScan({ creator: ctx.creator, requestedByUserId: actorUserId(req), now: new Date() });
    const result = await readManualFinancialTransactionScan({ creator: ctx.creator, limit: 100, offset: 0 });
    return res.json({ ...result, action: started.action });
  } catch (error) {
    console.error("[stats/financial-transaction-scan/start] failed:", error);
    return res.status(500).json({ ok: false, code: "FINANCIAL_TRANSACTION_SCAN_START_FAILED", error: error?.message || "Failed" });
  }
});

router.post("/creators/:creatorId/financial-transaction-scan/stop", async (req, res) => {
  try {
    const ctx = await loadCreatorWithAccess(req, res, String(req.params.creatorId || ""));
    if (!ctx) return;
    if (!requireEarningsPermission(res, ctx.member)) return;
    if (!requireRefreshPermission(res, ctx.member)) return;
    const stopped = await stopManualFinancialTransactionScan({ creatorId: ctx.creator.id, now: new Date() });
    const result = await readManualFinancialTransactionScan({ creator: ctx.creator, limit: 100, offset: 0 });
    return res.json({ ...result, action: stopped.action });
  } catch (error) {
    console.error("[stats/financial-transaction-scan/stop] failed:", error);
    return res.status(500).json({ ok: false, code: "FINANCIAL_TRANSACTION_SCAN_STOP_FAILED", error: error?.message || "Failed" });
  }
});

// Manual campaign/claimer scanner. Kept isolated from Notifications and the
// all-in-one refresh endpoint so campaign development never replays unrelated
// sources. The underlying fetch_campaigns collector already walks campaign
// pages and each campaign's claimer pages to source exhaustion.
router.get("/creators/:creatorId/campaign-scan", requireCampaignReadVersion, async (req, res) => {
  try {
    const ctx = await loadCreatorWithAccess(req, res, String(req.params.creatorId || ""));
    if (!ctx) return;
    if (!requireEarningsPermission(res, ctx.member)) return;
    const limit = Math.max(1, Math.min(200, Number.parseInt(String(req.query.limit || "100"), 10) || 100));
    const offset = Math.max(0, Math.min(1_000_000, Number.parseInt(String(req.query.offset || "0"), 10) || 0));
    return res.json(await readStatsSnapshot(req, ctx, ({ db, creator }) =>
      require("../services/operational-command-service").withOperationView(db, ctx.creator.agencyId, ctx.creator.id, "campaign",
        () => readManualCampaignScan({ db, creator, limit, offset, cursor: req.query.cursor || null }))));
  } catch (error) {
    console.error("[stats/campaign-scan] failed:", error);
    return res.status(Number(error?.status) || 500).json({ ok: false, code: error?.code || "CAMPAIGN_SCAN_READ_FAILED", error: error?.message || "Failed" });
  }
});

router.post("/creators/:creatorId/campaign-scan/start", async (req, res) => {
  try {
    const ctx = await loadCreatorWithAccess(req, res, String(req.params.creatorId || ""));
    if (!ctx) return;
    if (!requireEarningsPermission(res, ctx.member)) return;
    if (!requireRefreshPermission(res, ctx.member)) return;
    const started = await startManualCampaignScan({ creator: ctx.creator, requestedByUserId: actorUserId(req), now: new Date() });
    const result = await readManualCampaignScan({ creator: ctx.creator, limit: 100, offset: 0 });
    return res.json({ ...result, action: started.action });
  } catch (error) {
    console.error("[stats/campaign-scan/start] failed:", error);
    return res.status(500).json({ ok: false, code: "CAMPAIGN_SCAN_START_FAILED", error: error?.message || "Failed" });
  }
});

router.post("/creators/:creatorId/campaign-scan/stop", async (req, res) => {
  try {
    const ctx = await loadCreatorWithAccess(req, res, String(req.params.creatorId || ""));
    if (!ctx) return;
    if (!requireEarningsPermission(res, ctx.member)) return;
    if (!requireRefreshPermission(res, ctx.member)) return;
    const stopped = await stopManualCampaignScan({ creatorId: ctx.creator.id, now: new Date() });
    const result = await readManualCampaignScan({ creator: ctx.creator, limit: 100, offset: 0 });
    return res.json({ ...result, action: stopped.action });
  } catch (error) {
    console.error("[stats/campaign-scan/stop] failed:", error);
    return res.status(500).json({ ok: false, code: "CAMPAIGN_SCAN_STOP_FAILED", error: error?.message || "Failed" });
  }
});

function entityChangeError(res, error) {
  return res.status(Number(error?.status) || 500).json({ ok:false, code:error?.code || "ENTITY_CHANGE_READ_FAILED",
    ...(error?.code === "RECONCILE_REQUIRED" ? { protocolVersion:1,retainedFrom:error.retainedFrom,headRevision:error.headRevision } : {}) });
}
async function entityChangeRead(req, res, current) {
  try {
    const ctx = await loadCreatorWithAccess(req, res, String(req.params.creatorId || ""));
    if (!ctx) return;
    const service = require("../services/creator-entity-change-service");
    const value = await require("../services/creator-entity-viewer-service").readWithEntityViewer({
      db:prisma,agencyId:ctx.creator.agencyId,creatorId:ctx.creator.id,userId:actorUserId(req),member:ctx.member,
    }, ({ db }) => (current ? service.readCurrentEntities : service.readEntityChanges)({
      db,agencyId:ctx.creator.agencyId,creatorId:ctx.creator.id,
      afterRevision:req.query.afterRevision,limit:req.query.limit,snapshotBarrier:req.query.snapshotBarrier,
      afterType:req.query.afterType,afterId:req.query.afterId,
    }));
    return res.json({ ok:true,...value });
  } catch (error) { return entityChangeError(res,error); }
}
router.get("/creators/:creatorId/entity-changes/current", (req,res) => entityChangeRead(req,res,true));
router.get("/creators/:creatorId/entity-changes", (req,res) => entityChangeRead(req,res,false));

// Read only: recover the exact durable source-page decision after a lost ACK.
router.get("/creators/:creatorId/notifications/outcomes", async (req, res) => {
  try {
    const input = z.object({
      jobId: z.string().min(1).max(220),
      scanRunId: z.string().min(1).max(220),
      page: z.coerce.number().int().positive().max(2147483647),
      payloadChecksum: z.string().regex(/^[a-f0-9]{64}$/),
    }).parse(req.query);
    const ctx = await loadCreatorWithAccess(req, res, String(req.params.creatorId || ""));
    if (!ctx) return;
    const subscriptionOutcomes = await require("../services/subscription-money-authority-service").readSubscriptionPageOutcomes({
      db: prisma, agencyId: ctx.creator.agencyId, creatorId: ctx.creator.id, ...input, expectedPayloadChecksum: input.payloadChecksum,
    });
    if (!subscriptionOutcomes) return res.status(409).json({ ok: false, code: "SUBSCRIPTION_OUTCOME_UNAVAILABLE" });
    return res.json({ ok: true, creatorId: ctx.creator.id, payloadChecksum: input.payloadChecksum, subscriptionOutcomes });
  } catch (error) {
    if (error?.issues) return validationError(res, error);
    return res.status(Number(error?.status) || 500).json({ ok: false, code: error?.code || "SUBSCRIPTION_OUTCOME_LOOKUP_FAILED" });
  }
});

// A versioned write path fails before mutation on an older server. Both paths
// share the same canonical decision; existing Desktop versions keep delivering.
const liveRecoverySchema = liveNotificationSchema.extend({
  recoveryVersion: z.literal(1),
  requestId: z.string().uuid(),
  delivery: liveNotificationSchema.shape.delivery.unwrap(),
  events: z.array(z.record(z.unknown())).min(1).max(50),
});

let handleLiveNotifications;
router.post("/creators/:creatorId/notifications/live", handleLiveNotifications = async (req, res) => {
  try {
    const recoveryMode = req.route?.path === "/creators/:creatorId/notifications/live-status" ? "status"
      : req.route?.path === "/creators/:creatorId/notifications/live-v3" ? "write" : null;
    const input = (recoveryMode ? liveRecoverySchema : liveNotificationSchema).parse(req.body || {});
    if (req.route?.path === "/creators/:creatorId/notifications/live-v2" && input.subscriptionOutcomeVersion !== 1) {
      return res.status(426).json({ ok: false, code: "SUBSCRIPTION_OUTCOME_PROTOCOL_REQUIRED" });
    }
    const ctx = await loadCreatorWithAccess(req, res, String(req.params.creatorId || ""));
    if (!ctx) return;
    // Live websocket facts are reported by the authenticated device that owns
    // the fresh creator binding. Chatter devices must not need the managerial
    // "refresh analytics" permission merely to preserve realtime facts.
    const userId = actorUserId(req);
    const boundDeviceId = requireAuthDevice(req, input.deviceId, {
      requiredCode: "LIVE_NOTIFICATION_DEVICE_BOUND_TOKEN_REQUIRED",
      mismatchCode: "DEVICE_IDENTITY_MISMATCH",
    });
    const memberAccessEpoch = ctx.member?.accessEpoch;
    if (!Number.isInteger(memberAccessEpoch)) {
      return res.status(409).json({ ok: false, code: "LIVE_NOTIFICATION_AUTHORIZATION_GENERATION_REQUIRED", error: "Live notifications require a current member authorization generation" });
    }
    const assertLiveBinding = async (db) => {
      const authorityNow = await dbAuthorityNow({ db, fallbackNow: new Date() });
      const freshnessWindow = capabilityFreshnessWindow(authorityNow, 10 * 60 * 1000);
      const device = await db.workerDevice.findFirst({
        where: { id: boundDeviceId, userId, agencyId: ctx.creator.agencyId, lastSeenAt: freshnessWindow },
        select: { id: true },
      });
      if (!device) {
        throw Object.assign(new Error("The authenticated reporting device is not owned by this agency member"), {
          code: "LIVE_NOTIFICATION_DEVICE_FORBIDDEN",
          status: 403,
        });
      }
      const binding = await db.deviceCreatorBinding.findFirst({
        where: {
          deviceId: device.id,
          creatorId: ctx.creator.id,
          agencyId: ctx.creator.agencyId,
          status: "ACTIVE",
          realtimeReady: true,
          accessEpoch: memberAccessEpoch,
          lastSeenAt: freshnessWindow,
        },
        select: { id: true },
      });
      if (!binding) {
        throw Object.assign(new Error("The authenticated reporting device has no fresh REALTIME capability for this creator"), {
          code: "LIVE_NOTIFICATION_REALTIME_UNAVAILABLE",
          status: 409,
        });
      }
      return device;
    };
    let device;
    try {
      device = await assertLiveBinding(prisma);
    } catch (error) {
      return res.status(Number(error?.status) || 403).json({ ok: false, code: error?.code || "LIVE_NOTIFICATION_REALTIME_UNAVAILABLE", error: error?.message || "Live notification reporter is not ready" });
    }

    const committed = await withRealtimeIngestGenerationFence({
      db: prisma, agencyId: ctx.creator.agencyId, userId, memberId: ctx.member.id,
      accessEpoch: memberAccessEpoch, creatorId: ctx.creator.id,
      work: async ({ tx }) => {
        await assertLiveBinding(tx);
        const result = await require("../services/data-change-processor-service").processLiveNotificationBatch({
          db:tx,creator:ctx.creator,member:ctx.member,device,input, ...(recoveryMode ? { recoveryMode } : {}),
        });
        if (!recoveryMode) return result;
        return { ...result, recoveryVersion: 1, requestId: input.requestId,
          dbNowMs: result.dbNowMs ?? +(await dbAuthorityNow({db: tx})) };
      },
    });
    return res.json({ ok:true, creatorId:ctx.creator.id, batchId:input.batchId, ...committed });

  } catch (error) {
    if (error?.issues) return validationError(res, error);
    if (error?.reconciliation && error.status === 409) {
      return res.status(409).json({ ok: false, code: error.code, ...error.reconciliation,
        recoveryVersion: 1, requestId: req.body.requestId });
    }
    console.error("[stats/notifications-live] failed:", error);
    return res.status(Number(error?.status) || 500).json({ ok: false, code: error?.code || "LIVE_NOTIFICATION_INGEST_FAILED", error: error?.message || "Failed" });
  }
});

router.post("/creators/:creatorId/notifications/live-v2", handleLiveNotifications);
router.post("/creators/:creatorId/notifications/live-status", handleLiveNotifications);
router.post("/creators/:creatorId/notifications/live-v3", handleLiveNotifications);


module.exports = router;
