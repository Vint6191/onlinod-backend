"use strict";

// The real Custom submission timer catches a failed discovery pass and retries.
// A failed post-claim yield can retain its original three-minute DomainWork
// lease. This proof keeps one fixed real-clock budget for that lease, the
// original recovery window, and one normal Desktop pump interval.
const CUSTOM_UPLOAD_RECOVERY_TIMEOUT_MS = 110_000 + 180_000 + 30_000;
const MAX_CUSTOM_UPLOAD_CONTENTION_RETRIES = 3;
const POSTGRES_BUSY_DIAGNOSTIC_PREFIX =
  'ConnectorError(ConnectorError { user_facing_error: None, kind: QueryError(PostgresError { code: "55P03", message: "PHASE2_CREATOR_LIFECYCLE_BUSY ';

function isCustomUploadDiscoveryContention(error) {
  if (error?.code !== "CUSTOM_SUBMISSION_UPLOAD_WORK_FAILED" || error?.status !== 500) return false;
  const lines = String(error.message || "").split(/\r?\n/);
  const diagnosticHeader = lines.indexOf("Error occurred during query execution:");
  // Read the actual ConnectorError diagnostic, not matching words echoed in
  // Prisma invocation arguments or another SQLSTATE's explanatory message.
  return diagnosticHeader >= 0
    && String(lines[diagnosticHeader + 1] || "").startsWith(POSTGRES_BUSY_DIAGNOSTIC_PREFIX);
}

async function runCustomUploadRecoveryPass({ runPass, transientEvents, startedAt }) {
  try {
    return await runPass();
  } catch (error) {
    if (!isCustomUploadDiscoveryContention(error)) throw error;
    const retryAllowed = transientEvents.length < MAX_CUSTOM_UPLOAD_CONTENTION_RETRIES;
    transientEvents.push({
      elapsedMs: Math.max(0, Date.now() - startedAt),
      code: error.code,
      status: error.status,
      sqlState: "55P03",
      marker: "PHASE2_CREATOR_LIFECYCLE_BUSY",
      retryAllowed,
    });
    if (!retryAllowed) throw error;
    // No nested retry or clock adjustment: the caller's existing bounded loop
    // performs its next pass and still requires canonical review convergence.
    return null;
  }
}

module.exports = {
  CUSTOM_UPLOAD_RECOVERY_TIMEOUT_MS,
  MAX_CUSTOM_UPLOAD_CONTENTION_RETRIES,
  isCustomUploadDiscoveryContention,
  runCustomUploadRecoveryPass,
};
