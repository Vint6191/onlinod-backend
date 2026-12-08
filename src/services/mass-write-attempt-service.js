"use strict";
const { error } = require("./mass-delivery-contract");
const { isMass } = require("./mass-delivery-scope-service");
const object = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};
async function readAttempt(db, writeId, revision) {
  const [row] = await db.$queryRawUnsafe(`SELECT * FROM "MassWriteAttempt" WHERE "writeId"=$1 AND "writeCommitRevision"=$2`, writeId, revision);
  return row || null;
}
async function ensureAttempt(db, delivery, extraTokenHashes = []) {
  if (!isMass(delivery?.actionType) || !delivery.writeCommitAt || !Number.isSafeInteger(delivery.writeCommitRevision) || delivery.writeCommitRevision < 1) return null;
  const result = object(delivery.result), payload = object(delivery.payload), native = delivery.actionType.startsWith("MASS_NATIVE_");
  const binding = { writeId: delivery.id, writeCommitRevision: delivery.writeCommitRevision, agencyId: delivery.agencyId, creatorId: delivery.creatorId,
    kind: delivery.actionType, requestKey: native ? payload.nativeRequestKey : delivery.idempotencyKey,
    payloadFingerprint: delivery.payloadFingerprint, deviceId: native ? delivery.sourceDeviceId : result.massSettlementDeviceId || delivery.claimedByDeviceId || delivery.sourceDeviceId,
    userId: delivery.createdByUserId, memberId: delivery.leaseMemberId, targetId: delivery.targetId };
  const tokenHashes = [...new Set([...(native ? (Array.isArray(result.nativeSettlementTokenHashes) ? result.nativeSettlementTokenHashes : []) : [result.massSettlementTokenHash]), ...extraTokenHashes].filter(value => typeof value === "string" && value))];
  await db.$executeRawUnsafe(`INSERT INTO "MassWriteAttempt" ("writeId","writeCommitRevision","agencyId","creatorId","kind","binding","writeCommitAt","tokenHashes")
    VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8::text[]) ON CONFLICT DO NOTHING`, delivery.id, delivery.writeCommitRevision, delivery.agencyId, delivery.creatorId, delivery.actionType, JSON.stringify(binding), delivery.writeCommitAt, tokenHashes);
  if (extraTokenHashes.length) await db.$executeRawUnsafe(`UPDATE "MassWriteAttempt" SET "tokenHashes"=ARRAY(SELECT DISTINCT unnest("tokenHashes"||$3::text[])) WHERE "writeId"=$1 AND "writeCommitRevision"=$2`, delivery.id, delivery.writeCommitRevision, extraTokenHashes);
  return readAttempt(db, delivery.id, delivery.writeCommitRevision);
}
async function observeClosed(db, delivery, observation) {
  const attempt = await ensureAttempt(db, delivery); if (!attempt) return;
  await db.$executeRawUnsafe(`UPDATE "MassWriteAttempt" SET "observation"=$3::jsonb WHERE "writeId"=$1 AND "writeCommitRevision"=$2 AND "observation" IS NULL`, delivery.id, delivery.writeCommitRevision, JSON.stringify(observation));
}
async function acceptProof(db, attempt, receipt, acknowledgement) {
  if (!attempt) return null;
  // Only exact positive/negative observations are immutable receipts. A timeout
  // is retained separately and cannot prevent a later proven result.
  const stored = await readAttempt(db, attempt.writeId, attempt.writeCommitRevision);
  if (stored.receipt) {
    if (JSON.stringify(stored.receipt) !== JSON.stringify(receipt) && (stored.receipt.outcome !== receipt.outcome || stored.receipt.queueId !== receipt.queueId || stored.receipt.providerStatus !== receipt.providerStatus))
      throw error("MASS_ATTEMPT_RECEIPT_CONFLICT", "This physical MASS attempt already has a different result", 409);
    return { ...stored.acknowledgement, duplicate: true };
  }
  await db.$executeRawUnsafe(`UPDATE "MassWriteAttempt" SET "receipt"=$3::jsonb,"acknowledgement"=$4::jsonb,"settledAt"=(clock_timestamp() AT TIME ZONE 'UTC') WHERE "writeId"=$1 AND "writeCommitRevision"=$2 AND "receipt" IS NULL`, attempt.writeId, attempt.writeCommitRevision, JSON.stringify(receipt), JSON.stringify(acknowledgement));
  return acknowledgement;
}
function acknowledgement(attempt, outcome, queueId, providerStatus) {
  const b = attempt.binding;
  return { ok: true, authorityVersion: b.kind.startsWith("MASS_NATIVE_") ? "MASS_NATIVE_V3" : "MASS_RECEIPT_V1", writeId: attempt.writeId,
    writeCommitRevision: attempt.writeCommitRevision, requestKey: b.requestKey, kind: b.kind, deviceId: b.deviceId, outcome,
    ...(outcome === "PROVEN_SUCCESS" ? { queueId } : { providerStatus }) };
}
module.exports = { readAttempt, ensureAttempt, observeClosed, acceptProof, acknowledgement };
