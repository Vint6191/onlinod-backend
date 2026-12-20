"use strict";

const express = require("express");
const { z } = require("zod");
const { requireProductCreator, requireProductDevice, requireProductPermission, currentAccessEpoch } = require("../middleware/product-access");
const {
  PRODUCT_WRITE_KINDS,
  ProgrammaticOfWriteAuthorityError,
  reserveMassLogicalIntent,
  getCurrentMassLogicalIntent,
  acknowledgeMassLogicalIntent,
  abandonMassLogicalIntentPrecommit,
  authorizeNativeMassWrite,
  completeNativeMassWrite,
  reserveProgrammaticWrite,
  startProgrammaticWrite,
  prepareProgrammaticWrite,
  prepareExactProgrammaticWrite,
  settleExactProgrammaticWrite,
  checkpointProgrammaticWrite,
  completeProgrammaticWrite,
  failProgrammaticWrite,
  reconcileProgrammaticWrite,
  closeProgrammaticWriteUnresolved,
  resolveProgrammaticWriteUnresolvedMatched,
  getProgrammaticWrite,
  inspectProgrammaticWriteByIdempotency,
} = require("../services/programmatic-of-write-authority-service");

const router = express.Router();
const { EXACT_OF_RECEIPT_PROTOCOL, EXACT_RECEIPT_KINDS, validateExactReceipt } = require("../services/exact-of-receipt-contract");
const PUBLIC_RESERVE_KINDS = new Set(["MASS_QUEUE_CREATE", "MASS_QUEUE_CANCEL", "VAULT_RELAY_SEND", "VAULT_CREATE_LIST"]);
const PUBLIC_LEASE_KINDS = new Set([...PUBLIC_RESERVE_KINDS, "CUSTOM_RELAY_SEND"]);
const leaseSchema = z.object({
  deviceId: z.string().min(1).max(180),
  leaseToken: z.string().min(20).max(500),
  leaseRevision: z.number().int().min(1),
});
function sendError(res, error, fallback = "PROGRAMMATIC_WRITE_FAILED") {
  const status = Number(error?.status);
  return res.status(Number.isFinite(status) && status >= 400 && status < 600 ? status : 500).json({ ok: false, code: error?.code || fallback, error: error?.message || "Programmatic write request failed" });
}
function actor(req) {
  const member = req.auth.membership || req.member;
  return { agencyId: req.auth.agencyId, userId: req.auth.userId, memberId: member.id, accessEpoch: currentAccessEpoch(req) };
}
async function publicKindAccess(req, kind, creatorId, deviceId) {
  const normalized = String(kind || "").trim().toUpperCase();
  const config = PRODUCT_WRITE_KINDS[normalized];
  if (!config || !PUBLIC_RESERVE_KINDS.has(normalized)) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_KIND_FORBIDDEN", "This write kind is not available through the public product authority API", 403);
  requireProductDevice(req, deviceId, { requiredCode: "PROGRAMMATIC_WRITE_DEVICE_REQUIRED", mismatchCode: "PROGRAMMATIC_WRITE_DEVICE_IDENTITY_MISMATCH" });
  await requireProductCreator(req, creatorId);
  if (config.permissionKey) await requireProductPermission(req, config.permissionKey, { code: "PROGRAMMATIC_WRITE_PERMISSION_FORBIDDEN" });
  return { normalized, config };
}
function publicKindDevice(req, kind, deviceId) {
  const normalized = String(kind || "").trim().toUpperCase();
  const config = PRODUCT_WRITE_KINDS[normalized];
  if (!config || !PUBLIC_LEASE_KINDS.has(normalized)) throw new ProgrammaticOfWriteAuthorityError("PROGRAMMATIC_WRITE_KIND_FORBIDDEN", "This write kind is not available through the public product authority API", 403);
  requireProductDevice(req, deviceId, { requiredCode: "PROGRAMMATIC_WRITE_DEVICE_REQUIRED", mismatchCode: "PROGRAMMATIC_WRITE_DEVICE_IDENTITY_MISMATCH" });
  return { normalized, config };
}


router.post("/mass-native/preflight", async (req, res) => {
  try {
    const input = z.object({
      authorityVersion: z.enum(["MASS_NATIVE_V2", "MASS_NATIVE_V3"]),
      creatorId: z.string().min(1).max(180),
      deviceId: z.string().min(1).max(180),
      operation: z.enum(["CREATE", "CANCEL"]),
      scheduled: z.boolean().optional(),
      requestKey: z.string().min(3).max(500),
      queueId: z.string().min(1).max(180).optional().nullable(),
    }).parse(req.body || {});
    requireProductDevice(req, input.deviceId, { requiredCode: "PROGRAMMATIC_WRITE_DEVICE_REQUIRED", mismatchCode: "PROGRAMMATIC_WRITE_DEVICE_IDENTITY_MISMATCH" });
    await requireProductCreator(req, input.creatorId);
    await requireProductPermission(req, "chats.mass_message", { code: "PROGRAMMATIC_WRITE_PERMISSION_FORBIDDEN" });
    // Older Desktop builds did not distinguish immediate and scheduled native
    // sends. They remain compatible when the caller may perform either action.
    if (input.operation === "CREATE" && input.scheduled !== false) {
      try {
        await requireProductPermission(req, "chats.schedule", { code: "PROGRAMMATIC_WRITE_PERMISSION_FORBIDDEN" });
      } catch (error) {
        if (input.scheduled === undefined && error.code === "PROGRAMMATIC_WRITE_PERMISSION_FORBIDDEN") {
          throw new ProgrammaticOfWriteAuthorityError("MASS_SCHEDULE_DECLARATION_REQUIRED", "Update Desktop to send immediately without scheduling permission", 426);
        }
        throw error;
      }
    }
    return res.json(await authorizeNativeMassWrite({ ...actor(req), ...input }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "MASS_NATIVE_PREFLIGHT_FAILED");
  }
});

router.post("/mass-native/:writeId/complete", async (req, res) => {
  try {
    const input = z.object({
      authorityVersion: z.literal("MASS_NATIVE_V2"), creatorId: z.string().min(1).max(180), deviceId: z.string().min(1).max(180),
      requestKey: z.string().min(3).max(500), queueId: z.string().min(1).max(180), writeCommitRevision: z.number().int().min(1),
    }).parse(req.body || {});
    // Settlement records an exact response for an already-authorized physical
    // request. Do not re-run current creator permission here: a permission or
    // assignment change racing the 2xx must not erase the external fact.
    requireProductDevice(req, input.deviceId, { requiredCode: "PROGRAMMATIC_WRITE_DEVICE_REQUIRED", mismatchCode: "PROGRAMMATIC_WRITE_DEVICE_IDENTITY_MISMATCH" });
    return res.json(await completeNativeMassWrite({ ...actor(req), ...input, writeId: req.params.writeId }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "MASS_NATIVE_COMPLETE_FAILED");
  }
});

router.post("/mass-intent/reserve", async (req, res) => {
  try {
    const input = z.object({
      creatorId: z.string().min(1).max(180), deviceId: z.string().min(1).max(180), dispatchId: z.string().min(1).max(180),
      payloadFingerprint: z.string().min(8).max(200), payload: z.record(z.unknown()).optional(), maxAttempts: z.number().int().min(1).max(20).optional(),
    }).parse(req.body || {});
    await publicKindAccess(req, "MASS_QUEUE_CREATE", input.creatorId, input.deviceId);
    return res.json(await reserveMassLogicalIntent({ ...actor(req), ...input }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "MASS_INTENT_RESERVE_FAILED");
  }
});

router.get("/mass-intent/:creatorId", async (req, res) => {
  try {
    const input = z.object({ creatorId: z.string().min(1).max(180), deviceId: z.string().min(1).max(180) }).parse({ creatorId: req.params.creatorId, deviceId: req.query.deviceId });
    await publicKindAccess(req, "MASS_QUEUE_CREATE", input.creatorId, input.deviceId);
    return res.json(await getCurrentMassLogicalIntent({ ...actor(req), ...input }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "MASS_INTENT_GET_FAILED");
  }
});

router.post("/mass-intent/:dispatchId/acknowledge", async (req, res) => {
  try {
    const input = z.object({ creatorId: z.string().min(1).max(180), deviceId: z.string().min(1).max(180) }).parse(req.body || {});
    await publicKindAccess(req, "MASS_QUEUE_CREATE", input.creatorId, input.deviceId);
    return res.json(await acknowledgeMassLogicalIntent({ ...actor(req), ...input, dispatchId: req.params.dispatchId }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "MASS_INTENT_ACK_FAILED");
  }
});

router.post("/mass-intent/:dispatchId/abandon-precommit", async (req, res) => {
  try {
    const input = z.object({ creatorId: z.string().min(1).max(180), deviceId: z.string().min(1).max(180) }).parse(req.body || {});
    await publicKindAccess(req, "MASS_QUEUE_CREATE", input.creatorId, input.deviceId);
    return res.json(await abandonMassLogicalIntentPrecommit({ ...actor(req), ...input, dispatchId: req.params.dispatchId }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "MASS_INTENT_ABANDON_FAILED");
  }
});


const massObservation = require("../services/mass-queue-observation-service");
const massIdentity = {
  creatorId: z.string().min(1).max(180), deviceId: z.string().min(1).max(180),
  purpose: z.enum(["BROWSE", "RETIREMENT"]).default("BROWSE"),
};
const massToken = z.string().min(1).max(180);
function massRoute(path, schema, method) {
  router.post(path, async (req, res) => {
    try {
      const input = schema.parse(req.body || {});
      requireProductDevice(req, input.deviceId, { requiredCode: "PROGRAMMATIC_WRITE_DEVICE_REQUIRED", mismatchCode: "PROGRAMMATIC_WRITE_DEVICE_IDENTITY_MISMATCH" });
      return res.json(await method({ ...actor(req), ...input }));
    }
    catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
      return sendError(res, error, "MASS_QUEUE_OBSERVATION_FAILED");
    }
  });
}
massRoute("/mass-warnings/list", z.object({ creatorId: z.string().min(1).max(180), deviceId: z.string().min(1).max(180),
  limit: z.number().int().min(1).max(100).optional(), cursor: z.string().max(1000).optional().nullable() }).strict(), massObservation.listMassLateReceiptWarnings);
router.post("/mass-warning/:warningId/viewed", async (req, res) => {
  try {
    const input = z.object({ creatorId: z.string().min(1).max(180), deviceId: z.string().min(1).max(180) }).strict().parse(req.body || {});
    requireProductDevice(req, input.deviceId, { requiredCode: "PROGRAMMATIC_WRITE_DEVICE_REQUIRED", mismatchCode: "PROGRAMMATIC_WRITE_DEVICE_IDENTITY_MISMATCH" });
    return res.json(await massObservation.markMassLateReceiptWarningViewed({ ...actor(req), ...input, warningId: req.params.warningId }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "MASS_WARNING_VIEW_FAILED");
  }
});
massRoute("/mass-queue/history", z.object({ creatorId: z.string().min(1).max(180), deviceId: z.string().min(1).max(180),
  historyVersion: z.enum(["MASS_ATTEMPT_HISTORY_V1"]).optional(),
  limit: z.number().int().min(1).max(100).optional(), cursor: z.string().max(1000).optional().nullable() }).strict(),
  input => massObservation.listNativeMassOperationHistory({ ...input, legacyHistory: input.historyVersion !== "MASS_ATTEMPT_HISTORY_V1" }));
massRoute("/mass-queue/retirement-state", z.object({ deviceId: z.string().min(1).max(180), cursor: z.string().max(180).optional().nullable() }).strict(), massObservation.listMassRetirementState);
massRoute("/mass-queue/snapshot-fence", z.object({ ...massIdentity, protocol: z.string().optional(), snapshotRequestId: z.string().uuid().optional() }).strict(), massObservation.beginMassRemoteQueueSnapshot);
massRoute("/mass-queue/snapshot-page", z.object({ ...massIdentity, snapshotFenceToken: massToken,
  page: z.number().int().min(0).max(200), snapshotItemCount: z.number().int().min(0).max(100000),
  queueIds: z.array(z.string().min(1).max(180)).max(500), final: z.boolean(),
}).strict(), massObservation.appendMassRemoteQueueSnapshot);
massRoute("/mass-queue/reconcile-snapshot", z.object({ ...massIdentity, snapshotFenceToken: massToken }).strict(), massObservation.reconcileMassRemoteQueueSnapshot);
massRoute("/mass-queue/release-retirement", z.object({ ...massIdentity, retirementId: massToken, abortOwnPreparation: z.boolean().optional() }).strict(), massObservation.releaseMassRetirement);

router.post("/reserve", async (req, res) => {
  try {
    const input = z.object({
      kind: z.string().min(1).max(80), creatorId: z.string().min(1).max(180), deviceId: z.string().min(1).max(180),
      idempotencyKey: z.string().min(1).max(500), payloadFingerprint: z.string().min(8).max(200),
      payload: z.record(z.unknown()).optional(), targetId: z.string().max(180).optional().nullable(), fanId: z.string().max(180).optional().nullable(), dialogId: z.string().max(180).optional().nullable(),
      leaseMs: z.number().int().min(30_000).max(10 * 60_000).optional(), maxAttempts: z.number().int().min(1).max(20).optional(),
    }).parse(req.body || {});
    const { normalized, config } = await publicKindAccess(req, input.kind, input.creatorId, input.deviceId);
    return res.json(await reserveProgrammaticWrite({ ...actor(req), ...input, kind: normalized, permissionKeyOverride: config.permissionKey }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "PROGRAMMATIC_WRITE_RESERVE_FAILED");
  }
});

// Versioned route: an older backend returns404 before mutating COMMITTING.
// A new Desktop must never discover a missing receipt capability after an old
// replica has already issued a physical-write permit.
router.post("/:writeId/prepare-mass-write", async (req, res) => {
  try {
    const input = leaseSchema.extend({ creatorId: z.string().min(1).max(180), kind: z.enum(["MASS_QUEUE_CREATE", "MASS_QUEUE_CANCEL"]), protocol: z.literal("MASS_RECEIPT_V1") }).strict().parse(req.body || {});
    const { normalized, config } = await publicKindAccess(req, input.kind, input.creatorId, input.deviceId);
    return res.json(await prepareProgrammaticWrite({ ...actor(req), ...input, writeId: req.params.writeId, kind: normalized, permissionKey: config.permissionKey }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: "Invalid MASS receipt protocol" });
    return sendError(res, error, "MASS_PREPARE_FAILED");
  }
});

router.post("/:writeId/prepare-exact-write", async (req, res) => {
  try {
    const input = leaseSchema.extend({ protocol: z.literal(EXACT_OF_RECEIPT_PROTOCOL), creatorId: z.string().min(1).max(180), kind: z.enum(EXACT_RECEIPT_KINDS),
      relayProofVersion: z.literal(1).optional() }).strict().parse(req.body || {});
    const { normalized, config } = publicKindDevice(req, input.kind, input.deviceId);
    await requireProductCreator(req, input.creatorId);
    if (config.permissionKey) await requireProductPermission(req, config.permissionKey, { code: "PROGRAMMATIC_WRITE_PERMISSION_FORBIDDEN" });
    return res.json(await prepareExactProgrammaticWrite({ ...actor(req), ...input, kind: normalized, writeId: req.params.writeId, permissionKey: config.permissionKey }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "EXACT_RECEIPT_PROTOCOL_REQUIRED", error: "Invalid exact receipt prepare protocol" });
    return sendError(res, error, "EXACT_RECEIPT_PREPARE_FAILED");
  }
});

router.post("/:writeId/settle-exact", async (req, res) => {
  try {
    const receipt = validateExactReceipt(req.body || {});
    publicKindDevice(req, receipt.binding.kind, receipt.binding.deviceId);
    return res.json(await settleExactProgrammaticWrite({ ...actor(req), deviceId: req.auth.deviceId, writeId: req.params.writeId, receipt }));
  } catch (error) { return sendError(res, error, "EXACT_RECEIPT_SETTLEMENT_FAILED"); }
});

for (const action of ["start", "prepare-write"]) {
  router.post(`/:writeId/${action}`, async (req, res) => {
    try {
      const input = leaseSchema.extend({ creatorId: z.string().min(1).max(180), kind: z.string().min(1).max(80) }).parse(req.body || {});
      const { normalized, config } = publicKindDevice(req, input.kind, input.deviceId);
      await requireProductCreator(req, input.creatorId);
      if (config.permissionKey) await requireProductPermission(req, config.permissionKey, { code: "PROGRAMMATIC_WRITE_PERMISSION_FORBIDDEN" });
      const fn = action === "start" ? startProgrammaticWrite : prepareProgrammaticWrite;
      return res.json(await fn({ ...actor(req), writeId: req.params.writeId, ...input, kind: normalized, permissionKey: config.permissionKey }));
    } catch (error) {
      if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
      return sendError(res, error, action === "start" ? "PROGRAMMATIC_WRITE_START_FAILED" : "PROGRAMMATIC_WRITE_PREPARE_FAILED");
    }
  });
}

router.post("/:writeId/checkpoint", async (req, res) => {
  try {
    const input = leaseSchema.extend({ creatorId: z.string().min(1).max(180), kind: z.string().min(1).max(80), result: z.record(z.unknown()) }).parse(req.body || {});
    const { normalized, config } = publicKindDevice(req, input.kind, input.deviceId);
    await requireProductCreator(req, input.creatorId);
    if (config.permissionKey) await requireProductPermission(req, config.permissionKey, { code: "PROGRAMMATIC_WRITE_PERMISSION_FORBIDDEN" });
    return res.json(await checkpointProgrammaticWrite({ ...actor(req), writeId: req.params.writeId, ...input, kind: normalized, permissionKey: config.permissionKey }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "PROGRAMMATIC_WRITE_CHECKPOINT_FAILED");
  }
});

router.post("/:writeId/complete", async (req, res) => {
  try {
    const input = leaseSchema.extend({ creatorId: z.string().min(1).max(180), kind: z.string().min(1).max(80), result: z.record(z.unknown()).optional(), messageId: z.string().max(180).optional().nullable() }).parse(req.body || {});
    const { normalized, config } = publicKindDevice(req, input.kind, input.deviceId);
    return res.json(await completeProgrammaticWrite({ ...actor(req), writeId: req.params.writeId, ...input, kind: normalized, permissionKey: config.permissionKey }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "PROGRAMMATIC_WRITE_COMPLETE_FAILED");
  }
});

router.post("/:writeId/fail", async (req, res) => {
  try {
    const input = leaseSchema.extend({ creatorId: z.string().min(1).max(180), kind: z.string().min(1).max(80), failureCode: z.string().min(1).max(120), error: z.string().max(2000).optional(), retryAfterMs: z.number().int().min(0).max(60 * 60_000).optional(), facts: z.record(z.unknown()).optional() }).parse(req.body || {});
    const { normalized, config } = publicKindDevice(req, input.kind, input.deviceId);
    return res.json(await failProgrammaticWrite({ ...actor(req), writeId: req.params.writeId, ...input, kind: normalized, permissionKey: config.permissionKey }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "PROGRAMMATIC_WRITE_FAIL_FAILED");
  }
});

router.post("/:writeId/reconcile", async (req, res) => {
  try {
    const input = leaseSchema.extend({
      creatorId: z.string().min(1).max(180),
      kind: z.string().min(1).max(80),
      outcome: z.enum(["MATCHED", "PROVEN_NO_EFFECT", "WAIT_FOR_READBACK"]),
      result: z.record(z.unknown()).optional(),
    }).parse(req.body || {});
    const { normalized, config } = publicKindDevice(req, input.kind, input.deviceId);
    await requireProductCreator(req, input.creatorId);
    if (config.permissionKey) await requireProductPermission(req, config.permissionKey, { code: "PROGRAMMATIC_WRITE_PERMISSION_FORBIDDEN" });
    return res.json(await reconcileProgrammaticWrite({ ...actor(req), writeId: req.params.writeId, ...input, kind: normalized, permissionKey: config.permissionKey }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "PROGRAMMATIC_WRITE_RECONCILE_FAILED");
  }
});


router.post("/:writeId/close-unresolved", async (req, res) => {
  try {
    const input = leaseSchema.extend({
      creatorId: z.string().min(1).max(180),
      kind: z.string().min(1).max(80),
      reason: z.string().max(1000).optional(),
    }).parse(req.body || {});
    const { normalized, config } = await publicKindAccess(req, input.kind, input.creatorId, input.deviceId);
    return res.json(await closeProgrammaticWriteUnresolved({ ...actor(req), writeId: req.params.writeId, ...input, kind: normalized, permissionKey: config.permissionKey }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "PROGRAMMATIC_WRITE_CLOSE_UNRESOLVED_FAILED");
  }
});

router.post("/:writeId/resolve-unresolved-matched", async (req, res) => {
  try {
    const input = z.object({
      creatorId: z.string().min(1).max(180), kind: z.string().min(1).max(80), deviceId: z.string().min(1).max(180), result: z.record(z.unknown()),
    }).parse(req.body || {});
    const { normalized, config } = await publicKindAccess(req, input.kind, input.creatorId, input.deviceId);
    return res.json(await resolveProgrammaticWriteUnresolvedMatched({ ...actor(req), writeId: req.params.writeId, ...input, kind: normalized, permissionKey: config.permissionKey }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "PROGRAMMATIC_WRITE_RESOLVE_UNRESOLVED_FAILED");
  }
});


router.get("/by-idempotency", async (req, res) => {
  try {
    const input = z.object({
      creatorId: z.string().min(1).max(180),
      kind: z.string().min(1).max(80),
      idempotencyKey: z.string().min(3).max(500),
      payloadFingerprint: z.string().min(8).max(200),
      deviceId: z.string().min(1).max(180),
    }).parse(req.query || {});
    const { normalized } = await publicKindAccess(req, input.kind, input.creatorId, input.deviceId);
    return res.json(await inspectProgrammaticWriteByIdempotency({
      agencyId: req.auth.agencyId,
      creatorId: input.creatorId,
      kind: normalized,
      idempotencyKey: input.idempotencyKey,
      payloadFingerprint: input.payloadFingerprint,
    }));
  } catch (error) {
    if (error instanceof z.ZodError) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: error.issues?.[0]?.message || "Validation error" });
    return sendError(res, error, "PROGRAMMATIC_WRITE_INSPECT_FAILED");
  }
});

router.get("/:creatorId/:writeId", async (req, res) => {
  try {
    await requireProductCreator(req, req.params.creatorId);
    return res.json(await getProgrammaticWrite({ ...actor(req), creatorId: req.params.creatorId, writeId: req.params.writeId }));
  } catch (error) { return sendError(res, error, "PROGRAMMATIC_WRITE_GET_FAILED"); }
});

module.exports = router;
