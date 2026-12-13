"use strict";
const { mediaOffset, readMediaPage } = require("./media-read-page");
const { runDbTransaction } = require("./db-transaction-service");
const crypto = require("node:crypto");
const authority = require("./vault-catalog-authority");
const { deriveJobPhase } = require("./job-phase");
const { dbAuthorityNow } = require("./db-time-authority-service");
const prisma = require("../prisma");
const { scheduleJobNow } = require("./job-scheduler");
const { reschedulePlannedJob } = require("./job-planning-repository");

const VAULT_UNSORTED_JOB_KEY = "vault_unsorted_scan";
const VAULT_UNSORTED_PAGE_SIZE = 40;
const VAULT_UNSORTED_LISTS_PAGE_SIZE = 100;
const VAULT_UNSORTED_KNOWN_STREAK = 80;
const VAULT_UNSORTED_MAX_PAGES = 10_000;
const ACTIVE_JOB_STATUSES = ["SCHEDULED", "CLAIMED"];

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function clean(value, max = 500) {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, max) : "";
}
function integer(value, fallback = 0, min = 0, max = Number.MAX_SAFE_INTEGER) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}
function uniqueStrings(values, limit = 100_000) {
  const out = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const id = clean(value, 240);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= limit) break;
  }
  return out;
}
function iso(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
function normalizeMode(value) {
  return value === "full" ? "full" : "incremental";
}
function normalizeStatus(value) {
  const status = clean(value, 40).toUpperCase();
  if (["QUEUED", "RUNNING", "PAUSED", "COMPLETED", "FAILED", "CANCELLED"].includes(status)) return status;
  return "IDLE";
}
function snapshotPayload(snapshot, patch = {}) {
  const payload = object(snapshot?.payload);
  const scan = object(payload.scan);
  return {
    schema: 3,
    kind: "vault_unsorted_snapshot",
    messagesFolderId: clean(patch.messagesFolderId ?? payload.messagesFolderId, 240),
    updatedAt: patch.updatedAt || new Date().toISOString(),
    lastFullScanAt: patch.lastFullScanAt === undefined ? (payload.lastFullScanAt || null) : patch.lastFullScanAt,
    lastIncrementalScanAt: patch.lastIncrementalScanAt === undefined ? (payload.lastIncrementalScanAt || null) : patch.lastIncrementalScanAt,
    lastMergeScanAt: patch.lastMergeScanAt === undefined ? (payload.lastMergeScanAt || null) : patch.lastMergeScanAt,
    scan: {
      status: normalizeStatus(patch.scanStatus ?? scan.status),
      mode: normalizeMode(patch.mode ?? scan.mode),
      jobId: clean(patch.jobId ?? scan.jobId, 240) || null,
      pages: integer(patch.pages ?? scan.pages),
      scanned: integer(patch.scanned ?? scan.scanned),
      knownStreak: integer(patch.knownStreak ?? scan.knownStreak),
      expectedCount: integer(patch.expectedCount ?? scan.expectedCount),
      published: patch.published === undefined ? (scan.published !== false) : patch.published === true,
      publicationMode: ["exact", "merge"].includes(clean(patch.publicationMode ?? scan.publicationMode, 20))
        ? clean(patch.publicationMode ?? scan.publicationMode, 20)
        : null,
      catalogVerified: patch.catalogVerified === undefined
        ? (scan.catalogVerified === undefined ? Boolean(payload.lastFullScanAt) : scan.catalogVerified === true)
        : patch.catalogVerified === true,
      warning: patch.warning === undefined ? (scan.warning || null) : patch.warning,
      startedAt: patch.startedAt === undefined ? (scan.startedAt || null) : patch.startedAt,
      completedAt: patch.completedAt === undefined ? (scan.completedAt || null) : patch.completedAt,
      lastError: patch.lastError === undefined ? (scan.lastError || null) : patch.lastError,
    },
  };
}
function publicJob(job, now) {
  if (!job) return null;
  return {
    id: job.id,
    ...deriveJobPhase(job, now),
    progress: job.progress || null,
    continuation: job.continuation || null,
    attempts: job.attempts,
    priority: job.priority,
    lastError: job.lastError || null,
    createdAt: iso(job.createdAt),
    updatedAt: iso(job.updatedAt),
    completedAt: iso(job.completedAt),
  };
}
function publicSnapshot(snapshot) {
  if (!snapshot) return null;
  const payload = snapshotPayload(snapshot);
  return {
    id: snapshot.id,
    creatorId: snapshot.creatorId,
    itemsCount: snapshot.itemsCount,
    unsortedCount: snapshot.unsortedCount,
    sortedCount: snapshot.sortedCount,
    messagesFolderId: payload.messagesFolderId,
    capturedAt: iso(snapshot.capturedAt),
    updatedAt: iso(snapshot.updatedAt),
    lastFullScanAt: payload.lastFullScanAt || null,
    lastIncrementalScanAt: payload.lastIncrementalScanAt || null,
    lastMergeScanAt: payload.lastMergeScanAt || null,
    scan: payload.scan,
  };
}
async function loadActiveJob(db, creatorId) {
  return db.jobInstance.findFirst({
    where: { creatorId, jobKey: VAULT_UNSORTED_JOB_KEY, status: { in: ACTIVE_JOB_STATUSES } },
    orderBy: [{ priority: "desc" }, { createdAt: "desc" }],
  });
}
async function counts(db, agencyId, creatorId) {
  const [itemsCount, unsortedCount] = await Promise.all([
    db.creatorMediaAsset.count({ where: { agencyId, creatorId, catalogActive: true } }),
    db.creatorMediaAsset.count({ where: { agencyId, creatorId, catalogActive: true, sortingStatus: "UNSORTED" } }),
  ]);
  return { itemsCount, unsortedCount, sortedCount: Math.max(0, itemsCount - unsortedCount) };
}
async function updateSnapshot(db, { agencyId, creatorId, userId = null, patch = {}, countOverride = null }) {
  const current = await db.vaultUnsortedSnapshot.findUnique({
    where: { agencyId_creatorId: { agencyId, creatorId } },
  });
  const nextCounts = countOverride || await counts(db, agencyId, creatorId);
  const payload = snapshotPayload(current, patch);
  if (typeof db.$queryRawUnsafe === "function" && ["COMPLETED", "FAILED"].includes(patch.scanStatus)) {
    const key = { agencyId, creatorId };
    const owner = await authority.readOwner(db, key);
    if (owner && (owner.status !== "ACTIVE" || owner.jobId !== patch.jobId))
      throw authority.conflict("A later catalog decision already owns the snapshot");
    if (patch.jobId) {
      const previous = owner || { decisionRevision: "0", generation: "legacy:" + patch.jobId, jobId: patch.jobId };
      await authority.writeDecision(db, key, previous, { ...previous, status: patch.scanStatus });
    }
  }
  return db.vaultUnsortedSnapshot.upsert({
    where: { agencyId_creatorId: { agencyId, creatorId } },
    create: {
      agencyId,
      creatorId,
      payload,
      ...nextCounts,
      updatedByUserId: userId || null,
      capturedAt: new Date(),
    },
    update: {
      payload,
      ...nextCounts,
      updatedByUserId: userId || undefined,
      capturedAt: new Date(),
    },
  });
}

/**
 * A running page checkpoint must not perform several snapshot round trips.
 * Full scans write to staging, so published counts cannot change until final
 * publication and are intentionally left untouched. Incremental scans mutate
 * the published catalog; one indexed aggregate inside the snapshot UPDATE
 * refreshes those counts exactly without separate COUNT/read/upsert queries.
 */
async function updateRunningSnapshotProgress(db, {
  agencyId,
  creatorId,
  userId = null,
  mode,
  jobId,
  messagesFolderId,
  pages,
  scanned,
  knownStreak,
  expectedCount,
}) {
  const normalizedMode = normalizeMode(mode);
  const updatedAt = new Date().toISOString();

  if (typeof db.$executeRawUnsafe === "function") {
    const recountPublishedCatalog = normalizedMode === "incremental";
    const countCte = recountPublishedCatalog ? `
      WITH catalog_counts AS (
        SELECT
          COUNT(*)::integer AS "itemsCount",
          COUNT(*) FILTER (WHERE "sortingStatus" = 'UNSORTED')::integer AS "unsortedCount"
        FROM "CreatorMediaAsset"
        WHERE "agencyId" = $1
          AND "creatorId" = $2
          AND "catalogActive" = true
      )
    ` : "";
    const countAssignments = recountPublishedCatalog ? `,
        "itemsCount" = catalog_counts."itemsCount",
        "unsortedCount" = catalog_counts."unsortedCount",
        "sortedCount" = GREATEST(0, catalog_counts."itemsCount" - catalog_counts."unsortedCount")
    ` : "";
    const countFrom = recountPublishedCatalog ? "FROM catalog_counts" : "";
    const updatedRows = await db.$executeRawUnsafe(`
      ${countCte}
      UPDATE "VaultUnsortedSnapshot"
      SET
        "payload" = (
          jsonb_set(
            jsonb_set(
              COALESCE("payload", '{}'::jsonb),
              '{messagesFolderId}',
              to_jsonb($3::text),
              true
            ),
            '{updatedAt}',
            to_jsonb($4::text),
            true
          )
          || jsonb_build_object(
            'scan',
            COALESCE("payload"->'scan', '{}'::jsonb)
            || jsonb_build_object(
              'status', 'RUNNING',
              'mode', $5::text,
              'jobId', $6::text,
              'pages', $7::integer,
              'scanned', $8::integer,
              'knownStreak', $9::integer,
              'expectedCount', $10::integer,
              'published', false,
              'lastError', NULL
            )
          )
        ),
        "updatedByUserId" = COALESCE(NULLIF($11::text, ''), "updatedByUserId"),
        "capturedAt" = NOW(),
        "updatedAt" = NOW()
        ${countAssignments}
      ${countFrom}
      WHERE "agencyId" = $1 AND "creatorId" = $2
    `,
    agencyId,
    creatorId,
    clean(messagesFolderId, 240),
    updatedAt,
    normalizedMode,
    clean(jobId, 240),
    integer(pages),
    integer(scanned),
    integer(knownStreak),
    integer(expectedCount),
    clean(userId, 240) || null);
    if (Number(updatedRows) > 0) return null;
  }

  // Portable fallback for tests/non-Postgres adapters and self-healing if an
  // old job somehow resumes after its snapshot row was deleted.
  return updateSnapshot(db, {
    agencyId,
    creatorId,
    userId,
    patch: {
      scanStatus: "RUNNING",
      mode: normalizedMode,
      jobId,
      messagesFolderId,
      pages,
      scanned,
      knownStreak,
      expectedCount,
      published: false,
      lastError: null,
    },
  });
}

async function reconcileOrphanedSnapshot(db, { agencyId, creatorId, snapshot, activeJob }) {
  if (!snapshot || activeJob) return snapshot;
  const payload = snapshotPayload(snapshot);
  const scanStatus = normalizeStatus(payload.scan.status);
  if (!["RUNNING", "QUEUED"].includes(scanStatus)) return snapshot;

  // A snapshot is a projection of a durable JobInstance, never an independent
  // lock. Older failures could leave scan.status=RUNNING after the job had
  // already become terminal or disappeared. That stale flag masked dialog
  // history forever and made the UI claim that two scanners were active.
  const jobId = clean(payload.scan.jobId, 240);
  const findUnique = db.jobInstance && typeof db.jobInstance.findUnique === "function"
    ? db.jobInstance.findUnique.bind(db.jobInstance)
    : null;
  if (!jobId || !findUnique) return snapshot;

  const job = await findUnique({ where: { id: jobId } });
  if (job && ((job.creatorId && job.creatorId !== creatorId) || (job.agencyId && job.agencyId !== agencyId)
      || (job.jobKey && job.jobKey !== VAULT_UNSORTED_JOB_KEY))) return snapshot;
  if (job && ACTIVE_JOB_STATUSES.includes(String(job.status || "").toUpperCase())) return snapshot;

  const result = object(job?.result);
  const progress = object(job?.progress);
  const mode = normalizeMode(result.mode || job?.params?.mode || payload.scan.mode);
  const completedAt = iso(job?.completedAt) || new Date().toISOString();
  let patch;
  if (String(job?.status || "").toUpperCase() === "DONE") {
    const publicationMode = clean(result.publicationMode, 20) === "exact" ? "exact" : "merge";
    const exactFullPublication = mode === "full" && publicationMode === "exact";
    patch = {
      scanStatus: "COMPLETED",
      mode,
      jobId,
      pages: integer(result.pages ?? progress.pages ?? payload.scan.pages),
      scanned: integer(result.scanned ?? progress.current ?? progress.scanned ?? payload.scan.scanned),
      knownStreak: integer(result.knownStreak ?? progress.knownStreak ?? payload.scan.knownStreak),
      published: true,
      publicationMode: mode === "full" ? publicationMode : "merge",
      ...(exactFullPublication ? { catalogVerified: true } : {}),
      warning: clean(result.warning, 2_000) || null,
      completedAt,
      lastFullScanAt: exactFullPublication ? completedAt : undefined,
      lastMergeScanAt: mode === "full" && !exactFullPublication ? completedAt : undefined,
      lastIncrementalScanAt: mode === "incremental" ? completedAt : undefined,
      lastError: null,
    };
  } else if (String(job?.status || "").toUpperCase() === "CANCELLED") {
    patch = {
      scanStatus: "CANCELLED",
      jobId,
      completedAt,
      lastError: null,
    };
  } else {
    patch = {
      scanStatus: "FAILED",
      jobId: jobId || null,
      completedAt,
      lastError: clean(job?.lastError, 2000) || "Messages catalog job is no longer active",
    };
  }
  if (patch.scanStatus === "CANCELLED" && typeof db.$queryRawUnsafe === "function") {
    const area = { agencyId, creatorId };
    const owner = await authority.readOwner(db, area);
    if (owner) {
      if (owner.jobId !== jobId || owner.status !== "ACTIVE") return snapshot;
      await authority.writeDecision(db, area, owner, { ...owner, status: "CANCELLED" });
    }
  }
  return updateSnapshot(db, { agencyId, creatorId, patch });
}

// Every transition (including orphan reconciliation from GET) joins the
// caller's commit, or opens a short root when invoked by the scheduler.
async function withCatalog(db, area, work) {
  return runDbTransaction(db, async tx => {
    await authority.lockCatalog(tx, area);
    return work(tx);
  });
}

async function readCatalog(db, { agencyId, creatorId }) {
  const key = { agencyId, creatorId };
  const loadedSnapshot = await db.vaultUnsortedSnapshot.findUnique({ where: { agencyId_creatorId: key } });
  const identity = await authority.catalogIdentity(db, key);
  const activeJob = identity.status === "ACTIVE" && identity.jobId ? await db.jobInstance.findFirst({
    where: { ...key, id: identity.jobId, jobKey: VAULT_UNSORTED_JOB_KEY, status: { in: ACTIVE_JOB_STATUSES } },
  }) : null;
  const now = activeJob ? await dbAuthorityNow({ db }) : null;
  const state = { ok: true, creatorId, activeJob: publicJob(activeJob, now) };
  if (identity.status === "AMBIGUOUS") {
    state.code = "VAULT_CATALOG_OWNER_CONFLICT";
    state.error = "Conflicting catalog scans. Cancel the old scans before starting a new full scan.";
    state.snapshot = publicSnapshot(loadedSnapshot);
    if (state.snapshot) {
      state.snapshot.scan.warning = state.error;
      state.snapshot.scan.status = "PAUSED";
    }
  } else {
    state.snapshot = publicSnapshot(await reconcileOrphanedSnapshot(db, { ...key, snapshot: loadedSnapshot, activeJob }));
  }
  const final = identity.status === "ACTIVE" && !activeJob ? await authority.catalogIdentity(db, key) : identity;
  // The owner stays ACTIVE until the catalog lifecycle advances. Never
  // persist the read projection or use it as a catalog decision revision.
  if (state.activeJob && state.snapshot) state.snapshot.scan.status = state.activeJob.status;
  state.catalogStatus = final.status;
  state.operationRevision = require("./operational-command-service").operationViewRevision("vault", creatorId, final);
  return state;
}

async function getVaultUnsortedState({ agencyId, creatorId, db = prisma }) {
  const area = { agencyId, creatorId };
  if (typeof db.$queryRawUnsafe !== "function") {
    // Portable repositories with no SQL access can only render a projection.
    const snapshot = await db.vaultUnsortedSnapshot.findUnique({ where: { agencyId_creatorId: area } });
    const activeJob = await loadActiveJob(db, creatorId);
    const job = publicJob(activeJob, await dbAuthorityNow({ db, fallbackNow: new Date() }));
    const projection = publicSnapshot(await reconcileOrphanedSnapshot(db, { ...area, snapshot, activeJob }));
    if (job && projection) projection.scan.status = job.status;
    return { ok: true, creatorId, activeJob: job, snapshot: projection };
  }
  return withCatalog(db, area, tx => readCatalog(tx, area));
}

async function listVaultUnsortedMedia({ agencyId, creatorId, offset = 0, limit = 40, type = null, db = prisma }) {
  const safeOffset = mediaOffset(offset);
  const safeLimit = integer(limit, 40, 1, 100);
  const mediaType = ["photo", "video", "audio", "gif", "unknown"].includes(clean(type, 20).toLowerCase())
    ? clean(type, 20).toLowerCase()
    : null;
  const where = { agencyId, creatorId, catalogActive: true, sortingStatus: "UNSORTED", ...(mediaType ? { mediaType } : {}) };
  const { rows, count: total } = await readMediaPage(db, {
    where, orderBy: [{ lastSeenAt: "desc" }, { mediaId: "desc" }], offset: safeOffset, limit: safeLimit,
  });
  const items = rows.map((row) => ({
    id: row.mediaId,
    type: row.mediaType || "unknown",
    name: `${row.mediaType || "media"} #${row.mediaId}`,
    createdAt: null,
    duration: row.durationSec || 0,
    thumbUrl: row.thumbUrl || "",
    previewUrl: row.previewUrl || row.thumbUrl || "",
    fullUrl: row.fullUrl || row.previewUrl || row.thumbUrl || "",
    folderIds: Array.isArray(row.folderIds) ? row.folderIds : [],
    lastSeenAt: iso(row.lastSeenAt),
  }));
  return {
    ok: true,
    creatorId,
    media: items,
    total,
    offset: safeOffset,
    nextOffset: safeOffset + items.length,
    hasMore: safeOffset + items.length < total,
  };
}

function rejected(code, error) { return { ok: false, created: false, code, error }; }
async function ownerJob(db, area, owner) {
  if (!owner.jobId) return null;
  const job = await db.jobInstance.findFirst({ where: { ...area, id: owner.jobId, jobKey: VAULT_UNSORTED_JOB_KEY } });
  if (job && !authority.sameGeneration(owner, job)) throw authority.conflict("The job belongs to another catalog generation");
  return job;
}

async function scheduleVaultUnsortedScan({
  agencyId, creatorId, userId, mode = "incremental", source = "vault_ui", priority = 80,
  dailyObservation = null, db = prisma,
}) {
  const area = { agencyId, creatorId };
  return withCatalog(db, area, async tx => {
    const owner = await authority.catalogIdentity(tx, area);
    const now = await dbAuthorityNow({ db: tx });
    const daily = require("./vault-intelligence-daily-service");
    if (dailyObservation || source === daily.DAILY_VAULT_INTELLIGENCE_SOURCE) {
      const reason = await daily.revalidateDailyCatalog({ ...area, db: tx, now, observation: dailyObservation });
      if (reason) return { ok: true, created: false, reason };
    }
    if (owner.status === "PAUSED")
      return rejected("VAULT_CATALOG_PAUSED", "Resume or cancel the paused catalog first");
    if (owner.status === "AMBIGUOUS")
      return rejected("VAULT_CATALOG_OWNER_CONFLICT", "Cancel the conflicting scans before starting a new scan");
    const existing = await tx.vaultUnsortedSnapshot.findUnique({ where: { agencyId_creatorId: area } });
    if (owner.status === "ACTIVE") {
      const job = await ownerJob(tx, area, owner);
      if (job && ACTIVE_JOB_STATUSES.includes(job.status)) {
        const view = publicJob(job, now), snapshot = publicSnapshot(existing);
        if (snapshot) snapshot.scan.status = view.status;
        return { ok: true, created: false, reason: view.reason || "already_in_flight", status: view.status, job: view, snapshot };
      }
      return rejected("OPERATION_VERSION_CONFLICT", "The scan has finished. Refresh its state.");
    }
    const normalizedMode = normalizeMode(mode);
    const generation = crypto.randomUUID();
    const preferredMessagesFolderId = clean(snapshotPayload(existing).messagesFolderId, 240);
    const scheduled = await scheduleJobNow({
      db: tx, ...area, now, jobKey: VAULT_UNSORTED_JOB_KEY,
      params: {
        mode: normalizedMode, source: clean(source, 80) || "vault_ui",
        catalogGeneration: generation, vaultTraversalAuthorityVersion: 1,
        ...(preferredMessagesFolderId ? { preferredMessagesFolderId } : {}),
        pageLimit: VAULT_UNSORTED_PAGE_SIZE, listsLimit: VAULT_UNSORTED_LISTS_PAGE_SIZE,
        knownStreakLimit: VAULT_UNSORTED_KNOWN_STREAK, maxPages: VAULT_UNSORTED_MAX_PAGES,
      },
      priority: integer(priority, 80, 0, 200), dedupeParams: { planningEpoch: generation },
    });
    if (!scheduled.created || scheduled.job.params?.catalogGeneration !== generation)
      throw authority.conflict("The catalog generation was not created");
    const jobId = scheduled.job.id;
    await authority.writeDecision(tx, area, owner, { status: "ACTIVE", generation, jobId });
    const snapshot = await updateSnapshot(tx, { ...area, userId, patch: {
      scanStatus: "QUEUED", mode: normalizedMode, jobId, pages: 0, scanned: 0,
      expectedCount: 0, knownStreak: 0, startedAt: now.toISOString(), completedAt: null,
      lastError: null, published: false, warning: null, publicationMode: "",
    } });
    return { ok: true, created: true, reason: scheduled.reason, job: publicJob(scheduled.job, now), snapshot: publicSnapshot(snapshot) };
  });
}

function withoutLease(now, reason) {
  return {
    status: "CANCELLED", completedAt: now, lastError: reason, claimedByDeviceId: null,
    claimedAt: null, leaseUntil: null, leaseTokenHash: null, workId: null,
    leaseMemberId: null, leaseAccessEpoch: null, leaseRevision: { increment: 1 },
  };
}

async function pauseVaultUnsortedScan({ agencyId, creatorId, userId, db = prisma }) {
  const area = { agencyId, creatorId };
  return withCatalog(db, area, async tx => {
    const owner = await authority.catalogIdentity(tx, area);
    const job = owner.status === "ACTIVE" && await ownerJob(tx, area, owner);
    if (!job || !ACTIVE_JOB_STATUSES.includes(job.status))
      return rejected("VAULT_UNSORTED_JOB_NOT_ACTIVE", "Unsorted scan is not active");
    const now = await dbAuthorityNow({ db: tx });
    const changed = await tx.jobInstance.updateMany({
      where: { ...area, id: job.id, status: job.status, leaseRevision: job.leaseRevision },
      data: withoutLease(now, "paused by user"),
    });
    if (changed.count !== 1) throw authority.conflict("The scan changed before pause");
    await authority.writeDecision(tx, area, owner, { ...owner, status: "PAUSED" });
    await updateSnapshot(tx, { ...area, userId,
      patch: { scanStatus: "PAUSED", jobId: job.id, completedAt: null, lastError: null } });
    return readCatalog(tx, area);
  });
}

async function resumeVaultUnsortedScan({ agencyId, creatorId, userId, db = prisma }) {
  const area = { agencyId, creatorId };
  return withCatalog(db, area, async tx => {
    const owner = await authority.catalogIdentity(tx, area);
    const paused = owner.status === "PAUSED" && await ownerJob(tx, area, owner);
    if (!paused || paused.status !== "CANCELLED")
      return rejected("OPERATION_VERSION_CONFLICT", "The displayed pause is no longer current");
    if (paused.params?.mode === "full" && !(await pagesAuthority.verifyStaging(tx, paused)).valid)
      return rejected("VAULT_CATALOG_STAGING_INCOMPLETE", "Saved scan data is incomplete. Cancel and start a new full scan.");
    const now = await dbAuthorityNow({ db: tx });
    const { job, rescheduled } = await reschedulePlannedJob({
      db: tx, job: paused, scheduledAt: paused.scheduledAt, nextRunAt: now,
      continuation: paused.continuation, progress: paused.progress,
      lastProgressAt: paused.lastProgressAt, startedAt: paused.startedAt,
      resetAttempts: false,
    });
    if (!rescheduled) throw authority.conflict("The scan changed before resume");
    await authority.writeDecision(tx, area, owner, { ...owner, status: "ACTIVE" });
    const snapshot = await updateSnapshot(tx, { ...area, userId,
      patch: { scanStatus: "QUEUED", jobId: job.id, completedAt: null, lastError: null } });
    return { ok: true, created: true, reason: "resumed", job: publicJob(job, now), snapshot: publicSnapshot(snapshot) };
  });
}

async function cancelVaultUnsortedScan({ agencyId, creatorId, userId, db = prisma }) {
  const area = { agencyId, creatorId };
  return withCatalog(db, area, async tx => {
    const owner = await authority.catalogIdentity(tx, area);
    if (!["ACTIVE","PAUSED","AMBIGUOUS"].includes(owner.status))
      return rejected("OPERATION_VERSION_CONFLICT", "No current scan to cancel");
    const now = await dbAuthorityNow({ db: tx });
    // A legacy conflict has no single owner. Explicit cancellation retires
    // the conflicting active set from the validated control revision. Once
    // a generation has an owner, cancellation targets only that generation.
    const job = owner.status === "AMBIGUOUS" ? null : await ownerJob(tx, area, owner);
    const ids = owner.status === "AMBIGUOUS" ? (await tx.jobInstance.findMany({
      where: { ...area, jobKey: VAULT_UNSORTED_JOB_KEY, status: { in: ACTIVE_JOB_STATUSES } },
      select: { id: true },
    })).map(j => j.id) : job ? [job.id] : [];
    // An old paused job may have been pruned. Explicit Cancel must still
    // retire its decision. Do not guess which staging rows belonged to it.
    if (!ids.length && owner.status === "ACTIVE") throw authority.conflict("The scan changed before cancellation");
    const changed = await tx.jobInstance.updateMany({
      where: { ...area, jobKey: VAULT_UNSORTED_JOB_KEY, id: { in: ids },
        OR: [{ status: { in: ACTIVE_JOB_STATUSES } }, { status: "CANCELLED", id: owner.jobId || "" }] },
      data: withoutLease(now, "cancelled by user"),
    });
    if (changed.count !== ids.length) throw authority.conflict("The scan changed before cancellation");
    if (job)
      await tx.mediaLibraryScanItem.deleteMany({ where: { ...area, jobId: owner.jobId } });
    await authority.writeDecision(tx, area, owner, { ...owner, status: "CANCELLED", jobId: owner.jobId || "conflict:" + owner.generation });
    const snapshot = await updateSnapshot(tx, { ...area, userId, patch: {
      scanStatus: "CANCELLED", jobId: owner.jobId || "", completedAt: now.toISOString(), lastError: null,
    } });
    return { ok: true, creatorId, snapshot: publicSnapshot(snapshot), activeJob: null };
  });
}

function normalizeChunkItem(value) {
  const row = object(value);
  const mediaId = clean(row.mediaId || row.id, 240);
  if (!mediaId) return null;
  const mediaType = ["photo", "video", "audio", "gif", "unknown"].includes(clean(row.mediaType || row.type, 20).toLowerCase())
    ? clean(row.mediaType || row.type, 20).toLowerCase()
    : "unknown";
  return {
    mediaId,
    status: row.sorted === true || clean(row.status, 30).toUpperCase() === "SORTED" ? "SORTED" : "UNSORTED",
    mediaType,
    thumbUrl: clean(row.thumbUrl || row.thumb, 4000) || null,
    previewUrl: clean(row.previewUrl || row.preview || row.thumbUrl || row.thumb, 4000) || null,
    fullUrl: clean(row.fullUrl || row.url || row.previewUrl || row.thumbUrl || row.thumb, 4000) || null,
    duration: integer(row.duration, 0, 0, 24 * 60 * 60),
    folderIds: uniqueStrings(row.folderIds, 500),
  };
}

async function upsertMediaLibraryScanItems(db, { agencyId, creatorId, jobId, mode, items, now }) {
  if (!items.length) return;
  const fullScan = mode === "full";
  // A full generation is written only to staging. The published Media Library
  // stays byte-for-byte stable until the expected count fence passes in the
  // completion transaction. Incremental pages can safely update live rows.
  if (typeof db.$executeRawUnsafe === "function") {
    const params = [];
    const rows = items.map((item) => {
      const values = fullScan
        ? [
            crypto.randomUUID(), agencyId, creatorId, item.mediaId, item.status,
            item.mediaType, item.duration, item.thumbUrl, item.previewUrl, item.fullUrl,
            JSON.stringify(item.folderIds), now, jobId, now, now,
          ]
        : [
            crypto.randomUUID(), agencyId, creatorId, item.mediaId, true, item.status,
            item.mediaType, item.duration, item.thumbUrl, item.previewUrl, item.fullUrl,
            JSON.stringify(item.folderIds), now, jobId, now, now,
          ];
      const base = params.length;
      params.push(...values);
      const refs = values.map((_, index) => `$${base + index + 1}`);
      refs[fullScan ? 10 : 11] = `${refs[fullScan ? 10 : 11]}::jsonb`;
      return `(${refs.join(", ")})`;
    });
    const sql = fullScan ? `
      INSERT INTO "MediaLibraryScanItem" (
        "id", "agencyId", "creatorId", "mediaId", "sortingStatus", "mediaType",
        "durationSec", "thumbUrl", "previewUrl", "fullUrl", "folderIds",
        "seenAt", "jobId", "createdAt", "updatedAt"
      ) VALUES ${rows.join(", ")}
      ON CONFLICT ("jobId", "mediaId") DO UPDATE SET
        "sortingStatus" = EXCLUDED."sortingStatus",
        "mediaType" = EXCLUDED."mediaType",
        "durationSec" = EXCLUDED."durationSec",
        "thumbUrl" = EXCLUDED."thumbUrl",
        "previewUrl" = EXCLUDED."previewUrl",
        "fullUrl" = EXCLUDED."fullUrl",
        "folderIds" = EXCLUDED."folderIds",
        "seenAt" = EXCLUDED."seenAt",
        "updatedAt" = EXCLUDED."updatedAt"
    ` : `
      INSERT INTO "CreatorMediaAsset" (
        "id", "agencyId", "creatorId", "mediaId", "catalogActive", "sortingStatus", "mediaType",
        "durationSec", "thumbUrl", "previewUrl", "fullUrl", "folderIds",
        "lastSeenAt", "lastSeenJobId", "createdAt", "updatedAt"
      ) VALUES ${rows.join(", ")}
      ON CONFLICT ("creatorId", "mediaId") DO UPDATE SET
        "agencyId" = EXCLUDED."agencyId",
        "catalogActive" = true,
        "sortingStatus" = EXCLUDED."sortingStatus",
        "mediaType" = EXCLUDED."mediaType",
        "durationSec" = EXCLUDED."durationSec",
        "thumbUrl" = EXCLUDED."thumbUrl",
        "previewUrl" = EXCLUDED."previewUrl",
        "fullUrl" = EXCLUDED."fullUrl",
        "folderIds" = EXCLUDED."folderIds",
        "lastSeenAt" = EXCLUDED."lastSeenAt",
        "lastSeenJobId" = EXCLUDED."lastSeenJobId",
        "updatedAt" = EXCLUDED."updatedAt"
    `;
    await db.$executeRawUnsafe(sql, ...params);
    return;
  }
  for (const item of items) {
    const data = {
      agencyId,
      creatorId,
      mediaId: item.mediaId,
      sortingStatus: item.status,
      mediaType: item.mediaType,
      durationSec: item.duration,
      thumbUrl: item.thumbUrl,
      previewUrl: item.previewUrl,
      fullUrl: item.fullUrl,
      folderIds: item.folderIds,
    };
    if (fullScan) {
      await db.mediaLibraryScanItem.upsert({
        where: { jobId_mediaId: { jobId, mediaId: item.mediaId } },
        create: { ...data, jobId, seenAt: now },
        update: { ...data, seenAt: now },
      });
    } else {
      await db.creatorMediaAsset.upsert({
        where: { creatorId_mediaId: { creatorId, mediaId: item.mediaId } },
        create: { ...data, catalogActive: true, firstSeenAt: now, lastSeenAt: now, lastSeenJobId: jobId },
        update: { ...data, catalogActive: true, lastSeenAt: now, lastSeenJobId: jobId },
      });
    }
  }
}

const pagesAuthority = require("./vault-page-authority");

async function applyVaultUnsortedChunk({ db, job, userId, chunkResult }) {
  if (!job.creatorId || !job.agencyId) throw new Error("Vault Unsorted job is missing creator scope");
  const chunk = object(chunkResult);
  const cursor = pagesAuthority.cursorOf(job);
  const mode = normalizeMode(job.params?.mode);
  const area = { agencyId: job.agencyId, creatorId: job.creatorId };
  const now = job.vaultPageNow || await dbAuthorityNow({ db, fallbackNow: new Date() });
  pagesAuthority.validateSource(cursor, chunk);
  if (cursor.phase === "lists") {
    const transition = pagesAuthority.listTransition(job, cursor, chunk, mode);
    if (transition.kind === "vault_unsorted_begin") {
      const next = transition.jobContinuationOverride;
      // A new owner starts with its own empty staging set. Beginning a scan
      // never deletes work, even when another generation needs investigation.
      await updateSnapshot(db, {
        ...area, userId,
        patch: {
          scanStatus: "RUNNING", mode, jobId: job.id, messagesFolderId: next.messagesFolderId,
          pages: 0, scanned: 0, knownStreak: 0, expectedCount: next.expectedCount,
          published: false, startedAt: now.toISOString(), completedAt: null, lastError: null,
        },
      });
    }
    return transition;
  }

  const pageLimit = integer(job.params?.pageLimit, VAULT_UNSORTED_PAGE_SIZE, 1, VAULT_UNSORTED_PAGE_SIZE);
  if (!Array.isArray(chunk.items) || chunk.items.length > pageLimit)
    pagesAuthority.invalid("Invalid Vault media page size");
  const items = chunk.items.map(normalizeChunkItem);
  if (items.some(item => !item)) pagesAuthority.invalid("Missing Vault media id");
  const distinct = new Map(items.map(item => [item.mediaId, item]));
  const ids = [...distinct.keys()];
  const knownLimit = integer(job.params?.knownStreakLimit, VAULT_UNSORTED_KNOWN_STREAK, 1, 500);
  const maxPages = integer(job.params?.maxPages, VAULT_UNSORTED_MAX_PAGES, 1, VAULT_UNSORTED_MAX_PAGES);
  let knownStreak = integer(cursor.knownStreak, 0, 0, knownLimit);
  let stagedCount;
  if (mode === "full") {
    if (!Number.isSafeInteger(cursor.stagedCount) || cursor.stagedCount < 0)
      pagesAuthority.invalid("No proof of saved staging size", "VAULT_CHECKPOINT_INVALID");
    // Only look up ids from this page, never count the whole staging set
    // per page. A missing earlier row remains detectable at publication.
    const previous = ids.length ? await db.mediaLibraryScanItem.findMany({
      where: { ...area, jobId: job.id, mediaId: { in: ids } }, select: { mediaId: true },
    }) : [];
    stagedCount = cursor.stagedCount + ids.length - previous.length;
  } else if (ids.length) {
    const previous = await db.creatorMediaAsset.findMany({
      where: { ...area, catalogActive: true, mediaId: { in: ids } },
      select: { mediaId: true, lastSeenJobId: true },
    });
    const known = new Set(previous.filter(row => row.lastSeenJobId !== job.id).map(row => row.mediaId));
    for (const item of items) knownStreak = known.delete(item.mediaId) ? knownStreak + 1 : 0;
  }
  const transition = pagesAuthority.mediaTransition({
    cursor, chunk, mode, items, knownStreak, stagedCount, knownLimit, maxPages, pageLimit, now,
  });
  const { pages, scanned } = transition.completionResult || transition.jobContinuationOverride;
  await upsertMediaLibraryScanItems(db, { ...area, jobId: job.id, mode, items: [...distinct.values()], now });
  await updateRunningSnapshotProgress(db, {
    ...area, userId, mode, jobId: job.id, messagesFolderId: cursor.messagesFolderId,
    pages, scanned, knownStreak, expectedCount: integer(cursor.expectedCount),
  });
  if (mode === "incremental" && items.length) await require("./media-entity-change-service").publishMediaResult({
    db, ...area, kind: "VAULT_CATALOG_PAGE", entityId: `vault-catalog:${job.creatorId}`,
    state: { jobId: job.id, pages, items },
  });
  return transition;
}

async function publishFullGeneration(db, job) {
  if (typeof db.$executeRawUnsafe === "function") {
    await db.$executeRawUnsafe(`
      INSERT INTO "CreatorMediaAsset" (
        "id", "agencyId", "creatorId", "mediaId", "catalogActive",
        "sortingStatus", "mediaType", "durationSec", "thumbUrl", "previewUrl",
        "fullUrl", "folderIds", "firstSeenAt", "lastSeenAt", "lastSeenJobId",
        "createdAt", "updatedAt"
      )
      SELECT
        stage."id", stage."agencyId", stage."creatorId", stage."mediaId", true,
        stage."sortingStatus", stage."mediaType", stage."durationSec",
        stage."thumbUrl", stage."previewUrl", stage."fullUrl", stage."folderIds",
        stage."seenAt", stage."seenAt", stage."jobId", stage."createdAt", stage."updatedAt"
      FROM "MediaLibraryScanItem" stage
      WHERE stage."agencyId" = $1 AND stage."creatorId" = $2 AND stage."jobId" = $3
      ON CONFLICT ("creatorId", "mediaId") DO UPDATE SET
        "agencyId" = EXCLUDED."agencyId",
        "catalogActive" = true,
        "sortingStatus" = EXCLUDED."sortingStatus",
        "mediaType" = EXCLUDED."mediaType",
        "durationSec" = EXCLUDED."durationSec",
        "thumbUrl" = EXCLUDED."thumbUrl",
        "previewUrl" = EXCLUDED."previewUrl",
        "fullUrl" = EXCLUDED."fullUrl",
        "folderIds" = EXCLUDED."folderIds",
        "lastSeenAt" = EXCLUDED."lastSeenAt",
        "lastSeenJobId" = EXCLUDED."lastSeenJobId",
        "updatedAt" = EXCLUDED."updatedAt"
    `, job.agencyId, job.creatorId, job.id);
    await db.mediaLibraryScanItem.deleteMany({ where: { agencyId: job.agencyId, creatorId: job.creatorId, jobId: job.id } });
    return;
  }

  const rows = await db.mediaLibraryScanItem.findMany({
    where: { agencyId: job.agencyId, creatorId: job.creatorId, jobId: job.id },
    take: 10_000_000,
  });
  for (const row of rows) {
    await db.creatorMediaAsset.upsert({
      where: { creatorId_mediaId: { creatorId: job.creatorId, mediaId: row.mediaId } },
      create: {
        agencyId: job.agencyId,
        creatorId: job.creatorId,
        mediaId: row.mediaId,
        catalogActive: true,
        sortingStatus: row.sortingStatus,
        mediaType: row.mediaType,
        durationSec: row.durationSec,
        thumbUrl: row.thumbUrl,
        previewUrl: row.previewUrl,
        fullUrl: row.fullUrl,
        folderIds: row.folderIds,
        firstSeenAt: row.seenAt,
        lastSeenAt: row.seenAt,
        lastSeenJobId: job.id,
      },
      update: {
        catalogActive: true,
        sortingStatus: row.sortingStatus,
        mediaType: row.mediaType,
        durationSec: row.durationSec,
        thumbUrl: row.thumbUrl,
        previewUrl: row.previewUrl,
        fullUrl: row.fullUrl,
        folderIds: row.folderIds,
        lastSeenAt: row.seenAt,
        lastSeenJobId: job.id,
      },
    });
  }
  await db.mediaLibraryScanItem.deleteMany({ where: { agencyId: job.agencyId, creatorId: job.creatorId, jobId: job.id } });
}

async function applyVaultUnsortedCompletion({ db = prisma, job, userId, result }) {
  if (!job.creatorId || !job.agencyId) throw new Error("Vault Unsorted job is missing creator scope");
  const payload = object(result);
  const mode = normalizeMode(job.params?.mode);
  const expectedMediaCount = integer(payload.expectedMediaCount, 0, 0, 10_000_000);
  let seenByJob = 0;
  let exactPublication = false;
  let warning = payload.sourceIncomplete === true
    ? clean(payload.incompleteReason, 2_000) || "Messages catalog incomplete; previous catalog rows preserved"
    : null;

  if (mode === "full") {
    const proof = job.vaultStageProof || await pagesAuthority.verifyStaging(db, job, payload);
    seenByJob = proof.count;
    if (!proof.valid)
      pagesAuthority.invalid("Saved staging does not match the final checkpoint", "VAULT_CATALOG_STAGING_INCOMPLETE");
    exactPublication = expectedMediaCount > 0
      && seenByJob >= expectedMediaCount
      && payload.sourceIncomplete !== true;

    if (!exactPublication) {
      warning = clean(payload.incompleteReason, 2_000)
        || (expectedMediaCount > 0
          ? `Messages catalog incomplete: expected ${expectedMediaCount}, received ${seenByJob}; previous catalog rows preserved`
          : `Messages catalog total is unavailable; merged ${seenByJob} observed media without removing previous catalog rows`);
    }

    // Full scans are discovery/refresh operations, never destructive inventory
    // replacement. Merge every observed row into the canonical server catalog
    // and preserve all previously discovered ids and user-authored metadata.
    // The only supported destructive path is an explicit media deletion.
    await publishFullGeneration(db, job);
  }

  const nextCounts = await counts(db, job.agencyId, job.creatorId);
  const completedAt = new Date().toISOString();
  const snapshot = await updateSnapshot(db, {
    agencyId: job.agencyId,
    creatorId: job.creatorId,
    userId,
    patch: {
      scanStatus: "COMPLETED",
      mode,
      jobId: job.id,
      pages: integer(payload.pages),
      scanned: integer(payload.scanned),
      knownStreak: integer(payload.knownStreak),
      expectedCount: expectedMediaCount,
      published: true,
      publicationMode: mode === "full" ? (exactPublication ? "exact" : "merge") : "merge",
      ...(mode === "full" || warning ? { catalogVerified: exactPublication } : {}),
      warning,
      completedAt,
      lastFullScanAt: mode === "full" && exactPublication ? completedAt : undefined,
      lastMergeScanAt: mode === "full" && !exactPublication ? completedAt : undefined,
      lastIncrementalScanAt: mode === "incremental" && !warning ? completedAt : undefined,
      lastError: null,
    },
    countOverride: nextCounts,
  });
  // Staging pages cannot announce a new catalog. Completion announces only
  // the canonical publication and persisted read snapshot, in that same root.
  await require("./media-entity-change-service").publishMediaResult({
    db,agencyId:job.agencyId,creatorId:job.creatorId,kind:"VAULT_CATALOG_PUBLISHED",entityId:`vault-catalog:${job.creatorId}`,
    state:{jobId:job.id,mode,pages:integer(payload.pages),scanned:integer(payload.scanned),expectedMediaCount,
      exactPublication,warning,...nextCounts},
  });
  return {
    type: "vault_unsorted",
    snapshot: publicSnapshot(snapshot),
    ...payload,
    published: true,
    publicationMode: mode === "full" ? (exactPublication ? "exact" : "merge") : "merge",
    incomplete: mode === "full" ? !exactPublication : Boolean(warning),
    expectedMediaCount,
    seenByJob,
    warning,
  };
}

async function recordVaultUnsortedFailure({ job, error, terminal, db, preserveStaging = false }) {
  if (!job.creatorId || !job.agencyId) return null;
  // Join the same root as the job transition. No pool checkout, no commit
  // outside the caller and no mutation of another generation's staging.
  if (terminal && !preserveStaging) await db.mediaLibraryScanItem.deleteMany({
    where: { agencyId: job.agencyId, creatorId: job.creatorId, jobId: job.id },
  });
  const snapshot = await updateSnapshot(db, {
    agencyId: job.agencyId,
    creatorId: job.creatorId,
    patch: {
      scanStatus: terminal ? "FAILED" : "QUEUED",
      mode: job.params?.mode,
      jobId: job.id,
      lastError: clean(error, 2000) || "Vault Unsorted scan failed",
      completedAt: terminal ? new Date().toISOString() : null,
    },
  });
  return { type: "vault_unsorted_failure", snapshot: publicSnapshot(snapshot) };
}

module.exports = {
  VAULT_UNSORTED_JOB_KEY,
  VAULT_UNSORTED_PAGE_SIZE,
  VAULT_UNSORTED_LISTS_PAGE_SIZE,
  VAULT_UNSORTED_KNOWN_STREAK,
  getVaultUnsortedState,
  listVaultUnsortedMedia,
  scheduleVaultUnsortedScan,
  pauseVaultUnsortedScan,
  resumeVaultUnsortedScan,
  cancelVaultUnsortedScan,
  applyVaultUnsortedChunk,
  applyVaultUnsortedCompletion,
  recordVaultUnsortedFailure,
  publicSnapshot,
  snapshotPayload,
};
