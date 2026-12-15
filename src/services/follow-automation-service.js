"use strict";
const { subscriptionSql, subscriptionProjectionSql, resolveSubscription, presentRelationship } = require("./fan-subscription-decision");
const { moduleQueueCounts } = require("./automation-queue-metrics");
const { inheritSchedulerFailureCauses } = require("./scheduler-failure-cause");

const prisma = require("../prisma");
const { readAutomationDay, followDailyFilter, followBudgetWait } = require("./automation-daily-quota-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { readSubscriberConsumerPage } = require("./fan-consumer-cursor-service");
const { assertAutomationDeliveryAdoption } = require("./automation-delivery-adoption-guard");
const {
  getAutomationControlSnapshot,
  assertAutomationEnabled,
  normalizeFollowAutomationSettings,
  requireCreator,
} = require("./automation-control-service");
const { nextAutomationWriteSlot } = require("./automation-pacing-service");
const { runDbTransaction, withDbAdvisoryXactLock } = require("./db-transaction-service");
const {
  FOLLOW_AUTOMATION_MODULE_KEY,
  UNFOLLOW_FAN_ACTION_TYPE,
  FOLLOW_FAN_ACTION_TYPE,
  ACTIVE_FOLLOW_AUTOMATION_STATUSES,
} = require("./follow-automation-constants");
const {
  evaluateRefollowCandidate,
  refollowUnfollowKey,
  refollowFollowKey,
} = require("./follow-automation-rules");
const { readFanCurrent, scheduleFanDataPointRefresh, scheduleDurableFanDataRefreshDebt } = require("./fan-data-authority-service");
const { assertSubscriberPublicationIdle, validateSubscriberPublicationIdle } = require("./subscriber-publication-fence-service");
const {
  readFanCurrentMap,
  evaluateRefollowCurrent,
  refollowRequiredFields,
  buildFanCurrentFieldFence,
} = require("./fan-current-consumer-service");

const { followCandidateScope, followCandidateOwnerWhere, ownsFollowCandidate, lockFollowCandidate, maxFollowDeadline, followEpisodeBlockReason } = require("./follow-automation-ownership");

function object(value) { return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
function clean(value, max = 500) { const text = String(value ?? "").trim(); return text ? text.slice(0, max) : null; }
function randomBetween(min, max) {
  const lo = Math.max(0, Math.floor(Number(min) || 0));
  const hi = Math.max(lo, Math.floor(Number(max) || lo));
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}
function future(ms, now = new Date()) { return new Date(now.getTime() + Math.max(0, Number(ms) || 0)); }

async function sessionWriteWorkerCount({ agencyId, creatorId, db = prisma }) {
  const freshAfter = new Date(Date.now() - 2 * 60_000);
  return db.deviceCreatorBinding.count({
    where: {
      agencyId, creatorId, status: "ACTIVE", sessionWriteReady: true, lastSeenAt: { gte: freshAfter },
      device: { lastSeenAt: { gte: freshAfter } },
    },
  });
}


async function projectFollowAutomationProjectionChunk({ db = prisma, agencyId, creatorId, runId, itemIds = [], now = new Date() }) {
  const ids = [...new Set((Array.isArray(itemIds) ? itemIds : []).map((value) => clean(value, 180)).filter(Boolean))].slice(0, 500);
  if (!ids.length) return { ok: true, count: 0, runId };
  const control = await getAutomationControlSnapshot({ agencyId, creatorId, db });
  const settings = normalizeFollowAutomationSettings(control.modules.follow.settings);
  await db.$executeRawUnsafe(
    `
    INSERT INTO "FollowAutomationCandidate" (
      "id", "agencyId", "creatorId", "fanId", "dialogId", "username", "displayName", "avatarUrl",
      "subscriptionType", "isActive", "subscribedByCreator", "subscribedOn", "subscribePriceCents",
      "ofBlocked", "restricted", "performer", "discoveredAt", "lastSeenAt", "eligibilityReason",
      "ignored", "blocked", "state", "phase", "generation", "nudgeCount", "cooldownUntil",
      "waitReturnUntil", "snapshotRunId", "metadata", "createdAt", "updatedAt"
    )
    SELECT
      'follow_auto_' || md5(i."creatorId" || ':' || i."fanId"), i."agencyId", i."creatorId", i."fanId",
      i."dialogId", f."username", f."displayName", f."avatarUrl", r."fanSubscriptionType", effective.active, r."creatorFollowsFan", r."fanSubscribesToCreator",
      COALESCE(r."subscribePriceCents", 0), COALESCE(r."blocked", false), COALESCE(r."restricted", false), COALESCE(r."performer", false),
      $2, r."lastSeenAt",
      CASE WHEN effective.active = false AND r."creatorFollowsFan" = true THEN 'fan_expired_creator_following' WHEN effective.active = true THEN 'fan_active' WHEN r."creatorFollowsFan" = false THEN 'creator_not_following' ELSE 'subscription_state_unknown' END,
      false, false,
      CASE WHEN effective.active = false AND r."creatorFollowsFan" = true THEN 'CANDIDATE' WHEN effective.active = true THEN 'NOT_ELIGIBLE' WHEN r."creatorFollowsFan" = false THEN 'NOT_FOLLOWING' ELSE 'NOT_ELIGIBLE' END,
      'IDLE', 0, 0, NULL, NULL, i."runId",
      COALESCE(i."metadata", '{}'::jsonb) || jsonb_build_object(
        'source', 'fan_relationship_current', 'snapshotRunId', i."runId", 'fanSubscribesToCreator', r."fanSubscribesToCreator",
        'creatorFollowsFan', r."creatorFollowsFan", 'fanSubscriptionActive', effective.active, 'relationshipObservedAt', r."observedAt"
      ), $2, $2
    FROM "SubscriberScanItem" i
    JOIN "CreatorFan" f ON f."creatorId" = i."creatorId" AND f."onlyFansUserId" = i."fanId"
    JOIN "CreatorFanRelationshipCurrent" r ON r."creatorId" = i."creatorId" AND r."onlyFansUserId" = i."fanId"
    ${subscriptionProjectionSql()}
    WHERE i."runId" = $1 AND i."id" = ANY($4::text[])
    ON CONFLICT ("creatorId", "fanId") DO UPDATE SET
      "dialogId" = EXCLUDED."dialogId", "username" = EXCLUDED."username", "displayName" = EXCLUDED."displayName", "avatarUrl" = EXCLUDED."avatarUrl",
      "subscriptionType" = EXCLUDED."subscriptionType", "isActive" = EXCLUDED."isActive", "subscribedByCreator" = EXCLUDED."subscribedByCreator", "subscribedOn" = EXCLUDED."subscribedOn",
      "subscribePriceCents" = EXCLUDED."subscribePriceCents", "ofBlocked" = EXCLUDED."ofBlocked", "restricted" = EXCLUDED."restricted", "performer" = EXCLUDED."performer", "lastSeenAt" = EXCLUDED."lastSeenAt",
      "eligibilityReason" = CASE WHEN "FollowAutomationCandidate"."blocked" = true OR EXCLUDED."ofBlocked" = true THEN 'blocked' WHEN "FollowAutomationCandidate"."ignored" = true THEN 'ignored' WHEN "FollowAutomationCandidate"."phase" IN ('UNFOLLOW','FOLLOW','RECOVERY') THEN "FollowAutomationCandidate"."eligibilityReason" WHEN EXCLUDED."isActive" = true AND "FollowAutomationCandidate"."nudgeCount" > 0 THEN 'fan_returned' WHEN EXCLUDED."isActive" = true THEN 'fan_active' WHEN EXCLUDED."subscribedByCreator" = false THEN 'creator_not_following' WHEN "FollowAutomationCandidate"."cooldownUntil" > $2 THEN 'cooldown' WHEN "FollowAutomationCandidate"."nudgeCount" >= $3 THEN 'max_refollow_nudges_reached' WHEN EXCLUDED."isActive" = false AND EXCLUDED."subscribedByCreator" = true THEN 'fan_expired_creator_following' ELSE 'subscription_state_unknown' END,
      "state" = CASE WHEN "FollowAutomationCandidate"."blocked" = true OR EXCLUDED."ofBlocked" = true THEN 'BLOCKED' WHEN "FollowAutomationCandidate"."ignored" = true THEN 'IGNORED' WHEN "FollowAutomationCandidate"."phase" IN ('UNFOLLOW','FOLLOW','RECOVERY') THEN "FollowAutomationCandidate"."state" WHEN EXCLUDED."isActive" = true AND "FollowAutomationCandidate"."nudgeCount" > 0 THEN 'RETURNED' WHEN EXCLUDED."isActive" = true THEN 'NOT_ELIGIBLE' WHEN EXCLUDED."subscribedByCreator" = false THEN 'NOT_FOLLOWING' WHEN "FollowAutomationCandidate"."cooldownUntil" > $2 THEN 'COOLDOWN' WHEN "FollowAutomationCandidate"."nudgeCount" >= $3 THEN 'MAXED' WHEN EXCLUDED."isActive" = false AND EXCLUDED."subscribedByCreator" = true THEN 'CANDIDATE' ELSE 'NOT_ELIGIBLE' END,
      "phase" = CASE WHEN "FollowAutomationCandidate"."phase" IN ('UNFOLLOW','FOLLOW','RECOVERY') THEN "FollowAutomationCandidate"."phase" WHEN EXCLUDED."isActive" = true AND "FollowAutomationCandidate"."nudgeCount" > 0 THEN 'DONE' ELSE 'IDLE' END,
      "waitReturnUntil" = CASE WHEN EXCLUDED."isActive" = true THEN NULL ELSE "FollowAutomationCandidate"."waitReturnUntil" END,
      "snapshotRunId" = EXCLUDED."snapshotRunId", "metadata" = COALESCE("FollowAutomationCandidate"."metadata", '{}'::jsonb) || EXCLUDED."metadata", "updatedAt" = EXCLUDED."updatedAt"
    `,
    runId, now, settings.maxNudgesPerFan, ids,
  );
  return { ok: true, count: ids.length, runId };
}

async function staleFollowAutomationProjectionFans({ db = prisma, agencyId, creatorId, runId, fanIds = [], now = new Date() }) {
  const ids = [...new Set((Array.isArray(fanIds) ? fanIds : []).map((value) => clean(value, 180)).filter(Boolean))].slice(0, 500);
  if (!ids.length) return { ok: true, count: 0, runId };
  const updated = await db.followAutomationCandidate.updateMany({
    where: { agencyId, creatorId, fanId: { in: ids }, snapshotRunId: { not: runId }, phase: { notIn: ["UNFOLLOW", "FOLLOW", "RECOVERY"] } },
    data: { state: "STALE", eligibilityReason: "stale_candidate", updatedAt: now },
  });
  return { ok: true, count: Number(updated?.count || 0), runId };
}

async function refreshFollowAutomationProjection({ db = prisma, agencyId, creatorId, runId }) {
  const run = await db.subscriberScanRun.findFirst({
    where: { id: runId, agencyId, creatorId, status: "PUBLISHED" },
    select: { id: true, publishedAt: true },
  });
  if (!run) return { ok: false, reason: "snapshot_not_published", count: 0 };
  const now = new Date();
  const control = await getAutomationControlSnapshot({ agencyId, creatorId, db });
  const settings = normalizeFollowAutomationSettings(control.modules.follow.settings);

  await db.$executeRawUnsafe(
    `
    INSERT INTO "FollowAutomationCandidate" (
      "id", "agencyId", "creatorId", "fanId", "dialogId", "username", "displayName", "avatarUrl",
      "subscriptionType", "isActive", "subscribedByCreator", "subscribedOn", "subscribePriceCents",
      "ofBlocked", "restricted", "performer", "discoveredAt", "lastSeenAt", "eligibilityReason",
      "ignored", "blocked", "state", "phase", "generation", "nudgeCount", "cooldownUntil",
      "waitReturnUntil", "snapshotRunId", "metadata", "createdAt", "updatedAt"
    )
    SELECT
      'follow_auto_' || md5(i."creatorId" || ':' || i."fanId"), i."agencyId", i."creatorId", i."fanId",
      i."dialogId", f."username", f."displayName", f."avatarUrl", r."fanSubscriptionType", effective.active, r."creatorFollowsFan", r."fanSubscribesToCreator",
      COALESCE(r."subscribePriceCents", 0), COALESCE(r."blocked", false), COALESCE(r."restricted", false), COALESCE(r."performer", false),
      $2, r."lastSeenAt",
      CASE
        WHEN effective.active = false AND r."creatorFollowsFan" = true THEN 'fan_expired_creator_following'
        WHEN effective.active = true THEN 'fan_active'
        WHEN r."creatorFollowsFan" = false THEN 'creator_not_following'
        ELSE 'subscription_state_unknown'
      END,
      false, false,
      CASE
        WHEN effective.active = false AND r."creatorFollowsFan" = true THEN 'CANDIDATE'
        WHEN effective.active = true THEN 'NOT_ELIGIBLE'
        WHEN r."creatorFollowsFan" = false THEN 'NOT_FOLLOWING'
        ELSE 'NOT_ELIGIBLE'
      END,
      'IDLE', 0, 0, NULL, NULL, i."runId",
      COALESCE(i."metadata", '{}'::jsonb) || jsonb_build_object(
        'source', 'fan_relationship_current', 'snapshotRunId', i."runId", 'fanSubscribesToCreator', r."fanSubscribesToCreator",
        'creatorFollowsFan', r."creatorFollowsFan", 'fanSubscriptionActive', effective.active, 'relationshipObservedAt', r."observedAt"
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
      "subscribedByCreator" = EXCLUDED."subscribedByCreator",
      "subscribedOn" = EXCLUDED."subscribedOn",
      "subscribePriceCents" = EXCLUDED."subscribePriceCents",
      "ofBlocked" = EXCLUDED."ofBlocked",
      "restricted" = EXCLUDED."restricted",
      "performer" = EXCLUDED."performer",
      "lastSeenAt" = EXCLUDED."lastSeenAt",
      "eligibilityReason" = CASE
        WHEN "FollowAutomationCandidate"."blocked" = true OR EXCLUDED."ofBlocked" = true THEN 'blocked'
        WHEN "FollowAutomationCandidate"."ignored" = true THEN 'ignored'
        WHEN "FollowAutomationCandidate"."phase" IN ('UNFOLLOW', 'FOLLOW', 'RECOVERY') THEN "FollowAutomationCandidate"."eligibilityReason"
        WHEN EXCLUDED."isActive" = true AND "FollowAutomationCandidate"."nudgeCount" > 0 THEN 'fan_returned'
        WHEN EXCLUDED."isActive" = true THEN 'fan_active'
        WHEN EXCLUDED."subscribedByCreator" = false THEN 'creator_not_following'
        WHEN "FollowAutomationCandidate"."cooldownUntil" > $2 THEN 'cooldown'
        WHEN "FollowAutomationCandidate"."nudgeCount" >= $3 THEN 'max_refollow_nudges_reached'
        WHEN EXCLUDED."isActive" = false AND EXCLUDED."subscribedByCreator" = true THEN 'fan_expired_creator_following'
        ELSE 'subscription_state_unknown'
      END,
      "state" = CASE
        WHEN "FollowAutomationCandidate"."blocked" = true OR EXCLUDED."ofBlocked" = true THEN 'BLOCKED'
        WHEN "FollowAutomationCandidate"."ignored" = true THEN 'IGNORED'
        WHEN "FollowAutomationCandidate"."phase" IN ('UNFOLLOW', 'FOLLOW', 'RECOVERY') THEN "FollowAutomationCandidate"."state"
        WHEN EXCLUDED."isActive" = true AND "FollowAutomationCandidate"."nudgeCount" > 0 THEN 'RETURNED'
        WHEN EXCLUDED."isActive" = true THEN 'NOT_ELIGIBLE'
        WHEN EXCLUDED."subscribedByCreator" = false THEN 'NOT_FOLLOWING'
        WHEN "FollowAutomationCandidate"."cooldownUntil" > $2 THEN 'COOLDOWN'
        WHEN "FollowAutomationCandidate"."nudgeCount" >= $3 THEN 'MAXED'
        WHEN EXCLUDED."isActive" = false AND EXCLUDED."subscribedByCreator" = true THEN 'CANDIDATE'
        ELSE 'NOT_ELIGIBLE'
      END,
      "phase" = CASE
        WHEN "FollowAutomationCandidate"."phase" IN ('UNFOLLOW', 'FOLLOW', 'RECOVERY') THEN "FollowAutomationCandidate"."phase"
        WHEN EXCLUDED."isActive" = true AND "FollowAutomationCandidate"."nudgeCount" > 0 THEN 'DONE'
        ELSE 'IDLE'
      END,
      "waitReturnUntil" = CASE WHEN EXCLUDED."isActive" = true THEN NULL ELSE "FollowAutomationCandidate"."waitReturnUntil" END,
      "snapshotRunId" = EXCLUDED."snapshotRunId",
      "metadata" = COALESCE("FollowAutomationCandidate"."metadata", '{}'::jsonb) || EXCLUDED."metadata",
      "updatedAt" = EXCLUDED."updatedAt"
    `,
    runId,
    now,
    settings.maxNudgesPerFan,
  );

  await db.followAutomationCandidate.updateMany({
    where: {
      agencyId, creatorId, snapshotRunId: { not: runId },
      phase: { notIn: ["UNFOLLOW", "FOLLOW", "RECOVERY"] },
    },
    data: { state: "STALE", eligibilityReason: "stale_candidate", updatedAt: now },
  });
  const count = await db.followAutomationCandidate.count({ where: { agencyId, creatorId, snapshotRunId: runId } });
  let planned = null;
  if (control.effective.followEnabled && settings.automatic && settings.refollowEnabled) {
    planned = await planFollowAutomation({ db, agencyId, creatorId, userId: null, source: "snapshot_publish" });
  }
  return { ok: true, count, runId, planned };
}

async function planFollowAutomationLocked({ db, agencyId, creatorId, userId, fanId = null, source = "manual", priority = 65 }) {
  await requireCreator(agencyId, creatorId, db);
  await assertSubscriberPublicationIdle({ db, agencyId, creatorId });
  const control = await assertAutomationEnabled({ agencyId, creatorId, moduleKey: FOLLOW_AUTOMATION_MODULE_KEY, db });
  const settings = normalizeFollowAutomationSettings(control.modules.follow.settings);
  if (!settings.refollowEnabled) return { ok: true, creatorId, source, summary: { scanned: 0, created: 0, existing: 0, skipped: { refollow_disabled: 1 } } };
  const directory = await db.subscriberDirectoryState.findFirst({ where: { agencyId, creatorId, status: "READY" } });
  if (!directory?.currentRunId) throw Object.assign(new Error("Subscriber snapshot is not ready"), { code: "snapshot_not_ready", status: 409 });
  const day = await readAutomationDay({db, agencyId});
  const { now } = day;
  const relationshipWaits = ["FOLLOW_RELATIONSHIP_UNKNOWN", "FOLLOW_RELATIONSHIP_REFRESH_PENDING"];
  const [completedToday, activeCycles] = await Promise.all([
    db.automationDelivery.count({where: followDailyFilter({agencyId,creatorId,moduleKey:"follow",day})}),
    db.followAutomationCandidate.count({
      where: { agencyId, creatorId, phase: { in: ["UNFOLLOW", "FOLLOW", "RECOVERY"] },
        // A profile-only wait is local to this target, and has not spent its
        // place. The ordinary daily limit is checked at both claim and commit.
        OR: [{ latestError: null }, { NOT: { latestError: { in: relationshipWaits } } }] },
    }),
  ]);
  let capacity = Math.max(0, settings.dailyLimit - completedToday - activeCycles);
  const summary = {
    scanned: 0, created: 0, existing: 0, skipped: {}, dailyLimit: settings.dailyLimit,
    completedToday, activeCycles, workerCount: await sessionWriteWorkerCount({ agencyId, creatorId, db }),
  };
  const skip = (code) => { summary.skipped[code] = (summary.skipped[code] || 0) + 1; };
  const refreshPlan = require("./fan-refresh-targets").newRefreshPlan();
  const batchSize = fanId ? 1 : 500;
  if (fanId || capacity > 0) {
    const page = fanId ? null : await readSubscriberConsumerPage({ db, agencyId, creatorId, runId: directory.currentRunId,
      consumerKey: "follow_automation:planning", limit: batchSize });
    const candidates = await db.followAutomationCandidate.findMany({
      where: {
        agencyId, creatorId, snapshotRunId: directory.currentRunId,
        ...(fanId ? { fanId } : { fanId: { in: page.map((row) => row.fanId) }, state: { not: "STALE" } }),
      },
      orderBy: [{ discoveredAt: "asc" }, { id: "asc" }],
      take: batchSize,
    });
    summary.scanned += candidates.length;
    const currentByFan = await readFanCurrentMap(db, {
      agencyId,
      creatorId,
      fanIds: candidates.map((candidate) => candidate.fanId),
    });
    for (const selectedCandidate of candidates) {
      const candidate = await lockFollowCandidate(db, { agencyId, creatorId, fanId: selectedCandidate.fanId });
      if (!candidate) continue;
      // This delivery already owns the bounded reread. A new planning request
      // must neither replace its projected reason nor add another refresh.
      if (candidate.phase === "UNFOLLOW" && relationshipWaits.includes(candidate.latestError)) {
        skip(candidate.latestError);
        continue;
      }
      const pendingEpisode = await db.automationDelivery.findFirst({ where: {
        agencyId, creatorId, moduleKey: FOLLOW_AUTOMATION_MODULE_KEY, targetId: candidate.fanId,
        status: { in: ["COMMITTING", "RECONCILE_REQUIRED"] },
      }, orderBy: { createdAt: "asc" } });
      const pendingReason = followEpisodeBlockReason(pendingEpisode);
      if (pendingReason) {
        skip(pendingReason);
        if (fanId) await db.followAutomationCandidate.updateMany({
          where: { id: candidate.id, generation: candidate.generation, latestDeliveryId: candidate.latestDeliveryId },
          data: { eligibilityReason: pendingReason, latestError: pendingReason },
        });
        continue;
      }
      const current = currentByFan.get(String(candidate.fanId || "")) || null;
      const eligibility = evaluateRefollowCurrent(candidate, current, settings, now);
      if (!eligibility.eligible) {
        skip(eligibility.code);
        if (eligibility.refreshRequired === true && candidate.fanId) {
          refreshPlan.add(candidate.fanId, eligibility.refreshFields, candidate);
        }
        if (fanId) await db.followAutomationCandidate.update({
          where: { id: candidate.id },
          data: { eligibilityReason: eligibility.code, latestError: eligibility.code },
        });
        continue;
      }
      if (capacity <= 0) { skip("daily_limit"); continue; }
      const active = await db.automationDelivery.findFirst({
        where: {
          agencyId, creatorId, moduleKey: FOLLOW_AUTOMATION_MODULE_KEY,
          targetId: candidate.fanId, status: { in: ACTIVE_FOLLOW_AUTOMATION_STATUSES },
        }, select: { id: true },
      });
      if (active) { summary.existing += 1; skip("active_delivery"); continue; }
      const generation = Number(candidate.generation || 0) + 1;
      const idempotencyKey = refollowUnfollowKey({ creatorId, fanId: candidate.fanId, generation });
      const existing = assertAutomationDeliveryAdoption(await db.automationDelivery.findUnique({ where: { idempotencyKey } }), { agencyId, creatorId, moduleKey: FOLLOW_AUTOMATION_MODULE_KEY, actionType: UNFOLLOW_FAN_ACTION_TYPE });
      if (existing) {
        summary.existing += 1;
        await db.followAutomationCandidate.update({
          where: { id: candidate.id },
          data: { latestDeliveryId: existing.id, latestActionType: existing.actionType, latestStatus: existing.status, latestError: existing.failureCode },
        });
        continue;
      }
      const pacing = {};
      const notBefore = await nextAutomationWriteSlot({
        pacing,
        db, agencyId, creatorId, actionType: UNFOLLOW_FAN_ACTION_TYPE,
        workspaceSettings: control.workspace.settings, actionSettings: settings, now,
      });
      try {
        const delivery = await db.automationDelivery.create({
          data: {
            agencyId, creatorId, originKind: "AUTOMATION", moduleKey: FOLLOW_AUTOMATION_MODULE_KEY, actionType: UNFOLLOW_FAN_ACTION_TYPE,
            targetId: candidate.fanId, fanId: candidate.fanId, dialogId: candidate.dialogId,
            idempotencyKey, generation, priority: fanId ? Math.max(100, priority) : priority,
            payload: {
              pacing,
              fanId: candidate.fanId, username: candidate.username, displayName: candidate.displayName,
              snapshotRunId: candidate.snapshotRunId, source, recovery: false, refollowGeneration: generation,
            },
            status: "QUEUED", scheduledAt: now, notBefore, maxAttempts: settings.maxAttempts,
            createdByUserId: userId || null, result: { plannedBy: source, plannedAt: now.toISOString(), sagaStep: "unfollow" },
          },
        });
        await db.followAutomationCandidate.update({
          where: { id: candidate.id },
          data: {
            generation, state: "QUEUED_UNFOLLOW", phase: "UNFOLLOW", eligibilityReason: eligibility.code,
            latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: delivery.status, latestError: null,
          },
        });
        capacity -= 1;
        summary.created += 1;
      } catch (error) {
        if (error?.code === "P2002") { summary.existing += 1; skip("active_delivery"); continue; }
        throw error;
      }
    }
  }
  return {
    ok: true, creatorId, source, summary,
    ...refreshPlan.result(),
  };
}

async function scheduleRefollowCurrentRefresh({
  db = prisma,
  agencyId,
  creatorId,
  fanIds = [],
  priority = 65,
  trigger = "planning",
  refreshFields = [], refreshTargets, generation, snapshotRunId,
  scheduleFanRefresh = (args) => scheduleFanDataPointRefresh({ ...args, db }),
} = {}) {
  return scheduleDurableFanDataRefreshDebt({
    agencyId, creatorId, fanIds, consumer: "follow_automation", reason: "refollow_current_unknown",
    priority: Math.max(85, Number(priority) || 60), trigger, refreshFields, refreshTargets, generation, snapshotRunId, scheduleFanRefresh,
  });
}

async function planFollowAutomation(input) {
  const db = input.db || prisma;
  const result = await withDbAdvisoryXactLock({
    db,
    key: `follow_automation_plan:${input.agencyId}:${input.creatorId}`,
    options: { timeout: 30_000 },
    work: (tx) => planFollowAutomationLocked({ ...input, db: tx }),
  });
  const fanRefresh = await scheduleRefollowCurrentRefresh({
    agencyId: input.agencyId,
    creatorId: input.creatorId,
    fanIds: result.refreshFanIds,
    priority: input.priority || 65,
    trigger: "planning",
    refreshFields: result.refreshFields || [],
    refreshTargets: result.refreshTargets,
    scheduleFanRefresh: input.scheduleFanRefresh || ((args) => scheduleFanDataPointRefresh({ ...args, db })),
  });
  if (!fanRefresh.requested) return { ...result, refreshFanIds: [] };
  return { ...result, refreshFanIds: fanRefresh.fanIds, fanRefresh };
}

async function ensureAutomaticFollowAutomation({ agencyId, creatorId, source = "recurring_sweep", db = prisma, scheduleFanRefresh = (args) => scheduleFanDataPointRefresh({ ...args, db }) }) {
  const control = await getAutomationControlSnapshot({ agencyId, creatorId, db });
  const settings = control.modules.follow.settings;
  if (!control.effective.followEnabled) return { ok: true, created: false, reason: "module_disabled" };
  if (!settings.automatic || !settings.refollowEnabled) return { ok: true, created: false, reason: "automatic_disabled" };
  const directory = await db.subscriberDirectoryState.findFirst({ where: { agencyId, creatorId, status: "READY" }, select: { currentRunId: true } });
  if (!directory?.currentRunId) return { ok: true, created: false, reason: "snapshot_not_ready" };
  const planned = await planFollowAutomation({ agencyId, creatorId, userId: null, source, priority: 55, db, scheduleFanRefresh });
  const refreshDebt = Number(planned?.fanRefresh?.requested || 0) > 0 && planned?.fanRefresh?.durable !== true;
  return inheritSchedulerFailureCauses({
    ok: !refreshDebt,
    created: planned.summary.created > 0,
    reason: refreshDebt ? "fan_refresh_debt_not_durable" : (planned.summary.created ? "planned" : "nothing_due"),
    planned,
  }, refreshDebt ? [planned.fanRefresh] : []);
}

async function validateFollowAutomationDelivery({ delivery, control, now = new Date(), db = prisma }) {
  if (!delivery || delivery.moduleKey !== FOLLOW_AUTOMATION_MODULE_KEY) return { ok: true };
  const publicationFence = await validateSubscriberPublicationIdle({ db, agencyId: delivery.agencyId, creatorId: delivery.creatorId, now });
  if (publicationFence.ok === false) return publicationFence;
  const candidate = await db.followAutomationCandidate.findFirst({
    where: { agencyId: delivery.agencyId, creatorId: delivery.creatorId, fanId: delivery.targetId || delivery.fanId },
  });
  if (!candidate) return { ok: false, terminal: true, status: "SKIPPED", code: "invalid_target" };
  if (!ownsFollowCandidate(candidate, delivery)) return { ok: false, terminal: true, status: "SKIPPED", code: "stale_candidate" };
  if (delivery.actionType === FOLLOW_FAN_ACTION_TYPE) {
    if (!object(delivery.payload).recovery) return { ok: false, terminal: true, status: "SKIPPED", code: "invalid_payload" };
    if (!["FOLLOW", "RECOVERY"].includes(candidate.phase)) {
      return { ok: false, terminal: false, code: "recovery_state_mismatch", retryAt: future(60_000, now) };
    }
    return { ok: true, candidate };
  }
  if (delivery.actionType !== UNFOLLOW_FAN_ACTION_TYPE) return { ok: false, terminal: true, status: "SKIPPED", code: "invalid_action_type" };
  const directory = await db.subscriberDirectoryState.findFirst({
    where: { agencyId: delivery.agencyId, creatorId: delivery.creatorId, status: "READY" }, select: { currentRunId: true },
  });
  if (!directory?.currentRunId || candidate.snapshotRunId !== directory.currentRunId) return { ok: false, terminal: true, status: "SKIPPED", code: "stale_candidate" };
  const settings = normalizeFollowAutomationSettings(control.modules.follow.settings);
  const currentByFan = await readFanCurrentMap(db, {
    agencyId: delivery.agencyId,
    creatorId: delivery.creatorId,
    fanIds: [delivery.targetId || delivery.fanId],
  });
  const current = currentByFan.get(String(delivery.targetId || delivery.fanId || "")) || null;
  // Only claim/retry may admit a profile reread. validate/prepare on a
  // RUNNING lease use the ordinary strict write policy and field fence.
  const relationshipReread = ["QUEUED","RETRY_SCHEDULED","FAILED","CANCELED"].includes(delivery.status)
    && ["READ","RESUMED","EXHAUSTED"].includes(delivery.result?.relationshipRecovery?.phase);
  const eligibility = evaluateRefollowCurrent(candidate, current, settings, now, { phase: "IDLE", relationshipReread });
  if (!eligibility.eligible) {
    const retryable = eligibility.retryable === true || eligibility.code === "cooldown";
    return {
      ok: false,
      terminal: !retryable,
      status: "SKIPPED",
      code: eligibility.code,
      retryAt: retryable ? (eligibility.code === "cooldown" ? candidate.cooldownUntil : future(30_000, now)) : null,
      ...(eligibility.refreshRequired === true ? {
        refreshRequired: true,
        refreshFanIds: [String(delivery.targetId || delivery.fanId || candidate.fanId)].filter(Boolean),
        refreshFields: eligibility.refreshFields || [],
        freshnessClass: eligibility.freshnessClass || null,
      } : {}),
    };
  }
  const wait = await followBudgetWait({ db, delivery, settings });
  if (wait) return wait;
  return {
    ok: true,
    candidate,
    fanCurrentFence: buildFanCurrentFieldFence(current, refollowRequiredFields(current, now), now),
  };
}

async function finalizeFollowAutomationSuccess({ delivery, outcomeCode, result = {}, db = prisma, now = new Date() }) {
  if (!delivery || delivery.moduleKey !== FOLLOW_AUTOMATION_MODULE_KEY) return null;
  return runDbTransaction(db, async (tx) => {
  db = tx;
  const fanId = delivery.targetId || delivery.fanId;
  const candidate = await lockFollowCandidate(db, followCandidateScope(delivery));
  if (!ownsFollowCandidate(candidate, delivery)) return { projectionApplied: false, reason: "stale_owner" };
  now = await dbAuthorityNow({db, fallbackNow:now});
  const confirmed = await db.automationDelivery.findUnique({ where: { id: delivery.id } });
  if (!confirmed || confirmed.status !== "COMPLETED" || !ownsFollowCandidate(candidate, confirmed)) {
    return { projectionApplied: false, reason: "source_not_confirmed" };
  }
  if (delivery.actionType === UNFOLLOW_FAN_ACTION_TYPE) {
    const control = await getAutomationControlSnapshot({ agencyId: delivery.agencyId, creatorId: delivery.creatorId, db });
    const settings = normalizeFollowAutomationSettings(control.modules.follow.settings);
    const pacing = {};
    const pauseMs = randomBetween(settings.refollowPauseMinMs, settings.refollowPauseMaxMs);
    const notBefore = await nextAutomationWriteSlot({
      db, agencyId: delivery.agencyId, creatorId: delivery.creatorId, actionType: FOLLOW_FAN_ACTION_TYPE,
      workspaceSettings: control.workspace.settings, actionSettings: settings, now, pacing, recovery: true,
      minAt: new Date(now.getTime() + pauseMs),
    });
    const idempotencyKey = refollowFollowKey({ creatorId: delivery.creatorId, fanId, generation: delivery.generation });
    let follow;
    try {
      follow = assertAutomationDeliveryAdoption(await db.automationDelivery.findUnique({ where: { idempotencyKey } }), {
        agencyId: delivery.agencyId, creatorId: delivery.creatorId, moduleKey: FOLLOW_AUTOMATION_MODULE_KEY, actionType: FOLLOW_FAN_ACTION_TYPE,
      });
    } catch (error) {
      if (error?.code !== "AUTOMATION_IDEMPOTENCY_CONFLICT") throw error;
      return { projectionApplied: false, reason: "recovery_authority_mismatch" };
    }
    if (follow && (follow.agencyId !== delivery.agencyId || follow.creatorId !== delivery.creatorId
      || follow.moduleKey !== FOLLOW_AUTOMATION_MODULE_KEY || follow.actionType !== FOLLOW_FAN_ACTION_TYPE
      || (follow.targetId || follow.fanId) !== fanId || Number(follow.generation) !== Number(delivery.generation)
      || object(follow.payload).sourceDeliveryId !== delivery.id)) {
      // A conflicting recovery identity never rolls back the original receipt.
      return { projectionApplied: false, reason: "recovery_source_mismatch" };
    }
    if (!follow) {
      follow = await db.automationDelivery.create({
        data: {
          agencyId: delivery.agencyId, creatorId: delivery.creatorId, originKind: "AUTOMATION", moduleKey: FOLLOW_AUTOMATION_MODULE_KEY,
          actionType: FOLLOW_FAN_ACTION_TYPE, targetId: fanId, fanId, dialogId: delivery.dialogId,
          idempotencyKey, generation: delivery.generation, priority: Math.max(110, delivery.priority),
          payload: {
            pacing, fanId, sourceDeliveryId: delivery.id, source: object(delivery.payload).source || "refollow_saga",
            recovery: true, refollowGeneration: delivery.generation, snapshotRunId: candidate.snapshotRunId,
          },
          status: "QUEUED", scheduledAt: now, notBefore,
          maxAttempts: Math.max(settings.recoveryMaxAttempts, settings.maxAttempts),
          createdByUserId: delivery.createdByUserId || null,
          result: { plannedBy: "refollow_recovery", plannedAt: now.toISOString(), sagaStep: "follow", sourceDeliveryId: delivery.id },
        },
      });
    }
    await db.followAutomationCandidate.updateMany({
      where: followCandidateOwnerWhere(delivery),
      data: {
        creatorFollowsFan: false, state: "QUEUED_FOLLOW", phase: "FOLLOW", eligibilityReason: "refollow_restore_pending",
        latestDeliveryId: follow.id, latestActionType: follow.actionType, latestStatus: follow.status, latestError: null,
        metadata: { ...object(candidate.metadata), lastUnfollowDeliveryId: delivery.id, lastUnfollowAt: now.toISOString(), lastUnfollowOutcome: outcomeCode || null },
      },
    });
    return { candidateId: candidate.id, followDeliveryId: follow.id, notBefore };
  }
  if (delivery.actionType === FOLLOW_FAN_ACTION_TYPE) {
    const control = await getAutomationControlSnapshot({ agencyId: delivery.agencyId, creatorId: delivery.creatorId, db });
    const settings = normalizeFollowAutomationSettings(control.modules.follow.settings);
    if (object(candidate.metadata).lastFollowDeliveryId === delivery.id) {
      return { candidateId: candidate.id, projectionApplied: false, reason: "already_projected" };
    }
    const proposed = future(settings.refollowCooldownDays * 24 * 60 * 60_000, now);
    const currentByFan = await readFanCurrentMap(db, { agencyId: delivery.agencyId, creatorId: delivery.creatorId, fanIds: [fanId] });
    const relationship = currentByFan.get(String(fanId))?.relationship;
    const returned = resolveSubscription(relationship, now).active === true;
    const waitReturnUntil = returned ? null : maxFollowDeadline(candidate.waitReturnUntil, proposed);
    const cooldownUntil = maxFollowDeadline(candidate.cooldownUntil, proposed);
    await db.followAutomationCandidate.updateMany({
      where: followCandidateOwnerWhere(delivery),
      data: {
        creatorFollowsFan: true, state: returned ? "RETURNED" : "WAITING_RETURN", phase: returned ? "DONE" : "WAIT_RETURN",
        nudgeCount: { increment: 1 }, cooldownUntil, waitReturnUntil,
        eligibilityReason: returned ? "fan_returned" : "refollow_nudge_sent_waiting_return", latestDeliveryId: delivery.id,
        latestActionType: delivery.actionType, latestStatus: "COMPLETED", latestError: null,
        metadata: { ...object(candidate.metadata), lastFollowDeliveryId: delivery.id, lastRefollowAt: now.toISOString(), lastFollowOutcome: outcomeCode || null, result: object(result) },
      },
    });
    return { candidateId: candidate.id, waitReturnUntil };
  }
  return null;
  });
}

async function finalizeFollowAutomationFailure({ delivery, failureCode, retryable, db = prisma, now = new Date() }) {
  if (!delivery || delivery.moduleKey !== FOLLOW_AUTOMATION_MODULE_KEY) return null;
  const fanId = delivery.targetId || delivery.fanId;
  const recovery = delivery.actionType === FOLLOW_FAN_ACTION_TYPE;
  await db.followAutomationCandidate.updateMany({
    where: followCandidateOwnerWhere(delivery),
    data: {
      state: retryable
        ? (recovery ? "QUEUED_FOLLOW" : "QUEUED_UNFOLLOW")
        : (recovery ? "RECOVERY_REQUIRED" : "FAILED"),
      phase: recovery ? (retryable ? "FOLLOW" : "RECOVERY") : (retryable ? "UNFOLLOW" : "IDLE"),
      latestDeliveryId: delivery.id, latestActionType: delivery.actionType,
      latestStatus: retryable ? "RETRY_SCHEDULED" : "FAILED", latestError: failureCode,
      eligibilityReason: recovery && !retryable ? "recovery_required" : failureCode,
      metadata: { failureCode, failedAt: now.toISOString(), recovery },
    },
  });
  return { recoveryRequired: recovery && !retryable };
}

async function finalizeFollowAutomationTerminal({ delivery, status, failureCode, db = prisma }) {
  if (!delivery || delivery.moduleKey !== FOLLOW_AUTOMATION_MODULE_KEY) return null;
  if (delivery.actionType === FOLLOW_FAN_ACTION_TYPE && status === "CANCELED") {
    const candidate = await db.followAutomationCandidate.findFirst({ where: followCandidateOwnerWhere(delivery) });
    if (!candidate) return { projectionApplied: false, reason: "stale_owner" };
    throw Object.assign(new Error("A refollow recovery action cannot be canceled"), { code: "UNSAFE_RECOVERY_CANCEL", status: 409 });
  }
  if (status === "CANCELED" && delivery.result?.relationshipRecovery?.phase === "EXHAUSTED") {
    return db.followAutomationCandidate.updateMany({where:followCandidateOwnerWhere(delivery),
      data:{state:"CANCELED",phase:"IDLE",latestStatus:"CANCELED",latestError:"canceled",eligibilityReason:"canceled"}});
  }
  return finalizeFollowAutomationFailure({ delivery, failureCode: failureCode || status.toLowerCase(), retryable: false, db });
}

async function prepareFollowAutomationRetry({ delivery, db = prisma }) {
  if (!delivery || delivery.moduleKey !== FOLLOW_AUTOMATION_MODULE_KEY) return null;
  const recovery = delivery.actionType === FOLLOW_FAN_ACTION_TYPE;
  const changed = await db.followAutomationCandidate.updateMany({
    where: followCandidateOwnerWhere(delivery),
    data: {
      state: recovery ? "QUEUED_FOLLOW" : "QUEUED_UNFOLLOW",
      phase: recovery ? "FOLLOW" : "UNFOLLOW",
      latestDeliveryId: delivery.id, latestActionType: delivery.actionType,
      latestStatus: "QUEUED", latestError: null,
    },
  });
  return { changed: changed.count };
}

async function setFollowAutomationCandidateState({ agencyId, creatorId, fanId, action, db = prisma }) {
  return runDbTransaction(db, async (tx) => {
    const candidate = await lockFollowCandidate(tx, { agencyId, creatorId, fanId });
    if (!candidate) throw Object.assign(new Error("Follow candidate not found"), { code: "candidate_not_found", status: 404 });
    const pending = await tx.automationDelivery.findFirst({ where: {
      agencyId, creatorId, moduleKey: FOLLOW_AUTOMATION_MODULE_KEY, targetId: fanId,
      status: { in: ["COMMITTING", "RECONCILE_REQUIRED"] },
    }, orderBy: { createdAt: "asc" } });
    const blockReason = followEpisodeBlockReason(pending);
    const activeEpisode = Boolean(blockReason) || ["UNFOLLOW", "FOLLOW", "RECOVERY"].includes(candidate.phase);
    const data = action === "ignore"
      ? { ignored: true, blocked: false, ...(activeEpisode ? {} : { state: "IGNORED", phase: "IDLE" }), eligibilityReason: blockReason || "ignored" }
      : action === "block"
        ? { blocked: true, ignored: false, ...(activeEpisode ? {} : { state: "BLOCKED", phase: "IDLE" }), eligibilityReason: blockReason || "blocked" }
        : action === "restore"
          ? { blocked: false, ignored: false, state: activeEpisode ? candidate.state : "CANDIDATE", eligibilityReason: blockReason || (activeEpisode ? candidate.eligibilityReason : "restored") }
          : null;
    if (!data) throw Object.assign(new Error("Unsupported candidate action"), { code: "invalid_candidate_action", status: 400 });
    await tx.followAutomationCandidate.updateMany({ where: {
      id: candidate.id, generation: candidate.generation, latestDeliveryId: candidate.latestDeliveryId,
    }, data });
    return tx.followAutomationCandidate.findFirst({ where: { id: candidate.id } });
  });
}

async function countCanonicalEligibleRefollowCandidates({ agencyId, creatorId, settings, now = new Date(), db = prisma }) {
  if (settings?.refollowEnabled !== true) return 0;
  const rows = await db.$queryRawUnsafe(
    `
    SELECT COUNT(*)::bigint AS "count"
    FROM "FollowAutomationCandidate" c
    JOIN "CreatorFanRelationshipCurrent" r
      ON r."creatorId" = c."creatorId" AND r."onlyFansUserId" = c."fanId"
    WHERE c."agencyId" = $1
      AND c."creatorId" = $2
      AND c."blocked" = false
      AND c."ignored" = false
      AND c."state" <> 'STALE'
      AND (c."phase" IS NULL OR c."phase" IN ('IDLE', 'WAIT_RETURN', 'DONE'))
      AND (c."cooldownUntil" IS NULL OR c."cooldownUntil" <= ($3::timestamptz AT TIME ZONE 'UTC'))
      AND COALESCE(c."nudgeCount", 0) < $4
      AND ((r."fanSubscriptionActive" = false AND r."fanSubscriptionActiveAuthorityVersion" IS NOT NULL)
        OR r."fanSubscribesToCreator" = false OR r."fanSubscriptionExpiresAt" IS NOT NULL)
      AND r."creatorFollowsFanAuthorityVersion" IS NOT NULL
      AND r."blockedAuthorityVersion" IS NOT NULL
      AND r."restrictedAuthorityVersion" IS NOT NULL
      AND r."performerAuthorityVersion" IS NOT NULL
      AND r."subscribePriceCentsAuthorityVersion" IS NOT NULL
      AND ${subscriptionSql("r","$3")} = 'EXPIRED'
      AND r."creatorFollowsFan" = true
      AND r."blocked" IS NOT NULL
      AND r."restricted" IS NOT NULL
      AND r."performer" IS NOT NULL
      AND r."subscribePriceCents" IS NOT NULL
      AND r."blocked" = false
      AND r."restricted" = false
      AND r."performer" = false
      AND r."subscribePriceCents" <= 0
    `,
    agencyId, creatorId, now, Number(settings.maxNudgesPerFan ?? require("./automation-settings-contract").automationRule("follow","maxNudgesPerFan").default),
  );
  return Number(rows?.[0]?.count || 0);
}

async function listFollowAutomation({ agencyId, creatorId, search = "", state = null, offset = 0, limit = 100, db = prisma }) {
  await requireCreator(agencyId, creatorId, db);
  const control = await getAutomationControlSnapshot({ agencyId, creatorId, db });
  const settings = normalizeFollowAutomationSettings(control.modules.follow.settings);
  const take = Math.max(1, Math.min(500, Number(limit) || 100));
  const skip = Math.max(0, Number(offset) || 0);
  const text = require("./automation-search").automationSearch(search);
  const where = {
    agencyId, creatorId,
    ...(state ? { state } : {}),
    ...(text ? { OR: [
      { fanId: { contains: text, mode: "insensitive" } },
      { username: { contains: text, mode: "insensitive" } },
      { displayName: { contains: text, mode: "insensitive" } },
    ] } : {}),
  };
  const day = await readAutomationDay({ db, agencyId });
  const { now } = day;
  const moduleQueue = moduleQueueCounts(db, { agencyId, creatorId, moduleKey: FOLLOW_AUTOMATION_MODULE_KEY }, now);
  const [items, count, readyDevices, metrics] = await Promise.all([
    db.followAutomationCandidate.findMany({ where, orderBy: [{ updatedAt: "desc" }, { discoveredAt: "desc" }], skip, take }),
    db.followAutomationCandidate.count({ where }),
    sessionWriteWorkerCount({ agencyId, creatorId, db }),
    Promise.all([
      db.followAutomationCandidate.count({ where: { agencyId, creatorId } }),
      countCanonicalEligibleRefollowCandidates({ agencyId, creatorId, settings, now, db }),
      moduleQueue("QUEUED", UNFOLLOW_FAN_ACTION_TYPE),
      moduleQueue("QUEUED", FOLLOW_FAN_ACTION_TYPE),
      moduleQueue("RUNNING"),
      db.followAutomationCandidate.count({ where: { agencyId, creatorId, state: "WAITING_RETURN" } }),
      db.followAutomationCandidate.count({ where: { agencyId, creatorId, state: "RETURNED" } }),
      db.followAutomationCandidate.count({ where: { agencyId, creatorId, state: "RECOVERY_REQUIRED" } }),
      db.automationDelivery.count({ where: { agencyId, creatorId, moduleKey: FOLLOW_AUTOMATION_MODULE_KEY, originKind: "AUTOMATION", ...require("./automation-result-filters").knownFailureWhere() } }),
      db.automationDelivery.count({ where: followDailyFilter({ agencyId, creatorId, moduleKey: "follow", day }) }),
      db.automationDelivery.count({ where: followDailyFilter({ agencyId, creatorId, moduleKey: "follow", day, month: true }) }),
      moduleQueue("TOTAL"),
    ]),
  ]);
  const currentRows = await readFanCurrent(db, {
    agencyId, creatorId, onlyFansUserIds: items.map((item) => item.fanId),
  });
  const currentByFan = new Map(currentRows.map((row) => [String(row.onlyFansUserId), row]));
  const pendingEpisodes = items.length ? await db.automationDelivery.findMany({ where: {
    agencyId, creatorId, moduleKey: FOLLOW_AUTOMATION_MODULE_KEY, targetId: { in: items.map((item) => item.fanId) },
    status: { in: ["COMMITTING", "RECONCILE_REQUIRED"] },
  }, orderBy: { createdAt: "asc" } }) : [];
  const pendingByFan = new Map();
  for (const episode of pendingEpisodes) if (!pendingByFan.has(episode.targetId || episode.fanId)) pendingByFan.set(episode.targetId || episode.fanId, episode);
  const mapped = items.map((item) => {
    const current = currentByFan.get(String(item.fanId)) || null;
    const eligibility = evaluateRefollowCurrent(item, current, settings, now);
    return {
      ...item,
      eligible: !pendingByFan.has(item.fanId) && eligibility.eligible,
      currentEligibility: followEpisodeBlockReason(pendingByFan.get(item.fanId)) || eligibility.code,
      episodeBlockReason: followEpisodeBlockReason(pendingByFan.get(item.fanId)),
      platformIdentity: current?.platformIdentity || null,
      relationship: presentRelationship(current?.relationship, now),
      value: current?.value || null,
      // Compatibility aliases are derived from canonical current relationship at response time.
      subscriptionType: current?.relationship?.fanSubscriptionType ?? null,
      isActive: resolveSubscription(current?.relationship, now).active,
      subscribedByCreator: current?.relationship?.creatorFollowsFan ?? null,
      subscribedOn: current?.relationship?.fanSubscribesToCreator ?? null,
    };
  });
  return {
    ok: true, creatorId, control, settings, worker: { ready: readyDevices > 0, readyDevices },
    metrics: {
      candidates: metrics[0], eligible: metrics[1], queuedUnfollow: metrics[2], queuedFollow: metrics[3],
      queueTotal: metrics[11], running: metrics[4], waitingReturn: metrics[5], returned: metrics[6], recoveryRequired: metrics[7],
      failed: metrics[8], today: metrics[9], thisMonth: metrics[10],
    },
    items: await require("./automation-status-service").presentCandidateDeliveries(db,agencyId,creatorId,"follow",mapped), count, offset: skip, nextOffset: skip + mapped.length, hasMore: skip + mapped.length < count,
  };
}

module.exports = {
  FOLLOW_AUTOMATION_MODULE_KEY,
  UNFOLLOW_FAN_ACTION_TYPE,
  FOLLOW_FAN_ACTION_TYPE,
  refreshFollowAutomationProjection,
  projectFollowAutomationProjectionChunk,
  staleFollowAutomationProjectionFans,
  planFollowAutomation,
  scheduleRefollowCurrentRefresh,
  ensureAutomaticFollowAutomation,
  validateFollowAutomationDelivery,
  finalizeFollowAutomationSuccess,
  finalizeFollowAutomationFailure,
  finalizeFollowAutomationTerminal,
  prepareFollowAutomationRetry,
  setFollowAutomationCandidateState,
  listFollowAutomation,
};
