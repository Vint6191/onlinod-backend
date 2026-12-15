"use strict";

// A bounded register per field. Keep the last resolution clock to reject
// delayed copies after a successful observation. No payloads or raw errors.
const { parseFanDate } = require("./fan-date");
const { exactFanId } = require("./fan-data-input");
const fields = new Set([
  "username","platformDisplayName","avatarUrl","headerUrl",
  "creatorFollowsFan","creatorFollowExpiresAt","fanSubscribesToCreator",
  "fanSubscriptionActive","fanSubscriptionType","fanSubscriptionExpiresAt",
  "canReceiveChatMessage","blocked","restricted","performer","lastSeenAt","subscribePriceCents",
  "platformReportedTotalSpendCents","messagesSpentCents","tipsSpentCents",
  "subscriptionsSpentCents","postsSpentCents","streamsSpentCents","lastActivityAt","activityObservedAt","joinedAt",
]);
const aliases = new Map([
  ["totalSpentCents","platformReportedTotalSpendCents"],["displayName","platformDisplayName"],
  ["avatar","avatarUrl"],["header","headerUrl"],
]);
const column = new Map([["platformDisplayName","displayName"],["avatarUrl","avatar"],["headerUrl","header"]]);
const rank = new Map([["INVALID_FIELD",1],["OUT_OF_RANGE",2],["UNSUPPORTED_CURRENCY",3],["CONFLICT",4]]);
const canonical = key => aliases.get(key) || key;
const sources = new Set(["USER_PROFILE","CAMPAIGN_CLAIMER","SUBSCRIBER_DIRECTORY","PAGE_OBSERVATION",
  "FINANCIAL_TRANSACTION","LIVE_NOTIFICATION","LIVE_MESSAGE","AUTOMATION_WRITE_RESULT","TRAFFIC_ATTRIBUTION"]);
function clock(state) {
  return parseFanDate(state?.observedAt)?.getTime() || 0;
}

function applyObservation(state, row, versions) {
  const at = parseFanDate(row.observedAt);
  if (!at) return;
  const issues = new Map();
  for (const issue of row.fieldIssues || []) {
    const field = canonical(issue?.field);
    if (!fields.has(field) || !rank.has(issue.code)) continue;
    const prior = issues.get(field);
    if (!prior || rank.get(issue.code) > rank.get(prior.code)) issues.set(field, issue);
  }
  for (const key of row.acceptedFields || []) {
    const field = canonical(key);
    // A malformed alias can coexist with an unambiguous accepted fact.
    // Report the bad alias in the receipt, but the field is resolved.
    if (["INVALID_FIELD","OUT_OF_RANGE"].includes(issues.get(field)?.code)) issues.delete(field);
    const prior = state[field];
    if (!fields.has(field) || !prior || issues.has(field) || +at <= clock(prior)) continue;
    // Only the first subsequent accepted fact resolves a diagnostic.
    if (prior.active) state[field] = {...prior,active:false,observedAt:at.toISOString()};
  }
  for (const [field, issue] of issues) {
    const prior = state[field];
    const version = versions?.[(column.get(field) || field) + "AuthorityVersion"];
    const acceptedAt = version && parseFanDate(version.split("|")[0]);
    if (acceptedAt && +acceptedAt > +at) continue;
    if (clock(prior) > +at) continue;
    if (clock(prior) === +at && (!prior.active || rank.get(prior.code) >= rank.get(issue.code))) continue;
    // A second malformed observation is not a resolution of a conflict.
    if (prior?.active && prior.code === "CONFLICT" && issue.code !== "CONFLICT") continue;
    const count = (prior?.code === issue.code ? prior.count : 0) + 1;
    state[field] = {
      active:true, code:issue.code, observedAt:at.toISOString(), count,
      source:sources.has(row.source) ? row.source : "UNKNOWN",
      ...(issue.code === "UNSUPPORTED_CURRENCY" && typeof issue.currency === "string" && /^[A-Z]{3}$/.test(issue.currency) ? {currency:issue.currency} : {}),
    };
  }
}

// Called inside the projector's existing transaction, after the scoped fan
// lock and canonical writes. One bounded read + at most one bulk update.
async function recordFanFieldIssues(tx,{agencyId,creatorId,rows}) {
  const grouped = new Map();
  for (const row of rows) {
    const id = exactFanId(row.onlyFansUserId);
    if (!id || !(row.fieldIssues?.length || row.acceptedFields?.length)) continue;
    if (!grouped.has(id)) grouped.set(id,[]);
    grouped.get(id).push(row);
  }
  if (!grouped.size || !tx.$queryRawUnsafe) return {changedFanIds:[]};
  const ids = [...grouped].map(([id,records])=>({id,issues:records.some(r=>r.fieldIssues?.length>0)}));
  const existing = await tx.$queryRawUnsafe(`
    SELECT f."onlyFansUserId",d.state AS "fieldIssueState",
      CASE WHEN p.issues THEN (SELECT jsonb_object_agg(key,value)
          FROM jsonb_each_text(to_jsonb(f) || COALESCE(to_jsonb(r),'{}'::jsonb) || COALESCE(to_jsonb(v),'{}'::jsonb))
          WHERE key LIKE '%AuthorityVersion' AND value IS NOT NULL) END AS versions
    FROM jsonb_to_recordset($3::jsonb) AS p(id text,issues boolean)
    JOIN "CreatorFan" f ON f."onlyFansUserId"=p.id AND f."creatorId"=$2 AND f."agencyId"=$1
    LEFT JOIN "FanFieldDiagnostics" d ON d."fanId"=f.id
    LEFT JOIN "CreatorFanValueCurrent" v ON p.issues AND v."creatorId"=f."creatorId" AND v."fanId"=f.id
    LEFT JOIN "CreatorFanRelationshipCurrent" r ON p.issues AND r."creatorId"=f."creatorId" AND r."fanRecordId"=f.id
    WHERE d.state IS NOT NULL OR p.issues
    ORDER BY f."onlyFansUserId" FOR UPDATE OF f`,agencyId,creatorId,JSON.stringify(ids));
  const changes = [];
  for (const fan of existing) {
    const state = {...fan.fieldIssueState};
    const before = JSON.stringify(state);
    const records = grouped.get(fan.onlyFansUserId);
    for (const row of records.sort((a,b)=>clock(a)-clock(b))) applyObservation(state,row,fan.versions);
    if (JSON.stringify(state) !== before) changes.push({id:fan.onlyFansUserId,state});
  }
  if (changes.length) await tx.$executeRawUnsafe(`
    INSERT INTO "FanFieldDiagnostics" ("fanId",state)
    SELECT f.id,p.state FROM jsonb_to_recordset($3::jsonb) AS p(id text,state jsonb)
    JOIN "CreatorFan" f ON f."agencyId"=$1 AND f."creatorId"=$2 AND f."onlyFansUserId"=p.id
    ORDER BY f.id
    ON CONFLICT ("fanId") DO UPDATE SET state=EXCLUDED.state`,
    agencyId,creatorId,JSON.stringify(changes));
  return {changedFanIds:changes.map(r=>r.id)};
}

async function readFanFieldIssues(db,{agencyId,creatorId,onlyFansUserIds,fans}) {
  const ids = new Set(onlyFansUserIds);
  const scoped = Array.isArray(fans) ? fans
    : await db.creatorFan.findMany({where:{agencyId,creatorId,onlyFansUserId:{in:[...ids]}},
      select:{onlyFansUserId:true,fieldIssueState:true}});
  const records = new Map();
  for (const row of scoped) {
    if (!ids.has(row.onlyFansUserId) || (row.agencyId && row.agencyId !== agencyId)
      || (row.creatorId && row.creatorId !== creatorId)) continue;
    const active = Object.entries(row.fieldIssueState?.state || row.fieldIssueState || {}).filter(([field,s])=>fields.has(field)&&s?.active===true)
      .map(([field,s])=>({field,...s})).sort((a,b)=>a.field.localeCompare(b.field));
    if (active.length) records.set(row.onlyFansUserId, active);
  }
  return records;
}
module.exports={recordFanFieldIssues,readFanFieldIssues};
