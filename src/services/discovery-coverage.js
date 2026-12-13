"use strict";

const { isDeepStrictEqual } = require("node:util");
const { lockDbAdvisoryXact } = require("./db-transaction-service");

const { AUTOMATION_RULES } = require("./automation-settings-contract");
const LIKES = "likes_content_discovery";
const SFS = "sfs_target_discovery";
const SOURCES = Object.freeze(["profile", "pinned", "videos"]);
const RETRY_MS = 15 * 60_000;
const isDiscovery = (job) => job?.jobKey === LIKES || job?.jobKey === SFS;
const scope = ({ agencyId, creatorId }) => ({ agencyId, creatorId });
const stateKey = (creatorId, ownerFanId, sourceKey) => ({
  creatorId_ownerFanId_sourceKey: { creatorId, ownerFanId, sourceKey },
});
const instant = value => value instanceof Date ? +value : Date.parse(value || "") || 0;
const retryDelay = value => Number.isSafeInteger(value) && value > RETRY_MS && value <= 8e15 ? value : RETRY_MS;
const earliest = deadlines => {
  const known = deadlines.filter(d => Number.isFinite(d) && d > 0);
  return known.length ? new Date(Math.min(...known)).toISOString() : null;
};
function conflict() {
  throw Object.assign(new Error("DISCOVERY_CHECKPOINT_CONFLICT"), { status: 409, code: "DISCOVERY_CHECKPOINT_CONFLICT" });
}
function position(descriptor) {
  return descriptor?.driverPhase === "execute" ? descriptor.jobContinuation : descriptor;
}

function outcome(entries) {
  const confirmed = entries.filter(x => x.status === "READY").length;
  const partial = entries.filter(x => x.status === "PARTIAL").length;
  const failed = entries.length - confirmed - partial;
  const status = confirmed === entries.length ? "DONE" : confirmed || partial ? "PARTIAL" : "FAILED";
  const reason = status === "DONE" ? null :
    entries.find(x => x.reason)?.reason || (partial ? "discovery_incomplete" : "discovery_read_failed");
  return { status, lastError: reason, coverage: {
    total: entries.length, confirmed, failed, partial, reason,
    retryAt: earliest(entries.map(x => x.retryAt)),
  } };
}
function completionFields(result, { status, lastError, coverage, completedAt }) {
  return { status, lastError, ...(completedAt ? { completedAt, lastProgressAt: completedAt } : {}), result: { ...result, complete: status === "DONE", coverage },
    progress: { percent: status === "DONE" ? 100 : 99, total: coverage.total, current: coverage.confirmed,
      message: status === "DONE" ? "discovery_complete" : status === "PARTIAL" ? "discovery_partial" : "discovery_failed" } };
}

// Source observations belong to a subscriber generation. Neither a sibling fan
// nor a large batch's idempotency key can prove a successful read here.
async function likesStates(db, owner, snapshotRunId, ids) {
  const states = await db.automationContentDiscoveryState.findMany({ where: {
    ...scope(owner), ownerFanId: { in: ids }, sourceKey: "fan_posts", snapshotRunId,
  } });
  const previous = states.filter(row => row.status === "READY" && !row.metadata?.sources && row.metadata?.latestJobId);
  if (!previous.length) return states;
  const jobs = await db.jobInstance.findMany({ where: { ...scope(owner), jobKey: LIKES,
    id: { in: [...new Set(previous.map(row => row.metadata.latestJobId))] } },
    select: { id: true, params: true } });
  const sizes = new Map(jobs.filter(j => j.params?.snapshotRunId === snapshotRunId).map(j => [j.id, j.params]));
  for (const row of previous) row.legacyLimits = sizes.get(row.metadata.latestJobId);
  return states;
}

function likesObservations(state, params) {
  if (!state || state.snapshotRunId !== params.snapshotRunId) return {};
  if (state.metadata?.sources) return state.metadata.sources;
  // The legacy record has no source-specific time. A scan with errors cannot
  // lend the previous successful scan's timestamp to the failed source.
  const errors = state.sourceErrors || [];
  const out = {};
  for (const name of SOURCES) {
    if (state.status === "FAILED" || errors.some(e => e.source === name)) {
      if (state.lastScannedAt) out[name] = { failedAt: state.lastScannedAt.toISOString() };
    } else if (state.status === "READY" && state.lastSuccessAt && !errors.length && state.legacyLimits) {
      out[name] = { acceptedAt: state.lastSuccessAt.toISOString(),
        postLimit: state.legacyLimits.postLimit, contentMaxAgeDays: state.legacyLimits.contentMaxAgeDays };
    }
  }
  return out;
}
function likesNeed(state, params, now) {
  const observations = likesObservations(state, params);
  const needed = [], waits = [], fresh = [];
  for (const name of SOURCES) {
    const row = observations[name];
    const retryAt = instant(row?.failedAt) + retryDelay(row?.retryAfterMs);
    if (retryAt > +now) { waits.push(retryAt); continue; }
    const until = instant(row?.acceptedAt) + params.discoveryFreshnessHours * 3600_000;
    const size = n => name === "videos" ? Math.min(n, 10) : n;
    const covers = size(row?.postLimit) >= size(params.postLimit) && row?.contentMaxAgeDays >= params.contentMaxAgeDays;
    if (!params.force && row?.acceptedAt && !row.failedAt && until > +now && covers) fresh.push(until);
    else needed.push(name);
  }
  return { needed, waits, fresh };
}

function likeReceipt(job, state, fanId, payload, now) {
  const params = job.params || {};
  const observations = { ...likesObservations(state, params) };
  const asked = params.fans?.find(f => f.fanId === fanId)?.sources || SOURCES;
  const errors = Array.isArray(payload.sourceErrors) ? payload.sourceErrors : [];
  // Do not store raw response objects. A failed refresh carries no freshness.
  for (const name of asked) {
    const err = errors.find(e => e.source === name);
    observations[name] = err
      ? { failedAt: now.toISOString(), retryAfterMs: retryDelay(err.retryAfterMs), code: String(err.code || "read_failed").slice(0, 120),
          status: Number.isSafeInteger(err.status) ? err.status : 0 }
      : { acceptedAt: now.toISOString(), postLimit: params.postLimit, contentMaxAgeDays: params.contentMaxAgeDays };
  }
  const sourceErrors = SOURCES.filter(s => observations[s]?.failedAt).map(source => ({
    source, code: observations[source].code || "read_failed", status: observations[source].status || 0,
  }));
  const pending = likesNeed({ snapshotRunId: params.snapshotRunId, metadata: { sources: observations } },
    { discoveryFreshnessHours: AUTOMATION_RULES.likes.discoveryFreshnessHours.default, ...params, force: false }, now);
  const covered = pending.fresh.length;
  const status = covered === SOURCES.length ? "READY" : covered ? "PARTIAL" : "FAILED";
  return { status, sources: observations, sourceErrors };
}

function likeSummary(state, params, now) {
  const { waits } = likesNeed(state, params, now);
  return { status: state.status, reason: state.sourceErrors?.[0]?.code || null, retryAt: waits.length ? Math.min(...waits) : null };
}

// A new scan of an already acknowledged prefix may legitimately change the
// current fan projection. Keep this job’s own bounded receipts on the job,
// under the same lease fence and transaction as progress and the projection.
async function acknowledgeLike(db, job, fanId, state, now) {
  const params = job.params;
  if (job.jobKey !== LIKES || !Array.isArray(params?.fans)) return;
  const receipts = { ...params.discoveryReceipts, [fanId]: likeSummary(state, params, now) };
  const saved = await db.jobInstance.updateMany({
    where: { ...scope(job), id: job.id, status: "CLAIMED", leaseRevision: job.leaseRevision },
    data: { params: { ...params, discoveryReceipts: receipts } },
  });
  if (!saved.count) conflict();
}

async function likesOutcome(db, job, now) {
  const fans = job.params?.fans || [];
  const receipts = job.params?.discoveryReceipts || {};
  // Pre-release jobs may have accepted a prefix without per-job receipts.
  // Only the matching source job and current generation can prove that prefix.
  const missing = fans.map(f => f.fanId).filter(id => !Object.hasOwn(receipts, id));
  const states = !missing.length ? [] : await db.automationContentDiscoveryState.findMany({ where: { ...scope(job),
    sourceKey: "fan_posts", snapshotRunId: job.params.snapshotRunId, ownerFanId: { in: missing } } });
  const byId = new Map(states.map(s => [s.ownerFanId, s]));
  return outcome(fans.map(f => {
    if (Object.hasOwn(receipts, f.fanId)) return receipts[f.fanId];
    const s = byId.get(f.fanId);
    if (!s || s.metadata?.latestJobId !== job.id) return { status: "FAILED", reason: "discovery_stale_or_missing" };
    return likeSummary(s, job.params, now);
  }));
}

// Caller holds the Likes planning lock. The SQL projects only relevant fan
// identities, not all active job payloads. A queued retry owns the unread tail
// even if its former desktop has gone to sleep.
async function occupiedLikes(db, owner, snapshotRunId, ids, exceptId = null, collect = null) {
  if (!ids.length) return new Set();
  const hits = await db.$queryRawUnsafe(`SELECT DISTINCT f.fan->>'fanId' AS id,
      j.id AS "jobId", j.status, j."leaseUntil", j."nextRunAt",
      j.params->>'discoveryRunId' AS "runId", j.params->'batchIndex' AS "batchIndex",
      jsonb_array_length(j.params->'fans') AS "batchSize"
    FROM "JobInstance" j
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(j.params->'fans')='array'
      THEN j.params->'fans' ELSE '[]'::jsonb END) WITH ORDINALITY AS f(fan,n)
    WHERE j."agencyId"=$1 AND j."creatorId"=$2 AND j."jobKey"='likes_content_discovery'
      AND j.params->>'snapshotRunId'=$3 AND (f.fan->>'fanId')=ANY($4::text[])
      AND (j.status='CLAIMED' OR ($5::text IS NULL AND j.status='SCHEDULED'))
      AND ($5::text IS NULL OR j.id<>$5)
      AND coalesce(j.continuation->>'driverPhase','execute') <> 'complete'
      AND f.n > CASE WHEN coalesce(j.continuation #>> '{jobContinuation,index}', j.continuation->>'index') ~ '^[0-9]{1,6}$'
             THEN coalesce(j.continuation #>> '{jobContinuation,index}', j.continuation->>'index')::int ELSE 0 END`,
    owner.agencyId, owner.creatorId, snapshotRunId, ids, exceptId);
  if (collect) collect.push(...hits);
  return new Set(hits.map(x => x.id));
}

async function retire(db, job, now, reason) {
  if (job.status !== "SCHEDULED") return false;
  const where = { ...scope(job), id: job.id, status: job.status, leaseRevision: job.leaseRevision };
  await db.jobInstance.updateMany({ where,
    data: { status: "CANCELLED", lastError: reason, completedAt: now, leaseRevision: { increment: 1 } } });
  return false;
}
async function admitDiscovery(db, job, claimData, now) {
  if (!isDiscovery(job)) return true;
  if (job.continuation?.driverPhase === "complete") return true;
  // admitAutomationJob already holds the creator commit fence. A pre-upgrade
  // second queued job must not be issued along with an existing owner.
  if (job.jobKey === SFS) {
    const older = await db.jobInstance.findFirst({ where: { ...scope(job), jobKey: SFS,
      id: { not: job.id }, status: { in: ["CLAIMED", "RUNNING"] } }, select: { id: true } });
    if (older) return retire(db, job, now, "discovery_owner_exists");
    const reason = await require("./sfs-discovery-coverage").checkClaim(db, job, now);
    return reason ? retire(db, job, now, reason) : true;
  }
  const params = job.params || {};
  if (!Array.isArray(params.fans) || !params.snapshotRunId) return true;
  await lockDbAdvisoryXact({ db, key: `p12:likes:${job.agencyId}:${job.creatorId}` });
  const snapshot = await db.subscriberDirectoryState.findFirst({ where: { ...scope(job), status: "READY",
    currentRunId: params.snapshotRunId }, select: { currentRunId: true } });
  if (!snapshot) return retire(db, job, now, "discovery_snapshot_replaced");
  const index = position(job.continuation)?.index || 0;
  const tail = params.fans.slice(index);
  if (!tail.length) return true;
  const ids = tail.map(f => f.fanId);
  const occupied = await occupiedLikes(db, job, params.snapshotRunId, ids, job.id);
  const states = await likesStates(db, job, params.snapshotRunId, ids);
  const byId = new Map(states.map(s => [s.ownerFanId, s]));
  const selected = [];
  for (const fan of tail) {
    if (occupied.has(fan.fanId)) continue;
    const state = byId.get(fan.fanId);
    const force = params.force && !(state?.lastScannedAt > job.createdAt);
    const { needed } = likesNeed(state, { discoveryFreshnessHours: AUTOMATION_RULES.likes.discoveryFreshnessHours.default, ...params, force }, now);
    if (needed.length) selected.push({ ...fan, sources: needed });
  }
  if (!selected.length) return retire(db, job, now, "discovery_already_owned_or_covered");
  claimData.params = { ...params, fans: params.fans.slice(0, index).concat(selected) };
  return true;
}

function sfsTargets(job) {
  const current = position(job.continuation);
  if (Array.isArray(current?.usernames)) return current.usernames.map(username => ({
    username, sourcePostIds: current.sourcePostIds?.[username] || [],
  }));
  return job.params?.resumeTargets || [];
}
function assertDiscoveryRenew(job, next) {
  if (!isDiscovery(job) || next === undefined || job.continuation?.driverPhase === "complete") return;
  const previous = position(job.continuation);
  const upcoming = position(next);
  if (isDeepStrictEqual(previous ?? null, upcoming ?? null)) return;
  // Legacy clients checkpoint the initial SFS feed via renew. No keepalive
  // may consume a profile, a fan, or rewind an observed list.
  if (job.jobKey === SFS && !previous && job.params?.resumeTargets) {
    const targets = job.params.resumeTargets;
    if (upcoming?.phase === "profiles" && upcoming.index === 0 &&
        isDeepStrictEqual(upcoming.usernames, targets.map(t => t.username))) return;
  }
  if (job.jobKey === SFS && !previous && !job.params?.resumeTargets) {
    if (upcoming?.phase === "profiles" && upcoming.index === 0 && Array.isArray(upcoming.usernames)
        && upcoming.usernames.length <= 500) return;
    if (next?.driverPhase === "complete" && next.result?.discovered === 0 && next.result?.resolved === 0) return;
  }
  conflict();
}
function assertDiscoveryProgress(job, chunk, next) {
  if (!isDiscovery(job)) return;
  const current = position(job.continuation);
  const index = current?.index || 0;
  const done = next?.driverPhase === "complete";
  if (!chunk) return assertDiscoveryRenew(job, next);
  let size;
  if (job.jobKey === LIKES) {
    const fan = job.params?.fans?.[index];
    if (!fan || fan.fanId !== chunk.fan?.fanId || chunk.kind !== "likes_content_page" ||
      job.params.snapshotRunId !== chunk.snapshotRunId) conflict();
    if (chunk.sources && !isDeepStrictEqual(chunk.sources, fan.sources || SOURCES)) conflict();
    if (!Array.isArray(chunk.sourceErrors) || !Array.isArray(chunk.posts) ||
      chunk.sourceErrors.some(x => !SOURCES.includes(x?.source))) conflict();
    size = job.params.fans.length;
  } else {
    const targets = sfsTargets(job);
    if (chunk.kind === "sfs_target_feed") {
      if (targets.length || current || !isDeepStrictEqual(chunk.usernames, done ? [] : position(next)?.usernames)) conflict();
      return assertDiscoveryRenew(job, next);
    }
    const username = targets[index]?.username;
    if (!username || !["sfs_target_error", "sfs_target_profile"].includes(chunk.kind)
      || (chunk.username && chunk.username !== username)) conflict();
    size = targets.length;
    if (!done && !isDeepStrictEqual(position(next)?.usernames, targets.map(t => t.username))) conflict();
  }
  if (done ? index + 1 !== size : index + 1 !== position(next)?.index || index + 1 >= size) conflict();
}
module.exports = {
  isDiscovery, scope, stateKey, instant, earliest, outcome, completionFields,
  likesStates, likesNeed, likeReceipt, acknowledgeLike, likesOutcome, occupiedLikes, retryDelay,
  admitDiscovery, assertDiscoveryRenew, assertDiscoveryProgress, sfsTargets, position,
  SOURCES, RETRY_MS,
};
