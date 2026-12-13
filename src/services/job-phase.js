"use strict";

// No clock reads and no writes here. Callers supply the database moment for
// the whole observation. Storage status remains authoritative for CAS.
function instant(value) {
  if (!(value instanceof Date) && typeof value !== "string" && typeof value !== "number") return null;
  const date = new Date(value);
  return Number.isFinite(+date) ? date : null;
}

function acceptedResult(job) {
  let cursor = job?.continuation;
  // As with lease recovery, recognize legacy wrapped driver checkpoints.
  for (let depth = 0; depth < 10000 && cursor?.driverPhase === "execute"; depth++)
    cursor = cursor.jobContinuation;
  return cursor?.driverPhase === "complete";
}

function cancellationReason(job) {
  switch (job.lastError || job.error) {
    case "superseded_by_existing_notification_history": return "already_processed";
    case "superseded_by_event_driven_policy":
    case "VAULT_CATALOG_SUPERSEDED": return "superseded";
    default: return "cancelled";
  }
}

function deriveJobPhase(job, now) {
  const rawStatus = job ? String(job.status || "UNKNOWN").toUpperCase() : "IDLE";
  const clock = instant(now), lease = instant(job?.leaseUntil), next = instant(job?.nextRunAt);
  const leaseExpired = rawStatus === "CLAIMED" && !(lease && clock && lease > clock);
  const complete = acceptedResult(job);
  const future = !!(next && clock && next > clock);
  const phase = (status, reason = null, retryAt = null) => ({
    rawStatus, status, reason, retryAt,
    active: status === "RUNNING" || status === "PUBLISHING",
    leaseExpired, leaseUntil: rawStatus === "CLAIMED" && lease ? lease.toISOString() : null,
  });
  switch (rawStatus) {
    case "CLAIMED":
      if (leaseExpired) return phase("WAITING", complete ? "completion_pending" : "lease_expired");
      return complete ? phase("PUBLISHING", "completion_pending") : phase("RUNNING");
    case "PUBLISHING": return phase("PUBLISHING", "publication_pending");
    case "SCHEDULED":
      if (complete || future) return phase("WAITING", complete ? "completion_pending" : "scheduled_wait", future ? next.toISOString() : null);
      return phase("QUEUED");
    case "CANCELED":
    case "CANCELLED": return phase("CANCELLED", cancellationReason(job));
    case "PAUSED": return phase("PAUSED", "paused_by_operator");
    case "IDLE": case "PARTIAL": case "DONE": case "FAILED": case "UNAVAILABLE":
      return phase(rawStatus);
    default: return phase("UNKNOWN", "status_unavailable");
  }
}

function collectorStartDecision(job, now, requestedAction = null) {
  const view = deriveJobPhase(job, now);
  const action = view.status === "RUNNING" ? "already_running"
    : view.status === "PUBLISHING" ? "publishing"
    : view.leaseExpired ? "awaiting_recovery"
    : view.status === "WAITING" ? "waiting"
    : view.status === "QUEUED" ? requestedAction || "already_queued"
    : view.status === "PAUSED" ? "already_paused" : "unchanged";
  return { job, jobId: job?.id || null, action, ...view };
}

module.exports = { deriveJobPhase, collectorStartDecision };
