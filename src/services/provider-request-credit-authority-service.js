"use strict";

const { runDbTransaction } = require("./db-transaction-service");
const logger = require("../utils/logger");

const PROVIDER_GATE_COOLDOWN_PROTOCOL = "OF_GATE_429_V1";
const PROVIDER_GATE_REPORT_GRACE_MS = 24 * 60 * 60 * 1000;
const PROVIDER_GATE_PERMIT_RETENTION_MS = 48 * 60 * 60 * 1000;
const PROVIDER_GATE_RATE_LIMIT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const PROVIDER_GATE_MAX_COOLDOWN_MS = 24 * 60 * 60 * 1000;

// The legacy row is retained only to acknowledge a permit issued before cutover.
const LEGACY_PROVIDER_GATE_STATE_ID = "of-global";
function providerGateStateId(creatorId) {
  const id = clean(creatorId, 200);
  if (!id) throw Object.assign(new Error("Creator gate scope is required"), { code: "OF_PROVIDER_GATE_SCOPE_REQUIRED" });
  return `of-creator:${id}`;
}
const PROVIDER_GATE_POLL_MS = Math.max(100, Math.min(2_000, Number.parseInt(process.env.OF_PROVIDER_GATE_POLL_MS || "250", 10) || 250));
const PROVIDER_GATE_PERMIT_TTL_MS = Math.max(5_000, Math.min(60_000, Number.parseInt(process.env.OF_PROVIDER_GATE_PERMIT_TTL_MS || "15000", 10) || 15_000));
const PROVIDER_GATE_WAITER_LEASE_MS = Math.max(10_000, Math.min(60_000, Number.parseInt(process.env.OF_PROVIDER_GATE_WAITER_LEASE_MS || "20000", 10) || 20_000));
const PROVIDER_GATE_WAITER_HEARTBEAT_MS = Math.max(2_000, Math.min(Math.floor(PROVIDER_GATE_WAITER_LEASE_MS / 2), Number.parseInt(process.env.OF_PROVIDER_GATE_WAITER_HEARTBEAT_MS || "5000", 10) || 5_000));
const { PROVIDER_GATE_MAX_PENDING, PROVIDER_GATE_HEARTBEAT_BATCH_SIZE } = require("./provider-gate-resource-limits");
const PROVIDER_GATE_FAIRNESS_GENERATION = "creator_provider_gate_v1";
const PROVIDER_GATE_FAIRNESS_STATES = Object.freeze(["ACTIVE"]);

// Preserve the A11 weighted user-facing priority policy, but make the cursor
// PostgreSQL-owned so two Backend replicas cannot each restart the cycle.
const PROVIDER_GATE_PRIORITY_CYCLE = Object.freeze([
  "critical_write", "critical_write", "critical_write",
  "interactive", "interactive",
  "realtime",
  "normal",
  "background",
]);
// Background provider work has its own durable credit cycle. Campaign frontier
// and FanData receive two shares because they are the causal freshness drain;
// directory discovery is independently SLA/admission bounded by A10, while
// unrelated background reads retain a guaranteed turn.
const PROVIDER_GATE_BACKGROUND_CATEGORY_CYCLE = Object.freeze([
  "campaign_frontier",
  "fan_data",
  "campaign_frontier",
  "fan_data",
  "background_other",
  "campaign_directory",
]);
const ALLOWED_PRIORITIES = new Set([...new Set(PROVIDER_GATE_PRIORITY_CYCLE)]);
const ALLOWED_BACKGROUND_CATEGORIES = new Set([...new Set(PROVIDER_GATE_BACKGROUND_CATEGORY_CYCLE)]);

const PROVIDER_GATE_HEAD_PAGE_SIZE = 32;
const PROVIDER_GATE_BUCKETS = Object.freeze([
  ...[...ALLOWED_PRIORITIES].filter(priority => priority !== "background").map(priority => Object.freeze({ priority, category: "default" })),
  ...[...ALLOWED_BACKGROUND_CATEGORIES].map(category => Object.freeze({ priority: "background", category })),
]);

function clean(value, max = 240) {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, max) : null;
}
function asDate(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}
function asNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}
function minDate(left, right) {
  const a = asDate(left);
  const b = asDate(right);
  if (!a) return b;
  if (!b) return a;
  return a.getTime() <= b.getTime() ? a : b;
}
function normalizePriority(value) {
  const text = clean(value, 40);
  return text && ALLOWED_PRIORITIES.has(text) ? text : "normal";
}
function normalizeCategory(value, priority) {
  if (priority !== "background") return "default";
  const text = clean(value, 80);
  return text && ALLOWED_BACKGROUND_CATEGORIES.has(text) ? text : "background_other";
}
function assertDurableClient(db) {
  if (typeof db?.$transaction !== "function" || typeof db?.$queryRawUnsafe !== "function") {
    const error = new Error("Durable provider gate requires PostgreSQL transaction/raw-query support");
    error.code = "OF_PROVIDER_DURABLE_GATE_UNAVAILABLE";
    error.status = 503;
    throw error;
  }
}
async function ensureStateRow(db, creatorId) {
  // Prisma timestamp columns store UTC wall time. These single-statement
  // writes also run outside the commit kernel's transaction-local UTC scope,
  // so they must not inherit a pooled connection's session timezone.
  await db.$queryRawUnsafe(`
    INSERT INTO "OfProviderRequestGateState" (
      "id", "revision", "priorityCursor", "backgroundCategoryCursor", "scopeCreatorId",
      "fairnessGeneration", "fairnessActivationState",
      "createdAt", "updatedAt"
    ) VALUES ($1, 0, 0, 0, $3, $2, 'ACTIVE', (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'), (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'))
    ON CONFLICT ("id") DO NOTHING
  `, providerGateStateId(creatorId), PROVIDER_GATE_FAIRNESS_GENERATION, clean(creatorId, 200));
}
async function lockedState(db, creatorId, stateId = providerGateStateId(creatorId)) {
  const rows = await db.$queryRawUnsafe(`
    SELECT
      s."id",
      s."activePermitId",
      s."activeOwnerInstanceId",
      s."activeAgencyId",
      s."activeCreatorId",
      s."activeDeviceId",
      s."activeCapability",
      s."activePriority",
      s."activeCategory",
      s."activeIntervalMs",
      s."activeGrantedAt",
      s."activeExpiresAt",
      s."nextAllowedAt",
      s."providerCooldownUntil",
      s."providerCooldownEventAt",
      s."providerCooldownDeviceId",
      s."providerCooldownUserId",
      s."providerCooldownRetryAfter",
      s."providerCooldownPermitId",
      s."revision",
      s."lastStartedAt",
      s."lastStartedCreatorId",
      s."lastStartedDeviceId",
      s."priorityCursor",
      s."backgroundCategoryCursor",
      s."fairnessGeneration",
      s."fairnessActivationState",
      s."usageWindowStartedAt",
      s."usageTotalStarts",
      s."usageCriticalWriteStarts",
      s."usageInteractiveStarts",
      s."usageRealtimeStarts",
      s."usageNormalStarts",
      s."usageCampaignDirectoryStarts",
      s."usageCampaignFrontierStarts",
      s."usageFanDataStarts",
      s."usageBackgroundOtherStarts",
      s."usageUnclassifiedStarts",
      clock_timestamp() AS "authorityNow"
    FROM "OfProviderRequestGateState" s
    WHERE s."id" = $1
    FOR UPDATE
  `, stateId);
  const row = Array.isArray(rows) ? rows[0] : rows;
  if (!row) {
    const error = new Error("Durable creator provider gate is missing");
    error.code = "OF_PROVIDER_GATE_STATE_MISSING";
    error.status = 503;
    throw error;
  }
  return row;
}
function exactPermitMatch(row, input) {
  return Boolean(
    clean(row?.activePermitId, 200) === clean(input?.permitId, 200) &&
    clean(row?.activeAgencyId, 200) === clean(input?.agencyId, 200) &&
    clean(row?.activeCreatorId, 200) === clean(input?.creatorId, 200) &&
    clean(row?.activeDeviceId, 200) === clean(input?.deviceId, 200) &&
    clean(row?.activeCapability, 40) === clean(input?.capability, 40)
  );
}
function normalizeFairnessActivationState(value) {
  const state = String(value || "UNAVAILABLE").trim().toUpperCase();
  return PROVIDER_GATE_FAIRNESS_STATES.includes(state) ? state : "UNAVAILABLE";
}
function fairnessAuthorityFromRow(row) {
  return {
    generation: clean(row?.fairnessGeneration, 120) || null,
    activationState: normalizeFairnessActivationState(row?.fairnessActivationState),
    authorityNow: asDate(row?.authorityNow),
  };
}
function cycleChoice(cycle, cursorValue, available) {
  if (!available.size) return null;
  const start = Math.max(0, Math.floor(asNumber(cursorValue, 0))) % cycle.length;
  for (let step = 0; step < cycle.length; step += 1) {
    const index = (start + step) % cycle.length;
    const key = cycle[index];
    if (available.has(key)) return { key, index, nextCursor: (index + 1) % cycle.length };
  }
  return null;
}

async function readProviderGateFairnessAuthority({ db, creatorId, forUpdate = false } = {}) {
  assertDurableClient(db);
  if (forUpdate) {
    await ensureStateRow(db, creatorId);
    return fairnessAuthorityFromRow(await lockedState(db, creatorId));
  }
  await ensureStateRow(db, creatorId);
  const rows = await db.$queryRawUnsafe(`
    SELECT
      s."fairnessGeneration", s."fairnessActivationState", clock_timestamp() AS "authorityNow"
    FROM "OfProviderRequestGateState" s
    WHERE s."id"=$1
    LIMIT 1
  `, providerGateStateId(creatorId));
  const row = Array.isArray(rows) ? rows[0] : rows;
  if (!row) throw Object.assign(new Error("Durable creator provider gate is missing"), { code: "OF_PROVIDER_GATE_STATE_MISSING", status: 503 });
  return fairnessAuthorityFromRow(row);
}

async function readProviderGateFairnessDbFenceStatus(db) {
  if (typeof db?.$queryRawUnsafe !== "function") return { supported: false, ready: false, functionProofValid: false, triggerReady: false };
  const rows = await db.$queryRawUnsafe(`
    SELECT t.tgname AS "triggerName", t.tgenabled AS "enabled", p.proname AS "functionName",
           pg_get_functiondef(p.oid) AS "functionDefinition", pg_get_triggerdef(t.oid, true) AS "triggerDefinition"
    FROM pg_trigger t
    JOIN pg_proc p ON p.oid=t.tgfoid
    JOIN pg_class c ON c.oid=t.tgrelid
    JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE NOT t.tgisinternal AND n.nspname=current_schema()
      AND c.relname='OfProviderRequestGateState' AND t.tgname='onlinod_provider_gate_waiter_registration'
  `);
  const row = Array.isArray(rows) ? rows[0] : rows;
  const fn = String(row?.functionDefinition || "");
  const enabled = String(row?.enabled || "").toUpperCase();
  const functionProofValid = fn.includes('OfProviderRequestGateWaiter') && fn.includes('ONLINOD_PROVIDER_GATE_WAITER_REQUIRED');
  const triggerReady = Boolean(row && ["O", "A"].includes(enabled) && String(row?.functionName || "") === "onlinod_enforce_provider_gate_waiter_registration");
  return { supported: true, ready: triggerReady && functionProofValid, functionProofValid, triggerReady, enabled: row?.enabled || null };
}

async function registerDurableProviderWaiter({
  db,
  waiterId,
  ownerInstanceId,
  agencyId,
  creatorId,
  deviceId,
  capability,
  priority,
  category,
  operation,
  source,
  waiterTtlMs = PROVIDER_GATE_WAITER_LEASE_MS,
} = {}) {
  assertDurableClient(db);
  const normalizedPriority = normalizePriority(priority);
  const normalized = {
    waiterId: clean(waiterId, 200),
    ownerInstanceId: clean(ownerInstanceId, 200),
    agencyId: clean(agencyId, 200),
    creatorId: clean(creatorId, 200),
    deviceId: clean(deviceId, 200),
    capability: clean(capability, 40),
    priority: normalizedPriority,
    category: normalizeCategory(category, normalizedPriority),
    operation: clean(operation, 160) || "unknown",
    source: clean(source, 240),
  };
  if (!normalized.waiterId || !normalized.ownerInstanceId || !normalized.agencyId || !normalized.creatorId || !normalized.deviceId || !normalized.capability) {
    const error = new Error("Durable provider waiter scope is incomplete");
    error.code = "OF_PROVIDER_GATE_WAITER_SCOPE_REQUIRED";
    throw error;
  }
  const ttlMs = Math.max(5_000, Math.min(60_000, Math.floor(asNumber(waiterTtlMs, PROVIDER_GATE_WAITER_LEASE_MS))));
  const rows = await db.$queryRawUnsafe(`
    INSERT INTO "OfProviderRequestGateWaiter" (
      "waiterId", "ownerInstanceId", "agencyId", "creatorId", "deviceId", "capability",
      "priority", "category", "operation", "source", "enqueuedAt", "leaseUntil", "createdAt", "updatedAt"
    ) VALUES (
      $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,
      (clock_timestamp() AT TIME ZONE 'UTC'), (clock_timestamp() AT TIME ZONE 'UTC') + ($11::bigint * INTERVAL '1 millisecond'),
      (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'), (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    )
    ON CONFLICT ("waiterId") DO UPDATE SET
      "leaseUntil" = (clock_timestamp() AT TIME ZONE 'UTC') + ($11::bigint * INTERVAL '1 millisecond'),
      "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    WHERE "OfProviderRequestGateWaiter"."ownerInstanceId" = EXCLUDED."ownerInstanceId"
      AND "OfProviderRequestGateWaiter"."agencyId" = EXCLUDED."agencyId"
      AND "OfProviderRequestGateWaiter"."creatorId" = EXCLUDED."creatorId"
      AND "OfProviderRequestGateWaiter"."deviceId" = EXCLUDED."deviceId"
      AND "OfProviderRequestGateWaiter"."capability" = EXCLUDED."capability"
    RETURNING "ticket", "enqueuedAt", "leaseUntil", "priority", "category"
  `,
  normalized.waiterId, normalized.ownerInstanceId, normalized.agencyId, normalized.creatorId,
  normalized.deviceId, normalized.capability, normalized.priority, normalized.category,
  normalized.operation, normalized.source, ttlMs);
  const row = Array.isArray(rows) ? rows[0] : rows;
  if (!row) {
    const error = new Error("Durable provider waiter identity collided with another scope");
    error.code = "OF_PROVIDER_GATE_WAITER_COLLISION";
    error.status = 409;
    throw error;
  }
  return {
    waiterId: normalized.waiterId,
    ticket: row.ticket,
    priority: clean(row.priority, 40) || normalized.priority,
    category: clean(row.category, 80) || normalized.category,
    enqueuedAt: asDate(row.enqueuedAt),
    leaseUntil: asDate(row.leaseUntil),
  };
}

async function heartbeatDurableProviderWaiters({ db, ownerInstanceId, waiterIds, waiterTtlMs = PROVIDER_GATE_WAITER_LEASE_MS } = {}) {
  assertDurableClient(db);
  const normalizedOwner = clean(ownerInstanceId, 200);
  const ids = [...new Set((Array.isArray(waiterIds) ? waiterIds : []).map((value) => clean(value, 200)).filter(Boolean))];
  if (!normalizedOwner || !ids.length) return { touched: 0 };
  if (ids.length > PROVIDER_GATE_MAX_PENDING) throw Object.assign(new Error("Provider waiter heartbeat exceeds bounded admission"), { code: "OF_PROVIDER_GATE_HEARTBEAT_CAPACITY" });
  const ttlMs = Math.max(5_000, Math.min(60_000, Math.floor(asNumber(waiterTtlMs, PROVIDER_GATE_WAITER_LEASE_MS))));
  // At most four bounded transactions, independently attempted. A failed/slow
  // prefix must not prevent the tail from renewing on every heartbeat forever.
  // Expired rows are never resurrected, and another replica's rows are untouched.
  const batches = [];
  for (let offset = 0; offset < ids.length; offset += PROVIDER_GATE_HEARTBEAT_BATCH_SIZE) {
    const batch = ids.slice(offset, offset + PROVIDER_GATE_HEARTBEAT_BATCH_SIZE);
    batches.push(runDbTransaction(db, async (tx) => {
      const rows = await tx.$queryRawUnsafe(`
    UPDATE "OfProviderRequestGateWaiter"
    SET
      "leaseUntil" = (clock_timestamp() AT TIME ZONE 'UTC') + ($3::bigint * INTERVAL '1 millisecond'),
      "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
    WHERE "ownerInstanceId" = $1
      AND "waiterId" IN (SELECT jsonb_array_elements_text($2::jsonb))
      AND "leaseUntil" > (clock_timestamp() AT TIME ZONE 'UTC')
    RETURNING "waiterId"
  `, normalizedOwner, JSON.stringify(batch), ttlMs);
      return Array.isArray(rows) ? rows.length : (rows ? 1 : 0);
    }, { maxWait: 1000, timeout: 2000, lockTimeoutMs: 250, statementTimeoutMs: 1500 }));
  }
  const results = await Promise.allSettled(batches);
  const failed = results.filter(result => result.status === "rejected");
  if (failed.length) {
    const error = Object.assign(new Error("Some provider waiter heartbeat batches could not renew"), {
      code: "OF_PROVIDER_GATE_HEARTBEAT_PARTIAL", failedBatches: failed.length, cause: failed[0].reason,
    });
    throw error;
  }
  return { touched: results.reduce((total, result) => total + result.value, 0) };
}

async function cancelDurableProviderWaiter({ db, waiterId, ownerInstanceId } = {}) {
  assertDurableClient(db);
  const normalizedWaiterId = clean(waiterId, 200);
  const normalizedOwner = clean(ownerInstanceId, 200);
  if (!normalizedWaiterId || !normalizedOwner) return { cancelled: false };
  const rows = await db.$queryRawUnsafe(`
    DELETE FROM "OfProviderRequestGateWaiter"
    WHERE "waiterId" = $1 AND "ownerInstanceId" = $2
    RETURNING "waiterId"
  `, normalizedWaiterId, normalizedOwner);
  const row = Array.isArray(rows) ? rows[0] : rows;
  return { cancelled: Boolean(row) };
}

async function waiterHeads(tx, authorityNow, creatorId) {
  providerGateStateId(creatorId);
  // Limit BEFORE filtering expiry: an arbitrary stale prefix cannot make one
  // admission scan the whole queue under this creator gate lock. Eight fixed
  // buckets x32 ticket rows, backed by the creator_bucket_ticket index.
  // Full tuple bounds cover exactly one bucket, including every bigint ticket.
  // Retain all three order keys: equality + ORDER BY ticket alone lets the
  // planner walk/filter the global PK across entire preceding clustered buckets.
  // Try-lock only those exact tickets. Heartbeats may lock several waiters in
  // another order, so never wait on their rows while holding the creator gate.
  // If any prefix row is locked/disappeared, yield the offer instead of jumping
  // over an unseen FIFO head. Read lease/identity from the locked current row.
  const rows = await tx.$queryRawUnsafe(`
    SELECT locked.*, prefix."ticket" AS "prefixTicket"
    FROM jsonb_to_recordset($1::jsonb) AS bucket(priority text,category text)
    CROSS JOIN LATERAL (
      SELECT w."ticket" FROM "OfProviderRequestGateWaiter" w
      WHERE (w."creatorId",w."priority",w."category",w."ticket") >= ($3,bucket.priority,bucket.category,'-9223372036854775808'::bigint)
        AND (w."creatorId",w."priority",w."category",w."ticket") <= ($3,bucket.priority,bucket.category,'9223372036854775807'::bigint)
      ORDER BY w."creatorId",w."priority",w."category",w."ticket" LIMIT $2
    ) prefix
    LEFT JOIN LATERAL (
      SELECT w."waiterId", w."ownerInstanceId", w."agencyId", w."creatorId", w."deviceId",
        w."capability", w."priority", w."category", w."operation", w."source",
        w."ticket", w."enqueuedAt", w."leaseUntil"
      FROM "OfProviderRequestGateWaiter" w WHERE w."ticket"=prefix."ticket"
      FOR UPDATE OF w SKIP LOCKED
    ) locked ON true
  `, JSON.stringify(PROVIDER_GATE_BUCKETS), PROVIDER_GATE_HEAD_PAGE_SIZE, clean(creatorId, 200));
  if (rows.some(row => !row.waiterId)) return [];
  const expired = [], heads = new Map();
  for (const row of rows) {
    if (new Date(row.leaseUntil).getTime() <= authorityNow.getTime()) { expired.push(row.waiterId); continue; }
    const key = `${row.priority}:${row.category}`;
    const prior = heads.get(key);
    if (!prior || BigInt(row.ticket) < BigInt(prior.ticket)) heads.set(key, row);
  }
  if (expired.length) {
    await tx.$queryRawUnsafe(`DELETE FROM "OfProviderRequestGateWaiter"
      WHERE "waiterId" IN (SELECT jsonb_array_elements_text($1::jsonb)) AND "leaseUntil" <= $2
      RETURNING "waiterId"`, JSON.stringify(expired), authorityNow);
  }
  return [...heads.values()];
}

function chooseDurableWaiter(state, heads) {
  const valid = heads.filter((row) => clean(row?.waiterId, 200));
  if (!valid.length) return null;
  const availablePriorities = new Set(valid.map((row) => normalizePriority(row.priority)));
  const priorityChoice = cycleChoice(PROVIDER_GATE_PRIORITY_CYCLE, state.priorityCursor, availablePriorities);
  if (!priorityChoice) return null;
  const priority = priorityChoice.key;
  let categoryChoice = null;
  let candidates = valid.filter((row) => normalizePriority(row.priority) === priority);
  if (priority === "background") {
    const categories = new Set(candidates.map((row) => normalizeCategory(row.category, "background")));
    categoryChoice = cycleChoice(PROVIDER_GATE_BACKGROUND_CATEGORY_CYCLE, state.backgroundCategoryCursor, categories);
    if (!categoryChoice) return null;
    candidates = candidates.filter((row) => normalizeCategory(row.category, "background") === categoryChoice.key);
  }
  candidates.sort((a, b) => {
    const ta = BigInt(a.ticket ?? 0);
    const tb = BigInt(b.ticket ?? 0);
    return ta < tb ? -1 : ta > tb ? 1 : 0;
  });
  const waiter = candidates[0];
  return {
    waiter,
    priority,
    category: priority === "background" ? categoryChoice.key : "default",
    nextPriorityCursor: priorityChoice.nextCursor,
    nextBackgroundCategoryCursor: categoryChoice ? categoryChoice.nextCursor : Math.max(0, Math.floor(asNumber(state.backgroundCategoryCursor, 0))) % PROVIDER_GATE_BACKGROUND_CATEGORY_CYCLE.length,
  };
}

async function tryAcquireDurableProviderPermit({
  db,
  waiterId,
  permitId,
  ownerInstanceId,
  agencyId,
  creatorId,
  deviceId,
  userId,
  capability,
  intervalMs,
  permitTtlMs = PROVIDER_GATE_PERMIT_TTL_MS,
} = {}) {
  assertDurableClient(db);
  const normalized = {
    waiterId: clean(waiterId, 200),
    permitId: clean(permitId, 200),
    ownerInstanceId: clean(ownerInstanceId, 200),
    agencyId: clean(agencyId, 200),
    creatorId: clean(creatorId, 200),
    deviceId: clean(deviceId, 200),
    userId: clean(userId, 200),
    capability: clean(capability, 40),
  };
  if (!normalized.waiterId || !normalized.permitId || normalized.waiterId !== normalized.permitId || !normalized.ownerInstanceId || !normalized.agencyId || !normalized.creatorId || !normalized.deviceId || !normalized.capability) {
    const error = new Error("Durable provider permit requires an exact registered waiter permit identity");
    error.code = "OF_PROVIDER_GATE_WAITER_PERMIT_REQUIRED";
    throw error;
  }
  const spacingMs = Math.max(700, Math.floor(asNumber(intervalMs, 700)));
  const ttlMs = Math.max(5_000, Math.floor(asNumber(permitTtlMs, PROVIDER_GATE_PERMIT_TTL_MS)));

  return runDbTransaction(db, async (tx) => {
    await ensureStateRow(tx, creatorId);
    const state = await lockedState(tx, creatorId);
    const authorityNow = asDate(state.authorityNow);
    if (!authorityNow) throw new Error("OF_PROVIDER_GATE_DB_TIME_INVALID");

    const callerRows = await tx.$queryRawUnsafe(`
      SELECT "waiterId", "ownerInstanceId", "agencyId", "creatorId", "deviceId", "capability", "priority", "category", "ticket", "leaseUntil"
      FROM "OfProviderRequestGateWaiter"
      WHERE "waiterId" = $1 AND "leaseUntil" > $2
      LIMIT 1
    `, normalized.waiterId, authorityNow);
    const caller = Array.isArray(callerRows) ? callerRows[0] : callerRows;
    if (!caller || clean(caller.ownerInstanceId, 200) !== normalized.ownerInstanceId || clean(caller.agencyId, 200) !== normalized.agencyId || clean(caller.creatorId, 200) !== normalized.creatorId || clean(caller.deviceId, 200) !== normalized.deviceId || clean(caller.capability, 40) !== normalized.capability) {
      return { granted: false, reason: "waiter_missing", authorityNow, retryAt: new Date(authorityNow.getTime() + PROVIDER_GATE_POLL_MS), revision: asNumber(state.revision, 0) };
    }

    const cooldown = providerCooldownProjection(state);
    if (cooldown.cooldownUntil && cooldown.cooldownUntil > authorityNow) {
      return { granted: false, reason: "provider_rate_limit", authorityNow,
        retryAt: cooldown.cooldownUntil, revision: asNumber(state.revision, 0), ...cooldown };
    }

    const activeExpiresAt = asDate(state.activeExpiresAt);
    if (state.activePermitId && activeExpiresAt && activeExpiresAt.getTime() <= authorityNow.getTime()) {
      // Unknown outcome: transport may have started while /started was lost.
      // Fail closed by imposing one full interval from the DB-observed expiry cleanup.
      const failSafeNext = new Date(authorityNow.getTime() + spacingMs);
      const rows = await tx.$queryRawUnsafe(`
        UPDATE "OfProviderRequestGateState"
        SET
          "activePermitId" = NULL,
          "activeOwnerInstanceId" = NULL,
          "activeAgencyId" = NULL,
          "activeCreatorId" = NULL,
          "activeDeviceId" = NULL,
          "activeCapability" = NULL,
          "activeIntervalMs" = NULL,
          "activeGrantedAt" = NULL,
          "activeExpiresAt" = NULL,
          "nextAllowedAt" = GREATEST(COALESCE("nextAllowedAt", $2), $2),
          "revision" = "revision" + 1,
          "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
        WHERE "id" = $1
        RETURNING "revision", "nextAllowedAt"
      `, state.id, failSafeNext);
      const updated = Array.isArray(rows) ? rows[0] : rows;
      return {
        granted: false,
        reason: "expired_unknown_outcome",
        authorityNow,
        retryAt: asDate(updated?.nextAllowedAt) || failSafeNext,
        revision: asNumber(updated?.revision, asNumber(state.revision, 0) + 1),
      };
    }

    if (state.activePermitId) {
      const pollAt = new Date(authorityNow.getTime() + PROVIDER_GATE_POLL_MS);
      return {
        granted: false,
        reason: "active_permit",
        authorityNow,
        retryAt: minDate(activeExpiresAt, pollAt) || pollAt,
        revision: asNumber(state.revision, 0),
      };
    }

    const nextAllowedAt = asDate(state.nextAllowedAt);
    if (nextAllowedAt && nextAllowedAt.getTime() > authorityNow.getTime()) {
      return {
        granted: false,
        reason: "spacing",
        authorityNow,
        retryAt: nextAllowedAt,
        revision: asNumber(state.revision, 0),
      };
    }

    const heads = await waiterHeads(tx, authorityNow, creatorId);
    const selected = chooseDurableWaiter(state, heads);
    if (!selected || clean(selected.waiter.waiterId, 200) !== normalized.waiterId) {
      return {
        granted: false,
        reason: "not_turn",
        authorityNow,
        retryAt: new Date(authorityNow.getTime() + PROVIDER_GATE_POLL_MS),
        revision: asNumber(state.revision, 0),
        selectedWaiterId: clean(selected?.waiter?.waiterId, 200),
        selectedPriority: selected?.priority || null,
        selectedCategory: selected?.category || null,
      };
    }

    const expiresAt = new Date(authorityNow.getTime() + ttlMs);
    const rows = await tx.$queryRawUnsafe(`
      UPDATE "OfProviderRequestGateState"
      SET
        "activePermitId" = $2,
        "activeOwnerInstanceId" = $3,
        "activeAgencyId" = $4,
        "activeCreatorId" = $5,
        "activeDeviceId" = $6,
        "activeCapability" = $7,
        "activeIntervalMs" = $8,
        "activeGrantedAt" = $9,
        "activeExpiresAt" = $10,
        "priorityCursor" = $11,
        "backgroundCategoryCursor" = $12,
        "activePriority" = $13,
        "activeCategory" = $14,
        "revision" = "revision" + 1,
        "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      WHERE "id" = $1
      RETURNING "revision"
    `,
    state.id,
    normalized.permitId,
    normalized.ownerInstanceId,
    normalized.agencyId,
    normalized.creatorId,
    normalized.deviceId,
    normalized.capability,
    spacingMs,
    authorityNow,
    expiresAt,
    selected.nextPriorityCursor,
    selected.nextBackgroundCategoryCursor,
    selected.priority,
    selected.category);
    await tx.$queryRawUnsafe(`
      INSERT INTO "OfProviderRequestGatePermit"
        ("permitId", "agencyId", "creatorId", "deviceId", "userId", "capability", "grantedAt", "expiresAt", "reportUntil", "retainUntil")
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    `, normalized.permitId, normalized.agencyId, normalized.creatorId, normalized.deviceId,
    normalized.userId, normalized.capability, authorityNow, expiresAt,
    new Date(expiresAt.getTime() + PROVIDER_GATE_REPORT_GRACE_MS),
    new Date(expiresAt.getTime() + PROVIDER_GATE_PERMIT_RETENTION_MS));
    await tx.$queryRawUnsafe(`
      DELETE FROM "OfProviderRequestGateWaiter"
      WHERE "waiterId" = $1 AND "ownerInstanceId" = $2
    `, normalized.waiterId, normalized.ownerInstanceId);
    const updated = Array.isArray(rows) ? rows[0] : rows;
    return {
      granted: true,
      reason: "granted",
      authorityNow,
      grantedAt: authorityNow,
      expiresAt,
      revision: asNumber(updated?.revision, asNumber(state.revision, 0) + 1),
      intervalMs: spacingMs,
      priority: selected.priority,
      category: selected.category,
    };
  });
}

async function lockedPermitState(tx, input) {
  await ensureStateRow(tx, input.creatorId);
  const state = await lockedState(tx, input.creatorId);
  if (exactPermitMatch(state, input)) return state;
  const rows = await tx.$queryRawUnsafe(`SELECT "id" FROM "OfProviderRequestGateState"
    WHERE "id"=$1 AND "activePermitId"=$2 AND "activeCreatorId"=$3`,
    LEGACY_PROVIDER_GATE_STATE_ID, clean(input.permitId, 200), clean(input.creatorId, 200));
  return rows.length ? lockedState(tx, input.creatorId, LEGACY_PROVIDER_GATE_STATE_ID) : state;
}

async function acknowledgeDurableProviderStarted({ db, permitId, agencyId, creatorId, deviceId, capability } = {}) {
  assertDurableClient(db);
  const input = { permitId, agencyId, creatorId, deviceId, capability };
  return runDbTransaction(db, async (tx) => {
    const state = await lockedPermitState(tx, input);
    if (!exactPermitMatch(state, input)) {
      const error = new Error("Durable OF provider permit is missing, expired, replaced or belongs to another scope");
      error.code = "OF_GATE_PERMIT_INVALID";
      error.status = 409;
      throw error;
    }
    const authorityNow = asDate(state.authorityNow);
    if (!authorityNow) throw new Error("OF_PROVIDER_GATE_DB_TIME_INVALID");
    const intervalMs = Math.max(1, Math.floor(asNumber(state.activeIntervalMs, 700)));
    const nextAllowedAt = new Date(authorityNow.getTime() + intervalMs);
    const activePriority = state.activePriority === "legacy" ? "legacy" : normalizePriority(state.activePriority);
    const activeCategory = state.activePriority === "legacy" ? "legacy" : normalizeCategory(state.activeCategory, activePriority);
    const usageWindowStartedAt = asDate(state.usageWindowStartedAt);
    const resetUsageWindow = !usageWindowStartedAt || (authorityNow.getTime() - usageWindowStartedAt.getTime()) >= 3_600_000;
    const rows = await tx.$queryRawUnsafe(`
      UPDATE "OfProviderRequestGateState"
      SET
        "activePermitId" = NULL,
        "activeOwnerInstanceId" = NULL,
        "activeAgencyId" = NULL,
        "activeCreatorId" = NULL,
        "activeDeviceId" = NULL,
        "activeCapability" = NULL,
        "activePriority" = NULL,
        "activeCategory" = NULL,
        "activeIntervalMs" = NULL,
        "activeGrantedAt" = NULL,
        "activeExpiresAt" = NULL,
        "lastStartedAt" = $2,
        "lastStartedCreatorId" = $3,
        "lastStartedDeviceId" = $4,
        "nextAllowedAt" = GREATEST(COALESCE("nextAllowedAt", $5), $5),
        "usageWindowStartedAt" = CASE WHEN $8::boolean THEN $2 ELSE COALESCE("usageWindowStartedAt", $2) END,
        "usageTotalStarts" = CASE WHEN $8::boolean THEN 1 ELSE "usageTotalStarts" + 1 END,
        "usageCriticalWriteStarts" = CASE WHEN $8::boolean THEN CASE WHEN $6='critical_write' THEN 1 ELSE 0 END ELSE "usageCriticalWriteStarts" + CASE WHEN $6='critical_write' THEN 1 ELSE 0 END END,
        "usageInteractiveStarts" = CASE WHEN $8::boolean THEN CASE WHEN $6='interactive' THEN 1 ELSE 0 END ELSE "usageInteractiveStarts" + CASE WHEN $6='interactive' THEN 1 ELSE 0 END END,
        "usageRealtimeStarts" = CASE WHEN $8::boolean THEN CASE WHEN $6='realtime' THEN 1 ELSE 0 END ELSE "usageRealtimeStarts" + CASE WHEN $6='realtime' THEN 1 ELSE 0 END END,
        "usageNormalStarts" = CASE WHEN $8::boolean THEN CASE WHEN $6='normal' THEN 1 ELSE 0 END ELSE "usageNormalStarts" + CASE WHEN $6='normal' THEN 1 ELSE 0 END END,
        "usageCampaignDirectoryStarts" = CASE WHEN $8::boolean THEN CASE WHEN $7='campaign_directory' THEN 1 ELSE 0 END ELSE "usageCampaignDirectoryStarts" + CASE WHEN $7='campaign_directory' THEN 1 ELSE 0 END END,
        "usageCampaignFrontierStarts" = CASE WHEN $8::boolean THEN CASE WHEN $7='campaign_frontier' THEN 1 ELSE 0 END ELSE "usageCampaignFrontierStarts" + CASE WHEN $7='campaign_frontier' THEN 1 ELSE 0 END END,
        "usageFanDataStarts" = CASE WHEN $8::boolean THEN CASE WHEN $7='fan_data' THEN 1 ELSE 0 END ELSE "usageFanDataStarts" + CASE WHEN $7='fan_data' THEN 1 ELSE 0 END END,
        "usageBackgroundOtherStarts" = CASE WHEN $8::boolean THEN CASE WHEN $7='background_other' THEN 1 ELSE 0 END ELSE "usageBackgroundOtherStarts" + CASE WHEN $7='background_other' THEN 1 ELSE 0 END END,
        "usageUnclassifiedStarts" = CASE WHEN $8::boolean THEN CASE WHEN $6='legacy' OR $7='legacy' THEN 1 ELSE 0 END ELSE "usageUnclassifiedStarts" + CASE WHEN $6='legacy' OR $7='legacy' THEN 1 ELSE 0 END END,
        "revision" = "revision" + 1,
        "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      WHERE "id" = $1
      RETURNING "revision", "nextAllowedAt", "usageWindowStartedAt", "usageTotalStarts", "usageUnclassifiedStarts"
    `, state.id, authorityNow, clean(creatorId, 200), clean(deviceId, 200), nextAllowedAt, activePriority, activeCategory, resetUsageWindow);
    await tx.$queryRawUnsafe(`UPDATE "OfProviderRequestGatePermit" SET "startedAt"=COALESCE("startedAt",$2)
      WHERE "permitId"=$1`, clean(permitId, 200), authorityNow);
    const updated = Array.isArray(rows) ? rows[0] : rows;
    return {
      startedAt: authorityNow,
      nextAllowedAt: asDate(updated?.nextAllowedAt) || nextAllowedAt,
      revision: asNumber(updated?.revision, asNumber(state.revision, 0) + 1),
      intervalMs,
      usageWindowStartedAt: asDate(updated?.usageWindowStartedAt),
      usageTotalStarts: asNumber(updated?.usageTotalStarts, 0),
      usageUnclassifiedStarts: asNumber(updated?.usageUnclassifiedStarts, 0),
    };
  });
}

async function cancelDurableProviderPermit({ db, permitId, agencyId, creatorId, deviceId, capability } = {}) {
  assertDurableClient(db);
  const input = { permitId, agencyId, creatorId, deviceId, capability };
  return runDbTransaction(db, async (tx) => {
    const state = await lockedPermitState(tx, input);
    if (!exactPermitMatch(state, input)) return { cancelled: false, revision: asNumber(state.revision, 0) };
    const rows = await tx.$queryRawUnsafe(`
      UPDATE "OfProviderRequestGateState"
      SET
        "activePermitId" = NULL,
        "activeOwnerInstanceId" = NULL,
        "activeAgencyId" = NULL,
        "activeCreatorId" = NULL,
        "activeDeviceId" = NULL,
        "activeCapability" = NULL,
        "activePriority" = NULL,
        "activeCategory" = NULL,
        "activeIntervalMs" = NULL,
        "activeGrantedAt" = NULL,
        "activeExpiresAt" = NULL,
        "revision" = "revision" + 1,
        "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      WHERE "id" = $1
      RETURNING "revision"
    `, state.id);
    await tx.$queryRawUnsafe(`UPDATE "OfProviderRequestGatePermit" SET "canceledAt"=COALESCE("canceledAt",$2)
      WHERE "permitId"=$1`, clean(permitId, 200), asDate(state.authorityNow));
    const updated = Array.isArray(rows) ? rows[0] : rows;
    return { cancelled: true, revision: asNumber(updated?.revision, asNumber(state.revision, 0) + 1) };
  });
}

async function readDurableProviderGateState({ db, creatorId } = {}) {
  assertDurableClient(db);
  return runDbTransaction(db, async (tx) => {
    await ensureStateRow(tx, creatorId);
    const state = await lockedState(tx, creatorId);
    return {
      id: state.id,
      activePermitId: clean(state.activePermitId, 200),
      activeOwnerInstanceId: clean(state.activeOwnerInstanceId, 200),
      activeCreatorId: clean(state.activeCreatorId, 200),
      activeDeviceId: clean(state.activeDeviceId, 200),
      activeCapability: clean(state.activeCapability, 40),
      activeGrantedAt: asDate(state.activeGrantedAt),
      activeExpiresAt: asDate(state.activeExpiresAt),
      nextAllowedAt: asDate(state.nextAllowedAt),
      providerCooldownUntil: optionalDate(state.providerCooldownUntil),
      providerCooldownEventAt: optionalDate(state.providerCooldownEventAt),
      providerCooldownDeviceId: clean(state.providerCooldownDeviceId, 200),
      providerCooldownUserId: clean(state.providerCooldownUserId, 200),
      providerCooldownRetryAfter: state.providerCooldownRetryAfter ?? null,
      providerCooldownPermitId: clean(state.providerCooldownPermitId, 200),
      lastStartedAt: asDate(state.lastStartedAt),
      lastStartedCreatorId: clean(state.lastStartedCreatorId, 200),
      lastStartedDeviceId: clean(state.lastStartedDeviceId, 200),
      authorityNow: asDate(state.authorityNow),
      revision: asNumber(state.revision, 0),
      priorityCursor: asNumber(state.priorityCursor, 0),
      backgroundCategoryCursor: asNumber(state.backgroundCategoryCursor, 0),
      fairness: fairnessAuthorityFromRow(state),
    };
  });
}

function optionalDate(value) { return value == null ? null : asDate(value); }

// HTTP-date is deliberately recognized as a complete HTTP date, not any string
// Date.parse happens to accept (for example negative/decimal delay seconds).
function parseProviderRetryAfter(retryAfter, authorityNow) {
  const now = asDate(authorityNow);
  if (!now) throw new Error("OF_PROVIDER_GATE_DB_TIME_INVALID");
  const raw = typeof retryAfter === "string" ? retryAfter.trim() : "";
  let durationMs, reason;
  if (/^\d+$/.test(raw)) {
    durationMs = Number(raw) * 1000;
    reason = "seconds";
  } else if (/^(?:[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT|[A-Za-z]{3} [A-Za-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4})$/.test(raw)) {
    let dateText = raw.includes(",") ? raw : `${raw} GMT`;
    const obsoleteYear = raw.match(/^(?:[A-Za-z]+, \d{2}-[A-Za-z]{3}-)(\d{2})(?= )/);
    if (obsoleteYear) {
      let year = Math.floor(now.getUTCFullYear() / 100) * 100 + Number(obsoleteYear[1]);
      dateText = raw.replace(/-(\d{2})(?= )/, `-${year}`);
      const futureLimit = new Date(now);
      futureLimit.setUTCFullYear(futureLimit.getUTCFullYear() + 50);
      if (Date.parse(dateText) > futureLimit.getTime()) { year -= 100; dateText = raw.replace(/-(\d{2})(?= )/, `-${year}`); }
    }
    const timestamp = Date.parse(dateText), parsedDate = new Date(timestamp);
    const normal = dateText.match(/^([A-Za-z]{3}), (\d{2}) ([A-Za-z]{3}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/);
    const old = dateText.match(/^([A-Za-z]+), (\d{2})-([A-Za-z]{3})-(\d{4}) (\d{2}):(\d{2}):(\d{2}) GMT$/);
    const asc = dateText.match(/^([A-Za-z]{3}) ([A-Za-z]{3}) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4}) GMT$/);
    const fields = normal || old || (asc && [asc[0], asc[1], asc[3].trim(), asc[2], asc[7], asc[4], asc[5], asc[6]]);
    const weekdays = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];
    const months = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
    // Date.parse normalizes invalid calendar dates, e.g. 31 November. Such a
    // malformed header must use the fallback, not silently create another date.
    const valid = fields && Number.isFinite(timestamp)
      && weekdays[parsedDate.getUTCDay()] === fields[1].slice(0, 3).toLowerCase()
      && parsedDate.getUTCDate() === Number(fields[2])
      && parsedDate.getUTCMonth() === months.indexOf(fields[3].toLowerCase())
      && parsedDate.getUTCFullYear() === Number(fields[4])
      && parsedDate.getUTCHours() === Number(fields[5])
      && parsedDate.getUTCMinutes() === Number(fields[6])
      && parsedDate.getUTCSeconds() === Number(fields[7]);
    durationMs = valid ? timestamp - now.getTime() : NaN;
    reason = "http_date";
    if (!Number.isFinite(durationMs) || durationMs <= 0) reason = null;
  }
  if (!reason) return { durationMs: 30_000, reason: "default", capped: false };
  return { durationMs: Math.max(1000, Math.min(PROVIDER_GATE_MAX_COOLDOWN_MS, durationMs)),
    reason, capped: durationMs > PROVIDER_GATE_MAX_COOLDOWN_MS };
}

function providerCooldownProjection(state) {
  return {
    serverNow: optionalDate(state.authorityNow),
    cooldownUntil: optionalDate(state.providerCooldownUntil),
    nextAllowedAt: optionalDate(state.nextAllowedAt),
    reportedAt: optionalDate(state.providerCooldownEventAt),
    reportedBy: state.providerCooldownUserId || state.providerCooldownDeviceId
      ? { userId: state.providerCooldownUserId ?? null, deviceId: state.providerCooldownDeviceId ?? null } : null,
    retryAfter: state.providerCooldownRetryAfter ?? null,
  };
}

function rateLimitFailure(code, status, message) {
  return Object.assign(new Error(message), { code, status });
}

function rateLimitScopeMatches(row, input) {
  return Boolean(row && ["permitId", "agencyId", "creatorId", "deviceId", "userId", "capability"]
    .every(key => row[key] === input[key]));
}

async function reportDurableProviderRateLimit({ db, permitId, agencyId, creatorId, deviceId, userId, capability, retryAfter = null } = {}) {
  assertDurableClient(db);
  const input = Object.fromEntries(Object.entries({ permitId, agencyId, creatorId, deviceId, userId, capability })
    .map(([key, value]) => [key, clean(value, key === "capability" ? 40 : 200)]));
  if (Object.values(input).some(value => !value) || (retryAfter !== null && (typeof retryAfter !== "string" || retryAfter.length > 65_536))) {
    throw rateLimitFailure("OF_GATE_RATE_LIMIT_SCOPE_REQUIRED", 400, "A complete issued-permit scope and bounded Retry-After are required");
  }
  const result = await runDbTransaction(db, async tx => {
    await ensureStateRow(tx, input.creatorId);
    const state = await lockedState(tx, input.creatorId);
    const now = asDate(state.authorityNow);
    if (!now) throw new Error("OF_PROVIDER_GATE_DB_TIME_INVALID");
    const existing = (await tx.$queryRawUnsafe(`SELECT * FROM "OfProviderRequestGateRateLimit"
      WHERE "creatorId"=$1 AND "permitId"=$2 FOR UPDATE`, input.creatorId, input.permitId))[0];
    if (existing) {
      if (!rateLimitScopeMatches(existing, input)) throw rateLimitFailure("OF_GATE_RATE_LIMIT_PERMIT_INVALID", 403, "429 receipt belongs to another permit scope");
      if (existing.rawRetryAfter !== retryAfter) throw rateLimitFailure("OF_GATE_RATE_LIMIT_CONFLICT", 409, "A different 429 receipt already exists for this permit");
      return { accepted: true, duplicate: true, permitId: input.permitId, creatorId: input.creatorId,
        ...providerCooldownProjection(state), revision: asNumber(state.revision, 0) };
    }
    const permit = (await tx.$queryRawUnsafe(`SELECT * FROM "OfProviderRequestGatePermit"
      WHERE "permitId"=$1 FOR SHARE`, input.permitId))[0];
    if (!rateLimitScopeMatches(permit, input)) throw rateLimitFailure("OF_GATE_RATE_LIMIT_PERMIT_INVALID", 403, "No permit was issued to this device, user and model");
    if (permit.canceledAt) throw rateLimitFailure("OF_GATE_RATE_LIMIT_PERMIT_INVALID", 409, "An unused canceled permit cannot report a provider response");
    const reportUntil = optionalDate(permit.reportUntil);
    if (!reportUntil || reportUntil <= now) throw rateLimitFailure("OF_GATE_RATE_LIMIT_PERMIT_EXPIRED", 410, "The issued permit's 429 reporting window has closed");
    const parsed = parseProviderRetryAfter(retryAfter, now);
    const candidateUntil = new Date(now.getTime() + parsed.durationMs);
    await tx.$queryRawUnsafe(`INSERT INTO "OfProviderRequestGateRateLimit"
      ("creatorId","permitId","agencyId","deviceId","userId","capability","rawRetryAfter","firstAcceptedAt","candidateUntil","retainUntil")
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`, input.creatorId, input.permitId, input.agencyId,
    input.deviceId, input.userId, input.capability, retryAfter, now, candidateUntil,
    new Date(now.getTime() + PROVIDER_GATE_RATE_LIMIT_RETENTION_MS));
    // The row lock serializes reporting with admission and other reports. The
    // actor belongs to the event that established the maximum, never a later
    // short observation which did not change that deadline.
    const updated = (await tx.$queryRawUnsafe(`UPDATE "OfProviderRequestGateState" SET
      "providerCooldownUntil"=GREATEST(COALESCE("providerCooldownUntil",$2),$2),
      "providerCooldownEventAt"=CASE WHEN "providerCooldownUntil" IS NULL OR "providerCooldownUntil"<$2 THEN $3 ELSE "providerCooldownEventAt" END,
      "providerCooldownDeviceId"=CASE WHEN "providerCooldownUntil" IS NULL OR "providerCooldownUntil"<$2 THEN $4 ELSE "providerCooldownDeviceId" END,
      "providerCooldownUserId"=CASE WHEN "providerCooldownUntil" IS NULL OR "providerCooldownUntil"<$2 THEN $5 ELSE "providerCooldownUserId" END,
      "providerCooldownRetryAfter"=CASE WHEN "providerCooldownUntil" IS NULL OR "providerCooldownUntil"<$2 THEN $6 ELSE "providerCooldownRetryAfter" END,
      "providerCooldownPermitId"=CASE WHEN "providerCooldownUntil" IS NULL OR "providerCooldownUntil"<$2 THEN $7 ELSE "providerCooldownPermitId" END,
      "nextAllowedAt"=GREATEST(COALESCE("nextAllowedAt",$2),$2),
      "revision"="revision"+1,"updatedAt"=(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')
      WHERE "id"=$1 RETURNING *`, state.id, candidateUntil, now, input.deviceId, input.userId, retryAfter, input.permitId))[0];
    return { accepted: true, duplicate: false, permitId: input.permitId, creatorId: input.creatorId,
      ...providerCooldownProjection({ ...updated, authorityNow: now }), revision: asNumber(updated.revision, 0),
      longPause: parsed.durationMs > 3_600_000 };
  });
  if (result.longPause) {
    try {
      logger.warn("OnlyFans provider pause exceeds one hour", { agencyId: input.agencyId, creatorId: input.creatorId,
        permitId: input.permitId, userId: input.userId, deviceId: input.deviceId, retryAfter,
        reportedAt: result.serverNow?.toISOString(), cooldownUntil: result.cooldownUntil?.toISOString() });
    } catch { /* The durable receipt remains accepted when the log sink fails. */ }
  }
  const { longPause: _longPause, ...receipt } = result;
  return receipt;
}

async function cleanupDurableProviderGateHistory({ db, batchSize = 500 } = {}) {
  assertDurableClient(db);
  const limit = Math.max(1, Math.min(500, Math.floor(asNumber(batchSize, 500))));
  return runDbTransaction(db, async tx => {
    const clock = (await tx.$queryRawUnsafe('SELECT clock_timestamp() AS "authorityNow"'))[0];
    const now = asDate(clock?.authorityNow);
    if (!now) throw new Error("OF_PROVIDER_GATE_DB_TIME_INVALID");
    const permits = await tx.$queryRawUnsafe(`WITH expired AS (
      SELECT "permitId" FROM "OfProviderRequestGatePermit"
      WHERE "retainUntil" <= $2
      ORDER BY "retainUntil","permitId" LIMIT $1 FOR UPDATE SKIP LOCKED
    ) DELETE FROM "OfProviderRequestGatePermit" p USING expired e WHERE p."permitId"=e."permitId" RETURNING p."permitId"`, limit, now);
    const events = await tx.$queryRawUnsafe(`WITH expired AS (
      SELECT "creatorId","permitId" FROM "OfProviderRequestGateRateLimit"
      WHERE "retainUntil" <= $2
      ORDER BY "retainUntil","creatorId","permitId" LIMIT $1 FOR UPDATE SKIP LOCKED
    ) DELETE FROM "OfProviderRequestGateRateLimit" p USING expired e
      WHERE p."creatorId"=e."creatorId" AND p."permitId"=e."permitId" RETURNING p."permitId"`, limit, now);
    return { permitsDeleted: permits.length, eventsDeleted: events.length, batchSize: limit };
  });
}

module.exports = {
  PROVIDER_GATE_COOLDOWN_PROTOCOL,
  PROVIDER_GATE_REPORT_GRACE_MS,
  PROVIDER_GATE_PERMIT_RETENTION_MS,
  PROVIDER_GATE_RATE_LIMIT_RETENTION_MS,
  PROVIDER_GATE_MAX_COOLDOWN_MS,
  parseProviderRetryAfter,
  providerCooldownProjection,
  reportDurableProviderRateLimit,
  cleanupDurableProviderGateHistory,
  LEGACY_PROVIDER_GATE_STATE_ID,
  providerGateStateId,
  PROVIDER_GATE_POLL_MS,
  PROVIDER_GATE_PERMIT_TTL_MS,
  PROVIDER_GATE_WAITER_LEASE_MS,
  PROVIDER_GATE_WAITER_HEARTBEAT_MS,
  PROVIDER_GATE_MAX_PENDING,
  PROVIDER_GATE_HEARTBEAT_BATCH_SIZE,
  PROVIDER_GATE_FAIRNESS_GENERATION,
  PROVIDER_GATE_FAIRNESS_STATES,
  PROVIDER_GATE_PRIORITY_CYCLE,
  PROVIDER_GATE_BACKGROUND_CATEGORY_CYCLE,
  readProviderGateFairnessAuthority,
  readProviderGateFairnessDbFenceStatus,
  registerDurableProviderWaiter,
  heartbeatDurableProviderWaiters,
  cancelDurableProviderWaiter,
  tryAcquireDurableProviderPermit,
  acknowledgeDurableProviderStarted,
  cancelDurableProviderPermit,
  readDurableProviderGateState,
  PROVIDER_GATE_HEAD_PAGE_SIZE,
  PROVIDER_GATE_BUCKETS,
  _test: { waiterHeads, cycleChoice, chooseDurableWaiter, normalizePriority, normalizeCategory, normalizeFairnessActivationState, fairnessAuthorityFromRow },
};
