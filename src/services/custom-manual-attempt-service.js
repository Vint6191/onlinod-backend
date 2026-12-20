"use strict";

const crypto = require("node:crypto");
const ATTEMPT_PROTOCOL = "CUSTOM_MANUAL_ATTEMPT_V1";
const clean = (value, max = 500) => String(value ?? "").trim().slice(0, max);
const object = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};
const hash = value => crypto.createHash("sha256").update(value).digest("hex");
const fail = (code, message, status = 409) => Object.assign(new Error(message), { code, status });
const sortedIds = values => [...new Set((Array.isArray(values) ? values : []).map(value => clean(value, 100)).filter(Boolean))].sort();

function permissionIdentity(input) {
  const explicit = input.permissionRequestId == null ? "" : String(input.permissionRequestId).trim();
  if (explicit.length > 180 || (input.permissionRequestId != null && !explicit)) {
    throw fail("CUSTOM_DELIVERY_PERMISSION_REQUEST_INVALID", "Permission request identity is invalid", 400);
  }
  const request = {
    creatorId: clean(input.creatorId, 180), dialogId: clean(input.dialogId, 180),
    networkRequestId: clean(input.networkRequestId, 220), mediaIds: sortedIds(input.mediaIds),
    priceCents: Math.max(0, Math.round(Number(input.priceCents) || 0)),
    overrideReason: clean(input.overrideReason, 500) || null,
    duplicateOverride: input.duplicateOverride === true, priceMismatchOverride: input.priceMismatchOverride === true,
    // Preserve the R2 identity byte-for-byte for already issued permits.
    ...(input.folderProof && { folderProof: require("./realtime-receipt-hash").hashCanonicalJson(input.folderProof) }),
  };
  return {
    permissionRequestId: explicit || `legacy:${hash(JSON.stringify([request.creatorId, request.dialogId, request.networkRequestId]))}`,
    requestDigest: hash(JSON.stringify(request)),
  };
}

async function readAttempt(db, writeId, revision, lock = false) {
  const rows = await db.$queryRawUnsafe(`SELECT * FROM "CustomManualWriteAttempt" WHERE "writeId"=$1 AND "writeCommitRevision"=$2${lock ? " FOR UPDATE" : ""}`, writeId, Number(revision));
  return rows[0] || null;
}

async function readPermission(db, input) {
  const rows = await db.$queryRawUnsafe(`SELECT * FROM "CustomManualPermissionRequest" WHERE "agencyId"=$1 AND "deviceId"=$2 AND "permissionRequestId"=$3`, input.agencyId, input.deviceId, input.permissionRequestId);
  return rows[0] || null;
}

// Imported legacy hashes were not labelled by revision in the old schema. They
// retain their old meaning ONLY for this frozen, currently verifiable tuple.
// They are never copied to a newly issued physical attempt.
async function ensureAttempt(db, delivery, { tokenHashes = null, legacy = true } = {}) {
  const revision = Number(delivery?.writeCommitRevision || 0);
  const payload = object(delivery?.payload), result = object(delivery?.result);
  if (delivery?.actionType !== "CUSTOM_MANUAL_SEND" || revision < 1) return null;
  const existing = await readAttempt(db, delivery.id, revision);
  if (existing) return existing;
  // A permission tombstone outlives its consumed receipt. Its presence means
  // this is expired (or incomplete) history, never a pre-upgrade legacy row.
  // Use the physical pair, not mutable payload fields, to prevent resurrection.
  const priorPermission = await db.$queryRawUnsafe(`SELECT * FROM "CustomManualPermissionRequest" WHERE "writeId"=$1 AND "writeCommitRevision"=$2`, delivery.id, revision);
  if (priorPermission.length) {
    throw fail("CUSTOM_DELIVERY_ATTEMPT_HISTORY_EXPIRED", "The original Custom attempt history is no longer available; it cannot be reconstructed from the current logical operation", 410);
  }
  const deviceId = clean(delivery.sourceDeviceId, 180);
  const actorUserId = clean(payload.actorUserId || delivery.createdByUserId, 180);
  const actorMemberId = clean(payload.actorMemberId || delivery.leaseMemberId, 180);
  const networkRequestId = clean(payload.networkRequestId, 220);
  const hashes = tokenHashes || (Array.isArray(result.customManualSettlementTokenHashes) ? result.customManualSettlementTokenHashes : []);
  if (!deviceId || !actorUserId || !actorMemberId || !networkRequestId || !hashes.length) return null;
  const identity = permissionIdentity({ ...payload, mediaIds: payload.attemptedMediaIds, priceCents: payload.actualPriceCents });
  const binding = {
    authorityVersion: "CUSTOM_MANUAL_V2", kind: "CUSTOM_MANUAL_SEND", writeId: delivery.id, writeCommitRevision: revision,
    agencyId: delivery.agencyId, creatorId: delivery.creatorId, deviceId, actorUserId, actorMemberId, networkRequestId,
    permissionRequestId: identity.permissionRequestId, idempotencyKey: delivery.idempotencyKey,
    payloadFingerprint: delivery.payloadFingerprint, payload,
    writeCommitAt: delivery.writeCommitAt ? new Date(delivery.writeCommitAt).toISOString() : null,
    provenance: legacy ? "LEGACY_CURRENT_BINDING_UNSCOPED_CAPABILITIES" : "ATTEMPT_SCOPED_V1",
    ...(legacy ? { legacyOutcome: {
      status: delivery.status, outcome: result.outcomeState || null, providerStatus: result.providerStatus ?? null,
      messageId: delivery.messageId || result.messageId || null,
      settledAt: result.capabilitySettledAt || result.providerRejectedAt || null,
    } } : {}),
  };
  const requestDigest = clean(payload.requestDigest, 64) || identity.requestDigest;
  await db.$executeRawUnsafe(`INSERT INTO "CustomManualPermissionRequest" ("agencyId","deviceId","permissionRequestId","creatorId","actorUserId","requestDigest","writeId","writeCommitRevision")
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT ("agencyId","deviceId","permissionRequestId") DO NOTHING`,
  delivery.agencyId, deviceId, identity.permissionRequestId, delivery.creatorId, actorUserId, requestDigest, delivery.id, revision);
  const permission = await readPermission(db, { agencyId: delivery.agencyId, deviceId, permissionRequestId: identity.permissionRequestId });
  if (!permission || permission.writeId !== delivery.id || Number(permission.writeCommitRevision) !== revision || permission.requestDigest !== requestDigest) {
    throw fail("CUSTOM_DELIVERY_PERMISSION_REQUEST_CONFLICT", "Permission request already identifies another physical attempt");
  }
  await db.$executeRawUnsafe(`INSERT INTO "CustomManualWriteAttempt" ("writeId","writeCommitRevision","agencyId","creatorId","deviceId","actorUserId","actorMemberId","permissionRequestId","requestDigest","binding","tokenHashes")
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11::jsonb) ON CONFLICT ("writeId","writeCommitRevision") DO NOTHING`,
  delivery.id, revision, delivery.agencyId, delivery.creatorId, deviceId, actorUserId, actorMemberId,
  identity.permissionRequestId, requestDigest, JSON.stringify(binding), JSON.stringify([...new Set(hashes)]));
  return readAttempt(db, delivery.id, revision);
}

async function appendAttemptToken(db, attempt, tokenHash) {
  await db.$executeRawUnsafe(`UPDATE "CustomManualWriteAttempt" SET "tokenHashes"="tokenHashes" || $3::jsonb
    WHERE "writeId"=$1 AND "writeCommitRevision"=$2 AND "receipt" IS NULL`, attempt.writeId, Number(attempt.writeCommitRevision), JSON.stringify([tokenHash]));
}

function assertCapability(attempt, input) {
  const binding = object(attempt?.binding);
  const expected = hash(String(input.settlementToken || ""));
  const valid = attempt && attempt.deviceId === input.deviceId && binding.networkRequestId === input.networkRequestId
    && Number(attempt.writeCommitRevision) === Number(input.writeCommitRevision)
    && Array.isArray(attempt.tokenHashes) && attempt.tokenHashes.some(value => {
      const a = Buffer.from(String(value)), b = Buffer.from(expected);
      return a.length === b.length && crypto.timingSafeEqual(a, b);
    });
  if (!valid) throw fail("CUSTOM_DELIVERY_WRITE_BINDING_MISMATCH", "Custom settlement capability does not match this immutable physical attempt", 403);
}

function canonicalReceipt(input) {
  return {
    outcome: input.outcome, providerStatus: Number(input.providerStatus),
    messageId: input.outcome === "PROVEN_SUCCESS" ? clean(input.messageId, 220) : null,
    // Old V2 callers can omit this field. Defaulting it to now on every replay
    // would turn the very same receipt into a conflicting observation.
    occurredAt: input.occurredAt ? new Date(input.occurredAt).toISOString() : null,
  };
}

function assertSameReceipt(attempt, receipt) {
  if (JSON.stringify(attempt.receipt) !== JSON.stringify(receipt)) {
    // jsonb key order is canonicalized by PostgreSQL, so compare values in the
    // fixed public order rather than serialized object property order.
    const previous = canonicalReceipt(attempt.receipt);
    if (JSON.stringify(previous) !== JSON.stringify(receipt)) throw fail("CUSTOM_DELIVERY_WRITE_RESULT_CONFLICT", "Physical Custom attempt already has another exact provider receipt");
  }
}

function acknowledgement(attempt, receipt, extras = {}) {
  return {
    ok: true, authorityVersion: "CUSTOM_MANUAL_V2", writeId: attempt.writeId,
    writeCommitRevision: Number(attempt.writeCommitRevision), kind: "CUSTOM_MANUAL_SEND",
    deviceId: attempt.deviceId, networkRequestId: attempt.binding.networkRequestId,
    outcome: receipt.outcome, providerStatus: receipt.providerStatus,
    ...(receipt.outcome === "PROVEN_SUCCESS" ? { provenSuccess: true, messageId: receipt.messageId } : { provenNoEffect: true }),
    ...extras,
  };
}

async function acceptReceipt(db, attempt, receipt, ack, settledAt = new Date()) {
  await db.$executeRawUnsafe(`UPDATE "CustomManualWriteAttempt" SET "receipt"=$3::jsonb,"acknowledgement"=$4::jsonb,"settledAt"=$5
    WHERE "writeId"=$1 AND "writeCommitRevision"=$2 AND "receipt" IS NULL`,
  attempt.writeId, Number(attempt.writeCommitRevision), JSON.stringify(receipt), JSON.stringify(ack), settledAt);
  return ack;
}

module.exports = { ATTEMPT_PROTOCOL, permissionIdentity, readAttempt, readPermission, ensureAttempt, appendAttemptToken,
  assertCapability, canonicalReceipt, assertSameReceipt, acknowledgement, acceptReceipt, fail };
