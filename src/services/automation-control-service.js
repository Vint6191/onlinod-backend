"use strict";
const { followCandidateOwnerWhere, followCandidateOwnerSql } = require("./follow-automation-ownership");

const prisma = require("../prisma");
const { lockAutomationWriteCommitFence } = require("./automation-write-commit-fence-service");
const { runDbTransaction } = require("./db-transaction-service");
const { currentTransition, enqueueControl, RESUME_ELIGIBLE_DELIVERIES_SQL } = require("./automation-control-transition-service");

const FOLLOW_BACK_MODULE_KEY = "follow_back";
const BUMPS_MODULE_KEY = "bumps";
const { LIKES_MODULE_KEY } = require("./likes-constants");
const { FOLLOW_AUTOMATION_MODULE_KEY } = require("./follow-automation-constants");
const { SFS_MODULE_KEY } = require("./sfs-constants");
const { DEFAULT_SFS_SETTINGS, normalizeSfsSettings } = require("./sfs-rules");
const SUPPORTED_MODULE_KEYS = new Set([FOLLOW_BACK_MODULE_KEY, BUMPS_MODULE_KEY, LIKES_MODULE_KEY, FOLLOW_AUTOMATION_MODULE_KEY, SFS_MODULE_KEY]);
const ACTIVE_DELIVERY_STATUSES = ["QUEUED", "CLAIMED", "RUNNING", "RETRY_SCHEDULED"];
const QUEUED_DELIVERY_STATUSES = ["QUEUED", "RETRY_SCHEDULED"];

const { automationDefaults, validateAutomationPatch } = require("./automation-settings-contract");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { readAutomationSettings, editorDiagnostics } = require("./automation-settings-read");
const DEFAULT_WORKSPACE_SETTINGS = Object.freeze(automationDefaults("workspace"));
const DEFAULT_FOLLOW_BACK_SETTINGS = Object.freeze(automationDefaults("follow_back"));
const DEFAULT_BUMP_SETTINGS = Object.freeze(automationDefaults("bumps"));
const DEFAULT_FOLLOW_AUTOMATION_SETTINGS = Object.freeze(automationDefaults("follow"));
const DEFAULT_LIKES_SETTINGS = Object.freeze(automationDefaults("likes"));

function object(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}
function clean(value, max = 160) {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, max) : null;
}
function workspaceScopeKey() { return "workspace"; }
function creatorScopeKey(creatorId) { return `creator:${creatorId}`; }
function moduleScopeKey(creatorId, moduleKey) { return `creator:${creatorId}:module:${moduleKey}`; }

function normalizeWorkspaceSettings(value) { return readAutomationSettings("workspace", value); }
function normalizeFollowBackSettings(value) { return readAutomationSettings("follow_back", value); }
function normalizeBumpSettings(value) { return readAutomationSettings("bumps", value); }
function normalizeFollowAutomationSettings(value) { return readAutomationSettings("follow", value); }
function normalizeLikesSettings(value) { return readAutomationSettings("likes", value); }

async function requireCreator(agencyId, creatorId, db = prisma) {
  const creator = await db.creatorAccount.findFirst({
    where: { id: creatorId, agencyId, deletedAt: null },
    select: { id: true, agencyId: true, displayName: true, username: true, status: true },
  });
  if (!creator) throw Object.assign(new Error("Creator not found"), { code: "CREATOR_NOT_FOUND", status: 404 });
  return creator;
}

async function getRows({ agencyId, creatorId, db = prisma }) {
  const scopeKeys = [
    workspaceScopeKey(),
    creatorScopeKey(creatorId),
    moduleScopeKey(creatorId, FOLLOW_BACK_MODULE_KEY),
    moduleScopeKey(creatorId, BUMPS_MODULE_KEY),
    moduleScopeKey(creatorId, LIKES_MODULE_KEY),
    moduleScopeKey(creatorId, FOLLOW_AUTOMATION_MODULE_KEY),
    moduleScopeKey(creatorId, SFS_MODULE_KEY),
  ];
  const rows = await db.automationControlState.findMany({ where: { agencyId, scopeKey: { in: scopeKeys } } });
  return new Map(rows.map((row) => [row.scopeKey, row]));
}

function moduleSnapshot(row, settings, workspaceEnabled, creatorEnabled) {
  const configuredEnabled = row?.enabled === true;
  const enabled = configuredEnabled && settings.enabled === true;
  return {
    enabled,
    configuredEnabled,
    ...(row?.settings?._sourceRevisions ? {sourceRevisions: row.settings._sourceRevisions} : {}),
    settings: { ...settings, enabled },
    updatedAt: row?.updatedAt || null,
    effectiveEnabled: workspaceEnabled && creatorEnabled && enabled,
  };
}

async function getAutomationControlSnapshot({ agencyId, creatorId, db = prisma, forEditor = false }) {
  const creator = await requireCreator(agencyId, creatorId, db);
  const rows = await getRows({ agencyId, creatorId, db });
  const workspace = rows.get(workspaceScopeKey());
  const creatorRow = rows.get(creatorScopeKey(creatorId));
  const followBackRow = rows.get(moduleScopeKey(creatorId, FOLLOW_BACK_MODULE_KEY));
  const bumpsRow = rows.get(moduleScopeKey(creatorId, BUMPS_MODULE_KEY));
  const likesRow = rows.get(moduleScopeKey(creatorId, LIKES_MODULE_KEY));
  const followRow = rows.get(moduleScopeKey(creatorId, FOLLOW_AUTOMATION_MODULE_KEY));
  const sfsRow = rows.get(moduleScopeKey(creatorId, SFS_MODULE_KEY));
  const workspaceSettings = normalizeWorkspaceSettings(workspace?.settings);
  const followBackSettings = normalizeFollowBackSettings(followBackRow?.settings);
  const bumpSettings = normalizeBumpSettings(bumpsRow?.settings);
  const likesSettings = normalizeLikesSettings(likesRow?.settings);
  const followSettings = normalizeFollowAutomationSettings(followRow?.settings);
  const sfsSettings = normalizeSfsSettings(sfsRow?.settings);
  const workspaceEnabled = workspace?.enabled !== false;
  const creatorEnabled = creatorRow?.enabled !== false;
  const followBack = moduleSnapshot(followBackRow, followBackSettings, workspaceEnabled, creatorEnabled);
  const bumps = moduleSnapshot(bumpsRow, bumpSettings, workspaceEnabled, creatorEnabled);
  const likes = moduleSnapshot(likesRow, likesSettings, workspaceEnabled, creatorEnabled);
  const follow = moduleSnapshot(followRow, followSettings, workspaceEnabled, creatorEnabled);
  const sfs = moduleSnapshot(sfsRow, sfsSettings, workspaceEnabled, creatorEnabled);
  if (forEditor) {
    for (const [key, row, snapshot] of [
      ["bumps", bumpsRow, bumps], ["follow_back", followBackRow, followBack],
      ["likes", likesRow, likes], ["follow", followRow, follow], ["sfs", sfsRow, sfs],
    ]) {
      if (row) Object.assign(snapshot, editorDiagnostics(key, row.settings, snapshot.settings));
    }
  }
  return {
    creator,
    transition: await currentTransition(db,agencyId,{creatorId}),
    workspace: { enabled: workspaceEnabled, settings: workspaceSettings, updatedAt: workspace?.updatedAt || null,
      ...(forEditor && workspace ? editorDiagnostics("workspace", workspace.settings, workspaceSettings) : {}) },
    creatorControl: { enabled: creatorEnabled, settings: object(creatorRow?.settings), updatedAt: creatorRow?.updatedAt || null },
    modules: {
      [FOLLOW_BACK_MODULE_KEY]: followBack,
      [BUMPS_MODULE_KEY]: bumps,
      [LIKES_MODULE_KEY]: likes,
      [FOLLOW_AUTOMATION_MODULE_KEY]: follow,
      [SFS_MODULE_KEY]: sfs,
    },
    effective: {
      workspaceEnabled,
      creatorEnabled,
      followBackEnabled: followBack.effectiveEnabled,
      bumpsEnabled: bumps.effectiveEnabled,
      likesEnabled: likes.effectiveEnabled,
      followEnabled: follow.effectiveEnabled,
      sfsEnabled: sfs.effectiveEnabled,
    },
  };
}


async function projectControlDeliveryState(db, delivery, status, failureCode = null) {
  if (!delivery) return;
  const staleFence = { OR: [{ latestDeliveryId: null }, { latestDeliveryId: delivery.id }] };
  if (delivery.moduleKey === FOLLOW_BACK_MODULE_KEY) {
    await db.followBackCandidate.updateMany({
      where: { agencyId: delivery.agencyId, creatorId: delivery.creatorId, fanId: delivery.targetId || delivery.fanId, generation: delivery.generation, ignored: false, blocked: false, ...staleFence },
      data: { state: status, latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: status, latestError: failureCode },
    });
  }
  if (delivery.moduleKey === LIKES_MODULE_KEY) {
    const contentId = delivery.targetId || (delivery.payload && typeof delivery.payload === "object" ? delivery.payload.postId : null);
    if (contentId) await db.automationContentCandidate.updateMany({
      where: require("./like-decision").likeProjectionWhere(delivery),
      data: { state: status, latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: status, latestError: failureCode },
    });
  }
  if (delivery.moduleKey === FOLLOW_AUTOMATION_MODULE_KEY) {
    const fanId = delivery.targetId || delivery.fanId;
    if (fanId) await db.followAutomationCandidate.updateMany({
      where: followCandidateOwnerWhere(delivery),
      data: { latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: status, latestError: failureCode },
    });
  }
  if (delivery.moduleKey === SFS_MODULE_KEY) {
    const candidateId = delivery.payload && typeof delivery.payload === "object" ? delivery.payload.candidateId : null;
    if (candidateId) await db.sfsTargetCandidate.updateMany({
      where: { ...require('./sfs-mutation-authority-service').sfsCandidateWhere(delivery), ...staleFence },
      data: { latestDeliveryId: delivery.id, latestActionType: delivery.actionType, latestStatus: status, latestError: failureCode },
    });
  }
}

function effectiveModuleEnabled(snapshot, moduleKey) {
  if (moduleKey === FOLLOW_BACK_MODULE_KEY) return snapshot.effective.followBackEnabled;
  if (moduleKey === BUMPS_MODULE_KEY) return snapshot.effective.bumpsEnabled;
  if (moduleKey === LIKES_MODULE_KEY) return snapshot.effective.likesEnabled;
  if (moduleKey === FOLLOW_AUTOMATION_MODULE_KEY) return snapshot.effective.followEnabled;
  if (moduleKey === SFS_MODULE_KEY) return snapshot.effective.sfsEnabled;
  return snapshot.effective.workspaceEnabled && snapshot.effective.creatorEnabled;
}

async function projectControlDeliveryBatch(db, rows) {
  // Match the former per-row projection, including its stale generation/owner
  // fences. One bounded update per domain avoids thousands of network trips
  // while the workspace control transaction holds its exclusive write fence.
  const noManualLike = `c."manualDecision" IS NULL AND c.state NOT IN ('BLOCKED','IGNORED','CANCELED')
    AND (c."decisionRevision">0 OR coalesce(c."latestError",'') NOT IN ('block','ignore','canceled')
      OR c.state NOT IN ('ELIGIBLE','DISCOVERED','SKIPPED','STALE','ALREADY_LIKED'))`;
  const domains = [
    { module: FOLLOW_BACK_MODULE_KEY, table: "FollowBackCandidate", state: true,
      match: 'c."agencyId"=d."agencyId" AND c."creatorId"=d."creatorId" AND c."fanId"=d."targetId" AND c.generation=d.generation AND NOT c.ignored AND NOT c.blocked' },
    { module: LIKES_MODULE_KEY, table: "AutomationContentCandidate", state: true,
      match: 'c."agencyId"=d."agencyId" AND c."creatorId"=d."creatorId" AND c."contentType"=\'post\' AND c."contentId"=d."targetId" AND (d."candidateId"=\'\' OR d."candidateId"=c.id) AND c.generation=d.generation AND ' + noManualLike },
    { module: FOLLOW_AUTOMATION_MODULE_KEY, table: "FollowAutomationCandidate", state: false,
      match: 'c."agencyId"=d."agencyId" AND c."creatorId"=d."creatorId" AND c."fanId"=d."targetId" AND ' + followCandidateOwnerSql() },
    { module: SFS_MODULE_KEY, table: "SfsTargetCandidate", state: false,
      match: 'c."agencyId"=d."agencyId" AND c."creatorId"=d."creatorId" AND c."id"=d."candidateId" AND c."generation"=d."generation" AND c."completedAt" IS NULL AND c."state"<>\'COMPLETED\'' },
  ];
  for (const domain of domains) {
    const records = rows.filter(row => row.moduleKey === domain.module).map(row => ({
      id: row.id, agencyId: row.agencyId, creatorId: row.creatorId, actionType: row.actionType,
      status: row.failureCode === "control_outcome_recovery" ? "RECONCILE_REQUIRED" : row.status, error: row.failureCode,
      targetId: row.targetId || (domain.module === LIKES_MODULE_KEY ? object(row.payload).postId : row.fanId) || null,
      candidateId: typeof row.payload?.candidateId === "string" ? row.payload.candidateId.trim().slice(0, 160) : "",
      generation: Number.isSafeInteger(row.generation) ? row.generation : -1,
    }));
    if (!records.length) continue;
    await db.$executeRawUnsafe(`WITH input AS (
        SELECT * FROM jsonb_to_recordset($1::jsonb) AS d(id text,"agencyId" text,"creatorId" text,"actionType" text,"targetId" text,"candidateId" text,generation integer,status text,error text)
      ), chosen AS (
        SELECT DISTINCT ON (c."id") c."id",d.id AS "deliveryId",d."actionType",d."generation",d.status,d.error
        FROM "${domain.table}" c JOIN input d ON ${domain.match}
        WHERE c."latestDeliveryId" IS NULL OR c."latestDeliveryId"=d.id
        ORDER BY c."id",d.id ASC
      ) UPDATE "${domain.table}" c SET ${domain.state ? '"state"=chosen.status,' : ''}
        "latestDeliveryId"=chosen."deliveryId","latestActionType"=chosen."actionType","latestStatus"=chosen.status,"latestError"=chosen.error,
        "updatedAt"=clock_timestamp() AT TIME ZONE 'UTC'
      FROM chosen WHERE c."id"=chosen."id" AND (c."latestDeliveryId" IS NULL OR c."latestDeliveryId"=chosen."deliveryId")
        AND c."generation"=chosen."generation"
        ${domain.module === LIKES_MODULE_KEY ? "AND " + noManualLike : ""}
        ${domain.module === FOLLOW_BACK_MODULE_KEY ? "AND NOT c.ignored AND NOT c.blocked" : ""}
        ${domain.module === FOLLOW_AUTOMATION_MODULE_KEY ? "AND " + followCandidateOwnerSql("c", "chosen", "deliveryId") : ""}`, JSON.stringify(records));
  }
}

async function setAutomationControl({ agencyId, userId, scope, creatorId = null, moduleKey = null, enabled, settings, db = prisma, _commitFenceHeld = false }) {
  if (!_commitFenceHeld && typeof db.$transaction === "function") {
    return runDbTransaction(db, (tx) => setAutomationControl({
      agencyId, userId, scope, creatorId, moduleKey, enabled, settings, db: tx, _commitFenceHeld: true,
    }), { timeout: 30_000 });
  }
  const normalizedScope = clean(scope, 40);
  if (!normalizedScope || !["workspace", "creator", "module"].includes(normalizedScope)) {
    throw Object.assign(new Error("Invalid automation control scope"), { code: "INVALID_CONTROL_SCOPE", status: 400 });
  }
  // Creator retirement takes the creator row before this fence. Match it before
  // the control upsert can acquire a CreatorAccount foreign-key row lock.
  // Workspace control has no creator FK and never acquires creator rows after
  // its exclusive agency fence, including failure projection below.
  if (normalizedScope !== "workspace" && creatorId) {
    await require('./sfs-mutation-authority-service').lockSfsScope(db,{agencyId,creatorId});
  } else {
    await require('./billing-write-admission-service').lockBillingWriteAdmission({db,agencyId});
    await lockAutomationWriteCommitFence({ db, agencyId, creatorId: null });
  }
  if (normalizedScope !== "workspace") await requireCreator(agencyId, creatorId, db);
  if (normalizedScope === "module" && !SUPPORTED_MODULE_KEYS.has(moduleKey)) {
    throw Object.assign(new Error("Unsupported module key"), { code: "UNSUPPORTED_MODULE", status: 400 });
  }

  const scopeKey = normalizedScope === "workspace"
    ? workspaceScopeKey()
    : normalizedScope === "creator"
      ? creatorScopeKey(creatorId)
      : moduleScopeKey(creatorId, moduleKey);
  const existing = await db.automationControlState.findUnique({ where: { agencyId_scopeKey: { agencyId, scopeKey } } });
  const isModule = normalizedScope === "module";
  const stored = object(existing?.settings);
  // A missing module is OFF. Workspace/creator switches represent absence
  // of a pause. Older forms echo the last nested switch in their full DTO.
  const priorEnabled = isModule ? existing?.enabled === true : existing?.enabled !== false;
  const nextEnabled = enabled === undefined ? priorEnabled : enabled;
  if (typeof nextEnabled !== "boolean")
    throw Object.assign(new Error("enabled — допустимы только true или false"), {code:"AUTOMATION_SETTING_TYPE",field:"enabled",status:400});
  // Legacy control DTOs can repeat the top-level flag in settings.
  // Accept only an exact echo. Its presence never triggers a transition.
  if (!isModule && Object.hasOwn(settings ?? {}, "enabled")) {
    if (settings.enabled !== nextEnabled)
      throw Object.assign(new Error("enabled не совпадает с переключателем"), {code:"AUTOMATION_SETTING_SWITCH",field:"enabled",status:400});
    settings = {...settings};
    delete settings.enabled;
  }
  let nextSettings;
  let withdrawal;
  if (normalizedScope === "creator") {
    if (settings !== undefined && Object.keys(settings).length)
      throw Object.assign(new Error("У модели доступен только переключатель enabled"), {code:"AUTOMATION_SETTING_UNKNOWN",field:"settings",status:400});
    nextSettings = stored;
  } else {
    const section = isModule ? moduleKey : "workspace";
    const previous = readAutomationSettings(section, stored);
    const patch = settings === undefined ? {} : settings;
    if (isModule && patch?.enabled !== undefined && patch.enabled !== nextEnabled && patch.enabled !== (priorEnabled && previous.enabled))
      throw Object.assign(new Error("Измените enabled отдельным переключателем модуля"), {code:"AUTOMATION_SETTING_SWITCH",field:"enabled",status:400});
    // Validate the merged pair, including a persisted partner omitted by the
    // client. Switch-only writes must stay possible for a malformed legacy row.
    nextSettings = settings === undefined && existing ? {...stored} :
      {...stored, ...validateAutomationPatch(section, patch, stored)};
    if (isModule) {
      nextSettings.enabled = enabled === undefined && existing ? previous.enabled : nextEnabled;
      if (settings !== undefined && (moduleKey === BUMPS_MODULE_KEY || moduleKey === SFS_MODULE_KEY)) {
        withdrawal = await require("./automation-withdrawal-service").withdrawSettings(db, {
          agencyId, creatorId, moduleKey, previous, next: nextSettings, stored
        });
      }
    }
    // Validation and withdrawal use the full effective object. A repair must
    // not persist defaults for unrelated absent fields in the old record.
    if (existing && settings !== undefined) {
      for (const key of Object.keys(automationDefaults(section))) {
        if (!Object.hasOwn(stored, key) && !Object.hasOwn(patch, key)
            && !(key === "enabled" && enabled !== undefined)) delete nextSettings[key];
      }
    }
  }

  const now = await dbAuthorityNow({ db });
  const updatedAt = existing?.updatedAt
    ? new Date(Math.max(+now, +new Date(existing.updatedAt) + 1)) : now;
  const row = await db.automationControlState.upsert({
    where: { agencyId_scopeKey: { agencyId, scopeKey } },
    create: {
      agencyId,
      scopeKey,
      updatedAt,
      creatorId: normalizedScope === "workspace" ? null : creatorId,
      moduleKey: normalizedScope === "module" ? moduleKey : null,
      enabled: nextEnabled,
      settings: nextSettings,
      updatedByUserId: userId || null,
    },
    update: {
      // Keep the optimistic token advancing even for writes within one ms.
      updatedAt,
      enabled: nextEnabled,
      settings: nextSettings,
      updatedByUserId: userId || null,
    },
  });

  // Persist only the authoritative switch and its durable work item here.
  // A parameter-only save must not restart an in-flight transition.
  const transition = enabled !== undefined
    ? await enqueueControl(db, row)
    : await currentTransition(db, agencyId, {scopeKey});
  return {
    ok: true,
    control: row,
    transition,
    ...(withdrawal ? {withdrawal} : {}),
    changedDeliveries: 0,
    changedJobs: 0,
    snapshot: creatorId ? await getAutomationControlSnapshot({ agencyId, creatorId, db, forEditor: true }) : null,
  };
}

async function assertAutomationEnabled({ agencyId, creatorId, moduleKey, db = prisma }) {
  const snapshot = await getAutomationControlSnapshot({ agencyId, creatorId, db });
  if (!snapshot.effective.workspaceEnabled) throw Object.assign(new Error("Automation workspace is disabled"), { code: "workspace_disabled", status: 409 });
  if (!snapshot.effective.creatorEnabled) throw Object.assign(new Error("Creator automation is disabled"), { code: "creator_disabled", status: 409 });
  if (!effectiveModuleEnabled(snapshot, moduleKey)) {
    throw Object.assign(new Error(`${moduleKey || "Automation module"} is disabled`), { code: "module_disabled", status: 409 });
  }
  return snapshot;
}

module.exports = {
  projectControlDeliveryState,
  projectControlDeliveryBatch,
  RESUME_ELIGIBLE_DELIVERIES_SQL,
  FOLLOW_BACK_MODULE_KEY,
  BUMPS_MODULE_KEY,
  LIKES_MODULE_KEY,
  FOLLOW_AUTOMATION_MODULE_KEY,
  SFS_MODULE_KEY,
  SUPPORTED_MODULE_KEYS,
  ACTIVE_DELIVERY_STATUSES,
  QUEUED_DELIVERY_STATUSES,
  DEFAULT_WORKSPACE_SETTINGS,
  DEFAULT_FOLLOW_BACK_SETTINGS,
  DEFAULT_BUMP_SETTINGS,
  DEFAULT_LIKES_SETTINGS,
  DEFAULT_FOLLOW_AUTOMATION_SETTINGS,
  DEFAULT_SFS_SETTINGS,
  normalizeWorkspaceSettings,
  normalizeFollowBackSettings,
  normalizeBumpSettings,
  normalizeLikesSettings,
  normalizeFollowAutomationSettings,
  normalizeSfsSettings,
  getAutomationControlSnapshot,
  setAutomationControl,
  assertAutomationEnabled,
  requireCreator,
};
