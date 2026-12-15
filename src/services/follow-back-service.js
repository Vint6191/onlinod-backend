"use strict";
const { subscriptionSql, subscriptionProjectionSql, resolveSubscription, presentRelationship } = require("./fan-subscription-decision");
const { inheritSchedulerFailureCauses } = require("./scheduler-failure-cause");

const prisma = require("../prisma");
const { readAutomationDay, followDailyFilter } = require("./automation-daily-quota-service");
const { readPublishedSubscriberDirectory } = require("./published-subscriber-summary");
const { readSubscriberConsumerPage } = require("./fan-consumer-cursor-service");
const { assertAutomationDeliveryAdoption } = require("./automation-delivery-adoption-guard");
const { nextAutomationWriteSlot } = require("./automation-pacing-service");
const { runWithAutomationWriteCommitFence, lockAutomationWriteCommitFence } = require("./automation-write-commit-fence-service");
const { withDbAdvisoryXactLock } = require("./db-transaction-service");
const { queueTotal, queueWhere } = require("./automation-queue-metrics");
const { PRECOMMIT_MUTABLE_STATUSES, ACTIVE_WRITE_WORKFLOW_STATUSES, CREATOR_WRITE_LANE_STATUSES } = require("./automation-delivery-statuses");
const {
  FOLLOW_BACK_MODULE_KEY,
  getAutomationControlSnapshot,
  assertAutomationEnabled,
  normalizeFollowBackSettings,
  requireCreator,
} = require("./automation-control-service");
const { listActionDeliveries, retryActionDelivery } = require("./automation-action-delivery-service");
const { evaluateCandidate, activeTypeSql } = require("./follow-back-rules");
const { readFanCurrent, scheduleFanDataPointRefresh, scheduleDurableFanDataRefreshDebt } = require("./fan-data-authority-service");
const { assertSubscriberPublicationIdle } = require("./subscriber-publication-fence-service");
const {
  readFanCurrentMap,
  evaluateFollowBackCurrent,
} = require("./fan-current-consumer-service");

const FOLLOW_BACK_ACTION_TYPE = "FOLLOW_BACK";
const followBackTarget = require("./follow-back-target-service");
const ACTIVE_DELIVERY_STATUSES = [...ACTIVE_WRITE_WORKFLOW_STATUSES];

function clean(value, max = 500) { const text = String(value ?? "").trim(); return text ? text.slice(0, max) : null; }

async function projectFollowBackProjectionChunk({ db = prisma, agencyId, creatorId, runId, itemIds = [], now = new Date() }) {
  const ids = [...new Set((Array.isArray(itemIds) ? itemIds : []).map((value) => clean(value, 180)).filter(Boolean))].slice(0, 500);
  if (!ids.length) return { ok: true, count: 0, runId };
  const control = await getAutomationControlSnapshot({ agencyId, creatorId, db });
  const settings = normalizeFollowBackSettings(control.modules.follow_back.settings);
  await db.$executeRawUnsafe(
    `
    INSERT INTO "FollowBackCandidate" (
      "id", "agencyId", "creatorId", "fanId", "dialogId", "username", "displayName", "avatarUrl",
      "subscriptionType", "isActive", "canReceiveChatMessage", "subscribedByCreator", "discoveredAt",
      "lastSeenAt", "eligibilityReason", "ignored", "blocked", "state", "generation", "cooldownUntil", "snapshotRunId",
      "metadata", "createdAt", "updatedAt"
    )
    SELECT
      'follow_' || md5(i."creatorId" || ':' || i."fanId"), i."agencyId", i."creatorId", i."fanId", i."dialogId",
      f."username", f."displayName", f."avatarUrl", r."fanSubscriptionType", effective.active, r."canReceiveChatMessage",
      r."creatorFollowsFan", $2, r."lastSeenAt",
      CASE WHEN r."creatorFollowsFan" = true THEN 'already_followed' WHEN effective.active = false THEN 'expired_subscriber' WHEN effective.active = true THEN 'active_subscriber' ELSE 'fan_subscription_state_unknown' END,
      false, false, CASE WHEN r."creatorFollowsFan" = true THEN 'FOLLOWED' ELSE 'CANDIDATE' END,
      1, NULL, i."runId",
      COALESCE(i."metadata", '{}'::jsonb) || jsonb_build_object(
        'source', 'fan_relationship_current', 'snapshotRunId', i."runId", 'fanSubscribesToCreator', r."fanSubscribesToCreator", 'relationshipObservedAt', r."observedAt"
      ), $2, $2
    FROM "SubscriberScanItem" i
    JOIN "CreatorFan" f ON f."creatorId" = i."creatorId" AND f."onlyFansUserId" = i."fanId"
    JOIN "CreatorFanRelationshipCurrent" r ON r."creatorId" = i."creatorId" AND r."onlyFansUserId" = i."fanId"
    ${subscriptionProjectionSql()}
    WHERE i."runId" = $1 AND i."id" = ANY($4::text[])
    ON CONFLICT ("creatorId", "fanId") DO UPDATE SET
      "dialogId" = EXCLUDED."dialogId", "username" = EXCLUDED."username", "displayName" = EXCLUDED."displayName", "avatarUrl" = EXCLUDED."avatarUrl",
      "subscriptionType" = EXCLUDED."subscriptionType", "isActive" = EXCLUDED."isActive", "canReceiveChatMessage" = EXCLUDED."canReceiveChatMessage",
      "subscribedByCreator" = EXCLUDED."subscribedByCreator", "lastSeenAt" = EXCLUDED."lastSeenAt",
      "eligibilityReason" = CASE WHEN "FollowBackCandidate"."blocked" = true THEN 'blocked' WHEN "FollowBackCandidate"."ignored" = true THEN 'ignored' WHEN EXCLUDED."subscribedByCreator" = true THEN 'already_followed' WHEN EXCLUDED."isActive" = false THEN 'expired_subscriber' WHEN EXCLUDED."isActive" = true THEN 'active_subscriber' ELSE 'fan_subscription_state_unknown' END,
      "state" = CASE WHEN "FollowBackCandidate"."blocked" = true THEN 'BLOCKED' WHEN "FollowBackCandidate"."ignored" = true THEN 'IGNORED' WHEN EXCLUDED."subscribedByCreator" = true THEN 'FOLLOWED' ELSE 'CANDIDATE' END,
      "generation" = CASE WHEN "FollowBackCandidate"."subscribedByCreator" = true AND EXCLUDED."subscribedByCreator" = false THEN "FollowBackCandidate"."generation" + 1 ELSE "FollowBackCandidate"."generation" END,
      "cooldownUntil" = CASE WHEN "FollowBackCandidate"."subscribedByCreator" = true AND EXCLUDED."subscribedByCreator" = false THEN $2 + ($3 * INTERVAL '1 day') ELSE "FollowBackCandidate"."cooldownUntil" END,
      "snapshotRunId" = EXCLUDED."snapshotRunId",
      "metadata" = COALESCE("FollowBackCandidate"."metadata", '{}'::jsonb) || EXCLUDED."metadata",
      "updatedAt" = EXCLUDED."updatedAt"
    `,
    runId, now, settings.refollowCooldownDays, ids,
  );
  return { ok: true, count: ids.length, runId };
}

async function staleFollowBackProjectionFans({ db = prisma, agencyId, creatorId, runId, fanIds = [], now = new Date() }) {
  const ids = [...new Set((Array.isArray(fanIds) ? fanIds : []).map((value) => clean(value, 180)).filter(Boolean))].slice(0, 500);
  if (!ids.length) return { ok: true, count: 0, runId };
  const updated = await db.followBackCandidate.updateMany({
    where: { agencyId, creatorId, fanId: { in: ids }, snapshotRunId: { not: runId } },
    data: { state: "STALE", eligibilityReason: "stale_candidate", updatedAt: now },
  });
  return { ok: true, count: Number(updated?.count || 0), runId };
}

async function refreshFollowBackProjection({ db = prisma, agencyId, creatorId, runId }) {
  const run = await db.subscriberScanRun.findFirst({
    where: { id: runId, agencyId, creatorId, status: "PUBLISHED" },
    select: { id: true, publishedAt: true },
  });
  if (!run) return { ok: false, reason: "snapshot_not_published", count: 0 };
  const now = new Date();
  const control = await getAutomationControlSnapshot({ agencyId, creatorId, db });
  const settings = normalizeFollowBackSettings(control.modules.follow_back.settings);

  await db.$executeRawUnsafe(
    `
    INSERT INTO "FollowBackCandidate" (
      "id", "agencyId", "creatorId", "fanId", "dialogId", "username", "displayName", "avatarUrl",
      "subscriptionType", "isActive", "canReceiveChatMessage", "subscribedByCreator", "discoveredAt",
      "lastSeenAt", "eligibilityReason", "ignored", "blocked", "state", "generation", "cooldownUntil", "snapshotRunId",
      "metadata", "createdAt", "updatedAt"
    )
    SELECT
      'follow_' || md5(i."creatorId" || ':' || i."fanId"), i."agencyId", i."creatorId", i."fanId", i."dialogId",
      f."username", f."displayName", f."avatarUrl", r."fanSubscriptionType", effective.active, r."canReceiveChatMessage",
      r."creatorFollowsFan", $2, r."lastSeenAt",
      CASE
        WHEN r."creatorFollowsFan" = true THEN 'already_followed'
        WHEN effective.active = false THEN 'expired_subscriber'
        WHEN effective.active = true THEN 'active_subscriber'
        ELSE 'fan_subscription_state_unknown'
      END,
      false, false,
      CASE WHEN r."creatorFollowsFan" = true THEN 'FOLLOWED' ELSE 'CANDIDATE' END,
      1, NULL, i."runId",
      COALESCE(i."metadata", '{}'::jsonb) || jsonb_build_object(
        'source', 'fan_relationship_current', 'snapshotRunId', i."runId", 'fanSubscribesToCreator', r."fanSubscribesToCreator", 'relationshipObservedAt', r."observedAt"
      ), $2, $2
    FROM "SubscriberScanItem" i
    JOIN "CreatorFan" f ON f."creatorId" = i."creatorId" AND f."onlyFansUserId" = i."fanId"
    JOIN "CreatorFanRelationshipCurrent" r ON r."creatorId" = i."creatorId" AND r."onlyFansUserId" = i."fanId"
    ${subscriptionProjectionSql()}
    WHERE i."runId" = $1
    ON CONFLICT ("creatorId", "fanId") DO UPDATE SET
      "dialogId" = EXCLUDED."dialogId",
      "username" = EXCLUDED."username",
      "displayName" = EXCLUDED."displayName",
      "avatarUrl" = EXCLUDED."avatarUrl",
      "subscriptionType" = EXCLUDED."subscriptionType",
      "isActive" = EXCLUDED."isActive",
      "canReceiveChatMessage" = EXCLUDED."canReceiveChatMessage",
      "subscribedByCreator" = EXCLUDED."subscribedByCreator",
      "lastSeenAt" = EXCLUDED."lastSeenAt",
      "eligibilityReason" = CASE
        WHEN "FollowBackCandidate"."blocked" = true THEN 'blocked'
        WHEN "FollowBackCandidate"."ignored" = true THEN 'ignored'
        WHEN EXCLUDED."subscribedByCreator" = true THEN 'already_followed'
        WHEN EXCLUDED."isActive" = false THEN 'expired_subscriber'
        WHEN EXCLUDED."isActive" = true THEN 'active_subscriber'
        ELSE 'fan_subscription_state_unknown'
      END,
      "state" = CASE
        WHEN "FollowBackCandidate"."blocked" = true THEN 'BLOCKED'
        WHEN "FollowBackCandidate"."ignored" = true THEN 'IGNORED'
        WHEN EXCLUDED."subscribedByCreator" = true THEN 'FOLLOWED'
        ELSE 'CANDIDATE'
      END,
      "generation" = CASE
        WHEN "FollowBackCandidate"."subscribedByCreator" = true AND EXCLUDED."subscribedByCreator" = false
          THEN "FollowBackCandidate"."generation" + 1
        ELSE "FollowBackCandidate"."generation"
      END,
      "cooldownUntil" = CASE
        WHEN "FollowBackCandidate"."subscribedByCreator" = true AND EXCLUDED."subscribedByCreator" = false
          THEN $2 + ($3 * INTERVAL '1 day')
        ELSE "FollowBackCandidate"."cooldownUntil"
      END,
      "snapshotRunId" = EXCLUDED."snapshotRunId",
      "metadata" = COALESCE("FollowBackCandidate"."metadata", '{}'::jsonb) || EXCLUDED."metadata",
      "updatedAt" = EXCLUDED."updatedAt"
    `,
    runId,
    now,
    settings.refollowCooldownDays,
  );

  await db.followBackCandidate.updateMany({
    where: { agencyId, creatorId, snapshotRunId: { not: runId } },
    data: { state: "STALE", eligibilityReason: "stale_candidate", updatedAt: now },
  });
  const count = await db.followBackCandidate.count({ where: { agencyId, creatorId, snapshotRunId: runId } });

  let planned = null;
  if (control.effective.followBackEnabled && control.modules.follow_back.settings.automatic) {
    planned = await planFollowBack({ db, agencyId, creatorId, userId: null, source: "snapshot_publish" });
  }
  return { ok: true, count, runId, planned };
}

async function sessionWriteWorkerCount({ agencyId, creatorId, db = prisma }) {
  const freshAfter = new Date(Date.now() - 2 * 60_000);
  return db.deviceCreatorBinding.count({
    where: {
      agencyId,
      creatorId,
      status: "ACTIVE",
      sessionWriteReady: true,
      lastSeenAt: { gte: freshAfter },
      device: { lastSeenAt: { gte: freshAfter } },
    },
  });
}


async function planFollowBackLocked({ db, agencyId, creatorId, userId, fanId = null, source = "manual", priority = 60 }) {
  await lockAutomationWriteCommitFence({ db, agencyId, creatorId });
  await requireCreator(agencyId, creatorId, db);
  await assertSubscriberPublicationIdle({ db, agencyId, creatorId });
  const control = await assertAutomationEnabled({ agencyId, creatorId, moduleKey: FOLLOW_BACK_MODULE_KEY, db });
  const settings = normalizeFollowBackSettings(control.modules.follow_back.settings);
  const state = await db.subscriberDirectoryState.findFirst({ where: { agencyId, creatorId, status: "READY" } });
  if (!state?.currentRunId) throw Object.assign(new Error("Subscriber snapshot is not ready"), { code: "snapshot_not_ready", status: 409 });

  const day = await readAutomationDay({db, agencyId});
  const { now } = day;
  const [completedToday, activeCount] = await Promise.all([
    db.automationDelivery.count({where: followDailyFilter({agencyId,creatorId,moduleKey:"follow_back",day})}),
    db.automationDelivery.count({
      where: { agencyId, creatorId, moduleKey: FOLLOW_BACK_MODULE_KEY, actionType: FOLLOW_BACK_ACTION_TYPE, status: { in: ACTIVE_DELIVERY_STATUSES } },
    }),
  ]);
  let capacity = Math.max(0, settings.dailyLimit - completedToday - activeCount);

  const candidateWhere = {
    agencyId,
    creatorId,
    snapshotRunId: state.currentRunId,
    ...(fanId ? { fanId } : {
      blocked: false,
      ignored: false,
      state: { not: "STALE" },
      generation: { lte: 1 },
      OR: [{ cooldownUntil: null }, { cooldownUntil: { lte: now } }],
    }),
  };

  const summary = {
    scanned: 0,
    created: 0,
    existing: 0,
    skipped: {},
    dailyLimit: settings.dailyLimit,
    completedToday,
    activeCount,
    workerCount: await sessionWriteWorkerCount({ agencyId, creatorId, db }),
  };
  const skip = (code) => { summary.skipped[code] = (summary.skipped[code] || 0) + 1; };
  const refreshPlan = require("./fan-refresh-targets").newRefreshPlan();

  const batchSize = fanId ? 1 : 500;
  if (fanId || capacity > 0) {
    if (!fanId) {
      const page = await readSubscriberConsumerPage({ db, agencyId, creatorId, runId: state.currentRunId,
        consumerKey: "follow_back:planning", limit: batchSize });
      candidateWhere.fanId = { in: page.map((row) => row.fanId) };
    }
    const candidates = await db.followBackCandidate.findMany({
      where: candidateWhere,
      orderBy: [{ discoveredAt: "asc" }, { id: "asc" }],
      take: batchSize,
    });
    summary.scanned += candidates.length;
    const currentByFan = await readFanCurrentMap(db, {
      agencyId,
      creatorId,
      fanIds: candidates.map((candidate) => candidate.fanId),
    });

    for (const candidate of candidates) {
      const current = currentByFan.get(String(candidate.fanId || "")) || null;
      const eligibility = evaluateFollowBackCurrent(candidate, current, settings, now);
      if (!eligibility.eligible) {
        skip(eligibility.code);
        if (eligibility.refreshRequired === true && candidate.fanId) refreshPlan.add(candidate.fanId, eligibility.refreshFields, candidate);
        // The projection remains the source of discovery metadata. For broad
        // planning sweeps we expose the calculated skip code in the summary/UI
        // without issuing thousands of no-op row updates. Manual fan actions do
        // persist the exact reason, and already-followed is a real state change.
        if (fanId || eligibility.code === "already_followed") {
          await db.followBackCandidate.update({
            where: { id: candidate.id },
            data: {
              eligibilityReason: eligibility.code,
              state: eligibility.code === "already_followed" ? "FOLLOWED" : candidate.state,
              latestError: eligibility.code,
            },
          });
        }
        continue;
      }
      if (capacity <= 0) { skip("daily_limit"); continue; }
      const active = await followBackTarget.otherTarget(db, { agencyId, creatorId, targetId: candidate.fanId });
      if (active) { summary.existing += 1; skip("active_delivery"); continue; }

      const idempotencyKey = `follow_back:${creatorId}:${candidate.fanId}:${candidate.generation}`;
      const existing = assertAutomationDeliveryAdoption(await db.automationDelivery.findUnique({ where: { idempotencyKey } }), { agencyId, creatorId, moduleKey: FOLLOW_BACK_MODULE_KEY, actionType: FOLLOW_BACK_ACTION_TYPE });
      if (existing) {
        summary.existing += 1;
        const denied = await followBackTarget.ownerReason(db,existing,candidate);
        if (denied) { skip(denied); continue; }
        const changed = await db.followBackCandidate.updateMany({
          where: { id: candidate.id, generation:candidate.generation, latestDeliveryId:candidate.latestDeliveryId,
            blocked:false, ignored:false, snapshotRunId:candidate.snapshotRunId },
          data: { latestDeliveryId: existing.id, latestActionType: existing.actionType, latestStatus: existing.status, latestError: existing.failureCode },
        });
        if (!changed.count) skip("stale_candidate");
        continue;
      }

      const pacing = {};
      const notBefore = await nextAutomationWriteSlot({
        pacing, now,
        db,
        agencyId,
        creatorId,
        actionType: FOLLOW_BACK_ACTION_TYPE,
        workspaceSettings: control.workspace.settings,
        actionSettings: settings,
      });
      try {
        const delivery = await db.automationDelivery.create({
          data: {
            agencyId,
            creatorId,
            originKind: "AUTOMATION",
            moduleKey: FOLLOW_BACK_MODULE_KEY,
            actionType: FOLLOW_BACK_ACTION_TYPE,
            targetId: candidate.fanId,
            fanId: candidate.fanId,
            dialogId: candidate.dialogId,
            idempotencyKey,
            generation: candidate.generation,
            priority: fanId ? Math.max(100, priority) : priority,
            payload: {
              pacing,
              fanId: candidate.fanId,
              username: candidate.username,
              displayName: candidate.displayName,
              subscriptionType: current?.relationship?.fanSubscriptionType ?? null,
              snapshotRunId: candidate.snapshotRunId,
              source,
            },
            status: "QUEUED",
            scheduledAt: now,
            notBefore,
            maxAttempts: settings.maxAttempts,
            createdByUserId: userId || null,
            result: { plannedBy: source, plannedAt: now.toISOString() },
          },
        });
        await db.followBackCandidate.update({
          where: { id: candidate.id },
          data: {
            state: "QUEUED",
            eligibilityReason: eligibility.code,
            latestDeliveryId: delivery.id,
            latestActionType: delivery.actionType,
            latestStatus: delivery.status,
            latestError: null,
          },
        });
        capacity -= 1;
        summary.created += 1;
      } catch (error) {
        if (error?.code === "P2002") {
          summary.existing += 1;
          skip("active_delivery");
          continue;
        }
        throw error;
      }
    }

  }
  return { ok: true, creatorId, source, summary, ...refreshPlan.result() };
}

async function scheduleFollowBackCurrentRefresh({
  db = prisma,
  agencyId,
  creatorId,
  fanIds = [],
  priority = 60,
  trigger = "planning",
  refreshFields = [], refreshTargets, generation, snapshotRunId,
  scheduleFanRefresh = (args) => scheduleFanDataPointRefresh({ ...args, db }),
} = {}) {
  return scheduleDurableFanDataRefreshDebt({
    agencyId, creatorId, fanIds, consumer: "follow_back", reason: "follow_back_current_unknown",
    priority: Math.max(85, Number(priority) || 60), trigger, refreshFields, refreshTargets, generation, snapshotRunId, scheduleFanRefresh,
  });
}

async function planFollowBack(input) {
  const db = input.db || prisma;
  const result = await withDbAdvisoryXactLock({
    db,
    key: `follow_back_plan:${input.agencyId}:${input.creatorId}`,
    options: { timeout: 30_000 },
    work: (tx) => planFollowBackLocked({ ...input, db: tx }),
  });
  const fanRefresh = await scheduleFollowBackCurrentRefresh({
    agencyId: input.agencyId,
    creatorId: input.creatorId,
    fanIds: result.refreshFanIds,
    refreshFields: result.refreshFields || [],
    refreshTargets: result.refreshTargets,
    priority: input.priority || 60,
    trigger: "planning",
    scheduleFanRefresh: input.scheduleFanRefresh || ((args) => scheduleFanDataPointRefresh({ ...args, db })),
  });
  if (!fanRefresh.requested) return { ...result, refreshFanIds: [] };
  return { ...result, refreshFanIds: fanRefresh.fanIds, fanRefresh };
}

async function ensureAutomaticFollowBack({ agencyId, creatorId, source = "recurring_sweep", db = prisma, scheduleFanRefresh = (args) => scheduleFanDataPointRefresh({ ...args, db }) }) {
  const control = await getAutomationControlSnapshot({ agencyId, creatorId, db });
  if (!control.effective.followBackEnabled) return { ok: true, created: false, reason: "module_disabled" };
  if (!control.modules.follow_back.settings.automatic) return { ok: true, created: false, reason: "automatic_disabled" };
  const directory = await db.subscriberDirectoryState.findFirst({
    where: { agencyId, creatorId, status: "READY" },
    select: { currentRunId: true },
  });
  if (!directory?.currentRunId) return { ok: true, created: false, reason: "snapshot_not_ready" };
  const planned = await planFollowBack({ agencyId, creatorId, userId: null, source, priority: 50, db, scheduleFanRefresh });
  const refreshDebt = Number(planned?.fanRefresh?.requested || 0) > 0 && planned?.fanRefresh?.durable !== true;
  return inheritSchedulerFailureCauses({
    ok: !refreshDebt,
    created: planned.summary.created > 0,
    reason: refreshDebt ? "fan_refresh_debt_not_durable" : (planned.summary.created > 0 ? "planned" : "nothing_due"),
    planned,
  }, refreshDebt ? [planned.fanRefresh] : []);
}

async function retryCandidateDelivery({ agencyId, creatorId, fanId, actorUserId, db = prisma }) {
  const candidate = await db.followBackCandidate.findFirst({
    where: { agencyId, creatorId, fanId },
    select: { id: true, latestDeliveryId: true },
  });
  if (!candidate) {
    throw Object.assign(new Error("Follow Back candidate not found"), { code: "candidate_not_found", status: 404 });
  }
  if (!candidate.latestDeliveryId) {
    throw Object.assign(new Error("Candidate has no delivery to retry"), { code: "candidate_delivery_not_found", status: 409 });
  }
  const retried = await retryActionDelivery({ db, agencyId, actorUserId, deliveryId: candidate.latestDeliveryId });
  await db.followBackCandidate.update({
    where: { id: candidate.id },
    data: {
      state: "QUEUED",
      latestStatus: retried.delivery.status,
      latestError: null,
    },
  });
  return retried;
}

async function setCandidateState({ agencyId, creatorId, fanId, action, db = prisma }) {
  const normalized = clean(action, 40);
  if (!["ignore", "block", "restore"].includes(normalized)) {
    throw Object.assign(new Error("Invalid candidate action"), { code: "invalid_candidate_action", status: 400 });
  }

  if (normalized === "restore") {
    const candidate = await db.followBackCandidate.findFirst({ where: { agencyId, creatorId, fanId } });
    if (!candidate) throw Object.assign(new Error("Follow Back candidate not found"), { code: "candidate_not_found", status: 404 });
    const updated = await db.followBackCandidate.update({
      where: { id: candidate.id },
      data: {
        blocked: false,
        ignored: false,
        state: "CANDIDATE",
        eligibilityReason: "restored",
      },
    });
    return { ok: true, candidate: updated };
  }

  return runWithAutomationWriteCommitFence({
    db,
    agencyId, creatorId,
    options: { timeout: 30_000 },
    work: async (tx) => {
      const candidate = await tx.followBackCandidate.findFirst({ where: { agencyId, creatorId, fanId } });
      if (!candidate) throw Object.assign(new Error("Follow Back candidate not found"), { code: "candidate_not_found", status: 404 });
      const data = normalized === "ignore"
        ? { ignored: true, blocked: false, state: "IGNORED", eligibilityReason: "ignored" }
        : { blocked: true, ignored: false, state: "BLOCKED", eligibilityReason: "blocked" };
      const updated = await tx.followBackCandidate.update({ where: { id: candidate.id }, data });
      const deliveryWhere = {
        agencyId, creatorId, moduleKey: FOLLOW_BACK_MODULE_KEY, targetId: fanId,
        status: { in: PRECOMMIT_MUTABLE_STATUSES },
      };
      if (typeof tx.automationDelivery.findMany !== "function") {
        // Legacy/in-memory TransactionClient adapter used by semantic tests. Production Prisma
        // always exposes findMany; this compatibility path preserves the pre-existing atomic
        // status fence but has no read-lease store to reconcile.
        await tx.automationDelivery.updateMany({
          where: deliveryWhere,
          data: {
            status: "CANCELED",
            failureCode: normalized === "block" ? "blocked" : "ignored",
            lastError: `Candidate ${normalized}d`, finishedAt: new Date(),
            claimedByDeviceId: null, claimedAt: null, claimUntil: null, leaseTokenHash: null, leaseRevision: { increment: 1 },
          },
        });
      } else {
        const deliveries = await tx.automationDelivery.findMany({
          where: deliveryWhere,
          select: { id: true, leaseRevision: true },
        });
        for (const row of deliveries) {
          const changed = await tx.automationDelivery.updateMany({
            where: { id: row.id, leaseRevision: row.leaseRevision, status: { in: PRECOMMIT_MUTABLE_STATUSES } },
            data: {
              status: "CANCELED",
              failureCode: normalized === "block" ? "blocked" : "ignored",
              lastError: `Candidate ${normalized}d`, finishedAt: new Date(),
              claimedByDeviceId: null, claimedAt: null, claimUntil: null, leaseTokenHash: null, leaseRevision: { increment: 1 },
            },
          });
          if (changed.count && typeof tx.fanObservationReadLease?.deleteMany === "function") {
            await tx.fanObservationReadLease.deleteMany({ where: { deliveryId: row.id, leaseRevision: row.leaseRevision } });
          }
        }
      }
      return { ok: true, candidate: updated };
    },
  });
}


async function countEligibleCandidates({ agencyId, creatorId, settings, now = new Date(), db = prisma }) {
  const rows = await db.$queryRawUnsafe(
    `
    SELECT COUNT(*)::bigint AS "count"
    FROM "FollowBackCandidate" c
    JOIN "CreatorFanRelationshipCurrent" r
      ON r."creatorId" = c."creatorId" AND r."onlyFansUserId" = c."fanId"
    WHERE c."agencyId" = $1
      AND c."creatorId" = $2
      AND c."blocked" = false
      AND c."ignored" = false
      AND c."state" <> 'STALE'
      AND r."creatorFollowsFanAuthorityVersion" IS NOT NULL
      AND (r."fanSubscriptionActiveAuthorityVersion" IS NOT NULL
        OR r."fanSubscribesToCreatorAuthorityVersion" IS NOT NULL OR r."fanSubscriptionExpiresAtAuthorityVersion" IS NOT NULL
        OR ($4 AND $5 AND $6 AND $7))
      AND COALESCE(c."generation", 1) <= 1
      AND (c."cooldownUntil" IS NULL OR c."cooldownUntil" <= ($3::timestamptz AT TIME ZONE 'UTC'))
      AND r."creatorFollowsFan" IS NOT TRUE
      AND CASE ${subscriptionSql("r","$3")}
        WHEN 'EXPIRED' THEN $5
        WHEN 'ACTIVE' THEN $4 AND (${activeTypeSql})
        WHEN 'UNKNOWN' THEN $4 AND $5 AND $6 AND $7
        ELSE false END
    `,
    agencyId, creatorId, now,
    settings.activeSubscribers === true,
    settings.expiredSubscribers === true,
    settings.freeSubscribers === true,
    settings.paidSubscribers === true,
  );
  return Number(rows?.[0]?.count || 0);
}

async function countCanonicalAlreadyFollowed({ agencyId, creatorId, db = prisma }) {
  const rows = await db.$queryRawUnsafe(
    `
    SELECT COUNT(*)::bigint AS "count"
    FROM "FollowBackCandidate" c
    JOIN "CreatorFanRelationshipCurrent" r
      ON r."creatorId" = c."creatorId" AND r."onlyFansUserId" = c."fanId"
    WHERE c."agencyId" = $1 AND c."creatorId" = $2
      AND r."creatorFollowsFanAuthorityVersion" IS NOT NULL
      AND r."creatorFollowsFan" = true
    `,
    agencyId, creatorId,
  );
  return Number(rows?.[0]?.count || 0);
}

async function listFollowBack({ agencyId, creatorId, search = "", state = null, offset = 0, limit = 100 }) {
  await requireCreator(agencyId, creatorId);
  const take = Math.max(1, Math.min(500, Number(limit) || 100));
  const skip = Math.max(0, Number(offset) || 0);
  const query = require("./automation-search").automationSearch(search);
  const where = {
    agencyId,
    creatorId,
    ...(state ? { state } : {}),
    ...(query ? { OR: [
      { fanId: { contains: query, mode: "insensitive" } },
      { username: { contains: query, mode: "insensitive" } },
      { displayName: { contains: query, mode: "insensitive" } },
    ] } : {}),
  };
  const day = await readAutomationDay({ db: prisma, agencyId });
  const { now } = day;
  const control = await getAutomationControlSnapshot({ agencyId, creatorId });
  const settings = normalizeFollowBackSettings(control.modules.follow_back.settings);
  const scope = { agencyId, creatorId, moduleKey: FOLLOW_BACK_MODULE_KEY };
  const [items, count, deliveriesByStatus, queued, claimed, completedToday, completedMonth, workerCount, lastRun, allCandidates, totalEligible, alreadyFollowed] = await Promise.all([
    prisma.followBackCandidate.findMany({ where, orderBy: [{ updatedAt: "desc" }], skip, take }),
    prisma.followBackCandidate.count({ where }),
    prisma.automationDelivery.groupBy({
      by: ["status", "actionType"],
      where: { ...scope, originKind: "AUTOMATION",
        OR: [{ status: { not: "FAILED" } }, require("./automation-result-filters").knownFailureWhere()] },
      _count: { _all: true },
    }),
    prisma.automationDelivery.count({ where: queueWhere(scope, now, "QUEUED") }),
    prisma.automationDelivery.count({ where: queueWhere(scope, now, "RUNNING") }),
    prisma.automationDelivery.count({
      where: followDailyFilter({ agencyId, creatorId, moduleKey: "follow_back", day }),
    }),
    prisma.automationDelivery.count({
      where: followDailyFilter({ agencyId, creatorId, moduleKey: "follow_back", day, month: true }),
    }),
    sessionWriteWorkerCount({ agencyId, creatorId }),
    prisma.automationDelivery.findFirst({
      where: { ...scope, originKind: "AUTOMATION", actionType: FOLLOW_BACK_ACTION_TYPE },
      orderBy: { updatedAt: "desc" },
      select: { updatedAt: true, status: true },
    }),
    prisma.followBackCandidate.count({ where: { agencyId, creatorId } }),
    countEligibleCandidates({ agencyId, creatorId, settings, now, db: prisma }),
    countCanonicalAlreadyFollowed({ agencyId, creatorId, db: prisma }),
  ]);
  const statusCounts = Object.fromEntries(deliveriesByStatus.filter(row => row.actionType === FOLLOW_BACK_ACTION_TYPE)
    .map((row) => [row.status, row._count._all]));
  const currentRows = await readFanCurrent(prisma, {
    agencyId, creatorId, onlyFansUserIds: items.map((item) => item.fanId).filter(Boolean),
  });
  const currentByFan = new Map(currentRows.map((row) => [String(row.onlyFansUserId), row]));
  const clarificationPlan = require("./fan-refresh-targets").newRefreshPlan();
  const publicItems = items.map((item) => {
    const current = currentByFan.get(String(item.fanId || '')) || null;
    const eligibility = evaluateFollowBackCurrent(item, current, settings, now);
    if (eligibility.refreshRequired && eligibility.refreshFields?.length && item.fanId)
      clarificationPlan.add(item.fanId, eligibility.refreshFields, item);
    return {
      ...item,
      currentEligibility: eligibility.code,
      eligible: eligibility.eligible,
      platformIdentity: current?.platformIdentity || null,
      relationship: presentRelationship(current?.relationship, now),
      value: current?.value || null,
      username: current?.platformIdentity?.username ?? item.username ?? null,
      displayName: current?.platformIdentity?.platformDisplayName ?? item.displayName ?? null,
      avatarUrl: current?.platformIdentity?.avatarUrl ?? item.avatarUrl ?? null,
      platformReportedTotalSpendCents: current?.value?.platformReportedTotalSpendCents ?? null,
      valueAvailability: current?.value?.availability ?? 'NOT_FETCHED',
      // Compatibility aliases are derived from the canonical relationship at response time.
      subscriptionType: current?.relationship?.fanSubscriptionType ?? null,
      isActive: resolveSubscription(current?.relationship, now).active,
      subscribedByCreator: current?.relationship?.creatorFollowsFan ?? null,
    };
  });
  const progress = await require("./fan-point-coverage").audienceProgress(
    prisma, { agencyId, creatorId }, "follow_back", clarificationPlan.result().refreshTargets, now);
  for (const item of publicItems) {
    const clarification = progress.get(item.fanId);
    if (clarification) item.clarification = clarification;
  }
  return {
    ok: true,
    creatorId,
    control,
    settings,
    worker: { ready: workerCount > 0, readyDevices: workerCount, lastRunAt: lastRun?.updatedAt || null, lastStatus: lastRun?.status || null },
    metrics: {
      candidates: allCandidates,
      eligible: totalEligible,
      queueTotal: queueTotal(deliveriesByStatus),
      queued,
      claimed,
      followed: statusCounts.COMPLETED || 0,
      alreadyFollowed,
      skipped: statusCounts.SKIPPED || 0,
      failed: statusCounts.FAILED || 0,
      today: completedToday,
      thisMonth: completedMonth,
    },
    items: await require("./automation-status-service").presentCandidateDeliveries(prisma,agencyId,creatorId,"follow_back",publicItems),
    count,
    offset: skip,
    nextOffset: skip + publicItems.length,
    hasMore: skip + publicItems.length < count,
  };
}

function overviewActivity(control, executing) {
  // Keep operator intent independent of the workspace/creator gates and of
  // an in-flight action (including required cleanup after a module pause).
  const { modules } = control;
  const enabledModules = Object.entries(modules).filter(([name, module]) =>
    module.enabled && (name !== "follow" || module.settings.refollowEnabled)).length
    + Number(modules.bumps.enabled && modules.bumps.settings.hiddenOnlineEnabled);
  return {
    permitted: control.workspace.enabled && control.creatorControl.enabled,
    enabledModules,
    executing: executing > 0,
  };
}

function newestResult(a, b) {
  // Merge only the two bounded server pages. NULL finishedAt sorts last
  // in the history query. Tie-breaking must not use the desktop locale.
  const finished = row => row.finishedAt ? +row.finishedAt : -Infinity;
  return finished(b) - finished(a) || +b.updatedAt - +a.updatedAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

async function getAutomationOverview({ agencyId, creatorId }) {
  const { serverTime, deliveryPresentation } = require("./automation-status-service");
  const [followBack, directory, deliverySnapshot] = await Promise.all([
    listFollowBack({ agencyId, creatorId, limit: 1 }),
    readPublishedSubscriberDirectory({ db: prisma, agencyId, creatorId }),
    // A retry or completion between SELECTs must not turn a known failure
    // into an unknown one or count an action as both queued and finished.
    prisma.$transaction(async db => {
      const recent = status => listActionDeliveries({ db, agencyId, creatorId, view: "history", status, offset: 0, limit: 5 });
      return Promise.all([
        db.automationDelivery.groupBy({
          by: ["status"],
          where: { agencyId, creatorId, originKind: "AUTOMATION" },
          _count: { _all: true },
        }),
        recent("FAILED"),
        recent("COMPLETED"),
        // The creator write-lane index admits at most one of these rows.
        db.automationDelivery.findFirst({
          where: { agencyId, creatorId, originKind: "AUTOMATION", status: { in: CREATOR_WRITE_LANE_STATUSES } },
          select: { status: true, claimUntil: true, failureCode: true, failureCategory: true, result: true,
            updatedAt: true, writeCommitAt: true, notBefore: true },
        }),
        serverTime(db),
      ]);
    }, { isolationLevel: "RepeatableRead", maxWait: 5000, timeout: 15000 }),
  ]);
  const [queueByStatus, recentErrorsPage, recentSuccessPage, lane, now] = deliverySnapshot;
  const statusCounts = Object.fromEntries(queueByStatus.map((row) => [row.status, row._count._all]));
  const state = lane && deliveryPresentation(lane, now).status;
  const executing = Number(state === "RUNNING");
  const failed = recentErrorsPage.count;
  const unknown = Math.max(0, (statusCounts.FAILED || 0) - failed);
  const recentActivity = [...recentErrorsPage.items, ...recentSuccessPage.items].sort(newestResult)
    .filter((item, index, all) => all.findIndex(row => row.id === item.id) === index).slice(0, 5);
  return {
    ok: true,
    creatorId,
    control: followBack.control,
    worker: followBack.worker,
    activity: overviewActivity(followBack.control, executing),
    queue: {
      total: queueTotal(queueByStatus),
      queued: statusCounts.QUEUED || 0,
      paused: statusCounts.PAUSED || 0,
      retryScheduled: statusCounts.RETRY_SCHEDULED || 0,
      claimed: Number(executing && lane.status === "CLAIMED"),
      running: Number(executing && lane.status !== "CLAIMED"),
      reconciling: Number(state === "RECONCILE_REQUIRED"),
      executing,
      failed,
      unknown,
      attention: failed + unknown,
    },
    subscriberDirectory: directory.state ? { ...directory.state, published: directory.published } : null,
    followBack: followBack.metrics,
    recentErrors: recentErrorsPage.items,
    recentSuccess: recentSuccessPage.items,
    recentActivity,
  };
}

module.exports = {
  FOLLOW_BACK_ACTION_TYPE,
  evaluateCandidate,
  refreshFollowBackProjection,
  projectFollowBackProjectionChunk,
  staleFollowBackProjectionFans,
  planFollowBack,
  scheduleFollowBackCurrentRefresh,
  ensureAutomaticFollowBack,
  setCandidateState,
  retryCandidateDelivery,
  listFollowBack,
  getAutomationOverview,
};
