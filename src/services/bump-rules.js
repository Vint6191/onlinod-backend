"use strict";

const { automationRule } = require("./automation-settings-contract");
const crypto = require("node:crypto");
const { onlineObservationFresh } = require("./bump-write-window-service");
const { normalizeUsdCurrency } = require("./usd-money-contract");

function object(value) { return value && typeof value === "object" && !Array.isArray(value) ? value : {}; }
function int(value, fallback, min, max) { const n = Number(value); return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback; }
const { parseFanDate: date } = require("./fan-date");

function htmlText(value = "") {
  const raw = String(value || "");
  if (!raw.trim()) return "";
  if (/^\s*<\w+/i.test(raw)) return raw;
  return `<p>${raw.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replace(/\r?\n/g, "</p><p>")}</p>`;
}

function mediaIds(value) {
  const rows = Array.isArray(value) ? value : [];
  const out = [];
  const seen = new Set();
  for (const item of rows) {
    const raw = typeof item === "object" && item ? (item.id ?? item.mediaId ?? item.fileId) : item;
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) continue;
    const id = Math.floor(n);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function stableFingerprint(value) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex").slice(0, 32);
}

function taskToTemplate(task) {
  const config = object(task.config);
  const triggers = object(task.triggers);
  const rules = object(task.rules);
  const mediaFiles = mediaIds(config.media || config.mediaFiles);
  const text = htmlText(config.messageText || config.text || "");
  const supportedCurrency = normalizeUsdCurrency(config.currency, { allowMissing: true }) !== null;
  const price = supportedCurrency ? Number(config.price ?? (Number(config.priceCents || 0) / 100)) || 0 : null;
  const snapshot = {
    id: task.clientId || task.id,
    serverTaskId: task.id,
    title: task.title || "Bump",
    text,
    price,
    lockedText: config.lockedText === true || config.paidMode === "paid_text",
    mediaFiles,
    previews: Array.isArray(config.previews) ? config.previews : [],
    rfGuest: Array.isArray(config.rfGuest) ? config.rfGuest : [],
    rfPartner: Array.isArray(config.rfPartner) ? config.rfPartner : [],
    rfTag: Array.isArray(config.rfTag) ? config.rfTag : [],
    triggers,
    rules,
    ...(!supportedCurrency ? { unsupportedCurrency: true } : {}),
  };
  return { ...snapshot, fingerprint: stableFingerprint(snapshot) };
}

function triggerEnabled(template, source) {
  if (template.unsupportedCurrency) return false;
  const triggers = object(template.triggers);
  if (source === "online") return triggers.fanOnline === true;
  if (source === "hidden_online") return triggers.hiddenOnlineSignal === true;
  if (source === "subscription_event") return triggers.fanSubscribed === true;
  if (source === "paid_subscriber" || source === "free_subscriber") return triggers.fanSubscribed === true || triggers.subscriber === true;
  return true;
}

function templateTiming(template, settings, source) {
  const rules = object(template.rules);
  const hidden = source === "hidden_online";
  const msPerHour = automationRule("bumps", "afterSendCooldownMs").scale;
  const hours = (key, raw, inherited) => {
    if (raw == null) return inherited;
    const field = automationRule("bumpTemplate", key);
    return int(raw, inherited / msPerHour, field.min, field.max) * msPerHour;
  };
  const sent = hours("sentCooldownHours", rules.sentCooldownHours, settings.afterSendCooldownMs);
  return {
    deleteAfterNoReplyMs: hidden
      ? hours("hiddenDeleteAfterNoReplyHours", rules.hiddenDeleteAfterNoReplyHours, settings.deleteAfterNoReplyMs)
      : hours("deleteAfterNoReplyHours", rules.deleteAfterNoReplyHours ?? rules.replyTimeoutHours, settings.deleteAfterNoReplyMs),
    afterReplyCooldownMs: Math.max(settings.afterReplyCooldownMs,
      hours("replyCooldownHours", rules.replyCooldownHours, settings.afterReplyCooldownMs)),
    afterSendCooldownMs: Math.max(settings.afterSendCooldownMs, sent, hidden
      ? hours("hiddenRetryAfterNoReplyHours", rules.hiddenRetryAfterNoReplyHours ?? rules.hiddenCadenceHours, settings.hiddenRetryIntervalMs)
      : sent),
    // Old templates with an explicit zero must remain readable.
    sameTemplateCooldownMs: hours("sameTemplateCooldownHours", rules.cooldownHours ?? rules.sameTemplateCooldownHours, settings.sameTemplateCooldownMs),
  };
}

// A pre-upgrade projection may still contain both a live Bump workflow
// and flags copied from HiddenOnlineUser. Only those copied flags are inert.
// Keep independent blocks, delivery ownership and cooldowns intact.
function bumpExclusion(fanState, source, hiddenStatus) {
  if (fanState?.metadata?.statusAuthority !== "HiddenOnlineUser") {
    if (fanState?.blocked) return "blocked";
    if (fanState?.ignored) return "ignored";
  }
  return source === "hidden_online" && ["blocked", "ignored"].includes(hiddenStatus) ? hiddenStatus : null;
}

function eligibility({ candidate, fanState, settings, source, now, hiddenStatus }) {
  if (!candidate?.fanId) return "invalid_target";
  if (!candidate.dialogId) return "missing_dialog";
  if (candidate.canReceiveChatMessage === false) return "cannot_message";
  const excluded = bumpExclusion(fanState, source, hiddenStatus);
  if (excluded) return excluded;
  if (fanState?.pendingMessageId) return "pending_reply";
  if (fanState?.cooldownUntil && fanState.cooldownUntil > now) return "fan_cooldown";
  if (source === "online") {
    const observed = date(candidate.observedAt || fanState?.lastOnlineAt);
    if (!onlineObservationFresh(observed, settings.onlineObservationTtlMs, now)) return "stale_candidate";
  }
  if (source === "hidden_online" && candidate.metadata?.lastSeenIsNull !== true) return "stale_candidate";
  return null;
}

module.exports = {
  stableFingerprint,
  taskToTemplate,
  triggerEnabled,
  templateTiming,
  eligibility,
  bumpExclusion,
};
