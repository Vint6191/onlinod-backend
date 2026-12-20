"use strict";

const express = require("express");
const prisma = require("../prisma");
const {
  createCustomOrder,
  resolveOrAbortCustomCreate,
  getCustomOrder,
  getCustomOrderByClientMutationId,
  listCustomOrders,
  updateCustomOrder,
} = require("../services/custom-orders-service");
const {
  claimCustomContentSubmissionUploadWork,
  heartbeatCustomContentSubmissionSourceWork,
  releaseCustomContentSubmissionSourceWork,
  commitCustomContentSubmissionMedia,
  createCustomContentSubmission,
  listCustomContentSubmissions,
  reportCustomContentSubmissionExecutionAttempt,
  reserveCustomContentSubmissionRelayWrite,
  closeCustomContentSubmissionRelayWriteUnresolved,
  resolveCustomContentSubmissionRelayWriteMatched,
} = require("../services/custom-content-submissions-service");
const { confirmCustomContentSubmissionVaultSettlement, finalizeCustomContentSubmissionLibrary } = require("../services/custom-content-library-service");
const { listCustomContentReviewQueue, reviewCustomContentSubmission } = require("../services/custom-content-review-service");
const {
  assignUnassignedCustomContentSubmission,
  listAwaitingCustomRevisions,
  listCustomSubmissionAssignmentCandidates,
  listCustomPipelineResolutionQueue,
  listUnassignedCustomContentSubmissions,
  resolveUnassignedCustomContentSubmission,
  resolveRetiredCreatorPendingCustomOrder,
} = require("../services/custom-content-workflow-service");
const {
  getCustomVaultDestination,
  setCustomVaultDestination,
} = require("../services/custom-vault-destination-service");
const { listCustomNonContentOperations } = require("../services/custom-noncontent-operations-service");
const { listCustomReadyDeliveries, getCustomReadyDelivery, preflightCustomManualSend, preflightProgrammaticCustomMedia, classifyDialogComposerMediaAvailability } = require("../services/custom-content-delivery-service");
const { customPermission, protocol: liveProtocol, checkAdmission } = require("../services/custom-manual-permission-lifecycle-service");

const {
  planTelegramDeliveryIntent,
  getTelegramInstruction,
  listTelegramDeliveryWork,
  claimTelegramDeliveryIntent,
  beginTelegramDeliveryIntent,
  confirmTelegramDeliveryIntent,
  markTelegramDeliveryUnknown,
  markTelegramDeliveryProvenNotSent,
  failTelegramDeliveryPrecommit,
  replaceTelegramReferencePrecommit,
  cancelTelegramReferencePrecommit,
  getTelegramOrderContext,
  listTelegramDeliveryReconciliationQueue,
  listTelegramConfirmedProjectionBlockedQueue,
  retryTelegramConfirmedProjection,
  listTelegramDeliveryPrecommitBlockedQueue,
  listTelegramReminderPlanningBlockedQueue,
  reconcileTelegramDeliveryIntent,
} = require("../services/telegram-delivery-authority-service");
const {
  ingestTelegramInboundEvent,
  listTelegramInboundReviewQueue,
  searchTelegramInboundReviewCandidates,
  resolveTelegramInboundReview,
} = require("../services/telegram-inbound-authority-service");
const { requireProductDevice, requireProductCreator, requireProductPermission, currentAccessEpoch } = require("../middleware/product-access");

const router = express.Router();
function bool(value) { return value === true || value === "1" || String(value || "").toLowerCase() === "true"; }
function sendError(res, err, fallbackCode) {
  const status = Number(err?.status);
  return res.status(Number.isFinite(status) && status >= 400 && status < 600 ? status : 500).json({ ok: false, code: err?.code || fallbackCode, error: err?.message || "Request failed",
    ...(err?.code === "CUSTOM_DELIVERY_FOLDER_CONFLICT" && err.deniedBeforeGrant === true && {
      deniedBeforeGrant: true, permissionRequestId: err.permissionRequestId, reason: err.reason,
      meta: { deniedBeforeGrant: true, permissionRequestId: err.permissionRequestId, reason: err.reason },
    }),
    ...(err?.code === "TELEGRAM_SEND_PAUSED" && { meta: { sendPause: err.meta.sendPause } }) });
}

router.get("/", async (req, res) => {
  try {
    const result = await listCustomOrders({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, creatorId: req.query.creatorId || null, dialogId: req.query.dialogId || null, status: req.query.status || null, pendingOnly: bool(req.query.pendingOnly), limit: req.query.limit, offset: req.query.offset, db: prisma });
    return res.json(result);
  } catch (err) { return sendError(res, err, "CUSTOM_ORDERS_LIST_FAILED"); }
});

router.get("/operations/non-content", async (req, res) => {
  try {
    return res.json(await listCustomNonContentOperations({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      horizonHours: req.query.horizonHours,
      limit: req.query.limit,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_NONCONTENT_OPERATIONS_FAILED"); }
});

router.get("/vault-destination/review", async (req, res) => {
  try {
    const member = req.auth.membership || req.member;
    const { allowedCreatorScope, requireCreatorAccess } = require("../middleware/automation-permissions");
    const scope = await allowedCreatorScope({ agencyId: req.auth.agencyId, member, db: prisma });
    const focused = String(req.query.creatorId || "").trim();
    if (focused) await requireCreatorAccess({ agencyId: req.auth.agencyId, member, creatorId: focused, db: prisma });
    return res.json(await require("../services/vault-list-resolution-service").listUnverifiedCustomVaultDestinations({
      db: prisma, agencyId: req.auth.agencyId, creatorIds: focused ? [focused] : scope.broad ? null : scope.creatorIds,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_VAULT_DESTINATION_REVIEW_FAILED"); }
});

router.get("/vault-destination", async (req, res) => {
  try {
    return res.json(await getCustomVaultDestination({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, creatorId: req.query.creatorId, clientRequestId: req.query.clientRequestId, db: prisma }));
  } catch (err) { return sendError(res, err, "CUSTOM_VAULT_DESTINATION_GET_FAILED"); }
});

router.patch("/vault-destination", async (req, res) => {
  try {
    await requireProductPermission(req, "content.manage_vault", { code: "CUSTOM_VAULT_DESTINATION_FORBIDDEN" });
    if (!Object.prototype.hasOwnProperty.call(req.body || {}, "folderId")) {
      throw Object.assign(new Error("folderId is required; use null to clear"), { code: "CUSTOM_VAULT_DESTINATION_PATCH_INVALID", status: 400 });
    }
    return res.json(await setCustomVaultDestination({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, creatorId: req.body?.creatorId, folderId: req.body?.folderId, db: prisma }));
  } catch (err) { return sendError(res, err, "CUSTOM_VAULT_DESTINATION_UPDATE_FAILED"); }
});

router.post("/", async (req, res) => {
  try {
    const result = await createCustomOrder({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, input: req.body || {}, db: prisma });
    return res.status(result.idempotent ? 200 : 201).json(result);
  } catch (err) { return sendError(res, err, "CUSTOM_ORDER_CREATE_FAILED"); }
});

router.post("/resolve-create", async (req, res) => {
  try {
    return res.json(await resolveOrAbortCustomCreate({ agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member, input: req.body || {}, db: prisma }));
  } catch (err) { return sendError(res, err, "CUSTOM_ORDER_CREATE_RESOLUTION_FAILED"); }
});

router.get("/:orderId/instruction-continuation-preview", async (req, res) => {
  try {
    return res.json(await require("../services/custom-instruction-continuation-service").previewInstructionContinuation({
      agencyId: req.auth.agencyId, member: req.auth.membership || req.member, orderId: req.params.orderId,
      sourceIntentId: req.query.sourceIntentId || null, db: prisma }));
  } catch (err) { return sendError(res, err, "CUSTOM_CONTINUATION_PREVIEW_FAILED"); }
});

router.get("/submissions", async (req, res) => {
  try {
    return res.json(await listCustomContentSubmissions({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      creatorId: req.query.creatorId,
      customOrderId: req.query.customOrderId,
      unassigned: bool(req.query.unassigned),
      limit: req.query.limit,
      offset: req.query.offset,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_SUBMISSION_LIST_FAILED"); }
});


router.get("/submissions/pipeline-resolution-queue", async (req, res) => {
  try {
    return res.json(await listCustomPipelineResolutionQueue({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      creatorId: req.query.creatorId || null,
      limit: req.query.limit,
      offset: req.query.offset,
      pendingCustomOffset: req.query.pendingCustomOffset,
      activeWriteOffset: req.query.activeWriteOffset,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_PIPELINE_RESOLUTION_QUEUE_FAILED"); }
});

router.post("/pipeline-resolution-orders/:customOrderId/cancel-retired", async (req, res) => {
  try {
    return res.json(await resolveRetiredCreatorPendingCustomOrder({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      customOrderId: req.params.customOrderId,
      reason: req.body?.reason,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_RETIRED_ORDER_RESOLUTION_FAILED"); }
});

router.get("/submissions/unassigned-queue", async (req, res) => {
  try {
    return res.json(await listUnassignedCustomContentSubmissions({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      limit: req.query.limit,
      offset: req.query.offset,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_SUBMISSION_UNASSIGNED_QUEUE_FAILED"); }
});

router.get("/submissions/:submissionId/assignment-candidates", async (req, res) => {
  try {
    return res.json(await listCustomSubmissionAssignmentCandidates({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      submissionId: req.params.submissionId,
      limit: req.query.limit,
      offset: req.query.offset,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_SUBMISSION_ASSIGNMENT_CANDIDATES_FAILED"); }
});

router.post("/submissions/:submissionId/assign-unassigned", async (req, res) => {
  try {
    return res.json(await assignUnassignedCustomContentSubmission({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      submissionId: req.params.submissionId,
      customOrderId: req.body?.customOrderId,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_SUBMISSION_ASSIGN_UNASSIGNED_FAILED"); }
});


router.post("/submissions/:submissionId/execution-attempt", async (req, res) => {
  try {
    requireProductDevice(req, req.body?.deviceId);
    return res.json(await reportCustomContentSubmissionExecutionAttempt({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      submissionId: req.params.submissionId,
      success: req.body?.success === true,
      code: req.body?.code,
      workKind: req.body?.workKind,
      expectedIndex: req.body?.expectedIndex,
      executionProfileRevision: req.body?.executionProfileRevision,
      sourceWorkClaim: req.body?.sourceWorkClaim,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_SUBMISSION_EXECUTION_ATTEMPT_FAILED"); }
});

router.post("/submissions/:submissionId/source-work/heartbeat", async (req, res) => {
  try {
    requireProductDevice(req, req.body?.deviceId);
    return res.json(await heartbeatCustomContentSubmissionSourceWork({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      deviceId: req.body?.deviceId,
      submissionId: req.params.submissionId,
      sourceWorkClaim: req.body?.sourceWorkClaim,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_SUBMISSION_SOURCE_WORK_HEARTBEAT_FAILED"); }
});

router.post("/submissions/:submissionId/source-work/release", async (req, res) => {
  try {
    requireProductDevice(req, req.body?.deviceId);
    return res.json(await releaseCustomContentSubmissionSourceWork({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      deviceId: req.body?.deviceId,
      submissionId: req.params.submissionId,
      sourceWorkClaim: req.body?.sourceWorkClaim,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_SUBMISSION_SOURCE_WORK_RELEASE_FAILED"); }
});

router.post("/submissions/:submissionId/disposition", async (req, res) => {
  try {
    return res.json(await resolveUnassignedCustomContentSubmission({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      submissionId: req.params.submissionId,
      disposition: req.body?.disposition,
      reason: req.body?.reason,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_SUBMISSION_DISPOSITION_FAILED"); }
});

router.get("/revision-queue", async (req, res) => {
  try {
    return res.json(await listAwaitingCustomRevisions({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      limit: req.query.limit,
      cursor: req.query.cursor,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_REVISION_QUEUE_FAILED"); }
});

router.get("/by-client-mutation/:clientMutationId", async (req, res) => {
  try { return res.json(await getCustomOrderByClientMutationId({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, clientMutationId: req.params.clientMutationId, db: prisma })); }
  catch (err) { return sendError(res, err, "CUSTOM_ORDER_CLIENT_MUTATION_LOOKUP_FAILED"); }
});

router.post("/submissions", (_req, res) => {
  return res.status(410).json({ ok: false, code: "CUSTOM_SUBMISSION_RAW_INGRESS_RETIRED", error: "Raw Telegram message IDs are no longer a submission authority. Use proven Telegram inbound events or the audited manual-import endpoint." });
});

router.post("/submissions/manual-import", async (req, res) => {
  try {
    await requireProductPermission(req, "content.review_customs", { code: "CUSTOM_SUBMISSION_MANUAL_IMPORT_FORBIDDEN" });
    return res.status(201).json(await createCustomContentSubmission({
      agencyId: req.auth.agencyId, member: req.auth.membership || req.member, input: { ...(req.body || {}), manualImportReason: req.body?.reason || req.body?.manualImportReason }, db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_SUBMISSION_MANUAL_IMPORT_FAILED"); }
});

router.post("/submissions/upload-work", async (req, res) => {
  try {
    requireProductDevice(req, req.body?.deviceId);
    return res.json(await claimCustomContentSubmissionUploadWork({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      deviceId: req.body?.deviceId,
      leases: req.body?.leases,
      limit: req.body?.limit,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_SUBMISSION_UPLOAD_WORK_FAILED"); }
});


router.post("/submissions/:submissionId/relay-write/reserve", async (req, res) => {
  try {
    requireProductDevice(req, req.body?.deviceId);
    return res.json(await reserveCustomContentSubmissionRelayWrite({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      deviceId: req.body?.deviceId,
      submissionId: req.params.submissionId,
      expectedIndex: req.body?.expectedIndex,
      expectedTelegramMessageId: req.body?.telegramMessageId,
      sourceWorkClaim: req.body?.sourceWorkClaim,
      accessEpoch: currentAccessEpoch(req),
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_SUBMISSION_RELAY_WRITE_RESERVE_FAILED"); }
});

router.post("/submissions/:submissionId/relay-write/close-unresolved", async (req, res) => {
  try {
    requireProductDevice(req, req.body?.deviceId);
    return res.json(await closeCustomContentSubmissionRelayWriteUnresolved({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      deviceId: req.body?.deviceId,
      submissionId: req.params.submissionId,
      expectedIndex: req.body?.expectedIndex,
      writeId: req.body?.writeId,
      leaseToken: req.body?.leaseToken,
      leaseRevision: req.body?.leaseRevision,
      reason: req.body?.reason,
      accessEpoch: currentAccessEpoch(req),
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_SUBMISSION_RELAY_WRITE_CLOSE_FAILED"); }
});

router.post("/submissions/:submissionId/relay-write/resolve-unresolved-matched", async (req, res) => {
  try {
    requireProductDevice(req, req.body?.deviceId);
    return res.json(await resolveCustomContentSubmissionRelayWriteMatched({
      agencyId: req.auth.agencyId, member: req.auth.membership || req.member, deviceId: req.body?.deviceId,
      submissionId: req.params.submissionId, expectedIndex: req.body?.expectedIndex, writeId: req.body?.writeId,
      mediaId: req.body?.mediaId, messageId: req.body?.messageId, accessEpoch: currentAccessEpoch(req), db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_SUBMISSION_RELAY_WRITE_RESOLVE_FAILED"); }
});

router.post("/submissions/:submissionId/media-commit", async (req, res) => {
  try {
    if (req.body?.mediaId !== undefined) {
      return res.status(410).json({ ok: false, code: "CUSTOM_SUBMISSION_MEDIA_ASSERTION_RETIRED", error: "mediaId is projected only from the confirmed CUSTOM_RELAY_SEND result." });
    }
    return res.json(await commitCustomContentSubmissionMedia({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      submissionId: req.params.submissionId,
      expectedIndex: req.body?.expectedIndex,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_SUBMISSION_MEDIA_COMMIT_FAILED"); }
});

router.post("/submissions/:submissionId/vault-settlement/confirm", async (req, res) => {
  try {
    const deviceId = requireProductDevice(req, req.body?.deviceId);
    return res.json(await confirmCustomContentSubmissionVaultSettlement({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      deviceId,
      submissionId: req.params.submissionId,
      folderId: req.body?.folderId,
      profileRevision: req.body?.profileRevision,
      mediaIds: req.body?.mediaIds,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_SUBMISSION_VAULT_SETTLEMENT_CONFIRM_FAILED"); }
});

router.post("/submissions/:submissionId/content-library-finalize", async (req, res) => {
  try {
    return res.json(await finalizeCustomContentSubmissionLibrary({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      submissionId: req.params.submissionId,
      mediaHints: req.body?.mediaHints,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_SUBMISSION_LIBRARY_FINALIZE_FAILED"); }
});

router.patch("/submissions/:submissionId", (_req, res) => {
  return res.status(410).json({ ok: false, code: "CUSTOM_SUBMISSION_GENERIC_ASSIGN_RETIRED", error: "Use the review-authorized assignment workflow." });
});


router.post("/ready-deliveries/media-availability", async (req, res) => {
  try {
    requireProductDevice(req, req.body?.deviceId);
    return res.json(await classifyDialogComposerMediaAvailability({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      creatorId: req.body?.creatorId,
      dialogId: req.body?.dialogId,
      mediaIds: req.body?.mediaIds,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_DELIVERY_MEDIA_AVAILABILITY_FAILED"); }
});

router.post("/ready-deliveries/programmatic-media-preflight", async (req, res) => {
  try {
    requireProductDevice(req, req.body?.deviceId);
    return res.json(await preflightProgrammaticCustomMedia({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      creatorId: req.body?.creatorId,
      mediaIds: req.body?.mediaIds,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_PROGRAMMATIC_MEDIA_PREFLIGHT_FAILED"); }
});

router.post("/ready-deliveries/folder-state", async (req, res) => {
  try {
    requireProductDevice(req, req.body?.deviceId);
    // All also backs the ordinary Vault picker. Its read scope is the
    // existing Vault creator access. A physical Custom still needs chats.reply.
    if (req.body?.folderId !== "all") await requireProductPermission(req, "chats.reply", { db: prisma });
    const creator = await requireProductCreator(req, req.body?.creatorId, { db: prisma });
    return res.json(await require("../services/vault-folder-revision").readFolderState(prisma, {
      agencyId: req.auth.agencyId, creatorId: creator.id, folderId: req.body?.folderId, mediaIds: req.body?.mediaIds,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_DELIVERY_FOLDER_STATE_FAILED"); }
});

router.post("/ready-deliveries/commit", async (req, res) => {
  try {
    requireProductDevice(req, req.body?.deviceId);
    return res.status(409).json({ ok:false,allow:false,code:"CUSTOM_DELIVERY_CLIENT_UPGRADE_REQUIRED",
      error:"Обновите Desktop для безопасной выдачи Custom." });
  } catch (err) { return sendError(res, err, "CUSTOM_DELIVERY_COMMIT_FAILED"); }
});

function livePermission(operation) {
  return async (req,res) => {
    try {
      const deviceId = requireProductDevice(req, req.body?.deviceId);
      const body = req.body || {};
      const result = await customPermission(operation, {
        agencyId: req.auth.agencyId, userId: req.auth.userId,
        member: req.auth.membership || req.member, accessEpoch: currentAccessEpoch(req), deviceId,
        creatorId: body.creatorId, dialogId: body.dialogId, mediaIds: body.mediaIds,
        priceCents: body.priceCents, currency: body.currency, networkRequestId: req.body?.networkRequestId,
        permissionRequestId: body.permissionRequestId, folderProof: body.folderProof,
        overrideReason: body.overrideReason, duplicateOverride: bool(body.duplicateOverride),
        priceMismatchOverride: bool(body.priceMismatchOverride), authorityVersion: body.commitAuthorityVersion,
        liveProtocol: body.liveProtocol, requestDigest: body.requestDigest, writeId: body.writeId,
        writeCommitRevision: body.writeCommitRevision, settlementToken: body.settlementToken,
        notDispatched: body.notDispatched, reason: body.reason,
      }, prisma);
      return res.json(result);
    } catch (err) { return sendError(res,err,"CUSTOM_PERMISSION_FAILED"); }
  };
}
router.post("/ready-deliveries/intent-live", livePermission("intent-live"));
router.post("/ready-deliveries/commit-live", livePermission("commit-live"));
router.post("/ready-deliveries/release-live", livePermission("release-live"));
router.post("/ready-deliveries/cancel-live", livePermission("cancel-live"));
router.post("/ready-deliveries/permission-status", livePermission("permission-status"));

router.post("/ready-deliveries/preflight", async (req, res) => {
  try {
    requireProductDevice(req, req.body?.deviceId);
    const result = await preflightCustomManualSend({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      creatorId: req.body?.creatorId,
      dialogId: req.body?.dialogId,
      mediaIds: req.body?.mediaIds,
      db: prisma,
    });
    // Rolling cutover is fail-closed. A pre-authority Desktop must not receive
    // an allow=true Custom preflight from a backend that now requires a durable
    // server-visible physical-send commit permit.
    const authorityVersion = String(req.body?.commitAuthorityVersion || "");
    // CUSTOM_MANUAL_V1 classification is still useful for ordinary media.
    // Neither a V1 fallback nor an old V2 client may create a new pending grant.
    if (result?.matched && (authorityVersion !== "CUSTOM_MANUAL_V2" || req.body?.folderProofVersion !== 1 || req.body?.liveProtocol !== liveProtocol)) {
      return res.status(409).json({ ok: false, matched: true, allow: false, code: "CUSTOM_DELIVERY_CLIENT_UPGRADE_REQUIRED", error: "Обновите Desktop для подтверждения состава папки перед отправкой Custom." });
    }
    if (result?.matched) checkAdmission();
    return res.json({ ...result, liveProtocol });
  } catch (err) { return sendError(res, err, "CUSTOM_DELIVERY_PREFLIGHT_FAILED"); }
});

router.get("/ready-deliveries", async (req, res) => {
  try {
    return res.json(await listCustomReadyDeliveries({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      limit: req.query.limit,
      cursor: req.query.cursor,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_DELIVERY_LIST_FAILED"); }
});

router.get("/ready-deliveries/:customOrderId", async (req, res) => {
  try {
    return res.json(await getCustomReadyDelivery({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      customOrderId: req.params.customOrderId,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_DELIVERY_GET_FAILED"); }
});

router.post("/ready-deliveries/:customOrderId/confirm-send", (_req, res) => {
  return res.status(410).json({ ok: false, code: "CUSTOM_DELIVERY_DIRECT_CONFIRM_RETIRED", error: "Fan delivery is projected only from durable MESSAGE_SEND_CONFIRMED network events." });
});


router.get("/review-queue", async (req, res) => {
  try {
    return res.json(await listCustomContentReviewQueue({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      status: req.query.status || "WAITING_REVIEW",
      limit: req.query.limit,
      cursor: req.query.cursor,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_REVIEW_QUEUE_FAILED"); }
});

router.post("/submissions/:submissionId/review", async (req, res) => {
  try {
    return res.json(await reviewCustomContentSubmission({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      submissionId: req.params.submissionId,
      expectedCustomOrderId: req.body?.expectedCustomOrderId,
      expectedBindingRevision: req.body?.expectedBindingRevision,
      expectedReviewDecisionRevision: req.body?.expectedReviewDecisionRevision,
      action: req.body?.action,
      comment: req.body?.comment,
      supersessionReason: req.body?.supersessionReason,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_REVIEW_ACTION_FAILED"); }
});

router.get("/telegram-inbound/review-required", async (req, res) => {
  try {
    return res.json(await listTelegramInboundReviewQueue({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      limit: req.query.limit,
      cursor: req.query.cursor,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "TELEGRAM_INBOUND_REVIEW_QUEUE_FAILED"); }
});

router.get("/telegram-inbound/:eventId/candidates", async (req, res) => {
  try {
    return res.json(await searchTelegramInboundReviewCandidates({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      eventId: req.params.eventId,
      query: req.query.q || "",
      limit: req.query.limit,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "TELEGRAM_INBOUND_REVIEW_CANDIDATES_FAILED"); }
});

router.post("/telegram-inbound/:eventId/resolve", async (req, res) => {
  try {
    return res.json(await resolveTelegramInboundReview({
      agencyId: req.auth.agencyId,
      member: req.auth.membership || req.member,
      eventId: req.params.eventId,
      expectedDecisionRevision: req.body?.expectedDecisionRevision,
      resolution: req.body?.resolution,
      reason: req.body?.reason,
      customOrderId: req.body?.customOrderId,
      db: prisma,
    }));
  } catch (err) { return sendError(res, err, "TELEGRAM_INBOUND_REVIEW_RESOLVE_FAILED"); }
});

router.post("/telegram-inbound", async (req, res) => {
  try {
    requireProductDevice(req, req.body?.deviceId);
    return res.json(await ingestTelegramInboundEvent({
      agencyId: req.auth.agencyId, member: req.auth.membership || req.member, accountId: req.body?.accountId, deviceId: req.body?.deviceId, claimToken: req.body?.claimToken,
      handoffVersion: req.body?.handoffVersion,
      senderTelegramUserId: req.body?.senderTelegramUserId, messageId: req.body?.messageId, replyToMessageId: req.body?.replyToMessageId, groupedId: req.body?.groupedId,
      hasMedia: req.body?.hasMedia === true, text: req.body?.text, sentAt: req.body?.sentAt, db: prisma,
    }));
  } catch (err) { return sendError(res, err, "CUSTOM_ORDER_TELEGRAM_INBOUND_FAILED"); }
});

router.get("/telegram-deliveries/confirmed-projection-blocked", async (req, res) => {
  try {
    return res.json(await listTelegramConfirmedProjectionBlockedQueue({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, limit: req.query.limit, cursor: req.query.cursor, db: prisma }));
  } catch (err) { return sendError(res, err, "TELEGRAM_CONFIRMED_PROJECTION_QUEUE_FAILED"); }
});

router.post("/telegram-deliveries/:intentId/retry-confirmed-projection", async (req, res) => {
  try {
    return res.json(await retryTelegramConfirmedProjection({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, intentId: req.params.intentId, db: prisma }));
  } catch (err) { return sendError(res, err, "TELEGRAM_CONFIRMED_PROJECTION_RETRY_FAILED"); }
});

router.get("/telegram-deliveries/reconciliation-required", async (req, res) => {
  try {
    return res.json(await listTelegramDeliveryReconciliationQueue({
      agencyId: req.auth.agencyId, member: req.auth.membership || req.member, limit: req.query.limit, cursor: req.query.cursor, db: prisma,
    }));
  } catch (err) { return sendError(res, err, "TELEGRAM_DELIVERY_RECONCILE_QUEUE_FAILED"); }
});

router.get("/telegram-deliveries/precommit-blocked", async (req, res) => {
  try {
    return res.json(await listTelegramDeliveryPrecommitBlockedQueue({
      agencyId: req.auth.agencyId, member: req.auth.membership || req.member, limit: req.query.limit, cursor: req.query.cursor, db: prisma,
    }));
  } catch (err) { return sendError(res, err, "TELEGRAM_DELIVERY_PRECOMMIT_BLOCKED_QUEUE_FAILED"); }
});

router.get("/telegram-deliveries/reminder-planning-blocked", async (req, res) => {
  try {
    return res.json(await listTelegramReminderPlanningBlockedQueue({
      agencyId: req.auth.agencyId, member: req.auth.membership || req.member, limit: req.query.limit, cursor: req.query.cursor, db: prisma,
    }));
  } catch (err) { return sendError(res, err, "TELEGRAM_REMINDER_PLANNING_BLOCKED_QUEUE_FAILED"); }
});

router.post("/telegram-deliveries/work", async (req, res) => {
  try { requireProductDevice(req, req.body?.deviceId); return res.json(await listTelegramDeliveryWork({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, limit: req.body?.limit, instructionManifestVersion: req.body?.instructionManifestVersion, db: prisma })); }
  catch (err) { return sendError(res, err, "TELEGRAM_DELIVERY_WORK_FAILED"); }
});

router.post("/telegram-deliveries/:intentId/claim", async (req, res) => {
  try { requireProductDevice(req, req.body?.deviceId); return res.json(await claimTelegramDeliveryIntent({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, intentId: req.params.intentId, deviceId: req.body?.deviceId, runtimeClaimToken: req.body?.runtimeClaimToken, instructionManifestVersion: req.body?.instructionManifestVersion, db: prisma })); }
  catch (err) { return sendError(res, err, "TELEGRAM_DELIVERY_CLAIM_FAILED"); }
});
router.post("/telegram-deliveries/:intentId/begin", async (req, res) => {
  try { requireProductDevice(req, req.body?.deviceId); return res.json(await beginTelegramDeliveryIntent({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, intentId: req.params.intentId, deviceId: req.body?.deviceId, runtimeClaimToken: req.body?.runtimeClaimToken, claimToken: req.body?.claimToken, instructionManifestVersion: req.body?.instructionManifestVersion, db: prisma })); }
  catch (err) { return sendError(res, err, "TELEGRAM_DELIVERY_BEGIN_FAILED"); }
});
router.post("/telegram-deliveries/:intentId/confirm", async (req, res) => {
  try { requireProductDevice(req, req.body?.deviceId); return res.json(await confirmTelegramDeliveryIntent({ agencyId: req.auth.agencyId, providerWait: req.body?.providerWait, member: req.auth.membership || req.member, intentId: req.params.intentId, deviceId: req.body?.deviceId, claimToken: req.body?.claimToken, remoteMessageId: req.body?.remoteMessageId, remoteRecipientTelegramUserId: req.body?.remoteRecipientTelegramUserId, remoteSentAt: req.body?.remoteSentAt, db: prisma })); }
  catch (err) { return sendError(res, err, "TELEGRAM_DELIVERY_CONFIRM_FAILED"); }
});
router.post("/telegram-deliveries/:intentId/unknown", async (req, res) => {
  try { requireProductDevice(req, req.body?.deviceId); return res.json(await markTelegramDeliveryUnknown({ agencyId: req.auth.agencyId, providerWait: req.body?.providerWait, member: req.auth.membership || req.member, intentId: req.params.intentId, deviceId: req.body?.deviceId, claimToken: req.body?.claimToken, reason: req.body?.reason, db: prisma })); }
  catch (err) { return sendError(res, err, "TELEGRAM_DELIVERY_UNKNOWN_FAILED"); }
});
router.post("/telegram-deliveries/:intentId/proven-not-sent", async (req, res) => {
  try { requireProductDevice(req, req.body?.deviceId); return res.json(await markTelegramDeliveryProvenNotSent({ agencyId: req.auth.agencyId, providerWait: req.body?.providerWait, member: req.auth.membership || req.member, intentId: req.params.intentId, deviceId: req.body?.deviceId, claimToken: req.body?.claimToken, reason: req.body?.reason, db: prisma })); }
  catch (err) { return sendError(res, err, "TELEGRAM_DELIVERY_PROVEN_NOT_SENT_FAILED"); }
});

router.post("/telegram-deliveries/:intentId/fail-precommit", async (req, res) => {
  try { requireProductDevice(req, req.body?.deviceId); return res.json(await failTelegramDeliveryPrecommit({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, intentId: req.params.intentId, deviceId: req.body?.deviceId, claimToken: req.body?.claimToken, reason: req.body?.reason, db: prisma })); }
  catch (err) { return sendError(res, err, "TELEGRAM_DELIVERY_PRECOMMIT_FAILED"); }
});
router.post("/telegram-deliveries/:intentId/reference-replace", async (req, res) => {
  try { requireProductDevice(req, req.body?.deviceId); return res.json(await replaceTelegramReferencePrecommit({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, intentId: req.params.intentId, clientIntentId: req.body?.clientIntentId, reference: req.body?.reference, db: prisma })); }
  catch (err) { return sendError(res, err, "TELEGRAM_REFERENCE_REPLACE_FAILED"); }
});
router.post("/telegram-deliveries/:intentId/reference-cancel", async (req, res) => {
  try { requireProductDevice(req, req.body?.deviceId); return res.json(await cancelTelegramReferencePrecommit({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, intentId: req.params.intentId, reason: req.body?.reason, db: prisma })); }
  catch (err) { return sendError(res, err, "TELEGRAM_REFERENCE_CANCEL_FAILED"); }
});
router.post("/telegram-deliveries/:intentId/reconcile", async (req, res) => {
  try {
    await requireProductPermission(req, "content.review_customs", { code: "TELEGRAM_DELIVERY_RECONCILE_FORBIDDEN" });
    return res.json(await reconcileTelegramDeliveryIntent({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, intentId: req.params.intentId, resolution: req.body?.resolution, remoteMessageId: req.body?.remoteMessageId, remoteRecipientTelegramUserId: req.body?.remoteRecipientTelegramUserId, remoteSentAt: req.body?.remoteSentAt, reason: req.body?.reason, db: prisma }));
  } catch (err) { return sendError(res, err, "TELEGRAM_DELIVERY_RECONCILE_FAILED"); }
});

router.get("/:orderId/telegram-context", async (req, res) => {
  try { return res.json(await getTelegramOrderContext({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, orderId: req.params.orderId, db: prisma })); }
  catch (err) { return sendError(res, err, "TELEGRAM_ORDER_CONTEXT_FAILED"); }
});

router.post("/:orderId/telegram-deliveries/plan", async (req, res) => {
  try { return res.json(await planTelegramDeliveryIntent({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, orderId: req.params.orderId, kind: req.body?.kind, clientIntentId: req.body?.clientIntentId, reference: req.body?.reference, instructionManifestVersion: req.body?.instructionManifestVersion, db: prisma })); }
  catch (err) { return sendError(res, err, "TELEGRAM_DELIVERY_PLAN_FAILED"); }
});

router.get("/telegram-deliveries/:intentId/instruction", async (req, res) => {
  try { return res.json(await getTelegramInstruction({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, intentId: req.params.intentId, db: prisma })); }
  catch (err) { return sendError(res, err, "CUSTOM_INSTRUCTION_READ_FAILED"); }
});


router.post("/reminders/claim", (_req, res) => {
  return res.status(410).json({ ok: false, code: "CUSTOM_REMINDER_LEGACY_PROTOCOL_RETIRED", error: "Reminder execution moved to TelegramDeliveryIntent authority." });
});


router.get("/:orderId", async (req, res) => {
  try { return res.json(await getCustomOrder({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, orderId: req.params.orderId, db: prisma })); }
  catch (err) { return sendError(res, err, "CUSTOM_ORDER_GET_FAILED"); }
});

router.patch("/:orderId", async (req, res) => {
  try { return res.json(await updateCustomOrder({ agencyId: req.auth.agencyId, member: req.auth.membership || req.member, orderId: req.params.orderId, input: req.body || {}, db: prisma })); }
  catch (err) { return sendError(res, err, "CUSTOM_ORDER_UPDATE_FAILED"); }
});

router.post("/:orderId/telegram-task", (_req, res) => res.status(410).json({ ok: false, code: "CUSTOM_TELEGRAM_LEGACY_PROTOCOL_RETIRED" }));
router.post("/:orderId/telegram-delivery", (_req, res) => res.status(410).json({ ok: false, code: "CUSTOM_TELEGRAM_LEGACY_PROTOCOL_RETIRED" }));
router.post("/:orderId/telegram-status", (_req, res) => res.status(410).json({ ok: false, code: "CUSTOM_TELEGRAM_LEGACY_PROTOCOL_RETIRED" }));
router.post("/:orderId/remind-now", (_req, res) => res.status(410).json({ ok: false, code: "CUSTOM_TELEGRAM_LEGACY_PROTOCOL_RETIRED" }));
router.post("/:orderId/remind-now/ack", (_req, res) => res.status(410).json({ ok: false, code: "CUSTOM_TELEGRAM_LEGACY_PROTOCOL_RETIRED" }));
router.post("/:orderId/reminders/ack", (_req, res) => res.status(410).json({ ok: false, code: "CUSTOM_REMINDER_LEGACY_PROTOCOL_RETIRED" }));
router.post("/:orderId/reminders/fail", (_req, res) => res.status(410).json({ ok: false, code: "CUSTOM_REMINDER_LEGACY_PROTOCOL_RETIRED" }));

module.exports = router;
