"use strict";

// All callers already hold both the catalog and current lease locks. Only the
// observed source page crosses the wire. Counters come from the locked row.
const { createHash } = require("node:crypto");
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

// Exact labels only. Keep in sync with the server's independent source check.
const names = {
  MESSAGES: ['messages', 'message', 'chat', 'chats', 'сообщения', 'сообщение', 'повідомлення',
    'mensajes', 'mensaje', 'mensagens', 'mensagem', 'nachricht', 'nachrichten',
    'messaggi', 'messaggio', 'wiadomości', 'mesaj', 'mesaje', 'berichten', 'bericht',
    'メッセージ', '消息', '讯息'],
  POSTS: ['posts', 'post', 'feed', 'посты', 'публікації', 'публикации', 'publicaciones',
    'publicações', 'beiträge', 'posty', '投稿', '帖子'],
  VAULT: ['vault', 'all', 'all media', 'all_media', 'allmedia', 'unsorted', 'все медиа', 'усі медіа'],
};

function label(value) {
  const key = value.trim().toLowerCase();
  return (Object.keys(names)).find(k => names[k].includes(key));
}

function classifyVaultFolder(folder) {
  const type = folder.type.trim().toLowerCase();
  const byId = label(folder.id);
  const byType = label(type);
  const byName = label(folder.name);
  if (folder.canDelete || folder.canUpdate || type.includes('custom')) {
    return byId || byType ? 'CONFLICT' : 'CUSTOM';
  }
  if (new Set([byId, byType, byName].filter(Boolean)).size > 1) return 'CONFLICT';
  if (type && type !== 'system' && !byType) return byId || byName ? 'CONFLICT' : 'OTHER';
  return byId || byType || (type === 'system' && byName) || 'OTHER';
}

const types = ["photo","video","audio","gif"];
const count = n => Number.isSafeInteger(n) && n >= 0;
const validId = id => typeof id === "string" && id === id.trim() && id.length > 0 && id.length <= 240 && !id.includes("\0");

function validateSource(cursor, chunk, job) {
  const media = cursor.phase === "media";
  const rows = media ? chunk.items : chunk.folders;
  if (job.params?.vaultTraversalAuthorityVersion !== 2 || !validId(job.params.catalogGeneration) ||
      chunk.traversalVersion !== 2 || chunk.catalogGeneration !== job.params.catalogGeneration ||
      (typeof chunk.hasMore !== "boolean" && !(media && chunk.hasMore === null)) ||
      chunk.sourceOffset !== cursor.offset || chunk.sourceRevision !== (cursor.pageRevision ?? 0) ||
      !Array.isArray(rows) || rows.length !== chunk.rawCount ||
      (chunk.nextOffset !== undefined && chunk.nextOffset !== cursor.offset + rows.length) ||
      (media
        ? chunk.kind !== "vault_unsorted_media_page" || chunk.source !== "MESSAGES" || chunk.messagesFolderId !== cursor.messagesFolderId
        : chunk.kind !== "vault_unsorted_lists_page" || chunk.source !== "VAULT")) {
    invalid("Vault page does not match its source checkpoint");
  }
  mediaOffset(cursor.offset + rows.length);
}

function folderEvidence(folder) {
  const { id, name, type, canDelete, canUpdate, source, isCustom, countKnown, countBasis, expectedCount, typeCounts } = folder || {};
  if (!validId(id) || typeof type !== "string" || typeof name !== "string" ||
      typeof canDelete !== "boolean" || typeof canUpdate !== "boolean" ||
      source === "CONFLICT" || classifyVaultFolder(folder) !== source || isCustom !== (source === "CUSTOM"))
    invalid("Inconsistent Vault folder identity");
  if (!typeCounts || typeof typeCounts !== "object" || Array.isArray(typeCounts) ||
      Object.entries(typeCounts).some(([key,n]) => !types.includes(key) || !count(n)) ||
      !["total","types","unknown","conflict"].includes(countBasis) ||
      countKnown !== ["total","types"].includes(countBasis) ||
      (countKnown ? !count(expectedCount) : expectedCount !== null))
    invalid("Invalid Vault count evidence");
  const sum = Object.values(typeCounts).reduce((a,b) => a+b, 0);
  const all = Object.keys(typeCounts).length === types.length;
  const conflict = countBasis === "conflict" || !count(sum) || (countBasis === "types" && !all) ||
    (countKnown && (all ? sum !== expectedCount : sum > expectedCount));
  return { id, countKnown, expectedCount, typeCounts, countBasis, conflict,
    identity: [name, type, canDelete, canUpdate] };
}

function listTransition(job, cursor, chunk, mode, now) {
  const { rawCount, folders, hasMore } = chunk;
  if (rawCount > Math.min(200, job.params.listsLimit ?? 100) || cursor.pages >= 1000)
    invalid("Vault list traversal limit reached");
  const pageRevision = (cursor.pageRevision ?? 0) + 1;
  if (hasMore && !rawCount) {
    const attempts = cursor.emptyTailAttempts ?? 0;
    if (attempts >= RETRIES) invalid("Empty folder retries exhausted", "VAULT_FOLDER_RETRIES_EXHAUSTED");
    return { kind: chunk.kind, runAfterMs: WAIT_MS,
      jobContinuationOverride: { ...cursor, pageRevision, emptyTailAttempts: attempts + 1, retryAt: new Date(now.getTime()+WAIT_MS).toISOString() },
      progress: { current: cursor.pages, message: "Unsorted: retrying empty folder page" } };
  }
  const custom = new Set(cursor.customFolderIds || []);
  const system = new Set(cursor.systemFolderIds || []);
  const unknown = new Set(cursor.otherFolderIds || []);
  // Keep compact identity digests only while paginating the directory.
  const identities = new Map(cursor.folderIdentities || []);
  let candidate = cursor.candidate;
  for (const folder of folders) {
    const evidence = folderEvidence(folder);
    const { id, source, isCustom } = folder;
    const identity = createHash("sha256").update(JSON.stringify([source,evidence.identity,
      evidence.countBasis,evidence.expectedCount,...types.map(key => evidence.typeCounts[key])])).digest("base64url");
    if (identities.has(id) && identities.get(id) !== identity)
      invalid("Conflicting repeated Vault folder", "VAULT_SOURCE_FOLDER_AMBIGUOUS");
    identities.set(id,identity);
    const target = isCustom ? custom : source === "OTHER" && folder.type.trim().toLowerCase() !== "system" ? unknown : system;
    if ([custom, unknown, system].some(set => set !== target && set.has(id)) ||
        (candidate?.id === id && source !== "MESSAGES"))
      invalid("Conflicting Vault folder identity");
    if (source === "MESSAGES") {
      if ((candidate && candidate.id !== id) || (!candidate && system.has(id)))
        invalid("Ambiguous Vault Messages folder", "VAULT_SOURCE_FOLDER_AMBIGUOUS");
      candidate = evidence;
    }
    target.add(id);
  }
  const base = { mode, ...(mode === "full" ? { stagedCount: 0 } : {}), customFolderIds: [...custom],
    systemFolderIds: [...system], otherFolderIds: [...unknown], pageRevision };
  if (hasMore) {
    const pages = cursor.pages + 1;
    return {
      kind: chunk.kind, runAfterMs: 150,
      jobContinuationOverride: { ...base, phase: "lists", offset: mediaOffset(cursor.offset + rawCount), pages, folderIdentities: [...identities], candidate: candidate ?? null },
      progress: { current: pages, percent: Math.min(20, pages), message: `Unsorted: reading Vault folders · page ${pages}` },
    };
  }
  if (!candidate) invalid("Messages source folder not found in Vault lists", "VAULT_SOURCE_FOLDER_MISSING");
  return {
    kind: "vault_unsorted_begin", runAfterMs: 0,
    jobContinuationOverride: { ...base, phase: "media", offset: 0, pages: 0, scanned: 0, knownStreak: 0,
      messagesFolderId: candidate.id, expectedCount: candidate.expectedCount, countKnown: candidate.countKnown,
      countBasis: candidate.countBasis, typeCounts: candidate.typeCounts, sourceIncomplete: candidate.conflict, emptyTailAttempts: 0 },
    progress: { current: 0, percent: 20, message: `Unsorted: Messages folder found · ${custom.size} custom folders` },
  };
}

function mediaTransition({ cursor, chunk, mode, items, knownStreak, stagedCount, knownLimit, maxPages, pageLimit, now }) {
  const hasMore = chunk.hasMore ?? items.length >= pageLimit;
  const scanned = cursor.scanned + items.length;
  const { expectedCount, countKnown, typeCounts = {}, observedTypes = {} } = cursor;
  const observed = mode === "full" ? stagedCount : scanned;
  const short = countKnown && observed < expectedCount;
  const emptyAnomaly = !items.length && (short || hasMore);
  const emptyAttempts = cursor.emptyTailAttempts ?? 0;
  const retry = emptyAnomaly && emptyAttempts < RETRIES;
  const pages = cursor.pages + (items.length ? 1 : 0);
  const known = mode === "incremental" && knownStreak >= knownLimit;
  const maximum = pages >= maxPages;
  const complete = !retry && (known || maximum || !items.length || (!hasMore && !short));
  const confirmedEnd = chunk.hasMore === false && !emptyAnomaly && !short;
  const wrongTypes = types.some(t => typeCounts[t] !== undefined && typeCounts[t] !== (observedTypes[t] || 0));
  const incomplete = complete && (cursor.sourceIncomplete === true || !countKnown || !confirmedEnd ||
    expectedCount !== observed || wrongTypes);
  const issue = !countKnown ? "total is unavailable" : wrongTypes ? "type counts disagree" :
    cursor.sourceIncomplete ? "contradictory observations" : !confirmedEnd ? "unconfirmed end" : "count mismatch";
  const reason = incomplete
    ? `Messages catalog incomplete (${issue}): expected ${expectedCount ?? "?"}, received ${observed}; previous catalog rows preserved`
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
      ...counters, mode, expectedMediaCount: expectedCount ?? null, messagesFolderId: cursor.messagesFolderId,
      traversalVersion: 2, sourceKind: "MESSAGES", catalogGeneration: chunk.catalogGeneration, confirmedEnd,
      countKnown: countKnown === true, countBasis: cursor.countBasis, typeCounts, observedTypes,
      stoppedReason: known ? `known_streak_${knownLimit}` : emptyAnomaly ? "empty_retries_exhausted" :
        confirmedEnd ? "of_has_more_false" : maximum ? "max_pages" : "unconfirmed_end",
      sourceIncomplete: incomplete, incompleteReason: reason,
    },
  };
  return {
    kind: chunk.kind, progress, runAfterMs: retry ? WAIT_MS : 250,
    jobContinuationOverride: { ...cursor, ...counters, mode, offset: mediaOffset(cursor.offset + items.length),
      // A later page may fill the gap but cannot undo an earlier terminal
      // declaration that disagreed with the confirmed total.
      sourceIncomplete: cursor.sourceIncomplete === true || (short && chunk.hasMore === false),
      emptyTailAttempts: retry ? emptyAttempts + 1 : 0,
      retryAt: retry ? new Date(now.getTime() + WAIT_MS).toISOString() : null },
  };
}
module.exports = { verifyStaging, failStaging, assertPublishedState, cursorOf, validateSource, remaining, listTransition, mediaTransition, invalid, validId };
