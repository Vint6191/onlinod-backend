"use strict";

const { createHash } = require("node:crypto");

// A boolean open (or a provider observation clock) does not date a sale.
// Only an active canonical link can supply that instant in this protocol.
function purchaseTime(state) {
  if (!state?.proofActive || !state.purchasedAt) return null;
  const date = new Date(state.purchasedAt);
  return date.getTime() > 0 ? date.toISOString() : null;
}

// A change to the page encoding alone must not discard an already delivered
// R2 proof. Bind v4 to the exact v3 storage snapshot, not just a dialog id.
// Check the old manifest as well: changing a boundary, scope, generation or
// the underlying observation is never a format transition.
function formatSuccessor(latest, incoming, capturedAt) {
  if (!/^[a-f0-9]{64}$/.test(latest.localRevision) || latest.capturedAt !== capturedAt) return false;
  const v4 = createHash("sha256").update(JSON.stringify(["dialog-usage-v4", latest.localRevision])).digest("hex");
  return incoming.localRevision === v4 &&
    Object.keys(incoming).every(field => field === "localRevision" || field === "complete" ||
      incoming[field] === latest[field]) && (!latest.complete || incoming.complete);
}

// Dialogs supplies one resolved snapshot per immutable message. An epoch/revision
// orders these snapshots only within that archive. The desktop's wall clock is
// never a purchase version. Raw v2 facts remain readable during the upgrade.
const revision = (value) =>
  typeof value === "string" && /^(?:0|[1-9]\d{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n;
const extended = (fact) => fact?.observationRevision !== undefined;
const local = (epoch) => epoch?.startsWith("sqlite:");
const provider = (row) =>
  extended(row) ? row.providerOpened : row?.purchaseEvidence === "PROVIDER" && row.soldCount === 1 ? true : null;

function validObservation(fact, coverage) {
  if (
    fact.observationEpoch !== coverage.epoch ||
    !revision(fact.observationRevision) ||
    BigInt(fact.observationRevision) > BigInt(coverage.revision) ||
    (fact.priceCents !== null && (!Number.isSafeInteger(fact.priceCents) || fact.priceCents < 0)) ||
    ![null, true, false].includes(fact.providerOpened) ||
    (fact.purchaseConflict !== undefined && typeof fact.purchaseConflict !== "boolean")
  )
    return false;
  // Canonical is an informative flag. Only Core can supply an amount.
  const canonical = fact.purchaseEvidence === "CANONICAL";
  const sold = canonical || (fact.priceCents > 0 && fact.providerOpened === true);
  const free = !sold && fact.priceCents === 0;
  const closed = !sold && fact.priceCents > 0 && fact.providerOpened === false;
  const unknown = !sold && !free && !closed;
  if (fact.priceCents === null && fact.revenueCents !== null) return false;
  if (
    fact.revenueCents !== null &&
    (!Number.isSafeInteger(fact.revenueCents) ||
      fact.revenueCents < 0 ||
      fact.revenueCents > 2_000_000_000 ||
      (!fact.soldCount && fact.revenueCents !== 0))
  )
    return false;
  if (fact.purchaseEvidence === "PROVIDER" && fact.providerOpened !== true) return false;
  if (fact.purchaseConflict && !fact.soldCount && !fact.notOpenedCount && !fact.freeCount) return true;
  return (
    fact.soldCount === +sold &&
    fact.notOpenedCount === +closed &&
    fact.freeCount === +free &&
    (unknown || fact.priceCents === null || fact.providerOpened === null || fact.revenueCents !== null)
  );
}

function projectObservation(result, observed, state) {
  const active = state?.proofActive === true;
  const sold = active || (observed.priceCents > 0 && observed.providerOpened === true);
  result.soldCount = +sold;
  result.freeCount = +(!sold && observed.priceCents === 0);
  result.notOpenedCount = +(!sold && observed.priceCents > 0 && observed.providerOpened === false);
  result.uniqueBuyers = +sold;
  result.lastSoldAt = purchaseTime(state);
  // A real canonical NET can be known while the original offer price is not.
  if (observed.purchaseConflict || observed.priceCents === null || (!active && observed.providerOpened === null)) {
    result.revenueUnknownCount = 1;
  }
}

// Send time belongs to the immutable message, never to the payment.
// On conflicting clocks retain the later send for conservative window reads.
function mergeObservation(before, next, currentRun) {
  const result = { ...mergePurchaseObservation(before, next, currentRun), lastSoldAt: null };
  if (!before || (!before.sentAt && !next.sentAt)) return result;
  const sentAt = before.sentAt && (!next.sentAt || before.sentAt > next.sentAt) ? before.sentAt : next.sentAt;
  return { ...result, sentAt };
}

function mergePurchaseObservation(before, next, currentRun) {
  if (!before) return next;
  if (!extended(next)) {
    // The legacy protocol conflated absent flags with false/zero. A positive
    // provider event is the only independent evidence it can contribute.
    if (extended(before)) {
      if (before.providerOpened === null && provider(next) && before.priceCents !== 0)
        return {
          ...before,
          providerOpened: true,
          providerOpenedRevision: "0",
        };
      return before;
    }
    if (provider(before) || (before.soldCount && !provider(next))) return before;
    return next;
  }
  const known = extended(before),
    sameEpoch = known && next.observationEpoch === before.observationEpoch;
  // There is no total order across two local stores. An established server
  // archive outranks a local source; an old epoch cannot overwrite the current
  // one. Preserve contrary independent evidence until a comparable update.
  if (known && !sameEpoch && !currentRun) return before;
  const order = !known ? 1n : sameEpoch ? BigInt(next.observationRevision) - BigInt(before.observationRevision) : 1n; // currentManifest has verified the archive handover.
  const row = { ...(order > 0n ? next : before) };
  // Missing observations do not advance the field's version. For instance,
  // an explicit negative at rev 2 still wins against rev 1 after a price-only 3.
  let ambiguous = false;
  for (const name of ["priceCents", "providerOpened"]) {
    const value = (record) => (name === "providerOpened" ? provider(record) : (record[name] ?? null));
    const prior = value(before),
      incoming = value(next),
      stamp = name + "Revision";
    const priorRevision = before[stamp] || before.observationRevision;
    const delta = sameEpoch && priorRevision ? BigInt(next.observationRevision) - BigInt(priorRevision) : order;
    const replace = incoming !== null && (prior === null || delta > 0n);
    row[name] = replace ? incoming : prior;
    const selectedRevision = replace ? next.observationRevision : sameEpoch ? priorRevision : "0";
    if (selectedRevision !== row.observationRevision) row[stamp] = selectedRevision;
    else delete row[stamp];
    if (delta === 0n && prior !== null && incoming !== null && incoming !== prior) {
      if (name === "providerOpened") row[name] = true;
      ambiguous = true;
    }
  }
  if (ambiguous || (order === 0n && next.purchaseConflict)) row.purchaseConflict = true;

  return row;
}

function currentManifest(previous, source, forcedGeneration) {
  const latest = previous?.latest;
  const incoming = source.coverage;
  if (incoming.evidenceVersion !== 2) return !latest;
  const expected = previous?.expected;
  if (expected?.epoch === incoming.epoch) {
    if (revision(expected.revision) && BigInt(incoming.revision) < BigInt(expected.revision)) return false;
    if (
      expected.forceFull &&
      revision(expected.generation) &&
      incoming.generation !== null &&
      BigInt(incoming.generation) < BigInt(expected.generation)
    )
      return false;
  }
  if (!latest) return true;
  if (latest.epoch !== incoming.epoch) {
    if (local(incoming.epoch)) {
      // Local revisions cannot be compared between PCs. Only a newer,
      // server-planned full scan can hand this dialog to a new local archive.
      const prior = latest.generation ?? previous.fullCoverage?.generation;
      if (
        !local(latest.epoch) ||
        !incoming.complete ||
        incoming.boundary !== "end" ||
        incoming.generation === null ||
        (revision(prior) && BigInt(incoming.generation) <= BigInt(prior))
      )
        return false;
      if (expected?.generation === incoming.generation)
        return expected.forceFull === true && expected.epoch === incoming.epoch;
      if (revision(expected?.generation) && BigInt(expected.generation) > BigInt(incoming.generation)) return false;
      return forcedGeneration === incoming.generation;
    }
    if (local(latest.epoch)) return true;
    // An older expectation can survive an archive replacement until the
    // corresponding history job commits. It must never roll the epoch back.
    return source.capturedAt.toISOString() > latest.capturedAt;
  }
  if (
    revision(latest.generation) &&
    incoming.generation !== null &&
    BigInt(incoming.generation) < BigInt(latest.generation)
  )
    return false;
  if (BigInt(incoming.revision) !== BigInt(latest.revision)) return BigInt(incoming.revision) > BigInt(latest.revision);
  // Terminally unavailable histories prove delivery of their known rows
  // without claiming an exhaustive archive. Preserve that proof too.
  if (latest.localRevision === incoming.localRevision ||
    formatSuccessor(latest, incoming, source.capturedAt.toISOString()))
    return source.factPage.done || (!latest.complete && !latest.delivered);
  if (revision(latest.generation) && incoming.generation !== null && latest.generation !== incoming.generation)
    return BigInt(incoming.generation) > BigInt(latest.generation);
  // Local hashes and desktop dates have no order across runs. The Dialogs
  // provider, by contrast, supplies the database's thread.updated_at.
  return !local(incoming.epoch) && source.capturedAt.toISOString() > latest.capturedAt;
}

module.exports = {
  purchaseTime,
  revision,
  extended,
  provider,
  validObservation,
  projectObservation,
  mergeObservation,
  currentManifest,
};
