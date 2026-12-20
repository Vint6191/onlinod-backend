"use strict";
const { mediaRevenueFields } = require("./media-coverage-service");
const { readMediaSnapshot, exactMediaCount } = require("./media-read-page");

const {
  readPipelineInSnapshot,
} = require("./vault-never-used-service");
const { coverageFields, windowRows } = require("./vault-usage-coverage");
const { cleanMediaIds } = require("./media-library-service");
const { unresolvedPipelineSubmissionWhere } = require("./custom-content-pipeline-authority-service");
const { resolveCustomMediaProvenance } = require("./custom-media-provenance-authority-service");

const MAX_MEDIA_IDS = 5000;
const TOP_ASSET_LIMIT = 100;

function clean(value, max = 240) {
  return String(value ?? "").trim().slice(0, max);
}

function integer(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(0, Math.floor(parsed)) : 0;
}

function iso(value) {
  if (!value) return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function normalizeMediaType(value) {
  const type = clean(value, 20).toLowerCase();
  return ["photo", "video", "audio", "gif"].includes(type) ? type : "unknown";
}

async function requireCreator(db, agencyId, creatorId) {
  const creator = await db.creatorAccount.findFirst({
    where: { id: creatorId, agencyId, deletedAt: null },
    select: { id: true },
  });
  if (!creator) {
    const error = new Error("Creator not found");
    error.code = "CREATOR_NOT_FOUND";
    throw error;
  }
  return creator;
}

function analyticsBase(mediaId) {
  return {
    mediaId,
    sentCount: 0,
    soldCount: 0,
    notOpenedCount: 0,
    freeCount: 0,
    revenueCents: null,
    knownNetCents: null,
    revenueAvailable: false,
    revenueUnavailableReason: "MEDIA_NOT_IN_CATALOG",
    revenueUnknownCount: 0,
    revenueComplete: false,
    averagePriceCents: null,
    uniqueBuyers: 0,
    rank: null,
    neverUsed: false,
    usageState: "UNKNOWN",
    ownership: "UNKNOWN",
    sourceKind: "UNKNOWN",
    chatEligibility: "UNKNOWN",
    ownershipEvidence: null,
    inMessagesCatalog: false,
    authoritative: false,
  };
}

function assetAnalytics(asset, evidence, rank = null, moneyState) {
  const { pipeline, windowIds } = evidence;
  const authoritative = pipeline.authoritative;
  const member = authoritative && asset.catalogGeneration === pipeline.messagesCatalog.catalogProof.generation;
  const mediaId = clean(asset.mediaId);
  const sentCount = integer(asset.sentCount);
  const active = asset.catalogActive === true;
  const inWindow = pipeline.boundary === "window";
  const negative = member && active && (inWindow ? windowIds.has(mediaId) : sentCount === 0);
  const usageState = negative
    ? inWindow
      ? "NOT_SENT_SINCE"
      : "NEVER_USED"
    : sentCount > 0
      ? "USED"
      : authoritative
        ? "NOT_APPLICABLE"
        : "UNKNOWN";
  return {
    ...analyticsBase(mediaId),
    ...coverageFields(pipeline),
    notSentSince: usageState === "NOT_SENT_SINCE",
    sentCount,
    soldCount: integer(asset.soldCount),
    notOpenedCount: integer(asset.notOpenedCount),
    freeCount: integer(asset.freeCount),
    ...mediaRevenueFields(asset, moneyState),
    averagePriceCents: moneyState.ready && !asset.revenueUnknownCount ? integer(asset.averagePriceCents) : null,
    uniqueBuyers: integer(asset.uniqueBuyers),
    rank,
    neverUsed: usageState === "NEVER_USED",
    usageState,
    ownership: active ? "CREATOR_OWNED" : "UNKNOWN",
    sourceKind: active ? "VAULT" : "UNKNOWN",
    chatEligibility: active ? "ELIGIBLE" : authoritative ? "NOT_ELIGIBLE" : "UNKNOWN",
    ownershipEvidence: active ? "media_library_membership" : null,
    inMessagesCatalog: active,
    authoritative,
  };
}

function topAsset(asset, evidence, rank, moneyState) {
  const analytics = assetAnalytics(asset, evidence, rank, moneyState);
  return {
    ...analytics,
    assetId: analytics.mediaId,
    mediaType: normalizeMediaType(asset.mediaType),
    thumbUrl: asset.thumbUrl || "",
    previewUrl: asset.previewUrl || asset.thumbUrl || "",
    fullUrl: asset.fullUrl || asset.previewUrl || asset.thumbUrl || "",
    lastSoldAt: iso(asset.lastSoldAt),
  };
}

async function getVaultDirectoryIntelligence(input) {
  return readMediaSnapshot(input.db || require("../prisma"), (tx) => readIntelligence({ ...input, tx }));
}

async function readIntelligence({
  agencyId,
  creatorId,
  mediaIds = [],
  includePipeline = true,
  moneyAllowed = true,
  tx,
  coverageVersion = 2,
  coverageRevision,
}) {
  const cleanCreatorId = clean(creatorId, 100);
  const ids = cleanMediaIds(mediaIds, MAX_MEDIA_IDS);
  const activeWhere = { agencyId, creatorId: cleanCreatorId, catalogActive: true };

  const { pipeline } = await readPipelineInSnapshot({ agencyId, creatorId: cleanCreatorId, db: tx, coverageVersion });
  if (coverageRevision != null && coverageRevision !== pipeline.coverageRevision)
    return {
      ok: false,
      creatorId: cleanCreatorId,
      code: "VAULT_COVERAGE_CHANGED",
      ...coverageFields(pipeline),
      analytics: [],
      topAssets: [],
      pipeline: includePipeline ? pipeline : null,
    };
  const [catalogCount, usedCount, totals, soldAssets, topRows, assetRows, latestAsset, moneyState] = await Promise.all([
    tx.creatorMediaAsset.count({ where: activeWhere }),
    tx.creatorMediaAsset.count({ where: { ...activeWhere, sentCount: { gt: 0 } } }),
    tx.creatorMediaAsset.aggregate({
      where: activeWhere,
      _sum: { soldCount: true, revenueCents: true, revenueUnknownCount: true },
      _max: { lastSoldAt: true },
    }),
    tx.creatorMediaAsset.count({ where: { ...activeWhere, soldCount: { gt: 0 } } }),
    tx.creatorMediaAsset.findMany({
      where: { ...activeWhere, soldCount: { gt: 0 } },
      orderBy: [
        ...(moneyAllowed ? [{ revenueCents: "desc" }] : []),
        { soldCount: "desc" },
        { lastSoldAt: "desc" },
        { mediaId: "asc" },
      ],
      take: TOP_ASSET_LIMIT,
    }),
    ids.length
      ? tx.creatorMediaAsset.findMany({
          where: { ...activeWhere, mediaId: { in: ids } },
          take: ids.length,
        })
      : Promise.resolve([]),
    tx.creatorMediaAsset.findFirst({
      where: activeWhere,
      orderBy: { updatedAt: "desc" },
      select: { updatedAt: true, usageUpdatedAt: true },
    }),
    require("./media-financial-projection-service").financialProjectionState(tx, cleanCreatorId),
  ]);
  const authoritative = pipeline.authoritative;
  const batchIds = [...new Set([...ids, ...topRows.map((row) => row.mediaId)])];
  const windowIds = new Set(
    authoritative && pipeline.boundary === "window" && batchIds.length
      ? (await windowRows(tx, agencyId, cleanCreatorId, pipeline, { ids: batchIds })).map((r) => r.mediaId)
      : []
  );
  const evidence = { pipeline, windowIds };
  const rankById = new Map(topRows.map((asset, index) => [String(asset.mediaId), index + 1]));
  const assetById = new Map(assetRows.map((asset) => [String(asset.mediaId), asset]));
  const analytics = ids.map((mediaId) => {
    const asset = assetById.get(mediaId);
    if (asset) return assetAnalytics(asset, evidence, rankById.get(mediaId) || null, moneyState);
    return {
      ...analyticsBase(mediaId),
      ...coverageFields(pipeline),
      usageState: authoritative ? "NOT_APPLICABLE" : "UNKNOWN",
      chatEligibility: authoritative ? "NOT_ELIGIBLE" : "UNKNOWN",
      authoritative,
    };
  });
  const topAssets = topRows.map((asset, index) => topAsset(asset, evidence, index + 1, moneyState));
  const freshnessCandidates = [
    latestAsset?.updatedAt,
    latestAsset?.usageUpdatedAt,
    pipeline?.updatedAt,
    totals?._max?.lastSoldAt,
  ]
    .map((value) => (value ? new Date(value).getTime() : Number.NaN))
    .filter(Number.isFinite);

  return {
    ok: true,
    creatorId: cleanCreatorId,
    ...coverageFields(pipeline),
    summary: {
      ...coverageFields(pipeline),
      usedMediaCount: authoritative ? pipeline.projection.usedCreatorMedia : usedCount,
      unknownMediaCount: pipeline.projection.unknown,
      neverUsedCount: authoritative && pipeline.boundary === "end" ? pipeline.projection.neverUsed : null,
      notSentSinceCount: authoritative && pipeline.boundary === "window" ? pipeline.projection.neverUsed : null,
      protectedMediaCount: catalogCount,
      soldAssets,
      totalSales: exactMediaCount(totals?._sum?.soldCount),
      ...mediaRevenueFields(totals?._sum, moneyState),
      lastSaleAt: iso(totals?._max?.lastSoldAt),
    },
    analytics,
    topAssets,
    pipeline: includePipeline ? pipeline : null,
    freshness: freshnessCandidates.length ? new Date(Math.max(...freshnessCandidates)).toISOString() : null,
  };
}

async function checkProtectedVaultMedia({ agencyId, creatorId, mediaIds = [], operation = null, folderId = null, withDeleteFence = false, cleanup = false, db = null }) {
  const client = db || require("../prisma");
  const cleanCreatorId = clean(creatorId, 100);
  await requireCreator(client, agencyId, cleanCreatorId);
  const ids = cleanMediaIds(mediaIds, MAX_MEDIA_IDS);
  if (!ids.length) {
    return { ok: true, creatorId: cleanCreatorId, requested: 0, protectedMediaIds: [] };
  }
  const op = clean(operation, 40).toLowerCase();
  const targetFolderId = clean(folderId, 240);
  if (op === "hide_media" || op === "remove_from_list") {
    // Canonical ownership begins when the proven OF media id is committed to
    // CustomContentSubmission.ofMediaIds. CreatorMediaAsset is a later derived
    // projection and may not exist yet after a crash between relay confirmation
    // and Vault/Content-Library finalization. Destructive Vault writes must
    // therefore fence on the submission fact first, with the asset relation only
    // as a legacy/backfill compatibility source.
    const liveCanonical = await client.customContentSubmission.findMany({
      where: {
        agencyId, creatorId: cleanCreatorId, ofMediaIds: { hasSome: ids },
        ...unresolvedPipelineSubmissionWhere(),
      },
      select: { id: true, executionVaultFolderId: true, ofMediaIds: true },
    });

    const bySubmissionId = new Map((liveCanonical || []).map((row) => [String(row.id), row]));
    const ownership = new Map();
    for (const submission of liveCanonical || []) {
      for (const mediaId of cleanMediaIds(submission.ofMediaIds, MAX_MEDIA_IDS)) {
        if (!ids.includes(mediaId)) continue;
        const rows = ownership.get(mediaId) || [];
        rows.push(submission);
        ownership.set(mediaId, rows);
      }
    }

    let unresolvedIds = ids.filter((mediaId) => !ownership.has(mediaId));

    // Audit 47 convergence: CUSTOM identity comes from one shared provenance
    // authority. It includes exact validated COMPLETED relay proof, so this
    // destructive fence cannot lag behind provider truth while the submission
    // and CreatorMediaAsset projections are still catching up. Ownership
    // protection remains limited to live/unresolved pipeline submissions.
    if (unresolvedIds.length) {
      const provenance = await resolveCustomMediaProvenance({
        agencyId, creatorId: cleanCreatorId, mediaIds: unresolvedIds, db: client, maxMediaIds: MAX_MEDIA_IDS,
      });
      const referencedSubmissionIds = Array.from(new Set(unresolvedIds.flatMap((mediaId) =>
        [...(provenance.referencesByMedia.get(mediaId)?.values() || [])].map((ref) => clean(ref.submissionId, 180)).filter(Boolean)
      )));
      if (referencedSubmissionIds.length) {
        const liveReferenced = await client.customContentSubmission.findMany({
          where: { id: { in: referencedSubmissionIds }, agencyId, creatorId: cleanCreatorId, ...unresolvedPipelineSubmissionWhere() },
          select: { id: true, executionVaultFolderId: true, ofMediaIds: true },
        });
        const liveById = new Map((liveReferenced || []).map((row) => [String(row.id), row]));
        for (const mediaId of unresolvedIds) {
          for (const ref of provenance.referencesByMedia.get(mediaId)?.values() || []) {
            const submission = liveById.get(String(ref.submissionId || ""));
            if (!submission) continue;
            const rows = ownership.get(mediaId) || [];
            rows.push(submission);
            ownership.set(mediaId, rows);
          }
        }
      }
      unresolvedIds = ids.filter((mediaId) => !ownership.has(mediaId));
    }

    if (unresolvedIds.length) {
      const assets = await client.creatorMediaAsset.findMany({
        where: { agencyId, creatorId: cleanCreatorId, mediaId: { in: unresolvedIds }, source: "CUSTOM", customSubmissionId: { not: null } },
        select: { mediaId: true, customSubmissionId: true },
      });
      const missingSubmissionIds = Array.from(new Set((assets || [])
        .map((row) => clean(row.customSubmissionId, 180))
        .filter((id) => id && !bySubmissionId.has(id))));
      if (missingSubmissionIds.length) {
        const legacyLive = await client.customContentSubmission.findMany({
          where: { id: { in: missingSubmissionIds }, agencyId, creatorId: cleanCreatorId, ...unresolvedPipelineSubmissionWhere() },
          select: { id: true, executionVaultFolderId: true, ofMediaIds: true },
        });
        for (const row of legacyLive || []) bySubmissionId.set(String(row.id), row);
      }
      for (const asset of assets || []) {
        const submission = bySubmissionId.get(String(asset.customSubmissionId || ""));
        if (!submission) continue;
        const mediaId = String(asset.mediaId);
        const rows = ownership.get(mediaId) || [];
        rows.push(submission);
        ownership.set(mediaId, rows);
      }
    }

    const protectedMediaIds = ids.filter((mediaId) => {
      const submissions = ownership.get(mediaId) || [];
      if (!submissions.length) return false;
      if (op === "hide_media") return true;
      return submissions.some((submission) => {
        const pinnedFolderId = clean(submission.executionVaultFolderId, 240);
        return !pinnedFolderId || !targetFolderId || pinnedFolderId === targetFolderId;
      });
    });
    if (op === "hide_media" && withDeleteFence) {
      // One read binds every intended deletion (including missing rows) before
      // the provider write. Cleanup also protects assets activated since scanning.
      const { readDeleteFence } = require("./media-library-service");
      const candidates = ids.filter(id => !protectedMediaIds.includes(id));
      const { deleteFence, protectedIds } = await readDeleteFence(client, {
        agencyId, creatorId: cleanCreatorId, ids: candidates, cleanup,
      });
      return { ok: true, creatorId: cleanCreatorId, requested: ids.length,
        protectedMediaIds: [...protectedMediaIds, ...protectedIds], deleteFence };
    }
    return { ok: true, creatorId: cleanCreatorId, requested: ids.length, protectedMediaIds };
  }

  // Cleanup protection intentionally remains broader than manual mutation
  // protection: any active Media Library asset must survive automatic cleanup.
  const rows = await client.creatorMediaAsset.findMany({
    where: { agencyId, creatorId: cleanCreatorId, catalogActive: true, mediaId: { in: ids } },
    select: { mediaId: true },
    take: ids.length,
  });
  return { ok: true, creatorId: cleanCreatorId, requested: ids.length, protectedMediaIds: rows.map((row) => String(row.mediaId)) };
}

module.exports = {
  MAX_MEDIA_IDS,
  TOP_ASSET_LIMIT,
  cleanMediaIds,
  getVaultDirectoryIntelligence,
  checkProtectedVaultMedia,
};
