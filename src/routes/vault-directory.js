"use strict";

const express = require("express");
const { MAX_MEDIA_OFFSET } = require("../services/media-read-page");
const { z } = require("zod");
const {
  getVaultDirectoryIntelligence,
  checkProtectedVaultMedia,
} = require("../services/vault-directory-service");
const {
  getVaultUnsortedState,
  listVaultUnsortedMedia,
  scheduleVaultUnsortedScan,
  pauseVaultUnsortedScan,
  resumeVaultUnsortedScan,
  cancelVaultUnsortedScan,
} = require("../services/vault-unsorted-service");
const {
  getNeverUsedPipelineState,
  listVaultNeverUsedMedia,
} = require("../services/vault-never-used-service");

const { automationCreatorParamRequired } = require("../middleware/automation-permissions");
const { requireProductPermission } = require("../middleware/product-access");

const router = express.Router();

const unsortedStartSchema = z.object({
  mode: z.enum(["incremental", "full"]).optional(),
  source: z.string().max(80).optional(),
  priority: z.number().int().min(0).max(200).optional(),
});
const unsortedListSchema = z.object({
  readVersion: z.union([z.literal(1), z.literal(2)]).default(1),
  cursor: z.string().min(1).max(4096).nullable().optional(),
  offset: z.number().int().min(0).max(MAX_MEDIA_OFFSET).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  type: z.enum(["photo", "video", "audio", "gif", "unknown"]).optional().nullable(),
});
const neverUsedListSchema = z.object({
  coverageVersion: z.union([z.literal(1),z.literal(2)]).default(1),
  coverageRevision: z.string().min(1).max(128).optional(),
  offset: z.number().int().min(0).max(MAX_MEDIA_OFFSET).optional(),
  limit: z.number().int().min(1).max(100).optional(),
  type: z.enum(["photo", "video", "audio", "gif", "unknown"]).optional().nullable(),
});

router.param("creatorId", automationCreatorParamRequired());

function sendError(res, error, fallbackCode) {
  const code = error?.code || fallbackCode;
  const status = Number(error?.status) || (code === "CREATOR_NOT_FOUND" ? 404 : code === "MEDIA_IDS_INVALID" ? 400 : 500);
  return res.status(status).json({ ok: false, code, error: String(error?.message || error || "Vault directory request failed") });
}

function vaultManagementRequired(req, res, next) {
  requireProductPermission(req, "content.manage_vault", { code: "VAULT_MANAGE_FORBIDDEN" })
    .then(() => next())
    .catch((error) => sendError(res, error, "VAULT_MANAGE_FORBIDDEN"));
}


router.get("/:creatorId/unsorted", async (req, res) => {
  try {
    return res.json(await getVaultUnsortedState({
      agencyId: req.auth.agencyId,
      creatorId: req.params.creatorId,
    }));
  } catch (error) {
    return sendError(res, error, "VAULT_UNSORTED_STATE_FAILED");
  }
});

router.post("/:creatorId/unsorted/items", async (req, res) => {
  try {
    const input = unsortedListSchema.parse(req.body || {});
    return res.json(await listVaultUnsortedMedia({
      agencyId: req.auth.agencyId,
      creatorId: req.params.creatorId,
      ...input,
    }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "VAULT_UNSORTED_LIST_FAILED");
  }
});

router.post("/:creatorId/unsorted/scans", vaultManagementRequired, async (req, res) => {
  try {
    const input = unsortedStartSchema.parse(req.body || {});
    const result = await scheduleVaultUnsortedScan({
      agencyId: req.auth.agencyId,
      creatorId: req.params.creatorId,
      userId: req.auth.userId,
      mode: input.mode || "incremental",
      source: input.source || "vault_ui",
      priority: input.priority ?? 80,
    });
    return res.status(result.created ? 202 : 200).json(result);
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "VAULT_UNSORTED_START_FAILED");
  }
});

router.post("/:creatorId/unsorted/pause", vaultManagementRequired, async (req, res) => {
  try {
    return res.json(await pauseVaultUnsortedScan({ agencyId: req.auth.agencyId, creatorId: req.params.creatorId, userId: req.auth.userId }));
  } catch (error) {
    return sendError(res, error, "VAULT_UNSORTED_PAUSE_FAILED");
  }
});

router.post("/:creatorId/unsorted/resume", vaultManagementRequired, async (req, res) => {
  try {
    return res.json(await resumeVaultUnsortedScan({ agencyId: req.auth.agencyId, creatorId: req.params.creatorId, userId: req.auth.userId }));
  } catch (error) {
    return sendError(res, error, "VAULT_UNSORTED_RESUME_FAILED");
  }
});

router.post("/:creatorId/unsorted/cancel", vaultManagementRequired, async (req, res) => {
  try {
    return res.json(await cancelVaultUnsortedScan({ agencyId: req.auth.agencyId, creatorId: req.params.creatorId, userId: req.auth.userId }));
  } catch (error) {
    return sendError(res, error, "VAULT_UNSORTED_CANCEL_FAILED");
  }
});

router.get("/:creatorId/never-used", async (req, res) => {
  try {
    const scope = { agencyId: req.auth.agencyId, creatorId: req.params.creatorId };
    return res.json(await require("../services/operational-command-service").withOperationView(
      require("../prisma"), scope.agencyId, scope.creatorId, ["vault", "dialog"], () => getNeverUsedPipelineState({ ...scope, coverageVersion: req.query?.coverageVersion === "2" ? 2 : 1 })));
  }
  catch (error) { return sendError(res, error, "VAULT_NEVER_USED_PIPELINE_FAILED"); }
});

router.post("/:creatorId/never-used/items", async (req, res) => {
  try {
    const input = neverUsedListSchema.parse(req.body || {});
    return res.json(await listVaultNeverUsedMedia({
      agencyId: req.auth.agencyId,
      creatorId: req.params.creatorId,
      ...input,
    }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "VAULT_NEVER_USED_LIST_FAILED");
  }
});

router.post("/:creatorId/intelligence", async (req, res) => {
  if (req.body?.mediaIds != null && (!Array.isArray(req.body.mediaIds) || req.body.mediaIds.length > 5000))
    return res.status(400).json({ ok: false, code: "MEDIA_IDS_INVALID", error: "Expected up to 5000 media IDs" });
  try {
    const result = await require("../services/media-money-viewer-service").readMediaWithViewer({
      userId: req.auth.userId, creatorId: req.params.creatorId, member: req.auth.membership || req.member || null,
    }, ({ db, creator, moneyAllowed }) => getVaultDirectoryIntelligence({
      db, moneyAllowed, agencyId: creator.agencyId, creatorId: creator.id,
      mediaIds: req.body?.mediaIds || [],
      includePipeline: req.body?.includePipeline !== false,
      coverageVersion: req.body?.coverageVersion === 2 ? 2 : 1,
      coverageRevision: req.body?.coverageRevision,
      analyticsOnly: req.body?.analyticsOnly === true,
    }));
    return res.json(result);
  } catch (error) {
    return sendError(res, error, "VAULT_DIRECTORY_INTELLIGENCE_FAILED");
  }
});

router.post("/:creatorId/protection-check", async (req, res) => {
  try {
    const result = await checkProtectedVaultMedia({
      agencyId: req.auth.agencyId,
      creatorId: req.params.creatorId,
      mediaIds: req.body?.mediaIds || [],
      operation: req.body?.operation || null,
      withDeleteFence: req.body?.withDeleteFence === true,
      cleanup: req.body?.cleanup === true,
      folderId: req.body?.folderId || null,
      includePipeline: req.body?.includePipeline !== false,
    });
    return res.json(result);
  } catch (error) {
    return sendError(res, error, "VAULT_DIRECTORY_PROTECTION_CHECK_FAILED");
  }
});

module.exports = router;
