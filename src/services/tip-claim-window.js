"use strict";

const { dbAuthorityNow } = require("./db-time-authority-service");
const GRACE_PERIOD_MS = 48 * 60 * 60 * 1000;

function teamClaimsDataUnavailable(section, cause) {
  const error = new Error(`Team claims canonical data is unavailable (${section})`);
  error.code = "TEAM_CLAIMS_DATA_UNAVAILABLE";
  error.status = 503;
  error.section = section;
  if (cause) error.cause = cause;
  return error;
}

// One instant per read response, but a fresh transaction clock for each decision.
async function claimClock(db) {
  try {
    const at = await dbAuthorityNow({ db });
    if (!(at.getTime() > 0)) throw new Error("DB_TIME_AUTHORITY_INVALID");
    return at;
  } catch (cause) {
    throw teamClaimsDataUnavailable("tip_claim_clock", cause);
  }
}

function claimExpiryMs(start) {
  // Prisma returns dates. Never let JS's permissive parsing turn an absent or
  // invalid timestamp (e.g. a string zero) into evidence for a manual review.
  if (!(start instanceof Date) && typeof start !== "number" &&
      !(typeof start === "string" && /^\d{4}-\d{2}-\d{2}T/.test(start))) return null;
  const ms = new Date(start).getTime();
  return ms > 0 && Number.isFinite(new Date(ms + GRACE_PERIOD_MS).getTime()) ? ms + GRACE_PERIOD_MS : null;
}

function claimClosed(expiresAt, at) {
  return expiresAt == null || !(at instanceof Date && at.getTime() > 0 && at.getTime() < expiresAt);
}

module.exports = { GRACE_PERIOD_MS, teamClaimsDataUnavailable, claimClock, claimExpiryMs, claimClosed };
