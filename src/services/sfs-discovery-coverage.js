"use strict";
const { discoveryPart } = require("./discovery-run");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { scope, stateKey, earliest, outcome, retryDelay, instant, sfsTargets, position } = require("./discovery-coverage");

// One bounded directory per creator, separate from the per-profile receipts.
// A username is a feed lookup within one immutable search. It is never used to
// merge candidates: that workflow is still identified by targetUserId.
const { AUTOMATION_RULES } = require("./automation-settings-contract");
const DIRECTORY = "sfs_directory";
const PROFILE = "sfs_profile";
const generation = job => job.params?.sfsDirectoryId || job.id;
const expiry = (at, hours) => instant(at) + hours * 3600_000;
function directory(db, owner) {
  return db.automationContentDiscoveryState.findFirst({ where: { ...scope(owner),
    ownerFanId: owner.creatorId, sourceKey: DIRECTORY } });
}
async function store(db, owner, subject, sourceKey, data) {
  return db.automationContentDiscoveryState.upsert({
    where: stateKey(owner.creatorId, subject, sourceKey),
    create: { ...scope(owner), sourceKey, ownerFanId: subject, ...data },
    update: data,
  });
}

function targetList(targets) {
  if (targets.length > 500 || new Set(targets.map(t => t.username)).size !== targets.length ||
      targets.some(t => !/^[a-z0-9_.-]{2,80}$/i.test(t.username) || !Array.isArray(t.sourcePostIds)
        || t.sourcePostIds.length > 100 || t.sourcePostIds.some(x => typeof x !== "string" || x.length > 160))) {
    throw Object.assign(new Error("SFS_DISCOVERY_DIRECTORY_INVALID"), { status: 409, code: "SFS_DISCOVERY_DIRECTORY_INVALID" });
  }
  return targets;
}
async function acceptFeed(db, job, targets, now) {
  const current = await directory(db, job);
  if (current?.snapshotRunId === generation(job)) return current;
  if (job.params?.resumeTargets) {
    throw Object.assign(new Error("SFS_DISCOVERY_DIRECTORY_REPLACED"), { status: 409, code: "SFS_DISCOVERY_DIRECTORY_REPLACED" });
  }
  return store(db, job, job.creatorId, DIRECTORY, {
    status: "SCANNING", lastScannedAt: now, lastSuccessAt: null, contentCount: targets.length,
    snapshotRunId: generation(job), metadata: { wallScanPosts: job.params?.wallScanPosts, targets: targetList(targets) },
  });
}
async function acceptProfile(db, job, payload, candidate) {
  const targets = sfsTargets(job);
  const username = targets[position(job.continuation)?.index || 0]?.username;
  if (!username || !job.jobKey) return candidate;
  const now = await dbAuthorityNow({ db });
  await acceptFeed(db, job, targets, now);
  // The profile can have valid returned facts while an even newer observation
  // has already won the projection. Projection writes do not measure coverage.
  const ok = payload.kind === "sfs_target_profile" && (candidate.applied === 1 || candidate.stale === true);
  const code = ok ? null : String(payload.errorCode || "sfs_profile_failed").slice(0,120);
  await store(db, job, username, PROFILE, {
    status: ok ? "READY" : "FAILED", snapshotRunId: generation(job), lastScannedAt: now,
    lastSuccessAt: ok ? now : null, sourceErrors: ok ? [] : [{ source: "profile", code }],
    metadata: { latestJobId: job.id, targetUserId: candidate.targetUserId || null,
      retryAfterMs: ok ? null : retryDelay(payload.retryAfterMs) },
  });
  return candidate;
}
async function profileReceipts(db, owner, header) {
  const targets = header.metadata.targets;
  if (!targets.length) return new Map();
  const rows = await db.automationContentDiscoveryState.findMany({ where: { ...scope(owner), sourceKey: PROFILE,
    snapshotRunId: header.snapshotRunId, ownerFanId: { in: targets.map(t => t.username) } },
    select: { ownerFanId: true, status: true, lastScannedAt: true, lastSuccessAt: true, sourceErrors: true, metadata: true } });
  return new Map(rows.map(row => [row.ownerFanId, row]));
}
// Old executors persisted complete profile counters but no per-profile state.
// A bare DONE, missing counters or a positive deficit is not proof. In
// particular, a cancelled search never creates a suppression interval.
async function legacyExpiry(db, owner, settings, now) {
  const hours = settings.discoveryFreshnessHours || AUTOMATION_RULES.sfs.discoveryFreshnessHours.default;
  const rows = await db.$queryRawUnsafe(`SELECT "completedAt" FROM "JobInstance"
    WHERE "agencyId"=$1 AND "creatorId"=$2 AND "jobKey"='sfs_target_discovery'
      AND status='DONE' AND "completedAt">$3 AND "completedAt"<=$4
      AND NOT (params ? 'sfsDirectoryId')
      AND jsonb_typeof(params->'wallScanPosts')='number'
      AND params->'wallScanPosts'>=to_jsonb($5::int)
      AND jsonb_typeof(result->'discovered')='number'
      AND (result->'discovered')=(result->'resolved')
      AND (result->'discovered')::text ~ '^[0-9]{1,3}$'
      AND (result->'discovered')<=to_jsonb(500)
    ORDER BY "completedAt" DESC LIMIT 1`, owner.agencyId, owner.creatorId,
    new Date(+now - hours * 3600_000), now, settings.wallScanPosts);
  return rows.length ? expiry(rows[0].completedAt, hours) : 0;
}
const afterFailure = row => +row.lastScannedAt + retryDelay(row.metadata?.retryAfterMs);

async function checkClaim(db, job, now) {
  const params = job.params || {};
  const header = await directory(db, job);
  if (params.resumeTargets) {
    if (header?.snapshotRunId !== generation(job)) return "discovery_snapshot_replaced";
    if (header.status === "READY") return "discovery_already_covered";
    return null;
  }
  if (header?.snapshotRunId === generation(job)) return null;
  if (header && header.status !== "READY" && +header.lastScannedAt >= +job.createdAt) return "discovery_snapshot_replaced";
  if (job.continuation && header && +header.lastScannedAt >= +job.createdAt) return "discovery_snapshot_replaced";
  if (header && header.status === "READY" && header.metadata.wallScanPosts >= params.wallScanPosts &&
      (!params.force || +header.lastSuccessAt >= +job.createdAt) &&
      expiry(header.lastSuccessAt, params.discoveryFreshnessHours || AUTOMATION_RULES.sfs.discoveryFreshnessHours.default) > +now) return "discovery_already_covered";
  if (!header && !params.discoveryRunId && !params.force && await legacyExpiry(db, job, params, now) > +now) return "discovery_already_covered";
  return null;
}
async function plan(db, owner, settings, now, force) {
  const active = await db.jobInstance.findFirst({ where: { ...scope(owner), jobKey: "sfs_target_discovery",
    status: { in: ["CLAIMED","SCHEDULED","RUNNING","PUBLISHING"] } },
    select: { id:true, status:true, nextRunAt:true, leaseUntil:true, continuation:true, params:true },
    orderBy: [{ createdAt: "asc" },{ id: "asc" }] });
  if (active) {
    const job = discoveryPart(active, now);
    return { reason:job.reason || "already_running", job, retryAt:job.retryAt };
  }
  const header = await directory(db, owner);
  if (!header) {
    const until = force ? 0 : await legacyExpiry(db, owner, settings, now);
    return until > +now ? { reason: "recently_done", retryAt: new Date(until).toISOString() } : {};
  }
  const hours = settings.discoveryFreshnessHours;
  if (header.status === "READY") {
    const until = expiry(header.lastSuccessAt, hours);
    return !force && header.metadata.wallScanPosts >= settings.wallScanPosts && until > +now
      ? { reason: "recently_done", retryAt: new Date(until).toISOString() } : {};
  }
  const receipts = await profileReceipts(db, owner, header);
  const waits = [], resumeTargets = [];
  for (const target of header.metadata.targets) {
    const row = receipts.get(target.username);
    if (row?.status === "READY" && expiry(row.lastSuccessAt, hours) > +now) continue;
    const retryAt = row?.status === "FAILED" ? afterFailure(row) : 0;
    if (retryAt > +now) waits.push(retryAt);
    else resumeTargets.push(target);
  }
  if (resumeTargets.length) return { sfsDirectoryId: header.snapshotRunId,
    wallScanPosts: header.metadata.wallScanPosts, resumeTargets, deferredCount:waits.length, retryAt:earliest(waits) };
  if (waits.length) return { reason: "retry_wait", deferredCount:waits.length, retryAt: earliest(waits) };
  // The last profile was accepted, but the scan may have been cancelled
  // before its final acknowledgment. A cancellation cannot start a TTL.
  return {};
}

async function finish(db, job, result) {
  const now = await dbAuthorityNow({ db });
  let header = await directory(db, job);
  if (header?.snapshotRunId !== generation(job)) {
    // Old executors used renew for a successful empty feed.
    if (!job.params?.resumeTargets && job.continuation?.driverPhase === "complete" &&
        job.continuation.result?.discovered === 0 && job.continuation.result?.resolved === 0 &&
        result.discovered === 0 && result.resolved === 0) {
      header = await acceptFeed(db, job, [], now);
    } else return outcome([{ status: "FAILED", reason: "sfs_directory_unconfirmed" }]);
  }
  const targets = header.metadata.targets;
  const rows = await profileReceipts(db, job, header);
  const decision = outcome(targets.map(target => {
    const row = rows.get(target.username);
    if (!row) return { status: "FAILED", reason: "sfs_profile_unconfirmed" };
    return { status: row.status, reason: row.sourceErrors?.[0]?.code,
      retryAt: row.status === "FAILED" ? afterFailure(row) : null };
  }));
  const ok = decision.status === "DONE";
  await db.automationContentDiscoveryState.update({ where: { id: header.id, snapshotRunId: generation(job) },
    data: { status: ok ? "READY" : decision.status, lastScannedAt: now, lastSuccessAt: ok ? now : null } });
  return { ...decision, completedAt: now };
}
module.exports = { checkClaim, plan, acceptFeed, acceptProfile, finish };
