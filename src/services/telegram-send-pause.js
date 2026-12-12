"use strict";

const { createHash } = require("node:crypto");
const { lockTelegramAccountLifecycleRow } = require("./telegram-account-reference-authority-service");
const { audit } = require("./audit-service");

const MAX_SECONDS = 48 * 60 * 60;
const FALLBACK_SECONDS = 60;
const digest = values => createHash("sha256").update(JSON.stringify(values)).digest("hex");
const waitReason = /^(?:TELEGRAM_MESSAGING_)?(?:FLOOD_(?:(?:PREMIUM|TEST_PHONE)_)?WAIT|SLOWMODE_WAIT|TAKEOUT_INIT_DELAY|RETRY_AFTER|429|420)(?:_([+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?))?$/i;

function numeric(value) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const text = String(value).trim();
  return /^[+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(text) ? text : null;
}

// A Desktop wall-clock timestamp identifies the observation and is diagnostic
// only. The age sent on each POST accounts for time already spent offline.
function normalizeTelegramWait(input, reason) {
  const legacy = waitReason.exec(String(reason || "").trim().slice(0, 500));
  if (input == null && !legacy) return null;
  const reported = numeric(input?.seconds ?? legacy?.[1]);
  const raw = numeric(input?.rawSeconds) ?? reported;
  const number = Number(reported);
  const seconds = Number(raw) > MAX_SECONDS ? MAX_SECONDS
    : number > 0 ? Math.min(MAX_SECONDS, Math.ceil(number)) : FALLBACK_SECONDS;
  const receivedAtMs = Number.isSafeInteger(input?.receivedAtMs) && input.receivedAtMs > 0 ? input.receivedAtMs : null;
  const elapsedMs = receivedAtMs && Number.isSafeInteger(input?.elapsedMs) && input.elapsedMs >= 0
    ? Math.min(input.elapsedMs, MAX_SECONDS * 1000) : 0;
  return { seconds, receivedAtMs, elapsedMs, rawSeconds: raw?.slice(0, 1024) ?? null };
}

function sendPause(account, now) {
  const until = account?.sendPauseUntil && new Date(account.sendPauseUntil);
  if (!until || !(until > now)) return null;
  return { reason: "FLOOD_WAIT", until: until.toISOString(), serverNow: now.toISOString() };
}

function assertSendAllowed(account, now) {
  const pause = sendPause(account, now);
  if (pause) throw Object.assign(new Error(`Telegram FLOOD_WAIT: sending paused until ${pause.until}`),
    { status: 409, code: "TELEGRAM_SEND_PAUSED", meta: { sendPause: pause } });
}

function attemptKey(row, { deviceId, claimToken }) {
  return digest([row.agencyId, row.id, row.creatorId, row.accountId, row.kind, deviceId, claimToken]);
}

function isSavedTelegramWait(row, claim) {
  return !!row?.providerWait?.attempt && row.providerWait.attempt === attemptKey(row, claim);
}

// The caller owns the account UPDATE lock, also used by runtime handoff.
// Claim and begin hold the corresponding SHARE lock until admission commits.
async function recordAccountWait({ db, agencyId, accountId, deviceId, wait, now, account, attempt }) {
  const key = digest([agencyId, accountId, deviceId, wait.receivedAtMs ?? attempt, wait.seconds]);
  if (account?.sendPauseObservation?.key === key) return account.sendPauseObservation;
  const until = new Date(+now + wait.seconds * 1000 - wait.elapsedMs);
  const observation = { ...wait, key, until: until.toISOString(), serverReceivedAt: now.toISOString() };
  if (account && (!account.sendPauseUntil || until > account.sendPauseUntil)) {
    const changed = await db.agencyTelegramMtprotoAccount.updateMany({
      where: { id: accountId, agencyId }, data: { sendPauseUntil: until, sendPauseObservation: observation },
    });
    if (changed.count !== 1) throw Object.assign(new Error("Telegram pause could not be saved"),
      { code: "TELEGRAM_PAUSE_ACCOUNT_CHANGED", status: 409 });
  }
  return observation;
}

async function recordDeliveryWait({ db, row, deviceId, claimToken, wait, now }) {
  const claim = { deviceId, claimToken };
  if (isSavedTelegramWait(row, claim)) return;
  const { agencyId, accountId } = row;
  // Serialize against a concurrent ACK replay or handoff before re-reading
  // the fact. Do not recreate a retired account to settle a late receipt.
  await lockTelegramAccountLifecycleRow({ agencyId, accountId, db });
  const current = await db.telegramDeliveryIntent.findFirst({ where: { id: row.id, agencyId } });
  if (isSavedTelegramWait(current, claim)) return;
  const account = await db.agencyTelegramMtprotoAccount.findFirst({
    where: { id: accountId, agencyId }, select: { sendPauseUntil: true, sendPauseObservation: true },
  });
  const attempt = attemptKey(row, claim);
  const observation = await recordAccountWait({ db, agencyId, accountId, deviceId, wait, now, account, attempt });
  const saved = await db.telegramDeliveryIntent.updateMany({
    where: { agencyId, id: row.id, accountId, claimRevision: row.claimRevision, claimTokenHash: row.claimTokenHash,
      deviceId: row.deviceId, state: { in: ["CLAIMED", "COMMITTING", "RECONCILE_REQUIRED", "CONFIRMED"] } },
    data: { providerWait: { ...observation, attempt, claimRevision: row.claimRevision } },
  });
  if (saved.count !== 1) throw Object.assign(new Error("Telegram delivery changed while saving wait"),
    { code: "TELEGRAM_PAUSE_CLAIM_CHANGED", status: 409 });
  // The intent shows the latest observed wait. Retain each attempt's diagnostics
  // separately, including shorter waits superseded by another account deadline.
  await audit({ agencyId, action: "custom_order.telegram_send_paused", targetType: "TelegramDeliveryIntent",
    targetId: row.id, db, required: true, metadata: { accountId, claimRevision: row.claimRevision,
      receivedAtMs: wait.receivedAtMs, seconds: wait.seconds, reportedSeconds: wait.rawSeconds,
      until: observation.until, serverReceivedAt: observation.serverReceivedAt } });
}

module.exports = { normalizeTelegramWait, sendPause, assertSendAllowed, isSavedTelegramWait, recordDeliveryWait, recordAccountWait };
