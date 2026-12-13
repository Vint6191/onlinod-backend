"use strict";

// A completed provider traversal and an accepted publication are distinct.
// The broker owns the final descriptor, a separate publication retry budget
// and the validation mark. Never trust a validation mark from an HTTP body.
const { isTransientDatabaseError } = require("./db-retry-policy");
const { domainWorkFailureOutcome } = require("./domain-work-failure-policy");
const MAX_ATTEMPTS = 5;
const VALIDATION_VERSION = 1;
const ANALYTICS_KEYS = new Set(["fetch_earnings", "fetch_campaigns", "financial_transactions_scan"]);
const matches = job => ANALYTICS_KEYS.has(job?.jobKey);
const pendingProgress = (progress, message = "Verifying analytics before publication") =>
  ({ ...progress, percent: 99, message });

function failureCode(error) {
  if (isTransientDatabaseError(error)) return "DATABASE_TEMPORARILY_UNAVAILABLE";
  const code = String(error?.code || "");
  return /^[A-Z][A-Z0-9_]{0,95}$/.test(code) ? code : "ANALYTICS_PUBLICATION_ERROR";
}
function failurePolicy(error, attempts, now) {
  const policy = domainWorkFailureOutcome({ error, consecutiveFailures: attempts, workClass: "ANALYTICS_PUBLICATION" });
  const permanent = error?.retryable !== true && [400, 413, 422].includes(Number(error?.status));
  const terminal = permanent || attempts >= MAX_ATTEMPTS || policy.state === "RECONCILE_REQUIRED";
  return {
    code: terminal ? "JOB_PUBLICATION_FAILED" : "JOB_PUBLICATION_DEFERRED",
    attempts, reason: failureCode(error),
    retryAt: terminal ? null : new Date(+now + 60_000 * 2 ** (attempts - 1)),
  };
}

// Exactly the same validator is used on /progress, /renew, /complete and
// adoption of pre-upgrade descriptors. No ledger proof is inferred here.
async function validate(db, job, payload) {
  const publication = require("./analytics-publication-service");
  await publication.validatePublicationInput(db, job, payload);
}

function descriptor(result, progress) {
  return { driverPhase: "complete", validationVersion: VALIDATION_VERSION,
    result, progress: pendingProgress(progress) };
}

function diagnostic(job, result, decision, now) {
  const { code, reason, attempts, retryAt } = decision;
  const item = { code, reason, attempts, leaseRevision: job.leaseRevision,
    payloadHash: require("./analytics-publication-service").payloadHash(result),
    at: now.toISOString(), retryAt: retryAt?.toISOString() || null };
  for (const name of ["scannerRejected", "dailyBatchCount", "dailyCount", "campaignBatchCount", "campaignCount", "claimerBatchCount"]) {
    if (Number.isSafeInteger(result?.[name])) item[name] = result[name];
  }
  return item;
}

function previousFailures(job, payload) {
  const info = job.result?.publicationFailure;
  return info?.code === "JOB_PUBLICATION_DEFERRED" && Number.isSafeInteger(info.attempts)
    && info.attempts > 0 && info.payloadHash === require("./analytics-publication-service").payloadHash(payload)
    ? info.attempts : 0;
}

// Requires the locked job row. Return a value and turn it into an HTTP error
// only AFTER the transaction commits. A late worker cannot close a new lease.
async function persist(db, job, payload, now, decision, { valid = false } = {}) {
  const { retryAt, code, reason } = decision;
  const message = code + ": " + reason;
  const publicationFailure = diagnostic(job, payload, decision, now);
  const data = {
    status: retryAt ? "SCHEDULED" : "FAILED",
    nextRunAt: retryAt || job.nextRunAt, completedAt: retryAt ? null : now,
    continuation: retryAt ? descriptor(payload, job.progress) : null,
    progress: pendingProgress(job.progress, message), lastProgressAt: now, lastError: message,
    result: { publicationFailure, ...(valid && !retryAt ? { acceptedResult: payload } : {}) },
    leaseUntil: null, claimedByDeviceId: null, leaseTokenHash: null, claimedAt: null, workId: null,
  };
  const changed = await db.jobInstance.updateMany({
    where: { id: job.id, agencyId: job.agencyId, creatorId: job.creatorId, jobKey: job.jobKey,
      status: job.status, leaseRevision: job.leaseRevision },
    data,
  });
  if (changed.count !== 1) throw Object.assign(new Error("Publication lease changed"), { code: "JOB_LEASE_STALE", status: 409 });
  await db.fanObservationReadLease.deleteMany({ where: { jobId: job.id, leaseRevision: job.leaseRevision } });
  if (!retryAt) await require("./job-result-service").recordJobFailure({ db, job, error: message, terminal: true });
  return { publicationDecision: { code, message, retryAt } };
}

function reject(db, job, result, now, error) {
  return persist(db, job, result, now, {
    code: "JOB_COMPLETION_INVALID", reason: failureCode(error), attempts: 1, retryAt: null,
  });
}

async function check(db, job, result, now) {
  try { await validate(db, job, result); }
  catch (error) {
    if (error?.completionInvalid !== true) throw error;
    return reject(db, job, result, now, error);
  }
  return null;
}

async function handoffFailure(db, job, result, now, error) {
  const attempts = previousFailures(job, result) + 1;
  return persist(db, job, result, now, failurePolicy(error, attempts, now), { valid: true });
}

module.exports = { matches, descriptor, pendingProgress, previousFailures, diagnostic, failurePolicy,
  check, reject, handoffFailure, VALIDATION_VERSION };
