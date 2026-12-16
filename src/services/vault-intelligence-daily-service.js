"use strict";

const prisma = require("../prisma");
const { readOwner, catalogProof } = require("./vault-catalog-authority");
const { dbAuthorityNow } = require("./db-time-authority-service");

const DAILY_VAULT_INTELLIGENCE_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DAILY_VAULT_INTELLIGENCE_SOURCE = "daily_vault_intelligence";
const ACTIVE_RUN_STATUSES = ["QUEUED", "RUNNING", "PAUSED"];

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function clean(value, max = 240) {
  return String(value ?? "").trim().slice(0, max);
}
function timestamp(value) {
  if (!value) return NaN;
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}
function mostRecent(values) {
  const times = values.map(timestamp).filter(Number.isFinite);
  return times.length ? new Date(Math.max(...times)) : null;
}
function isDue(lastAt, now, intervalMs = DAILY_VAULT_INTELLIGENCE_INTERVAL_MS) {
  const time = timestamp(lastAt);
  return Number.isFinite(time) && now.getTime() - time >= intervalMs;
}
function historyControl(run) {
  const control = object(object(run?.continuation).historyControl);
  return {
    state: clean(control.state, 40).toUpperCase(),
    at: control.at || run?.completedAt || run?.updatedAt || null,
  };
}

async function loadDailyVaultIntelligenceState({ agencyId, creatorId, db = prisma }) {
  const [snapshot, latestDiscovery, latestCompletedDiscovery, activeDialogRun, activeCatalogJob, owner] = await Promise.all([
    db.vaultUnsortedSnapshot.findUnique({
      where: { agencyId_creatorId: { agencyId, creatorId } },
      select: { payload: true, capturedAt: true, updatedAt: true },
    }),
    db.dialogScanRun.findFirst({
      where: { agencyId, creatorId, dialogId: "__dialog_discovery__" },
      orderBy: { createdAt: "desc" },
      select: { id: true, status: true, completedAt: true, updatedAt: true, continuation: true, generation: true },
    }),
    // A failed/cancelled maintenance attempt must not erase the timestamp of
    // the last authoritative discovery baseline. Keep this query separate from
    // latestDiscovery, which is still used for durable pause/cancel control.
    db.dialogScanRun.findFirst({
      where: { agencyId, creatorId, dialogId: "__dialog_discovery__", status: "COMPLETED" },
      orderBy: { completedAt: "desc" },
      select: { id: true, status: true, completedAt: true, updatedAt: true, continuation: true, generation: true },
    }),
    db.dialogScanRun.findFirst({
      where: { agencyId, creatorId, status: { in: ACTIVE_RUN_STATUSES } },
      orderBy: { updatedAt: "desc" },
      select: { id: true, dialogId: true, status: true, updatedAt: true },
    }),
    db.jobInstance.findFirst({
      where: { agencyId, creatorId, jobKey: "vault_unsorted_scan", status: { in: ["SCHEDULED", "CLAIMED"] } },
      orderBy: { createdAt: "desc" },
      select: { id: true, status: true, createdAt: true, updatedAt: true },
    }),
    typeof db.$queryRawUnsafe === "function" ? readOwner(db, { agencyId, creatorId }) : null,
  ]);

  const payload = object(snapshot?.payload);
  const scan = object(payload.scan);
  // The last exact publication anchors maintenance, even if the latest
  // attempt was partial. An incremental merge is never a new baseline.
  const catalogCompletedAt = mostRecent([catalogProof(payload)?.verifiedAt]);
  const discoveryCompletedAt = mostRecent([latestCompletedDiscovery?.completedAt]);

  return {
    snapshot,
    latestDiscovery,
    latestCompletedDiscovery,
    activeDialogRun,
    activeCatalogJob,
    catalogCompletedAt,
    discoveryCompletedAt,
    historyControl: historyControl(latestDiscovery),
    catalogControl: {
      state: owner?.status || clean(scan.status, 40).toUpperCase(),
      at: owner?.decidedAt || scan.completedAt || snapshot?.updatedAt || null,
      decisionRevision: owner?.decisionRevision || "0",
    },
  };
}

// Optimistic daily reads are only a proposal. Validate the same decision
// again under the catalog lock before inserting a job, even if a whole
// cancellation window has elapsed while the caller was suspended.
function catalogAdmission(state, now, intervalMs) {
  if (![state.catalogCompletedAt, state.discoveryCompletedAt].every(at => timestamp(at) > 0 && timestamp(at) <= now.getTime())) return "baseline_missing";
  if (!isDue(state.catalogCompletedAt, now, intervalMs)) return "fresh";
  if (state.catalogControl.state === "PAUSED") return "catalog_paused";
  if (state.catalogControl.state === "CANCELLED" && !isDue(state.catalogControl.at, now, intervalMs))
    return "catalog_cancelled_recently";
  if (state.activeDialogRun) return "waiting_for_dialogs";
  if (state.activeCatalogJob) return "already_in_flight";
  return null;
}

// An independent wake is useful only for a known future boundary. PAUSED and
// blocked lanes without a deadline still obey the usual owner and hourly gates.
function nextCatalogBoundary(state, now, intervalMs) {
  if (state.catalogControl.state === "PAUSED") return null;
  const last = state.catalogControl.state === "CANCELLED"
    ? Math.max(timestamp(state.catalogCompletedAt), timestamp(state.catalogControl.at))
    : timestamp(state.catalogCompletedAt);
  const due = new Date(last + intervalMs);
  return due > now ? due.toISOString() : null;
}

async function revalidateDailyCatalog({ agencyId, creatorId, db, now, observation }) {
  if (!observation) return "catalog_decision_changed";
  const current = await loadDailyVaultIntelligenceState({ agencyId, creatorId, db });
  return catalogAdmission(current, now, observation.intervalMs) ||
    (current.catalogControl.decisionRevision !== observation.decisionRevision ? "catalog_decision_changed" : null);
}

async function ensureDailyVaultIntelligenceCycle({
  agencyId,
  creatorId,
  now = null,
  db = prisma,
  intervalMs = DAILY_VAULT_INTELLIGENCE_INTERVAL_MS,
  forceDialogs = false,
  scheduleCatalog = null,
  scheduleDialogs = null,
} = {}) {
  if (!agencyId || !creatorId) return { ok: false, created: 0, reason: "missing_scope" };
  now ??= await dbAuthorityNow({ db, fallbackNow: new Date() });
  const state = await loadDailyVaultIntelligenceState({ agencyId, creatorId, db });

  // Daily maintenance is deliberately incremental. It must never create the
  // first heavy scan behind the operator's back; both authoritative baselines
  // must exist before automatic maintenance is allowed.
  if (![state.catalogCompletedAt, state.discoveryCompletedAt].every(at => timestamp(at) > 0 && timestamp(at) <= now.getTime())) {
    return {
      ok: true,
      created: 0,
      reason: "baseline_missing",
      catalogBaseline: Boolean(state.catalogCompletedAt),
      dialogBaseline: Boolean(state.discoveryCompletedAt),
    };
  }

  const catalogDue = isDue(state.catalogCompletedAt, now, intervalMs);
  const nextCatalogAt = nextCatalogBoundary(state, now, intervalMs);
  // Dialog history is maintained by realtime WS. Automatic discovery is only
  // allowed when a caller explicitly requests recovery (for example after every
  // device for the creator was offline for more than one hour).
  const dialogsDue = forceDialogs === true;
  if (!catalogDue && !dialogsDue) {
    return {
      ok: true,
      created: 0,
      reason: "fresh",
      nextCatalogAt,
      catalogCompletedAt: state.catalogCompletedAt.toISOString(),
      discoveryCompletedAt: state.discoveryCompletedAt.toISOString(),
      dialogMaintenance: "realtime_ws",
    };
  }

  const result = {
    ok: true,
    created: 0,
    reason: "daily_due",
    nextCatalogAt,
    catalog: null,
    dialogs: null,
  };

  if (catalogDue) {
    const reason = catalogAdmission(state, now, intervalMs);
    if (reason) {
      result.catalog = { created: false, reason,
        ...(reason === "waiting_for_dialogs" ? { runId: state.activeDialogRun.id, status: state.activeDialogRun.status } : {}),
        ...(reason === "already_in_flight" ? { jobId: state.activeCatalogJob.id } : {}) };
    } else {
      const startCatalog = scheduleCatalog || require("./vault-unsorted-service").scheduleVaultUnsortedScan;
      result.catalog = await startCatalog({
        agencyId,
        creatorId,
        userId: null,
        // Full traversal refreshes every expiring preview/source URL. The
        // completion path is merge-only and never removes previously known ids.
        mode: "full",
        source: DAILY_VAULT_INTELLIGENCE_SOURCE,
        priority: 45,
        db,
        dailyObservation: { decisionRevision: state.catalogControl.decisionRevision, intervalMs },
      });
      if (result.catalog?.created === true) result.created += 1;
    }
  }

  if (dialogsDue) {
    // Explicit recovery still waits for the catalog lane because both consume
    // the same creator runtime and OF read budget. Ordinary daily maintenance no
    // longer reaches this branch: realtime WS owns dialog freshness.
    if (state.activeCatalogJob || result.catalog?.created === true) {
      result.dialogs = { created: false, reason: "waiting_for_catalog" };
    } else if (state.historyControl.state === "PAUSED") {
      result.dialogs = { created: false, reason: "history_paused" };
    } else if (["CANCELLED", "CANCELED"].includes(state.historyControl.state)
      && !isDue(state.historyControl.at, now, intervalMs)) {
      // Cancel stops the current maintenance attempt and suppresses automatic
      // recreation for the rest of the 24-hour window. It is not a permanent
      // disable switch; a later daily cycle may run normally.
      result.dialogs = { created: false, reason: "history_cancelled_recently" };
    } else if (state.activeDialogRun) {
      result.dialogs = {
        created: false,
        reason: "already_in_flight",
        runId: state.activeDialogRun.id,
        status: state.activeDialogRun.status,
      };
    } else {
      const startDialogs = scheduleDialogs || require("./dialog-intelligence-service").restartCreatorDialogPlan;
      result.dialogs = await startDialogs({
        agencyId,
        creatorId,
        childMode: "incremental",
        forceChildFull: false,
        source: DAILY_VAULT_INTELLIGENCE_SOURCE,
        generation: null,
        pageLimit: 50,
        overlapPages: 2,
        maxPages: 10_000,
        priority: 55,
        knownMessageThreshold: 1,
        userId: null,
      });
      if (result.dialogs?.created === true) result.created += 1;
    }
  }

  if (result.created === 0) {
    const reasons = [result.catalog?.reason, result.dialogs?.reason].filter(Boolean);
    result.reason = reasons.length ? reasons.join("+") : "nothing_scheduled";
  }
  return result;
}

module.exports = {
  DAILY_VAULT_INTELLIGENCE_INTERVAL_MS,
  DAILY_VAULT_INTELLIGENCE_SOURCE,
  loadDailyVaultIntelligenceState,
  ensureDailyVaultIntelligenceCycle,
  revalidateDailyCatalog,
  isDue,
};
