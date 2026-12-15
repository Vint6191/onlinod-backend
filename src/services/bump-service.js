"use strict";
const { moduleQueueCounts } = require("./automation-queue-metrics");
const { attachSchedulerFailureCause, inheritSchedulerFailureCauses } = require("./scheduler-failure-cause");

const prisma = require("../prisma");
const { readSubscriberConsumerPage } = require("./fan-consumer-cursor-service");
const { subscriptionSql, tariffSql } = require("./fan-subscription-decision");
const { hiddenOnlineSql, relationshipJoinSql } = require("./published-subscriber-summary");
const { assertAutomationDeliveryAdoption } = require("./automation-delivery-adoption-guard");
const { runDbTransaction, withDbAdvisoryXactLock } = require("./db-transaction-service");
const { lockSfsScope } = require("./sfs-mutation-authority-service");
const { runWithAutomationWriteCommitFence } = require("./automation-write-commit-fence-service");
const { projectFanObservationBatch, scheduleFanDataPointRefresh, scheduleDurableFanDataRefreshDebt, fanDataPointRefreshDecisionDurable, FAN_DATA_OBSERVATION_BATCH_MAX } = require("./fan-data-authority-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { preparePresenceObservations } = require("./presence-observation-service");
const { onlineObservationFresh } = require("./bump-write-window-service");
const { readDailyQuota } = require("./automation-daily-quota-service");
const { ensureBumpPotentialEffect, resolveBumpPotentialEffect, bumpPotentialEffectDeadline } = require("./bump-potential-effect-service");
const { assertSubscriberPublicationIdle, validateSubscriberPublicationIdle } = require("./subscriber-publication-fence-service");
const { PRECOMMIT_MUTABLE_STATUSES, ACTIVE_WRITE_WORKFLOW_STATUSES } = require("./automation-delivery-statuses");
const { createAutomationWriteTimeline } = require("./automation-pacing-service");
const { automationJobNumber } = require("./automation-settings-contract");
const { classifyProgrammaticCustomMediaProvenance } = require("./custom-content-delivery-service");
const {
  stableFingerprint,
  taskToTemplate,
  triggerEnabled,
  templateTiming,
  eligibility,
  bumpExclusion,
} = require("./bump-rules");
const {
  BUMPS_MODULE_KEY,
  assertAutomationEnabled,
  getAutomationControlSnapshot,
  normalizeBumpSettings,
  requireCreator,
} = require("./automation-control-service");
const {
  readFanCurrentMap,
  validateBumpCurrentRelationship,
  bumpRequiredFields,
  buildFanCurrentFieldFence,
} = require("./fan-current-consumer-service");

const ACTIVE_ACTION_STATUSES = [...ACTIVE_WRITE_WORKFLOW_STATUSES];
const SEND_ACTION = "SEND_MESSAGE";
const DELETE_ACTION = "DELETE_MESSAGE";
const SOURCE_KEYS = new Set(["online", "hidden_online", "paid_subscriber", "free_subscriber", "subscription_event", "manual"]);

function object(value) { return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
const BUMP_PRIVATE_RELATIONSHIP_KEYS = new Set([
  "subscriptionType", "isActive", "canReceiveChatMessage", "fanSubscribesToCreator",
  "fanSubscriptionActive", "fanSubscriptionType", "fanSubscriptionExpiresAt",
  "creatorFollowsFan", "creatorFollowExpiresAt", "subscribedOn", "subscribedBy",
  "subscribedByCreator", "blocked", "restricted", "performer", "subscribePriceCents",
]);
function stripPrivateRelationshipMetadata(value) {
  const input = object(value);
  const output = {};
  for (const [key, item] of Object.entries(input)) {
    if (BUMP_PRIVATE_RELATIONSHIP_KEYS.has(key)) continue;
    if (key === "fan") {
      const fan = {};
      for (const [fanKey, fanValue] of Object.entries(object(item))) {
        if (!BUMP_PRIVATE_RELATIONSHIP_KEYS.has(fanKey)) fan[fanKey] = fanValue;
      }
      if (Object.keys(fan).length) output.fan = fan;
      continue;
    }
    output[key] = item;
  }
  return output;
}
function clean(value, max = 500) { const text = String(value ?? "").trim(); return text ? text.slice(0, max) : null; }
// Existing snapshots can predate the settings contract. Preserve the prior
// read fallback without accepting or rewriting out-of-range settings.
function storedDuration(key, value, fallback) {
  const rule = require("./automation-settings-contract").automationRule("bumps", key);
  const n = Number(value);
  return Number.isFinite(n) ? Math.max(rule.min, Math.min(rule.max, Math.floor(n))) : fallback ?? rule.default;
}
const { parseFanDate: date } = require("./fan-date");
function sourceKey(value) { const key = clean(value, 80) || "manual"; return SOURCE_KEYS.has(key) ? key : "manual"; }
function randomBetween(min, max) { if (max <= min) return min; return min + Math.floor(Math.random() * (max - min + 1)); }
function sourcePriority(source, manual = false) {
  if (manual) return 100;
  if (source === "subscription_event") return 85;
  if (source === "online") return 75;
  if (source === "hidden_online") return 55;
  return 45;
}

async function sessionWriteWorkerCount({ agencyId, creatorId, db = prisma }) {
  const freshAfter = new Date(Date.now() - 2 * 60_000);
  return db.deviceCreatorBinding.count({
    where: {
      agencyId, creatorId, status: "ACTIVE", sessionWriteReady: true, lastSeenAt: { gte: freshAfter },
      device: { agencyId, lastSeenAt: { gte: freshAfter } },
    },
  });
}

function configuredSnapshotSources(settings) {
  const requested = [];
  if (settings.hiddenOnlineEnabled) requested.push("hidden_online");
  if (settings.paidSubscribersEnabled) requested.push("paid_subscriber");
  if (settings.freeSubscribersEnabled) requested.push("free_subscriber");
  return requested;
}

function summarizePlanningSkips(sources = []) {
  const counts = {};
  for (const source of Array.isArray(sources) ? sources : []) {
    if (!source?.ok && source?.code) counts[source.code] = (counts[source.code] || 0) + 1;
    for (const row of Array.isArray(source?.skipped) ? source.skipped : []) {
      const code = clean(row?.code, 120) || "skipped";
      counts[code] = (counts[code] || 0) + 1;
    }
  }
  return counts;
}

async function classifyBumpCustomMediaIds({ agencyId, creatorId, mediaIds, db = prisma }) {
  const normalized = [...new Set((Array.isArray(mediaIds) ? mediaIds : [])
    .map((mediaId) => clean(mediaId, 240))
    .filter(Boolean))];
  const customIds = new Set();
  for (let offset = 0; offset < normalized.length; offset += 200) {
    const result = await classifyProgrammaticCustomMediaProvenance({
      agencyId, creatorId, mediaIds: normalized.slice(offset, offset + 200), db,
    });
    if (!result?.ok || !Array.isArray(result.customMediaIds)) {
      const err = new Error("Bump media provenance check returned an incomplete result");
      err.code = "AUTOMATION_BUMP_MEDIA_PROVENANCE_INCOMPLETE";
      throw err;
    }
    for (const mediaId of result.customMediaIds) customIds.add(String(mediaId));
  }
  return customIds;
}

const ACTIVE_TEMPLATE_PAGE_SIZE = 200;

async function activeTemplates({ agencyId, creatorId, source, eligibleLimit = null, db = prisma }) {
  const requestedLimit = eligibleLimit == null ? null : Number(eligibleLimit);
  const targetEligible = requestedLimit != null && Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(500, Math.floor(requestedLimit)))
    : null;
  const templates = [];
  const blockedTemplateIds = [];
  let cursorId = null;

  while (targetEligible == null || templates.length < targetEligible) {
    const rows = await db.automationTask.findMany({
      where: { agencyId, creatorId, type: "bump_online", enabled: true, status: "active", deletedAt: null },
      orderBy: [{ updatedAt: "desc" }, { createdAt: "asc" }, { id: "asc" }],
      take: ACTIVE_TEMPLATE_PAGE_SIZE,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
    });
    if (!rows.length) break;

    cursorId = rows[rows.length - 1]?.id || null;
    const candidates = rows
      .map(row => ({ ...taskToTemplate(row), revision: require("./automation-withdrawal-service").templateRevision(row) }))
      .filter((item) => triggerEnabled(item, source) && (item.text || item.mediaFiles.length));
    const customIds = await classifyBumpCustomMediaIds({
      agencyId, creatorId, mediaIds: candidates.flatMap((item) => item.mediaFiles), db,
    });

    for (const item of candidates) {
      const blocked = item.mediaFiles.some((mediaId) => customIds.has(String(mediaId)));
      if (blocked) {
        blockedTemplateIds.push(item.id);
        continue;
      }
      templates.push(item);
      if (targetEligible != null && templates.length >= targetEligible) break;
    }

    if (rows.length < ACTIVE_TEMPLATE_PAGE_SIZE || !cursorId) break;
  }

  return { templates, blockedTemplateIds };
}

async function currentSubscriberRun({ agencyId, creatorId, db = prisma }) {
  return db.subscriberDirectoryState.findFirst({
    where: { agencyId, creatorId, status: "READY", currentRunId: { not: null } },
    select: { currentRunId: true, publishedAt: true },
  });
}

async function hiddenOverrides(db, agencyId, creatorId, source, fanIds) {
  if (source !== "hidden_online" || !fanIds.length) return new Map();
  const overrides = await db.hiddenOnlineUser.findMany({
    where: { agencyId, creatorId, fanId: { in: fanIds }, status: { in: ["ignored", "blocked"] } },
    select: { fanId: true, status: true },
  });
  return new Map(overrides.map(row => [row.fanId, row.status]));
}

async function loadCandidates({ agencyId, creatorId, source, fanIds = [], limit = 100, db = prisma }) {
  const take = Math.max(1, Math.min(500, Number(limit) || 100));
  const ids = [...new Set((Array.isArray(fanIds) ? fanIds : []).map((x) => clean(x, 160)).filter(Boolean))];
  if (source === "online" || source === "subscription_event" || source === "manual") {
    return db.automationBumpFanState.findMany({
      where: {
        agencyId, creatorId,
        ...(ids.length ? { fanId: { in: ids } } : {}),
        ...(source === "online" ? { lastOnlineAt: { not: null } } : {}),
      },
      orderBy: { lastOnlineAt: "desc" },
      take,
    }).then((rows) => rows.map((row) => {
      const metadata = object(row.metadata);
      const fan = object(metadata.fan);
      return {
        fanId: row.fanId,
        dialogId: row.dialogId || clean(metadata.dialogId, 160) || row.fanId,
        username: clean(fan.username || fan.userName || metadata.username, 160),
        displayName: clean(fan.name || fan.displayName || metadata.displayName, 200),
        // Relationship-looking metadata is historical trigger evidence only.
        // Current relationship fields are overlaid exclusively from FanDataAuthority.
        subscriptionType: null,
        isActive: null,
        canReceiveChatMessage: null,
        snapshotRunId: null,
        observedAt: row.lastOnlineAt || row.updatedAt,
        metadata,
      };
    }));
  }
  const state = await currentSubscriberRun({ agencyId, creatorId, db });
  if (!state?.currentRunId) return [];
  const rows = await readSubscriberConsumerPage({ db, agencyId, creatorId, runId: state.currentRunId,
    consumerKey: `bumps:${source}`, fanIds: ids, limit: take });
  return rows.map((row) => ({
    fanId: row.fanId,
    dialogId: row.dialogId || row.fanId,
    username: null,
    displayName: null,
    subscriptionType: null,
    isActive: null,
    canReceiveChatMessage: null,
    snapshotRunId: row.runId,
    observedAt: row.observedAt,
    metadata: {},
  }));
}


async function scheduleBumpCurrentRefresh({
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
    agencyId, creatorId, fanIds, consumer: "bumps", reason: "bump_current_unknown",
    priority: Math.max(85, Number(priority) || 60), trigger, refreshFields, refreshTargets, generation, snapshotRunId, scheduleFanRefresh,
  });
}

async function planBumps(input) {
  return planBumpsWithObservation(input);
}

// Runtime presence is admitted inside the planner's existing transaction.
// Take the ordinary creator and planner locks before any presence or fan row.
// A failed plan must roll back its frame receipt as well as its delivery.
async function planBumpsWithObservation({ agencyId, creatorId, userId = null, source = "manual", fanIds = [], limit = null, manual = false, db = prisma, scheduleFanRefresh = (args) => scheduleFanDataPointRefresh({ ...args, db }) }, presence = null) {
  let onlineObserved = 0;
  const normalizedSource = sourceKey(source);
  await requireCreator(agencyId, creatorId, db);
  const result = await runDbTransaction(db, async (scoped) => {
    // This shared scope prefix takes lifecycle/billing and Creator SHARE before
    // the model fence, matching writers that own Creator UPDATE before the fence.
    // Later delivery inserts therefore cannot invert their Creator FK row lock.
    await lockSfsScope(scoped, { agencyId, creatorId });
    return withDbAdvisoryXactLock({ db: scoped, key: `p11:bumps:${agencyId}:${creatorId}`, work: async (tx) => {
    if (presence) {
      const observed = await recordOnlineObservations({ ...presence, agencyId, creatorId, db: tx });
      onlineObserved = observed.count;
      if (!onlineObserved) return { planned: 0 };
      const snapshot = await getAutomationControlSnapshot({ agencyId, creatorId, db: tx });
      const bumps = snapshot.modules.bumps.settings;
      if (!snapshot.effective.bumpsEnabled || !bumps.automatic || !bumps.onlineEnabled) return { planned: 0 };
      fanIds = observed.fanIds;
      limit = fanIds.length;
    }
    const control = await assertAutomationEnabled({ agencyId, creatorId, moduleKey: BUMPS_MODULE_KEY, db: tx });
    const settings = control.modules.bumps.settings;
    const { bumpSourceEnabled, sourceRevision } = require("./automation-withdrawal-service");
    const sourceEnabled = bumpSourceEnabled(settings, normalizedSource);
    if (!sourceEnabled) return { ok: true, source: normalizedSource, planned: 0, skipped: [{ code: "source_disabled" }] };
    if (["hidden_online", "paid_subscriber", "free_subscriber"].includes(normalizedSource)) {
      await assertSubscriberPublicationIdle({ db: tx, agencyId, creatorId });
    }

    const take = Math.min(settings.candidateBatchSize, Math.max(1, Number(limit) || settings.candidateBatchSize));
    const templateSelection = await activeTemplates({
      agencyId, creatorId, source: normalizedSource, eligibleLimit: take, db: tx,
    });
    const templates = templateSelection.templates;
    if (!templates.length) return {
      ok: true, source: normalizedSource, planned: 0,
      skipped: [{
        code: templateSelection.blockedTemplateIds.length ? "custom_media_programmatic_forbidden" : "no_template",
        ...(templateSelection.blockedTemplateIds.length ? { templateIds: templateSelection.blockedTemplateIds } : {}),
      }],
    };
    const candidates = await loadCandidates({ agencyId, creatorId, source: normalizedSource, fanIds, limit: take, db: tx });
    if (!candidates.length) return { ok: true, source: normalizedSource, planned: 0, skipped: [{ code: "no_candidates" }] };
    const exclusions = await hiddenOverrides(tx, agencyId, creatorId, normalizedSource, candidates.map(row => row.fanId));
    const currentByFan = await readFanCurrentMap(tx, {
      agencyId,
      creatorId,
      fanIds: candidates.map((candidate) => candidate.fanId),
    });

    const quota = await readDailyQuota({ db: tx, agencyId, creatorId,
      quotaKind: "BUMPS_SEND", limit: settings.dailyLimit });
    let remaining = quota.planningRemaining;
    const now = new Date(quota.serverNow);
    const timeline = await createAutomationWriteTimeline({
      agencyId, creatorId, actionType: SEND_ACTION,
      workspaceSettings: control.workspace.settings, actionSettings: settings, now, db: tx,
    });
    const planned = [];
    const skipped = [];
    const refreshPlan = require("./fan-refresh-targets").newRefreshPlan();

    for (const candidate of candidates) {
      if (remaining <= 0) { skipped.push({ fanId: candidate.fanId, code: "daily_limit" }); continue; }
      const current = currentByFan.get(String(candidate.fanId || "")) || null;
      const currentDecision = validateBumpCurrentRelationship({ candidate, current, source: normalizedSource, now });
      if (!currentDecision.ok) {
        skipped.push({ fanId: candidate.fanId, code: currentDecision.code });
        if (currentDecision.refreshRequired === true && candidate.fanId) {
          refreshPlan.add(candidate.fanId, currentDecision.refreshFields, candidate);
        }
        continue;
      }
      const canonicalCandidate = currentDecision.candidate;
      const fanState = await tx.automationBumpFanState.findUnique({ where: { creatorId_fanId: { creatorId, fanId: candidate.fanId } } });
      if (fanState) fanState.cooldownUntil = await persistPolicyDeadline(tx, fanState, settings);
      const skip = eligibility({ candidate: canonicalCandidate, fanState, settings, source: normalizedSource, now,
        hiddenStatus: exclusions.get(candidate.fanId) });
      if (skip) { skipped.push({ fanId: candidate.fanId, code: skip }); continue; }
      const active = await tx.automationDelivery.findFirst({
        where: { agencyId, creatorId, moduleKey: BUMPS_MODULE_KEY, actionType: SEND_ACTION, targetId: candidate.fanId, status: { in: ACTIVE_ACTION_STATUSES } },
        select: { id: true, status: true },
      });
      if (active) { skipped.push({ fanId: candidate.fanId, code: "active_delivery", deliveryId: active.id }); continue; }

      let choices = templates;
      if (fanState?.lastTemplateId && templates.length > 1) choices = templates.filter((t) => t.id !== fanState.lastTemplateId);
      let template = choices[planned.length % choices.length] || templates[0];
      let timing = templateTiming(template, settings, normalizedSource);
      const templateDeadline = await persistTemplateDeadline(tx, fanState, template.id, timing);
      if (templateDeadline && templateDeadline > now) {
        const alternate = templates.find((t) => t.id !== template.id);
        if (!alternate) { skipped.push({ fanId: candidate.fanId, code: "template_cooldown" }); continue; }
        template = alternate;
        timing = templateTiming(template, settings, normalizedSource);
      }
      const uncertainUntil = await bumpPotentialEffectDeadline({ db: tx, agencyId, creatorId,
        fanId: candidate.fanId, templateId: template.id, settings });
      if (uncertainUntil && uncertainUntil > now) {
        skipped.push({ fanId: candidate.fanId, code: "bump_effect_unknown", retryAt: uncertainUntil }); continue;
      }
      const generation = Math.max(0, Number(fanState?.sendGeneration || 0)) + 1;
      // Draw once from the selected template. A delay and the two pacing
      // constraints run concurrently, so the latest absolute deadline wins.
      const plannedAt = now;
      const rules = object(template.rules);
      const delaySec = randomBetween(
        automationJobNumber("bumpTemplate", "randomDelayMinSec", rules.randomDelayMinSec),
        automationJobNumber("bumpTemplate", "randomDelayMaxSec", rules.randomDelayMaxSec),
      );
      const minAt = new Date(+plannedAt + delaySec * 1000);
      const pacing = {};
      const slot = timeline.next({ pacing, minAt });
      const payload = {
        schemaVersion: 1,
        pacing,
        templateNotBefore: minAt.toISOString(),
        verifyRecentMessagesLimit: settings.verifyRecentMessagesLimit,
        source: normalizedSource,
        sourceRevision: sourceRevision(control.modules.bumps, normalizedSource),
        templateRevision: template.revision,
        plannedAt: plannedAt.toISOString(),
        snapshotRunId: candidate.snapshotRunId || null,
        fan: {
          fanId: candidate.fanId,
          dialogId: candidate.dialogId,
          username: canonicalCandidate.username || null,
          displayName: canonicalCandidate.displayName || null,
          subscriptionType: canonicalCandidate.subscriptionType || null,
        },
        template,
        timing,
        sendFingerprint: stableFingerprint({ creatorId, fanId: candidate.fanId, dialogId: candidate.dialogId, templateFingerprint: template.fingerprint, generation }),
      };
      const idempotencyKey = `bump_send:${creatorId}:${candidate.fanId}:${normalizedSource}:${generation}`;
      try {
        const delivery = await tx.automationDelivery.create({
          data: {
            agencyId, creatorId, originKind: "AUTOMATION", moduleKey: BUMPS_MODULE_KEY, actionType: SEND_ACTION,
            targetId: candidate.fanId, fanId: candidate.fanId, dialogId: candidate.dialogId,
            idempotencyKey, generation, priority: sourcePriority(normalizedSource, manual), payload,
            contentCollectionId: template.id, trigger: normalizedSource,
            status: "QUEUED", scheduledAt: slot, notBefore: slot,
            maxAttempts: settings.maxAttempts, createdByUserId: userId,
          },
        });
        await tx.automationBumpFanState.upsert({
          where: { creatorId_fanId: { creatorId, fanId: candidate.fanId } },
          create: {
            agencyId, creatorId, fanId: candidate.fanId, dialogId: candidate.dialogId,
            lastStatus: "QUEUED", pendingDeliveryId: delivery.id, sendGeneration: generation,
            metadata: { source: normalizedSource, username: candidate.username || null, displayName: candidate.displayName || null },
          },
          update: {
            dialogId: candidate.dialogId, lastStatus: "QUEUED", pendingDeliveryId: delivery.id, sendGeneration: generation,
            metadata: { ...object(fanState?.metadata), source: normalizedSource, username: candidate.username || null, displayName: candidate.displayName || null },
          },
        });
        planned.push(delivery);
        remaining -= 1;
        timeline.reserve(slot, { templateAt: minAt, pacing });
      } catch (error) {
        if (error?.code === "P2002") skipped.push({ fanId: candidate.fanId, code: "active_delivery" });
        else throw error;
      }
    }
    return {
      ok: true,
      source: normalizedSource,
      planned: planned.length,
      items: planned,
      skipped,
      dailyRemaining: remaining,
      ...refreshPlan.result(),
    };
  }, options: { timeout: 30_000 } });
  }, { timeout: 30_000 });
  if (presence) result.onlineObserved = onlineObserved;
  const fanRefresh = await scheduleBumpCurrentRefresh({
    agencyId,
    creatorId,
    fanIds: result.refreshFanIds,
    priority: sourcePriority(normalizedSource, manual),
    trigger: "planning",
    refreshFields: result.refreshFields || [],
    refreshTargets: result.refreshTargets,
    scheduleFanRefresh,
  });
  if (!fanRefresh.requested) return { ...result, refreshFanIds: [], refreshFields: [] };
  return { ...result, refreshFanIds: fanRefresh.fanIds, fanRefresh };
}

async function recordDetailedObservations({
  agencyId, creatorId, observations, sourceDeviceId = null, updateLastOnlineAt = true, db = prisma,
}) {
  await requireCreator(agencyId, creatorId, db);
  const authorityReceivedAt = await dbAuthorityNow({ db, fallbackNow: new Date() });
  const byFan = new Map();
  for (const raw of Array.isArray(observations) ? observations : []) {
    const fanId = clean(raw?.fanId, 160);
    if (!fanId) continue;
    const previous = byFan.get(fanId);
    const producerObservedAt = date(raw?.observedAt);
    // Runtime activity timestamps are useful for ordering a private trigger, but
    // they are not a distributed clock authority. Preserve delayed older events
    // while clamping a future-skewed producer clock to PostgreSQL receipt time.
    const observedAt = producerObservedAt && producerObservedAt <= authorityReceivedAt
      ? producerObservedAt
      : authorityReceivedAt;
    if (!previous || observedAt >= previous.observedAt) {
      byFan.set(fanId, {
        fanId,
        observedAt,
        metadata: stripPrivateRelationshipMetadata(raw?.metadata),
        dialogId: clean(raw?.dialogId, 160),
        fanObservation: object(raw?.fanObservation),
        ...(raw?.presenceReceipts ? { presenceReceipts: raw.presenceReceipts } : {}),
      });
    }
    if (byFan.size >= 5000) break;
  }
  const rows = [...byFan.values()];
  const ids = rows.map((row) => row.fanId);

  // Strong runtime evidence converges back into the canonical authority first.
  // AutomationBumpFanState remains workflow/trigger state and never owns current
  // fan relationship truth.
  const authorityItems = rows
    .map((row) => {
      const observation = object(row.fanObservation);
      const identity = object(observation.identity);
      const relationship = object(observation.relationship);
      const value = object(observation.value);
      if (!Object.keys(identity).length && !Object.keys(relationship).length && !Object.keys(value).length) return null;
      return {
        onlyFansUserId: row.fanId,
        ...(Object.keys(identity).length ? { identity } : {}),
        ...(Object.keys(relationship).length ? { relationship } : {}),
        ...(Object.keys(value).length ? { value } : {}),
      };
    })
    .filter(Boolean);
  let authorityProjected = 0;
  for (let offset = 0; offset < authorityItems.length; offset += FAN_DATA_OBSERVATION_BATCH_MAX) {
    const chunk = authorityItems.slice(offset, offset + FAN_DATA_OBSERVATION_BATCH_MAX);
    const projected = await projectFanObservationBatch(db, {
      agencyId, creatorId, sourceDeviceId: clean(sourceDeviceId, 180), items: chunk,
      allowedSources: ["PRESENCE_HINT"],
      observedAtPolicy: "SERVER_RECEIPT",
      receivedAt: authorityReceivedAt,
    });
    authorityProjected += Number(projected?.projected || 0);
  }

  const existingRows = ids.length ? await db.automationBumpFanState.findMany({
    where: { agencyId, creatorId, fanId: { in: ids } },
    select: { fanId: true, dialogId: true, metadata: true },
  }) : [];
  const existingByFan = new Map(existingRows.map((row) => [row.fanId, row]));
  for (const row of rows) {
    const existing = existingByFan.get(row.fanId);
    const previous = stripPrivateRelationshipMetadata(existing?.metadata);
    const incoming = stripPrivateRelationshipMetadata(row.metadata);
    // An observation may neither create nor erase the database attribution of
    // legacy flags. Only the retired projector owned these two fields.
    delete incoming.statusAuthority;
    delete incoming.statusProjectedAt;
    const mergedFan = { ...object(previous.fan), ...object(incoming.fan) };
    const mergedMetadata = {
      ...previous,
      ...incoming,
      ...(Object.keys(mergedFan).length ? { fan: mergedFan } : {}),
    };
    const dialogId = clean(row.dialogId || incoming.dialogId || object(incoming.fan).dialogId || existing?.dialogId || row.fanId, 160) || row.fanId;
    await db.automationBumpFanState.upsert({
      where: { creatorId_fanId: { creatorId, fanId: row.fanId } },
      create: {
        agencyId, creatorId, fanId: row.fanId, dialogId,
        ...(updateLastOnlineAt ? { lastOnlineAt: row.observedAt } : {}),
        ...(row.presenceReceipts ? { presenceReceipts: row.presenceReceipts } : {}),
        metadata: mergedMetadata,
      },
      update: {
        dialogId,
        ...(row.presenceReceipts ? { presenceReceipts: row.presenceReceipts } : {}),
        metadata: mergedMetadata,
      },
    });
    if (updateLastOnlineAt) await db.automationBumpFanState.updateMany({
      where: { agencyId, creatorId, fanId: row.fanId,
        OR: [{ lastOnlineAt: null }, { lastOnlineAt: { lt: row.observedAt } }] },
      data: { lastOnlineAt: row.observedAt },
    });
  }
  return { ok: true, count: rows.length, fanIds: ids, authorityProjected };
}

async function recordOnlineObservations({
  agencyId, creatorId, events = null, fanIds = [], observedAt = null,
  metadata = {}, sourceDeviceId = null, presenceReceivedAt = null, db = prisma,
}) {
  // HTTP already holds the realtime commit fence. Direct service callers
  // must also keep the sequence check, receipt and projections together.
  if (typeof db.$transaction === "function") {
    return runDbTransaction(db, tx => recordOnlineObservations({
      agencyId, creatorId, events, fanIds, observedAt, metadata, sourceDeviceId, presenceReceivedAt, db: tx,
    }));
  }
  const receivedAt = date(presenceReceivedAt) || await dbAuthorityNow({ db, fallbackNow: new Date() });
  const frames = events ?? [{ fanIds, createdAt: observedAt }];
  const observations = await preparePresenceObservations({
    agencyId, creatorId, frames, receivedAt, sourceDeviceId, db,
    controls: () => getAutomationControlSnapshot({ agencyId, creatorId, db }),
  });
  if (!observations.length) return { ok: true, count: 0, fanIds: [], authorityProjected: 0 };
  return recordDetailedObservations({
    agencyId, creatorId,
    observations: observations.map(({ fanId, observedAt: at, presenceReceipts }) => ({
      fanId,
      observedAt: at,
      presenceReceipts,
      metadata,
      // Presence is temporal activity evidence only; it must not manufacture
      // identity or subscription relationship facts.
      fanObservation: { identity: { observedAt: at, activityObservedAt: at, source: "PRESENCE_HINT" } },
    })),
    sourceDeviceId,
    updateLastOnlineAt: true,
    db,
  });
}

async function bumpStat({ agencyId, creatorId, templateId = "", field, at = new Date(), db = prisma }) {
  if (!["sent", "replied", "canceled", "expired", "failed"].includes(field)) return;
  const day = at.toISOString().slice(0, 10);
  await db.bumpDeliveryStat.upsert({
    where: { creatorId_templateId_day: { creatorId, templateId: templateId || "", day } },
    create: { agencyId, creatorId, templateId: templateId || "", day, [field]: 1 },
    update: { [field]: { increment: 1 } },
  });
}

function bumpMessageOwnership(delivery, result = delivery?.result) {
  const receipt = object(result), proof = object(receipt.messageOwnership);
  const messageId = clean(receipt.messageId || delivery?.messageId, 160);
  const operationId = delivery?.idempotencyKey || delivery?.id;
  if (!messageId || !operationId) return null;
  if (proof.kind === "PROVIDER_SEND_ACK" && proof.messageId === messageId && proof.operationId === operationId) return proof;
  // Older desktop direct-POST receipts already contain the exact ID, endpoint,
  // and HTTP acknowledgement. Their text-readback receipts have no such proof.
  if (receipt.recoveredByPreflight !== true && receipt.endpointKey === "chats.sendMessage"
    && Number(receipt.status) >= 200 && Number(receipt.status) < 300 && receipt.messageId === messageId)
    return { kind: "PROVIDER_SEND_ACK", operationId, messageId };
  return null;
}

// These are event-time high-water marks, never receipt/arrival-time timers.
function eventDate(value) { return value === null || value === undefined || value === "" ? null : date(value); }
function maxDate(...values) {
  const dates = values.map(eventDate).filter(Boolean);
  return dates.length ? new Date(Math.max(...dates.map(value => value.getTime()))) : null;
}
function replyFollowsSend(replyAt, replyId, sentAt, messageId) {
  if (!replyAt || !sentAt || !replyId || !messageId || replyId === messageId) return false;
  if (+replyAt !== +sentAt) return +replyAt > +sentAt;
  return /^\d+$/.test(replyId) && /^\d+$/.test(messageId) && BigInt(replyId) > BigInt(messageId);
}
async function currentBumpSettings(db, delivery) {
  // Exact historical receipts still settle after creator retirement/module pause.
  const row = await db.automationControlState.findFirst({ where: { agencyId: delivery.agencyId,
    scopeKey: `creator:${delivery.creatorId}:module:bumps` } });
  return normalizeBumpSettings(row?.settings);
}
function policyTiming(state, settings, timing = {}) {
  const previous = object(object(state?.metadata).bumpTiming);
  return {
    afterSendCooldownMs: Math.max(settings.afterSendCooldownMs, Number(previous.afterSendCooldownMs) || 0, Number(timing.afterSendCooldownMs) || 0),
    afterReplyCooldownMs: Math.max(settings.afterReplyCooldownMs, Number(previous.afterReplyCooldownMs) || 0, Number(timing.afterReplyCooldownMs) || 0),
  };
}
function policyDeadline(state, settings, timing = {}, { sentAt = null, repliedAt = null } = {}) {
  const existing = policyTiming(state, settings), incoming = policyTiming(null, settings, timing);
  const sent = eventDate(state?.lastBumpSentAt), reply = eventDate(state?.lastAnyRepliedAt);
  // A previous template's long duration is tied to its original event. Do not
  // apply it again to a newer send after that old absolute deadline has elapsed.
  return maxDate(state?.cooldownUntil, sent && new Date(+sent + existing.afterSendCooldownMs),
    reply && new Date(+reply + existing.afterReplyCooldownMs),
    sentAt && new Date(+sentAt + incoming.afterSendCooldownMs),
    repliedAt && new Date(+repliedAt + incoming.afterReplyCooldownMs));
}
async function persistPolicyDeadline(db, state, settings, timing = {}) {
  if (!state) return null;
  const deadline = policyDeadline(state, settings, timing);
  if (deadline && (!state.cooldownUntil || +deadline > +state.cooldownUntil)) {
    // Root callers also exist (claim discovery/UI validation); SQL max/CAS must
    // not replace a newer deadline written while this snapshot was being read.
    await db.automationBumpFanState.updateMany({ where: { id: state.id,
      OR: [{ cooldownUntil: null }, { cooldownUntil: { lt: deadline } }] }, data: { cooldownUntil: deadline } });
  }
  return deadline;
}
async function persistTemplateDeadline(db, state, templateId, timing) {
  if (!state || !templateId || state.lastTemplateId !== templateId) return null;
  const sentAt = eventDate(state.lastTemplateSentAt);
  const duration = storedDuration("sameTemplateCooldownMs", timing.sameTemplateCooldownMs, 0);
  const deadline = maxDate(state.templateCooldownUntil, sentAt && new Date(+sentAt + duration));
  if (deadline && (!state.templateCooldownUntil || +deadline > +state.templateCooldownUntil)) {
    await db.automationBumpFanState.updateMany({ where: { id: state.id, lastTemplateId: templateId,
      OR: [{ templateCooldownUntil: null }, { templateCooldownUntil: { lt: deadline } }] },
      data: { templateCooldownUntil: deadline } });
  }
  return deadline;
}
function ownsSendEpisode(state, delivery) {
  const generation = Number(delivery.generation);
  return Number.isSafeInteger(generation) && generation > 0
    && Number(state?.sendGeneration || 0) <= generation
    && (!state?.pendingDeliveryId || state.pendingDeliveryId === delivery.id);
}
async function recordBumpFact(db, delivery, kind, at) {
  const inserted = await db.$queryRawUnsafe(`INSERT INTO "AutomationBumpFinalizationFact"
    ("deliveryId","kind","agencyId","creatorId","fanId","occurredAt")
    VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT ("deliveryId","kind") DO NOTHING RETURNING "deliveryId"`,
    delivery.id, kind, delivery.agencyId, delivery.creatorId, delivery.fanId, at);
  return inserted.length > 0;
}
async function inBumpMutation(db, delivery, work) {
  return runWithAutomationWriteCommitFence({ db, agencyId: delivery.agencyId, creatorId: delivery.creatorId,
    options: { timeout: 30_000 }, work });
}

async function validateBumpDelivery({ delivery, control = null, now = null, db = prisma }) {
  if (!delivery || delivery.moduleKey !== BUMPS_MODULE_KEY) return { ok: true };
  if (!now) now = await dbAuthorityNow({ db, fallbackNow: new Date() });
  const payload = object(delivery.payload);
  const snapshot = control || await assertAutomationEnabled({ agencyId: delivery.agencyId, creatorId: delivery.creatorId, moduleKey: BUMPS_MODULE_KEY, db });
  const state = await db.automationBumpFanState.findUnique({ where: { creatorId_fanId: { creatorId: delivery.creatorId, fanId: delivery.fanId } } });
  let fanCurrentFence = null;
  if (delivery.actionType === SEND_ACTION) {
    if (!delivery.dialogId) return { ok: false, terminal: true, status: "SKIPPED", code: "missing_dialog" };
    const template = object(payload.template);
    if (!template.id) return { ok: false, terminal: true, status: "SKIPPED", code: "no_template" };
    const customMediaIds = await classifyBumpCustomMediaIds({
      agencyId: delivery.agencyId, creatorId: delivery.creatorId, mediaIds: template.mediaFiles, db,
    });
    if (customMediaIds.size) {
      return {
        ok: false, terminal: true, status: "SKIPPED", code: "custom_media_programmatic_forbidden",
        customMediaIds: [...customMediaIds],
      };
    }
    const denied = await require("./automation-withdrawal-service").validateWithdrawal({ delivery, control: snapshot, db });
    if (denied) return denied;
    const derivedSource = sourceKey(payload.source || delivery.trigger);
    if (["hidden_online", "paid_subscriber", "free_subscriber"].includes(derivedSource)) {
      const publicationFence = await validateSubscriberPublicationIdle({ db, agencyId: delivery.agencyId, creatorId: delivery.creatorId, now });
      if (publicationFence.ok === false) return publicationFence;
    }
    const exclusions = await hiddenOverrides(db, delivery.agencyId, delivery.creatorId, derivedSource, [delivery.fanId]);
    const excluded = bumpExclusion(state, derivedSource, exclusions.get(delivery.fanId));
    if (excluded) return { ok: false, terminal: true, status: "CANCELED", code: excluded };
    if (state?.pendingMessageId && state.pendingDeliveryId !== delivery.id) return { ok: false, terminal: true, status: "SKIPPED", code: "pending_reply" };
    if (state && Number(state.sendGeneration || 0) > Number(delivery.generation || 0)) {
      return { ok: false, terminal: true, status: "SKIPPED", code: "bump_episode_superseded" };
    }
    if (state?.pendingDeliveryId && state.pendingDeliveryId !== delivery.id) {
      return { ok: false, terminal: true, status: "SKIPPED", code: "bump_episode_superseded" };
    }
    const cooldownUntil = await persistPolicyDeadline(db, state, snapshot.modules.bumps.settings, object(payload.timing));
    const source = derivedSource;
    const currentTiming = templateTiming(template, snapshot.modules.bumps.settings, source);
    const templateDeadline = await persistTemplateDeadline(db, state, template.id, {
      sameTemplateCooldownMs: Math.max(currentTiming.sameTemplateCooldownMs, Number(object(payload.timing).sameTemplateCooldownMs) || 0),
    });
    if (cooldownUntil && cooldownUntil > now) return { ok: false, terminal: false, code: "fan_cooldown", retryAt: cooldownUntil };
    if (templateDeadline && templateDeadline > now) return { ok: false, terminal: false, code: "template_cooldown", retryAt: templateDeadline };
    const uncertainUntil = await bumpPotentialEffectDeadline({ db, agencyId: delivery.agencyId,
      creatorId: delivery.creatorId, fanId: delivery.fanId, templateId: template.id, settings: snapshot.modules.bumps.settings });
    if (uncertainUntil && uncertainUntil > now) return { ok: false, terminal: false, code: "bump_effect_unknown", retryAt: uncertainUntil };
    const currentByFan = await readFanCurrentMap(db, {
      agencyId: delivery.agencyId,
      creatorId: delivery.creatorId,
      fanIds: [delivery.fanId || delivery.targetId],
    });
    const current = currentByFan.get(String(delivery.fanId || delivery.targetId || "")) || null;
    const currentDecision = validateBumpCurrentRelationship({
      candidate: { fanId: delivery.fanId || delivery.targetId, dialogId: delivery.dialogId },
      current,
      source,
      now,
    });
    if (!currentDecision.ok) {
      if (currentDecision.refreshRequired === true) {
        return {
          ok: false,
          terminal: false,
          status: "SKIPPED",
          code: currentDecision.code,
          retryAt: new Date(now.getTime() + 30_000),
          refreshRequired: true,
          refreshFanIds: [String(delivery.fanId || delivery.targetId || "")].filter(Boolean),
          refreshFields: currentDecision.refreshFields || [],
          freshnessClass: currentDecision.freshnessClass || null,
        };
      }
      return { ok: false, terminal: currentDecision.terminal !== false, status: "SKIPPED", code: currentDecision.code };
    }
    // Only subscriber tariffs have an expiry. Bind their fence to the
    // validation instant, even when the final write is delayed.
    fanCurrentFence = source === "paid_subscriber" || source === "free_subscriber"
      ? buildFanCurrentFieldFence(current, bumpRequiredFields(source), now)
      : buildFanCurrentFieldFence(current, bumpRequiredFields(source));
    if (source === "online") {
      const observed = state?.lastOnlineAt;
      if (!onlineObservationFresh(observed, snapshot.modules.bumps.settings.onlineObservationTtlMs, now)) {
        return { ok: false, terminal: true, status: "SKIPPED", code: "stale_candidate" };
      }
    }
    if (payload.snapshotRunId) {
      const current = await currentSubscriberRun({ agencyId: delivery.agencyId, creatorId: delivery.creatorId, db });
      if (!current?.currentRunId || current.currentRunId !== payload.snapshotRunId) return { ok: false, terminal: true, status: "SKIPPED", code: "stale_candidate" };
    }
  }
  if (delivery.actionType === DELETE_ACTION) {
    const messageId = clean(payload.messageId || delivery.targetId, 160);
    if (!messageId) return { ok: false, terminal: true, status: "SKIPPED", code: "message_id_missing" };
    const source = payload.sourceDeliveryId ? await db.automationDelivery.findUnique({ where: { id: payload.sourceDeliveryId } }) : null;
    const proof = bumpMessageOwnership(source);
    if (!source || source.agencyId !== delivery.agencyId || source.creatorId !== delivery.creatorId || source.fanId !== delivery.fanId
      || source.actionType !== SEND_ACTION || source.status !== "COMPLETED" || source.messageId !== messageId
      || !proof || proof.messageId !== messageId) {
      return { ok: false, terminal: true, status: "SKIPPED", code: "bump_message_ownership_unproven" };
    }
    if (!state?.pendingMessageId || state.pendingMessageId !== messageId) return { ok: false, terminal: true, status: "SKIPPED", code: "cancel_not_needed" };
    if (state.lastAnyRepliedAt && state.lastAnyRepliedAt > (delivery.createdAt || new Date(0))) return { ok: false, terminal: true, status: "SKIPPED", code: "replied" };
  }
  return { ok: true, ...(fanCurrentFence ? { fanCurrentFence } : {}) };
}

async function finalizeBumpSend({ delivery, result, db = prisma }) {
  if (!delivery || delivery.moduleKey !== BUMPS_MODULE_KEY || delivery.actionType !== SEND_ACTION) return null;
  return inBumpMutation(db, delivery, async tx => {
    const payload = object(delivery.payload), template = object(payload.template), timing = object(payload.timing);
    const messageId = clean(result.messageId || delivery.messageId, 160);
    if (!messageId) throw Object.assign(new Error("Bump send result is missing messageId"), { code: "message_id_missing", status: 409 });
    const ownership = bumpMessageOwnership(delivery, result);
    if (!ownership || ownership.messageId !== messageId) throw Object.assign(new Error("Bump message ownership requires an exact provider send acknowledgement"), { code: "bump_message_ownership_unproven", status: 409 });
    const sentAt = eventDate(result.sentAt || delivery.sentAt) || new Date();
    const cancelAt = new Date(+sentAt + storedDuration("deleteAfterNoReplyMs", timing.deleteAfterNoReplyMs));
    const identity = { creatorId_fanId: { creatorId: delivery.creatorId, fanId: delivery.fanId } };
    const existingState = await tx.automationBumpFanState.findUnique({ where: identity });
    const settings = await currentBumpSettings(tx, delivery);
    const effectiveTiming = policyTiming(null, settings, timing);
    const ownsEpisode = ownsSendEpisode(existingState, delivery);
    const alreadyReplied = ownsEpisode && replyFollowsSend(eventDate(existingState?.lastAnyRepliedAt),
      clean(existingState?.lastReplyMessageId, 160), sentAt, messageId);
    const cancelKey = `bump_cancel:${delivery.creatorId}:${messageId}`;
    let cancel = assertAutomationDeliveryAdoption(await tx.automationDelivery.findUnique({ where: { idempotencyKey: cancelKey } }),
      { agencyId: delivery.agencyId, creatorId: delivery.creatorId, moduleKey: BUMPS_MODULE_KEY, actionType: DELETE_ACTION });
    await resolveBumpPotentialEffect({ db: tx, delivery, resolution: "PROVEN_SUCCESS" });
    if (!await recordBumpFact(tx, delivery, "sent", sentAt)) return { cancelDelivery: cancel, cancelAt, messageId, sentAt, duplicate: true };
    const cancelPayload = { schemaVersion: 1, sourceDeliveryId: delivery.id, messageOwnership: ownership,
      source: payload.source || delivery.trigger || "manual", messageId, dialogId: delivery.dialogId, fanId: delivery.fanId,
      sentAt: sentAt.toISOString(), templateId: template.id || delivery.contentCollectionId || null,
      afterReplyCooldownMs: effectiveTiming.afterReplyCooldownMs };
    if (!cancel) {
      cancel = await tx.automationDelivery.create({ data: {
        agencyId: delivery.agencyId, creatorId: delivery.creatorId, originKind: "AUTOMATION", moduleKey: BUMPS_MODULE_KEY,
        actionType: DELETE_ACTION, targetId: messageId, fanId: delivery.fanId, dialogId: delivery.dialogId,
        idempotencyKey: cancelKey, generation: delivery.generation, priority: 120, payload: cancelPayload,
        contentCollectionId: template.id || delivery.contentCollectionId, trigger: payload.source || delivery.trigger,
        status: alreadyReplied ? "SKIPPED" : "QUEUED", scheduledAt: cancelAt, notBefore: cancelAt,
        ...(alreadyReplied ? { failureCode: "replied", finishedAt: existingState.lastAnyRepliedAt } : {}),
        maxAttempts: 5, messageId, createdByUserId: delivery.createdByUserId,
      } });
    }
    const counters = { ...object(existingState?.counters), sent: Number(object(existingState?.counters).sent || 0) + 1 };
    if (alreadyReplied && await recordBumpFact(tx, delivery, "replied", existingState.lastAnyRepliedAt)
      && object(delivery.result).replied !== true) {
      counters.replied = Number(counters.replied || 0) + 1;
      await bumpStat({ ...delivery, templateId: template.id || delivery.contentCollectionId || "", field: "replied", at: existingState.lastAnyRepliedAt, db: tx });
    }
    const facts = {
      lastSentAt: maxDate(existingState?.lastSentAt, sentAt), lastAnySentAt: maxDate(existingState?.lastAnySentAt, sentAt),
      lastBumpSentAt: maxDate(existingState?.lastBumpSentAt, sentAt), counters,
      cooldownUntil: policyDeadline(existingState, settings, effectiveTiming, { sentAt }),
      templateIds: [...new Set([...(Array.isArray(existingState?.templateIds) ? existingState.templateIds : []), template.id || delivery.contentCollectionId].filter(Boolean))].slice(-20),
    };
    const projection = ownsEpisode ? {
      dialogId: delivery.dialogId, sendGeneration: Math.max(Number(existingState?.sendGeneration || 0), Number(delivery.generation || 0)),
      lastTemplateId: template.id || delivery.contentCollectionId, lastStatus: alreadyReplied ? "REPLIED" : "PENDING_REPLY",
      lastTemplateSentAt: sentAt, lastMessageId: messageId,
      pendingMessageId: alreadyReplied ? null : messageId, pendingDeliveryId: alreadyReplied ? null : delivery.id,
      pendingCancelAt: alreadyReplied ? null : cancelAt,
      ...(alreadyReplied ? { lastFinalizedAt: maxDate(existingState?.lastFinalizedAt, existingState.lastAnyRepliedAt) } : {}),
      templateCooldownUntil: maxDate(existingState?.lastTemplateId === (template.id || delivery.contentCollectionId) ? existingState.templateCooldownUntil : null,
        new Date(+sentAt + storedDuration("sameTemplateCooldownMs", timing.sameTemplateCooldownMs))),
      metadata: { ...object(existingState?.metadata), cancelDeliveryId: cancel.id, source: payload.source || null, bumpTiming: effectiveTiming },
    } : {};
    await tx.automationBumpFanState.upsert({ where: identity,
      create: { agencyId: delivery.agencyId, creatorId: delivery.creatorId, fanId: delivery.fanId, ...facts, ...projection },
      update: { ...facts, ...projection } });
    await bumpStat({ ...delivery, templateId: template.id || delivery.contentCollectionId || "", field: "sent", at: sentAt, db: tx });
    return { cancelDelivery: cancel, cancelAt, messageId, sentAt, projected: ownsEpisode };
  });
}

async function finalizeBumpDelete({ delivery, result, outcomeCode, db = prisma }) {
  if (!delivery || delivery.moduleKey !== BUMPS_MODULE_KEY || delivery.actionType !== DELETE_ACTION) return null;
  return inBumpMutation(db, delivery, async tx => {
    const payload = object(delivery.payload), messageId = clean(payload.messageId || delivery.targetId || delivery.messageId, 160);
    const state = await tx.automationBumpFanState.findUnique({ where: { creatorId_fanId: { creatorId: delivery.creatorId, fanId: delivery.fanId } } });
    const replied = outcomeCode === "replied" || result.replied === true;
    const exactAbsence = result.messageId === messageId && [404, 410].includes(Number(result.observedStatus));
    const canceled = exactAbsence && ((outcomeCode === "message_deleted" && result.deletionProof === "DELETE_AND_EXACT_ABSENCE" && result.deleted === true)
      || (outcomeCode === "message_not_found" && result.absenceProof === "EXACT_MESSAGE_LOOKUP" && result.targetAbsent === true));
    if (["message_deleted", "message_not_found"].includes(outcomeCode) && !canceled) throw Object.assign(new Error("Bump deletion outcome lacks exact target proof"), { code: "bump_delete_outcome_unproven", status: 409 });
    const at = eventDate(result.repliedAt || result.deletedAt || result.checkedAt);
    if ((!replied && !canceled) || !at) return { replied: false, canceled: false, changed: 0 };
    const source = payload.sourceDeliveryId ? await tx.automationDelivery.findUnique({ where: { id: payload.sourceDeliveryId } }) : null;
    if (!source || source.agencyId !== delivery.agencyId || source.creatorId !== delivery.creatorId || source.fanId !== delivery.fanId
      || source.actionType !== SEND_ACTION || source.messageId !== messageId || !bumpMessageOwnership(source)) {
      return { replied: false, canceled: false, changed: 0, code: "bump_message_ownership_unproven" };
    }
    if (replied && !replyFollowsSend(at, clean(result.replyMessageId, 160), eventDate(source.sentAt || object(source.result).sentAt || payload.sentAt), messageId)) {
      return { replied: false, canceled: false, changed: 0, code: "reply_episode_time_unproven" };
    }
    const kind = replied ? "replied" : "canceled";
    if (!await recordBumpFact(tx, source, kind, at) || (replied && object(source.result).replied === true)) {
      return { replied: false, canceled: false, changed: 0, duplicate: true };
    }
    const ownsEpisode = state?.pendingMessageId === messageId && Number(state?.sendGeneration || 0) <= Number(source.generation || 0)
      && (!state?.pendingDeliveryId || state.pendingDeliveryId === source.id);
    const settings = await currentBumpSettings(tx, delivery);
    const activity = replied && (!state?.lastAnyRepliedAt || +at > +state.lastAnyRepliedAt)
      ? { lastAnyRepliedAt: at, lastReplyMessageId: clean(result.replyMessageId, 160) } : {};
    const data = {
      ...activity,
      ...(replied ? { cooldownUntil: policyDeadline(state, settings, { afterReplyCooldownMs: payload.afterReplyCooldownMs }, { repliedAt: at }) } : {}),
      counters: { ...object(state?.counters), [kind]: Number(object(state?.counters)[kind] || 0) + 1 },
      ...(ownsEpisode ? { lastStatus: replied ? "REPLIED" : "CANCELED", lastFinalizedAt: maxDate(state?.lastFinalizedAt, at),
        pendingMessageId: null, pendingDeliveryId: null, pendingCancelAt: null } : {}),
    };
    await tx.automationBumpFanState.upsert({ where: { creatorId_fanId: { creatorId: delivery.creatorId, fanId: delivery.fanId } },
      create: { agencyId: delivery.agencyId, creatorId: delivery.creatorId, fanId: delivery.fanId, ...data }, update: data });
    await bumpStat({ ...delivery, templateId: clean(payload.templateId, 160) || "", field: kind, at, db: tx });
    return { replied, canceled, changed: ownsEpisode ? 1 : 0 };
  });
}

async function markBumpReply({ agencyId, creatorId, fanId, messageId = null, repliedAt = null, source = "ws", db = prisma }) {
  return runWithAutomationWriteCommitFence({
    db,
    agencyId, creatorId,
    options: { timeout: 30_000 },
    work: async (tx) => {
      let state = await tx.automationBumpFanState.findUnique({ where: { creatorId_fanId: { creatorId, fanId } } });
      const at = eventDate(repliedAt), replyMessageId = clean(messageId, 160);
      if (!at || !replyMessageId) return { ok: true, matched: false, code: "reply_episode_time_unproven" };
      const settings = await currentBumpSettings(tx, { agencyId, creatorId });
      const deadline = policyDeadline(state, settings, object(object(state?.metadata).bumpTiming), { repliedAt: at });
      const newerActivity = !state?.lastAnyRepliedAt || +at > +state.lastAnyRepliedAt
        || (+at === +state.lastAnyRepliedAt && /^\d+$/.test(replyMessageId)
          && /^\d+$/.test(state.lastReplyMessageId || "") && BigInt(replyMessageId) > BigInt(state.lastReplyMessageId));
      if (!state || newerActivity || (deadline && (!state.cooldownUntil || +deadline > +state.cooldownUntil))) {
        const activity = { ...(newerActivity ? { lastAnyRepliedAt: at, lastReplyMessageId: replyMessageId } : {}), cooldownUntil: deadline };
        state = await tx.automationBumpFanState.upsert({ where: { creatorId_fanId: { creatorId, fanId } },
          create: { agencyId, creatorId, fanId, ...activity }, update: activity });
      }
      if (!state.pendingMessageId) return { ok: true, matched: false, activityRecorded: newerActivity, code: "no_pending_bump" };
      const pendingMessageId = state.pendingMessageId;
      const cancel = await tx.automationDelivery.findFirst({
        where: { agencyId, creatorId, moduleKey: BUMPS_MODULE_KEY, actionType: DELETE_ACTION, targetId: pendingMessageId, status: { in: ACTIVE_ACTION_STATUSES } },
        orderBy: { createdAt: "desc" },
      });
      const send = state.pendingDeliveryId ? await tx.automationDelivery.findUnique({ where: { id: state.pendingDeliveryId } }) : null;
      const payload = object(cancel?.payload || send?.payload), timing = object(send?.payload?.timing);
      const sentAt = eventDate(send?.sentAt || object(send?.result).sentAt || payload.sentAt || state.lastBumpSentAt || state.lastSentAt);
      if (!sentAt) return { ok: true, matched: false, code: "reply_episode_time_unproven" };
      if (!replyFollowsSend(at, replyMessageId, sentAt, pendingMessageId)) return { ok: true, matched: false, code: "reply_predates_bump" };
      if (!send || send.id !== state.pendingDeliveryId || send.agencyId !== agencyId || send.creatorId !== creatorId || send.fanId !== fanId
        || Number(send.generation || 0) < Number(state.sendGeneration || 0)
        || (send.messageId && send.messageId !== pendingMessageId)) return { ok: true, matched: false, code: "reply_episode_scope_mismatch" };
      if (!await recordBumpFact(tx, send, "replied", at) || object(send.result).replied === true) return { ok: true, matched: false, code: "reply_already_applied" };
      const stateChanged = await tx.automationBumpFanState.updateMany({
        where: { id: state.id, pendingMessageId, pendingDeliveryId: send.id, sendGeneration: state.sendGeneration },
        data: {
          lastStatus: "REPLIED", lastFinalizedAt: maxDate(state.lastFinalizedAt, at),
          pendingMessageId: null, pendingDeliveryId: null, pendingCancelAt: null,
          cooldownUntil: policyDeadline(state, settings, { afterReplyCooldownMs: payload.afterReplyCooldownMs ?? timing.afterReplyCooldownMs }, { repliedAt: at }),
          counters: { ...object(state.counters), replied: Number(object(state.counters).replied || 0) + 1 },
        },
      });
      if (!stateChanged.count) return { ok: true, matched: false, code: "reply_already_applied" };
      let replyObservedDuringCommit = false;
      if (cancel) {
        if (["COMMITTING", "RECONCILE_REQUIRED"].includes(cancel.status)) {
          replyObservedDuringCommit = true;
          await tx.automationDelivery.updateMany({
            where: { id: cancel.id, status: cancel.status, leaseRevision: cancel.leaseRevision },
            data: {
              result: {
                ...object(cancel.result),
                replyObservedDuringCommit: true,
                replied: true,
                repliedAt: at.toISOString(),
                replyMessageId: clean(messageId, 160),
                source,
              },
            },
          });
        } else {
          await tx.automationDelivery.updateMany({
            where: { id: cancel.id, status: { in: PRECOMMIT_MUTABLE_STATUSES }, leaseRevision: cancel.leaseRevision },
            data: {
              status: "SKIPPED", failureCode: "replied", lastError: null, finishedAt: at,
              claimedByDeviceId: null, claimedAt: null, claimUntil: null, leaseTokenHash: null, leaseRevision: { increment: 1 },
              result: { ...object(cancel.result), code: "replied", replied: true, repliedAt: at.toISOString(), replyMessageId: clean(messageId, 160), source },
            },
          });
        }
      }
      if (send) {
        await tx.automationDelivery.update({
          where: { id: send.id },
          data: { result: { ...object(send.result), replied: true, repliedAt: at.toISOString(), replyMessageId: clean(messageId, 160), replySource: source } },
        });
      }
      const templateId = clean(object(send?.payload).template?.id || send?.contentCollectionId, 160) || "";
      await bumpStat({ agencyId, creatorId, templateId, field: "replied", at, db: tx });
      return { ok: true, matched: true, pendingMessageId, cancelDeliveryId: cancel?.id || null, sendDeliveryId: send?.id || null, replyObservedDuringCommit };
    },
  });
}

async function finalizeBumpFailure(args) {
  if (!args.delivery || args.delivery.moduleKey !== BUMPS_MODULE_KEY) return { changed: 0 };
  return inBumpMutation(args.db || prisma, args.delivery, db => finalizeBumpFailureInTransaction({ ...args, db }));
}

async function finalizeBumpFailureInTransaction({ delivery, failureCode, retryable = false, db = prisma }) {
  if (!delivery || delivery.moduleKey !== BUMPS_MODULE_KEY) return null;
  if (retryable) return { retryable: true };
  await ensureBumpPotentialEffect({ db, delivery });
  const state = await db.automationBumpFanState.findUnique({
    where: { creatorId_fanId: { creatorId: delivery.creatorId, fanId: delivery.fanId } },
  });
  if (delivery.actionType === DELETE_ACTION && !clean(object(delivery.payload).messageId || delivery.targetId || delivery.messageId, 160)) return { retryable: false, failureCode, changed: 0 };
  const at = eventDate(delivery.finishedAt) || new Date();
  if (!await recordBumpFact(db, delivery, "failed", at)) return { retryable: false, failureCode, changed: 0, duplicate: true };
  let changed = 0;
  if (delivery.actionType === SEND_ACTION) {
    const transition = await db.automationBumpFanState.updateMany({
      where: { creatorId: delivery.creatorId, fanId: delivery.fanId, pendingDeliveryId: delivery.id, sendGeneration: { lte: Number(delivery.generation || 0) } },
      data: {
        lastStatus: "FAILED", pendingDeliveryId: null,
      },
    });
    changed = transition.count;
  } else if (delivery.actionType === DELETE_ACTION) {
    const payload = object(delivery.payload);
    const messageId = clean(payload.messageId || delivery.targetId || delivery.messageId, 160);
    if (!messageId) return { retryable: false, failureCode, changed: 0 };
    const transition = await db.automationBumpFanState.updateMany({
      where: { creatorId: delivery.creatorId, fanId: delivery.fanId, pendingMessageId: messageId, sendGeneration: { lte: Number(delivery.generation || 0) } },
      data: {
        lastStatus: "CANCEL_FAILED",
      },
    });
    changed = transition.count;
  }
  if (state) await db.automationBumpFanState.update({ where: { id: state.id }, data: {
    counters: { ...object(state.counters), failed: Number(object(state.counters).failed || 0) + 1 },
  } });
  {
    const payload = object(delivery.payload);
    const templateId = clean(object(payload.template).id || payload.templateId || delivery.contentCollectionId, 160) || "";
    await bumpStat({ agencyId: delivery.agencyId, creatorId: delivery.creatorId, templateId, field: "failed", at, db });
  }
  return { retryable: false, failureCode, changed };
}

async function finalizeBumpTerminal(args) {
  if (!args.delivery || args.delivery.moduleKey !== BUMPS_MODULE_KEY) return { changed: 0 };
  return inBumpMutation(args.db || prisma, args.delivery, db => finalizeBumpTerminalInTransaction({ ...args, db }));
}

async function finalizeBumpTerminalInTransaction({ delivery, status, failureCode = null, db = prisma }) {
  if (!delivery || delivery.moduleKey !== BUMPS_MODULE_KEY) return null;
  const normalizedStatus = clean(status, 80) || "SKIPPED";
  const code = clean(failureCode, 120);
  const state = await db.automationBumpFanState.findUnique({
    where: { creatorId_fanId: { creatorId: delivery.creatorId, fanId: delivery.fanId } },
  });
  const terminalMetadata = { ...object(state?.metadata), terminalCode: code, terminalDeliveryId: delivery.id };
  if (delivery.actionType === SEND_ACTION) {
    const changed = await db.automationBumpFanState.updateMany({
      where: { creatorId: delivery.creatorId, fanId: delivery.fanId, pendingDeliveryId: delivery.id, sendGeneration: { lte: Number(delivery.generation || 0) } },
      data: {
        lastStatus: normalizedStatus,
        pendingDeliveryId: null,
        metadata: terminalMetadata,
      },
    });
    return { changed: changed.count };
  }
  if (delivery.actionType === DELETE_ACTION) {
    const payload = object(delivery.payload);
    const messageId = clean(payload.messageId || delivery.targetId || delivery.messageId, 160);
    if (!messageId || code === "cancel_not_needed") return { changed: 0 };
    if (code === "replied") {
      const changed = await db.automationBumpFanState.updateMany({
        where: { creatorId: delivery.creatorId, fanId: delivery.fanId, pendingMessageId: messageId, sendGeneration: { lte: Number(delivery.generation || 0) } },
        data: {
          lastStatus: "REPLIED",
          pendingMessageId: null,
          pendingDeliveryId: null,
          pendingCancelAt: null,
          lastFinalizedAt: new Date(),
        },
      });
      return { changed: changed.count };
    }
    const changed = await db.automationBumpFanState.updateMany({
      where: { creatorId: delivery.creatorId, fanId: delivery.fanId, pendingMessageId: messageId, sendGeneration: { lte: Number(delivery.generation || 0) } },
      data: {
        lastStatus: normalizedStatus === "CANCELED" ? "PENDING_REPLY" : `CANCEL_${normalizedStatus}`,
        pendingCancelAt: null,
        metadata: terminalMetadata,
      },
    });
    return { changed: changed.count };
  }
  return null;
}

async function prepareBumpRetry(args) {
  if (!args.delivery || args.delivery.moduleKey !== BUMPS_MODULE_KEY) return { changed: 0 };
  return inBumpMutation(args.db || prisma, args.delivery, db => prepareBumpRetryInTransaction({ ...args, db }));
}

async function prepareBumpRetryInTransaction({ delivery, db = prisma }) {
  if (!delivery || delivery.moduleKey !== BUMPS_MODULE_KEY) return { changed: 0 };
  if (delivery.actionType === SEND_ACTION) {
    const changed = await db.automationBumpFanState.updateMany({
      where: {
        creatorId: delivery.creatorId,
        fanId: delivery.fanId,
        pendingMessageId: null,
        sendGeneration: { lte: Number(delivery.generation || 0) },
        OR: [{ pendingDeliveryId: null }, { pendingDeliveryId: delivery.id }],
      },
      data: { pendingDeliveryId: delivery.id, lastStatus: "QUEUED" },
    });
    return { changed: changed.count };
  }
  if (delivery.actionType === DELETE_ACTION) {
    const payload = object(delivery.payload);
    const messageId = clean(payload.messageId || delivery.targetId || delivery.messageId, 160);
    if (!messageId) return { changed: 0 };
    const changed = await db.automationBumpFanState.updateMany({
      where: { creatorId: delivery.creatorId, fanId: delivery.fanId, pendingMessageId: messageId, sendGeneration: { lte: Number(delivery.generation || 0) } },
      data: { pendingCancelAt: delivery.notBefore, lastStatus: "PENDING_REPLY" },
    });
    return { changed: changed.count };
  }
  return { changed: 0 };
}

async function triggerPendingReplyScan({ agencyId, creatorId, limit = 100, db = prisma }) {
  await assertAutomationEnabled({ agencyId, creatorId, moduleKey: BUMPS_MODULE_KEY, db });
  const now = await dbAuthorityNow({ db, fallbackNow: new Date() });
  const rows = await db.automationDelivery.findMany({
    where: {
      agencyId, creatorId, moduleKey: BUMPS_MODULE_KEY, actionType: DELETE_ACTION,
      status: { in: ["QUEUED", "RETRY_SCHEDULED"] },
    },
    orderBy: [{ notBefore: "asc" }, { createdAt: "asc" }],
    take: Math.max(1, Math.min(500, Number(limit) || 100)),
    select: { id: true },
  });
  if (!rows.length) return { ok: true, scheduled: 0 };
  const changed = await db.automationDelivery.updateMany({
    where: { id: { in: rows.map((row) => row.id) }, status: { in: ["QUEUED", "RETRY_SCHEDULED"] } },
    data: { notBefore: now, failureCode: null, lastError: null },
  });
  return { ok: true, scheduled: changed.count, at: now };
}

async function processRuntimeEvents({ agencyId, creatorId, events = [], userId = null, sourceDeviceId = null, presenceReceivedAt = null, db = prisma, commitFence = null, reconcileOnly = false }) {
  const rows = Array.isArray(events) ? events.slice(0, 500) : [];
  const summary = { ok: true, received: rows.length, onlineObserved: 0, replies: 0, planned: 0, ignored: 0, errors: [] };
  const presenceFrames = [];
  const subscriptionByFan = new Map();
  const replies = [];
  const runCommit = typeof commitFence === "function"
    ? commitFence
    : async (work) => work(db);

  for (const event of rows) {
    const type = clean(event?.type, 80);
    if (type === "presence_online") {
      if (reconcileOnly) { summary.ignored += 1; continue; }
      presenceFrames.push(event);
    } else if (type === "chat_message_received") {
      replies.push(event);
    } else if (type === "subscription_created") {
      const fanId = clean(event.fanId, 160);
      if (fanId) subscriptionByFan.set(fanId, event);
      else summary.ignored += 1;
    } else {
      summary.ignored += 1;
    }
  }

  try {
    if (presenceFrames.length) {
      const result = await runCommit((commitDb) => planBumpsWithObservation({
        agencyId, creatorId, userId, source: "online", db: commitDb,
      }, {
        events: presenceFrames, presenceReceivedAt, metadata: { source: "ws" }, sourceDeviceId,
      }));
      // A commit fence may still reject the whole unit after its callback.
      summary.onlineObserved += result.onlineObserved;
      if (!result.onlineObserved) summary.ignored += presenceFrames.length;
      summary.planned += result.planned;
    }
  } catch (error) {
    summary.errors.push({ type: "presence_online", code: error?.code || "event_failed", error: String(error?.message || error).slice(0, 500) });
  }

  for (const event of replies) {
    try {
      const fanId = clean(event.fanId, 160);
      if (!fanId) { summary.ignored += 1; continue; }
      const reply = await runCommit((commitDb) => markBumpReply({
        agencyId,
        creatorId,
        fanId,
        messageId: event.messageId,
        // A delayed edit or receipt time cannot prove a reply to this send.
        repliedAt: event.createdAt || null,
        source: clean(event.source, 80) || "ws",
        db: commitDb,
      }));
      if (reply.matched) summary.replies += 1;
    } catch (error) {
      summary.errors.push({ type: "chat_message_received", code: error?.code || "event_failed", error: String(error?.message || error).slice(0, 500) });
    }
  }

  if (subscriptionByFan.size) {
    try {
      const entries = [...subscriptionByFan.entries()];
      const observations = entries.map(([fanId, event]) => ({
        fanId,
        dialogId: clean(event.dialogId, 160) || fanId,
        observedAt: date(event.createdAt || event.occurredAt || event.ts),
        metadata: {
          source: clean(event.source, 80) || "subscription_event",
          dialogId: clean(event.dialogId, 160) || fanId,
          providerEventId: clean(event.providerEventId || event.notificationId || event.externalEventId, 240),
          providerOccurredAt: date(event.createdAt || event.occurredAt || event.ts)?.toISOString?.() || null,
        },
        // A notification proves that an event was reported, but transport order,
        // producer clock and provider-observation order are not one causal clock.
        // Do not invent a scalar LIVE_NOTIFICATION winner. Reconcile current
        // relationship from a new server-issued provider profile generation.
        fanObservation: null,
      }));
      const observed = reconcileOnly ? { fanIds: entries.map(([fanId]) => fanId) } : await runCommit((commitDb) => recordDetailedObservations({
        agencyId, creatorId, observations, sourceDeviceId, updateLastOnlineAt: false, db: commitDb,
      }));

      const refreshDecision = await runCommit(async (commitDb) => {
        const authorityNow = await dbAuthorityNow({ db: commitDb, fallbackNow: new Date() });
        const eventProofs = entries.map(([fanId, event]) => ({
          fanId,
          providerEventId: clean(event.providerEventId || event.notificationId || event.externalEventId, 240),
          providerOccurredAt: date(event.createdAt || event.occurredAt || event.ts)?.toISOString?.() || null,
        })).sort((a, b) => String(a.fanId).localeCompare(String(b.fanId)));
        const barrier = stableFingerprint(eventProofs);
        const causalBarriers = eventProofs.map(item => ({
          fanId: item.fanId, key: `runtime-subscription:${stableFingerprint([item])}`,
        }));
        return scheduleFanDataPointRefresh({
          db: commitDb,
          agencyId,
          creatorId,
          onlyFansUserIds: observed.fanIds,
          reason: "bump_runtime_subscription_event_reconcile",
          priority: 98,
          now: authorityNow,
          params: {
            consumer: "bumps_runtime",
            trigger: "subscription_created",
            causalBarrierKey: `runtime-subscription:${barrier}`,
            causalBarriers,
            refreshFields: ["fanSubscribesToCreator", "fanSubscriptionActive", "fanSubscriptionType", "canReceiveChatMessage"],
          },
        });
      });
      summary.subscriptionReconcile = { fanIds: observed.fanIds, decision: refreshDecision };
      if (!fanDataPointRefreshDecisionDurable(refreshDecision)) {
        throw Object.assign(new Error("Subscription reconciliation was not durably scheduled"), { code: "FAN_REFRESH_INTENT_NOT_DURABLE" });
      }

      const plannedCount = await runCommit(async (commitDb) => {
        if (reconcileOnly) return 0; // Historical repair requests current facts; it must not replay outbound automation.
        const control = await getAutomationControlSnapshot({ agencyId, creatorId, db: commitDb });
        if (!control.effective.bumpsEnabled || !control.modules.bumps.settings.automatic || !control.modules.bumps.settings.subscriptionEventsEnabled) return 0;
        const planned = await planBumps({
          agencyId,
          creatorId,
          userId,
          source: "subscription_event",
          fanIds: observed.fanIds,
          limit: observed.fanIds.length,
          db: commitDb,
        });
        return Number(planned.planned || 0);
      });
      summary.planned += Number(plannedCount || 0);
    } catch (error) {
      summary.errors.push(attachSchedulerFailureCause({ type: "subscription_created", code: error?.code || "event_failed", error: String(error?.message || error).slice(0, 500) }, error));
    }
  }

  return summary;
}

async function planConfiguredBumpSources({
  agencyId, creatorId, userId = null, source = "manual", requireAutomatic = true, manual = false, db = prisma,
  scheduleFanRefresh = (args) => scheduleFanDataPointRefresh({ ...args, db }),
}) {
  const control = await getAutomationControlSnapshot({ agencyId, creatorId, db });
  if (!control.effective.bumpsEnabled) {
    return { ok: true, created: false, reason: "module_disabled", planned: 0, sources: [], readyDevices: 0, skipCounts: { module_disabled: 1 } };
  }
  const settings = control.modules.bumps.settings;
  if (requireAutomatic && !settings.automatic) {
    return { ok: true, created: false, reason: "automatic_disabled", planned: 0, sources: [], readyDevices: await sessionWriteWorkerCount({ agencyId, creatorId, db }), skipCounts: { automatic_disabled: 1 } };
  }
  const requested = configuredSnapshotSources(settings);
  if (!requested.length) {
    return { ok: true, created: false, reason: "no_sources_enabled", planned: 0, sources: [], readyDevices: await sessionWriteWorkerCount({ agencyId, creatorId, db }), skipCounts: { no_sources_enabled: 1 } };
  }

  // Read this diagnostic before collecting independent source outcomes. A
  // final SQL throw must not replace an already-recorded contract failure and
  // make the whole attempt look like a purely transient database outage.
  const readyDevices = await sessionWriteWorkerCount({ agencyId, creatorId, db });
  const sources = [];
  let planned = 0;
  for (const candidateSource of requested) {
    try {
      const result = await planBumps({
        agencyId, creatorId, userId, source: candidateSource,
        limit: Math.min(settings.candidateBatchSize, Math.max(1, settings.dailyLimit)),
        manual, db, scheduleFanRefresh,
      });
      const refreshDebt = Number(result?.fanRefresh?.requested || 0) > 0 && result?.fanRefresh?.durable !== true;
      sources.push(inheritSchedulerFailureCauses({
        source: candidateSource,
        ok: !refreshDebt,
        planned: result.planned || 0,
        skipped: result.skipped || [],
        ...(result?.fanRefresh ? { fanRefresh: result.fanRefresh } : {}),
        ...(refreshDebt ? { code: "fan_refresh_debt_not_durable", error: result?.fanRefresh?.error || "fan refresh intent was not durably scheduled" } : {}),
      }, refreshDebt ? [result.fanRefresh] : []));
      planned += Number(result.planned || 0);
    } catch (error) {
      sources.push(attachSchedulerFailureCause({ source: candidateSource, ok: false, code: error?.code || "planning_failed", error: String(error?.message || error).slice(0, 500), skipped: [] }, error));
    }
  }
  const skipCounts = summarizePlanningSkips(sources);
  const firstFailure = Object.keys(skipCounts)[0] || null;
  const ok = sources.every((row) => row?.ok !== false);
  return inheritSchedulerFailureCauses({
    ok, created: planned > 0,
    reason: ok ? (planned > 0 ? source : (firstFailure || "no_eligible_candidates")) : (firstFailure || "planning_failed"),
    planned, sources, requestedSources: requested, readyDevices, skipCounts,
  }, sources.filter(row => row?.ok === false));
}

async function ensureAutomaticBumps({
  agencyId, creatorId, userId = null, source = "recurring_scheduler", db = prisma,
  scheduleFanRefresh = (args) => scheduleFanDataPointRefresh({ ...args, db }),
}) {
  return planConfiguredBumpSources({
    agencyId, creatorId, userId, source, requireAutomatic: true, manual: false, db, scheduleFanRefresh,
  });
}

async function planConfiguredBumpsNow({ agencyId, creatorId, userId = null, source = "manual_plan_now", db = prisma }) {
  return planConfiguredBumpSources({ agencyId, creatorId, userId, source, requireAutomatic: false, manual: true, db });
}

async function getBumpOverview({ agencyId, creatorId, db = prisma }) {
  const control = await getAutomationControlSnapshot({ agencyId, creatorId, db });
  const settings = control.modules.bumps.settings;
  const quota = await readDailyQuota({ db, agencyId, creatorId, quotaKind: "BUMPS_SEND", limit: settings.dailyLimit });
  const now = new Date(quota.serverNow);
  // A zone switch may start the quota period after local midnight. Report the entire agency day.
  const dayRange = { gte: new Date(quota.windowStart || quota.periodStart), lt: new Date(quota.periodEnd) };
  const snapshot = await currentSubscriberRun({ agencyId, creatorId, db });
  const snapshotSources = configuredSnapshotSources(settings);
  const moduleQueue = moduleQueueCounts(db, { agencyId, creatorId, moduleKey: BUMPS_MODULE_KEY }, now);
  const [templates, fanStates, queued, claimed, running, completed, failed, replied, canceled, readyDevices, queueTotal] = await Promise.all([
    db.automationTask.count({ where: { agencyId, creatorId, type: "bump_online", deletedAt: null } }),
    db.automationBumpFanState.count({ where: { agencyId, creatorId } }),
    moduleQueue("QUEUED"),
    moduleQueue("CLAIMED"),
    moduleQueue("STARTED"),
    db.automationDelivery.count({ where: { agencyId, creatorId, moduleKey: BUMPS_MODULE_KEY, originKind: "AUTOMATION", actionType: SEND_ACTION, status: "COMPLETED", finishedAt: dayRange } }),
    db.automationDelivery.count({ where: { agencyId, creatorId, originKind: "AUTOMATION", moduleKey: BUMPS_MODULE_KEY, ...require("./automation-result-filters").knownFailureWhere(), finishedAt: dayRange } }),
    db.bumpDeliveryStat.aggregate({ where: { agencyId, creatorId }, _sum: { replied: true } }),
    db.bumpDeliveryStat.aggregate({ where: { agencyId, creatorId }, _sum: { canceled: true } }),
    sessionWriteWorkerCount({ agencyId, creatorId, db }),
    moduleQueue("TOTAL"),
  ]);

  const templateCounts = {};
  for (const source of ["online", "hidden_online", "paid_subscriber", "free_subscriber", "subscription_event"]) {
    templateCounts[source] = (await activeTemplates({ agencyId, creatorId, source, eligibleLimit: 500, db })).templates.length;
  }

  const candidateCounts = { online: 0, hidden_online: 0, paid_subscriber: 0, free_subscriber: 0 };
  candidateCounts.online = await db.automationBumpFanState.count({
    where: {
      agencyId, creatorId,
      lastOnlineAt: { gte: new Date(now.getTime() - settings.onlineObservationTtlMs) },
    },
  });
  if (snapshot?.currentRunId) {
    const [counts] = await db.$queryRawUnsafe(`
      SELECT COUNT(*) FILTER (WHERE hidden) AS hidden,
        COUNT(*) FILTER (WHERE tariff='paid') AS paid,
        COUNT(*) FILTER (WHERE tariff='free') AS free
      FROM (
        SELECT ${hiddenOnlineSql()} AS hidden,
          CASE WHEN ${subscriptionSql("r", "$4")}='ACTIVE' THEN ${tariffSql("r")} END AS tariff
        FROM "SubscriberScanItem" i ${relationshipJoinSql()}
        WHERE i."agencyId"=$1 AND i."creatorId"=$2 AND i."runId"=$3
        OFFSET 0
      ) cohort`, agencyId, creatorId, snapshot.currentRunId, now);
    candidateCounts.hidden_online = Number(counts?.hidden || 0);
    candidateCounts.paid_subscriber = Number(counts?.paid || 0);
    candidateCounts.free_subscriber = Number(counts?.free || 0);
  }

  const reasons = [];
  if (!control.effective.bumpsEnabled) reasons.push("module_disabled");
  if (!settings.automatic) reasons.push("automatic_disabled");
  if (!snapshot?.currentRunId && snapshotSources.length) reasons.push("snapshot_not_ready");
  if (!snapshotSources.length && !settings.onlineEnabled && !settings.subscriptionEventsEnabled) reasons.push("no_sources_enabled");
  const enabledSources = [
    ...(settings.onlineEnabled ? ["online"] : []),
    ...snapshotSources,
    ...(settings.subscriptionEventsEnabled ? ["subscription_event"] : []),
  ];
  if (enabledSources.length && enabledSources.every((source) => Number(templateCounts[source] || 0) === 0)) reasons.push("no_template");
  const snapshotCandidateTotal = snapshotSources.reduce((sum, source) => sum + Number(candidateCounts[source] || 0), 0);
  if (snapshot?.currentRunId && snapshotSources.length && snapshotCandidateTotal === 0) reasons.push("no_candidates");
  if (!readyDevices) reasons.push("no_ready_worker");

  return {
    ok: true, creatorId, control, quota,
    worker: { ready: readyDevices > 0, readyDevices },
    planning: {
      ready: reasons.length === 0,
      primaryReason: reasons[0] || "ready",
      reasons,
      automatic: settings.automatic === true,
      snapshotRunId: snapshot?.currentRunId || null,
      snapshotPublishedAt: snapshot?.publishedAt || null,
      enabledSources,
      templateCounts,
      candidateCounts,
    },
    metrics: { templates, fanStates, queued, claimed, running, queueTotal, sentToday: completed, failedToday: failed, replied: replied._sum.replied || 0, canceled: canceled._sum.canceled || 0 },
  };
}

module.exports = {
  SEND_ACTION,
  DELETE_ACTION,
  ACTIVE_ACTION_STATUSES,
  planBumps,
  scheduleBumpCurrentRefresh,
  activeTemplates,
  planConfiguredBumpsNow,
  summarizePlanningSkips,
  recordOnlineObservations,
  processRuntimeEvents,
  ensureAutomaticBumps,
  validateBumpDelivery,
  finalizeBumpSend,
  finalizeBumpDelete,
  finalizeBumpFailure,
  finalizeBumpTerminal,
  prepareBumpRetry,
  markBumpReply,
  triggerPendingReplyScan,
  getBumpOverview,
};
