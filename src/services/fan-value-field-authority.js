"use strict";

const { trustedCollectionTimestamp, CAMPAIGN_FAN_VALUE_FRESHNESS_MS } = require("./analytics-freshness-policy");
const { authorityTimeSql } = require("./fan-subscription-decision");

const TOTAL = "platformReportedTotalSpendCents";
const VALUE_FIELDS = Object.freeze([TOTAL, "messagesSpentCents", "subscriptionsSpentCents", "tipsSpentCents", "postsSpentCents", "streamsSpentCents"]);

function fieldAuthority(version) {
  if (typeof version !== "string") return null;
  const [at, priority, source, digest] = version.split("|");
  const observedAt = new Date(at);
  if (!digest || !source || !/^\d+$/.test(priority) || !Number.isFinite(+observedAt)
      || observedAt.toISOString() !== at || at < "1971-") return null;
  return { authorityVersion: version, observedAt: at, source, priority: Number(priority) };
}

function valueFieldAuthority(value) {
  return Object.fromEntries([...VALUE_FIELDS, "availability", "lastActivityAt"].map(field => [field, fieldAuthority(value?.[`${field}AuthorityVersion`])]));
}

function hasConflict(issues, field) {
  const state = issues?.state ?? issues;
  return state?.[field]?.active === true && state[field].code === "CONFLICT";
}

// A monetary requirement is discharged by a reported total or an explicit
// unavailability observation. Row activity and component clocks are irrelevant.
function confirmedValueAt(value, issues) {
  if (hasConflict(issues, TOTAL)) return null;
  const field = value?.availability === "UNAVAILABLE" ? "availability"
    : value?.availability === "AVAILABLE" && (value[TOTAL] ?? value.totalNetCents) != null ? TOTAL : null;
  const version = field && fieldAuthority(value[field + "AuthorityVersion"]);
  return version ? new Date(version.observedAt) : null;
}

// Both aliases are fixed by internal queries. authorityTimeSql checks the
// calendar (including leap days) before casting any legacy version to SQL time.
function confirmedValueTimeSql(v = "v", fan = "f") {
  const valid = field => `CASE WHEN ${v}."${field}AuthorityVersion" ~ '^[^|]+[|][0-9]+[|][^|]+[|][^|]+'
    THEN ${authorityTimeSql(v, field)} AT TIME ZONE 'UTC' END`;
  return `(CASE WHEN EXISTS (SELECT 1 FROM "FanFieldDiagnostics" issue WHERE issue."fanId"=${fan}."id"
      AND issue."state"->'${TOTAL}' @> '{"active":true,"code":"CONFLICT"}'::jsonb) THEN NULL
    WHEN ${v}."availability"='AVAILABLE' AND ${v}."totalNetCents" IS NOT NULL THEN ${valid(TOTAL)}
    WHEN ${v}."availability"='UNAVAILABLE' THEN ${valid("availability")} END)`;
}

function valueFieldState(value, now, freshnessMs = CAMPAIGN_FAN_VALUE_FRESHNESS_MS, issues) {
  const authority = valueFieldAuthority(value);
  const fields = Object.fromEntries(VALUE_FIELDS.map(field => {
    const observed = trustedCollectionTimestamp(authority[field]?.observedAt, now);
    // A stored legacy amount is displayable with unknown age. A timestamp
    // from the future cannot establish a currently known amount.
    const known = value?.[field] != null && (!authority[field] || Boolean(observed));
    const eligible = known && observed && !hasConflict(issues, field) && (field !== TOTAL || value?.availability === "AVAILABLE");
    const fresh = Boolean(eligible && +observed + freshnessMs > +now);
    return [field, { known, confirmed: Boolean(eligible), fresh, observedAt: observed?.toISOString() || null,
      expiresAt: eligible ? new Date(+observed + freshnessMs).toISOString() : null }];
  }));
  return { authority, fields,
    known: value?.availability === "AVAILABLE" && fields[TOTAL].known,
    available: value?.availability === "AVAILABLE" && fields[TOTAL].fresh };
}

module.exports = { VALUE_FIELDS, TOTAL, fieldAuthority, valueFieldAuthority, valueFieldState, confirmedValueAt, confirmedValueTimeSql, hasConflict };
