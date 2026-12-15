"use strict";

const { parseStrictIsoDateTime } = require("./strict-date-time");

// Fan timestamps pre-dating 1971 include the old null -> Date(0) sentinel.
// Missing data never supplies an observation. Validate the calendar before
// converting to UTC, including when no offset was supplied.
const FIRST_VALID_FAN_TIME = Date.UTC(1971, 0, 1);
const FAN_ISO = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2})(?::(\d{2}(?:\.\d{1,9})?))?(Z|[+-]\d{2}:?\d{2})?)?$/i;
function parseFanDate(value) {
  if (value instanceof Date) return value.getTime() >= FIRST_VALID_FAN_TIME ? value : null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  const text = String(value).trim();
  if (/^(?:\d{10}|\d{13})$/.test(text)) {
    const ms = Number(text) * (text.length === 10 ? 1000 : 1);
    return ms >= FIRST_VALID_FAN_TIME ? new Date(ms) : null;
  }
  const parts = FAN_ISO.exec(text);
  if (!parts) return null;
  const [, day, hourMinute = "00:00", seconds = "00", zone = "Z"] = parts;
  const offset = zone.toUpperCase().replace(/^([+-]\d\d)(\d\d)$/, "$1:$2");
  const parsed = parseStrictIsoDateTime(`${day}T${hourMinute}:${seconds}${offset}`);
  return parsed && parsed.getTime() >= FIRST_VALID_FAN_TIME ? parsed : null;
}

module.exports = { parseFanDate, FIRST_VALID_FAN_TIME };
