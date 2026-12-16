"use strict";

const { createHash } = require("node:crypto");
const { lockDbAdvisoryXact } = require("./db-transaction-service");
const KEY = "vault_unsorted_scan";
const ACTIVE = ["SCHEDULED", "CLAIMED"];
const conflict = (message) => Object.assign(new Error(message), { code: "OPERATION_VERSION_CONFLICT", status: 409 });

function scope({ agencyId, creatorId }) {
  if (!agencyId || !creatorId) throw conflict("Vault catalog scope is missing");
  return { agencyId, creatorId };
}

// Lock the namespace even before the very first job or snapshot exists.
// Always take this lock BEFORE acquiring a JobInstance row lock. It expires
// with the root commit. No lock is held while a worker reads a provider.
async function lockCatalog(db, input) {
  const { agencyId, creatorId } = scope(input);
  await lockDbAdvisoryXact({ db, key: JSON.stringify(["vault-catalog-v1", agencyId, creatorId]) });
}

async function readOwner(db, input) {
  const { agencyId, creatorId } = scope(input);
  const [owner] = await db.$queryRawUnsafe(`
    SELECT "generation", "jobId", "decisionRevision"::text AS "decisionRevision", status, "decidedAt"
    FROM "VaultCatalogOwner" WHERE "agencyId"=$1 AND "creatorId"=$2`, agencyId, creatorId);
  return owner || null;
}

function publicIdentity({ generation, decisionRevision, jobId, status }) {
  return { generation, decisionRevision, jobId, status };
}

// Legacy snapshots have no decision counter. An unambiguous job can be
// identified by its immutable id. Never pick a winner by priority, device
// time or error text. Retain conflicting data for inspection.
function legacyIdentity(snapshot, active) {
  const scan = snapshot?.payload?.scan || {};
  const state = scan.status === "QUEUED" || scan.status === "RUNNING" ? "ACTIVE" : scan.status || "IDLE";
  const id = scan.jobId || active[0]?.id || null;
  const ambiguous = active.length > 1 || (!id && ["ACTIVE", "PAUSED"].includes(state)) ||
    (active.length === 1 && (active[0].params?.catalogGeneration ||
      (scan.jobId && scan.jobId !== active[0].id) || !["IDLE", "ACTIVE"].includes(state)));
  if (ambiguous) {
    const generation = createHash("sha256").update(JSON.stringify([scan.jobId, state, active.map(j=>j.id).sort()])).digest("hex");
    return { generation, decisionRevision: "0", jobId: null, status: "AMBIGUOUS" };
  }
  return { generation: id ? "legacy:" + id : null, decisionRevision: "0", jobId: id,
    status: active.length ? "ACTIVE" : state };
}

async function catalogIdentity(db, input) {
  const key = scope(input);
  const owner = await readOwner(db, key);
  if (owner) return publicIdentity(owner);
  const snapshot = await db.vaultUnsortedSnapshot.findUnique({
    where: { agencyId_creatorId: key }, select: { payload: true },
  });
  const active = await db.jobInstance.findMany({
    where: { ...key, jobKey: KEY, status: { in: ACTIVE } },
    select: { id: true, params: true }, orderBy: { id: "asc" },
  });
  return legacyIdentity(snapshot, active);
}

function sameGeneration(owner, job) {
  return owner.jobId === job.id && owner.generation === (job.params?.catalogGeneration || "legacy:" + job.id);
}

async function ownsCatalog(db, job) {
  if (job.jobKey !== KEY) return true;
  const identity = await catalogIdentity(db, job);
  return identity.status === "ACTIVE" && sameGeneration(identity, job);
}

// CAS remains an invariant even though the root has the catalog lock.
// Tombstones are retained on Cancel and on terminal outcomes so a deferred
// daily decision cannot become valid again by crossing an interval boundary.
async function writeDecision(db, input, previous, { status, generation, jobId }) {
  const { agencyId, creatorId } = scope(input);
  const count = previous.decisionRevision === "0"
    ? await db.$executeRawUnsafe(`
      INSERT INTO "VaultCatalogOwner" ("agencyId","creatorId","generation","jobId","status")
      VALUES ($1,$2,$3,$4,$5) ON CONFLICT ("agencyId","creatorId") DO NOTHING`,
      agencyId, creatorId, generation, jobId, status)
    : await db.$executeRawUnsafe(`
      UPDATE "VaultCatalogOwner" SET "generation"=$3,"jobId"=$4,"status"=$5,
        "decisionRevision"="decisionRevision"+1,"decidedAt"=clock_timestamp() AT TIME ZONE 'UTC'
      WHERE "agencyId"=$1 AND "creatorId"=$2 AND "decisionRevision"=$6::bigint
        AND "generation"=$7 AND "jobId"=$8 AND "status"=$9`,
      agencyId, creatorId, generation, jobId, status, previous.decisionRevision,
      previous.generation, previous.jobId, previous.status);
  if (count !== 1) throw conflict("Vault catalog decision changed");
}

module.exports = { lockCatalog, catalogIdentity, readOwner, ownsCatalog, sameGeneration, writeDecision, legacyIdentity, conflict };

// Historical proof is kept across an unsuccessful refresh for diagnostics
// and daily planning. Only currentProof may be used for negative answers.
function catalogProof(snapshot) {
  const p = (snapshot?.payload ?? snapshot)?.catalogProof;
  return p?.version === 2 && p.sourceKind === "MESSAGES" &&
    [p.generation, p.jobId, p.messagesFolderId].every(s => typeof s === "string" && s.trim() && s.length <= 240) &&
    Number.isSafeInteger(p.count) && p.count >= 0 &&
    typeof p.verifiedAt === "string" && Date.parse(p.verifiedAt) > 0 ? p : null;
}
function currentProof(snapshot) {
  const payload = snapshot?.payload ?? snapshot;
  const proof = catalogProof(payload);
  return proof && payload.scan?.catalogVerified === true && payload.scan.status === "COMPLETED" &&
    payload.messagesFolderId === proof.messagesFolderId && payload.lastFullScanAt === proof.verifiedAt ? proof : null;
}
module.exports.catalogProof = catalogProof;
module.exports.currentProof = currentProof;
