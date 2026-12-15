"use strict";

const SUPPORTED_RUNTIME_EVENT_TYPES = new Set([
  "presence_online",
  "chat_message_received",
  "subscription_created",
]);

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function clean(value, max = 240) {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, max) : null;
}
const { parseFanDate } = require("./fan-date");
function isoOrNull(value) {
  return parseFanDate(value)?.toISOString() ?? null;
}

// Missing or malformed timing is different from a legacy provider event.
// Never downgrade a packet carrying partial timing into a legacy event.
function presenceTiming(event) {
  const { presenceRunId, presenceSequence, receivedAge } = event;
  if (!["receivedAt", "receivedAge", "presenceRunId", "presenceSequence"].some(key => Object.hasOwn(event, key))) {
    return { createdAt: isoOrNull(event.createdAt) };
  }
  if (typeof presenceRunId !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(presenceRunId)
    || !Number.isSafeInteger(presenceSequence) || presenceSequence <= 0
    || !Number.isSafeInteger(receivedAge) || receivedAge < 0) return null;
  // The Desktop receivedAt is diagnostic only. No local timestamp is used.
  return { presenceRunId, presenceSequence, receivedAge };
}
function idList(value, maxItems = 5_000) {
  const source = Array.isArray(value) ? value : [];
  const seen = new Set();
  const result = [];
  for (const item of source) {
    const id = clean(item, 160);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push(id);
    if (result.length >= maxItems) break;
  }
  return result;
}
function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null && item !== undefined));
}
function subscriptionRelationshipObservation(event) {
  // This is an event hint only. A fresh profile must still establish the
  // current tariff. Reject conflicting hints and unrecognised event names.
  const value = object(event.relationship).fanSubscriptionType;
  const explicit = typeof value === "string" ? value.trim().toLowerCase() : "";
  const type = typeof event.eventType === "string" ? event.eventType.trim().toLowerCase() : "";
  const paid = explicit === "paid" || type === "paid_subscribed" || event.isPaidSubscription === true;
  const free = explicit === "free" || type === "free_subscribed" || event.isFreeSubscription === true;
  const fanSubscriptionType = paid === free ? null : paid ? "paid" : "free";
  return compact({
    // The event itself proves a current subscription edge. Keep this as typed
    // relationship evidence rather than retaining any raw/private profile snapshot.
    fanSubscribesToCreator: true,
    fanSubscriptionActive: true,
    fanSubscriptionType,
  });
}

/**
 * Return the smallest server-safe event required by Automation.
 *
 * Message text, HTML, media identifiers/URLs, profile snapshots, avatars,
 * headers and raw websocket payloads are intentionally never returned.
 */
function sanitizeAutomationRuntimeEvent(raw) {
  const event = object(raw);
  const type = clean(event.type, 80);
  if (!type || !SUPPORTED_RUNTIME_EVENT_TYPES.has(type)) return null;
  const source = clean(event.source, 80) || "ws";

  if (type === "presence_online") {
    const fanIds = idList(event.fanIds || event.onlineIds);
    const timing = presenceTiming(event);
    if (!fanIds.length || !timing) return null;
    return compact({ type, source, fanIds, ...timing });
  }

  if (type === "chat_message_received") {
    const fanId = clean(event.fanId || event.dialogId, 160);
    if (!fanId) return null;
    return compact({
      type,
      source,
      fanId,
      messageId: clean(event.messageId, 240),
      createdAt: isoOrNull(event.createdAt || event.changedAt || event.ts),
    });
  }

  const fanId = clean(event.fanId || event.dialogId, 160);
  if (!fanId) return null;
  return compact({
    type,
    source,
    fanId,
    dialogId: clean(event.dialogId, 160) || fanId,
    providerEventId: clean(event.providerEventId || event.notificationId || event.externalEventId || event.eventHash, 240),
    createdAt: isoOrNull(event.createdAt || event.occurredAt || event.ts),
    relationship: subscriptionRelationshipObservation(event),
  });
}

function sanitizeAutomationRuntimeEvents(events, maxItems = 500) {
  const source = Array.isArray(events) ? events : [];
  const result = [];
  for (const raw of source) {
    const event = sanitizeAutomationRuntimeEvent(raw);
    if (!event) continue;
    result.push(event);
    if (result.length >= Math.max(1, Math.trunc(Number(maxItems) || 500))) break;
  }
  return result;
}

module.exports = {
  SUPPORTED_RUNTIME_EVENT_TYPES,
  presenceTiming,
  sanitizeAutomationRuntimeEvent,
  sanitizeAutomationRuntimeEvents,
};
