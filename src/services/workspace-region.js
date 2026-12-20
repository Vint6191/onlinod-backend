"use strict";

const defaults = Object.freeze({ timezone: "UTC", timeFormat: "24h", dateFormat: "DD.MM.YYYY" });

function isValidTimezone(value) {
  if (typeof value !== "string" || !value.trim() || value.length > 100 || /^[+-]/.test(value.trim())) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: value.trim() }).format(new Date(0));
    return true;
  } catch { return false; }
}

// The settings editor may show a fallback as a repair suggestion. Schedule must
// reject invalidFields before using the result to convert any local timestamps.
function parseWorkspaceRegion(rows) {
  const source = Array.isArray(rows) ? Object.fromEntries(rows.map(({ key, value }) => [key, value])) : rows || {};
  const invalidFields = [];
  const region = { ...defaults, invalidFields };
  if (Object.hasOwn(source, "timezone")) {
    const raw = source.timezone;
    const zone = typeof raw === "string" ? raw : raw?.timezone || raw?.value;
    if (isValidTimezone(zone)) region.timezone = zone.trim();
    else invalidFields.push("timezone");
  }
  if (Object.hasOwn(source, "timeFormat")) {
    if (["12h", "24h"].includes(source.timeFormat)) region.timeFormat = source.timeFormat;
    else invalidFields.push("timeFormat");
  }
  if (Object.hasOwn(source, "dateFormat")) {
    if (["DD.MM.YYYY", "MM.DD.YYYY", "YYYY-MM-DD"].includes(source.dateFormat)) region.dateFormat = source.dateFormat;
    else invalidFields.push("dateFormat");
  }
  return region;
}
module.exports = { parseWorkspaceRegion, isValidTimezone };
