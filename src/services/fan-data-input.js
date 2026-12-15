"use strict";
const FAN_DATA_INPUT_MAX = 500;
function fanInputError(code, status = 413) { return Object.assign(new Error(code), { code, status }); }
function validFanText(value) {
  if (typeof value !== "string") return false;
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    if (cp < 32 || cp === 127 || (cp >= 0xd800 && cp <= 0xdfff)) return false;
  }
  return true;
}
function exactFanId(value) {
  if (typeof value === "string" ? !validFanText(value) : !Number.isSafeInteger(value) || value < 0) return null;
  const id = String(value).trim();
  return id && id.length <= 180 ? id : null;
}
function boundedFanIds(values = [], code = "FAN_DATA_REQUEST_TOO_LARGE") {
  if (!Array.isArray(values)) throw fanInputError("FAN_DATA_IDS_INVALID", 400);
  // Check raw cardinality before iteration, normalization, dedupe or hashing.
  if (values.length > FAN_DATA_INPUT_MAX) throw fanInputError(code);
  const ids = new Set();
  for (const value of values) {
    if (value === null || value === undefined || value === "") continue;
    const id = exactFanId(value);
    if (!id) throw fanInputError("FAN_DATA_ID_INVALID", 400);
    ids.add(id);
  }
  return [...ids];
}
module.exports = { FAN_DATA_INPUT_MAX, validFanText, exactFanId, boundedFanIds, fanInputError };
