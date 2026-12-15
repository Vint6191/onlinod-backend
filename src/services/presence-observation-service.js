"use strict";

const { createHash } = require("node:crypto");
const { automationRule } = require("./automation-settings-contract");
const { presenceTiming } = require("./automation-runtime-event-contract");
const { onlineObservationFresh } = require("./bump-write-window-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { lockDbAdvisoryXact } = require("./db-transaction-service");
const { parseFanDate } = require("./fan-date");

const ttl = automationRule("bumps", "onlineObservationTtlMs");
const MAX_RUNS_PER_FAN = 128;
const MAX_FANS = 5000;

// One high water mark per device and uninterrupted clock, per fan. Retain
// every live mark even if an operator increases the TTL. A retry from an
// older process cannot acquire a new age after sleep or a restart.
function activeReceipts(value, now, incomingKeys) {
  const result = Object.create(null);
  for (const [key, receipt] of Object.entries(value || {})) {
    // Even a late retransmission of the exact same body must not be
    // interpreted as a new first delivery. Retire inactive clocks only
    // on a different clock's arrival, beyond the largest usable window.
    if (Number.isSafeInteger(receipt?.sequence)
      && (incomingKeys.has(key) || receipt.acceptedMs + ttl.max > +now)) {
      result[key] = receipt;
    }
  }
  return result;
}

async function preparePresenceObservations({agencyId, creatorId, frames, receivedAt, sourceDeviceId, db, controls}) {
  const events = [];
  const ids = new Set();
  for (const frame of frames) {
    const timing = presenceTiming(frame);
    if (!timing) continue;
    const legacy = timing.receivedAge === undefined;
    const at = legacy ? parseFanDate(timing.createdAt) : new Date(+receivedAt - timing.receivedAge);
    if (!at || (!legacy && (!sourceDeviceId || timing.receivedAge >= ttl.max))) continue;
    const key = legacy ? null : createHash("sha256")
      .update(JSON.stringify([sourceDeviceId, timing.presenceRunId])).digest("hex");
    const fanIds = [];
    for (const raw of frame.fanIds || frame.onlineIds || []) {
      const fanId = String(raw ?? "").trim().slice(0, 160);
      if (!fanId || (ids.size >= MAX_FANS && !ids.has(fanId))) continue;
      ids.add(fanId);
      fanIds.push(fanId);
    }
    if (fanIds.length) events.push({ key, sequence: timing.presenceSequence, fanIds, at });
  }
  if (!ids.size) return [];
  const receipts = new Map();
  let now = receivedAt;
  let ttlMs = ttl.default;
  const incomingKeys = new Set(events.map(event => event.key).filter(Boolean));
  if (incomingKeys.size) {
    // Lock before reading the receipts, including for fans not yet in the
    // table. The caller's realtime transaction owns both models and the mark.
    await lockDbAdvisoryXact({db, key: "presence-clock:" + creatorId});
    const existing = await db.automationBumpFanState.findMany({
      where: { agencyId, creatorId, fanId: {in: [...ids]} },
      select: { fanId: true, presenceReceipts: true },
    });
    ttlMs = (await controls()).modules.bumps.settings.onlineObservationTtlMs;
    now = await dbAuthorityNow({db});
    for (const row of existing) receipts.set(row.fanId, activeReceipts(row.presenceReceipts, now, incomingKeys));
  }

  const selected = new Map();
  for (const {key, sequence, fanIds, at} of events) {
    if (key && !onlineObservationFresh(at, ttlMs, now)) continue;
    // Explicit prior-client provider events preserve historical activity,
    // bounded by server receipt. Missing time never enters this branch.
    const observedAt = at > receivedAt ? receivedAt : at;
    for (const fanId of fanIds) {
      const previous = selected.get(fanId);
      if (key) {
        const marks = receipts.get(fanId) ?? Object.create(null);
        if ((marks[key]?.sequence ?? 0) >= sequence) continue;
        if (!marks[key] && Object.keys(marks).length >= MAX_RUNS_PER_FAN) continue;
        marks[key] = {sequence, acceptedMs: +receivedAt, observedMs: +observedAt};
        receipts.set(fanId, marks);
      }
      selected.set(fanId, {
        fanId,
        observedAt: previous && previous.observedAt > observedAt ? previous.observedAt : observedAt,
        presenceReceipts: key ? receipts.get(fanId) : previous?.presenceReceipts,
      });
    }
  }
  return [...selected.values()];
}

module.exports = { preparePresenceObservations };
