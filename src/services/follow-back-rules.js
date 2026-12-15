"use strict";

const { subscriptionBucket, tariffSql } = require("./fan-subscription-decision");

function unrestricted(settings) {
  return settings.activeSubscribers === true && settings.expiredSubscribers === true
    && settings.freeSubscribers === true && settings.paidSubscribers === true;
}

function activeTypeDecision(value, settings) {
  const allowFree = settings.freeSubscribers === true;
  const allowPaid = settings.paidSubscribers === true;
  if (!allowFree && !allowPaid) return { eligible: false, code: "subscriber_type_disabled" };
  if (allowFree && allowPaid) return { eligible: true, code: "active_subscriber" };
  const bucket = subscriptionBucket(value);
  if (bucket === "expired" || bucket === "unknown") {
    return { eligible: false, retryable: true, refreshRequired: true,
      ...(bucket === "expired"
        ? { code: "fan_subscription_state_conflict", refreshFields: ["fanSubscriptionActive", "fanSubscriptionType"] }
        : { code: "fan_subscription_type_unknown", refreshFields: ["fanSubscriptionType"] }) };
  }
  if (bucket === "free") return allowFree ? { eligible: true, code: "free_subscriber" } : { eligible: false, code: "free_subscribers_disabled" };
  return allowPaid ? { eligible: true, code: "paid_subscriber" } : { eligible: false, code: "paid_subscribers_disabled" };
}

const activeTypeSql = `CASE WHEN $6 AND $7 THEN true
  WHEN NOT ($6 OR $7) THEN false
  ELSE ${tariffSql("r")} = CASE WHEN $6 THEN 'free' ELSE 'paid' END END`;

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

  const active = candidate.fanSubscriptionActive;
  if (typeof active !== "boolean") {
    const conflict = candidate.subscriptionDecision === "CONFLICT";
    if (!conflict && unrestricted(settings)) return { eligible: true, code: "subscription_state_policy_allows" };
    return { eligible: false, retryable: true, refreshRequired: true, refreshFields: ["fanSubscriptionActive"],
      code: conflict ? "fan_subscription_state_conflict" : "fan_subscription_state_unknown" };
  }
  if (active && !settings.activeSubscribers) return { eligible: false, code: "active_subscribers_disabled" };
  if (!active && !settings.expiredSubscribers) return { eligible: false, code: "expired_subscribers_disabled" };
  if (!active) return { eligible: true, code: "expired_subscriber" };
  const type = activeTypeDecision(candidate.fanSubscriptionType, settings);
  return type.eligible ? { eligible: true, code: "active_subscriber" } : type;
}

module.exports = { unrestricted, evaluateCandidate, subscriptionBucket, activeTypeDecision, activeTypeSql };
