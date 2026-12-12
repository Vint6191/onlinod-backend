"use strict";

// The event is the common authority for fast-path, scheduler, album and operator
// writes. The queue's revision and updatedAt are not a decision generation.
function decisionRevision(row) {
  return row.decisionRevision ?? 0;
}

function decisionGuard(row) {
  return {
    decisionRevision: { equals: decisionRevision(row) },
    manualDecision: { equals: row.manualDecision ?? null },
  };
}

function manualSkip(row) {
  // Also preserve decisions made by versions without manualDecision.
  return row.manualDecision === "SKIP" || String(row.projectionReason || "").startsWith("MANUAL_SKIP:");
}

function automaticProjectionAllowed(row) {
  if (row.submissionId || manualSkip(row)) return false;
  if (!["PENDING", "FAILED_RETRYABLE"].includes(row.projectionState ?? "PENDING")) return false;
  if (row.manualDecision) return row.manualDecision === "RETRY_AFTER_REPAIR";
  return row.resolutionAuthority !== "MANUAL_REVIEW_OVERRIDE" && row.resolutionAuthority !== "MANUAL_HISTORICAL_IMPORT";
}

function appliedAutomatically(row) {
  return !manualSkip(row) && row.manualDecision !== "ASSIGN_TO_CONTENT_ORDER"
    && row.resolutionAuthority !== "MANUAL_REVIEW_OVERRIDE"
    && row.resolutionAuthority !== "MANUAL_HISTORICAL_IMPORT"
    && row.intakeAuthority !== "MANUAL_HISTORICAL_OBSERVATION";
}

module.exports = { decisionRevision, decisionGuard, manualSkip, automaticProjectionAllowed, appliedAutomatically };
