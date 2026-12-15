"use strict";

const { repairFanDatePage } = require("./fan-data-authority-service");

// The owner persists this cursor and the one-time completion marker. Replaying
// an unacknowledged page is harmless. A final pass verifies that no damaged
// rows remain, including any old writer that raced the previous traversal.
async function repairFanDatesBatch({ db, cursor = null, limit = 100 }) {
  const size = Number.isInteger(limit) ? Math.max(1, Math.min(100, limit)) : 100;
  const index = cursor?.index ?? 0;
  const afterId = cursor?.afterId ?? "";
  if (!Number.isInteger(index) || typeof afterId !== "string") throw new Error("FAN_DATE_REPAIR_CURSOR_INVALID");
  const page = await repairFanDatePage(db, { index, afterId, limit: size });
  const { processed, repaired } = page;
  const verifying = cursor?.verifying === true;
  const dirty = verifying && (cursor?.dirty === true || repaired > 0);
  const nextTable = processed < size;
  const end = nextTable && page.lastTable;
  const done = end && verifying && !dirty;
  const next = end ? { verifying: true } : {
    verifying,
    index: nextTable ? index + 1 : index,
    afterId: nextTable ? "" : page.afterId,
    dirty,
  };
  return { done, processed, repaired, cursor: done ? null : next };
}

module.exports = { repairFanDatesBatch };
