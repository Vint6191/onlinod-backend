"use strict";

const { parseFanDate } = require("./fan-date");
const SUBSCRIPTION_FIELDS = Object.freeze(["fanSubscriptionActive", "fanSubscribesToCreator", "fanSubscriptionExpiresAt"]);
const CONFLICT_SOURCE = "SUBSCRIPTION_CONFLICT";
const free = /(^|[^a-z0-9])free($|[^a-z0-9])/;
const paid = /(^|[^a-z0-9])paid($|[^a-z0-9])/;
const expired = /(^|[^a-z0-9])expired($|[^a-z0-9])/;
function subscriptionBucket(value) {
  if (typeof value !== "string" || value.length > 100) return "unknown";
  const text = value.toLowerCase();
  if (expired.test(text)) return "expired";
  const isFree = free.test(text), isPaid = paid.test(text);
  return isFree === isPaid ? "unknown" : isPaid ? "paid" : "free";
}

function evidence(rel, field) {
  const auth = rel?.fieldAuthority?.[field];
  const version = auth?.authorityVersion ?? rel?.[field+"AuthorityVersion"];
  const parts = typeof version === "string" ? version.split("|") : [];
  return { at: version ? +parseFanDate(auth?.observedAt ?? parts[0]) : 0, conflict: parts[2] === CONFLICT_SOURCE };
}

// An edge can revoke active status but is not itself an active-status observation.
// A deadline takes effect no earlier than both its observation and its actual expiry.
// The source/priority suffix orders storage, never opposite evidence at the same instant.
function resolveSubscription(rel, now) {
  const status = evidence(rel, SUBSCRIPTION_FIELDS[0]);
  const edge = evidence(rel, SUBSCRIPTION_FIELDS[1]);
  const deadline = evidence(rel, SUBSCRIPTION_FIELDS[2]);
  const expiry = deadline.at && !deadline.conflict && parseFanDate(rel?.fanSubscriptionExpiresAt);
  const elapsed = expiry && expiry <= now ? Math.max(+expiry, deadline.at) : 0;
  const conflict = Math.max(...[status,edge,deadline].map(f => f.conflict ? f.at : 0));
  const active = rel?.fanSubscriptionActive === true ? status.at : 0;
  const positive = Math.max(active, rel?.fanSubscribesToCreator === true ? edge.at : 0);
  const negative = Math.max(elapsed, rel?.fanSubscriptionActive === false ? status.at : 0,
    rel?.fanSubscribesToCreator === false ? edge.at : 0);
  let state = "UNKNOWN";
  if ((conflict && conflict >= Math.max(active,negative)) || (positive && positive === negative)) state = "CONFLICT";
  else if (negative > positive) state = "EXPIRED";
  else if (active > negative) state = "ACTIVE";
  else if (negative && positive) state = "CONFLICT";
  let field = "fanSubscriptionActive";
  if (state === "EXPIRED" && !(status.at === negative && rel.fanSubscriptionActive === false)) {
    field = elapsed === negative ? "fanSubscriptionExpiresAt" : "fanSubscribesToCreator";
  }
  return { state, active: state === "ACTIVE" ? true : state === "EXPIRED" ? false : null,
    field, validUntil: expiry && expiry > now ? expiry : null };
}

// All fragments use internal aliases/expressions. Authority timestamps are UTC ISO
// strings written by authorityVersion. Reject malformed legacy provenance before casting.
function authorityTimeSql(alias, field) {
  const at = `split_part(${alias}."${field}AuthorityVersion",'|',1)`;
  // Nested CASE keeps casts out of the invalid-input branch on PostgreSQL
  // versions before pg_input_is_valid. Validate day and leap year separately.
  return `(CASE WHEN ${at} ~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9][.][0-9]{3}Z$'
    AND ${at} >= '1971-' THEN CASE WHEN substr(${at},9,2)::int <=
      extract(day FROM make_date(substr(${at},1,4)::int,substr(${at},6,2)::int,1) + interval '1 month - 1 day')
      THEN ${at}::timestamptz END END)`;
}

function tariffSql(alias = "r") {
  const type = `lower(${alias}."fanSubscriptionType")`;
  return `(CASE WHEN ${authorityTimeSql(alias,"fanSubscriptionType")} IS NULL
    OR length(${type}) > 100 OR ${type} ~ '${expired.source}' THEN 'unknown'
    WHEN ${type} ~ '${free.source}' AND ${type} !~ '${paid.source}' THEN 'free'
    WHEN ${type} ~ '${paid.source}' AND ${type} !~ '${free.source}' THEN 'paid'
    ELSE 'unknown' END)`;
}

function subscriptionSql(alias = "r", nowSql = "statement_timestamp()") {
  const [a,b,d] = SUBSCRIPTION_FIELDS;
  const conflict = SUBSCRIPTION_FIELDS.map((field,i) =>
    `CASE WHEN split_part(${alias}."${field}AuthorityVersion",'|',3) = '${CONFLICT_SOURCE}' THEN ${["sa","ea","da"][i]} END`).join(",");
  return `(SELECT CASE
      WHEN clash IS NOT NULL AND clash >= GREATEST(act,neg,'-infinity'::timestamptz) THEN 'CONFLICT'
      WHEN pos = neg THEN 'CONFLICT'
      WHEN neg > COALESCE(pos,'-infinity'::timestamptz) THEN 'EXPIRED'
      WHEN act > COALESCE(neg,'-infinity'::timestamptz) THEN 'ACTIVE'
      WHEN neg IS NOT NULL AND pos IS NOT NULL THEN 'CONFLICT' ELSE 'UNKNOWN' END
    FROM (SELECT ${authorityTimeSql(alias,a)} sa, ${authorityTimeSql(alias,b)} ea,
      ${authorityTimeSql(alias,d)} da, (${alias}."${d}" AT TIME ZONE 'UTC') expiry OFFSET 0) v
    CROSS JOIN LATERAL (SELECT CASE WHEN ${alias}."${a}" IS TRUE THEN sa END act,
      greatest(CASE WHEN ${alias}."${a}" IS TRUE THEN sa END, CASE WHEN ${alias}."${b}" IS TRUE THEN ea END) pos,
      greatest(CASE WHEN ${alias}."${a}" IS FALSE THEN sa END, CASE WHEN ${alias}."${b}" IS FALSE THEN ea END,
        CASE WHEN da IS NOT NULL AND expiry >= timestamptz '1971-01-01 00:00:00+00'
        AND expiry <= (${nowSql})::timestamptz THEN greatest(da,expiry) END) neg,
      greatest(${conflict}) clash OFFSET 0) moments)`;
}

function subscriptionProjectionSql() {
  return `CROSS JOIN LATERAL (SELECT ${subscriptionSql()} AS decision OFFSET 0) status_evidence
    CROSS JOIN LATERAL (SELECT CASE status_evidence.decision WHEN 'ACTIVE' THEN TRUE WHEN 'EXPIRED' THEN FALSE END AS active) effective`;
}

function presentRelationship(rel, now) {
  if (!rel) return null;
  const decision = resolveSubscription(rel, now);
  return { ...rel, subscriptionDecision: decision.state, fanSubscriptionActive: decision.active };
}

module.exports = { presentRelationship, SUBSCRIPTION_FIELDS, CONFLICT_SOURCE, resolveSubscription, authorityTimeSql, subscriptionSql, subscriptionProjectionSql, tariffSql, subscriptionBucket };
