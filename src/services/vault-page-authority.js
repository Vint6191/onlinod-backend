"use strict";

// All callers already hold both the catalog and current lease locks. Only the
// observed source page crosses the wire. Counters come from the locked row.
const { mediaOffset } = require("./media-read-page");
const RETRIES = 3;
const WAIT_MS = 1500;

function invalid(message, code = "VAULT_SOURCE_PAGE_INVALID") {
  throw Object.assign(new Error(message), { status: 409, code, retryable: false });
}

// Called under the catalog owner lock and the same JobInstance row lock.
// A legacy offset is never evidence of how many distinct rows were staged.
async function verifyStaging(db, job, checkpoint) {
  if (job.params?.mode !== "full") return { valid: true, count: 0 };
  const { agencyId, creatorId, id: jobId } = job;
  if (!jobId || !agencyId || !creatorId) return { valid: false, count: 0 };
  const count = await db.mediaLibraryScanItem.count({ where: { agencyId, creatorId, jobId } });
  const envelope = job.continuation;
  const terminal = checkpoint !== undefined || envelope?.driverPhase === "complete";
  const point = checkpoint ?? (terminal ? envelope.result : envelope?.driverPhase === "execute"
    ? envelope.jobContinuation : envelope) ?? {};
  if (point.stagedCount !== undefined) return { valid: point.stagedCount === count, count };
  // A current full traversal always records a size, except before its first
  // page. Do not silently reinterpret a corrupt current checkpoint as legacy.
  if (!terminal && (!point.phase || point.phase === "lists"))
    return { valid: count === 0 && !point.scanned, count };
  if (job.params?.catalogGeneration || (point.mode && point.mode !== "full"))
    return { valid: false, count };
  // For a legacy owner with no distinct count, only an exact one-to-one
  // match is provable. Ambiguous duplicates are retained for inspection.
  const empty = terminal
    ? point.expectedMediaCount === 0 && point.sourceIncomplete !== true && !point.pages
    : point.offset === 0 && point.pages === 0;
  return { valid: (terminal || point.phase === "media") && point.scanned === count && (count > 0 || empty), count };
}

const STAGING_ERROR = "VAULT_CATALOG_STAGING_INCOMPLETE: saved scan data is incomplete. Start a new full scan.";
async function failStaging(db, job, now) {
  const changed = await db.jobInstance.updateMany({
    where: { id: job.id, agencyId: job.agencyId, creatorId: job.creatorId, status: job.status, leaseRevision: job.leaseRevision },
    data: {
      status: "FAILED", completedAt: now, lastError: STAGING_ERROR, lastProgressAt: now,
      result: { published: false, sourceIncomplete: true, incompleteReason: STAGING_ERROR },
      progress: { message: STAGING_ERROR }, leaseUntil: null, claimedAt: null, claimedByDeviceId: null,
      leaseTokenHash: null, leaseRevision: { increment: 1 }, workId: null,
    },
  });
  if (changed.count !== 1) invalid("Vault job no longer owns the checkpoint", "VAULT_CHECKPOINT_CONFLICT");
  await require("./vault-unsorted-service").recordVaultUnsortedFailure({
    db, job, error: STAGING_ERROR, terminal: true, preserveStaging: true,
  });
  return { vaultStagingFailure: true };
}

function assertPublishedState(outcome) {
  // Throw only after the failure projection and job have committed.
  if (outcome?.vaultStagingFailure) invalid(STAGING_ERROR, "VAULT_CATALOG_STAGING_INCOMPLETE");
}

function cursorOf(job) {
  const envelope = job.continuation;
  const cursor = envelope?.driverPhase === "execute" ? envelope.jobContinuation : envelope;
  if (!cursor) return { phase: "lists", offset: 0, pages: 0, pageRevision: 0, customFolderIds: [] };
  if (!["lists", "media"].includes(cursor.phase) ||
      !Number.isSafeInteger(cursor.offset) || cursor.offset < 0 ||
      !Number.isSafeInteger(cursor.pages) || cursor.pages < 0 ||
      !Number.isSafeInteger(cursor.pageRevision ?? 0) || (cursor.pageRevision ?? 0) < 0 ||
      (cursor.phase === "media" && (!cursor.messagesFolderId ||
        ![cursor.scanned, cursor.expectedCount ?? 0, cursor.knownStreak ?? 0, cursor.emptyTailAttempts ?? 0]
          .every(value => Number.isSafeInteger(value) && value >= 0)))) {
    invalid("Vault checkpoint is unavailable", "VAULT_CHECKPOINT_INVALID");
  }
  return cursor;
}

function remaining(continuation, now) {
  const cursor = continuation?.driverPhase === "execute" ? continuation.jobContinuation : continuation;
  if (!cursor?.retryAt) return 0;
  const at = Date.parse(cursor.retryAt);
  if (!Number.isFinite(at)) invalid("Invalid Vault retry deadline", "VAULT_CHECKPOINT_INVALID");
  return Math.min(WAIT_MS, Math.max(0, at - now.getTime()));
}

function validateSource(cursor, chunk) {
  if ((typeof chunk?.hasMore !== "boolean" && !(cursor.phase === "media" && chunk?.hasMore === null)) ||
      chunk.sourceOffset !== cursor.offset ||
      chunk.sourceRevision !== (cursor.pageRevision ?? 0) ||
      (cursor.phase === "media"
        ? chunk.kind !== "vault_unsorted_media_page" || chunk.messagesFolderId !== cursor.messagesFolderId
        : chunk.kind !== "vault_unsorted_lists_page")) {
    invalid("Vault page does not match its source checkpoint");
  }
}

function listTransition(job, cursor, chunk, mode) {
  const { rawCount, folders, hasMore } = chunk;
  if (!Number.isSafeInteger(rawCount) || rawCount < 0 || rawCount > 200 ||
      !Array.isArray(folders) || folders.length > rawCount || (hasMore && !rawCount)) {
    invalid("Invalid Vault folder page");
  }
  const preferred = job.params?.preferredMessagesFolderId;
  const custom = new Set(cursor.customFolderIds || []);
  let best = cursor.bestFolder;
  for (const folder of folders) {
    const { id, score, expectedCount, isCustom } = folder || {};
    if (!id || typeof id !== "string" || id.length > 240 || !Number.isSafeInteger(score) ||
        !Number.isSafeInteger(expectedCount) || expectedCount < 0) invalid("Invalid Vault folder");
    if (isCustom) { custom.add(id); continue; }
    if (!best || score > best.score || (score === best.score &&
        (expectedCount > best.expectedCount || (expectedCount === best.expectedCount && id === preferred && best.id !== preferred)))) {
      best = { id, score, expectedCount };
    } else if (best.id === id) {
      best = { ...best, expectedCount: Math.max(best.expectedCount, expectedCount) };
    }
  }
  const base = { mode, ...(mode === "full" ? { stagedCount: 0 } : {}), customFolderIds: [...custom], pageRevision: (cursor.pageRevision ?? 0) + 1 };
  if (hasMore) {
    const pages = cursor.pages + 1;
    return {
      kind: "vault_unsorted_lists_page", runAfterMs: 150,
      jobContinuationOverride: { ...base, phase: "lists", offset: mediaOffset(cursor.offset + rawCount), pages, bestFolder: best ?? null },
      progress: { current: pages, percent: Math.min(20, pages), message: `Unsorted: reading Vault folders · page ${pages}` },
    };
  }
  if (!best || best.score <= 0) invalid("Messages source folder not found in Vault lists", "VAULT_SOURCE_FOLDER_MISSING");
  return {
    kind: "vault_unsorted_begin", runAfterMs: 0,
    jobContinuationOverride: { ...base, phase: "media", offset: 0, pages: 0, scanned: 0, knownStreak: 0,
      messagesFolderId: best.id, expectedCount: best.expectedCount, emptyTailAttempts: 0 },
    progress: { current: 0, percent: 20, message: `Unsorted: Messages folder found · ${custom.size} custom folders` },
  };
}

function mediaTransition({ cursor, chunk, mode, items, knownStreak, stagedCount, knownLimit, maxPages, pageLimit, now }) {
  const hasMore = chunk.hasMore ?? items.length >= pageLimit;
  const scanned = cursor.scanned + items.length;
  const expectedCount = cursor.expectedCount || 0;
  const observed = mode === "full" ? stagedCount : scanned;
  const short = expectedCount > 0 && observed < expectedCount;
  const emptyAnomaly = !items.length && (short || hasMore);
  const emptyAttempts = cursor.emptyTailAttempts ?? 0;
  const retry = emptyAnomaly && emptyAttempts < RETRIES;
  const pages = cursor.pages + (items.length ? 1 : 0);
  const known = mode === "incremental" && knownStreak >= knownLimit;
  const maximum = pages >= maxPages;
  // Each retry has a new revision even though it reads the same offset.
  // Neither the lease retry budget nor a media page is spent on an empty retry.
  const complete = !retry && (known || maximum || !items.length || (!hasMore && !short));
  const incomplete = complete && !known && (emptyAnomaly || short || (maximum && hasMore));
  const reason = incomplete
    ? `Messages catalog incomplete: expected ${expectedCount}, received ${observed}; previous catalog rows preserved`
    : null;
  const pageRevision = (cursor.pageRevision ?? 0) + 1;
  const counters = { pages, scanned, knownStreak, pageRevision, ...(mode === "full" ? { stagedCount } : {}) };
  const progress = {
    current: scanned, ...(expectedCount ? { total: expectedCount } : {}),
    percent: complete ? 100 : Math.min(99, expectedCount ? Math.max(20, Math.round(scanned * 100 / expectedCount)) : 20 + pages),
    message: reason || (retry ? `Unsorted: empty page, retry ${emptyAttempts + 1}/${RETRIES}` : `Unsorted: ${scanned} media checked · page ${pages}`),
  };
  if (complete) return {
    kind: chunk.kind, completeAfterCommit: true, progress,
    completionResult: {
      ...counters, mode, expectedMediaCount: expectedCount, messagesFolderId: cursor.messagesFolderId,
      stoppedReason: known ? `known_streak_${knownLimit}` : maximum ? "max_pages" :
        emptyAnomaly ? "empty_retries_exhausted" : !hasMore ? "of_has_more_false" : "empty_page",
      sourceIncomplete: incomplete, incompleteReason: reason,
    },
  };
  let offset = cursor.offset;
  if (items.length) {
    const next = mediaOffset(chunk.nextOffset ?? cursor.offset + items.length);
    if (next < cursor.offset || (hasMore && next === cursor.offset)) invalid("Vault source offset stalled");
    offset = mediaOffset(!hasMore && short ? Math.max(next, cursor.offset + items.length) : next);
  }
  return {
    kind: chunk.kind, progress, runAfterMs: retry ? WAIT_MS : 250,
    jobContinuationOverride: { ...cursor, ...counters, mode, offset,
      emptyTailAttempts: retry ? emptyAttempts + 1 : 0,
      retryAt: retry ? new Date(now.getTime() + WAIT_MS).toISOString() : null },
  };
}
module.exports = { verifyStaging, failStaging, assertPublishedState, cursorOf, validateSource, remaining, listTransition, mediaTransition, invalid };
