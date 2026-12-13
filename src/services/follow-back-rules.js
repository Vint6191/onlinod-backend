"use strict";

function subscriptionBucket(value) {
  const text = String(value || "").toLowerCase();
  if (text.includes("expired")) return "expired";
  if (text.includes("free")) return "free";
  if (text.includes("paid") || text.includes("active")) return "paid";
  return "unknown";
}

// The free/paid switches govern active subscriptions only. A status such as
// "active" does not establish a tariff. Keep the legacy Bumps classifier above
// independent: these two selectors belong to Follow Back and Likes.
const free = /(^|[^a-z0-9])free($|[^a-z0-9])/;
const paid = /(^|[^a-z0-9])paid($|[^a-z0-9])/;
const expired = /(^|[^a-z0-9])expired($|[^a-z0-9])/;

function activeTypeDecision(value, settings) {
  const allowFree = settings.freeSubscribers === true;
  const allowPaid = settings.paidSubscribers === true;
  if (!allowFree && !allowPaid) return { eligible: false, code: "subscriber_type_disabled" };
  if (allowFree && allowPaid) return { eligible: true, code: "active_subscriber" };
  const type = String(value || "").toLowerCase();
  const isFree = free.test(type), isPaid = paid.test(type);
  if (expired.test(type) || isFree === isPaid) {
    return { eligible: false, retryable: true, refreshRequired: true,
      ...(expired.test(type)
        ? { code: "fan_subscription_state_conflict", refreshFields: ["fanSubscriptionActive", "fanSubscriptionType"] }
        : { code: "fan_subscription_type_unknown", refreshFields: ["fanSubscriptionType"] }) };
  }
  if (isFree) return allowFree ? { eligible: true, code: "free_subscriber" } : { eligible: false, code: "free_subscribers_disabled" };
  return allowPaid ? { eligible: true, code: "paid_subscriber" } : { eligible: false, code: "paid_subscribers_disabled" };
}

// Both projection queries bind $6 = free and $7 = paid. Reuse the exact
// patterns above. SQL parameters and input values never become SQL text.
const tariff = 'lower(COALESCE(r."fanSubscriptionType", \'\'))';
const activeTypeSql = `CASE
  WHEN $6 AND $7 THEN true
  WHEN NOT ($6 OR $7) OR r."fanSubscriptionTypeAuthorityVersion" IS NULL THEN false
  WHEN ${tariff} ~ '${expired.source}' THEN false
  ELSE (${tariff} ~ '${free.source}') = $6 AND (${tariff} ~ '${paid.source}') = $7
END`;

function evaluateCandidate(candidate, settings, now = new Date()) {
  if (!candidate) return { eligible: false, code: "invalid_target" };
  if (candidate.blocked) return { eligible: false, code: "blocked" };
  if (candidate.ignored) return { eligible: false, code: "ignored" };
  if (candidate.state === "STALE") return { eligible: false, code: "stale_candidate" };
  if (candidate.cooldownUntil && candidate.cooldownUntil > now) return { eligible: false, code: "cooldown" };
  if (candidate.creatorFollowsFan === true) return { eligible: false, code: "already_followed" };
  if (Number(candidate.generation || 1) > 1) {
    return {
      eligible: false,
      code: settings.refollowEnabled === true ? "refollow_action_pending" : "refollow_disabled",
    };
  }

  const active = candidate.fanSubscriptionActive !== false;
  if (active && !settings.activeSubscribers) return { eligible: false, code: "active_subscribers_disabled" };
  if (!active && !settings.expiredSubscribers) return { eligible: false, code: "expired_subscribers_disabled" };
  if (!active) return { eligible: true, code: "expired_subscriber" };
  const type = activeTypeDecision(candidate.fanSubscriptionType, settings);
  return type.eligible ? { eligible: true, code: "active_subscriber" } : type;
}

module.exports = { evaluateCandidate, subscriptionBucket, activeTypeDecision, activeTypeSql };
