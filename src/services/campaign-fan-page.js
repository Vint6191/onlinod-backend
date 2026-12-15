"use strict";

const { sanitizeFieldIssues, identityFacts, TOTAL, COMPONENTS } = require("./fan-field-merge");

// A page has one causal timestamp. Collapse aliases before comparing siblings,
// but keep the earliest membership evidence separate from mutable fan facts.
const FAN_MONEY_FIELDS = ["totalSpentCents", ...COMPONENTS];

function identityFields(raw, issues) {
  const identity = identityFacts({
    username: raw.username, platformDisplayName: raw.name ?? raw.displayName,
    avatarUrl: raw.avatar ?? raw.avatarUrl ?? raw.avatarThumbs?.c144 ?? raw.avatarThumbs?.c50,
    headerUrl: raw.headerUrl,
  }, issues);
  return { username: identity.username, displayName: identity.platformDisplayName,
    avatarUrl: identity.avatarUrl, headerUrl: identity.headerUrl };
}

function mergeClaimers(rows, normalize) {
  const groups = new Map();
  let invalidRows = 0, duplicateRows = 0, conflictingRows = 0, mergedRows = 0;
  for (const row of rows) {
    const item = normalize(row);
    if (!item) { invalidRows++; continue; }
    const id = item.onlyFansUserId;
    if (!groups.has(id)) groups.set(id, new Map());
    const group = groups.get(id);
    // Producer clock/observation token are provenance, not fan facts.
    const key = JSON.stringify([item.externalClaimerId, item.attributedAt, item.username,
      item.displayName, item.avatarUrl, item.headerUrl, item.embeddedValue?.values,
      item.embeddedValue?.lastActivityAt, item.fieldIssues]);
    if (group.has(key)) duplicateRows++;
    else group.set(key, item);
  }
  const uniqueClaimers = new Map();
  for (const [id, group] of groups) {
    const candidates = [...group.entries()].sort(([a, x], [b, y]) =>
      (x.attributedAt?.getTime() ?? Infinity) - (y.attributedAt?.getTime() ?? Infinity)
      || (a < b ? -1 : a > b ? 1 : 0));
    const issues = candidates.flatMap(([, row]) => row.fieldIssues);
    const conflictFields = new Set(issues.filter(i => i.code === "CONFLICT").map(i => i.field));
    const facts = new Map();
    for (const [index, [, row]] of candidates.entries()) {
      let conflict = false;
      const collect = (field, value) => {
        if (value == null) return;
        if (!facts.has(field)) facts.set(field, value);
        else if (value !== facts.get(field)) {
          conflictFields.add(field);
          conflict = true;
        }
      };
      collect("username", row.username);
      collect("platformDisplayName", row.displayName);
      collect("avatarUrl", row.avatarUrl);
      collect("headerUrl", row.headerUrl);
      collect("lastActivityAt", row.embeddedValue?.lastActivityAt?.toISOString());
      for (const field of FAN_MONEY_FIELDS) collect(field === "totalSpentCents" ? TOTAL : field, row.embeddedValue?.values[field]);
      if (index > 0) {
        if (conflict) conflictingRows++;
        else mergedRows++;
      }
    }
    for (const field of conflictFields) {
      facts.delete(field);
      issues.push({field, code: "CONFLICT"});
    }
    const values = {};
    for (const field of FAN_MONEY_FIELDS) {
      const key = field === "totalSpentCents" ? TOTAL : field;
      if (facts.has(key)) values[field] = facts.get(key);
    }
    const lastActivityAt = facts.get("lastActivityAt");
    uniqueClaimers.set(id, {
      onlyFansUserId: id,
      externalClaimerId: candidates[0][1].externalClaimerId,
      attributedAt: candidates[0][1].attributedAt,
      username: facts.get("username"), displayName: facts.get("platformDisplayName"),
      avatarUrl: facts.get("avatarUrl"), headerUrl: facts.get("headerUrl"),
      embeddedValue: Object.keys(values).length || lastActivityAt
        ? { values, available: values.totalSpentCents != null, lastActivityAt } : null,
      fieldIssues: sanitizeFieldIssues(issues),
    });
  }
  return { uniqueClaimers, invalidRows, duplicateRows, conflictingRows, mergedRows };
}

module.exports = { mergeClaimers, identityFields, FAN_MONEY_FIELDS };
