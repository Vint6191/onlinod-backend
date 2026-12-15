"use strict";

const { exactFanId, FAN_DATA_INPUT_MAX, fanInputError } = require("./fan-data-input");
function normalizedFields(fields) {
  if (!Array.isArray(fields) || !fields.length || fields.length > 32 ||
      fields.some(field => typeof field !== "string" || !field.trim() || field.length > 120))
    throw fanInputError("FAN_DATA_TARGET_FIELDS_INVALID", 400);
  return [...new Set(fields.map(field => field.trim()))].sort();
}
function commonFields(targets) {
  const first = targets[0]?.refreshFields || [];
  return targets.every(({ refreshFields }) => refreshFields.length === first.length
    && refreshFields.every((field, i) => field === first[i])) ? first : [];
}

// A page may include multiple posts of one fan. Merge requirements only
// within that fan's generation. The wire-level fan list stays bounded.
function newRefreshPlan() {
  const targets = new Map();
  return {
    add(id, fields, { generation = null, snapshotRunId = null } = {}) {
      const fanId = exactFanId(id);
      if (!fanId) throw fanInputError("FAN_DATA_ID_INVALID", 400);
      const prior = targets.get(fanId);
      if (!prior && targets.size >= FAN_DATA_INPUT_MAX) return;
      if (prior && (prior.generation !== generation || prior.snapshotRunId !== snapshotRunId))
        throw fanInputError("FAN_DATA_TARGET_GENERATION_CONFLICT", 409);
      const refreshFields = normalizedFields([...new Set([...(prior?.refreshFields || []), ...normalizedFields(fields)])]);
      targets.set(fanId, { fanId, refreshFields, generation, snapshotRunId });
    },
    result() {
      const refreshTargets = [...targets.values()];
      return { refreshFanIds: [...targets.keys()], refreshFields: commonFields(refreshTargets), refreshTargets };
    },
  };
}

function normalizeTargets(params, ids) {
  if (params.refreshTargets == null) return;
  if (!Array.isArray(params.refreshTargets) || params.refreshTargets.length !== ids.length)
    throw fanInputError("FAN_DATA_TARGET_SCOPE_INVALID", 400);
  const byId = new Map(params.refreshTargets.map(row => [exactFanId(row?.fanId), row]));
  params.refreshTargets = ids.map(fanId => {
    const target = byId.get(fanId);
    if (!target || (target.generation != null && (!Number.isSafeInteger(target.generation) || target.generation < 0))
        || (target.snapshotRunId != null && !exactFanId(target.snapshotRunId)))
      throw fanInputError("FAN_DATA_TARGET_SCOPE_INVALID", 400);
    return { fanId, refreshFields: normalizedFields(target.refreshFields),
      generation: target.generation ?? null, snapshotRunId: target.snapshotRunId ?? null };
  });
  params.refreshFields = commonFields(params.refreshTargets);
}

// Existing homogeneous jobs use the scalar fields. Explicit target lists
// must be complete. A missing address is never a request for spend alone.
function targetsFor(params = {}) {
  const byId = new Map((params.refreshTargets || []).map(item => [item.fanId, item]));
  const attempts = new Map((params.campaignRefreshAttempts || []).map(item => [item.fanId, item]));
  const shared = [...new Set(params.refreshFields || [])].sort();
  if (params.sourceDeliveryId && params.effectCausalUpperAt && !shared.length) shared.push("creatorFollowsFan");
  return id => {
    const row = byId.get(id);
    if (!row && params.refreshTargets) throw fanInputError("FAN_DATA_TARGET_SCOPE_INVALID", 400);
    return {
      refreshFields: row?.refreshFields || shared,
      generation: row?.generation ?? params.generation ?? null,
      snapshotRunId: row?.snapshotRunId ?? params.snapshotRunId ?? null,
      attempt: attempts.get(id),
    };
  };
}
module.exports = { newRefreshPlan, normalizeTargets, targetsFor, commonFields };
