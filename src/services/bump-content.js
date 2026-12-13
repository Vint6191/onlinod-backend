"use strict";

const { AUTOMATION_RULES, validateAutomationPatch } = require("./automation-settings-contract");
const fields = AUTOMATION_RULES.bumpTemplate;

// Durable message intent, not an audit/diagnostic blob. compactJson deliberately
// truncates strings and may return {}; neither behavior is valid for a message.
function invalid(message) {
  return Object.assign(new Error(message), { code: "AUTOMATION_BUMP_CONTENT_INVALID", status: 400 });
}
const object = value => value && typeof value === "object" && !Array.isArray(value) ? value : {};

function normalizeBumpContent(input = {}) {
  const currency = require("./usd-money-contract").requireUsdCurrency(input.currency, { allowMissing: true });
  const messageText = input.messageText ?? input.text ?? "";
  // A newly selected explicit price (including Free) wins over old UI cents.
  const price = input.price !== undefined ? input.price
    : input.priceCents === undefined ? fields.price.default
      : Number.isSafeInteger(input.priceCents) ? input.priceCents / 100 : NaN;
  try {
    validateAutomationPatch("bumpTemplate", {
      message: messageText, price,
      ...(input.lockedText === undefined ? {} : { lockedText: input.lockedText }),
    });
  } catch (error) {
    // Existing clients key on this code. Keep the shared field/range metadata.
    error.code = "AUTOMATION_BUMP_CONTENT_INVALID";
    throw error;
  }
  const priceCents = Math.round(price * 100);
  const selected = input.media ?? input.mediaFiles ?? [];
  if (!Array.isArray(selected)) throw invalid("Select valid Vault media.");
  const media = [], seen = new Set();
  for (const value of selected) {
    const source = object(value), raw = { ...object(source.raw), ...source };
    const id = String(typeof value === "object" ? raw.id ?? raw.mediaId ?? raw.media_id ?? raw.fileId ?? "" : value);
    if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id)) || Number(id) <= 0)
      throw invalid("Selected media must have a valid Vault ID.");
    const canonicalId = String(Number(id));
    if (seen.has(canonicalId)) continue;
    seen.add(canonicalId);
    const files = object(raw.files);
    const thumb = String(raw.thumb || raw.thumbUrl || raw.previewUrl || object(files.thumb).url || object(files.preview).url || "");
    media.push({ id: canonicalId, type: String(raw.type || raw.mediaType || "media").slice(0, 40),
      thumb: /^https?:\/\//i.test(thumb) && thumb.length <= 4096 ? thumb : "",
      duration: Number.isFinite(Number(raw.duration)) ? Math.max(0, Number(raw.duration)) : 0 });
  }
  if (media.length > fields.mediaCount.max) throw invalid(`Select at most ${fields.mediaCount.max} media items per bump.`);
  return { schemaVersion: 1, messageText, price: priceCents / 100, priceCents, currency,
    lockedText: priceCents > 0 && (input.lockedText === true || input.paidMode === "paid_text"), media };
}

module.exports = { normalizeBumpContent };
