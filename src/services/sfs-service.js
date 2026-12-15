"use strict";
const { exactFanId } = require("./fan-data-input");
const { foreignCurrency, sanitizeFieldIssues } = require("./fan-field-merge");
const { moduleQueueCounts } = require("./automation-queue-metrics");

const crypto = require("node:crypto");
const discoveryCoverage = require("./sfs-discovery-coverage");
const sequence = require("./sfs-comment-sequence");
const prisma = require("../prisma");
const { attachSchedulerFailureCause, inheritSchedulerFailureCauses } = require("./scheduler-failure-cause");
const { readFanConsumerPage } = require("./fan-consumer-cursor-service");
const { assertAutomationDeliveryAdoption } = require("./automation-delivery-adoption-guard");
const { createAutomationWriteTimeline, nextAutomationWriteSlot } = require("./automation-pacing-service");
const { ensurePlannedJob, createPlannedJobIfAbsent } = require("./job-planning-repository");
const { runDbTransaction, withDbAdvisoryXactLock } = require("./db-transaction-service");
const { lockSfsScope, sfsCandidateWhere, readSfsProjectionAuthority } = require("./sfs-mutation-authority-service");
const { readAutomationDay, readDailyQuota, readDailyQuotaBatch } = require("./automation-daily-quota-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { discoveryPart, dispatchSummary } = require("./discovery-run");
const { projectFanObservationBatch, scheduleFanDataPointRefresh, scheduleDurableFanDataRefreshDebt } = require("./fan-data-authority-service");
const { consumeFanObservationToken } = require("./fan-observation-token-service");
const { PRECOMMIT_MUTABLE_STATUSES } = require("./automation-delivery-statuses");
const { readSfsEpisodeBlocks } = require("./sfs-active-episode");
const {
  getAutomationControlSnapshot,
  assertAutomationEnabled,
  requireCreator,
  normalizeSfsSettings,
} = require("./automation-control-service");
const {
  normalizeSfsTarget,
  classifySfsFollowEffectOwnership,
  sfsTargetGenerationKey,
  sfsCommentKey,
  sfsCommentLikeKey,
  sfsUnfollowKey,
} = require("./sfs-rules");
const {
  readFanCurrentMap,
  evaluateSfsFollowCurrent,
  buildFanCurrentFieldFence,
} = require("./fan-current-consumer-service");
const {
  SFS_MODULE_KEY,
  SFS_DISCOVERY_JOB_KEY,
  SFS_TARGET_SCAN_JOB_KEY,
  SFS_FOLLOW_TARGET_ACTION_TYPE,
  SFS_COMMENT_POST_ACTION_TYPE,
  SFS_LIKE_COMMENT_ACTION_TYPE,
  SFS_UNFOLLOW_TARGET_ACTION_TYPE,
  isSfsCleanupDelivery,
} = require("./sfs-constants");

const RETRYABLE_FAILURES = new Set(["network_error", "timeout", "rate_limited", "temporary_of_error", "backend_unavailable", "lease_lost", "creator_unavailable", "comment_result_unknown"]);
function object(value) { return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
function clean(value, max = 500) { const text = String(value ?? "").trim(); return text ? text.slice(0, max) : null; }
function dateOrNull(value) { if (!value) return null; const date = value instanceof Date ? value : new Date(value); return Number.isFinite(date.getTime()) ? date : null; }
function int(value, fallback = 0) { const n = Number(value); return Number.isFinite(n) ? Math.floor(n) : fallback; }
function randomBetween(min, max) { const lo = Math.max(0, int(min)); const hi = Math.max(lo, int(max, lo)); return crypto.randomInt(lo, hi + 1); }

function currentSfsCleanupOwnership(delivery, candidate) {
  const payload = object(delivery?.payload);
  const metadata = object(candidate?.metadata);
  const followDeliveryId = clean(payload.followDeliveryId, 160);
  const owned = payload.safetyCleanup === true
    && payload.effectOwnership === "OWNED"
    && followDeliveryId
    && metadata.followEffectOwnership === "OWNED"
    && clean(metadata.followEffectDeliveryId, 160) === followDeliveryId
    && Number(metadata.followEffectGeneration) === Number(delivery?.generation)
    && candidate?.safetyUnfollowDeliveryId === delivery?.id;
  return { owned: Boolean(owned), kind: owned ? "OWNED" : "UNPROVEN", followDeliveryId };
}

async function resolveSfsCleanupOwnership({ delivery, candidate }) {
  return currentSfsCleanupOwnership(delivery, candidate);
}

async function sessionWriteWorkerCount({ agencyId, creatorId, db = prisma }) {
  const freshAfter = new Date(Date.now() - 2 * 60_000);
  return db.deviceCreatorBinding.count({
    where: { agencyId, creatorId, status: "ACTIVE", sessionWriteReady: true, lastSeenAt: { gte: freshAfter }, device: { lastSeenAt: { gte: freshAfter } } },
  });
}
async function withCreatorLock(db, agencyId, creatorId, fn) {
  return runDbTransaction(db, async tx => {
    await lockSfsScope(tx,{agencyId,creatorId});
    return withDbAdvisoryXactLock({ db:tx, key: `p14:sfs:${agencyId}:${creatorId}`, work: fn, options: { timeout: 30_000 } });
  }, {timeout:30_000});
}

async function scheduleSfsCurrentRefresh({
  db = prisma,
  agencyId, creatorId, fanIds = [], refreshFields = [], refreshTargets, generation, snapshotRunId, reason = "sfs_current_refresh_required",
  priority = 90, trigger = "planning", scheduleFanRefresh = (args) => scheduleFanDataPointRefresh({ ...args, db }),
} = {}) {
  return scheduleDurableFanDataRefreshDebt({
    agencyId, creatorId, fanIds, consumer: "sfs", reason, priority, trigger, refreshFields, refreshTargets, generation, snapshotRunId, scheduleFanRefresh,
  });
}

async function scheduleSfsDiscovery({ agencyId, creatorId, userId = null, force = false, source = "manual", priority = 75, db = prisma }) {
  return withCreatorLock(db,agencyId,creatorId,async db => {
  await requireCreator(agencyId, creatorId, db);
  const control = await assertAutomationEnabled({ agencyId, creatorId, moduleKey: SFS_MODULE_KEY, db });
  const settings = normalizeSfsSettings(control.modules.sfs.settings);
  if (!settings.huntingEnabled) return { ok: false, created: false, reason: "hunting_disabled" };
  const now = await dbAuthorityNow({ db, fallbackNow: new Date() });
  const { deferredCount = 0, retryAt, ...decision } = await discoveryCoverage.plan(db, { agencyId, creatorId }, settings, now, force);
  if (decision.reason) {
    const existingJobs = decision.job ? [decision.job] : [];
    return { ok:true, ...decision, jobs:[], existingJobs, ...dispatchSummary([], existingJobs, deferredCount, retryAt) };
  }
  const discoveryRunId = crypto.randomUUID();
  const params = { source, force, discoveryRunId, requestedByUserId: userId, wallScanPosts: settings.wallScanPosts,
    sfsDirectoryId: discoveryRunId, discoveryFreshnessHours: settings.discoveryFreshnessHours,
    observationTokenVersion: 1, observationReadLeaseVersion: 1, ...decision };
  const planned = await ensurePlannedJob({ db, jobKey: SFS_DISCOVERY_JOB_KEY, scope: "creator", creatorId, agencyId,
    idempotencyKey: `sfs_discovery:${creatorId}:${discoveryRunId}`, params, priority, scheduledAt: now, nextRunAt: now });
  const part = discoveryPart(planned.job, now);
  const jobs = planned.created ? [part] : [], existingJobs = planned.created ? [] : [part];
  return { ok:true, reason: planned.created ? "scheduled" : "already_running", job: planned.job,
    runId: discoveryRunId, jobs, existingJobs, ...dispatchSummary(jobs, existingJobs, deferredCount, retryAt) };
  });
}

async function applySfsDiscoveryChunk({ db = prisma, job, deviceId = null, chunkResult, projectFanObservations = projectFanObservationBatch, consumeObservationToken = consumeFanObservationToken }) {
  if (!job?.creatorId || !job?.agencyId) throw new Error("SFS discovery job is missing creator scope");
  const payload = object(chunkResult);
  if (payload.kind === "sfs_target_feed") {
    const targets = payload.usernames.map(username => ({ username, sourcePostIds: payload.sourcePostIds?.[username] || [] }));
    await discoveryCoverage.acceptFeed(db, job, targets, await dbAuthorityNow({ db }));
    return { applied: 0, discovered: targets.length };
  }
  if (payload.kind === "sfs_target_error") return discoveryCoverage.acceptProfile(db, job, payload, { applied: 0 });
  if (payload.kind !== "sfs_target_profile") return { applied: 0 };
  const target = normalizeSfsTarget(payload.target, payload.sourcePostIds);
  if (!target) return discoveryCoverage.acceptProfile(db, job, payload, { applied: 0 });
  const producerObservedAt = dateOrNull(payload.observedAt);
  const params = object(job.params);
  const observationTokenVersion = int(params.observationTokenVersion, 0);
  let observedAt = null;
  let observationTimeBasis = "SERVER_JOB_GENERATION";
  if (observationTokenVersion >= 1) {
    const observationToken = clean(payload.observationToken, 500);
    if (!observationToken) throw new Error("SFS_DISCOVERY_OBSERVATION_TOKEN_REQUIRED");
    const consumed = await consumeObservationToken({
      db,
      job,
      deviceId,
      leaseRevision: Number(job.leaseRevision),
      token: observationToken,
      purpose: SFS_DISCOVERY_JOB_KEY,
      subjects: [target.targetUserId],
    });
    observedAt = dateOrNull(consumed?.observedAt);
    observationTimeBasis = "SERVER_PROVIDER_READ_TOKEN";
    if (!observedAt) throw new Error("SFS_DISCOVERY_OBSERVATION_TIME_REQUIRED");
  } else {
    // Upgrade compatibility only: jobs created before the token cutover keep
    // their immutable server generation so deploy does not break in-flight work.
    observedAt = dateOrNull(job.createdAt);
    if (!observedAt) throw new Error("SFS_DISCOVERY_CAUSAL_GENERATION_REQUIRED");
  }
  const sourceJobId = clean(job.id, 180);
  if (!sourceJobId) throw new Error("SFS_DISCOVERY_SOURCE_JOB_REQUIRED");

  // The resolved target owns the read token. A nested observation belonging
  // to another profile cannot supply facts, even under the target's ID.
  const nested = object(payload.fanObservation);
  const nestedId = exactFanId(nested.onlyFansUserId);
  if (nested.onlyFansUserId != null && !nestedId) {
    return discoveryCoverage.acceptProfile(db, job, { ...payload, errorCode: "FAN_DATA_ID_INVALID" }, { applied: 0 });
  }
  const suppliedObservation = !nestedId || nestedId === target.targetUserId ? nested : {};
  const fieldIssues = sanitizeFieldIssues(suppliedObservation.fieldIssues);
  const foreign = foreignCurrency(payload.target, suppliedObservation, suppliedObservation.relationship);
  if (foreign && (payload.target?.subscribePriceCents != null || payload.target?.subscribePrice != null ||
      payload.target?.subscriptionPrice != null || payload.target?.price != null || suppliedObservation.relationship?.subscribePriceCents != null)) {
    fieldIssues.push({field:"subscribePriceCents",code:"UNSUPPORTED_CURRENCY",...foreign});
  }
  const rejectPrice = fieldIssues.some(issue => issue.field === "subscribePriceCents");
  if (rejectPrice) target.subscribePriceCents = null;
  const identityFacts = Object.keys(object(suppliedObservation.identity)).length
    ? object(suppliedObservation.identity)
    : { username: target.username, platformDisplayName: target.displayName, avatarUrl: target.avatarUrl };
  const suppliedRelationship = { ...object(suppliedObservation.relationship) };
  if (rejectPrice) delete suppliedRelationship.subscribePriceCents;
  const relationshipFacts = Object.keys(suppliedRelationship).length ? suppliedRelationship : {
    ...(target.creatorFollowing !== null && target.creatorFollowing !== undefined ? { creatorFollowsFan: target.creatorFollowing } : {}),
    ...(target.subscribePriceCents !== null && target.subscribePriceCents !== undefined ? { subscribePriceCents: target.subscribePriceCents } : {}),
  };
  const valueFacts = object(suppliedObservation.value);
  // Source and chronology are re-owned by the server job envelope. The producer
  // payload contributes facts only.
  const canonicalItem = {
    onlyFansUserId: target.targetUserId,
    fieldIssues: sanitizeFieldIssues(fieldIssues),
    ...foreignCurrency(payload.target, suppliedObservation),
    ...(Object.keys(identityFacts).length ? { identity: { ...identityFacts, source: "USER_PROFILE", observedAt } } : {}),
    ...(Object.keys(relationshipFacts).length ? { relationship: { ...relationshipFacts, source: "USER_PROFILE", observedAt } } : {}),
    ...(Object.keys(valueFacts).length ? { value: { ...valueFacts, source: "USER_PROFILE", observedAt } } : {}),
  };

  // Direct calls finish the candidate phase before FanData projection. When
  // composed into a job commit, its SFS scope precedes both projections.
  const candidateResult = await withCreatorLock(db,job.agencyId,job.creatorId,scopedTx => withDbAdvisoryXactLock({
    db:scopedTx,
    key: `p14:sfs-target:${job.agencyId}:${job.creatorId}:${target.targetUserId}`,
    options: { timeout: 30_000 },
    work: async (tx) => {
      // targetUserId is the stable opaque SFS identity. Username is mutable profile
      // data and must never select another target's historical workflow state.
      let existing = await tx.sfsTargetCandidate.findFirst({
        where: { creatorId: job.creatorId, targetUserId: target.targetUserId },
      });
      if (!existing) {
        // One-way adoption for unresolved pre-cutover rows only. A recycled
        // username that already belongs to another non-null targetUserId is never
        // merged into this identity.
        existing = await tx.sfsTargetCandidate.findFirst({
          where: { creatorId: job.creatorId, username: target.username, targetUserId: null },
        });
      }

      const currentObservedAt = dateOrNull(existing?.discoveryObservedAt);
      const currentSourceJobId = clean(existing?.discoverySourceJobId, 180) || "";
      if (currentObservedAt) {
        const delta = observedAt.getTime() - currentObservedAt.getTime();
        const sameAuthority = delta === 0 && currentSourceJobId === sourceJobId;
        const tieWins = delta === 0 && sourceJobId.localeCompare(currentSourceJobId) > 0;
        if (delta < 0 || (delta === 0 && !sameAuthority && !tieWins)) {
          return {
            applied: 0,
            stale: true,
            sideEffect: "STALE_NOOP",
            candidateId: existing?.id || null,
            observedAt: observedAt.toISOString(),
            currentObservedAt: currentObservedAt.toISOString(),
          };
        }
      }

      const usedForever = existing?.usedForever === true;
      const data = {
        usedForever, targetUserId: target.targetUserId, username: target.username, displayName: target.displayName ?? existing?.displayName ?? null, avatarUrl: target.avatarUrl ?? existing?.avatarUrl ?? null,
        subscribePriceCents: target.subscribePriceCents, isWantComments: target.isWantComments,
        creatorFollowing: target.creatorFollowing, sourcePostIds: target.sourcePostIds, lastSeenAt: observedAt,
        discoveryObservedAt: observedAt, discoverySourceJobId: sourceJobId,
        ...(usedForever ? {} : { state: existing?.state === "STALE" ? "CANDIDATE" : existing?.state || "CANDIDATE" }),
        metadata: {
          ...object(existing?.metadata), discoveryJobId: sourceJobId, profileHash: payload.profileHash || null,
          producerObservedAt: producerObservedAt?.toISOString() || null, observationTimeBasis,
        },
      };
      const row = existing
        ? await tx.sfsTargetCandidate.update({ where: { id: existing.id }, data })
        : await tx.sfsTargetCandidate.create({ data: {
          agencyId: job.agencyId, creatorId: job.creatorId, ...data,
          state: usedForever ? "COMPLETED" : "CANDIDATE", phase: usedForever ? "DONE" : "DISCOVERY", eligibilityReason: usedForever ? "used_forever" : null, discoveredAt: observedAt,
        } });
      return { applied: 1, candidateId: row.id, observedAt: observedAt.toISOString(), targetUserId: target.targetUserId };
    },
  }));

  if (candidateResult.applied !== 1) return discoveryCoverage.acceptProfile(db, job, payload, candidateResult);
  const fanProjection = await projectFanObservations(db, {
    agencyId: job.agencyId,
    creatorId: job.creatorId,
    sourceDeviceId: clean(deviceId, 180),
    sourceJobId,
    items: [canonicalItem],
    allowedSources: ["USER_PROFILE"],
    observedAtPolicy: "TRUSTED_INPUT",
    receivedAt: observedAt,
  });
  return discoveryCoverage.acceptProfile(db, job, payload, { ...candidateResult, fanProjection });
}

async function applySfsDiscoveryCompletion({ job, result, db = prisma }) {
  if (!job?.creatorId || !job?.agencyId) throw new Error("SFS discovery job is missing creator scope");
  const payload = object(result);
  const discoveryOutcome = await discoveryCoverage.finish(db, job, payload);
  if (discoveryOutcome.status === "FAILED") return { type: "sfs_discovery", discoveryOutcome };
  const control = await getAutomationControlSnapshot({ agencyId: job.agencyId, creatorId: job.creatorId, db });
  const settings = normalizeSfsSettings(control.modules.sfs.settings);
  const planned = settings.automatic
    ? await planSfsTargets({ agencyId: job.agencyId, creatorId: job.creatorId, source: "discovery_complete", priority: 70, db }).catch((error) => attachSchedulerFailureCause({ ok: false, reason: error?.code || error?.message }, error))
    : { ok: true, created: 0, reason: "automatic_disabled" };
  return { type: "sfs_discovery", discovered: discoveryOutcome.coverage.total, resolved: discoveryOutcome.coverage.confirmed, planned, discoveryOutcome };
}

async function recordSfsJobFailure({ job, error, terminal = true, db = prisma }) {
  if (!job?.creatorId || !job?.agencyId) return null;
  if (job.jobKey === SFS_TARGET_SCAN_JOB_KEY) {
    const params = object(job.params);
    const candidateId = clean(params.candidateId, 160);
    const candidateGeneration = int(params.candidateGeneration, -1);
    if (candidateId && candidateGeneration >= 0) {
      const updated = await db.sfsTargetCandidate.updateMany({
        where: {
          id: candidateId, agencyId: job.agencyId, creatorId: job.creatorId,
          generation: candidateGeneration, scanJobId: job.id, phase: "SCAN", completedAt: null, state: { not: "COMPLETED" },
        },
        data: { state: terminal ? "RECOVERY_REQUIRED" : "SCAN_RETRY", phase: "SCAN", latestError: clean(error, 1000) },
      });
      if (!updated.count) return { recorded: false, stale: true, sideEffect: "STALE_NOOP" };
    }
  }
  return { recorded: true };
}

async function loadTemplates({ agencyId, creatorId, db = prisma }) {
  const fields = require("./automation-settings-contract").AUTOMATION_RULES.sfsTemplate;
  // Historical rows retain their previous execution bounds without being rewritten.
  const existing = (field, value) => Math.max(field.min, Math.min(field.max, int(value, field.default)));
  const tasks = await db.automationTask.findMany({
    where: { agencyId, creatorId, type: "sfs_comment", enabled: true, status: "active", deletedAt: null },
    orderBy: [{ updatedAt: "desc" }, { createdAt: "asc" }], take: 200,
  });
  return tasks.map((task) => {
    const config = object(task.config); const rules = object(task.rules);
    const text = config.commentText ?? config.messageText;
    return {
      revision: require("./automation-withdrawal-service").templateRevision(task),
      id: task.id, text: typeof text === "string" && text.length <= fields.message.max && text.trim() ? text : null,
      weight: existing(fields.weight, rules.weight),
      dailyUseLimit: existing(fields.dailyUseLimit, rules.dailyUseLimit),
      forbidSameTemplateBackToBack: sequence.forbidRepeat(rules),
    };
  }).filter((row) => row.text);
}

function pickTemplate(templates, lastTemplateId = null) {
  const rows = templates.filter((row) => sequence.canFollow(row, lastTemplateId));
  const total = rows.reduce((sum, row) => sum + row.weight, 0);
  if (!total) return rows[0] || null;
  let draw = crypto.randomInt(0, total);
  for (const row of rows) { draw -= row.weight; if (draw < 0) return row; }
  return rows[rows.length - 1] || null;
}

async function planSfsTargets({ agencyId, creatorId, userId = null, candidateId = null, source = "manual", priority = 70, limit = 20, db = prisma, scheduleFanRefresh = (args) => scheduleFanDataPointRefresh({ ...args, db }) }) {
  const result = await withCreatorLock(db, agencyId, creatorId, async (tx) => {
    await requireCreator(agencyId, creatorId, tx);
    const control = await assertAutomationEnabled({ agencyId, creatorId, moduleKey: SFS_MODULE_KEY, db: tx });
    const settings = normalizeSfsSettings(control.modules.sfs.settings);
    if (!settings.huntingEnabled) return { ok: false, created: 0, reason: "hunting_disabled" };
    const quota = await readDailyQuota({ db: tx, agencyId, creatorId,
      quotaKind: "SFS_FOLLOW", limit: settings.dailyLimit });
    let remaining = quota.planningRemaining;
    if (!remaining) return { ok: true, created: 0, reason: "daily_limit", dailyLimit: settings.dailyLimit, refreshFanIds: [], refreshFields: [] };
    const take = Math.min(500, Math.max(1, Number(limit) || 20) * 5);
    const candidates = candidateId
      ? await tx.sfsTargetCandidate.findMany({ where: { agencyId, creatorId, id: candidateId }, take: 1 })
      : await readFanConsumerPage({ db: tx, agencyId, creatorId, runId: "sfs:current-targets:v1", consumerKey: "sfs:planning", limit: take,
        keyOf: (row) => row.targetUserId,
        findPage: ({ afterKey, take: pageSize }) => tx.sfsTargetCandidate.findMany({
          where: { agencyId, creatorId, targetUserId: { not: null, ...(afterKey ? { gt: afterKey } : {}) } },
          orderBy: { targetUserId: "asc" }, take: pageSize,
        }),
      });
    const currentByFan = await readFanCurrentMap(tx, {
      agencyId,
      creatorId,
      fanIds: candidates.map((candidate) => candidate.targetUserId).filter(Boolean),
    });
    const episodeBlocks = await readSfsEpisodeBlocks(tx, { agencyId, creatorId, candidates });
    const created = []; const skipped = []; const refreshPlan = require("./fan-refresh-targets").newRefreshPlan();
    const now = new Date(quota.serverNow);
    for (const candidate of candidates) {
      if (!remaining) break;
      const episode = episodeBlocks.get(candidate.id);
      if (episode?.reason) {
        skipped.push({ id: candidate.id, reason: "active_delivery", episodeBlockReason: episode.reason });
        continue;
      }
      const current = currentByFan.get(String(candidate.targetUserId || "")) || null;
      const eligibility = evaluateSfsFollowCurrent(candidate, current, settings, now, {}, { planningEpisodeTerminal: episode?.terminal === true });
      const reason = eligibility.code;
      if (!eligibility.eligible) {
        if (eligibility.refreshRequired === true && candidate.targetUserId) {
          refreshPlan.add(candidate.targetUserId, eligibility.refreshFields, candidate);
        }
        if (reason === "already_following") {
          await tx.sfsTargetCandidate.update({ where: { id: candidate.id }, data: {
            creatorFollowing: true, state: "SKIPPED", phase: "DONE", eligibilityReason: "already_following", latestError: null,
          } });
        } else if (["paid_target", "comments_disabled"].includes(reason)) {
          // Current ineligibility is not historical consumption. The same opaque
          // target may become eligible later (price/comments policy can change),
          // so oneTargetForever is reserved for a completed owned SFS cycle.
          await tx.sfsTargetCandidate.update({ where: { id: candidate.id }, data: {
            usedForever: false, state: "SKIPPED", phase: "DONE", eligibilityReason: reason,
            completedAt: null, latestError: null,
          } });
        } else if (!["blocked", "ignored", "active_delivery", "cooldown", "used_forever"].includes(reason)) {
          await tx.sfsTargetCandidate.update({ where: { id: candidate.id }, data: { eligibilityReason: reason } });
        }
        skipped.push({ id: candidate.id, reason, refreshRequired: eligibility.refreshRequired === true, refreshFields: eligibility.refreshFields || [] }); continue;
      }
      if (!candidate.targetUserId) { skipped.push({ id: candidate.id, reason: "invalid_target" }); continue; }
      const generation = candidate.generation + 1;
      const idempotencyKey = `${sfsTargetGenerationKey(creatorId, candidate.targetUserId, generation)}:follow`;
      const pacing = {};
      const notBefore = await nextAutomationWriteSlot({
        agencyId, creatorId, actionType: SFS_FOLLOW_TARGET_ACTION_TYPE, pacing, now,
        workspaceSettings: control.workspace.settings, actionSettings: settings, db: tx,
      });
      let delivery;
      try {
        delivery = await tx.automationDelivery.create({ data: {
          agencyId, creatorId, originKind: "AUTOMATION", moduleKey: SFS_MODULE_KEY, actionType: SFS_FOLLOW_TARGET_ACTION_TYPE,
          targetId: candidate.targetUserId, fanId: candidate.targetUserId, idempotencyKey, generation, priority,
          payload: { pacing, candidateId: candidate.id, sfsActionOrdinal: 0, username: candidate.username, source, requestedByUserId: userId, originalFollowing: eligibility.current?.relationship?.creatorFollowsFan === true },
          status: "QUEUED", scheduledAt: now, notBefore, maxAttempts: settings.maxAttempts, createdByUserId: userId,
        } });
      } catch (error) {
        if (error?.code !== "P2002") throw error;
        delivery = assertAutomationDeliveryAdoption(await tx.automationDelivery.findUnique({ where: { idempotencyKey } }), { agencyId, creatorId, moduleKey: SFS_MODULE_KEY, actionType: SFS_FOLLOW_TARGET_ACTION_TYPE });
      }
      await tx.sfsTargetCandidate.update({ where: { id: candidate.id }, data: {
        generation, state: "QUEUED", phase: "FOLLOW", eligibilityReason: null, completedAt: null,
        latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: delivery.status, latestError: null,
      } });
      created.push({ candidateId: candidate.id, deliveryId: delivery.id, notBefore }); remaining -= 1;
    }
    return { ok: true, created: created.length, items: created, skipped, dailyLimit: settings.dailyLimit, remaining, ...refreshPlan.result() };
  });
  if (!result?.refreshFanIds?.length) return { ...result, fanRefresh: { requested: false, fanIds: [] } };
  const fanRefresh = await scheduleSfsCurrentRefresh({
    agencyId, creatorId, fanIds: result.refreshFanIds, refreshFields: result.refreshFields,
    refreshTargets: result.refreshTargets,
    reason: "sfs_planning_current_refresh_required", priority: Math.max(90, Number(priority) || 70), scheduleFanRefresh,
  });
  return { ...result, fanRefresh };
}

async function scheduleTargetScan({ delivery, candidate, settings, now, db }) {
  const delay = randomBetween(settings.followToScanMinMs, settings.followToScanMaxMs);
  const nextRunAt = new Date(now.getTime() + delay);
  const idempotencyKey = `sfs_target_scan:${delivery.creatorId}:${candidate.id}:${delivery.generation}`;
  const params = {
    candidateId: candidate.id, candidateGeneration: delivery.generation, targetUserId: candidate.targetUserId, username: candidate.username,
    maxPinnedPosts: settings.maxPinnedPosts, commentsPageLimit: settings.commentsPageLimit,
    commentsMaxPages: settings.commentsMaxPages, commentLikesPerPost: settings.commentLikesPerPost,
    commentLikesEnabled: settings.commentLikesEnabled, commentsEnabled: settings.commentsEnabled,
  };
  const planned = await createPlannedJobIfAbsent({
    db,
    jobKey: SFS_TARGET_SCAN_JOB_KEY,
    scope: "creator",
    agencyId: delivery.agencyId,
    creatorId: delivery.creatorId,
    idempotencyKey,
    params,
    priority: 85,
    scheduledAt: now,
    nextRunAt,
  });
  return planned.job;
}

async function createSafetyUnfollow({ delivery, candidate, settings, now, db, effectOwnership }) {
  if (effectOwnership !== "OWNED" || !delivery?.id || !delivery?.writeCommitAt) {
    throw Object.assign(new Error("SFS cleanup requires server-owned follow effect proof"), { code: "sfs_cleanup_effect_unowned" });
  }
  const idempotencyKey = sfsUnfollowKey(delivery.creatorId, candidate.targetUserId, delivery.generation);
  const notBefore = new Date(now.getTime() + settings.safetyUnfollowMs);
  let cleanup;
  try {
    cleanup = await db.automationDelivery.create({ data: {
      agencyId: delivery.agencyId, creatorId: delivery.creatorId, originKind: "AUTOMATION", moduleKey: SFS_MODULE_KEY,
      actionType: SFS_UNFOLLOW_TARGET_ACTION_TYPE, targetId: candidate.targetUserId, fanId: candidate.targetUserId,
      idempotencyKey, generation: delivery.generation, priority: 120,
      payload: {
        candidateId: candidate.id, sfsActionOrdinal: 2147483647, safetyCleanup: true, originalFollowing: false,
        effectOwnership: "OWNED", followDeliveryId: delivery.id, followGeneration: delivery.generation,
      },
      status: "QUEUED", scheduledAt: now, notBefore, maxAttempts: 20,
    } });
  } catch (error) {
    if (error?.code !== "P2002") throw error;
    cleanup = assertAutomationDeliveryAdoption(await db.automationDelivery.findUnique({ where: { idempotencyKey } }), { agencyId: delivery.agencyId, creatorId: delivery.creatorId, moduleKey: SFS_MODULE_KEY, actionType: SFS_UNFOLLOW_TARGET_ACTION_TYPE });
  }
  return cleanup;
}

async function applySfsTargetScanCompletion({ job, result, db = prisma }) {
  if (!job?.creatorId || !job?.agencyId) throw new Error("SFS target scan job is missing creator scope");
  const params = object(job.params);
  const payload = object(result);
  const candidateId = clean(params.candidateId, 160);
  const candidateGeneration = int(params.candidateGeneration, -1);
  if (!candidateId || candidateGeneration < 0) {
    return { type: "sfs_target_scan", applied: false, stale: true, reason: "scan_authority_missing", sideEffect: "STALE_NOOP" };
  }

  return withCreatorLock(db,job.agencyId,job.creatorId,async (tx) => {
    if (typeof tx.$queryRawUnsafe === "function") {
      await tx.$queryRawUnsafe('SELECT "id" FROM "SfsTargetCandidate" WHERE "id" = $1 AND "agencyId"=$2 AND "creatorId"=$3 FOR UPDATE', candidateId, job.agencyId, job.creatorId);
    }
    const candidate = await tx.sfsTargetCandidate.findFirst({
      where: {
        id: candidateId, agencyId: job.agencyId, creatorId: job.creatorId,
        generation: candidateGeneration, scanJobId: job.id, phase: "SCAN", completedAt: null, state: { not: "COMPLETED" },
      },
    });
    if (!candidate) {
      return { type: "sfs_target_scan", applied: false, stale: true, reason: "scan_authority_lost", sideEffect: "STALE_NOOP" };
    }

    const control = await getAutomationControlSnapshot({ agencyId: job.agencyId, creatorId: job.creatorId, db: tx });
    const settings = normalizeSfsSettings(control.modules.sfs.settings);
    const templates = await loadTemplates({ agencyId: job.agencyId, creatorId: job.creatorId, db: tx });
    const { sourceRevision } = require("./automation-withdrawal-service");
    const posts = Array.isArray(payload.posts) ? payload.posts : [];
    let commentCount = 0;
    let likeCount = 0;
    let { lastTemplateId } = await sequence.readHistory(tx, candidate);
    const [likeQuota, ...templateQuotas] = await readDailyQuotaBatch({ db: tx,
      agencyId: job.agencyId, creatorId: job.creatorId, specs: [
        { quotaKind: "SFS_COMMENT_LIKE", limit: settings.commentLikesDailyCap,
          unlimited: settings.commentLikesDailyCap === 0 },
        ...templates.map(template => ({ quotaKind: "SFS_COMMENT_TEMPLATE", quotaKey: template.id, limit: template.dailyUseLimit })),
      ] });
    const quotaByTemplate = new Map(templateQuotas.map(quota => [quota.key, quota]));
    let remainingLikeCapacity = likeQuota.unlimited ? Number.POSITIVE_INFINITY : likeQuota.planningRemaining;
    const templateUses = new Map();
    async function templateUsageToday(templateId) {
      if (templateUses.has(templateId)) return templateUses.get(templateId);
      const quota = quotaByTemplate.get(templateId);
      const count = quota.used + quota.pending;
      templateUses.set(templateId, count);
      return count;
    }

    const now = new Date(likeQuota.serverNow);
    const timeline = await createAutomationWriteTimeline({
      agencyId: job.agencyId, creatorId: job.creatorId, actionType: SFS_COMMENT_POST_ACTION_TYPE,
      workspaceSettings: control.workspace.settings, actionSettings: settings, now, db: tx,
    });
    let cursor = now;
    let actionOrdinal = 0;
    for (const rawPost of posts.slice(0, settings.maxPinnedPosts)) {
      const post = object(rawPost);
      const postId = clean(post.postId, 160);
      if (!postId) continue;
      if (settings.commentsEnabled && post.ownComment !== true && templates.length) {
        const availableTemplates = [];
        for (const candidateTemplate of templates) {
          if (await templateUsageToday(candidateTemplate.id) < candidateTemplate.dailyUseLimit) availableTemplates.push(candidateTemplate);
        }
        const template = pickTemplate(availableTemplates, lastTemplateId);
        if (template) {
          const idempotencyKey = sfsCommentKey(job.creatorId, candidate.targetUserId, postId, candidateGeneration);
          const pacing = {};
          const notBefore = timeline.next({ pacing, after: cursor });
          try {
            await tx.automationDelivery.create({ data: {
              agencyId: job.agencyId, creatorId: job.creatorId, originKind: "AUTOMATION", moduleKey: SFS_MODULE_KEY,
              actionType: SFS_COMMENT_POST_ACTION_TYPE, targetId: postId, fanId: candidate.targetUserId,
              idempotencyKey, generation: candidateGeneration, priority: 75,
              payload: { pacing, candidateId: candidate.id, sfsActionOrdinal: ++actionOrdinal, targetUserId: candidate.targetUserId, postId, templateId: template.id, text: template.text,
                sourceRevision: sourceRevision(control.modules.sfs, "comments"), templateRevision: template.revision },
              status: "QUEUED", scheduledAt: now, notBefore, maxAttempts: settings.maxAttempts,
            } });
            cursor = notBefore;
            timeline.reserve(notBefore);
            commentCount += 1;
            lastTemplateId = template.id;
            templateUses.set(template.id, (templateUses.get(template.id) || 0) + 1);
          } catch (error) {
            if (error?.code !== "P2002") throw error;
          }
        }
      }
      if (settings.commentLikesEnabled && remainingLikeCapacity > 0) {
        const perPostLimit = Math.min(settings.commentLikesPerPost, Number.isFinite(remainingLikeCapacity) ? remainingLikeCapacity : settings.commentLikesPerPost);
        for (const rawComment of (Array.isArray(post.eligibleComments) ? post.eligibleComments : []).slice(0, perPostLimit)) {
          const comment = object(rawComment);
          const commentId = clean(comment.commentId, 160);
          if (!commentId) continue;
          const idempotencyKey = sfsCommentLikeKey(job.creatorId, candidate.targetUserId, commentId, candidateGeneration);
          const pacing = {};
          const notBefore = timeline.next({ pacing, after: cursor });
          try {
            await tx.automationDelivery.create({ data: {
              agencyId: job.agencyId, creatorId: job.creatorId, originKind: "AUTOMATION", moduleKey: SFS_MODULE_KEY,
              actionType: SFS_LIKE_COMMENT_ACTION_TYPE, targetId: commentId, fanId: candidate.targetUserId,
              idempotencyKey, generation: candidateGeneration, priority: 65,
              payload: { pacing, candidateId: candidate.id, sfsActionOrdinal: ++actionOrdinal, targetUserId: candidate.targetUserId, postId, commentId, authorId: clean(comment.authorId, 160),
                sourceRevision: sourceRevision(control.modules.sfs, "comment_likes") },
              status: "QUEUED", scheduledAt: now, notBefore, maxAttempts: settings.maxAttempts,
            } });
            cursor = notBefore;
            timeline.reserve(notBefore);
            likeCount += 1;
            if (Number.isFinite(remainingLikeCapacity)) remainingLikeCapacity -= 1;
          } catch (error) {
            if (error?.code !== "P2002") throw error;
          }
        }
      }
    }

    const positive = commentCount > 0 || likeCount > 0 || posts.some((post) => object(post).ownComment === true);
    // Once the scan has completed, the displayed window applies even when
    // no action was scheduled. An uncompleted scan still has its safety job.
    const cleanupDelay = randomBetween(settings.unfollowMinMinutes * 60_000, settings.unfollowMaxMinutes * 60_000);
    const cleanupPacing = {};
    const unfollowAt = timeline.next({
      pacing: cleanupPacing, after: cursor, minAt: new Date(+cursor + cleanupDelay),
    });
    if (candidate.safetyUnfollowDeliveryId) await tx.automationDelivery.updateMany({
      where: { id: candidate.safetyUnfollowDeliveryId, status: { in: ["QUEUED", "RETRY_SCHEDULED", "PAUSED"] } },
      data: {
        notBefore: unfollowAt, status: "QUEUED", failureCode: null, lastError: null,
        payload: {
          pacing: cleanupPacing, candidateId: candidate.id, sfsActionOrdinal: 2147483647, safetyCleanup: true, originalFollowing: false, plannedAfterScan: true,
          ...(object(candidate.metadata).followEffectOwnership === "OWNED" ? {
            effectOwnership: "OWNED",
            followDeliveryId: clean(object(candidate.metadata).followEffectDeliveryId, 160),
            followGeneration: Number(object(candidate.metadata).followEffectGeneration) || candidateGeneration,
          } : {}),
        },
      },
    });
    await tx.sfsTargetCandidate.update({ where: { id: candidate.id }, data: {
      state: positive ? "ACTING" : "UNFOLLOW_DUE", phase: positive ? "ACTIONS" : "UNFOLLOW",
      commentsPlanned: commentCount, likesPlanned: likeCount, unfollowAt, latestError: null,
      metadata: { ...object(candidate.metadata), pinnedCount: posts.length, scanCompletedAt: now.toISOString(), positive },
    } });
    return { type: "sfs_target_scan", applied: true, commentsPlanned: commentCount, likesPlanned: likeCount, unfollowAt };
  }, { timeout: 30_000 });
}

async function validateSfsDelivery({ delivery, control, now = new Date(), db = prisma }) {
  if (!delivery || delivery.moduleKey !== SFS_MODULE_KEY) return { ok: false, terminal: true, code: "invalid_payload" };
  const candidateId = clean(object(delivery.payload).candidateId, 160);
  const candidate = candidateId ? await db.sfsTargetCandidate.findFirst({ where: { id: candidateId, agencyId: delivery.agencyId, creatorId: delivery.creatorId } }) : null;
  if (!candidate) return { ok: false, terminal: true, code: "invalid_target" };
  if (candidate.generation !== delivery.generation) return { ok: false, terminal: true, code: "stale_candidate" };
  if (isSfsCleanupDelivery(delivery)) {
    // A candidate flag is not proof of the result of another delivery.
    if (candidate.completedAt || candidate.state === "COMPLETED") return { ok: false, terminal: true, code: "cycle_completed" };
    const cleanupOwnership = await resolveSfsCleanupOwnership({ delivery, candidate, db });
    if (!cleanupOwnership.owned) {
      return { ok: false, terminal: true, code: "cleanup_effect_ownership_unproven", candidate, cleanupOwnership };
    }
    return { ok: true, candidate, cleanupOwnership };
  }
  if (!control?.effective?.sfsEnabled) return { ok: false, terminal: true, code: "module_disabled" };
  if (candidate.completedAt || candidate.state === "COMPLETED") return { ok: false, terminal: true, code: "cycle_completed" };
  if (candidate.blocked) return { ok: false, terminal: true, code: "blocked" };
  if (candidate.ignored) return { ok: false, terminal: true, code: "ignored" };
  const denied = await require("./automation-withdrawal-service").validateWithdrawal({ delivery, control, db });
  if (denied) return denied;
  if (delivery.actionType === SFS_COMMENT_POST_ACTION_TYPE) {
    const denied = await sequence.validateSequence({ db, candidate, delivery, now });
    if (denied) return denied;
  }
  if (delivery.notBefore && delivery.notBefore.getTime() > now.getTime()) return { ok: false, terminal: false, code: "not_before", retryAt: delivery.notBefore };
  if (delivery.actionType !== SFS_FOLLOW_TARGET_ACTION_TYPE) return { ok: true, candidate };

  const settings = normalizeSfsSettings(control.modules.sfs.settings);
  const currentByFan = await readFanCurrentMap(db, {
    agencyId: delivery.agencyId,
    creatorId: delivery.creatorId,
    fanIds: [candidate.targetUserId || delivery.targetId || delivery.fanId].filter(Boolean),
  });
  const current = currentByFan.get(String(candidate.targetUserId || delivery.targetId || delivery.fanId || "")) || null;
  const eligibility = evaluateSfsFollowCurrent(candidate, current, settings, now, {}, { activeFollowDeliveryId: delivery.id });
  if (!eligibility.eligible) {
    if (eligibility.code === "already_following") {
      return { ok: false, terminal: true, code: "already_followed", candidate, current };
    }
    if (eligibility.refreshRequired === true) {
      return {
        ok: false, terminal: false, code: eligibility.code || "sfs_fan_current_unknown",
        retryAt: new Date(now.getTime() + 30_000), candidate, current,
        refreshRequired: true,
        refreshFanIds: candidate.targetUserId ? [String(candidate.targetUserId)] : [],
        refreshFields: eligibility.refreshFields || [],
        freshnessClass: eligibility.freshnessClass || null,
      };
    }
    return { ok: false, terminal: true, code: eligibility.code || "sfs_target_ineligible", candidate, current };
  }
  return {
    ok: true,
    candidate,
    current,
    fanCurrentFence: buildFanCurrentFieldFence(current, eligibility.requiredFields || []),
  };
}

async function finalizeSfsSuccess({ delivery, outcomeCode, result = {}, db = prisma, now = new Date() }) {
  if (!delivery || delivery.moduleKey !== SFS_MODULE_KEY) return null;
  const candidateId = clean(object(delivery.payload).candidateId, 160);
  const authority = candidateId ? await readSfsProjectionAuthority(db, delivery, { includeCompleted: isSfsCleanupDelivery(delivery) }) : null;
  await sequence.recordComment({ db, delivery, authority, outcomeCode });
  if (!authority) return null;
  const { candidate } = authority;
  if (delivery.actionType === SFS_FOLLOW_TARGET_ACTION_TYPE) {
    const effectOwnership = classifySfsFollowEffectOwnership({ outcomeCode, result, delivery });
    if (effectOwnership !== "OWNED") {
      const eligibilityReason = effectOwnership === "PREEXISTING" ? "already_following" : "follow_ownership_unproven";
      return db.sfsTargetCandidate.update({ where: authority.where, data: {
        state: "SKIPPED", phase: "DONE", creatorFollowing: true, eligibilityReason, usedForever: false, completedAt: null,
        latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: "SKIPPED", latestError: null,
        metadata: {
          ...authority.metadata, followOutcome: outcomeCode, followEffectOwnership: effectOwnership,
          followEffectDeliveryId: delivery.id, followEffectGeneration: delivery.generation, cleanupAuthorized: false,
          relationshipPreservedAt: now.toISOString(),
        },
      } });
    }
    const control = await getAutomationControlSnapshot({ agencyId: delivery.agencyId, creatorId: delivery.creatorId, db });
    const settings = normalizeSfsSettings(control.modules.sfs.settings);
    const scanJob = await scheduleTargetScan({ delivery, candidate, settings, now, db });
    const cleanup = await createSafetyUnfollow({ delivery, candidate, settings, now, db, effectOwnership });
    return db.sfsTargetCandidate.update({ where: authority.where, data: {
      state: "SCANNING", phase: "SCAN", creatorFollowing: true, scanJobId: scanJob.id,
      safetyUnfollowDeliveryId: cleanup.id, unfollowAt: cleanup.notBefore,
      latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: "COMPLETED", latestError: null,
      metadata: {
        ...authority.metadata, originalFollowing: false, followedAt: now.toISOString(), followOutcome: outcomeCode,
        followEffectOwnership: "OWNED", followEffectDeliveryId: delivery.id, followEffectGeneration: delivery.generation,
        cleanupAuthorized: true, cleanupAuthorizedAt: now.toISOString(), cleanupDeliveryId: cleanup.id,
      },
    } });
  }
  if (delivery.actionType === SFS_COMMENT_POST_ACTION_TYPE || delivery.actionType === SFS_LIKE_COMMENT_ACTION_TYPE) {
    return db.sfsTargetCandidate.update({ where: authority.where, data: {
      latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: "COMPLETED", latestError: null,
      metadata: { ...authority.metadata, lastActionAt: now.toISOString(), lastActionOutcome: outcomeCode },
    } });
  }
  if (delivery.actionType === SFS_UNFOLLOW_TARGET_ACTION_TYPE) {
    const cleanupOwnership = await resolveSfsCleanupOwnership({ delivery, candidate, db });
    if (!cleanupOwnership.owned) {
      return db.sfsTargetCandidate.update({ where: authority.where, data: {
        state: "RECOVERY_REQUIRED", phase: "UNFOLLOW", creatorFollowing: false, usedForever: false, completedAt: null, unfollowAt: null,
        latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: "COMPLETED", latestError: "cleanup_effect_ownership_unproven_after_write",
        metadata: {
          ...authority.metadata, unfollowedAt: now.toISOString(), unfollowOutcome: outcomeCode, result: object(result),
          cleanupEffectOwnership: cleanupOwnership.kind, cleanupOwnershipIncidentAt: now.toISOString(),
        },
      } });
    }
    if(!require('./sfs-cleanup-contract').SETTLED_CODES.includes(String(outcomeCode||'').toLowerCase())) {
      return db.sfsTargetCandidate.update({where:authority.where,data:{state:'RECOVERY_REQUIRED',phase:'UNFOLLOW',completedAt:null,
        latestDeliveryId:delivery.id,latestStatus:'COMPLETED',latestError:'cleanup_settlement_outcome_unproven',metadata:authority.metadata}});
    }

    return db.sfsTargetCandidate.update({ where: authority.where, data: {
      state: "COMPLETED", phase: "DONE", creatorFollowing: false, usedForever: true, completedAt: now, unfollowAt: null,
      latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: "COMPLETED", latestError: null,
      metadata: {
        ...authority.metadata, unfollowedAt: now.toISOString(), unfollowOutcome: outcomeCode, result: object(result),
        cleanupEffectOwnership: cleanupOwnership.kind, cleanupFollowDeliveryId: cleanupOwnership.followDeliveryId,
      },
    } });
  }
  return null;
}

async function finalizeSfsFailure({ delivery, failureCode, retryable, db = prisma }) {
  if (!delivery || delivery.moduleKey !== SFS_MODULE_KEY) return null;
  const candidateId = clean(object(delivery.payload).candidateId, 160); if (!candidateId) return null;
  const authority = await readSfsProjectionAuthority(db, delivery);
  if (!authority) return null;
  const cleanup = isSfsCleanupDelivery(delivery);
  return db.sfsTargetCandidate.updateMany({ where: authority.where, data: {
    state: cleanup && !retryable && failureCode !== "FOLLOW_RELATIONSHIP_RECOVERY_EXHAUSTED" ? "RECOVERY_REQUIRED" : retryable ? "RETRY_SCHEDULED" : "FAILED",
    phase: cleanup ? "UNFOLLOW" : delivery.actionType === SFS_FOLLOW_TARGET_ACTION_TYPE ? "FOLLOW" : "ACTIONS",
    latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: retryable ? "RETRY_SCHEDULED" : "FAILED", latestError: failureCode, metadata: authority.metadata,
  } });
}
async function finalizeSfsTerminal({ delivery, status, failureCode, db = prisma, now = new Date() }) {
  if (!delivery || delivery.moduleKey !== SFS_MODULE_KEY) return null;
  const candidateId = clean(object(delivery.payload).candidateId, 160); if (!candidateId) return null;
  const authority = await readSfsProjectionAuthority(db, delivery);
  if (!authority) return null;
  if (delivery.actionType === SFS_FOLLOW_TARGET_ACTION_TYPE && status === "SKIPPED" && ["already_followed", "followed_recovered"].includes(failureCode)) {
    const effectOwnership = failureCode === "already_followed" ? "PREEXISTING" : "AMBIGUOUS_UNOWNED";
    return db.sfsTargetCandidate.updateMany({ where: authority.where, data: {
      state: "SKIPPED", phase: "DONE", creatorFollowing: true, usedForever: false, completedAt: null,
      eligibilityReason: failureCode === "already_followed" ? "already_following" : "follow_ownership_unproven",
      latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: "SKIPPED", latestError: null,
      metadata: {
        ...authority.metadata, followOutcome: failureCode, followEffectOwnership: effectOwnership, followEffectDeliveryId: delivery.id,
        followEffectGeneration: delivery.generation, cleanupAuthorized: false, relationshipPreservedAt: now.toISOString(),
      },
    } });
  }
  return db.sfsTargetCandidate.updateMany({ where: authority.where, data: {
    state: isSfsCleanupDelivery(delivery) && delivery.result?.relationshipRecovery?.phase !== "EXHAUSTED"
      ? "RECOVERY_REQUIRED" : status,
    latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: status, latestError: failureCode, metadata: authority.metadata,
  } });
}
async function prepareSfsRetry({ delivery, db = prisma }) {
  if (!delivery || delivery.moduleKey !== SFS_MODULE_KEY) return null;
  const candidateId = clean(object(delivery.payload).candidateId, 160); if (!candidateId) return null;
  const authority = await readSfsProjectionAuthority(db, delivery);
  if (!authority) return null;
  return db.sfsTargetCandidate.updateMany({ where: authority.where, data: {
    state: isSfsCleanupDelivery(delivery) ? "UNFOLLOW_DUE" : "QUEUED", latestDeliveryId: delivery.id,
    latestActionType: delivery.actionType, latestStatus: "QUEUED", latestError: null, metadata: authority.metadata,
  } });
}

async function listSfs({ agencyId, creatorId, search = "", state = null, offset = 0, limit = 100, db = prisma }) {
  await requireCreator(agencyId, creatorId, db);
  const control = await getAutomationControlSnapshot({ agencyId, creatorId, db });
  const settings = normalizeSfsSettings(control.modules.sfs.settings);
  const take = Math.max(1, Math.min(500, Number(limit) || 100)); const skip = Math.max(0, Number(offset) || 0); const q = require("./automation-search").automationSearch(search);
  const where = { agencyId, creatorId, ...(state ? { state } : {}), ...(q ? { OR: [
    { username: { contains: q, mode: "insensitive" } }, { displayName: { contains: q, mode: "insensitive" } }, { targetUserId: { contains: q, mode: "insensitive" } },
  ] } : {}) };
  const templates = await loadTemplates({ agencyId, creatorId, db });
  const [followQuota, commentLikesQuota, ...templateQuotas] = await readDailyQuotaBatch({ db, agencyId, creatorId,
    specs: [
      { quotaKind: "SFS_FOLLOW", limit: settings.dailyLimit },
      { quotaKind: "SFS_COMMENT_LIKE", limit: settings.commentLikesDailyCap, unlimited: settings.commentLikesDailyCap === 0 },
      ...templates.map(template => ({ quotaKind: "SFS_COMMENT_TEMPLATE", quotaKey: template.id, limit: template.dailyUseLimit })),
    ] });
  const quotas = { follow: followQuota, commentLikes: commentLikesQuota,
    templates: templateQuotas.map(quota => ({ templateId: quota.key, ...quota })) };
  // A zone switch may start the quota period after local midnight. Report the entire agency day.
  const dayRange = { gte: new Date(followQuota.windowStart || followQuota.periodStart), lt: new Date(followQuota.periodEnd) };
  const { monthStart: month, now } = await readAutomationDay({ db, agencyId });
  const moduleQueue = moduleQueueCounts(db, { agencyId, creatorId, moduleKey: SFS_MODULE_KEY }, now);
  const [items, count, ready, discovery, metricsRows] = await Promise.all([
    db.sfsTargetCandidate.findMany({ where, orderBy: [{ updatedAt: "desc" }, { discoveredAt: "desc" }], skip, take }),
    db.sfsTargetCandidate.count({ where }), sessionWriteWorkerCount({ agencyId, creatorId, db }),
    require("./automation-screen-revision").discoveryJob(db, agencyId, creatorId, "sfs_discover"),
    Promise.all([
      db.sfsTargetCandidate.count({ where: { agencyId, creatorId } }),
      db.sfsTargetCandidate.count({ where: { agencyId, creatorId, usedForever: true } }),
      db.sfsTargetCandidate.count({ where: { agencyId, creatorId, state: "RECOVERY_REQUIRED" } }),
      moduleQueue("QUEUED"),
      moduleQueue("RUNNING"),
      db.automationDelivery.count({ where: { agencyId, creatorId, moduleKey: SFS_MODULE_KEY, originKind: "AUTOMATION", actionType: SFS_COMMENT_POST_ACTION_TYPE, status: "COMPLETED", finishedAt: dayRange } }),
      db.automationDelivery.count({ where: { agencyId, creatorId, moduleKey: SFS_MODULE_KEY, originKind: "AUTOMATION", actionType: SFS_LIKE_COMMENT_ACTION_TYPE, status: "COMPLETED", finishedAt: dayRange } }),
      db.automationDelivery.count({ where: { agencyId, creatorId, moduleKey: SFS_MODULE_KEY, originKind: "AUTOMATION", actionType: SFS_UNFOLLOW_TARGET_ACTION_TYPE, status: "COMPLETED", finishedAt: dayRange } }),
      db.automationDelivery.count({ where: { agencyId, creatorId, moduleKey: SFS_MODULE_KEY, originKind: "AUTOMATION", actionType: SFS_UNFOLLOW_TARGET_ACTION_TYPE, status: "COMPLETED", finishedAt: { gte: month } } }),
      db.automationDelivery.count({ where: { agencyId, creatorId, moduleKey: SFS_MODULE_KEY, originKind: "AUTOMATION", ...require("./automation-result-filters").knownFailureWhere() } }),
      moduleQueue("TOTAL"),
    ]),
  ]);
  const [candidates, used, recoveryRequired, queued, running, commentsToday, likesToday, targetsToday, targetsMonth, failed, queueTotal] = metricsRows;
  const currentByFan = await readFanCurrentMap(db, { agencyId, creatorId, fanIds: items.map((item) => item.targetUserId).filter(Boolean) });
  const episodeBlocks = await readSfsEpisodeBlocks(db, { agencyId, creatorId, candidates: items });
  const decisionRows = items.map((item) => {
    const current = currentByFan.get(String(item.targetUserId || "")) || null;
    const episode = episodeBlocks.get(item.id);
    const decision = evaluateSfsFollowCurrent(item, current, settings, now, {}, { planningEpisodeTerminal: episode?.terminal === true });
    const rel = current?.relationship || null;
    return {
      ...item,
      relationship: rel,
      creatorFollowing: rel?.creatorFollowsFan ?? null,
      subscribePriceCents: rel?.subscribePriceCents ?? null,
      episodeBlockReason: episode?.reason || null,
      currentEligibility: episode?.reason ? "active_delivery" : decision.code,
      eligible: !episode?.reason && decision.eligible === true,
      currentRefreshRequired: decision.refreshRequired === true,
      currentRefreshFields: decision.refreshFields || [],
    };
  });
  return {
    ok: true, creatorId, control, settings, quotas, worker: { ready: ready > 0, readyDevices: ready }, discovery,
    metrics: { candidates, used, recoveryRequired, queued, running, commentsToday, likesToday, targetsToday, targetsMonth, failed, queueTotal },
    discoveryRevision: require("./automation-screen-revision").discoveryScreen(creatorId, "sfs_discover", discovery).revision,
    items: await require("./automation-status-service").presentCandidateDeliveries(db,agencyId,creatorId,"sfs",decisionRows),
    count, offset: skip, nextOffset: skip + items.length, hasMore: skip + items.length < count,
  };
}

async function setSfsCandidateState({ agencyId, creatorId, candidateId, action, db = prisma }) {
  if (action === "run") return planSfsTargets({ agencyId, creatorId, candidateId, source: "candidate_run", priority: 100, limit: 1, db });
  if (action === "retry") {
    const candidate = await db.sfsTargetCandidate.findFirst({ where: { id: candidateId, agencyId, creatorId } });
    if (!candidate) throw Object.assign(new Error("SFS candidate not found"), { code: "candidate_not_found", status: 404 });
    const delivery = await db.automationDelivery.findFirst({ where: { id: candidate.latestDeliveryId || "__none__", agencyId } });
    if (!delivery) return planSfsTargets({ agencyId, creatorId, candidateId, source: "candidate_retry", priority: 100, limit: 1, db });
    return { ok: true, deliveryId: delivery.id, requiresQueueRetry: true };
  }

  return withCreatorLock(db,agencyId,creatorId,async (tx) => {
    const candidate = await tx.sfsTargetCandidate.findFirst({ where: { id: candidateId, agencyId, creatorId } });
    if (!candidate) throw Object.assign(new Error("SFS candidate not found"), { code: "candidate_not_found", status: 404 });
    const data = action === "ignore" ? { ignored: true, blocked: false, state: "IGNORED" }
      : action === "block" ? { blocked: true, ignored: false, state: "BLOCKED" }
        : action === "restore" ? { blocked: false, ignored: false, state: candidate.usedForever ? "COMPLETED" : "CANDIDATE", latestError: null }
          : null;
    if (!data) throw Object.assign(new Error("Unsupported SFS candidate action"), { code: "invalid_action", status: 400 });
    const updated = await tx.sfsTargetCandidate.update({ where: { id: candidate.id }, data });
    if (["ignore", "block"].includes(action)) {
      const deliveryWhere = {
        agencyId, creatorId, moduleKey: SFS_MODULE_KEY, fanId: candidate.targetUserId || "__none__",
        status: { in: PRECOMMIT_MUTABLE_STATUSES }, actionType: { not: SFS_UNFOLLOW_TARGET_ACTION_TYPE },
      };
      if (typeof tx.automationDelivery.findMany !== "function") {
        await tx.automationDelivery.updateMany({
          where: deliveryWhere,
          data: {
            status: "CANCELED", failureCode: action === "block" ? "blocked" : "ignored",
            lastError: `SFS candidate ${action}d`, finishedAt: new Date(),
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
              status: "CANCELED", failureCode: action === "block" ? "blocked" : "ignored",
              lastError: `SFS candidate ${action}d`, finishedAt: new Date(),
              claimedByDeviceId: null, claimedAt: null, claimUntil: null, leaseTokenHash: null, leaseRevision: { increment: 1 },
            },
          });
          if (changed.count && typeof tx.fanObservationReadLease?.deleteMany === "function") {
            await tx.fanObservationReadLease.deleteMany({ where: { deliveryId: row.id, leaseRevision: row.leaseRevision } });
          }
        }
      }
    }
    return { ok: true, item: updated };
  });
}

function resolveAutomaticSfsResult({ discovery, planning }) {
  const created = Boolean(discovery?.created || planning?.created);
  const failures = [discovery, planning].filter(decision => !decision || typeof decision.ok !== "boolean" || decision.ok === false);
  if (planning?.fanRefresh?.requested > 0 && planning.fanRefresh.durable !== true) {
    return inheritSchedulerFailureCauses({ ok: false, created, reason: "fan_refresh_debt_not_durable", discovery, planning }, [...failures, planning.fanRefresh]);
  }
  const failed = [discovery, planning].find((decision) => decision?.ok === false);
  if (failed) {
    return inheritSchedulerFailureCauses({ ok: false, created, reason: failed.reason || "sfs_substep_failed", discovery, planning }, failures);
  }
  return { ok: true, created, discovery, planning };
}

async function ensureAutomaticSfs({ agencyId, creatorId, source = "scheduler", db = prisma }) {
  const control = await getAutomationControlSnapshot({ agencyId, creatorId, db });
  const settings = normalizeSfsSettings(control.modules.sfs.settings);
  if (!control.effective.sfsEnabled || !settings.automatic) return { ok: true, created: false, reason: "automatic_disabled" };
  const discovery = await scheduleSfsDiscovery({ agencyId, creatorId, source, db }).catch((error) => attachSchedulerFailureCause({ ok: false, reason: error?.code || error?.message }, error));
  const planning = await planSfsTargets({ agencyId, creatorId, source, limit: settings.dailyLimit, db }).catch((error) => attachSchedulerFailureCause({ ok: false, reason: error?.code || error?.message }, error));
  return resolveAutomaticSfsResult({ discovery, planning });
}

module.exports = {
  SFS_MODULE_KEY, SFS_DISCOVERY_JOB_KEY, SFS_TARGET_SCAN_JOB_KEY,
  scheduleSfsDiscovery, applySfsDiscoveryChunk, applySfsDiscoveryCompletion, applySfsTargetScanCompletion,
  recordSfsJobFailure, planSfsTargets, validateSfsDelivery, finalizeSfsSuccess, finalizeSfsFailure,
  finalizeSfsTerminal, prepareSfsRetry, listSfs, setSfsCandidateState, ensureAutomaticSfs,
  RETRYABLE_FAILURES,
  _test: { resolveAutomaticSfsResult, scheduleSfsCurrentRefresh },
};
