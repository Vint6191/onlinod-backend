"use strict";

// Snapshot evidence can delimit a readback, never prove an external send.
// It consists solely of ordered provider IDs and their source times.
const relayKind = (kind) => kind === "VAULT_RELAY_SEND" || kind === "CUSTOM_RELAY_SEND";
const id = (value) => typeof value === "string" && /^[1-9]\d{0,39}$/.test(value);
const readbackKeys = [
  "relayReadbackCovered",
  "relayReadbackProof",
  "relayReconcileReason",
  "relayReadbackError",
  "relayCandidateCount",
  "relayUncertainCandidateCount",
  "relayApproximateMatchIsNotProof",
  "negativeObservationIsNotProof",
];

function validPage(page, limit) {
  if (
    !Array.isArray(page?.rows) ||
    page.rows.length > limit ||
    !(page.hasMore === null || typeof page.hasMore === "boolean") ||
    (!page.rows.length && page.hasMore !== false)
  )
    return false;
  const ids = new Set();
  let previous = 253402300799999;
  for (const pair of page.rows) {
    if (
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      !id(pair[0]) ||
      ids.has(pair[0]) ||
      !Number.isSafeInteger(pair[1]) ||
      pair[1] <= 0 ||
      pair[1] > previous
    )
      return false;
    ids.add(pair[0]);
    previous = pair[1];
  }
  return true;
}

function preflight(delivery, proof, leaseRevision) {
  if (
    proof?.version !== 1 ||
    proof.writeId !== delivery.id ||
    proof.limit !== 40 ||
    !Number.isSafeInteger(proof.leaseRevision) ||
    proof.leaseRevision < 1 ||
    proof.leaseRevision !== leaseRevision ||
    !id(proof.recipientId) ||
    !id(proof.creatorRemoteId) ||
    typeof proof.observedAt !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(proof.observedAt) ||
    !Number.isFinite(Date.parse(proof.observedAt)) ||
    new Date(proof.observedAt).toISOString() !== proof.observedAt.replace(/(\d\d:\d\d:\d\d)Z$/, "$1.000Z") ||
    !validPage(proof.page, 40) ||
    proof.anchorMessageId !== (proof.page.rows[0]?.[0] ?? null) ||
    proof.preflightEmpty !== (proof.page.rows.length === 0)
  )
    return null;
  // A Custom job may bind a username. Compare all numeric recipient bindings,
  // including the exact dialog on an ordinary Vault upload.
  const recipient = delivery.payload?.recipient;
  if (
    [delivery.dialogId, delivery.payload?.recipientId, id(recipient) ? recipient : null].some(
      (expected) => expected != null && String(expected) !== proof.recipientId
    )
  )
    return null;
  const { version, writeId, recipientId, creatorRemoteId, observedAt, limit, preflightEmpty, anchorMessageId, page } =
    proof;
  return {
    version,
    writeId,
    leaseRevision,
    recipientId,
    creatorRemoteId,
    observedAt,
    limit,
    preflightEmpty,
    anchorMessageId,
    page: { hasMore: page.hasMore, rows: page.rows },
  };
}

function withoutReadback(result) {
  const next = { ...result };
  for (const key of readbackKeys) delete next[key];
  return next;
}

// Never merge a partial observation into old positive coverage. The current
// reconciliation lease can differ from the original physical commit lease.
function replaceReadback(delivery, source) {
  const next = withoutReadback(delivery.result);
  const prior = preflight(delivery, next.relayPreflight, next.writeCommitLeaseRevision);
  const evidence = source.relayReadbackProof;
  const incomplete = (reason) => ({
    ...next,
    relayReadbackCovered: false,
    relayReconcileReason: reason,
    ...(typeof source.relayReadbackError === "string"
      ? { relayReadbackError: source.relayReadbackError.slice(0, 120) }
      : {}),
  });
  if (!prior) return incomplete("PREWRITE_EVIDENCE_MISSING");
  if (
    source.relayReadbackCovered !== true ||
    source.relayReadbackError != null ||
    source.relayReconcileReason != null
  ) {
    return incomplete(
      [
        "READ_FAILED",
        "READBACK_PAGE_INVALID",
        "END_UNCONFIRMED",
        "ANCHOR_NOT_FOUND",
        "PREWRITE_EVIDENCE_MISSING",
      ].includes(source.relayReconcileReason)
        ? source.relayReconcileReason
        : source.relayReadbackError
          ? "READ_FAILED"
          : "READBACK_PAGE_INVALID"
    );
  }
  if (
    evidence?.version !== 1 ||
    evidence.writeId !== delivery.id ||
    evidence.writeCommitRevision !== delivery.writeCommitRevision ||
    evidence.recipientId !== prior.recipientId ||
    !validPage(evidence.page, 60)
  )
    return incomplete("READBACK_PAGE_INVALID");
  const { rows, hasMore } = evidence.page;
  let fresh = rows.length;
  if (prior.preflightEmpty) {
    if (hasMore !== false) return incomplete("END_UNCONFIRMED");
  } else {
    fresh = rows.findIndex(([key, at]) => key === prior.anchorMessageId && at === prior.page.rows[0][1]);
    if (fresh < 0) return incomplete("ANCHOR_NOT_FOUND");
  }
  const found = source.relayCandidateCount,
    uncertain = source.relayUncertainCandidateCount;
  if (![found, uncertain].every((n) => Number.isSafeInteger(n) && n >= 0) || found + uncertain > fresh)
    return incomplete("READBACK_PAGE_INVALID");
  return {
    ...next,
    relayReadbackCovered: true,
    relayReadbackProof: {
      version: 1,
      writeId: delivery.id,
      writeCommitRevision: delivery.writeCommitRevision,
      recipientId: prior.recipientId,
      page: { rows, hasMore },
    },
    relayCandidateCount: found,
    relayUncertainCandidateCount: uncertain,
    relayApproximateMatchIsNotProof: found === 1 && uncertain === 0,
    negativeObservationIsNotProof: found === 0 && uncertain === 0,
  };
}

function visibleResult(delivery) {
  const result = delivery.result || {};
  return readbackKeys.some((key) => Object.hasOwn(result, key)) ? replaceReadback(delivery, result) : result;
}

module.exports = { relayKind, preflight, withoutReadback, replaceReadback, visibleResult };
