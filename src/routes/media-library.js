"use strict";

const express = require("express");
const { MAX_MEDIA_OFFSET } = require("../services/media-read-page");
const { z } = require("zod");
const { automationCreatorParamRequired } = require("../middleware/automation-permissions");
const { requireProductPermission, requireProductDevice, currentAccessEpoch } = require("../middleware/product-access");
const { assertExecutionAccessFence } = require("../services/execution-access-fence-service");
const {
  getMediaMetadata,
  searchMediaLibrary,
  upsertMediaMetadata,
  listStorylines,
  replaceUsageSources,
  mutateFolderMembership,
  deleteMediaAssets,
  getMediaSalesSummary,
  listMediaSalesAssets,
} = require("../services/media-library-service");

const router = express.Router();

const mediaIdsSchema = z.object({
  mediaIds: z.array(z.string().min(1).max(240)).max(5000),
});
const searchSchema = z.object({
  query: z.string().max(240).default(""),
  scope: z.enum(["everything", "description", "tags", "folders"]).default("everything"),
  folderId: z.string().max(240).nullable().optional(),
  folderMatchIds: z.array(z.string().min(1).max(240)).max(500).optional(),
  mediaType: z.enum(["all", "photo", "video", "audio", "gif", "unknown"]).nullable().optional(),
  offset: z.number().int().min(0).max(MAX_MEDIA_OFFSET).optional(),
  limit: z.number().int().min(1).max(100).optional(),
});
const metadataSchema = z.object({
  mediaType: z.enum(["photo", "video", "audio", "gif", "unknown"]),
  durationSec: z.number().int().min(0).max(86400).nullable().optional(),
  description: z.string().max(12000),
  manualTags: z.array(z.string().max(80)).max(100),
  visibleBodyParts: z.array(z.string().max(80)).max(100),
  accessType: z.enum(["free", "paid"]),
  minPrice: z.number().min(0).max(20_000_000),
  idealPrice: z.number().min(0).max(20_000_000),
  storylineName: z.string().max(200).nullable().optional(),
  storylineOrder: z.number().int().min(-100000).max(100000).nullable().optional(),
  storylineRole: z.enum(["main", "additional"]).nullable().optional(),
});
// The v2 service validates bounded stable facts and their hash/count manifest.
// Keep these objects intact: stripping proof fields before validation is unsafe
// during rolling deployments, and would invalidate the canonical page hash.
const usageSourcesSchema = z.object({
  accessEpoch: z.number().int().min(0),
  sources: z.array(z.object({ protocolVersion: z.literal(2) }).passthrough()).min(1).max(25),
});
const folderMutationSchema = z.object({
  mediaIds: z.array(z.string().min(1).max(240)).min(1).max(5000),
  folderId: z.string().min(1).max(240),
  action: z.enum(["add", "remove"]),
});
const salesListSchema = z.object({
  offset: z.number().int().min(0).max(MAX_MEDIA_OFFSET).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  mediaType: z.enum(["photo", "video", "audio", "gif", "unknown"]).nullable().optional(),
});

const currentCreatorRequired = automationCreatorParamRequired();
router.param("creatorId", (req, res, next, value) => {
  // An authenticated original actor may deliver an already-issued receipt
  // after model permission changes. The receipt service checks its immutable
  // original device/user/model binding; no new physical permission is granted.
  if (/\/folders\/authority-v1\/settle$/.test(req.path)) return next();
  return currentCreatorRequired(req, res, next, value);
});

function sendError(res, error, fallbackCode) {
  if (error instanceof z.ZodError) {
    return res.status(400).json({
      ok: false,
      code: "VALIDATION_ERROR",
      error: error.issues?.[0]?.message || "Validation error",
    });
  }
  const code = error?.code || fallbackCode;
  const status = Number(error?.status) || (code === "CREATOR_NOT_FOUND" ? 404
    : ["MEDIA_ID_MISSING", "MEDIA_IDS_INVALID"].includes(code) ? 400
      : 500);
  return res.status(status).json({
    ok: false,
    code,
    error: String(error?.message || error || "Media Library request failed"),
    ...(error?.sourceKey ? { sourceKey: error.sourceKey } : {}),
    ...(error?.reason ? { reason: error.reason } : {}),
  });
}

function vaultManagementRequired(req, res, next) {
  requireProductPermission(req, "content.manage_vault", { code: "MEDIA_LIBRARY_MANAGE_FORBIDDEN" })
    .then(() => next())
    .catch((error) => sendError(res, error, "MEDIA_LIBRARY_MANAGE_FORBIDDEN"));
}

router.post("/:creatorId/assets/query", async (req, res) => {
  try {
    const input = mediaIdsSchema.parse(req.body || {});
    return res.json(await getMediaMetadata({
      agencyId: req.auth.agencyId,
      creatorId: req.params.creatorId,
      mediaIds: input.mediaIds,
    }));
  } catch (error) {
    return sendError(res, error, "MEDIA_LIBRARY_QUERY_FAILED");
  }
});

router.post("/:creatorId/assets/search", async (req, res) => {
  try {
    const input = searchSchema.parse(req.body || {});
    return res.json(await searchMediaLibrary({
      agencyId: req.auth.agencyId,
      creatorId: req.params.creatorId,
      ...input,
    }));
  } catch (error) {
    return sendError(res, error, "MEDIA_LIBRARY_SEARCH_FAILED");
  }
});

router.put("/:creatorId/assets/:mediaId/metadata", vaultManagementRequired, async (req, res) => {
  try {
    const input = metadataSchema.parse(req.body || {});
    return res.json(await upsertMediaMetadata({
      agencyId: req.auth.agencyId,
      creatorId: req.params.creatorId,
      mediaId: req.params.mediaId,
      input,
      userId: req.auth.userId,
    }));
  } catch (error) {
    return sendError(res, error, "MEDIA_LIBRARY_METADATA_UPDATE_FAILED");
  }
});

router.get("/:creatorId/storylines", async (req, res) => {
  try {
    return res.json(await listStorylines({
      agencyId: req.auth.agencyId,
      creatorId: req.params.creatorId,
    }));
  } catch (error) {
    return sendError(res, error, "MEDIA_LIBRARY_STORYLINES_FAILED");
  }
});

async function putCurrentAuthorizedUsageSources(req, res) {
  try {
    requireProductDevice(req, req.auth?.deviceId);
    const input = usageSourcesSchema.parse(req.body || {});
    const admittedAccessEpoch = currentAccessEpoch(req);
    if (!Number.isInteger(admittedAccessEpoch) || input.accessEpoch !== admittedAccessEpoch) {
      const error = new Error("Media Library usage sync authorization generation is stale");
      error.code = "MEDIA_LIBRARY_USAGE_AUTHORIZATION_STALE";
      error.status = 409;
      throw error;
    }
    const memberId = String(req.auth?.memberId || req.auth?.membership?.id || "").trim();
    const userId = String(req.auth?.userId || "").trim();
    const creatorId = String(req.params.creatorId || "").trim();
    const commitGuard = async (tx) => assertExecutionAccessFence({
      db: tx,
      agencyId: req.auth.agencyId,
      userId,
      memberId,
      accessEpoch: input.accessEpoch,
      creatorId,
      lock: true,
    });
    return res.json(await replaceUsageSources({
      agencyId: req.auth.agencyId,
      creatorId,
      sources: input.sources,
      commitGuard,
    }));
  } catch (error) {
    return sendError(res, error, "MEDIA_LIBRARY_USAGE_SYNC_FAILED");
  }
}

// New Desktop builds use a versioned path so they fail closed against an old
// backend replica instead of having accessEpoch stripped by the legacy Zod
// object and committing without generation proof during a rolling deploy.
router.put("/:creatorId/usage-sources/complete-v2/current-authorized", putCurrentAuthorizedUsageSources);
router.put("/:creatorId/usage-sources/current-authorized", putCurrentAuthorizedUsageSources);
// The legacy path remains mounted only with the same mandatory proof. Old
// Desktop builds therefore fail closed after the backend rollout.
router.put("/:creatorId/usage-sources", putCurrentAuthorizedUsageSources);

const pairAuthority = require("../services/vault-folder-pair-authority-service");
const { READBACK_VERSION, evidenceSchema } = require("../services/vault-folder-readback");
const pairId = z.string().min(1).max(240);
const pairBase = z.object({ protocol: z.literal(pairAuthority.PROTOCOL), deviceId: pairId, submissionId: pairId.optional() });
const pairIdentity = pairBase.extend({ intentId: pairId, folderId: pairId });
const pairRevision = z.object({ mediaId: pairId, revision: z.number().int().min(0) }).strict();
const pairSnapshot = pairBase.extend({ folderId: pairId, mediaIds: z.array(pairId).min(1).max(5000) }).strict();
const pairPrepare = pairIdentity.extend({ action: z.enum(["add", "remove"]), expected: z.array(pairRevision).min(1).max(5000), gatePermitId: pairId }).strict();
const pairSettle = pairIdentity.extend({ results: z.array(pairRevision.extend({ outcome: z.enum(["APPLIED", "UNKNOWN", "UNUSED"]), receipt: z.record(z.unknown()).optional() }).strict()).min(1).max(5000) }).strict();
const pairResolutionIdentity = pairIdentity.extend({ mediaId: pairId, revision: z.number().int().min(0) });
const pairResolve = pairResolutionIdentity.extend({ resolution: z.enum(["READBACK", "USER"]), present: z.boolean(), resolutionFence: pairId.optional(), evidence: evidenceSchema.optional() }).strict();
function pairRoute(suffix, schema, operation) {
  router.post(`/:creatorId/folders/authority-v1/${suffix}`, async (req, res) => {
    try {
      const input = schema.parse(req.body || {});
      requireProductDevice(req, input.deviceId);
      const agencyId = req.auth.agencyId, creatorId = req.params.creatorId;
      const authorize = async tx => {
        await assertExecutionAccessFence({ db: tx, agencyId, creatorId, userId: req.auth.userId,
          memberId: req.auth.membership?.id || req.member?.id, accessEpoch: currentAccessEpoch(req), lock: true });
        if (input.submissionId && input.resolution !== "USER" && suffix !== "blocked") {
          let binding = input;
          if (!["snapshot", "prepare"].includes(suffix)) {
            const rows = await tx.$queryRawUnsafe('SELECT "submissionId", action, expected FROM "VaultFolderIntent" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "intentId"=$3 AND "folderId"=$4', agencyId, creatorId, input.intentId, input.folderId);
            if (!rows[0] || rows[0].submissionId !== input.submissionId) throw Object.assign(new Error("Custom intent binding changed"), {code:"CUSTOM_FOLDER_BINDING_MISMATCH",status:403});
            binding = {...input, action:rows[0].action, mediaIds:rows[0].expected.map(x=>x.mediaId)};
          }
          await require("../services/custom-content-library-service").authorizeCustomFolderPlacement({db:tx,agencyId,creatorId,
            member:req.auth.membership||req.member,submissionId:input.submissionId,folderId:input.folderId,
            action:binding.action||"add",mediaIds:binding.mediaIds||binding.expected.map(x=>x.mediaId)});
        } else await requireProductPermission(req, "content.manage_vault", {db:tx,code:"MEDIA_LIBRARY_MANAGE_FORBIDDEN"});
      };
      const assertWritable = async (tx, mediaIds) => {
        if (input.action !== "remove") return;
        const ownership = await require("../services/media-library-service").liveCustomOwnershipByMedia({ db:tx,agencyId,creatorId,mediaIds });
        return mediaIds.filter(mediaId=>(ownership.get(mediaId)||[]).some(row=>!row.executionVaultFolderId||row.executionVaultFolderId===input.folderId));
      };
      return res.json(await operation({...input,agencyId,creatorId,userId:req.auth.userId,authorize,assertWritable}));
    } catch(error) { return sendError(res,error,"VAULT_PAIR_AUTHORITY_FAILED"); }
  });
}
pairRoute("snapshot", pairSnapshot, pairAuthority.snapshotFolderPairs);
pairRoute("delivery-refresh", pairBase.omit({submissionId:true}).extend({
  folderId:pairId, mediaIds:z.array(pairId).min(1).max(5000),
  proof:z.object({
    generation:pairId, revision:z.string().regex(/^(0|[1-9]\d{0,18})$/),
    challenge:z.string().length(64), signature:z.string().regex(/^[a-f0-9]{64}$/),
    count:z.number().int().positive().safe(),
  }).strict().optional(),
}).strict(),pairAuthority.refreshDeliveryFolder);
pairRoute("prepare", pairPrepare, pairAuthority.prepareFolderIntent);
pairRoute("settle", pairSettle, pairAuthority.settleFolderIntent);
pairRoute("resolution-fence", pairResolutionIdentity.extend({ readbackVersion: z.literal(READBACK_VERSION).optional() }).strict(), pairAuthority.fenceFolderReadback);
pairRoute("resolve", pairResolve, pairAuthority.resolveFolderIntent);
pairRoute("blocked", pairBase.extend({cursor:z.string().max(2000).optional()}).strict(), pairAuthority.listBlockedFolderPairs);

router.post("/:creatorId/folders/mutate", vaultManagementRequired, async (req, res) => {
  try {
    const input = folderMutationSchema.parse(req.body || {});
    return res.json(await mutateFolderMembership({
      agencyId: req.auth.agencyId,
      creatorId: req.params.creatorId,
      mediaIds: input.mediaIds,
      folderId: input.folderId,
      action: input.action,
    }));
  } catch (error) {
    return sendError(res, error, "MEDIA_LIBRARY_FOLDER_MUTATION_FAILED");
  }
});

router.post("/:creatorId/assets/delete", vaultManagementRequired, async (req, res) => {
  try {
    const input = mediaIdsSchema.parse(req.body || {});
    await requireProductPermission(req, "content.delete_posts", { code: "VAULT_DELETE_FORBIDDEN" });
    return res.json(await deleteMediaAssets({
      agencyId: req.auth.agencyId,
      creatorId: req.params.creatorId,
      mediaIds: input.mediaIds,
    }));
  } catch (error) {
    return sendError(res, error, "MEDIA_LIBRARY_DELETE_FAILED");
  }
});

router.get("/:creatorId/sales/summary", async (req, res) => {
  try {
    return res.json(await require("../services/media-money-viewer-service").readMediaWithViewer({
      userId: req.auth.userId, creatorId: req.params.creatorId, member: req.auth.membership || req.member || null,
    }, ({ db, creator }) => getMediaSalesSummary({ db, agencyId: creator.agencyId, creatorId: creator.id })));
  } catch (error) {
    return sendError(res, error, "MEDIA_LIBRARY_SALES_SUMMARY_FAILED");
  }
});

router.post("/:creatorId/sales/assets", async (req, res) => {
  try {
    const input = salesListSchema.parse(req.body || {});
    return res.json(await require("../services/media-money-viewer-service").readMediaWithViewer({
      userId: req.auth.userId, creatorId: req.params.creatorId, member: req.auth.membership || req.member || null,
    }, ({ db, creator, moneyAllowed }) => listMediaSalesAssets({ db, agencyId: creator.agencyId, creatorId: creator.id, moneyAllowed, ...input })));
  } catch (error) {
    return sendError(res, error, "MEDIA_LIBRARY_SALES_ASSETS_FAILED");
  }
});

module.exports = router;
