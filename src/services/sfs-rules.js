"use strict";
const { exactFanId } = require("./fan-data-input");
const { foreignCurrency, identityFacts } = require("./fan-field-merge");
const { fanUsdCents } = require("./currency-contract");

function object(value) { return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
function clean(value, max = 500) { const text = String(value ?? "").trim(); return text ? text.slice(0, max) : null; }
const { automationDefaults } = require("./automation-settings-contract");
const { readAutomationSettings } = require("./automation-settings-read");
const DEFAULT_SFS_SETTINGS = Object.freeze(automationDefaults("sfs"));
function normalizeSfsSettings(value) { return readAutomationSettings("sfs", value); }

function cleanUsername(value) {
  return String(value || "")
    .trim()
    .replace(/^@+/, "")
    .replace(/^\/+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9_.-]/gi, "")
    .slice(0, 80);
}

function extractSfsUsernames(text = "") {
  const raw = String(text || "");
  const out = new Set();
  const add = (value) => {
    const username = cleanUsername(value);
    if (!username || username.length < 2) return;
    if (["api2", "my", "posts", "chats", "settings", "notifications", "messages"].includes(username)) return;
    out.add(username);
  };
  for (const match of raw.matchAll(/(?:^|[^a-zA-Z0-9_])@([a-zA-Z0-9_.-]{2,80})/g)) add(match[1]);
  for (const match of raw.matchAll(/href=["']\/?([a-zA-Z0-9_.-]{2,80})["']/gi)) add(match[1]);
  return [...out];
}

function normalizeSfsTarget(value, sourcePostIds = []) {
  const row = object(value);
  const ids = [row.id, row.userId, row.fanId].filter(id => id != null).map(exactFanId);
  const targetUserId = ids[0];
  const name = row.username ?? row.userName;
  if (!targetUserId || targetUserId.length > 160 || new Set(ids).size !== 1 ||
      typeof name !== "string" || !/^@?[a-zA-Z0-9_.-]{2,80}$/.test(name.trim())) return null;
  const username = cleanUsername(name);
  const identity = identityFacts({ platformDisplayName: row.name ?? row.displayName, avatarUrl: row.avatar ?? row.avatarUrl });

  const price = Object.prototype.hasOwnProperty.call(row, "subscribePriceCents")
    ? fanUsdCents(row.subscribePriceCents, "cents")
    : fanUsdCents(row.subscribePrice ?? row.subscriptionPrice ?? row.price);
  const subscribePriceCents = !foreignCurrency(row) && price !== null && price <= 2_147_483_647 ? price : null;

  let creatorFollowing = null;
  if (Object.prototype.hasOwnProperty.call(row, "subscribedBy")) {
    creatorFollowing = typeof row.subscribedBy === "boolean" ? row.subscribedBy : null;
  } else if (Object.prototype.hasOwnProperty.call(row, "subscribedByCreator")) {
    creatorFollowing = typeof row.subscribedByCreator === "boolean" ? row.subscribedByCreator : null;
  } else if (Object.prototype.hasOwnProperty.call(row, "creatorFollowing")) {
    creatorFollowing = typeof row.creatorFollowing === "boolean" ? row.creatorFollowing : null;
  }

  return {
    targetUserId,
    username,
    displayName: identity.platformDisplayName?.length <= 240 ? identity.platformDisplayName : null,
    avatarUrl: identity.avatarUrl?.length <= 1000 ? identity.avatarUrl : null,
    subscribePriceCents,
    isWantComments: typeof row.isWantComments === "boolean" ? row.isWantComments : null,
    creatorFollowing,
    sourcePostIds: [...new Set((Array.isArray(sourcePostIds) ? sourcePostIds : []).map((id) => clean(id, 160)).filter(Boolean))].slice(0, 100),
  };
}

function targetEligibility(candidate, settings, now = new Date(), { activeFollowDeliveryId = null, planningEpisodeTerminal = false } = {}) {
  if (!candidate) return "invalid_target";
  if (settings?.commentsEnabled === false && settings?.commentLikesEnabled === false) return "actions_disabled";
  if (candidate.blocked) return "blocked";
  if (candidate.ignored) return "ignored";
  if (settings.oneTargetForever && candidate.usedForever) return "used_forever";

  const observedAt = candidate.discoveryObservedAt || candidate.lastSeenAt || null;
  if (observedAt && settings?.discoveryFreshnessHours) {
    const observedMs = new Date(observedAt).getTime();
    const maxAgeMs = Number(settings.discoveryFreshnessHours) * 60 * 60_000;
    if (Number.isFinite(observedMs) && Number.isFinite(maxAgeMs) && maxAgeMs > 0 && now.getTime() - observedMs > maxAgeMs) {
      return "target_profile_stale";
    }
  }

  if (settings.freeTargetsOnly) {
    if (candidate.subscribePriceCents === null || candidate.subscribePriceCents === undefined) return "price_unknown";
    if (Number(candidate.subscribePriceCents) > 0) return "paid_target";
  }
  if (candidate.creatorFollowing === null || candidate.creatorFollowing === undefined) return "following_unknown";
  if (candidate.creatorFollowing === true) return "already_following";
  if (settings.commentsEnabled !== false) {
    if (candidate.isWantComments === null || candidate.isWantComments === undefined) return "comments_unknown";
    if (candidate.isWantComments === false) return "comments_disabled";
  }
  if (candidate.cooldownUntil && new Date(candidate.cooldownUntil).getTime() > now.getTime()) return "cooldown";
  // Planning must reject an active cycle; executing its own FOLLOW must retain
  // every eligibility guard without rejecting the queue entry it is validating.
  const ownsActiveFollow = Boolean(activeFollowDeliveryId)
    && candidate.latestDeliveryId === activeFollowDeliveryId
    && candidate.latestActionType === "SFS_FOLLOW_TARGET"
    && candidate.phase === "FOLLOW"
    && ["QUEUED", "FOLLOWING"].includes(candidate.state);
  // Only the planner/card's live episode read may discharge a stale state after
  // a proven terminal outcome. Write admission never supplies this option.
  if (!ownsActiveFollow && !planningEpisodeTerminal && ["QUEUED", "FOLLOWING", "SCANNING", "ACTING", "UNFOLLOW_DUE", "UNFOLLOWING", "RECOVERY_REQUIRED"].includes(String(candidate.state || ""))) return "active_delivery";
  return "eligible";
}

function isRealUserComment(value, { creatorRemoteId, targetUserId } = {}) {
  const row = object(value);
  const author = object(row.author ?? row.fromUser ?? row.user);
  const authorId = clean(author.id ?? row.authorId, 160);
  if (!authorId) return { eligible: false, reason: "author_missing" };
  if (authorId === clean(creatorRemoteId, 160)) return { eligible: false, reason: "own_comment" };
  if (authorId === clean(targetUserId, 160)) return { eligible: false, reason: "target_comment" };
  if (author.isPerformer === true || author.performer === true || author.isVerified === true || author.canEarn === true) return { eligible: false, reason: "performer_comment" };
  if (author.isDeleted === true || author.deleted === true) return { eligible: false, reason: "deleted_author" };
  if (row.isLiked === true || row.isFavorite === true || row.liked === true) return { eligible: false, reason: "already_liked" };
  if (row.canLike === false || row.canToggleLike === false) return { eligible: false, reason: "cannot_like" };
  const commentId = clean(row.id ?? row.commentId, 160);
  if (!commentId) return { eligible: false, reason: "comment_id_missing" };
  return { eligible: true, reason: "eligible", commentId, authorId, username: clean(author.username, 160) };
}

function classifySfsFollowEffectOwnership({ outcomeCode, result = {}, delivery = null } = {}) {
  const code = String(outcomeCode || "").trim().toLowerCase();
  const facts = object(result);
  // Cleanup ownership is intentionally stricter than desired-state/idempotency.
  // Only a positively completed SFS FOLLOW that crossed the server-owned write
  // commit boundary may authorize a future inverse UNFOLLOW. A later provider
  // readback of "followed" after an ambiguous attempt never proves who created
  // that relationship.
  if (code === "followed" && delivery?.writeCommitAt) return "OWNED";
  if (code === "already_followed") return "PREEXISTING";
  if (code === "followed_recovered" || facts.recoveredAfterAmbiguousWrite === true) return "AMBIGUOUS_UNOWNED";
  return "UNPROVEN";
}

function shouldStartSfsSagaAfterFollow(outcomeCode, result = {}, delivery = null) {
  return classifySfsFollowEffectOwnership({ outcomeCode, result, delivery }) === "OWNED";
}

function sfsTargetGenerationKey(creatorId, targetUserId, generation) {
  return `sfs_target:${creatorId}:${targetUserId}:${Math.max(1, Number(generation) || 1)}`;
}
function sfsCommentKey(creatorId, targetUserId, postId, generation) {
  return `sfs_comment:${creatorId}:${targetUserId}:${postId}:${Math.max(1, Number(generation) || 1)}`;
}
function sfsCommentLikeKey(creatorId, targetUserId, commentId, generation) {
  return `sfs_comment_like:${creatorId}:${targetUserId}:${commentId}:${Math.max(1, Number(generation) || 1)}`;
}
function sfsUnfollowKey(creatorId, targetUserId, generation) {
  return `sfs_unfollow:${creatorId}:${targetUserId}:${Math.max(1, Number(generation) || 1)}`;
}

module.exports = {
  DEFAULT_SFS_SETTINGS,
  normalizeSfsSettings,
  cleanUsername,
  extractSfsUsernames,
  normalizeSfsTarget,
  targetEligibility,
  isRealUserComment,
  classifySfsFollowEffectOwnership,
  shouldStartSfsSagaAfterFollow,
  sfsTargetGenerationKey,
  sfsCommentKey,
  sfsCommentLikeKey,
  sfsUnfollowKey,
};
