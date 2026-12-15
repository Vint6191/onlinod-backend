require("../../scripts/test-support/canonical-change-publication-fixture").installCanonicalChangePublicationFixture();
const { commitDatabaseFixture } = require("../../scripts/test-support/commit-database-fixture");
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const fanDataAuthority = require("./fan-data-authority-service");
const { projectFanIdentity, projectFanRelationship, projectSubscriberDirectoryRun, VALUE_AVAILABILITY } = fanDataAuthority;
const { projectFanValue } = fanDataAuthority._test;

const ROOT = path.resolve(__dirname, "../..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

function compareValue(actual, condition) {
  if (condition === null) return actual == null;
  if (!condition || typeof condition !== "object" || condition instanceof Date) return actual === condition;
  if (Object.prototype.hasOwnProperty.call(condition, "lt")) return actual != null && actual < condition.lt;
  if (Object.prototype.hasOwnProperty.call(condition, "gt")) return actual != null && actual > condition.gt;
  if (Object.prototype.hasOwnProperty.call(condition, "in")) return condition.in.includes(actual);
  return false;
}
function matchesWhere(row, where = {}) {
  if (!row) return false;
  if (Array.isArray(where.OR) && !where.OR.some((branch) => matchesWhere(row, branch))) return false;
  for (const [key, condition] of Object.entries(where)) {
    if (key === "OR") continue;
    if (key.includes("_") && condition && typeof condition === "object" && !Array.isArray(condition) && !Object.keys(condition).some((k) => ["lt","gt","in"].includes(k))) {
      // Compound unique selector: compare its actual fields.
      for (const [innerKey, innerValue] of Object.entries(condition)) if (row[innerKey] !== innerValue) return false;
      continue;
    }
    if (!compareValue(row[key], condition)) return false;
  }
  return true;
}
function p2002() { const error = new Error("unique"); error.code = "P2002"; return error; }

function authorityTx({ fan: initialFan = null, relationship: initialRelationship = null, value: initialValue = null, delayWrite = null } = {}) {
  let fan = initialFan ? { ...initialFan } : null;
  let relationship = initialRelationship ? { ...initialRelationship } : null;
  let value = initialValue ? { ...initialValue } : null;
  const maybeDelay = async (data) => { if (delayWrite) await delayWrite(data || {}); };
  return {
    get fan() { return fan; },
    get relationship() { return relationship; },
    get value() { return value; },
    creatorFan: {
      findUnique: async () => fan,
      findMany: async () => fan ? [fan] : [],
      create: async ({ data }) => { if (fan) throw p2002(); fan = { ...data }; return fan; },
      createMany: async ({ data }) => { if (!fan && data?.[0]) fan = { ...data[0] }; return { count: fan ? 1 : 0 }; },
      updateMany: async ({ where, data }) => {
        await maybeDelay(data);
        if (!matchesWhere(fan, where)) return { count: 0 };
        fan = { ...fan, ...data };
        return { count: 1 };
      },
    },
    creatorFanRelationshipCurrent: {
      findUnique: async () => relationship,
      create: async ({ data }) => { if (relationship) throw p2002(); relationship = { id: "relationship-1", ...data }; return relationship; },
      updateMany: async ({ where, data }) => {
        await maybeDelay(data);
        if (!matchesWhere(relationship, where)) return { count: 0 };
        relationship = { ...relationship, ...data };
        return { count: 1 };
      },
    },
    creatorFanValueCurrent: {
      findUnique: async () => value,
      create: async ({ data }) => { if (value) throw p2002(); value = { id: "value-1", ...data }; return value; },
      updateMany: async ({ where, data }) => {
        await maybeDelay(data);
        if (!matchesWhere(value, where)) return { count: 0 };
        value = { ...value, ...data };
        return { count: 1 };
      },
    },
  };
}

const baseFan = () => ({
  id: "fan-record-1", agencyId: "a", creatorId: "c", onlyFansUserId: "123",
  username: null, displayName: null, avatarUrl: null, headerUrl: null,
  identityObservedAt: null, identitySource: null, identityCompleteness: null, identityAuthorityVersion: null,
  usernameAuthorityVersion: null, displayNameAuthorityVersion: null, avatarAuthorityVersion: null, headerAuthorityVersion: null,
  firstSeenAt: new Date("2026-01-01T00:00:00Z"), lastSeenAt: new Date("2026-01-01T00:00:00Z"), lastActivityObservedAt: null,
});

async function projectIdentity(tx, observedAt, source, fields) {
  return projectFanIdentity(tx, { agencyId: "a", creatorId: "c", onlyFansUserId: "123", observedAt, source, ...fields });
}
async function projectRelationship(tx, observedAt, fields) {
  return projectFanRelationship(tx, { agencyId: "a", creatorId: "c", onlyFansUserId: "123", observedAt, source: "USER_PROFILE", ...fields });
}
async function projectValue(tx, observedAt, totalSpentCents, availability = "AVAILABLE", extra = {}) {
  return projectFanValue(tx, { agencyId: "a", creatorId: "c", onlyFansUserId: "123", observedAt, source: "USER_PROFILE", totalSpentCents, availability, ...extra });
}

test("identity field clocks reject delayed identity while preserving newer current profile", async () => {
  const tx = authorityTx({ fan: baseFan() });
  await projectIdentity(tx, "2026-08-30T12:00:00Z", "USER_PROFILE", { username: "NEW", platformDisplayName: "New", avatarUrl: "new.jpg" });
  await projectIdentity(tx, "2026-08-29T12:00:00Z", "LIVE_NOTIFICATION", { username: "OLD", platformDisplayName: "Old" });
  assert.equal(tx.fan.username, "NEW");
  assert.equal(tx.fan.displayName, "New");
  assert.equal(tx.fan.identitySource, "USER_PROFILE");
});

test("equal identity timestamp may use source quality, but same-source contradictions are not hash-ordered", async () => {
  const tx = authorityTx({ fan: baseFan() });
  await projectIdentity(tx, "2026-08-30T12:00:00Z", "CAMPAIGN_CLAIMER", { username: "campaign" });
  await projectIdentity(tx, "2026-08-30T12:00:00Z", "USER_PROFILE", { username: "profile" });
  assert.equal(tx.fan.username, "profile");
  assert.equal(tx.fan.identitySource, "USER_PROFILE");
});

test("value-only fan creation does not manufacture identity freshness", async () => {
  const tx = authorityTx();
  await projectValue(tx, "2026-08-30T12:00:00Z", 500);
  assert.equal(tx.fan.username, null);
  assert.equal(tx.fan.identityObservedAt, null);
  assert.equal(tx.fan.identitySource, null);
  assert.equal(tx.fan.identityCompleteness, null);
});

test("synthetic rejected identity cannot advance clock and shadow a real intermediate profile", async () => {
  const tx = authorityTx({ fan: baseFan() });
  await projectIdentity(tx, "2026-08-30T10:00:00Z", "USER_PROFILE", { username: "new_user" });
  await projectFanIdentity(tx, {
    agencyId: "a", creatorId: "c", onlyFansUserId: "123", username: "u123",
    observedAt: "2026-08-30T12:00:00Z", source: "PRESENCE_HINT", rejectSyntheticIdentity: true,
  });
  await projectIdentity(tx, "2026-08-30T11:00:00Z", "USER_PROFILE", { username: "real_between" });
  assert.equal(tx.fan.username, "real_between");
  assert.equal(tx.fan.identityObservedAt.toISOString(), "2026-08-30T11:00:00.000Z");
});

test("Presence projector boundary is temporal-only even for a stale caller with non-synthetic data", async () => {
  const tx = authorityTx({ fan: baseFan() });
  await projectIdentity(tx, "2026-08-30T10:00:00Z", "USER_PROFILE", { username: "real_user" });
  await projectFanIdentity(tx, {
    agencyId: "a", creatorId: "c", onlyFansUserId: "123", username: "presence_user",
    observedAt: "2026-08-30T12:00:00Z", source: "PRESENCE_HINT",
  });
  assert.equal(tx.fan.username, "real_user");
  assert.equal(tx.fan.identityObservedAt.toISOString(), "2026-08-30T10:00:00.000Z");

  await projectValue(tx, "2026-08-30T10:00:00Z", 1000);
  const result = await projectFanValue(tx, {
    agencyId: "a", creatorId: "c", onlyFansUserId: "123", observedAt: "2026-08-30T12:00:00Z",
    source: "PRESENCE_HINT", availability: "AVAILABLE", totalSpentCents: 9999,
  });
  assert.equal(result.replay, true);
  assert.equal(tx.value.platformReportedTotalSpendCents, 1000n);
});

test("partial identity fields have independent freshness", async () => {
  const tx = authorityTx({ fan: baseFan() });
  await projectIdentity(tx, "2026-08-30T10:00:00Z", "USER_PROFILE", { avatarUrl: "old-avatar" });
  await projectIdentity(tx, "2026-08-30T13:00:00Z", "USER_PROFILE", { username: "newest_username" });
  await projectIdentity(tx, "2026-08-30T12:00:00Z", "USER_PROFILE", { avatarUrl: "new-avatar" });
  assert.equal(tx.fan.username, "newest_username");
  assert.equal(tx.fan.avatarUrl, "new-avatar");
});

test("identity inverse physical commit order cannot roll T12 back to T11", async () => {
  const tx = authorityTx({ fan: baseFan(), delayWrite: async (data) => {
    const version = Object.values(data).find((v) => typeof v === "string" && v.includes("T11:00:00.000Z"));
    if (version) await new Promise((resolve) => setTimeout(resolve, 20));
  } });
  await projectIdentity(tx, "2026-08-30T10:00:00Z", "USER_PROFILE", { username: "T10" });
  await Promise.all([
    projectIdentity(tx, "2026-08-30T11:00:00Z", "USER_PROFILE", { username: "T11" }),
    projectIdentity(tx, "2026-08-30T12:00:00Z", "USER_PROFILE", { username: "T12" }),
  ]);
  assert.equal(tx.fan.username, "T12");
});

test("relationship missing and unproven null preserve the known expiry and version", async () => {
  const tx = authorityTx({ fan: baseFan() });
  await projectRelationship(tx, "2026-08-30T10:00:00Z", { fanSubscriptionExpiresAt: "2026-09-30T00:00:00Z", canReceiveChatMessage: true });
  await projectRelationship(tx, "2026-08-30T11:00:00Z", { canReceiveChatMessage: false });
  assert.equal(tx.relationship.fanSubscriptionExpiresAt.toISOString(), "2026-09-30T00:00:00.000Z");
  const version = tx.relationship.fanSubscriptionExpiresAtAuthorityVersion;
  await projectRelationship(tx, "2026-08-30T12:00:00Z", { fanSubscriptionExpiresAt: null });
  assert.equal(tx.relationship.fanSubscriptionExpiresAt.toISOString(), "2026-09-30T00:00:00.000Z");
  assert.equal(tx.relationship.fanSubscriptionExpiresAtAuthorityVersion, version);
});

test("relationship partial fields have independent freshness", async () => {
  const tx = authorityTx({ fan: baseFan() });
  await projectRelationship(tx, "2026-08-30T10:00:00Z", { creatorFollowsFan: false });
  await projectRelationship(tx, "2026-08-30T13:00:00Z", { canReceiveChatMessage: true });
  await projectRelationship(tx, "2026-08-30T12:00:00Z", { creatorFollowsFan: true });
  assert.equal(tx.relationship.canReceiveChatMessage, true);
  assert.equal(tx.relationship.creatorFollowsFan, true);
});

test("relationship preserves an unknown boolean but recognizes explicit hidden presence", async () => {
  const tx = authorityTx({ fan: baseFan() });
  await projectRelationship(tx, "2026-08-30T10:00:00Z", { blocked: true, restricted: true });
  await projectRelationship(tx, "2026-08-30T11:00:00Z", { restricted: false });
  assert.equal(tx.relationship.blocked, true);
  assert.equal(tx.relationship.restricted, false);
  const version = tx.relationship.blockedAuthorityVersion;
  await projectRelationship(tx, "2026-08-30T12:00:00Z", { blocked: null, lastSeenAt: null });
  assert.equal(tx.relationship.blocked, true);
  assert.equal(tx.relationship.blockedAuthorityVersion, version);
  assert.equal(tx.relationship.lastSeenAt, null);
  assert.ok(tx.relationship.lastSeenAtAuthorityVersion);
  await projectRelationship(tx, "2026-08-30T13:00:00Z", { blocked: false });
  assert.equal(tx.relationship.blocked, false);
});

test("relationship inverse physical commit order cannot roll T12 back to T11", async () => {
  const tx = authorityTx({ fan: baseFan(), delayWrite: async (data) => {
    const version = Object.values(data).find((v) => typeof v === "string" && v.includes("T11:00:00.000Z"));
    if (version) await new Promise((resolve) => setTimeout(resolve, 20));
  } });
  await projectRelationship(tx, "2026-08-30T10:00:00Z", { creatorFollowsFan: false });
  await Promise.all([
    projectRelationship(tx, "2026-08-30T11:00:00Z", { creatorFollowsFan: false }),
    projectRelationship(tx, "2026-08-30T12:00:00Z", { creatorFollowsFan: true }),
  ]);
  assert.equal(tx.relationship.creatorFollowsFan, true);
});

test("AVAILABLE zero is a real business fact", async () => {
  const tx = authorityTx({ fan: baseFan() });
  await projectValue(tx, "2026-08-30T12:00:00Z", 0);
  assert.equal(tx.value.availability, "AVAILABLE");
  assert.equal(tx.value.platformReportedTotalSpendCents, 0n);
});

test("MALFORMED newer observation cannot change confirmed total, availability or clock", async () => {
  const tx = authorityTx({ fan: baseFan() });
  await projectValue(tx, "2026-08-29T12:00:00Z", 12500, "AVAILABLE", { messagesSpentCents: 5000 });
  const prior = {...tx.value};
  await projectValue(tx, "2026-08-30T12:00:00Z", null, "MALFORMED");
  assert.equal(tx.value.availability, "AVAILABLE");
  assert.deepEqual(tx.value, prior);
  assert.equal(tx.value.platformReportedTotalSpendCents, 12500n);
  assert.equal(tx.value.messagesSpentCents, 5000n);
});

test("older value observation cannot roll current value backward", async () => {
  const tx = authorityTx({ fan: baseFan() });
  await projectValue(tx, "2026-08-30T12:00:00Z", 20000);
  const result = await projectValue(tx, "2026-08-29T12:00:00Z", 100);
  assert.equal(result.replay, true);
  assert.equal(tx.value.platformReportedTotalSpendCents, 20000n);
});

test("value component clocks are independent from a newer total-only observation", async () => {
  const tx = authorityTx({ fan: baseFan() });
  await projectValue(tx, "2026-08-30T10:00:00Z", 1000, "AVAILABLE", { messagesSpentCents: 100 });
  await projectValue(tx, "2026-08-30T13:00:00Z", 1300);
  await projectValue(tx, "2026-08-30T12:00:00Z", 1200, "AVAILABLE", { messagesSpentCents: 120 });
  assert.equal(tx.value.platformReportedTotalSpendCents, 1300n);
  assert.equal(tx.value.messagesSpentCents, 120n);
});

test("value inverse physical commit order cannot roll T12 back to T11", async () => {
  const tx = authorityTx({ fan: baseFan(), delayWrite: async (data) => {
    if (typeof data.valueAuthorityVersion === "string" && data.valueAuthorityVersion.includes("T11:00:00.000Z")) await new Promise((resolve) => setTimeout(resolve, 20));
  } });
  await projectValue(tx, "2026-08-30T10:00:00Z", 1000);
  await Promise.all([
    projectValue(tx, "2026-08-30T11:00:00Z", 1100),
    projectValue(tx, "2026-08-30T12:00:00Z", 1200),
  ]);
  assert.equal(tx.value.platformReportedTotalSpendCents, 1200n);
});







test("traffic has no second current fan-value model or orphan refresh key", () => {
  const schema = read("prisma/schema.prisma");
  const traffic = read("src/services/traffic-service.js");
  const catalog = read("src/services/job-catalog.js");
  assert.doesNotMatch(schema, /model TrafficFanValueSnapshot\b/);
  assert.doesNotMatch(traffic, /trafficFanValueSnapshot/);
  assert.doesNotMatch(`${traffic}\n${catalog}`, /traffic_fan_value_refresh/);
  assert.match(`${traffic}\n${catalog}`, /fan_data_point_refresh/);
});

test("Traffic compatibility fan-value ingress and parser are fully removed", () => {
  const route = read("src/routes/traffic.js");
  const service = read("src/services/traffic-service.js");
  assert.doesNotMatch(route, /value-snapshots\/upsert/);
  assert.doesNotMatch(`${route}\n${service}`, /TRAFFIC_COMPAT/);
  assert.doesNotMatch(service, /upsertTrafficFanValueSnapshots|normalizeSnapshot\s*\(|parseMoneyObservation|firstMoneyObservation/);
});

test("all direct CreatorFan foreign keys use fanRecordId vocabulary", () => {
  const schema = read("prisma/schema.prisma");
  const modelBodies = [...schema.matchAll(/model\s+(\w+)\s*\{([\s\S]*?)\n\}/g)];
  const directRelations = [];
  for (const [, modelName, body] of modelBodies) {
    for (const line of body.split("\n")) {
      if (!/\bCreatorFan\??\b/.test(line) || !/@relation\(fields:\s*\[/.test(line)) continue;
      directRelations.push({ modelName, line: line.trim() });
      assert.match(line, /fields:\s*\[[^\]]*fanRecordId[^\]]*\]/, `${modelName} relation must use fanRecordId`);
      assert.doesNotMatch(line, /fields:\s*\[[^\]]*\bfanId\b[^\]]*\]/, `${modelName} relation must not expose internal FK as fanId`);
    }
  }
  assert.ok(directRelations.length >= 10, `expected broad CreatorFan relation coverage, got ${directRelations.length}`);
});

test("event and campaign writers use canonical identity projector rather than direct CreatorFan updates", () => {
  const files = [
    "src/services/financial-transactions-service.js",
    "src/services/notification-facts-service.js",
    "src/services/creator-analytics-ledger-service.js",
  ].map(read).join("\n");
  // Both event writers and the campaign page must call the canonical projectors.
  assert.match(read("src/services/financial-transactions-service.js"), /projectEventFanIdentities\(tx,/);
  assert.match(read("src/services/notification-facts-service.js"), /projectEventFanIdentities\(tx,/);
  assert.match(read("src/services/creator-analytics-ledger-service.js"), /await projectFanObservationBatch\(tx,/);
  assert.doesNotMatch(files, /creatorFan\.(?:update|upsert|create)\s*\(/);
  const financial = read("src/services/financial-transactions-service.js");
  const notifications = read("src/services/notification-facts-service.js");
  const campaign = read("src/services/creator-analytics-ledger-service.js");
  assert.match(financial, /avatarUrl:\s*row\.fanAvatarUrl/);
  assert.match(notifications, /avatarUrl:\s*fact\.fanAvatarUrl/);
  assert.match(campaign, /avatarUrl:\s*claimer\.avatarUrl/);
});

test("subscriber baseline feeds canonical projectors and generic isActive is not relationship truth", () => {
  const service = read("src/services/subscriber-directory-service.js");
  const authority = read("src/services/fan-data-authority-service.js");
  assert.match(service, /projectSubscriberDirectoryItems/);
  assert.match(authority, /async function commitFanFacts/);
  assert.doesNotMatch(authority, /fanSubscriptionActive\s*:\s*[^\n]*isActive/);
  assert.doesNotMatch(authority, /fanSubscribesToCreator\s*:\s*[^\n]*isActive/);
});

test("Subscriber Directory production bulk path carries the same per-field authority masks", async () => {
  const calls = [];
  const db = {
    subscriberScanItem: {
      findMany: async () => [{
        fanId: "123", observedAt: new Date("2026-08-30T12:00:00Z"), username: "bulk_user", name: null, avatarUrl: null,
        creatorFollowsFan: true, canReceiveChatMessage: null, totalSpentCents: 1200, messagesSpentCents: null,
        subscriptionsSpentCents: null, tipsSpentCents: null, postsSpentCents: null, streamsSpentCents: null,
        valueAvailability: "AVAILABLE", lastSeenAt: null,
        metadata: { fanDataObservedFields: { identity: ["username"], relationship: ["creatorFollowsFan"], value: ["totalSpentCents"] } },
      }],
    },
    $executeRawUnsafe: async (...args) => { calls.push(args); return 1; },
  };
  const result = await projectSubscriberDirectoryRun(commitDatabaseFixture(db), { runId: "run-1", agencyId: "a", creatorId: "c", sourceJobId: "job-1" });
  assert.equal(result.projected, 1);
  assert.ok(calls.length >= 4);
  const sql = calls.map(([query]) => query).join("\n");
  assert.match(sql, /usernameAuthorityVersion/);
  assert.match(sql, /creatorFollowsFanAuthorityVersion/);
  assert.match(sql, /platformReportedTotalSpendCentsAuthorityVersion/);
  assert.match(sql, /ON CONFLICT[\s\S]*DO UPDATE SET/);
  assert.match(sql, /EXCLUDED\."creatorFollowsFanAuthorityVersion" > "CreatorFanRelationshipCurrent"\."creatorFollowsFanAuthorityVersion"/);
  assert.match(sql, /EXCLUDED\."platformReportedTotalSpendCentsAuthorityVersion" > "CreatorFanValueCurrent"\."platformReportedTotalSpendCentsAuthorityVersion"/);
  const serializedRows = calls.map(([, json]) => typeof json === "string" ? json : "").join("\n");
  assert.match(serializedRows, /"creatorFollowsFan":true/);
  assert.doesNotMatch(serializedRows, /"canReceiveChatMessage":null/);
});

test("presence legacy fan-authority generation remains physically absent", () => {
  const legacy = path.join(ROOT, "src/services/presence-service.js");
  assert.equal(fs.existsSync(legacy), false, "deleted presence-service.js must not return as a fan-current authority");
  const production = [
    read("src/server.js"),
    read("src/route-manifest.js"),
  ].join("\n");
  assert.doesNotMatch(production, /presence-service/);
});

test("Team pending identity comes only from canonical CreatorFan, not Follow candidates", () => {
  const team = read("src/services/team-pending-read-service.js");
  assert.match(team, /identityObservedAt/);
  assert.match(team, /identitySource/);
  assert.doesNotMatch(team, /followBackCandidate/);
  assert.doesNotMatch(team, /followAutomationCandidate/);
  assert.match(team, /platformIdentity/);
});






test("campaign current value read model preserves unknown instead of coercing it to zero", () => {
  const {fanValueDto}=require('./campaign-read-repository');
  const now=new Date('2026-08-08');
  const value=fanValueDto({availability:'AVAILABLE',valueObservedAt:now,platformReportedTotalSpendCents:null,source:'USER_PROFILE'},now);
  assert.equal(value.available,false);assert.equal(value.platformReportedTotalSpendCents,null);assert.equal(value.messagesSpentCents,null);
  const zero=fanValueDto({availability:'AVAILABLE',valueObservedAt:now,platformReportedTotalSpendCents:0n,source:'USER_PROFILE'},now);
  assert.equal(zero.available,true);assert.equal(zero.platformReportedTotalSpendCents,0);
  assert.equal(zero.fresh,false);
  const {identityFields}=require('./campaign-fan-page');
  const issues=[];
  const accepted=identityFields({avatarUrl:'https://img.example/a',headerUrl:'https://img.example/h'},issues);
  assert.equal(accepted.avatarUrl,'https://img.example/a');
  assert.equal(accepted.headerUrl,'https://img.example/h');
  const invalid=identityFields({avatarUrl:{},headerUrl:['img']},issues);
  assert.equal(invalid.avatarUrl,undefined);
  assert.equal(invalid.headerUrl,undefined);
  assert.deepEqual(issues.map(i=>i.field),['avatarUrl','headerUrl']);
});


test("current value aggregates exclude unavailable or malformed, keep legacy amount stale", () => {
  const {valueMetrics}=require('./campaign-read-projection-service');
  const now=new Date('2026-08-08');
  for(const row of [{availability:'UNAVAILABLE',fetchedAt:now,totalNetCents:9000n},{availability:'MALFORMED',fetchedAt:null,totalNetCents:9000n},{availability:'AVAILABLE',fetchedAt:null,totalNetCents:null}]) {
    const {metrics}=valueMetrics(row,now);assert.equal(metrics.ofValueKnownFans,'0');assert.equal(metrics.knownPlatformReportedFanSpendCents,'0');assert.equal(metrics.ofValueUnknownFans,'1');
  }
  const {metrics,fresh}=valueMetrics({availability:'AVAILABLE',fetchedAt:null,totalNetCents:9000n},now);
  assert.equal(fresh,false);
  assert.equal(metrics.ofValueKnownFans,'1');
  assert.equal(metrics.knownPlatformReportedFanSpendCents,'9000');
  assert.equal(metrics.ofValueUnknownFans,'0');
});


test("point refresh scheduler scopes dedupe to the exact fan-id batch instead of creator-wide loss", () => {
  const service = read("src/services/fan-data-authority-service.js");
  assert.match(service, /const fanSetHash = crypto\.createHash/);
  assert.match(service, /ids\.join\("\\n"\)/);
  assert.match(service, /const causalBarrierKey = text\(params\?\.causalBarrierKey/);
  assert.match(service, /consumerIdentity = text\(params\?\.consumer/);
  assert.match(service, /refreshFieldSet = \[\.\.\.new Set/);
  assert.match(service, /let rangeKey = causalBarrierHash \? `fan-data:\$\{fanSetHash\}:\$\{causalBarrierHash\}` : `fan-data:\$\{fanSetHash\}`/);
  assert.match(service, /rangeKey \+= `:consumer:\$\{consumerHash\}`/);
  assert.match(service, /rangeKey \+= `:fields:\$\{refreshFieldHash\}`/);
  assert.match(service, /params:\s*\{ \.\.\.stableParams, fanIds: ids, rangeKey/);
  assert.match(service, /delete stableParams\.scheduledFromObservationAt/);
});


test("follow projections expose explicit relationship vocabulary while legacy DB column names are mapped only", () => {
  const schema = read("prisma/schema.prisma");
  const followBack = read("src/services/follow-back-service.js");
  const followAutomation = read("src/services/follow-automation-service.js");
  const followBackRules = read("src/services/follow-back-rules.js");
  const followAutomationRules = read("src/services/follow-automation-rules.js");
  assert.match(schema, /fanSubscriptionActive\s+Boolean\?\s+@map\("isActive"\)/);
  assert.match(schema, /creatorFollowsFan\s+Boolean\?\s+@map\("subscribedByCreator"\)/);
  assert.match(schema, /fanSubscribesToCreator\s+Boolean\?\s+@map\("subscribedOn"\)/);
  const actionDelivery = read("src/services/automation-action-delivery-service.js");
  assert.doesNotMatch(actionDelivery, /subscribedByCreator\s*:/);
  for (const source of [followBackRules, followAutomationRules, actionDelivery]) {
    assert.doesNotMatch(source, /candidate\.(?:isActive|subscribedByCreator|subscribedOn|subscriptionType)/);
  }
  assert.match(followBack, /fanSubscriptionActive/);
  assert.match(followBack, /creatorFollowsFan/);
  assert.match(followAutomation, /fanSubscriptionActive/);
  assert.match(followAutomation, /creatorFollowsFan/);
  assert.match(followAutomation, /fanSubscribesToCreator/);
});

test('partial spend survives unavailable or malformed totals with independent field clocks', async () => {
  const tx = authorityTx({ fan: baseFan() });
  await projectValue(tx, '2026-10-20T00:00:00Z', null, 'UNAVAILABLE', { messagesSpentCents: 1200, tipsSpentCents: 300 });
  assert.equal(tx.value.platformReportedTotalSpendCents, undefined);
  assert.equal(tx.value.messagesSpentCents, 1200n);
  assert.equal(tx.value.tipsSpentCents, 300n);
  const clock = tx.value.messagesSpentCentsAuthorityVersion;
  await projectValue(tx, '2026-10-22T00:00:00Z', 2000, 'AVAILABLE', { messagesSpentCents: [], tipsSpentCents: '   ' });
  assert.equal(tx.value.messagesSpentCents, 1200n);
  assert.equal(tx.value.messagesSpentCentsAuthorityVersion, clock);
  assert.equal(tx.value.tipsSpentCents, 300n);
  const dto = require('./campaign-read-repository').fanValueDto(tx.value, new Date('2026-10-22T00:10:00Z'), 3600000);
  assert.equal(dto.platformReportedTotalSpendCents, 2000);
  assert.equal(dto.messagesSpentCents, 1200);
  assert.equal(dto.fieldFreshness.messagesSpentCents.fresh, false);
  assert.equal(dto.fieldAuthority.messagesSpentCents.observedAt, '2026-10-20T00:00:00.000Z');
  const prior={...tx.value};
  await projectValue(tx, '2026-10-22T00:20:00Z', null, 'MALFORMED', { tipsSpentCents: 500 });
  assert.equal(tx.value.platformReportedTotalSpendCents, 2000n);
  assert.equal(tx.value.tipsSpentCents, 500n);
  assert.equal(tx.value.availability, 'AVAILABLE');
  assert.equal(tx.value.availabilityAuthorityVersion,prior.availabilityAuthorityVersion);
  assert.equal(tx.value.platformReportedTotalSpendCentsAuthorityVersion,prior.platformReportedTotalSpendCentsAuthorityVersion);
  assert.equal(tx.value.valueObservedAt,prior.valueObservedAt);
  assert.notEqual(tx.value.tipsSpentCentsAuthorityVersion,prior.tipsSpentCentsAuthorityVersion);
});
