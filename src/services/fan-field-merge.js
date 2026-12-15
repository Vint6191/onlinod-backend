"use strict";

const { fanUsdCents, normalizeUsdCurrency } = require("./currency-contract");
const { validFanText } = require("./fan-data-input");
const { parseFanDate } = require("./fan-date");

const TOTAL = "platformReportedTotalSpendCents";
const MONEY_FIELDS = Object.freeze({
  [TOTAL]: [["totalSpentCents", TOTAL, "totalNetCents", "spendTotalCents", "spentCents"], ["totalSumm", "totalSpent"]],
  messagesSpentCents: [["messagesSpentCents", "messagesNetCents"], ["messagesSumm"]],
  subscriptionsSpentCents: [["subscriptionsSpentCents", "subscriptionsNetCents"], ["subscribesSumm"]],
  tipsSpentCents: [["tipsSpentCents", "tipsNetCents"], ["tipsSumm"]],
  postsSpentCents: [["postsSpentCents", "postsNetCents"], ["postsSumm"]],
  streamsSpentCents: [["streamsSpentCents", "streamsNetCents"], ["streamsSumm"]],
});
const COMPONENTS = Object.keys(MONEY_FIELDS).filter(field => field !== TOTAL);
const BOOLEANS = ["fanSubscribesToCreator", "fanSubscriptionActive", "creatorFollowsFan",
  "canReceiveChatMessage", "blocked", "restricted", "performer"];
const DATES = ["fanSubscriptionExpiresAt", "creatorFollowExpiresAt", "lastSeenAt"];
const IDENTITY_LIMITS = { username: 180, platformDisplayName: 255, avatarUrl: 2000, headerUrl: 2000 };
const FIELDS = new Set([...Object.keys(MONEY_FIELDS), ...BOOLEANS, ...DATES, ...Object.keys(IDENTITY_LIMITS),
  "fanSubscriptionType", "subscribePriceCents", "lastActivityAt", "activityObservedAt", "joinedAt"]);
const CODES = new Set(["CONFLICT", "INVALID_FIELD", "UNSUPPORTED_CURRENCY", "OUT_OF_RANGE"]);
const own = (o, key) => Object.prototype.hasOwnProperty.call(o || {}, key);

function sanitizeFieldIssues(input) {
  const result = new Map();
  if (!Array.isArray(input)) return [];
  for (const raw of input) {
    const field = raw?.field === "totalSpentCents" ? TOTAL : raw?.field;
    const code = raw?.code;
    if (!FIELDS.has(field) || !CODES.has(code)) continue;
    const issue = { field, code };
    if (code === "UNSUPPORTED_CURRENCY" && typeof raw.currency === "string" && /^[a-z]{3}$/i.test(raw.currency.trim())) {
      issue.currency = raw.currency.trim().toUpperCase();
    }
    result.set(field + ":" + code, issue);
  }
  return [...result.values()];
}

function foreignCurrency(...scopes) {
  for (const scope of scopes) {
    for (const key of ["currency", "currencyCode", "currency_code"]) {
      if (own(scope,key) && !normalizeUsdCurrency(scope[key], { allowMissing: true })) return { currency: scope[key] };
    }
  }
  return null;
}

function moneyCents(raw, unit) {
  if (typeof raw === "bigint" && unit === "cents") {
    return raw >= 0n && raw <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(raw) : null;
  }
  return fanUsdCents(raw, unit);
}

// Only equivalent aliases of the SAME direction may be compared. A flat zero
// remains evidence. A payment amount or reverse subscription is never a total.
function normalizeFanMoney(input = {}, inherited = {}) {
  const fieldIssues = sanitizeFieldIssues([...(Array.isArray(inherited?.fieldIssues) ? inherited.fieldIssues : []),
    ...(Array.isArray(input?.fieldIssues) ? input.fieldIssues : [])]);
  const result = { totalSpentCents: null };
  const nested = input?.subscribedOnData ?? input?.subscribed_on_data;
  const scopes = nested && typeof nested === "object" && !Array.isArray(nested) ? [nested, input] : [input];
  for (const [field, units] of Object.entries(MONEY_FIELDS)) {
    const values = new Set();
    for (const scope of scopes) {
      const foreign = foreignCurrency(inherited,input,scope);
      for (const [index, keys] of units.entries()) {
        for (const key of keys) {
          if (!own(scope,key) || scope[key] == null) continue;
          if (foreign) {
            fieldIssues.push({ field, code:"UNSUPPORTED_CURRENCY", ...foreign });
            continue;
          }
          const cents = moneyCents(scope[key], index ? "dollars" : "cents");
          if (cents === null) fieldIssues.push({field,code:"INVALID_FIELD"});
          else values.add(cents);
        }
      }
    }
    if (values.size > 1) fieldIssues.push({field,code:"CONFLICT"});
    if (values.size === 1 && !fieldIssues.some(x => x.field === field && ["UNSUPPORTED_CURRENCY","CONFLICT"].includes(x.code))) {
      result[field === TOTAL ? "totalSpentCents" : field] = values.values().next().value;
    }
  }
  if (result.totalSpentCents === null && input?.availability === "AVAILABLE" && !fieldIssues.some(x=>x.field===TOTAL)) {
    fieldIssues.push({field:TOTAL,code:"INVALID_FIELD"});
  }
  result.fieldIssues = sanitizeFieldIssues(fieldIssues);
  result.availability = result.totalSpentCents !== null ? "AVAILABLE"
    : result.fieldIssues.some(x => x.field === TOTAL && ["INVALID_FIELD","OUT_OF_RANGE"].includes(x.code))
      || input?.availability === "MALFORMED" ? "MALFORMED" : "UNAVAILABLE";
  return result;
}

function checkedText(value, max) {
  if (!validFanText(value)) return null;
  const text = value.trim();
  return text && text.length <= max ? text : null;
}

function identityFacts(input, fieldIssues = []) {
  const result = {};
  for (const [field, max] of Object.entries(IDENTITY_LIMITS)) {
    const value = field === "platformDisplayName" ? input.platformDisplayName ?? input.displayName : input[field];
    if (value == null) continue;
    const parsed = checkedText(value, max);
    if (parsed === null || (field === "username" && /^@+$/.test(parsed))) fieldIssues.push({field,code:"INVALID_FIELD"});
    else result[field] = parsed;
  }
  if (input.activityObservedAt != null) {
    const parsed = parseFanDate(input.activityObservedAt);
    if (parsed) result.activityObservedAt = parsed;
    else fieldIssues.push({field:"activityObservedAt",code:"INVALID_FIELD"});
  }
  return result;
}

function relationshipFacts(input, fieldIssues = [], inherited = {}) {
  const result = {};
  for (const field of BOOLEANS) {
    if (input[field] == null) continue;
    if (typeof input[field] === "boolean") result[field] = input[field];
    else fieldIssues.push({field,code:"INVALID_FIELD"});
  }
  for (const field of DATES) {
    if (field === "lastSeenAt" && input[field] === null) result[field] = null;
    else if (input[field] != null) {
      const parsed = parseFanDate(input[field]);
      if (parsed) result[field] = parsed;
      else fieldIssues.push({field,code:"INVALID_FIELD"});
    }
  }
  if (input.fanSubscriptionType != null) {
    const type = checkedText(input.fanSubscriptionType,100);
    if (type) result.fanSubscriptionType = type;
    else fieldIssues.push({field:"fanSubscriptionType",code:"INVALID_FIELD"});
  }
  if (input.subscribePriceCents != null) {
    const value = input.subscribePriceCents;
    const foreign = foreignCurrency(inherited,input);
    if (foreign) fieldIssues.push({field:"subscribePriceCents",code:"UNSUPPORTED_CURRENCY",...foreign});
    else if (!Number.isSafeInteger(value)) fieldIssues.push({field:"subscribePriceCents",code:"INVALID_FIELD"});
    else if (value < 0 || value > 2147483647) fieldIssues.push({field:"subscribePriceCents",code:"OUT_OF_RANGE"});
    else result.subscribePriceCents = value;
  }
  return result;
}

// Unversioned components are displayable too. The estimate deliberately has
// neither an authority version nor an observedAt and is never a coverage fact.
function estimateValue(row) {
  let estimate = 0n;
  for (const field of COMPONENTS) {
    const cents = moneyCents(row[field], "cents");
    if (cents === null) return { estimatedTotalSpentCents: null, estimatedTotalLabel: null };
    estimate += BigInt(cents);
  }
  return estimate <= BigInt(Number.MAX_SAFE_INTEGER)
    ? { estimatedTotalSpentCents: Number(estimate), estimatedTotalLabel: "расчётно" }
    : { estimatedTotalSpentCents: null, estimatedTotalLabel: null };
}

module.exports = { TOTAL, COMPONENTS, normalizeFanMoney, sanitizeFieldIssues, identityFacts, relationshipFacts, estimateValue, foreignCurrency };
