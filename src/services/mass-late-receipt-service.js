"use strict";
const { createHash } = require("node:crypto");
const { error } = require("./mass-delivery-contract");
const CREATE_KINDS = new Set(["MASS_QUEUE_CREATE", "MASS_NATIVE_QUEUE_CREATE"]);
const VIEWED_WARNING_RETENTION_DAYS = 90;
const iso = value => value == null ? null : new Date(value).toISOString();

// Called only for a genuinely new explicit CREATE, in the same model-fenced
// transaction. A replay and content equality cannot create a causal relation.
async function recordReplacementTx(db, replacement) {
  if (!CREATE_KINDS.has(replacement.actionType)) return;
  // Remote queue debt may be settled after delivery/cancellation; that is not
  // proof that the original send had no effect. Only a proven result excludes it.
  const old = await db.$queryRawUnsafe(`SELECT "id","writeCommitRevision","targetId","actionType","finishedAt"
    FROM "AutomationDelivery" WHERE "agencyId"=$1 AND "creatorId"=$2 AND "id"<>$3
      AND "actionType" IN ('MASS_QUEUE_CREATE','MASS_NATIVE_QUEUE_CREATE')
      AND "status"='FAILED' AND "failureCode"='outcome_unresolved_do_not_retry'
      AND "writeCommitRevision">0 AND "writeCommitAt" IS NOT NULL AND "finishedAt" IS NOT NULL`, replacement.agencyId, replacement.creatorId, replacement.id);
  for (const row of old) {
    const id = createHash("sha256").update(JSON.stringify([replacement.agencyId, replacement.creatorId, row.id, row.writeCommitRevision, replacement.id])).digest("hex");
    await db.$executeRawUnsafe(`INSERT INTO "MassIntentReplacement" ("id","agencyId","creatorId","oldWriteId","oldWriteCommitRevision","replacementWriteId","oldDispatchId","replacementDispatchId","oldKind","replacementKind","unknownClosedAt","replacementCreatedAt")
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) ON CONFLICT DO NOTHING`,
      id, replacement.agencyId, replacement.creatorId, row.id, row.writeCommitRevision, replacement.id,
      row.targetId, replacement.targetId, row.actionType, replacement.actionType, row.finishedAt, replacement.createdAt);
  }
}

// Must run in the receipt transaction: either both the exact fact and its
// warning commit, or neither. Replays cannot resurrect expired presentation.
async function recordLateSuccessTx(db, delivery, queueId) {
  if (!CREATE_KINDS.has(delivery.actionType)) return false;
  const rows = await db.$queryRawUnsafe(`WITH inserted AS (
    INSERT INTO "MassLateReceiptFact" ("id","agencyId","creatorId","oldWriteId","oldWriteCommitRevision","replacementWriteId","replacementWriteCommitRevision","queueId")
    SELECT r."id",r."agencyId",r."creatorId",r."oldWriteId",r."oldWriteCommitRevision",r."replacementWriteId",NULLIF(d."writeCommitRevision",0),$4
    FROM "MassIntentReplacement" r LEFT JOIN "AutomationDelivery" d ON d."id"=r."replacementWriteId"
    WHERE r."agencyId"=$1 AND r."creatorId"=$2 AND r."oldWriteId"=$3 AND r."oldWriteCommitRevision"=$5
    ON CONFLICT DO NOTHING RETURNING "id")
    INSERT INTO "MassLateReceiptWarning" ("factId") SELECT "id" FROM inserted RETURNING "factId"`,
    delivery.agencyId, delivery.creatorId, delivery.id, queueId, delivery.writeCommitRevision);
  return rows.length > 0;
}
function publicWarning(row) {
  return { id: row.id, code: "MASS_LATE_RECEIPT_POSSIBLE_DUPLICATE", creatorId: row.creatorId,
    oldWriteId: row.oldWriteId, oldWriteCommitRevision: row.oldWriteCommitRevision,
    dispatchId: row.oldDispatchId, queueId: row.queueId, replacementWriteId: row.replacementWriteId,
    replacementDispatchId: row.replacementDispatchId, replacementWriteCommitRevision: row.replacementWriteCommitRevision,
    detectedAt: iso(row.detectedAt), viewedAt: iso(row.viewedAt), viewedByUserId: row.viewedByUserId,
    viewedByMemberId: row.viewedByMemberId, viewedByDeviceId: row.viewedByDeviceId, settlementPending: false,
    message: "Поздний ответ OnlyFans подтвердил прежнюю рассылку после создания новой. Возможен дубль; обе операции сохранены." };
}
const WARNING_SELECT = `SELECT f.*,r."oldDispatchId",r."replacementDispatchId" FROM "MassLateReceiptFact" f JOIN "MassIntentReplacement" r ON r."id"=f."id"`;
async function listWarningsTx(db, input) {
  const limit = input.limit === undefined ? 50 : Number(input.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw error("MASS_WARNING_LIMIT_INVALID", "Warning page size must be 1..100", 400);
  let cursor = null;
  if (input.cursor) {
    try { cursor = JSON.parse(Buffer.from(input.cursor, "base64url").toString("utf8"));
      if (input.cursor.length > 1000 || !/^[a-f0-9]{64}$/.test(cursor.id) || typeof cursor.at !== "string" || !Number.isFinite(new Date(cursor.at).getTime())) throw new Error();
    } catch { throw error("MASS_WARNING_CURSOR_INVALID", "Warning cursor is invalid", 400); }
  }
  const rows = await db.$queryRawUnsafe(`${WARNING_SELECT} JOIN "MassLateReceiptWarning" w ON w."factId"=f."id"
    WHERE f."agencyId"=$1 AND f."creatorId"=$2
      AND ($3::timestamp IS NULL OR (f."detectedAt",f."id")<($3::timestamp,$4::text))
    ORDER BY f."detectedAt" DESC,f."id" DESC LIMIT $5`, input.agencyId, input.creatorId, cursor ? new Date(cursor.at) : null, cursor?.id || null, limit + 1);
  const warnings = rows.slice(0, limit).map(publicWarning);
  const last = warnings.at(-1);
  return { ok: true, warnings, nextCursor: rows.length > limit ? Buffer.from(JSON.stringify({ at: last.detectedAt, id: last.id })).toString("base64url") : null };
}
async function viewWarningTx(db, input) {
  // Caller supplies only the warning id; actor fields are authenticated by the
  // shared MASS access fence, never copied from a request's viewer fields.
  await db.$executeRawUnsafe(`UPDATE "MassLateReceiptFact" SET "viewedAt"=(clock_timestamp() AT TIME ZONE 'UTC'),"viewedByUserId"=$4,"viewedByMemberId"=$5,"viewedByDeviceId"=$6
    WHERE "id"=$1 AND "agencyId"=$2 AND "creatorId"=$3 AND "viewedAt" IS NULL`, input.warningId, input.agencyId, input.creatorId, input.userId, input.memberId, input.deviceId);
  const [row] = await db.$queryRawUnsafe(`${WARNING_SELECT} WHERE f."id"=$1 AND f."agencyId"=$2 AND f."creatorId"=$3`, input.warningId, input.agencyId, input.creatorId);
  if (!row) throw error("MASS_WARNING_NOT_FOUND", "Warning was not found for this model", 404);
  return { ok: true, warning: publicWarning(row) };
}
async function cleanupWarningsTx(db) {
  // Only the presentation is removed. The immutable effect, relation and first
  // viewer remain queryable as history, and cannot be recreated by receipt ACK.
  return db.$executeRawUnsafe(`DELETE FROM "MassLateReceiptWarning" WHERE "factId" IN (
    SELECT w."factId" FROM "MassLateReceiptWarning" w JOIN "MassLateReceiptFact" f ON f."id"=w."factId"
    WHERE f."viewedAt"<(clock_timestamp() AT TIME ZONE 'UTC')-INTERVAL '90 days'
    ORDER BY f."viewedAt",w."factId" LIMIT 100 FOR UPDATE OF w SKIP LOCKED)`);
}
module.exports = { VIEWED_WARNING_RETENTION_DAYS, recordReplacementTx, recordLateSuccessTx, listWarningsTx, viewWarningTx, cleanupWarningsTx };
