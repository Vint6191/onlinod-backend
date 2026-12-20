"use strict";

const { currentProof, lockCatalog } = require("./vault-catalog-authority");
const { validId } = require("./vault-page-authority");
const { runDbTransaction } = require("./db-transaction-service");

function conflict(reason) {
  return Object.assign(new Error("Состав папки не подтверждён. Обновите состав папки перед доставкой."), {
    code: "CUSTOM_DELIVERY_FOLDER_CONFLICT", status: 409, reason,
  });
}

// One statement for generation, membership, deletion and revision. No initial
// write is needed on a read. At grant time create/lock the zero row as well:
// the first concurrent insert must serialize with the first physical grant.
async function readFolderState(db, { agencyId, creatorId, folderId, mediaIds }, lock = false) {
  if (!validId(agencyId) || !validId(creatorId) || !validId(folderId) || folderId === ":unsorted" ||
      !Array.isArray(mediaIds) || !mediaIds.length || mediaIds.length > 5000 ||
      !mediaIds.every(validId) || new Set(mediaIds).size !== mediaIds.length) {
    throw Object.assign(new Error("Invalid folder query"), { code: "CUSTOM_DELIVERY_FOLDER_INVALID", status: 400 });
  }
  const args = [agencyId, creatorId, folderId];
  if (lock) {
    await db.$executeRawUnsafe(`INSERT INTO "VaultFolderRevision" ("agencyId","creatorId","folderId")
      VALUES ($1::text,$2::text,$3::text) ON CONFLICT DO NOTHING`, ...args);
    await db.$queryRawUnsafe(`SELECT revision FROM "VaultFolderRevision"
      WHERE "agencyId"=$1::text AND "creatorId"=$2::text AND "folderId"=$3::text FOR UPDATE`, ...args);
  }
  const [row] = await db.$queryRawUnsafe(`
    WITH requested AS (SELECT unnest($4::text[]) AS id),
    membership AS (
      SELECT q.id, a."catalogActive" AS live, a."catalogGeneration" AS generation,
        a."folderMembershipKnown" AS known,
        (jsonb_typeof(a."folderIds")='array' AND a."folderIds" ? $3::text) AS included,
        d."mediaId" IS NOT NULL AS removed
      FROM requested q
      LEFT JOIN "CreatorMediaAsset" a ON a."agencyId"=$1::text AND a."creatorId"=$2::text AND a."mediaId"=q.id
      LEFT JOIN "VaultAssetDeletion" d ON d."agencyId"=$1::text AND d."creatorId"=$2::text AND d."mediaId"=q.id
    )
    SELECT COALESCE(r.revision,0)::text AS revision,s.payload,
      EXISTS(SELECT FROM "VaultFolderPair" p WHERE p."agencyId"=$1::text AND p."creatorId"=$2::text
        AND p."folderId"=$3::text AND p."activeIntentId" IS NOT NULL) AS busy,
      EXISTS(SELECT FROM "VaultFolderPair" p JOIN "VaultFolderObservation" o
        USING ("agencyId","creatorId","folderId","mediaId",revision)
        WHERE p."agencyId"=$1::text AND p."creatorId"=$2::text AND p."folderId"=$3::text
          AND o.resolution IS NULL AND o."observedPresent" IS DISTINCT FROM p.present) AS disputed,
      EXISTS(SELECT FROM membership m WHERE m.removed AND
        (m.live IS NOT TRUE OR m.generation IS NULL OR m.generation IS DISTINCT FROM s.payload#>>'{catalogProof,generation}')) AS removed,
      EXISTS(SELECT FROM membership m WHERE m.live AND m.known AND m.included IS NOT TRUE
        AND m.generation=s.payload#>>'{catalogProof,generation}') AS missing,
      NOT EXISTS(SELECT FROM membership m WHERE m.live IS NOT TRUE OR m.generation IS NULL OR
        m.generation IS DISTINCT FROM s.payload#>>'{catalogProof,generation}' OR
        ($3::text <> 'all' AND (m.known IS NOT TRUE OR m.included IS NOT TRUE))) AS included
    FROM "CreatorAccount" c
    LEFT JOIN "VaultUnsortedSnapshot" s ON s."agencyId"=c."agencyId" AND s."creatorId"=c.id
    LEFT JOIN "VaultFolderRevision" r ON r."agencyId"=c."agencyId" AND r."creatorId"=c.id AND r."folderId"=$3::text
    WHERE c."agencyId"=$1::text AND c.id=$2::text AND c."deletedAt" IS NULL`, ...args, mediaIds);
  if (!row) throw Object.assign(new Error("Creator not found"), { code: "CREATOR_NOT_FOUND", status: 404 });
  const generation = currentProof(row.payload)?.generation || null;
  const reason = row.busy ? "FOLDER_BUSY" : row.removed ? "MEDIA_DELETED"
    : row.disputed || (folderId !== "all" && generation && row.missing) ? "FOLDER_CONFLICT"
    : !generation ? "CATALOG_NOT_SCANNED" : !row.included ? "MEMBERSHIP_UNKNOWN" : null;
  return { ok: true, creatorId, folderId, revision: row.revision, generation, projected: !reason, reason };
}

function validateProof(proof, item, mediaIds) {
  const wanted = new Set(mediaIds);
  if (proof?.version !== 1 || proof.creatorId !== item.creatorId || proof.dialogId !== item.dialogId ||
      proof.customOrderId !== item.customOrderId || proof.submissionId !== item.submissionId ||
      !validId(proof.folderId) || proof.folderId !== item.vaultFolderId ||
      typeof proof.revision !== "string" || !/^(0|[1-9]\d{0,18})$/.test(proof.revision) ||
      !(proof.generation === null || validId(proof.generation)) || typeof proof.multiPage !== "boolean" ||
      typeof proof.signature !== "string" || !/^[0-9a-f]{64}$/.test(proof.signature) ||
      !Array.isArray(proof.mediaIds) || !wanted.size || proof.mediaIds.length !== wanted.size ||
      !proof.mediaIds.every(id => validId(id) && wanted.delete(id))) throw conflict("FOLDER_PROOF_INVALID");
  return { version: 1, creatorId: item.creatorId, dialogId: item.dialogId,
    customOrderId: item.customOrderId, submissionId: item.submissionId,
    mediaIds: [...proof.mediaIds].sort(), folderId: proof.folderId, revision: proof.revision,
    generation: proof.generation, multiPage: proof.multiPage, signature: proof.signature };
}

// Both decisions compete for one primary key. A concurrent losing denial
// cannot clear a grant. A replay of a denial cannot mint a later permission.
async function decide(db, binding, reason) {
  const { agencyId, deviceId, permissionRequestId, creatorId, actorUserId, requestDigest } = binding;
  const args = [agencyId,deviceId,permissionRequestId,creatorId,actorUserId,requestDigest];
  const rows = await db.$queryRawUnsafe(`INSERT INTO "CustomFolderDecision"
    ("agencyId","deviceId","permissionRequestId","creatorId","actorUserId","requestDigest","denialReason")
    SELECT $1::text,$2::text,$3::text,$4::text,$5::text,$6::text,$7::text
    WHERE NOT EXISTS (SELECT FROM "CustomManualPermissionRequest" WHERE "agencyId"=$1::text
      AND "deviceId"=$2::text AND "permissionRequestId"=$3::text)
    ON CONFLICT DO NOTHING RETURNING "denialReason"`, ...args, reason);
  if (rows.length) return rows[0].denialReason;
  const [prior] = await db.$queryRawUnsafe(`SELECT "denialReason" FROM "CustomFolderDecision"
    WHERE "agencyId"=$1::text AND "deviceId"=$2::text AND "permissionRequestId"=$3::text
      AND "creatorId"=$4::text AND "actorUserId"=$5::text AND "requestDigest"=$6::text`, ...args);
  if (prior?.denialReason) return prior.denialReason;
  throw Object.assign(new Error("Permission already decided. Recover original request."), {
    code: "CUSTOM_DELIVERY_PERMISSION_REQUEST_CONFLICT", status: 409,
  });
}

async function denyBeforeGrant(db, binding, reason) {
  const denied = await runDbTransaction(db, tx => decide(tx, binding, reason));
  throw Object.assign(conflict(denied), { deniedBeforeGrant: true, permissionRequestId: binding.permissionRequestId });
}

function checkState(proof, state) {
  if (proof.revision !== state.revision || proof.generation !== state.generation) throw conflict("FOLDER_CHANGED");
  if (!state.projected && (proof.multiPage || proof.folderId === "all" ||
      !["MEMBERSHIP_UNKNOWN","CATALOG_NOT_SCANNED"].includes(state.reason))) throw conflict(state.reason);
}

// Reject known stale preparations before taking a lease. This is also the
// idempotent replay path for a prior denial while a lease is cooling down.
async function checkBeforeReserve(db, binding, proof) {
  const [previous] = await db.$queryRawUnsafe(`SELECT "creatorId","actorUserId","requestDigest","denialReason"
    FROM "CustomFolderDecision" WHERE "agencyId"=$1::text AND "deviceId"=$2::text AND "permissionRequestId"=$3::text`,
    binding.agencyId,binding.deviceId,binding.permissionRequestId);
  if (previous) {
    if (previous.requestDigest !== binding.requestDigest || previous.actorUserId !== binding.actorUserId ||
        previous.creatorId !== binding.creatorId || !previous.denialReason) {
      throw Object.assign(new Error("Recover the original permission"), {
        code:"CUSTOM_DELIVERY_PERMISSION_REQUEST_CONFLICT",status:409,
      });
    }
    throw Object.assign(conflict(previous.denialReason), { deniedBeforeGrant:true,permissionRequestId:binding.permissionRequestId });
  }
  checkState(proof, await readFolderState(db, {...proof,agencyId:binding.agencyId}));
}

async function assertFolderAtCommit(db, delivery, row, { recheck = false } = {}) {
  const p = delivery.payload;
  const context = { creatorId: p.creatorId, dialogId: p.dialogId, customOrderId:p.customOrderId,
    submissionId:p.submissionId, vaultFolderId:row.executionVaultFolderId };
  const proof = validateProof(p.folderProof, context, p.attemptedMediaIds);
  const input = { ...proof, agencyId: delivery.agencyId };
  await lockCatalog(db, input);
  checkState(proof, await readFolderState(db, input, true));
  if (recheck) return; // Existing grant, releasing the same immutable revision.
  const denial = await decide(db, { ...p, agencyId:delivery.agencyId,deviceId:delivery.sourceDeviceId }, null);
  if (denial) throw conflict(denial);
}

module.exports = { recordDecision: decide, readFolderState, validateProof, denyBeforeGrant, checkBeforeReserve, assertFolderAtCommit };
