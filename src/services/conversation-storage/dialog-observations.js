"use strict";
const { createHmac, timingSafeEqual } = require("node:crypto");
const c = require("./common");
const { decimalUsdCents, integerUsdCents, usdAmountFromCents } = require("../currency-contract");

// DB time at read admission, never the time the response arrived. A scope
// keeps one internal key, not an ever growing table of outstanding requests.
const CLOCK_SQL = "(extract(epoch FROM clock_timestamp()) * 1000000)::bigint";
const iso = (revision) => new Date(Math.floor(Number(revision) / 1000)).toISOString();
function sign(scope, ctx, dialog, revision, episode, cursor, message) {
  return createHmac("sha256", scope.observation_key)
    .update(
      JSON.stringify([
        "dialog-read-v2",
        ctx.scopeId,
        scope.epoch,
        ctx.deviceId,
        dialog,
        revision,
        episode || null,
        cursor || null,
        message || null,
      ])
    )
    .digest();
}
async function issueObservation(db, ctx, input, scope) {
  const dialog = c.platformId(input.dialogId);
  if (input.storageEpoch) c.check(input.storageEpoch === scope.epoch, "HISTORY_INPUT_CONFLICT");
  if (input.episode) c.text(input.episode);
  if (input.cursor) c.platformId(input.cursor);
  if (input.messageId) c.platformId(input.messageId);
  if (!scope.observation_key) {
    scope = await c.one(
      db,
      `UPDATE dialog_archive_scope
      SET observation_key=coalesce(observation_key,$3::uuid)
      WHERE scope_id=$1::text AND epoch=$2::text RETURNING observation_key,epoch,(extract(epoch FROM clock_timestamp()) * 1000000)::bigint AS db_us`,
      ctx.scopeId,
      scope.epoch,
      c.randomUUID()
    );
    c.check(scope, "HISTORY_INPUT_CONFLICT");
  }
  const revision = String(scope.db_us);
  const mac = sign(scope, ctx, dialog, revision, input.episode, input.cursor, input.messageId);
  return { observedAt: iso(revision), storageEpoch: scope.epoch, observationId: revision + "." + mac.toString("hex") };
}
function verifyObservation(scope, ctx, dialog, observation, frontier, messageId) {
  if (observation == null) return null;
  const match =
    typeof observation.observationId === "string" && /^(\d{15,17})\.([a-f0-9]{64})$/.exec(observation.observationId);
  c.check(
    match &&
      observation.storageEpoch === scope.epoch &&
      scope.observation_key &&
      iso(match[1]) === observation.observedAt,
    "DIALOG_OBSERVATION_INVALID",
    409
  );
  const revision = match[1],
    mac = Buffer.from(match[2], "hex");
  const check = (episode, cursor, message) =>
    timingSafeEqual(mac, sign(scope, ctx, dialog, revision, episode, cursor, message));
  // An admission before the first request can itself supply the episode ID.
  c.check(
    check(frontier?.episode, frontier?.cursor, messageId) ||
      (frontier && !frontier.cursor && frontier.episode === observation.observedAt && check(null, null, null)),
    "DIALOG_OBSERVATION_INVALID",
    409
  );
  return revision;
}

// Live observations have no page cursor. Only a transport age from the same
// running monotonic clock may order them. In particular, ignore receivedAt
// and the historical desktop providerPurchaseObservedAt for this purpose.
function liveRevision(ctx, dbUs) {
  const age = ctx.observationAgeMs;
  if (ctx.ageIsContinuous !== true || !Number.isFinite(age) || age < 0 || age > 86400000) return null;
  return String(BigInt(dbUs) - BigInt(Math.ceil(age * 1000)));
}

// A direct write has no provider precedence rule. Verify it only for new
// commands so an old, already applied payload can still retrieve its receipt.
function assertDirectPrice(raw) {
  if (raw.isFree === undefined) return;
  const cents = raw.priceCents == null ? decimalUsdCents(raw.price) : integerUsdCents(raw.priceCents);
  c.check(typeof raw.isFree === "boolean" && (cents == null || raw.isFree === (cents === 0)), "DIALOG_PRICE_INVALID", 400);
}

function normalizeMoney(raw) {
  const fields = raw.presentFields;
  if (fields !== undefined)
    c.check(Array.isArray(fields) && fields.every((key) => typeof key === "string"), "DIALOG_FIELDS_INVALID", 400);
  const amount = raw.price == null ? null : decimalUsdCents(raw.price);
  const cents = raw.priceCents == null ? null : integerUsdCents(raw.priceCents);
  c.check(
    (raw.price == null || (amount != null && amount >= 0 && /^\d+(?:\.\d{1,2})?$/.test(String(raw.price).trim()))) &&
      (raw.priceCents == null || (cents != null && cents >= 0)) &&
      (cents == null || amount == null || cents === amount),
    "DIALOG_PRICE_INVALID",
    400
  );
  // Desktop 268 sent a zero for both missing and genuinely free messages.
  c.check(raw.currency == null || raw.currency === "USD", "DIALOG_PRICE_INVALID", 400);
  const quoted = raw.isFree === true ? 0 : (cents ?? amount);
  const known =
    !raw.priceConflict &&
    (fields === undefined || fields.includes("price")) &&
    (quoted !== 0 || raw.isFree === true || (fields?.includes("price") && raw.isFree !== false));
  const priceCents = known ? quoted : null;
  const conflict = raw.priceConflict === true || (quoted === 0 && raw.isFree === false);
  const explicit =
    typeof raw.opened === "boolean" || raw.opened === 0 || raw.opened === 1 || typeof raw.providerOpened === "boolean";
  c.check(
    !(raw.providerPurchaseObservedAt || fields?.includes("opened")) || explicit,
    "DIALOG_PURCHASE_OBSERVATION_VALUE_REQUIRED",
    400
  );
  if (raw.providerPurchaseObservedAt) c.iso(raw.providerPurchaseObservedAt);
  const seen = fields
    ? fields.includes("opened")
    : typeof raw.providerOpened === "boolean" || !!raw.providerPurchaseObservedAt || !!raw.opened;
  const providerOpened =
    seen && explicit
      ? typeof raw.providerOpened === "boolean"
        ? raw.providerOpened
        : raw.opened === true || raw.opened === 1
      : null;
  return {
    priceCents,
    price: usdAmountFromCents(priceCents),
    ...(conflict ? { priceConflict: true } : {}),
    providerOpened,
    opened: providerOpened == null ? null : Number(providerOpened),
  };
}
function moneyOf(old) {
  if (!old) return {};
  const v2 = old.data.moneyVersion === 2;
  const priceCents = old.price_cents == null || (!v2 && Number(old.price_cents) === 0) ? null : Number(old.price_cents);
  const providerOpened = v2
    ? (old.data.providerOpened ?? null)
    : old.provider_opened
      ? true
      : old.provider_observed_at
        ? false
        : null;
  return {
    priceCents,
    price: usdAmountFromCents(priceCents),
    providerOpened,
    opened: old.canonical_opened || providerOpened ? 1 : providerOpened === false ? 0 : null,
  };
}
const compare = (a, b) => (BigInt(a || 0) > BigInt(b || 0) ? 1 : BigInt(a || 0) < BigInt(b || 0) ? -1 : 0);
function mergePurchase(old, next, proof, revision, dbUs) {
  let provider = moneyOf(old).providerOpened ?? null;
  let stamp = old?.data.providerRevision || null;
  let observedAt = stamp ? iso(stamp) : null;
  let conflict = old?.data.providerConflict === true;
  let canonical = old?.canonical_opened || false,
    canonicalRevision = String(old?.canonical_revision || 0);
  if (proof?.kind === "canonical" && compare(proof.revision, canonicalRevision) > 0) {
    canonical = proof.opened === true;
    canonicalRevision = String(proof.revision);
  }
  if (proof?.kind === "canonical" && proof.providerPurchaseObservation?.observation)
    proof = { kind: "provider", opened: proof.providerPurchaseObservation.opened };
  if (proof?.kind === "provider" && typeof proof.opened === "boolean") {
    const newer = compare(revision, stamp);
    if (provider == null || newer > 0 || (!stamp && !provider && proof.opened)) {
      provider = proof.opened;
      stamp = revision;
      observedAt = iso(stamp || dbUs);
      conflict = false;
    } else if ((!newer || (!revision && proof.live)) && provider !== proof.opened) {
      // Equal or unordered conflicting indications cannot negate a payment.
      conflict = true;
    }
  }
  if (provider != null && !observedAt)
    observedAt = old?.provider_observed_at ? c.iso(old.provider_observed_at) : iso(dbUs);
  Object.assign(next, {
    moneyVersion: 2,
    providerOpened: provider,
    providerRevision: stamp,
    providerConflict: conflict,
    purchaseConflict: conflict || next.priceConflict === true,
    opened: canonical || provider ? 1 : provider === false ? 0 : null,
  });
  next.presentFields = [
    "createdAt",
    "text",
    "mediaIds",
    ...(next.changedAt ? ["changedAt"] : []),
    ...(next.priceCents != null ? ["price"] : []),
    ...(next.opened != null ? ["opened"] : []),
  ];
  return {
    providerOpened: provider === true,
    providerObservedAt: observedAt,
    canonicalOpened: canonical,
    canonicalRevision,
  };
}

function mergeContent(old, candidate, raw, changeFields, revision) {
  const fields = raw.presentFields ?? changeFields;
  const present = (key) => (!fields || fields.includes(key)) && (!changeFields || changeFields.includes(key));
  const prior = old?.data;
  const next = old ? { ...prior, ...moneyOf(old) } : { ...candidate };
  const baseChange = prior?.changedAt || null;
  const changed = candidate.changedAt;
  // Order text, attachments and price separately. A sparse update never
  // advances the version of a field it did not observe.
  function newer(key) {
    if (!old) return true;
    const prev = prior[key + "Revision"];
    const prevChange = Object.hasOwn(prior, key + "ChangedAt") ? prior[key + "ChangedAt"] : baseChange;
    if (compare(revision, prev) < 0) return false;
    if (changed && prevChange && changed !== prevChange) return changed > prevChange;
    if (changed && !prevChange && changed > candidate.createdAt && compare(revision, prev) >= 0) return true;
    if (!changed && prevChange && prevChange > prior.createdAt) return false;
    return compare(revision, prev) > 0;
  }
  function remember(key) {
    next[key + "Revision"] = revision;
    next[key + "ChangedAt"] = changed ?? prior?.[key + "ChangedAt"] ?? null;
  }
  if (
    candidate.priceCents != null &&
    present("price") &&
    ((next.priceCents == null && !prior?.priceConflict) || newer("price"))
  ) {
    next.priceCents = candidate.priceCents;
    next.price = candidate.price;
    next.priceConflict = false;
    remember("price");
  } else if (!old) {
    next.price = next.priceCents = null;
  }
  const sameBasis =
    old &&
    compare(revision, prior.priceRevision) === 0 &&
    changed === (Object.hasOwn(prior, "priceChangedAt") ? prior.priceChangedAt : baseChange);
  if (sameBasis && present("price") && candidate.priceCents != null && next.priceCents !== candidate.priceCents)
    next.priceConflict = true;
  if (candidate.priceConflict && (newer("price") || sameBasis)) {
    next.priceConflict = true;
    remember("price");
  }
  if (present("text") && (newer("text") || (!next.text && !prior?.textRevision))) {
    next.text = candidate.text;
    remember("text");
  } else if (!old) next.text = "";
  if (present("mediaIds") && newer("media")) {
    next.mediaIds = candidate.mediaIds;
    remember("media");
  } else if (!old) {
    next.mediaIds = [];
    delete next.mediaEvidence;
  }
  if (changed && (!baseChange || changed > baseChange) && (!prior || newer("text") || newer("price")))
    next.changedAt = changed;
  if (old && !present("createdAt")) next.createdAt = c.iso(old.created_at);
  return { next, observeMedia: present("mediaIds"), observeProvider: present("opened") };
}
function unknownCount(m, includeLegacy = false) {
  // v1 rows have no contribution to the v2 day column. They are counted
  // separately at read time until a real observation upgrades the record.
  return Number(
    m?.sender === "creator" &&
      (includeLegacy || m.moneyVersion === 2) &&
      (m.priceCents == null || m.opened == null || m.purchaseConflict === true)
  );
}
module.exports = {
  CLOCK_SQL,
  iso,
  issueObservation,
  verifyObservation,
  liveRevision,
  assertDirectPrice,
  normalizeMoney,
  moneyOf,
  mergePurchase,
  mergeContent,
  unknownCount,
};
