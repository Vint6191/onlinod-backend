"use strict";
const { z } = require("zod");
const { hashCanonicalJson } = require("./realtime-receipt-hash");

const READBACK_VERSION = 2;
const id = z.string().min(1).max(240);
const evidenceSchema = z.object({
  version: z.literal(READBACK_VERSION),
  creatorId: id, folderId: id, mediaId: id, revision: z.number().int().nonnegative(),
  kind: z.enum(["FOUND", "COMPLETE"]), foundId: id.nullable(),
  pages: z.number().int().min(1).max(2500),
  rows: z.number().int().min(0).max(100000),
  pageSizes: z.array(z.number().int().min(0).max(40)).min(1).max(2500),
  startOffset: z.literal(0), endOffset: z.number().int().min(0).max(100000),
  droppedCount: z.literal(0), terminalConfirmed: z.boolean(),
}).strict();

// The latest nonce is single-pair, single-revision and tied to the actor
// that started the read. A V1 (unbound) nonce cannot close a V2 conflict.
function readbackBinding(i, nonce) {
  return hashCanonicalJson({
    version: READBACK_VERSION, nonce, agencyId: i.agencyId, creatorId: i.creatorId,
    intentId: i.intentId, folderId: i.folderId, mediaId: i.mediaId, revision: i.revision,
    userId: i.userId, deviceId: i.deviceId,
  });
}

function validEvidence(i) {
  const parsed = evidenceSchema.safeParse(i.evidence);
  if (!parsed.success) return false;
  const e = parsed.data;
  if (e.creatorId !== i.creatorId || e.folderId !== i.folderId || e.mediaId !== i.mediaId
      || e.revision !== i.revision || e.pages !== e.pageSizes.length || e.rows !== e.endOffset
      || e.pageSizes.some((size, index) => !size && index < e.pages - 1)
      || e.pageSizes.reduce((total, size) => total + size, 0) !== e.rows) return false;
  // A positive proof may stop at the matching page. Absence requires an
  // explicit terminal marker, including for a genuinely empty first page.
  return i.present
    ? e.kind === "FOUND" && e.foundId === i.mediaId && e.pageSizes.at(-1) > 0
    : e.kind === "COMPLETE" && e.foundId === null && e.terminalConfirmed;
}
module.exports = { READBACK_VERSION, evidenceSchema, readbackBinding, validEvidence };
