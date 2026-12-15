"use strict";
const { moduleQueueCounts } = require("./automation-queue-metrics");
const { readAutomationDay } = require("./automation-daily-quota-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { discoveryPart, dispatchSummary } = require("./discovery-run");
const { likeDailyBalance, checkLikeDailyAdmission } = require("./likes-daily-admission");
const { freshLikeWhere } = require("./automation-result-filters");

const crypto = require("node:crypto");
const coverage = require("./discovery-coverage");
const { manualLikeDecision, likeProjectionWhere, likeSnapshotWhere } = require("./like-decision");
const { deliveryRequiresReconciliation, deliveryOutcomeSnapshotWhere } = require("./automation-outcome-contract");
const prisma = require("../prisma");
const { attachSchedulerFailureCause, inheritSchedulerFailureCauses } = require("./scheduler-failure-cause");
const { assertAutomationDeliveryAdoption } = require("./automation-delivery-adoption-guard");
const { nextAutomationWriteSlot } = require("./automation-pacing-service");
const { ensurePlannedJob, afterPlanningCommit } = require("./job-planning-repository");
const { readSubscriberConsumerPage, readFanConsumerPage } = require("./fan-consumer-cursor-service");
const { withDbAdvisoryXactLock } = require("./db-transaction-service");
const { runWithAutomationWriteCommitFence } = require("./automation-write-commit-fence-service");
const { readFanCurrentMap, evaluateLikesCurrent, likesRequiredFields, buildFanCurrentFieldFence } = require("./fan-current-consumer-service");
const { scheduleFanDataPointRefresh, scheduleDurableFanDataRefreshDebt } = require("./fan-data-authority-service");
const { PRECOMMIT_MUTABLE_STATUSES, ACTIVE_WRITE_WORKFLOW_STATUSES } = require("./automation-delivery-statuses");
const {
  getAutomationControlSnapshot,
  assertAutomationEnabled,
  normalizeLikesSettings,
  requireCreator,
} = require("./automation-control-service");

const {
  normalizeDiscoveredLikePost,
  likeDeliveryIdempotencyKey,
} = require("./likes-rules");
const {
  LIKES_MODULE_KEY,
  LIKES_DISCOVERY_JOB_KEY,
  LIKE_POST_ACTION_TYPE,
} = require("./likes-constants");

const ACTIVE_DELIVERY_STATUSES = [...ACTIVE_WRITE_WORKFLOW_STATUSES];
const RETRYABLE_FAILURES = new Set([
  "network_error", "timeout", "rate_limited", "temporary_of_error", "backend_unavailable", "lease_lost", "creator_unavailable",
]);

function clean(value, max = 500) { const text = String(value ?? "").trim(); return text ? text.slice(0, max) : null; }
function object(value) { return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
function dateOrNull(value) { if (!value) return null; const d = value instanceof Date ? value : new Date(value); return Number.isFinite(d.getTime()) ? d : null; }
function likeAgeCutoff(settings, now) {
  return new Date(now.getTime() - settings.contentMaxAgeDays * 24 * 60 * 60_000);
}
function likeContentTooOld(candidate, settings, now) {
  return !!candidate.publishedAt && candidate.publishedAt < likeAgeCutoff(settings, now);
}
function chunks(items, size) { const out = []; for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size)); return out; }
function shuffled(items) {
  const out = Array.isArray(items) ? items.slice() : [];
  for (let index = out.length - 1; index > 0; index -= 1) {
    const swap = crypto.randomInt(0, index + 1);
    [out[index], out[swap]] = [out[swap], out[index]];
  }
  return out;
}
function roundRobin(groups) {
  const queues = groups.map((group) => group.slice()).filter((group) => group.length);
  const out = [];
  while (queues.length) {
    for (let index = queues.length - 1; index >= 0; index -= 1) {
      const value = queues[index].shift();
      if (value) out.push(value);
      if (!queues[index].length) queues.splice(index, 1);
    }
  }
  return out;
}
async function sessionWriteWorkerCount({ agencyId, creatorId, now, db = prisma }) {
  const freshAfter = new Date(now.getTime() - 2 * 60_000);
  return db.deviceCreatorBinding.count({
    where: { agencyId, creatorId, status: "ACTIVE", sessionWriteReady: true, lastSeenAt: { gte: freshAfter }, device: { lastSeenAt: { gte: freshAfter } } },
  });
}
async function withCreatorLock(db, agencyId, creatorId, fn) {
  return withDbAdvisoryXactLock({ db, key: `p12:likes:${agencyId}:${creatorId}`, work: fn });
}

// Keep the order used by candidate management. Scan completion may re-enter
// the planner, so take the creator commit fence before the Likes advisory lock.
function withLikePlanningLock(db, agencyId, creatorId, work) {
  return runWithAutomationWriteCommitFence({ db, agencyId, creatorId,
    work: tx => withCreatorLock(tx, agencyId, creatorId, work) });
}

function jobAuthorityAt(job) {
  return dateOrNull(job?.startedAt || job?.claimedAt || job?.scheduledAt || job?.createdAt) || new Date(0);
}
function likesAuthorityMetadata(job) {
  return { latestJobId: job.id, latestJobAuthorityAt: jobAuthorityAt(job).toISOString() };
}
async function likesStateSupersedesJob({ db, state, job }) {
  const metadata = object(state?.metadata);
  const latestJobId = clean(metadata.latestJobId, 160);
  if (!latestJobId || latestJobId === job.id) return false;
  let latestAt = dateOrNull(metadata.latestJobAuthorityAt);
  if (!latestAt) {
    const latestJob = await db.jobInstance.findUnique({
      where: { id: latestJobId },
      select: { id: true, startedAt: true, claimedAt: true, scheduledAt: true, createdAt: true },
    });
    latestAt = latestJob ? jobAuthorityAt(latestJob) : null;
  }
  if (!latestAt) return true;
  const currentAt = jobAuthorityAt(job);
  if (latestAt.getTime() !== currentAt.getTime()) return latestAt.getTime() > currentAt.getTime();
  return latestJobId.localeCompare(String(job.id)) > 0;
}

async function currentSnapshot({ agencyId, creatorId, db = prisma }) {
  return db.subscriberDirectoryState.findFirst({
    where: { agencyId, creatorId, status: "READY", currentRunId: { not: null } },
    select: { currentRunId: true, publishedAt: true },
  });
}

async function eligibleDiscoveryFans({ agencyId, creatorId, settings, now, snapshotRunId, fanIds = [], force = false, maxFans = 500, db = prisma }) {
  const requested = [...new Set((Array.isArray(fanIds) ? fanIds : []).map((value) => clean(value, 160)).filter(Boolean))];
  const rows = await readSubscriberConsumerPage({ db, agencyId, creatorId, runId: snapshotRunId,
    consumerKey: "likes:discovery", fanIds: requested, limit: maxFans });
  if (!rows.length) return { fans: [], reason: "no_targets" };
  const ids = rows.map(row => row.fanId);
  const reservations = [];
  const [hiddenStatuses, recentDiscovery, occupied] = await Promise.all([
    db.hiddenOnlineUser.findMany({ where: { agencyId, creatorId, fanId: { in: ids }, status: { in: ["ignored", "blocked"] } }, select: { fanId: true } }),
    coverage.likesStates(db, { agencyId, creatorId }, snapshotRunId, ids),
    coverage.occupiedLikes(db, { agencyId, creatorId }, snapshotRunId, ids, null, reservations),
  ]);
  const excluded = new Set(hiddenStatuses.map(row => row.fanId));
  const states = new Map(recentDiscovery.map(row => [row.ownerFanId, row]));
  const owners = new Map();
  for (const hit of reservations) {
    if (excluded.has(hit.id) || owners.has(hit.jobId)) continue;
    const part = discoveryPart({ ...hit, id:hit.jobId, params:{ discoveryRunId:hit.runId, batchIndex:hit.batchIndex } }, now);
    owners.set(hit.jobId, { ...part, batchSize:hit.batchSize });
  }
  const existingJobs = [...owners.values()].sort((a,b) => a.id.localeCompare(b.id));
  const fresh = [], waits = [], selected = [];
  let deferredCount = 0;
  for (const row of rows) {
    if (excluded.has(row.fanId) || occupied.has(row.fanId)) continue;
    const debt = coverage.likesNeed(states.get(row.fanId), {
      snapshotRunId, force, postLimit: settings.discoveryPostLimit, contentMaxAgeDays: settings.contentMaxAgeDays,
      discoveryFreshnessHours: settings.discoveryFreshnessHours,
    }, now);
    waits.push(...debt.waits);
    fresh.push(...debt.fresh);
    if (debt.needed.length) selected.push({ ...row, sources: debt.needed });
    else if (debt.waits.length) deferredCount++;
  }
  const priorReason = existingJobs.every(j => j.reason === existingJobs[0]?.reason)
    ? existingJobs[0]?.reason : null;
  if (!selected.length) return { fans: [], existingJobs, deferredCount,
    reason: existingJobs.length ? priorReason || "already_running"
      : waits.length ? "retry_wait" : fresh.length ? "recently_done" : "no_targets",
    retryAt: coverage.earliest(waits.length ? waits : fresh) };
  const currentByFan = await readFanCurrentMap(db, { agencyId, creatorId, fanIds: selected.map((row) => row.fanId) });
  const fans = selected.map((row) => {
    const identity = currentByFan.get(row.fanId)?.platformIdentity || {};
    return { ...row, username: identity.username || null, name: identity.platformDisplayName || null, avatarUrl: identity.avatarUrl || null };
  });
  return { fans, existingJobs, deferredCount, retryAt: coverage.earliest(waits) };
}

async function scheduleLikesDiscovery(input) {
  const db = input.db || prisma;
  // A failed job insert rolls back the cursor; notification follows commit.
  return afterPlanningCommit(() => withCreatorLock(db, input.agencyId, input.creatorId,
    (tx) => scheduleLikesDiscoveryLocked({ ...input, db: tx })));
}

async function scheduleLikesDiscoveryLocked({ agencyId, creatorId, userId = null, fanIds = [], force = false, source = "manual", maxFans = 500, priority = 80, db = prisma }) {
  await requireCreator(agencyId, creatorId, db);
  const control = await assertAutomationEnabled({ agencyId, creatorId, moduleKey: LIKES_MODULE_KEY, db });
  const settings = normalizeLikesSettings(control.modules.likes.settings);
  const snapshot = await currentSnapshot({ agencyId, creatorId, db });
  if (!snapshot?.currentRunId) return { ok: false, created: false, reason: "snapshot_not_ready", jobs: [] };
  const now = await dbAuthorityNow({ db, fallbackNow: new Date() });
  const { fans, reason, retryAt, existingJobs = [], deferredCount = 0 } = await eligibleDiscoveryFans({ agencyId, creatorId, settings, now, snapshotRunId: snapshot.currentRunId, fanIds, force, maxFans, db });
  if (!fans.length) return { ok: true, reason, jobs: [], existingJobs, fans: 0,
    ...dispatchSummary([], existingJobs, deferredCount, retryAt) };
  const batches = chunks(fans, settings.discoveryBatchSize);
  // Ownership is resolved per target under the creator lock. The key below
  // identifies a particular dispatch only, separate from freshness and debt.
  const discoveryRunId = crypto.randomUUID();
  const jobs = [];
  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index];
    const params = {
      snapshotRunId: snapshot.currentRunId, discoveryRunId, force,
      discoveryFreshnessHours: settings.discoveryFreshnessHours,
      fans: batch.map((fan) => ({ fanId: fan.fanId, sources: fan.sources, username: fan.username, displayName: fan.name, avatarUrl: fan.avatarUrl })),
      postLimit: settings.discoveryPostLimit,
      contentMaxAgeDays: settings.contentMaxAgeDays,
      source,
      requestedByUserId: userId,
      batchIndex: index,
      batchCount: batches.length,
    };
    const idempotencyKey = `likes_discovery:${creatorId}:${discoveryRunId}:${index}`;
    const planned = await ensurePlannedJob({
      db,
      jobKey: LIKES_DISCOVERY_JOB_KEY,
      scope: "creator",
      creatorId,
      agencyId,
      idempotencyKey,
      params,
      priority,
      scheduledAt: now,
      nextRunAt: now,
      shouldResetExisting: (existing) => !["CLAIMED", "SCHEDULED"].includes(existing.status),
      protectedStatuses: ["CLAIMED"],
    });
    const destination = planned.created ? jobs : existingJobs;
    destination.push(discoveryPart(planned.job, now));
  }
  return { ok: true, reason: jobs.length ? "scheduled" : "already_running", runId: discoveryRunId,
    jobs, existingJobs, fans: fans.length, ...dispatchSummary(jobs, existingJobs, deferredCount, retryAt) };
}

function decisionChanged() {
  return Object.assign(new Error("Like candidate changed; refresh before retrying"), {
    code: "LIKE_DECISION_CHANGED", status: 409,
  });
}

async function applyLikesDiscoveryChunk({ db = prisma, job, chunkResult }) {
  if (!job?.creatorId || !job?.agencyId) throw new Error("Likes discovery job is missing creator scope");
  return withCreatorLock(db, job.agencyId, job.creatorId, async (tx) => {
    const payload = object(chunkResult);
    const fan = object(payload.fan);
    const fanId = clean(fan.fanId, 160);
    const now = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
    const snapshotRunId = clean(payload.snapshotRunId || object(job.params).snapshotRunId, 160);
    const snapshot = await currentSnapshot({ agencyId: job.agencyId, creatorId: job.creatorId, db: tx });
    if (snapshotRunId && snapshot?.currentRunId !== snapshotRunId) {
      return { type: "likes_content", applied: 0, stale: true, sideEffect: "STALE_NOOP", snapshotRunId, currentSnapshotRunId: snapshot?.currentRunId || null };
    }
    const discoveryState = fanId ? await tx.automationContentDiscoveryState.findUnique({
      where: { creatorId_ownerFanId_sourceKey: { creatorId: job.creatorId, ownerFanId: fanId, sourceKey: "fan_posts" } },
    }) : null;
    if (discoveryState?.status === "READY" && !discoveryState.metadata?.sources && discoveryState.metadata?.latestJobId &&
        job.params?.fans?.some(f => f.fanId === fanId && f.sources?.length < coverage.SOURCES.length)) {
      const [verified] = await coverage.likesStates(tx, job, snapshotRunId, [fanId]);
      discoveryState.legacyLimits = verified?.legacyLimits;
    }
    if (discoveryState && await likesStateSupersedesJob({ db: tx, state: discoveryState, job })) {
      return { type: "likes_content", fanId, applied: 0, stale: true, sideEffect: "STALE_NOOP", snapshotRunId };
    }

    // Use the leased job's window at the same database moment as its source
    // receipt. A delayed page cannot revive expired content. Equality is valid.
    const age = normalizeLikesSettings({ contentMaxAgeDays: job.params?.contentMaxAgeDays });
    const posts = (Array.isArray(payload.posts) ? payload.posts : [])
      .map(post => normalizeDiscoveredLikePost(post, fan, now))
      .filter(post => post && !likeContentTooOld(post, age, now));
    // A queued item can predate decisionRevision, including a stale ELIGIBLE
    // projection. Check the actual workflow owner before publishing availability.
    const ownerRows = posts.length ? await tx.automationDelivery.findMany({
      where: {
        agencyId: job.agencyId, creatorId: job.creatorId, originKind: "AUTOMATION",
        moduleKey: LIKES_MODULE_KEY, actionType: LIKE_POST_ACTION_TYPE,
        targetId: { in: posts.map(post => post.contentId) },
        OR: [{ status: { in: ACTIVE_DELIVERY_STATUSES } }, { status: "CANCELED", failureCode: "canceled" }],
      },
      select: { id: true, targetId: true, generation: true, status: true },
    }) : [];
    const owners = new Map(ownerRows.map(row => [row.targetId, row]));
    let applied = 0;
    for (const post of posts) {
      const existing = await tx.automationContentCandidate.findUnique({
        where: { creatorId_contentType_contentId: { creatorId: job.creatorId, contentType: "post", contentId: post.contentId } },
      });
      const facts = {
        ownerFanId: fanId, username: clean(fan.username, 160), displayName: clean(fan.displayName || fan.name, 200), avatarUrl: post.avatarUrl,
        publishedAt: post.publishedAt, canToggleFavorite: post.canToggleFavorite, canViewMedia: post.canViewMedia,
        isFavorite: existing?.state === "LIKED" || existing?.isFavorite === true || post.isFavorite,
        snapshotRunId, metadata: { ...object(existing?.metadata), ...post.metadata, ...likesAuthorityMetadata(job) },
      };
      const discovered = { state: post.state, eligibilityReason: post.reason, skipReason: post.state === "SKIPPED" ? post.reason : null };
      if (!existing) {
        // Never fall through to an unconditional UPDATE on a concurrent insert.
        const created = await tx.automationContentCandidate.createMany({
          data: [{ agencyId: job.agencyId, creatorId: job.creatorId, contentType: "post", contentId: post.contentId, ...facts, ...discovered }],
          skipDuplicates: true,
        });
        applied += created.count;
        continue;
      }
      const owner = owners.get(post.contentId);
      const owned = owner && owner.generation === existing.generation && (!existing.latestDeliveryId || existing.latestDeliveryId === owner.id);
      const manual = manualLikeDecision(existing);
      let progress;
      if (manual) {
        progress = manual === existing.state ? {} : { state: manual, skipReason: existing.latestError };
      } else if (existing.state === "LIKED" || existing.isFavorite === true) {
        progress = {};
      } else if (owned) {
        progress = {
          state: owner.status, latestDeliveryId: owner.id, latestStatus: owner.status, latestActionType: LIKE_POST_ACTION_TYPE,
          ...(owner.status === "CANCELED" ? { skipReason: "canceled", latestError: "canceled" } : {}),
        };
      } else {
        progress = discovered;
      }
      const changed = await tx.automationContentCandidate.updateMany({
        where: likeSnapshotWhere(existing), data: { ...facts, ...progress },
      });
      applied += changed.count;
    }
    const { sourceErrors, status, sources } = coverage.likeReceipt(job, discoveryState, fanId, payload, now);
    if (fanId) {
      const sameGeneration = discoveryState?.snapshotRunId === snapshotRunId;
      const requested = job.params?.fans?.find(f => f.fanId === fanId)?.sources || coverage.SOURCES;
      const contentBySource = sameGeneration ? { ...discoveryState.metadata?.contentBySource } : {};
      for (const source of requested) {
        contentBySource[source] = posts.filter(p => (p.metadata.source || requested[0]) === source).map(p => p.contentId);
      }
      const contentCount = new Set(Object.values(contentBySource).flat()).size;
      const data = {
        snapshotRunId, status, contentCount, sourceErrors, lastScannedAt: now,
        lastSuccessAt: status === "READY" ? now : sameGeneration ? discoveryState.lastSuccessAt : null,
        metadata: { ...(sameGeneration ? object(discoveryState.metadata) : {}), ...likesAuthorityMetadata(job),
          latestChunkKind: clean(payload.kind, 80), sources, contentBySource },
      };
      await tx.automationContentDiscoveryState.upsert({
        where: coverage.stateKey(job.creatorId, fanId, "fan_posts"),
        create: { agencyId: job.agencyId, creatorId: job.creatorId, ownerFanId: fanId, sourceKey: "fan_posts", ...data },
        update: data,
      });
      await coverage.acknowledgeLike(tx, job, fanId, data, now);
    }
    return { type: "likes_content", fanId, posts: posts.length, applied, sourceErrors: sourceErrors.length, status };
  });
}

async function applyLikesDiscoveryCompletion({ job, result, db = prisma }) {
  if (!job?.creatorId || !job?.agencyId) throw new Error("Likes discovery job is missing creator scope");
  return withLikePlanningLock(db, job.agencyId, job.creatorId, async (tx) => {
    const snapshotRunId = clean(object(job.params).snapshotRunId || object(result).snapshotRunId, 160);
    const snapshot = await currentSnapshot({ agencyId: job.agencyId, creatorId: job.creatorId, db: tx });
    if (snapshotRunId && snapshot?.currentRunId !== snapshotRunId) {
      return { type: "likes_discovery", applied: false, stale: true, sideEffect: "STALE_NOOP", snapshotRunId, currentSnapshotRunId: snapshot?.currentRunId || null,
        discoveryOutcome: coverage.outcome([{ status: "FAILED", reason: "discovery_snapshot_replaced" }]) };
    }
    const now = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
    const discoveryOutcome = await coverage.likesOutcome(tx, job, now);
    if (discoveryOutcome.status === "FAILED") return { type: "likes_discovery", applied: false, discoveryOutcome };
    if (snapshotRunId) {
      await Promise.all([
        tx.automationContentCandidate.updateMany({
          where: {
            agencyId: job.agencyId,
            creatorId: job.creatorId,
            snapshotRunId: { not: snapshotRunId },
            manualDecision: null,
            state: { notIn: ["LIKED", "ALREADY_LIKED", "IGNORED", "BLOCKED", "CANCELED", ...ACTIVE_DELIVERY_STATUSES] },
          },
          data: { state: "STALE", eligibilityReason: "stale_candidate", latestStatus: "STALE" },
        }),
        tx.automationContentDiscoveryState.updateMany({
          where: { agencyId: job.agencyId, creatorId: job.creatorId, sourceKey: "fan_posts", snapshotRunId: { not: snapshotRunId }, status: { not: "STALE" } },
          data: { status: "STALE" },
        }),
      ]);
    }
    let planning = null;
    try {
      const control = await getAutomationControlSnapshot({ agencyId: job.agencyId, creatorId: job.creatorId, db: tx });
      if (control.effective.likesEnabled && control.modules.likes.settings.automatic) {
        planning = await planLikes({ agencyId: job.agencyId, creatorId: job.creatorId, source: "discovery_complete", manual: false, db: tx });
      }
    } catch (error) {
      // A late candidate CAS must roll back its delivery as well.
      if (error?.code === "LIKE_DECISION_CHANGED") throw error;
      planning = attachSchedulerFailureCause({ ok: false, reason: error?.code || "planning_failed", error: error?.message || String(error) }, error);
    }
    return { type: "likes_discovery", applied: true, result: object(result), planning, discoveryOutcome };
  });
}

async function recordLikesDiscoveryFailure({ job, error, terminal = true, db = prisma }) {
  if (!job?.creatorId || !job?.agencyId) return null;
  // Only a committed fan page is evidence about an individual source. Lease
  // expiry, pause and transport failure are facts about the job, even when
  // terminal. Keep both the accepted prefix and the unobserved suffix intact.
  const snapshot = await currentSnapshot({ agencyId: job.agencyId, creatorId: job.creatorId, db });
  const stale = !!job.params?.snapshotRunId && job.params.snapshotRunId !== snapshot?.currentRunId;
  return { type: "likes_discovery", creatorId: job.creatorId, recorded: false, terminal, stale,
    ...(stale ? { sideEffect: "STALE_NOOP" } : {}), failureCode: clean(error?.code, 120) || "likes_discovery_interrupted" };
}

async function currentBlockedFans({ agencyId, creatorId, fanIds, db }) {
  if (!fanIds.length) return new Set();
  const hidden = await db.hiddenOnlineUser.findMany({
    where: { agencyId, creatorId, fanId: { in: fanIds }, status: { in: ["ignored", "blocked"] } },
    select: { fanId: true },
  });
  return new Set(hidden.map((row) => row.fanId));
}

// This is the common, side-effect-free admission path. It is also used for
// reads, which must never schedule a refresh or edit candidate state.
function likePostBlock(row, { settings, snapshot, control, day }) {
  const decision = manualLikeDecision(row);
  if (decision) return decision.toLowerCase();
  if (!snapshot?.currentRunId) return "snapshot_not_ready";
  if (row.snapshotRunId !== snapshot.currentRunId || row.state === "STALE") return "snapshot_stale";
  if (!["ELIGIBLE", "DISCOVERED"].includes(row.state)) return "eligibility_unavailable";
  if (control.effective?.workspaceEnabled === false) return "workspace_disabled";
  if (control.effective?.creatorEnabled === false) return "creator_disabled";
  if (control.effective?.likesEnabled === false) return "module_disabled";
  if (row.cooldownUntil && row.cooldownUntil > day.now) return "like_cooldown";
  if (row.canToggleFavorite === false || row.canViewMedia === false) return "unavailable_post";
  if (settings.onlyUnliked && row.isFavorite === true) return "already_liked";
  return likeContentTooOld(row, settings, day.now) ? "content_too_old" : null;
}

function likeDeliveryBlock(candidate, existing, active) {
  if (active) return "active_delivery";
  if (!existing) return null;
  // A new generation may adopt a retired row from a previous generation.
  // The inverse would roll the delivery back to an obsolete owner.
  if (existing.generation > candidate.generation) return "stale_generation";
  if (deliveryRequiresReconciliation(existing) ||
      existing.failureCode === "outcome_unresolved_do_not_retry" || existing.result?.outcomeState === "UNRESOLVED_DO_NOT_RETRY" ||
      (existing.status === "CANCELED" && existing.generation === candidate.generation && existing.failureCode === "canceled"))
    return "protected_delivery";
  if (existing.status === "COMPLETED") return "already_liked";
  return ["FAILED", "SKIPPED", "CANCELED"].includes(existing.status) ? null : "terminal_delivery";
}

async function readLikeAdmissions(page, context) {
  const { db, agencyId, creatorId, balance, day, settings } = context;
  const fanIds = [...new Set(page.map(row => row.ownerFanId).filter(Boolean))];
  const [currentByFan, blocked] = await Promise.all([
    readFanCurrentMap(db, { agencyId, creatorId, fanIds }),
    currentBlockedFans({ agencyId, creatorId, fanIds, db }),
    balance.load(fanIds),
  ]);
  return page.map(candidate => {
    const current = currentByFan.get(candidate.ownerFanId) || null;
    const postBlock = likePostBlock(candidate, context);
    if (postBlock) return { candidate, current, code: postBlock, postBlock };
    if (blocked.has(candidate.ownerFanId)) return { candidate, current, code: "blocked", blocked: true };
    const eligibility = evaluateLikesCurrent(current, settings, day.now);
    if (!eligibility.eligible) return { candidate, current, code: eligibility.code, refresh: eligibility.refreshRequired === true, refreshFields: eligibility.refreshFields };
    const code = balance.reason(candidate.ownerFanId);
    return { candidate, current, code: code || eligibility.code, eligible: !code };
  });
}

async function planLikesLocked({ db, agencyId, creatorId, userId = null, candidateIds = [], source = "manual", manual = true, priority = 60 }) {
  const control = await assertAutomationEnabled({ agencyId, creatorId, moduleKey: LIKES_MODULE_KEY, db });
  const settings = normalizeLikesSettings(control.modules.likes.settings);
  const snapshot = await currentSnapshot({ agencyId, creatorId, db });
  if (!snapshot?.currentRunId) return { ok: false, created: false, reason: "snapshot_not_ready", planned: 0, skipped: {} };
  const day = await readAutomationDay({ db, agencyId });
  const { now } = day;
  const balance = await likeDailyBalance({ db, agencyId, creatorId, settings, day });
  const ids = [...new Set((Array.isArray(candidateIds) ? candidateIds : []).map((value) => clean(value, 160)).filter(Boolean))];
  if (ids.length > 500) {
    throw Object.assign(new Error("Можно выбрать до 500 публикаций"), { code: "LIKE_SELECTION_TOO_LARGE", status: 400 });
  }
  const { capacity } = balance;
  if (!capacity && !ids.length) return { ok: true, created: false, reason: "daily_limit", planned: 0, skipped: { daily_limit: 1 } };
  const take = Math.min(500, Math.max(capacity * 4, 100));
  const findPage = ({ afterKey, take: pageSize }) => db.automationContentCandidate.findMany({
    where: {
      agencyId, creatorId, contentType: "post", snapshotRunId: snapshot.currentRunId,
      ...(ids.length ? { id: { in: ids } } : {}),
      ...(afterKey ? { contentId: { gt: afterKey } } : {}),
    },
    orderBy: { contentId: "asc" }, take: pageSize,
  });
  const page = ids.length ? await findPage({ take: ids.length }) : await readFanConsumerPage({ db, agencyId, creatorId,
    runId: snapshot.currentRunId, consumerKey: "likes:planning", limit: take, findPage, keyOf: (row) => row.contentId, stableAcrossPublications: true });
  // Filter after bounded indexed enumeration, so an ineligible prefix cannot
  // force an unbounded scan or hide the rest of the current publication.
  const checked = await readLikeAdmissions(page, { db, agencyId, creatorId, control, settings, snapshot, day, balance });
  const skipped = {};
  const refreshPlan = require("./fan-refresh-targets").newRefreshPlan();
  const blockedRows = checked.filter(row => row.blocked).map(row => row.candidate);
  if (blockedRows.length) {
    await db.automationContentCandidate.updateMany({
      where: { agencyId, creatorId, contentType: "post", OR: blockedRows.map(likeSnapshotWhere) },
      data: { state: "BLOCKED", skipReason: "blocked", eligibilityReason: "blocked", latestError: "blocked" },
    });
  }
  const currentEligible = [];
  for (const { candidate, eligible, code, refresh, refreshFields, postBlock } of checked) {
    if (postBlock) continue;
    if (!eligible) {
      skipped[code] = (skipped[code] || 0) + 1;
      if (refresh && candidate.ownerFanId) refreshPlan.add(candidate.ownerFanId, refreshFields, { snapshotRunId: candidate.snapshotRunId });
      continue;
    }
    currentEligible.push(candidate);
  }
  const targets = new Map();
  let selected = currentEligible;
  if (!ids.length) {
    const byFan = new Map();
    for (const candidate of currentEligible) {
      const list = byFan.get(candidate.ownerFanId) || [];
      list.push(candidate);
      byFan.set(candidate.ownerFanId, list);
    }
    const groups = [...byFan.entries()].map(([fanId, list]) => {
      const target = crypto.randomInt(settings.postsPerFanMin, settings.postsPerFanMax + 1);
      targets.set(fanId, Math.min(target, balance.remaining(fanId)));
      // Keep the previous first-choice order, then try the rest only if a
      // selected post cannot be adopted (old owner, canceled or already done).
      return shuffled(list.slice(0, settings.postsPerFanMax)).concat(list.slice(settings.postsPerFanMax));
    });
    selected = roundRobin(groups);
  }
  let planned = 0;
  for (const candidate of selected) {
    if (!ids.length && (!balance.capacity || !targets.get(candidate.ownerFanId))) continue;
    // Explicit selections can include many posts by the same author. Only
    // successful reservations reduce either balance inside this transaction.
    const reason = balance.reason(candidate.ownerFanId);
    if (reason) {
      skipped[reason] = (skipped[reason] || 0) + 1;
      continue;
    }
    const idempotencyKey = likeDeliveryIdempotencyKey({ creatorId, contentId: candidate.contentId });
    const active = await db.automationDelivery.findFirst({
      where: { agencyId, creatorId, moduleKey: LIKES_MODULE_KEY, actionType: LIKE_POST_ACTION_TYPE, targetId: candidate.contentId, status: { in: ACTIVE_DELIVERY_STATUSES } },
      select: { id: true },
    });
    if (active) { skipped.active_delivery = (skipped.active_delivery || 0) + 1; continue; }
    if (!idempotencyKey) { skipped.invalid_target = (skipped.invalid_target || 0) + 1; continue; }
    const existing = assertAutomationDeliveryAdoption(await db.automationDelivery.findUnique({ where: { idempotencyKey } }), { agencyId, creatorId, moduleKey: LIKES_MODULE_KEY, actionType: LIKE_POST_ACTION_TYPE });
    const block = likeDeliveryBlock(candidate, existing, active);
    if (block && block !== "already_liked") {
      skipped[block] = (skipped[block] || 0) + 1;
      continue;
    }
    if (block === "already_liked") {
      await db.automationContentCandidate.updateMany({ where: likeSnapshotWhere(candidate), data: {
        state: "ALREADY_LIKED", isFavorite: true, latestDeliveryId: existing.id, latestActionType: LIKE_POST_ACTION_TYPE,
        latestStatus: existing.status, latestError: null,
      } });
      skipped.already_liked = (skipped.already_liked || 0) + 1;
      continue;
    }
    const pacing = {};
    const notBefore = await nextAutomationWriteSlot({
      agencyId, creatorId, actionType: LIKE_POST_ACTION_TYPE, workspaceSettings: control.workspace.settings,
      actionSettings: settings, now, db, pacing,
    });
    let delivery;
    if (existing && ["FAILED", "SKIPPED", "CANCELED"].includes(existing.status)) {
      const adopted = await db.automationDelivery.updateMany({
        where: { id: existing.id, status: existing.status, generation: existing.generation, leaseRevision: existing.leaseRevision,
          ...deliveryOutcomeSnapshotWhere(existing) },
        data: {
          status: "QUEUED", priority, generation: candidate.generation, notBefore, failureCode: null, lastError: null, finishedAt: null,
          claimedByDeviceId: null, claimedAt: null, claimUntil: null, leaseTokenHash: null, leaseRevision: { increment: 1 },
          maxAttempts: settings.maxAttempts,
          fanId: candidate.ownerFanId,
          payload: { ...object(existing.payload), pacing, candidateId: candidate.id, postId: candidate.contentId, authorId: candidate.ownerFanId, source },
        },
      });
      if (!adopted.count) { skipped.stale_delivery = (skipped.stale_delivery || 0) + 1; continue; }
      delivery = { id: existing.id, status: "QUEUED" };
    } else if (!existing) {
      delivery = await db.automationDelivery.create({ data: {
        agencyId, creatorId, originKind: "AUTOMATION", moduleKey: LIKES_MODULE_KEY, actionType: LIKE_POST_ACTION_TYPE,
        targetId: candidate.contentId, fanId: candidate.ownerFanId, idempotencyKey, generation: candidate.generation,
        priority, payload: { pacing, candidateId: candidate.id, postId: candidate.contentId, authorId: candidate.ownerFanId, source, manual },
        status: "QUEUED", scheduledAt: now, notBefore, maxAttempts: settings.maxAttempts, createdByUserId: userId,
      } });
    } else {
      skipped.terminal_delivery = (skipped.terminal_delivery || 0) + 1;
      continue;
    }
    const changed = await db.automationContentCandidate.updateMany({ where: likeSnapshotWhere(candidate), data: {
      state: "QUEUED", latestDeliveryId: delivery.id, latestActionType: LIKE_POST_ACTION_TYPE,
      latestStatus: delivery.status, latestError: null,
      ...(manual ? { decisionRevision: { increment: 1 } } : {}),
    } });
    if (!changed.count) throw decisionChanged();
    planned += 1;
    balance.reserve(candidate.ownerFanId);
    if (!ids.length) targets.set(candidate.ownerFanId, targets.get(candidate.ownerFanId) - 1);
  }
  return {
    ok: true,
    created: planned > 0,
    // The module can already be full when a selection no longer resolves.
    // Keep its reason without inventing a per-row skip for a missing post.
    reason: planned ? "planned" : skipped.fan_daily_limit ? "fan_daily_limit"
      : (skipped.daily_limit || !capacity) ? "daily_limit" : "no_eligible_candidates",
    planned,
    skipped,
    ...refreshPlan.result(),
  };
}

async function scheduleLikesCurrentRefresh({
  db = prisma,
  agencyId,
  creatorId,
  fanIds = [],
  priority = 60,
  trigger = "planning",
  reason = "likes_current_unknown",
  refreshFields = [], refreshTargets, generation, snapshotRunId,
  scheduleFanRefresh = (args) => scheduleFanDataPointRefresh({ ...args, db }),
} = {}) {
  return scheduleDurableFanDataRefreshDebt({
    agencyId, creatorId, fanIds, consumer: "likes", reason,
    priority: Math.max(85, Number(priority) || 60), trigger, refreshFields, refreshTargets, generation, snapshotRunId, scheduleFanRefresh,
  });
}

async function planLikes(input) {
  const {
    db = prisma,
    agencyId,
    creatorId,
    priority = 60,
    scheduleFanRefresh = (args) => scheduleFanDataPointRefresh({ ...args, db }),
  } = input;
  const result = await withLikePlanningLock(db, agencyId, creatorId, (tx) => planLikesLocked({ ...input, db: tx }));

  // Refresh scheduling happens only after the planning transaction releases its
  // creator advisory lock. Unknown current facts therefore fail closed first,
  // then request one bounded canonical refresh batch out of transaction.
  const fanRefresh = await scheduleLikesCurrentRefresh({
    agencyId,
    creatorId,
    fanIds: result.refreshFanIds,
    refreshFields: result.refreshFields || [],
    refreshTargets: result.refreshTargets,
    priority,
    scheduleFanRefresh,
  });
  if (!fanRefresh.requested) return { ...result, refreshFanIds: [] };
  return { ...result, refreshFanIds: fanRefresh.fanIds, fanRefresh };
}

function resolveAutomaticLikesResult({ discovery, planning }) {
  const created = Boolean(discovery?.created || planning?.created);
  const failures = [discovery, planning].filter(decision => !decision || typeof decision.ok !== "boolean" || decision.ok === false);
  if (planning?.fanRefresh?.requested > 0 && planning.fanRefresh.durable !== true) {
    return inheritSchedulerFailureCauses({ ok: false, created, reason: "fan_refresh_debt_not_durable", discovery, planning }, [...failures, planning.fanRefresh]);
  }
  const failed = [discovery, planning].find((decision) => decision?.ok === false);
  if (failed) {
    return inheritSchedulerFailureCauses({ ok: false, created, reason: failed.reason || failed.code || "likes_substep_failed", discovery, planning }, failures);
  }
  if (!discovery || !planning || typeof discovery.ok !== "boolean" || typeof planning.ok !== "boolean") {
    return { ok: false, created, reason: "likes_substep_malformed", discovery, planning };
  }
  return { ok: true, created, reason: created ? "planned" : "nothing_due", discovery, planning };
}

async function ensureAutomaticLikes({ agencyId, creatorId, source = "automatic", db = prisma }) {
  let control;
  try { control = await getAutomationControlSnapshot({ agencyId, creatorId, db }); }
  catch (error) { return attachSchedulerFailureCause({ ok: false, created: false, reason: error?.code || "control_unavailable" }, error); }
  if (!control.effective.likesEnabled) return { ok: true, created: false, reason: "module_disabled" };
  const settings = normalizeLikesSettings(control.modules.likes.settings);
  if (!settings.automatic) return { ok: true, created: false, reason: "automatic_disabled" };
  const discovery = await scheduleLikesDiscovery({
    agencyId, creatorId, source, force: false, maxFans: settings.discoveryBatchSize * 2, priority: 25, db,
  }).catch((error) => attachSchedulerFailureCause({ ok: false, created: false, reason: error?.code || error?.message || "likes_discovery_failed" }, error));
  const planning = await planLikes({
    agencyId, creatorId, source, manual: false, priority: 40, db,
  }).catch((error) => attachSchedulerFailureCause({ ok: false, created: false, reason: error?.code || error?.message || "likes_planning_failed" }, error));
  return resolveAutomaticLikesResult({ discovery, planning });
}

async function validateLikeDelivery({ delivery, control, now, db = prisma, forClaim = false, lockCandidate = false }) {
  if (!delivery || delivery.moduleKey !== LIKES_MODULE_KEY || delivery.actionType !== LIKE_POST_ACTION_TYPE) return { ok: true };
  now ??= await dbAuthorityNow({ db, fallbackNow: new Date() });
  if (lockCandidate) {
    await db.$queryRawUnsafe(`SELECT id FROM "AutomationContentCandidate"
      WHERE "agencyId"=$1 AND "creatorId"=$2 AND "contentType"='post' AND "contentId"=$3 FOR UPDATE`,
    delivery.agencyId, delivery.creatorId, delivery.targetId || clean(object(delivery.payload).postId, 160));
  }
  const candidate = await db.automationContentCandidate.findFirst({
    where: { agencyId: delivery.agencyId, creatorId: delivery.creatorId, contentType: "post", contentId: delivery.targetId || clean(object(delivery.payload).postId, 160) },
  });
  const observation = forClaim
    ? await require("./automation-candidate-claim").observeCandidateClaim(db, delivery, candidate)
    : null;
  const result = await validateLikeCandidate({ delivery, candidate, observation, control, now, db });
  return observation ? { ...result, claimObservation: observation } : result;
}

async function validateLikeCandidate({ delivery, candidate, observation, control, now, db }) {
  if (!candidate) return { ok: false, terminal: true, status: "SKIPPED", code: "invalid_target" };
  if ((observation ? !observation.permitted : candidate.latestDeliveryId && candidate.latestDeliveryId !== delivery.id) ||
    (delivery.payload?.candidateId && delivery.payload.candidateId !== candidate.id) ||
    (candidate.generation ?? 1) !== (delivery.generation ?? 1)) {
    return { ok: false, terminal: true, status: "SKIPPED", code: "stale_candidate" };
  }
  const decision = manualLikeDecision(candidate);
  if (decision && !(decision === "CANCELED" && delivery.status === "CANCELED")) {
    return { ok: false, terminal: true, status: "CANCELED", code: decision.toLowerCase() };
  }
  const snapshot = await currentSnapshot({ agencyId: delivery.agencyId, creatorId: delivery.creatorId, db });
  if (observation) observation.snapshotRunId = snapshot?.currentRunId ?? null;
  if (!snapshot?.currentRunId || candidate.snapshotRunId !== snapshot.currentRunId || candidate.state === "STALE") return { ok: false, terminal: true, status: "SKIPPED", code: "stale_candidate" };
  if (candidate.isFavorite === true || ["LIKED", "ALREADY_LIKED"].includes(candidate.state)) return { ok: false, terminal: true, status: "COMPLETED", code: "already_liked" };
  if (candidate.canToggleFavorite === false) return { ok: false, terminal: true, status: "SKIPPED", code: "cannot_like" };
  if (candidate.canViewMedia === false) return { ok: false, terminal: true, status: "SKIPPED", code: "cannot_view" };
  if (candidate.cooldownUntil && candidate.cooldownUntil > now) return { ok: false, terminal: false, code: "cooldown", retryAt: candidate.cooldownUntil };
  const blocked = await currentBlockedFans({ agencyId: delivery.agencyId, creatorId: delivery.creatorId, fanIds: [candidate.ownerFanId], db });
  if (blocked.has(candidate.ownerFanId)) return { ok: false, terminal: true, status: "CANCELED", code: "blocked_or_ignored" };
  const settings = normalizeLikesSettings(control.modules.likes.settings);
  if (likeContentTooOld(candidate, settings, now)) return { ok: false, terminal: true, status: "SKIPPED", code: "content_too_old" };
  const currentByFan = await readFanCurrentMap(db, {
    agencyId: delivery.agencyId,
    creatorId: delivery.creatorId,
    fanIds: [candidate.ownerFanId],
  });
  const current = currentByFan.get(String(candidate.ownerFanId || "")) || null;
  const currentEligibility = evaluateLikesCurrent(current, settings, now);
  if (!currentEligibility.eligible) {
    return {
      ok: false,
      terminal: currentEligibility.retryable !== true,
      status: "SKIPPED",
      code: currentEligibility.code,
      ...(currentEligibility.retryable === true ? { retryAt: new Date(now.getTime() + 30_000) } : {}),
      ...(currentEligibility.refreshRequired === true ? {
        refreshRequired: true,
        snapshotRunId: candidate.snapshotRunId,
        refreshFanIds: candidate.ownerFanId ? [String(candidate.ownerFanId)] : [],
        refreshFields: currentEligibility.refreshFields || [],
        freshnessClass: currentEligibility.freshnessClass || null,
      } : {}),
    };
  }
  const admission = await checkLikeDailyAdmission({
    db, delivery, settings, fanId: candidate.ownerFanId,
    retry: ["FAILED", "SKIPPED", "CANCELED", "PAUSED"].includes(delivery.status),
  });
  if (!admission.ok) return admission;
  return {
    ok: true,
    candidate,
    fanCurrentFence: buildFanCurrentFieldFence(current, likesRequiredFields(settings, current)),
  };
}

async function updateLikeCandidateFromDelivery({ delivery, state, status, failureCode = null, result = {}, db = prisma, manualRetry = false }) {
  if (!delivery || delivery.moduleKey !== LIKES_MODULE_KEY) return;
  const cancel = status === "CANCELED" && failureCode === "canceled";
  // All live projectors run inside the transaction that owns the delivery.
  // A delayed projector with the same delivery id but an earlier retry must
  // not reuse that id as authority over the candidate.
  const current = await db.automationDelivery.findFirst({
    where: { id: delivery.id, agencyId: delivery.agencyId, creatorId: delivery.creatorId, status,
      generation: delivery.generation, leaseRevision: delivery.leaseRevision },
    select: { id: true },
  });
  if (!current) return;
  const changed = await db.automationContentCandidate.updateMany({
    where: likeProjectionWhere(delivery, { manualRetry }),
    data: {
      state,
      ...(cancel || manualRetry ? { decisionRevision: { increment: 1 }, manualDecision: cancel ? "CANCELED" : null } : {}),
      ...(["LIKED", "ALREADY_LIKED"].includes(state) ? { isFavorite: true } : {}),
      latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: status,
      latestError: failureCode, skipReason: status === "SKIPPED" || status === "CANCELED" ? failureCode : null,
      metadata: { ...object(result), lastDeliveryId: delivery.id },
    },
  });
  if (manualRetry && !changed.count) throw decisionChanged();
}
async function finalizeLikeSuccess({ delivery, outcomeCode, result, db = prisma }) {
  const state = outcomeCode === "already_liked" ? "ALREADY_LIKED" : "LIKED";
  await updateLikeCandidateFromDelivery({ delivery, state, status: "COMPLETED", result, db });
}
async function finalizeLikeFailure({ delivery, failureCode, retryable, result, db = prisma }) {
  const state = retryable ? "RETRY_SCHEDULED" : "FAILED";
  await updateLikeCandidateFromDelivery({ delivery, state, status: state, failureCode, result, db });
}
async function finalizeLikeTerminal({ delivery, status, failureCode, result, db = prisma, manualRetry = false }) {
  const state = status === "COMPLETED" && failureCode === "already_liked" ? "ALREADY_LIKED" : status;
  await updateLikeCandidateFromDelivery({ delivery, state, status, failureCode, result, db, manualRetry });
}
async function prepareLikeRetry({ delivery, db = prisma }) {
  await updateLikeCandidateFromDelivery({ delivery, state: "QUEUED", status: "QUEUED", failureCode: null, db, manualRetry: true });
}

// Resolve ownership for a whole read page. The planner performs the same check
// against live rows under the write fence immediately before reserving a slot.
async function projectLikeAdmissions(page, context) {
  const { db, agencyId, creatorId, day } = context;
  const checked = await readLikeAdmissions(page, context);
  const posts = checked.filter(row => row.eligible).map(row => row.candidate.contentId);
  const key = contentId => likeDeliveryIdempotencyKey({ creatorId, contentId });
  const authority = { agencyId, creatorId, moduleKey: LIKES_MODULE_KEY, actionType: LIKE_POST_ACTION_TYPE };
  const deliveries = posts.length ? await db.automationDelivery.findMany({
    where: { ...authority, OR: [
      { idempotencyKey: { in: posts.map(key).filter(Boolean) } },
      { targetId: { in: posts }, status: { in: ACTIVE_DELIVERY_STATUSES } },
    ] },
    select: { idempotencyKey: true, targetId: true, generation: true, status: true, failureCode: true,
      failureCategory: true, result: true, originKind: true },
  }) : [];
  const active = new Set(deliveries.filter(row => ACTIVE_DELIVERY_STATUSES.includes(row.status)).map(row => row.targetId));
  const byKey = new Map(deliveries.map(row => [row.idempotencyKey, row]));
  return checked.map(({ candidate, current, code, eligible }) => {
    const existing = byKey.get(key(candidate.contentId));
    if (eligible) {
      const block = !key(candidate.contentId) ? "invalid_target" :
        existing && existing.originKind !== "AUTOMATION" ? "automation_idempotency_conflict" :
        likeDeliveryBlock(candidate, existing, active.has(candidate.contentId));
      if (block) { code = block; eligible = false; }
    }
    return {
      ...candidate, state: manualLikeDecision(candidate) || candidate.state,
      eligible: eligible === true, currentEligibility: code,
      eligibilityUntil: code === "like_cooldown" ? candidate.cooldownUntil
        : ["daily_limit", "fan_daily_limit"].includes(code) ? day.end : null,
      platformIdentity: current?.platformIdentity || null,
      relationship: current?.relationship || null,
      value: current?.value || null,
    };
  });
}

async function listLikeCandidates({ where, offset, limit, context }) {
  const { db, snapshot, balance, control, settings, day } = context;
  const readyOnly = where.state === "ELIGIBLE";
  const selected = [];
  let readyCount = 0;
  // Use the same indexed current-publication order as planning. Do not
  // materialize all IDs or fetch post metadata for a count. The SQL filter
  // only narrows the input. The decision always comes from readLikeAdmissions.
  if (snapshot?.currentRunId && balance.capacity && control.effective.likesEnabled) {
    let after = null;
    const take = 500;
    for (;;) {
      const page = await db.automationContentCandidate.findMany({
        where: {
          ...where, state: { in: ["ELIGIBLE", "DISCOVERED"] }, manualDecision: null,
          snapshotRunId: snapshot.currentRunId,
          ...(after !== null ? { contentId: { gt: after } } : {}),
          AND: [
            { OR: [{ publishedAt: null }, { publishedAt: { gte: likeAgeCutoff(settings, day.now) } }] },
            { OR: [{ cooldownUntil: null }, { cooldownUntil: { lte: day.now } }] },
          ],
        },
        select: {
          id: true, contentId: true, state: true, snapshotRunId: true, generation: true,
          ownerFanId: true, manualDecision: true, latestError: true, decisionRevision: true,
          publishedAt: true, cooldownUntil: true, canToggleFavorite: true, canViewMedia: true, isFavorite: true,
        },
        orderBy: { contentId: "asc" }, take,
      });
      if (!page.length) break;
      for (const item of await projectLikeAdmissions(page, context)) {
        if (!item.eligible) continue;
        if (readyOnly && readyCount >= offset && selected.length < limit) selected.push(item);
        readyCount++;
      }
      if (page.length < take) break;
      after = page.at(-1).contentId;
    }
  }
  if (readyOnly) {
    const rows = selected.length ? await db.automationContentCandidate.findMany({
      where: { agencyId: context.agencyId, creatorId: context.creatorId, id: { in: selected.map(row => row.id) } },
    }) : [];
    const full = new Map(rows.map(row => [row.id, row]));
    return { items: selected.map(row => ({ ...full.get(row.id), ...row })), count: readyCount, readyCount };
  }
  const [items, count] = await Promise.all([
    db.automationContentCandidate.findMany({ where, orderBy: [{ publishedAt: "desc" }, { discoveredAt: "desc" }, { id: "desc" }], skip: offset, take: limit }),
    db.automationContentCandidate.count({ where }),
  ]);
  return { items: await projectLikeAdmissions(items, context), count, readyCount };
}

async function listLikes({ agencyId, creatorId, search = "", state = null, offset = 0, limit = 100, db = prisma }) {
  await requireCreator(agencyId, creatorId, db);
  const control = await getAutomationControlSnapshot({ agencyId, creatorId, db });
  const settings = normalizeLikesSettings(control.modules.likes.settings);
  const query = require("./automation-search").automationSearch(search);
  const where = {
    agencyId, creatorId, contentType: "post",
    ...(state ? { state } : {}),
    ...(query ? { OR: [
      { username: { contains: query, mode: "insensitive" } },
      { displayName: { contains: query, mode: "insensitive" } },
      { contentId: { contains: query, mode: "insensitive" } },
      { ownerFanId: { contains: query, mode: "insensitive" } },
    ] } : {}),
  };
  const day = await readAutomationDay({ db, agencyId });
  const { now, start, end, monthStart } = day;
  const [snapshot, balance] = await Promise.all([
    currentSnapshot({ db, agencyId, creatorId }),
    likeDailyBalance({ db, agencyId, creatorId, day, settings }),
  ]);
  const context = { db, agencyId, creatorId, control, settings, snapshot, day, balance };
  const moduleQueue = moduleQueueCounts(db, { agencyId, creatorId, moduleKey: LIKES_MODULE_KEY }, now);
  const [{ items: publicItems, count, readyCount }, metrics, worker, lastJob] = await Promise.all([
    listLikeCandidates({ where, offset, limit, context }),
    Promise.all([
      db.automationContentCandidate.count({ where: { agencyId, creatorId, contentType: "post" } }),
      moduleQueue("QUEUED"),
      moduleQueue("CLAIMED"),
      moduleQueue("STARTED"),
      db.automationDelivery.count({ where: { agencyId, creatorId, moduleKey: LIKES_MODULE_KEY, originKind: "AUTOMATION", ...freshLikeWhere(), finishedAt: { gte: start, lt: end } } }),
      db.automationDelivery.count({ where: { agencyId, creatorId, moduleKey: LIKES_MODULE_KEY, originKind: "AUTOMATION", ...freshLikeWhere(), finishedAt: { gte: monthStart, lt: end } } }),
      db.automationDelivery.count({ where: { agencyId, creatorId, moduleKey: LIKES_MODULE_KEY, originKind: "AUTOMATION", ...require("./automation-result-filters").knownFailureWhere() } }),
      db.automationDelivery.count({ where: { agencyId, creatorId, moduleKey: LIKES_MODULE_KEY, originKind: "AUTOMATION", status: "SKIPPED" } }),
      moduleQueue("TOTAL"),
    ]),
    sessionWriteWorkerCount({ agencyId, creatorId, now, db }),
    require("./automation-screen-revision").discoveryJob(db, agencyId, creatorId, "likes_discover"),
  ]);
  return {
    ok: true, creatorId, control, settings,
    worker: { ready: worker > 0, readyDevices: worker },
    discovery: lastJob,
    metrics: {
      candidates: metrics[0], eligible: readyCount, queued: metrics[1], claimed: metrics[2], running: metrics[3],
      queueTotal: metrics[8], likedToday: metrics[4], likedThisMonth: metrics[5], failed: metrics[6], skipped: metrics[7],
    },
    discoveryRevision: require("./automation-screen-revision").discoveryScreen(creatorId, "likes_discover", lastJob).revision,
    items: await require("./automation-status-service").presentCandidateDeliveries(db,agencyId,creatorId,"likes",publicItems), count, offset, nextOffset: offset + publicItems.length, hasMore: offset + publicItems.length < count,
  };
}

async function setLikeCandidateState({ agencyId, creatorId, candidateId, action, db = prisma }) {
  if (!["ignore", "block", "restore"].includes(action)) throw Object.assign(new Error("Unsupported candidate action"), { code: "invalid_candidate_action", status: 400 });
  return runWithAutomationWriteCommitFence({
    db, agencyId, creatorId, options: { timeout: 30_000 },
    work: (locked) => withCreatorLock(locked, agencyId, creatorId, async (tx) => {
      const candidate = await tx.automationContentCandidate.findFirst({ where: { id: candidateId, agencyId, creatorId } });
      if (!candidate) throw Object.assign(new Error("Like candidate not found"), { code: "candidate_not_found", status: 404 });
      const restore = action === "restore";
      if (restore && !["IGNORED", "BLOCKED"].includes(manualLikeDecision(candidate) || candidate.state)) throw decisionChanged();
      const state = action === "ignore" ? "IGNORED" : "BLOCKED";
      const scope = { agencyId, creatorId, originKind: "AUTOMATION", moduleKey: LIKES_MODULE_KEY,
        actionType: LIKE_POST_ACTION_TYPE, generation: candidate.generation, targetId: candidate.contentId };
      let progress;
      if (restore) {
        const owner = candidate.latestDeliveryId ? await tx.automationDelivery.findFirst({
          where: { ...scope, id: candidate.latestDeliveryId }, select: { status: true, failureCode: true },
        }) : null;
        const active = ACTIVE_DELIVERY_STATUSES.includes(owner?.status);
        const canceled = owner?.status === "CANCELED" && owner.failureCode === "canceled";
        const liked = candidate.isFavorite || owner?.status === "COMPLETED";
        progress = {
          manualDecision: canceled ? "CANCELED" : null,
          state: active || canceled ? owner.status : liked ? "ALREADY_LIKED" : "ELIGIBLE",
          skipReason: canceled ? "canceled" : null, latestError: canceled ? "canceled" : null, latestStatus: owner?.status ?? null,
        };
      } else {
        const rows = await tx.automationDelivery.findMany({
          where: { ...scope, status: { in: PRECOMMIT_MUTABLE_STATUSES } },
          select: { id: true, status: true, leaseRevision: true, failureCategory: true, result: true },
        });
        let canceled = false;
        for (const row of rows) {
          if (deliveryRequiresReconciliation(row)) continue;
          const changed = await tx.automationDelivery.updateMany({
            where: { ...scope, id: row.id, status: row.status, leaseRevision: row.leaseRevision, ...deliveryOutcomeSnapshotWhere(row) },
            data: {
              status: "CANCELED", failureCode: action === "ignore" ? "ignored" : "blocked", lastError: action, finishedAt: new Date(),
              claimedByDeviceId: null, claimedAt: null, claimUntil: null, leaseTokenHash: null, leaseRevision: { increment: 1 },
            },
          });
          if (!changed.count) throw decisionChanged();
          await tx.fanObservationReadLease.deleteMany({ where: { deliveryId: row.id, leaseRevision: row.leaseRevision } });
          canceled = true;
        }
        progress = { state, manualDecision: state, skipReason: action, latestError: action, ...(canceled ? { latestStatus: "CANCELED" } : {}) };
      }
      const update = await tx.automationContentCandidate.updateMany({
        where: likeSnapshotWhere(candidate), data: { ...progress, decisionRevision: { increment: 1 } },
      });
      if (!update.count) throw decisionChanged();
      return tx.automationContentCandidate.findUniqueOrThrow({ where: { id: candidate.id } });
    }),
  });
}

module.exports = {
  LIKES_DISCOVERY_JOB_KEY,
  LIKE_POST_ACTION_TYPE,
  RETRYABLE_FAILURES,
  scheduleLikesDiscovery,
  applyLikesDiscoveryChunk,
  applyLikesDiscoveryCompletion,
  recordLikesDiscoveryFailure,
  planLikes,
  scheduleLikesCurrentRefresh,
  ensureAutomaticLikes,
  validateLikeDelivery,
  checkLikeDailyAdmission,
  likeContentTooOld,
  finalizeLikeSuccess,
  finalizeLikeFailure,
  finalizeLikeTerminal,
  prepareLikeRetry,
  listLikes,
  setLikeCandidateState,
  _test: { resolveAutomaticLikesResult },
};
