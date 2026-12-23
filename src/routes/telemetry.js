"use strict";

const express = require("express");
const { z } = require("zod");
const { ingestTeamEvents, eventRequiresHumanAuthorizationCapture } = require("../services/telemetry-ingest-service");
const prisma = require("../prisma");
const { TEAM_CAPABILITIES, canUseTeamCapability } = require("../services/team-capabilities");
const { requireAuthDevice } = require("../middleware/auth");

const router = express.Router();

const ingestSchema = z.object({
  deviceId: z.string().min(1).max(160),
  events: z.array(z.any()).max(1000),
});

const recoveryIngestSchema = ingestSchema.extend({
  recoveryVersion: z.literal(1),
  requestId: z.string().uuid(),
  events: z.array(z.object({ localId: z.string().min(1).max(160).refine(id => id === id.trim()) }).passthrough())
    .min(1).max(100).refine(events => new Set(events.map(e => e.localId)).size === events.length),
});

async function ingestCurrentAuthorized(req, res, recoveryMode = null) {
  try {
    const input = (recoveryMode ? recoveryIngestSchema : ingestSchema).parse(req.body || {});
    const agencyId = req.auth.agencyId;
    const deviceId = requireAuthDevice(req, input.deviceId, {
      requiredCode: "TELEMETRY_DEVICE_BOUND_TOKEN_REQUIRED",
      mismatchCode: "TELEMETRY_DEVICE_MISMATCH",
    });

    const result = await ingestTeamEvents({
      agencyId,
      deviceId,
      userId: req.auth.userId,
      memberId: req.auth.memberId || null,
      admittedAccessEpoch: Number(req.auth.membership?.accessEpoch || 1),
      admittedAuthorizationSessionId: req.auth.authorizationSessionId || null,
      events: input.events,
      ...(recoveryMode ? { recoveryMode } : {}),
    });

    return res.json({ ok: true, ...result, ...(recoveryMode ? { recoveryVersion: 1, requestId: input.requestId } : {}) });
  } catch (err) {
    if (err?.issues) return res.status(400).json({ ok: false, code: "VALIDATION_ERROR", error: err.issues[0]?.message || "Validation error", issues: err.issues });
    const status = Number(err?.status) || 500;
    if (status >= 500) console.error("[telemetry/ingest] failed:", err);
    return res.status(status).json({ ok: false, code: err?.code || "TELEMETRY_INGEST_FAILED", error: err?.message || "Failed" });
  }
}

// Rolling activation: old Desktop versions use /events/ingest and do not carry
// durable human authorization-generation provenance. Returning a non-2xx retry
// gate preserves their SQLite outbox; returning 200 + row rejection would make
// legacy clients dead-letter still-valid human performance during mixed rollout.
router.post("/events/ingest", async (req, res, next) => {
  try {
    const input = ingestSchema.parse(req.body || {});
    if (input.events.some((event) => eventRequiresHumanAuthorizationCapture(event))) {
      return res.status(409).json({
        ok: false,
        code: "TELEMETRY_CLIENT_UPGRADE_REQUIRED",
        error: "Human performance telemetry requires the current generation-aware Desktop client",
      });
    }
    return ingestCurrentAuthorized(req, res);
  } catch (error) {
    return next(error);
  }
});
router.post("/events/ingest/current-authorized", (req, res) => {
  if (!req.auth?.authorizationSessionId) {
    return res.status(401).json({ ok: false, code: "AUTHORIZATION_SESSION_REQUIRED", error: "Current authorization session lineage is required" });
  }
  return ingestCurrentAuthorized(req, res);
});

for (const [path, mode] of [["status", "status"], ["v2", "write"]]) {
  router.post("/events/ingest/current-authorized/" + path, (req, res) => {
    if (!req.auth?.authorizationSessionId) {
      return res.status(401).json({ ok: false, code: "AUTHORIZATION_SESSION_REQUIRED", error: "Current authorization session lineage is required" });
    }
    return ingestCurrentAuthorized(req, res, mode);
  });
}

function telemetryCreatorScope(member) {
  const isOwner = String(member?.role || "").toUpperCase() === "OWNER" || String(member?.roleKey || "").toLowerCase() === "owner";
  if (isOwner) return null;
  const raw = member?.assignedCreators;
  if (raw === "all") return null;
  if (Array.isArray(raw)) return Array.from(new Set(raw.map(String).map((id) => id.trim()).filter(Boolean)));
  if (raw && typeof raw === "object") {
    if (raw.all === true || raw.mode === "all") return null;
    const ids = Array.isArray(raw.creatorIds) ? raw.creatorIds : (Array.isArray(raw.ids) ? raw.ids : []);
    return Array.from(new Set(ids.map(String).map((id) => id.trim()).filter(Boolean)));
  }
  return [];
}

router.get("/events", async (req, res) => {
  try {
    const member = await prisma.agencyMember.findFirst({
      where: { agencyId: req.auth.agencyId, userId: req.auth.userId, deletedAt: null, deactivatedAt: null },
      select: { id: true, agencyId: true, userId: true, role: true, roleKey: true, permissions: true, assignedCreators: true },
    });
    if (!member) return res.status(403).json({ ok: false, code: "NOT_AGENCY_MEMBER", error: "No agency membership" });
    if (!(await canUseTeamCapability({ member, key: TEAM_CAPABILITIES.VIEW_ANALYTICS }))) {
      return res.status(403).json({ ok: false, code: "TEAM_ANALYTICS_VIEW_REQUIRED", error: "team.analytics.view permission is required" });
    }
    const includeMoney = await canUseTeamCapability({ member, key: TEAM_CAPABILITIES.VIEW_ATTRIBUTION });
    const allowedCreatorIds = telemetryCreatorScope(member);
    const creatorWhere = Array.isArray(allowedCreatorIds)
      ? { creatorId: { in: allowedCreatorIds.length ? allowedCreatorIds : ["__none__"] } }
      : {};
    const limit = Math.min(200, Math.max(1, Number(req.query.limit || 50)));
    const rows = await prisma.teamActivityEvent.findMany({
      where: { agencyId: req.auth.agencyId, ...creatorWhere },
      orderBy: { ts: "desc" },
      take: limit,
      select: {
        id: true, deviceId: true, userId: true, memberId: true, creatorId: true, fanId: true,
        eventKind: true, actionSource: true, lifecycle: true, dialogId: true, messageId: true,
        correlationId: true, coverageId: true, startedAt: true, endedAt: true, durationSeconds: true,
        automationDeliveryId: true, broadcastDispatchId: true, priceCents: true, currency: true,
        isPpv: true, mediaCount: true, ts: true, localId: true, source: true,
      },
    });
    const events = includeMoney ? rows : rows.map((row) => ({ ...row, priceCents: null, currency: null }));
    return res.json({ ok: true, events, moneyVisible: includeMoney });
  } catch (err) {
    return res.status(500).json({ ok: false, code: "TELEMETRY_EVENTS_FAILED", error: err?.message || "Failed" });
  }
});

module.exports = router;
