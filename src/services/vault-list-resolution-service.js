"use strict";

// Pure PostgreSQL domain operations. The management-command owner supplies the
// transaction and freshly fenced membership; no Prisma engine is loaded here.
const crypto = require("node:crypto");
const REASON = "CUSTOM_VAULT_CREATION_REQUIRES_DECISION";
const HEURISTIC = "FULL_READBACK_SINGLE_NEW_ID_EXACT_NAME";
const object = (v) => v && typeof v === "object" && !Array.isArray(v) ? v : {};
const text = (v, max = 240) => String(v == null ? "" : v).trim().slice(0, max);
const fail = (code, message, status = 409) => Object.assign(new Error(message), { code, status });
const iso = (v) => v != null && Number.isFinite(new Date(v).getTime()) ? new Date(v).toISOString() : null;

function vaultListCandidates(result) {
  const source = object(result);
  const values = Array.isArray(source.vaultListCandidates) ? source.vaultListCandidates
    : source.list && (source.folderId || source.list.id) ? [{ ...source.list, folderId: source.folderId || source.list.id }] : [];
  const seen = new Set();
  return values.slice(0, 100).flatMap((raw) => {
    const item = object(raw), folderId = text(item.folderId || item.id, 180);
    if (!folderId || seen.has(folderId)) return [];
    seen.add(folderId);
    return [{ folderId, name: text(item.name, 500), createdAt: iso(item.createdAt),
      count: item.countKnown !== false && item.count != null && Number.isSafeInteger(Number(item.count)) && Number(item.count) >= 0 ? Number(item.count) : null }];
  });
}
function mergeVaultListCandidates(previous, incoming) {
  const byId = new Map(vaultListCandidates(previous).map((item) => [item.folderId, item]));
  for (const item of vaultListCandidates(incoming)) {
    const old = byId.get(item.folderId);
    byId.set(item.folderId, old ? { ...item, name: item.name || old.name, createdAt: item.createdAt || old.createdAt, count: item.count == null ? old.count : item.count } : item);
  }
  return [...byId.values()].slice(0, 100);
}
function isHistoricalUnverified(row) {
  const result = object(row?.result);
  return result.vaultListProofKind === HEURISTIC && result.exactResponseProof !== true && !result.vaultListManualAcceptance;
}
function needsDecision(row) {
  if (!row || object(row.result).vaultListManualAcceptance) return false;
  if (row.status === "COMPLETED") return isHistoricalUnverified(row);
  if (["CANCELED", "SKIPPED"].includes(row.status)) return false;
  return row.status !== "FAILED" || row.failureCode === "outcome_unresolved_do_not_retry";
}
async function currentLinkedWrite({ db, agencyId, creatorId }) {
  const rows = await db.$queryRawUnsafe(`SELECT d.* FROM "AutomationDelivery" d
    JOIN "CreatorAccount" c ON c."id"=d."creatorId" AND c."agencyId"=d."agencyId"
    WHERE d."agencyId"=$1 AND d."creatorId"=$2 AND c."deletedAt" IS NULL
      AND d."actionType"='VAULT_CREATE_LIST'
      AND d."payload"#>>'{customDestination,expectedRevision}'=c."customsVaultRevision"::text
      AND COALESCE(d."payload"#>>'{customDestination,expectedFolderId}','')=COALESCE(c."customsVaultFolderId",'')
    ORDER BY d."createdAt" DESC, d."id" DESC LIMIT 1`, agencyId, creatorId);
  return rows[0] || null;
}
async function assertCustomVaultCreationResolved(input) {
  const row = await currentLinkedWrite(input);
  if (needsDecision(row)) throw Object.assign(fail(REASON, "Custom Vault folder creation requires an explicit decision before new dependent work"), { writeId: row.id });
  return { ok: true };
}
async function getVaultListResolution({ db, agencyId, creatorId, member, currentFolderId = null, currentRevision = 0, clientRequestId = null }) {
  let row = await currentLinkedWrite({ db, agencyId, creatorId });
  if (!row && text(clientRequestId)) {
    // A legacy Desktop journal can identify its original intent exactly. This
    // read hint never fabricates a persistent link from a name or destination.
    const rows = await db.$queryRawUnsafe(`SELECT * FROM "AutomationDelivery"
      WHERE "agencyId"=$1 AND "creatorId"=$2 AND "actionType"='VAULT_CREATE_LIST'
        AND "idempotencyKey"=$3 AND "payload"->>'clientRequestId'=$4
        AND NOT "payload" ? 'customDestination' LIMIT 1`, agencyId, creatorId, `vault-create-list:${creatorId}:${clientRequestId}`, clientRequestId);
    row = rows[0] || null;
  }
  let reconciliation = null;
  if (needsDecision(row) && row.writeCommitAt && (["RECONCILE_REQUIRED", "FAILED"].includes(row.status) || (row.status === "COMPLETED" && isHistoricalUnverified(row) && currentFolderId !== object(row.result).folderId))) {
    const result = object(row.result), payload = object(row.payload), decision = object(result.vaultListDecision);
    reconciliation = {
      writeId: row.id, writeCommitRevision: Number(row.writeCommitRevision || 0), payloadFingerprint: row.payloadFingerprint,
      clientRequestId: text(payload.clientRequestId), name: text(payload.name, 500), commitAt: iso(row.writeCommitAt),
      candidates: vaultListCandidates(result), reason: REASON,
      canAccept: Boolean(await require("./team-access-control").canUsePermission({ db, member, key: "content.resolve_vault_creation" })
        && await require("./team-access-control").canUsePermission({ db, member, key: "content.manage_vault" })),
      ...(decision.decision ? { decision: decision.decision } : {}),
      ...(decision.replacementClientRequestId ? { replacementClientRequestId: decision.replacementClientRequestId } : {}),
      expectedRevision: Number(currentRevision), expectedFolderId: currentFolderId,
    };
  }
  let verification = { state: "VERIFIED", reason: null, sourceWriteId: null };
  if (currentFolderId) {
    const sources = await db.$queryRawUnsafe(`SELECT "id","result" FROM "AutomationDelivery"
      WHERE "agencyId"=$1 AND "creatorId"=$2 AND "actionType"='VAULT_CREATE_LIST'
        AND (("result"->>'folderId'=$3 AND "result"->>'vaultListProofKind'=$4)
          OR "result"#>>'{vaultListManualAcceptance,folderId}'=$3 OR "result"#>>'{vaultListHistoricalAssignment,folderId}'=$3)
      ORDER BY "updatedAt" DESC,"id" DESC LIMIT 1`, agencyId, creatorId, currentFolderId, HEURISTIC);
    const historicalAssignment = object(object(sources[0]?.result).vaultListHistoricalAssignment);
    if (sources[0] && (isHistoricalUnverified(sources[0]) || (historicalAssignment.folderId === currentFolderId && object(sources[0].result.vaultListManualAcceptance).folderId !== currentFolderId))) verification = { state: "UNVERIFIED", reason: HEURISTIC, sourceWriteId: sources[0].id };
    else if (sources[0]?.result?.vaultListManualAcceptance) verification = { state: "VERIFIED", reason: "MANUALLY_ACCEPTED_CANDIDATE", sourceWriteId: sources[0].id };
  }
  const warnings = await db.$queryRawUnsafe(`SELECT "id" FROM "AutomationDelivery" WHERE "agencyId"=$1 AND "creatorId"=$2
    AND "actionType"='VAULT_CREATE_LIST' AND "result"->>'possibleDuplicate'='true' LIMIT 1`, agencyId, creatorId);
  return { reconciliation, verification, possibleDuplicate: warnings.length > 0 };
}
async function listUnverifiedCustomVaultDestinations({ db, agencyId, creatorIds = null }) {
  const rows = await db.$queryRawUnsafe(`SELECT c."id" AS "creatorId",c."customsVaultFolderId" AS "folderId",c."customsVaultRevision" AS revision,d."id" AS "sourceWriteId"
    FROM "CreatorAccount" c JOIN LATERAL (
      SELECT "id","result" FROM "AutomationDelivery" WHERE "agencyId"=c."agencyId" AND "creatorId"=c."id"
        AND "actionType"='VAULT_CREATE_LIST' AND (("result"->>'folderId'=c."customsVaultFolderId" AND "result"->>'vaultListProofKind'=$2)
          OR "result"#>>'{vaultListManualAcceptance,folderId}'=c."customsVaultFolderId" OR "result"#>>'{vaultListHistoricalAssignment,folderId}'=c."customsVaultFolderId") ORDER BY "updatedAt" DESC,"id" DESC LIMIT 1
    ) d ON true WHERE c."agencyId"=$1 AND c."deletedAt" IS NULL
      AND ($3::text[] IS NULL OR c."id"=ANY($3::text[]))
      AND ((d."result"->>'vaultListProofKind'=$2 AND COALESCE(d."result"->>'exactResponseProof','false')<>'true')
        OR d."result"#>>'{vaultListHistoricalAssignment,folderId}'=c."customsVaultFolderId")
      AND d."result"#>>'{vaultListManualAcceptance,folderId}' IS DISTINCT FROM c."customsVaultFolderId" ORDER BY c."id"`, agencyId, HEURISTIC, creatorIds);
  return { ok: true, items: rows.map((row) => ({ creatorId: row.creatorId, folderId: row.folderId, revision: Number(row.revision), verification: { state: "UNVERIFIED", reason: HEURISTIC, sourceWriteId: row.sourceWriteId } })) };
}

async function assertCustomVaultReserveContext({ db, agencyId, creatorId, payload, deliveryId = null }) {
  const input = object(payload), link = object(input.customDestination);
  if (!Object.hasOwn(input, "customDestination")) return;
  if (!Number.isSafeInteger(link.expectedRevision) || link.expectedRevision < 0 || !(link.expectedFolderId === null || typeof link.expectedFolderId === "string"))
    throw fail("CUSTOM_VAULT_DESTINATION_CONFLICT", "A current Custom destination snapshot is required");
  const [creator] = await db.$queryRawUnsafe('SELECT "customsVaultFolderId","customsVaultRevision" FROM "CreatorAccount" WHERE "id"=$1 AND "agencyId"=$2 AND "deletedAt" IS NULL', creatorId, agencyId);
  if (!creator || Number(creator.customsVaultRevision) !== link.expectedRevision || (creator.customsVaultFolderId || null) !== link.expectedFolderId)
    throw fail("CUSTOM_VAULT_DESTINATION_CONFLICT", "Custom destination changed; reload before creating a folder");
  const current = await currentLinkedWrite({ db, agencyId, creatorId });
  if (!current || current.id === deliveryId || text(object(current.payload).clientRequestId) === text(input.clientRequestId)) return;
  const decision = object(object(current.result).vaultListDecision);
  if (decision.decision === "CREATE_NEW" && decision.replacementClientRequestId === input.clientRequestId && link.originalWriteId === current.id) return;
  throw fail("CUSTOM_VAULT_EXPLICIT_NEW_INTENT_REQUIRED", "Resolve the current Custom folder creation before starting another intent");
}
async function assertOrdinaryDestinationSelection({ db, agencyId, creatorId, folderId }) {
  if (!folderId) return;
  // Legacy pending intents lack customDestination. Their saved candidates must
  // not become a way around the separate acceptance permission after upgrade.
  const rows = await db.$queryRawUnsafe(`SELECT "id","status","failureCode","result" FROM "AutomationDelivery"
    WHERE "agencyId"=$1 AND "creatorId"=$2 AND "actionType"='VAULT_CREATE_LIST'
      AND ("status"='RECONCILE_REQUIRED' OR ("status"='FAILED' AND "failureCode"='outcome_unresolved_do_not_retry')
        OR ("status"='COMPLETED' AND "result"->>'vaultListProofKind'='FULL_READBACK_SINGLE_NEW_ID_EXACT_NAME' AND COALESCE("result"->>'exactResponseProof','false')<>'true'))
      AND NOT "result" ? 'vaultListManualAcceptance'
      AND ("result"->>'folderId'=$3 OR "result"#>>'{list,id}'=$3 OR EXISTS (
        SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof("result"->'vaultListCandidates')='array' THEN "result"->'vaultListCandidates' ELSE '[]'::jsonb END) item
        WHERE COALESCE(item->>'folderId',item->>'id')=$3)) LIMIT 1`, agencyId, creatorId, folderId);
  if (rows.length) throw fail("CUSTOM_VAULT_CANDIDATE_ACCEPTANCE_REQUIRED", "Accept this candidate through the explicit resolution command with its separate permission", 403);
}
async function resolveCustomVaultCandidate(input) {
  const { db, agencyId, creatorId, member, commandId, decision } = input;
  const { canUsePermission } = require("./team-access-control");
  if (!await canUsePermission({ db, member, key: "content.manage_vault" }) || (decision === "ACCEPT_EXISTING" && !await canUsePermission({ db, member, key: "content.resolve_vault_creation" })))
    throw fail("CUSTOM_VAULT_CANDIDATE_FORBIDDEN", "Explicit permission to accept an unproven Vault creation candidate is required", 403);
  if (!text(commandId) || !["ACCEPT_EXISTING", "CREATE_NEW", "DEFER"].includes(decision)) throw fail("CUSTOM_VAULT_DECISION_INVALID", "A durable decision command is required", 400);
  // The command owner already acquired Creator FOR UPDATE. Keep Creator ->
  // defaults -> delivery, never model -> defaults (pinning holds defaults first).
  await db.$queryRawUnsafe('SELECT "id" FROM "CreatorAccount" WHERE "id"=$1 AND "agencyId"=$2 FOR UPDATE', creatorId, agencyId);
  await require("./custom-content-pipeline-authority-service").lockCustomExecutionDefaults({ db, agencyId });
  const [row] = await db.$queryRawUnsafe('SELECT * FROM "AutomationDelivery" WHERE "id"=$1 AND "agencyId"=$2 AND "creatorId"=$3 FOR UPDATE', input.writeId, agencyId, creatorId);
  if (!row || row.actionType !== "VAULT_CREATE_LIST" || Number(row.writeCommitRevision) !== input.writeCommitRevision
      || row.payloadFingerprint !== input.payloadFingerprint || text(object(row.payload).clientRequestId) !== input.clientRequestId)
    throw fail("CUSTOM_VAULT_CANDIDATE_BINDING_CONFLICT", "Candidate does not belong to the original physical commit");
  const result = object(row.result), prior = object(result.vaultListDecision);
  if (prior.commandId === commandId && prior.outcome) return prior.outcome;
  const [creator] = await db.$queryRawUnsafe('SELECT "customsVaultFolderId","customsVaultRevision" FROM "CreatorAccount" WHERE "id"=$1 AND "agencyId"=$2 AND "deletedAt" IS NULL', creatorId, agencyId);
  if (!creator || Number(creator.customsVaultRevision) !== input.expectedRevision || (creator.customsVaultFolderId || null) !== input.expectedFolderId)
    throw fail("CUSTOM_VAULT_DESTINATION_CONFLICT", "Custom destination changed; reload before deciding");
  const current = await currentLinkedWrite({ db, agencyId, creatorId });
  const legacyUnassignedHeuristic = row.status === "COMPLETED" && isHistoricalUnverified(row) && (creator.customsVaultFolderId || null) !== result.folderId;
  if ((current && current.id !== row.id) || (!current && object(row.payload).customDestination) || !needsDecision(row) || !row.writeCommitAt || !(["RECONCILE_REQUIRED", "FAILED"].includes(row.status) || legacyUnassignedHeuristic))
    throw fail("CUSTOM_VAULT_CANDIDATE_SUPERSEDED", "The original unknown creation is no longer the current destination intent");
  if (prior.decision === "CREATE_NEW") throw fail("CUSTOM_VAULT_CANDIDATE_SUPERSEDED", "A replacement intent was already explicitly authorized");
  const candidate = vaultListCandidates(result).find((item) => item.folderId === input.folderId);
  if (decision === "ACCEPT_EXISTING" && !candidate) throw fail("CUSTOM_VAULT_CANDIDATE_NOT_FOUND", "The selected folder is not in the observed candidate snapshot");
  const [clock] = await db.$queryRawUnsafe('SELECT clock_timestamp() AS now');
  const now = iso(clock.now), replacementClientRequestId = decision === "CREATE_NEW" ? `vault-replacement-${crypto.createHash("sha256").update(JSON.stringify([agencyId, creatorId, commandId])).digest("hex")}` : null;
  const nextFolderId = decision === "ACCEPT_EXISTING" ? candidate.folderId : creator.customsVaultFolderId || null;
  const revision = Number(creator.customsVaultRevision) + (decision === "ACCEPT_EXISTING" ? 1 : 0);
  const outcome = { ok: true, creatorId, folderId: nextFolderId, configured: Boolean(nextFolderId), revision, decision,
    writeId: row.id, writeCommitRevision: Number(row.writeCommitRevision), payloadFingerprint: row.payloadFingerprint,
    clientRequestId: text(object(row.payload).clientRequestId), replacementClientRequestId, name: text(object(row.payload).name, 500),
    expectedRevision: input.expectedRevision, expectedFolderId: input.expectedFolderId };
  if (decision === "ACCEPT_EXISTING") {
    await require("./database-write-contract-service").authorizeCreatorAccountWrite(db);
    const changed = await db.$queryRawUnsafe(`UPDATE "CreatorAccount" SET "customsVaultFolderId"=$3,"customsVaultRevision"="customsVaultRevision"+1,"updatedAt"=clock_timestamp()
      WHERE "id"=$1 AND "agencyId"=$2 AND "deletedAt" IS NULL AND "customsVaultRevision"=$4 AND "customsVaultFolderId" IS NOT DISTINCT FROM $5 RETURNING "id"`, creatorId, agencyId, nextFolderId, input.expectedRevision, input.expectedFolderId);
    if (changed.length !== 1) throw fail("CUSTOM_VAULT_DESTINATION_CONFLICT", "Custom destination changed before acceptance");
  }
  const fact = { commandId, decision, userId: input.userId || member?.userId || null, memberId: member?.id || null, deviceId: input.deviceId || null, decidedAt: now, replacementClientRequestId, outcome };
  const updated = { ...result, outcomeState: "UNRESOLVED_DO_NOT_RETRY", unresolvedClosedAt: result.unresolvedClosedAt || now,
    unresolvedCloseReason: "EXPLICIT_CANDIDATE_DECISION", vaultListDecision: fact,
    ...(decision === "ACCEPT_EXISTING" ? { vaultListManualAcceptance: { commandId, folderId: candidate.folderId, candidate, userId: fact.userId, memberId: fact.memberId, acceptedAt: now, destinationRevision: revision } } : {}) };
  await db.$queryRawUnsafe(`UPDATE "AutomationDelivery" SET "status"='FAILED',"failureCode"='outcome_unresolved_do_not_retry',"failureCategory"='TERMINAL',
    "result"=$2::jsonb,"finishedAt"=COALESCE("finishedAt",clock_timestamp()),"claimUntil"=NULL,"leaseTokenHash"=NULL,
    "lastCheckedAt"=clock_timestamp(),"updatedAt"=clock_timestamp() WHERE "id"=$1 RETURNING "id"`, row.id, JSON.stringify(updated));
  if (decision === "ACCEPT_EXISTING" && nextFolderId === (creator.customsVaultFolderId || null))
    await wakeCustomVaultCreationDependents({ db, agencyId, creatorId });
  return outcome;
}
async function wakeCustomVaultCreationDependents({ db, agencyId, creatorId }) {
  // One coalescing durable wake, no synchronous enumeration of blocked work.
  await db.$queryRawUnsafe('SELECT "phase2_bump_dependency"($1,$2,$3) AS revision', agencyId, "CREATOR_BINDING", creatorId);
}
async function listCurrentCustomVaultCreationBlocks({ db, agencyId, creatorIds }) {
  if (!creatorIds?.length) return [];
  const rows = await db.$queryRawUnsafe(`SELECT DISTINCT ON (d."creatorId") d.* FROM "AutomationDelivery" d
    JOIN "CreatorAccount" c ON c."id"=d."creatorId" AND c."agencyId"=d."agencyId"
    WHERE d."agencyId"=$1 AND d."creatorId"=ANY($2::text[]) AND c."deletedAt" IS NULL AND d."actionType"='VAULT_CREATE_LIST'
      AND d."payload"#>>'{customDestination,expectedRevision}'=c."customsVaultRevision"::text
      AND COALESCE(d."payload"#>>'{customDestination,expectedFolderId}','')=COALESCE(c."customsVaultFolderId",'')
    ORDER BY d."creatorId",d."createdAt" DESC,d."id" DESC`, agencyId, creatorIds);
  return rows.filter(needsDecision).map((row) => ({ creatorId: row.creatorId, writeId: row.id, reason: REASON }));
}
module.exports = { wakeCustomVaultCreationDependents, listCurrentCustomVaultCreationBlocks, REASON, vaultListCandidates, mergeVaultListCandidates, needsDecision, currentLinkedWrite,
  getVaultListResolution, listUnverifiedCustomVaultDestinations, assertCustomVaultCreationResolved,
  assertCustomVaultReserveContext, assertOrdinaryDestinationSelection, resolveCustomVaultCandidate };
