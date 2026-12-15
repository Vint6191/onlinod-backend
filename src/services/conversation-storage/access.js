"use strict";
const c = require("./common");
const { requireProductCreator, requireProductDevice, requireProductPermission } = require("../../middleware/product-access");

// Exact RPC pairs without individual conversations, messages or CRM profiles.
// The dialog-intelligence GET has no RPC selector and always requires chats.read.
function metadataOnly({ target, method }) {
  return (target === "scope" && method === "getIdentity")
    || (target === "messages" && method === "getStatus")
    || (target === "stats" && method === "emptyCrmStats")
    || (target === "readModels" && method === "getDailyMessageMetricsRows");
}

async function conversationContext(req, creatorId, db = require("../../prisma"), operation = {}) {
  const creator = await requireProductCreator(req, creatorId, { db }),
    deviceId = requireProductDevice(req, req.auth.deviceId);
  // READS in runtime.js describes command ID requirements only. Mutations
  // such as updateProfile also return recent messages, including on replay.
  if (!metadataOnly(operation))
    await requireProductPermission(req, "chats.read", { db, code: "CHATS_READ_FORBIDDEN" });
  const identity = await db.creatorAccount.findFirst({
    where: { id: creator.id, agencyId: creator.agencyId, deletedAt: null },
    select: { remoteId: true, sessionState: { select: { platformUserId: true } } },
  });
  const remote = identity?.remoteId,
    session = identity?.sessionState?.platformUserId;
  c.check(!(remote && session && remote !== session), "DIALOG_CREATOR_IDENTITY_MISMATCH", 409);
  c.check(session || remote, "DIALOG_CREATOR_IDENTITY_NOT_READY", 409);
  const platformCreatorId = c.platformId(session || remote);
  if (req.body?.expectedPlatformCreatorId)
    c.check(req.body.expectedPlatformCreatorId === platformCreatorId, "DIALOG_CREATOR_IDENTITY_MISMATCH", 409);
  return {
    creatorId: creator.id,
    agencyId: creator.agencyId,
    platformCreatorId,
    scopeId: c.scopeId(creator.agencyId, platformCreatorId),
    deviceId,
    actorId: req.auth.membership?.id || req.auth.userId,
  };
}
module.exports = { conversationContext };
