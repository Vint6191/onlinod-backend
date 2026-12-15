"use strict";

// Service the durable recheck queue from the existing campaign lane. Reserve
// a small fraction of its time so a continuous promotion backlog cannot starve it.
async function runCampaignFanRefreshPromotionMaintenance(options) {
  const { db, maxRuntimeMs = 8000 } = options;
  const reserve = Math.min(1500, Math.floor(maxRuntimeMs / 4));
  const promotion = require("./campaign-fan-refresh-queue-service");
  const totals = await promotion.runCampaignFanRefreshPromotionMaintenance({
    ...options, maxRuntimeMs: maxRuntimeMs - reserve,
  });
  try {
    const { maintainRelationshipRechecks } = require("./fan-relationship-recheck");
    const relationshipRechecks = await maintainRelationshipRechecks({ db, limit: 5, maxRuntimeMs: reserve });
    return { ...totals, relationshipRechecks };
  } catch {
    // Promotion has already committed. Outstanding rechecks remain durable.
    return { ...totals, relationshipRecheckError: "FAN_RECHECK_MAINTENANCE_FAILED" };
  }
}
module.exports = { runCampaignFanRefreshPromotionMaintenance };
