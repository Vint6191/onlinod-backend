"use strict";

// Provider message identity is cumulative order history. The 200-media limit
// belongs to a single physical send and must never truncate this ledger: its
// full length also owns the next server-side manual-delivery phase.
function uniqueDeliveryMessageIds(values) {
  const ids = [];
  const seen = new Set();
  for (const value of Array.isArray(values) ? values : []) {
    const id = String(value == null ? "" : value).trim().slice(0, 220);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

module.exports = { uniqueDeliveryMessageIds };
