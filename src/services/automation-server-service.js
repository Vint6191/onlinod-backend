"use strict";

const prisma = require("../prisma");
const {
  cleanString,
  optionalString,
  boolValue,
  clampInt,
  safeDate,
  compactJson,
  parseLimit: sharedParseLimit,
  parseOffset: sharedParseOffset,
  requireCreator: sharedRequireCreator,
} = require("./server-store-utils");
const { classifyProgrammaticCustomMediaProvenance } = require("./custom-content-delivery-service");
const { normalizeBumpContent } = require("./bump-content");
const { validateAutomationPatch } = require("./automation-settings-contract");
const {
  bumpDefaults, sfsDefaults, sectionFor, taskOptions, templateTitle, sfsContent, sfsRules,
} = require("./automation-template-contract");
const { normalizeUsdCurrency, requireUsdCurrency } = require("./usd-money-contract");

function normalizeConfiguredMoney(value) {
  if (Array.isArray(value)) return value.map(normalizeConfiguredMoney);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key,
    key === "currency" ? requireUsdCurrency(child) : normalizeConfiguredMoney(child)]));
}

const TASK_TYPE_ALIASES = Object.freeze({
  winback: "sfs_hunter",
  sfshunter: "sfs_hunter",
  sfs: "sfs_hunter",
  sfs_hunter: "sfs_hunter",
});

const TASK_TYPES = new Set([
  "bump_online",
  "hidden_online_scan",
  "hidden_online_list_sync",
  "follow_back",
  "sfs_hunter",
  "sfs_comment",
  "ai_chatter",
  "social_action",
  "custom",
]);

const EVENT_STATUSES = new Set(["info", "ok", "failed", "skipped", "warning"]);
const BUMP_TRASH_RETENTION_DAYS = 14;
const DAY_MS = 24 * 60 * 60 * 1000;
const ACTIVITY_CACHE_TTL_MS = 30 * 1000;
const EVENTS_CACHE_TTL_MS = 15 * 1000;
const activityCache = new Map();
const eventsCache = new Map();

function addDaysIso(date, days) {
  const d = date instanceof Date ? date : new Date(date || Date.now());
  const ms = Number.isFinite(d.getTime()) ? d.getTime() : Date.now();
  return new Date(ms + Math.max(0, Number(days || 0)) * DAY_MS).toISOString();
}

function toPlainObject(value) {
  return value && typeof value === "object" && !Array.isArray(value) ? value : {};
}

function cleanJsonForPrisma(value = {}, max = 4000) {
  return compactJson(value && typeof value === "object" && !Array.isArray(value) ? value : {}, max);
}

function clean(value, max = 5000) {
  return cleanString(value, max);
}

function optional(value, max = 5000) {
  return optionalString(value, max);
}

function normalizeTaskType(value) {
  const type = clean(value || "custom", 80).toLowerCase() || "custom";
  const normalized = TASK_TYPE_ALIASES[type] || type;
  return TASK_TYPES.has(normalized) ? normalized : "custom";
}

function normalizeStatus(value, fallback = "active") {
  const status = clean(value || fallback, 40).toLowerCase() || fallback;
  if (["active", "paused", "archived", "deleted"].includes(status)) return status;
  return fallback;
}

async function requireCreator(agencyId, creatorId) {
  const id = clean(creatorId, 100);
  if (!id) return null;
  return sharedRequireCreator(prisma, agencyId, id);
}

function parseLimit(value, fallback = 100, max = 1000) {
  return sharedParseLimit(value, fallback, max);
}

function parseOffset(value) {
  return sharedParseOffset(value);
}

function normalizeTaskInput(input = {}, { agencyId, userId, patch = false, existingType } = {}) {
  requireUsdCurrency(input.currency, { allowMissing: true });
  const data = {};
  if (!patch || input.type !== undefined) data.type = normalizeTaskType(input.type);
  const section = sectionFor(normalizeTaskType(input.type ?? existingType));
  if (!patch || input.title !== undefined || input.name !== undefined) data.title = section
    ? templateTitle(section, input.title ?? input.name)
    : clean(input.title || input.name || "Untitled automation", 180) || "Untitled automation";
  if (!patch || input.enabled !== undefined) data.enabled = section
    ? validateAutomationPatch(section, input.enabled === undefined ? {} : {enabled:input.enabled}).enabled
    : boolValue(input.enabled, true);
  if (!patch || input.status !== undefined) data.status = normalizeStatus(input.status, data.enabled === false ? "paused" : "active");
  if (!patch || input.creatorId !== undefined || input.accountId !== undefined) data.creatorId = optional(input.creatorId || input.accountId, 100);
  if (!patch || input.clientId !== undefined || input.id !== undefined) data.clientId = optional(input.clientId || input.id, 120);
  if (!patch || input.config !== undefined) data.config = section === "bumpTemplate"
    ? normalizeBumpContent(input.config || {}) : section === "sfsTemplate"
      ? sfsContent(normalizeConfiguredMoney(input.config || {}))
      : compactJson(normalizeConfiguredMoney(input.config || {}), 16000);
  if (!patch || input.triggers !== undefined) data.triggers = taskOptions(section, input.triggers);
  if (!patch || input.rules !== undefined) data.rules = taskOptions(section, input.rules);
  if (!patch || input.schedule !== undefined) data.schedule = compactJson(input.schedule || {}, 8000);
  if (!patch || input.stats !== undefined) data.stats = compactJson(input.stats || {}, 8000);
  if (!patch || input.metadata !== undefined) data.metadata = compactJson(input.metadata || {}, 4000);

  if (!patch) {
    data.agencyId = agencyId;
    data.createdByUserId = userId || null;
  }
  data.updatedByUserId = userId || null;
  return data;
}


function bumpMediaIds(value) {
  const out = [];
  const seen = new Set();
  for (const item of Array.isArray(value) ? value : []) {
    const row = item && typeof item === "object" && !Array.isArray(item) ? item : {};
    const raw = item && typeof item === "object" ? (row.id ?? row.mediaId ?? row.media_id ?? row.fileId) : item;
    const id = cleanString(raw, 120);
    if (!id || seen.has(id)) continue;
    seen.add(id); out.push(id);
  }
  return out;
}

async function assertReusableBumpMediaAllowed({ agencyId, creatorId, media, db = prisma }) {
  const ids = bumpMediaIds(media);
  for (let offset = 0; offset < ids.length; offset += 200) {
    const result = await classifyProgrammaticCustomMediaProvenance({
      agencyId, creatorId, mediaIds: ids.slice(offset, offset + 200), db,
    });
    if (!result?.ok || !Array.isArray(result.customMediaIds)) {
      throw automationTaskError("AUTOMATION_BUMP_MEDIA_PROVENANCE_INCOMPLETE", "Bump media provenance check returned an incomplete result", 503);
    }
    if (result.customMediaIds.length) {
      const err = automationTaskError("AUTOMATION_BUMP_CUSTOM_MEDIA_FORBIDDEN", "CUSTOM media cannot be saved or restored as reusable automation bump content", 409);
      err.customMediaIds = [...new Set(result.customMediaIds.map(String))];
      throw err;
    }
  }
}
function normalizeBumpToTask(input = {}, accountId = null) {
  const id = clean(input.id || input.clientId, 120);
  const title = templateTitle("bumpTemplate", input.title);
  const { enabled } = validateAutomationPatch("bumpTemplate", input.enabled === undefined ? {} : { enabled: input.enabled });
  const triggers = input.triggers && typeof input.triggers === "object" ? input.triggers : { fanOnline: bumpDefaults.fanOnline };
  const rules = input.rules && typeof input.rules === "object" ? input.rules : {};
  const trashedAt = input.trashedAt || input.deletedAt || null;
  const purgeAfter = input.purgeAfter || (trashedAt ? addDaysIso(trashedAt, BUMP_TRASH_RETENTION_DAYS) : null);
  const config = normalizeBumpContent(input);
  return {
    id: id || undefined,
    clientId: id || undefined,
    creatorId: accountId || input.creatorId || input.accountId || null,
    type: "bump_online",
    title,
    enabled: enabled && !trashedAt,
    status: trashedAt ? "deleted" : (enabled ? "active" : "paused"),
    config,
    triggers,
    rules,
    stats: input.stats || {},
    metadata: cleanJsonForPrisma({
      ...(toPlainObject(input.metadata)),
      legacyBump: true,
      createdAt: input.createdAt || null,
      updatedAt: input.updatedAt || null,
      trashedAt,
      purgeAfter,
      trashRetentionDays: BUMP_TRASH_RETENTION_DAYS,
    }),
  };
}


function statTemplateKeysForTask(task = {}) {
  return Array.from(new Set([
    clean(task.clientId, 120),
    clean(task.id, 120),
  ].filter(Boolean)));
}

function todayKeyUtc() {
  return new Date().toISOString().slice(0, 10);
}


function liveDeliverySentStatAlreadyCounted(row = {}) {
  const meta = toPlainObject(row?.result || {});
  if (meta.sentStatCounted === true || meta.serverSentStatCounted === true) return true;
  if (meta.statCounted === true || meta.statCounted === "sent") return true;
  const events = toPlainObject(meta.statEvents || {});
  return events.sent === true;
}

function syntheticStatRowsFromLiveDeliveries(rows = []) {
  const byKey = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row?.id || liveDeliverySentStatAlreadyCounted(row)) continue;
    if (!row.messageId && !row.sentAt) continue;
    const templateId = clean(row.contentCollectionId || "", 120);
    if (!templateId) continue;
    const day = row.sentAt instanceof Date && Number.isFinite(row.sentAt.getTime())
      ? row.sentAt.toISOString().slice(0, 10)
      : todayKeyUtc();
    const key = `${templateId}:${day}`;
    const prev = byKey.get(key) || { templateId, day, sent: 0, replied: 0, canceled: 0, expired: 0, failed: 0 };
    prev.sent += 1;
    byKey.set(key, prev);
  }
  return Array.from(byKey.values());
}

function mergeBumpStatRows(baseStats = {}, rows = []) {
  const today = todayKeyUtc();
  const stats = toPlainObject(baseStats);
  const totals = { sent: 0, replied: 0, canceled: 0, expired: 0, failed: 0, sentToday: 0, repliedToday: 0 };

  for (const row of Array.isArray(rows) ? rows : []) {
    const sent = Number(row?.sent || 0);
    const replied = Number(row?.replied || 0);
    totals.sent += sent;
    totals.replied += replied;
    totals.canceled += Number(row?.canceled || 0);
    totals.expired += Number(row?.expired || 0);
    totals.failed += Number(row?.failed || 0);
    if (row.sentToday !== undefined) {
      totals.sentToday += Number(row.sentToday || 0); totals.repliedToday += Number(row.repliedToday || 0);
    } else if (String(row?.day || "") === today) {
      totals.sentToday += sent;
      totals.repliedToday += replied;
    }
  }

  if (rows && rows.length) {
    stats.sent = totals.sent;
    stats.replied = totals.replied;
    stats.canceled = totals.canceled;
    stats.expired = totals.expired;
    stats.failed = totals.failed;
    stats.sentToday = totals.sentToday;
    stats.sent24h = totals.sentToday;
    stats.repliedToday = totals.repliedToday;
    stats.replies24h = totals.repliedToday;
    stats.replyRate = totals.sent > 0 ? Math.round((totals.replied / totals.sent) * 10000) / 10000 : 0;
    stats.lastStatAt = stats.lastStatAt || new Date().toISOString();
  } else {
    stats.sentToday = Number(stats.sentToday || stats.sent24h || 0);
    stats.sent24h = Number(stats.sent24h || stats.sentToday || 0);
    stats.repliedToday = Number(stats.repliedToday || stats.replies24h || 0);
    stats.replies24h = Number(stats.replies24h || stats.repliedToday || 0);
  }

  return stats;
}

async function loadBumpStatsByTemplate({ agencyId, creatorId, tasks = [] } = {}) {
  const keys = Array.from(new Set((tasks || []).flatMap(statTemplateKeysForTask))).filter(Boolean);
  if (!agencyId || !keys.length) return new Map();
  const cid = clean(creatorId, 100) || null;
  const [rows, liveRows] = await Promise.all([
    prisma.$queryRawUnsafe(`SELECT "templateId",sum(sent)::bigint sent,sum(replied)::bigint replied,
      sum(canceled)::bigint canceled,sum(expired)::bigint expired,sum(failed)::bigint failed,
      coalesce(sum(sent) FILTER(WHERE day=$4),0)::bigint "sentToday",coalesce(sum(replied) FILTER(WHERE day=$4),0)::bigint "repliedToday"
      FROM "BumpDeliveryStat" WHERE "agencyId"=$1 AND ($2::text IS NULL OR "creatorId"=$2) AND "templateId"=ANY($3::text[]) GROUP BY "templateId"`,agencyId,cid,keys,todayKeyUtc()),
    prisma.$queryRawUnsafe(`SELECT "contentCollectionId" AS "templateId",count(*)::bigint sent,
      count(*) FILTER(WHERE coalesce(to_char("sentAt" AT TIME ZONE 'UTC','YYYY-MM-DD'),$4)=$4)::bigint "sentToday",
      0 AS replied,0 AS canceled,0 AS expired,0 AS failed,0 AS "repliedToday"
      FROM "AutomationDelivery" WHERE "agencyId"=$1 AND ($2::text IS NULL OR "creatorId"=$2)
        AND "originKind"='AUTOMATION' AND "contentCollectionId"=ANY($3::text[])
        AND status IN ('sent','pending_reply','checking_reply','cancel_claimed') AND ("messageId" IS NOT NULL OR "sentAt" IS NOT NULL)
        AND coalesce(result->>'sentStatCounted','false')<>'true' AND coalesce(result->>'serverSentStatCounted','false')<>'true'
        AND coalesce(result->>'statCounted','false') NOT IN ('true','sent') AND coalesce(result->'statEvents'->>'sent','false')<>'true'
      GROUP BY "contentCollectionId"`,agencyId,cid,keys,todayKeyUtc()),
  ]);
  const byTemplate = new Map();
  for (const row of [...rows,...liveRows]) {
    const key = clean(row.templateId,120);
    if (!byTemplate.has(key)) byTemplate.set(key,[]);
    byTemplate.get(key).push(row);
  }
  return byTemplate;
}

function taskToBumpWithStats(task, statsRows = []) {
  const bump = taskToBump(task);
  bump.stats = mergeBumpStatRows(bump.stats || {}, statsRows || []);
  return bump;
}

function taskToBump(task) {
  const config = task?.config && typeof task.config === "object" ? task.config : {};
  const rules = task?.rules && typeof task.rules === "object" ? task.rules : {};
  const triggers = task?.triggers && typeof task.triggers === "object" ? task.triggers : {};
  const stats = task?.stats && typeof task.stats === "object" ? task.stats : {};
  const metadata = task?.metadata && typeof task.metadata === "object" ? task.metadata : {};
  const trashedAt = task?.deletedAt || task?.status === "deleted" ? (task.deletedAt || metadata.trashedAt || task.updatedAt) : null;
  const purgeAfter = trashedAt ? (metadata.purgeAfter || addDaysIso(trashedAt, BUMP_TRASH_RETENTION_DAYS)) : null;
  return {
    schemaVersion: Number(config.schemaVersion || 1) || 1,
    id: task.clientId || task.id,
    serverTaskId: task.id,
    accountId: task.creatorId || "",
    creatorId: task.creatorId || null,
    enabled: task.enabled === true && task.status !== "deleted" && !task.deletedAt && normalizeUsdCurrency(config.currency, { allowMissing: true }) !== null,
    title: task.title ?? "Bump",
    messageText: config.messageText ?? config.text ?? "",
    price: normalizeUsdCurrency(config.currency, { allowMissing: true }) ? Number(config.price ?? (Number(config.priceCents || 0) / 100)) || 0 : null,
    lockedText: config.lockedText === true || config.paidMode === "paid_text",
    currency: normalizeUsdCurrency(config.currency, { allowMissing: true }),
    media: Array.isArray(config.media) ? config.media : [],
    triggers,
    rules,
    stats,
    trashedAt,
    purgeAfter,
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

async function listTasks({ agencyId, query = {} }) {
  const type = clean(query.type,80), creatorId = clean(query.creatorId || query.accountId,100);
  const params=[agencyId], clauses=['"agencyId"=$1'];
  const add = (sql,value) => { params.push(value); clauses.push(sql.replace('?',`$${params.length}`)); };
  if (type) add('type=?',normalizeTaskType(type));
  if (creatorId) add('"creatorId"=?',creatorId);
  const filter=clean(query.filter,20);
  if (filter && !["active","enabled","paused","trash"].includes(filter)) throw automationTaskError("AUTOMATION_TEMPLATE_FILTER_INVALID","Invalid template filter",400);
  if (filter==='trash') clauses.push('"deletedAt" IS NOT NULL');
  else if (filter || !boolValue(query.includeDeleted || query.includeTrash,false)) clauses.push('"deletedAt" IS NULL');
  if (filter==='enabled') clauses.push('enabled=true');
  if (filter==='paused') clauses.push('enabled=false');
  if (!filter && clean(query.status,40)) add('status=?',clean(query.status,40));
  const search=require("./automation-search").automationSearch(query.search,"templateSearch"),trigger=clean(query.trigger,80);
  if (search) {
    params.push(search); const n=params.length;
    clauses.push(`(position(lower($${n}) in lower(title))>0 OR position(lower($${n}) in lower(coalesce(config->>'messageText',config->>'commentText',config->>'text','')))>0)`);
  }
  if (trigger) {
    if (!["fanOnline","fanSubscribed","hiddenOnlineSignal","paidSubscriber","freeSubscriber"].includes(trigger)) throw automationTaskError("AUTOMATION_TEMPLATE_FILTER_INVALID","Invalid trigger",400);
    add("triggers->>?='true'",trigger);
  }
  const take=parseLimit(query.limit,200,1000),skip=parseOffset(query.offset),expected=query.snapshotRevision;
  if (expected!==undefined && (typeof expected!=="string" || !/^\d{1,19}$/.test(expected))) throw automationTaskError("AUTOMATION_TEMPLATE_SNAPSHOT_INVALID","Invalid template snapshot",400);
  if (skip && expected===undefined) throw automationTaskError("AUTOMATION_TEMPLATE_SNAPSHOT_REQUIRED","Reload templates from the first page",428);
  return prisma.$transaction(async tx => {
    const heads=await tx.$queryRawUnsafe('SELECT coalesce(sum(revision),0)::text revision FROM "AutomationTemplateScopeRevision" WHERE "agencyId"=$1 AND ($2::text IS NULL OR "creatorId"=$2)',agencyId,creatorId || null);
    const revision=heads[0]?.revision || "0";
    if (expected!==undefined && expected!==revision) throw automationTaskError("AUTOMATION_TEMPLATE_LIST_CHANGED","Templates changed; reload the first page",409);
    const sql=clauses.join(' AND ');
    const items=await tx.$queryRawUnsafe(`SELECT * FROM "AutomationTask" WHERE ${sql} ORDER BY "updatedAt" DESC,id DESC LIMIT $${params.length+1} OFFSET $${params.length+2}`,...params,take,skip);
    const count=Number((await tx.$queryRawUnsafe(`SELECT count(*) n FROM "AutomationTask" WHERE ${sql}`,...params))[0].n);
    const presented = items.map(task => {
      try { normalizeConfiguredMoney(task.config); return task; }
      catch (error) {
        if (error.code !== "UNSUPPORTED_CURRENCY") throw error;
        const redact = value => Array.isArray(value) ? value.map(redact) : value && typeof value === "object"
          ? Object.fromEntries(Object.entries(value).map(([key, child]) => [key, key === "currency" || /^(price|amount|gross|net|fee)(Cents)?$/.test(key) ? null : redact(child)])) : value;
        return { ...task, enabled: false, config: redact(task.config), monetaryUnavailableReason: "UNSUPPORTED_CURRENCY" };
      }
    });
    return {ok:true,items:presented,count,nextOffset:skip+items.length,hasMore:skip+items.length<count,snapshotRevision:revision};
  },{isolationLevel:"RepeatableRead",maxWait:5000,timeout:15000});
}

function automationTaskError(code, message, status = 409) {
  const err = new Error(message);
  err.status = status;
  err.code = code;
  return err;
}

function creatorTaskWhere({ agencyId, creatorId, id = null, clientId = null, type = null } = {}) {
  const where = { agencyId };
  const cid = clean(creatorId, 100);
  if (cid) where.creatorId = cid;
  if (id) where.id = clean(id, 120);
  if (clientId) where.clientId = clean(clientId, 120);
  if (type) where.type = type;
  return where;
}

// id and clientId each have a unique index, but neither index covers the
// other namespace. Resolve both before checking kind or accepting a new row.
function identityConflict() {
  return automationTaskError("AUTOMATION_TASK_ID_CONFLICT", "Template identity conflicts with an existing task. Reload the list.");
}

async function resolveTaskIdentity(db, { agencyId, creatorId: canonicalAccountId, type, id, clientId, creating = false }) {
  const keys = [...new Set([id, clientId].map(value => String(value ?? "").trim()).filter(Boolean))];
  if (!keys.length) return null;
  if (keys.some(key => key.length > 120)) throw identityConflict();
  const aliases = keys.flatMap(key => [{ id: key }, { clientId: key }]);
  const row = await db.automationTask.findFirst({ where: { agencyId, creatorId: canonicalAccountId, OR: aliases } });
  if (!row) {
    // A direct create cannot turn an existing foreign alias into a local key.
    if (creating && canonicalAccountId && await db.automationTask.findFirst({ where: { agencyId, OR: aliases }, select: { id: true } }))
      throw identityConflict();
    return null;
  }
  if ((type && row.type !== type) || keys.some(key => key !== row.id && key !== row.clientId)) throw identityConflict();
  // Check the reverse associations as well. An OR findFirst alone could
  // arbitrarily choose an owner when a legacy clientId is someone else's id.
  if (row.clientId !== row.id) {
    const reverse = [{ clientId: row.id }];
    if (row.clientId) reverse.push({ id: row.clientId });
    if (await db.automationTask.findFirst({ where: { agencyId, OR: reverse }, select: { id: true } })) throw identityConflict();
  }
  return row;
}

function checkTemplateVersion(row, expected) {
  if (expected === undefined) return;
  if ((row?.id ?? null) !== expected.id || (row?.updatedAt?.toISOString() ?? null) !== expected.updatedAt)
    throw automationTaskError("AUTOMATION_TEMPLATE_VERSION_CONFLICT", "Template changed. Reload before editing.");
}

function taskWriteWhere(row) {
  const {agencyId} = row;
  return { ...creatorTaskWhere({ agencyId, creatorId: row.creatorId, id: row.id, type: row.type }),
    creatorId: row.creatorId ?? null, updatedAt: row.updatedAt };
}

// Direct product routes enter the same creator fence as human commands.
// Inside an admitted human command db is already the transaction client.
async function runTemplateWrite(db, agencyId, creatorId, write) {
  return require("./db-transaction-service").runDbTransaction(db, async tx => {
    await require("./sfs-mutation-authority-service").lockSfsScope(tx, { agencyId, creatorId });
    return write(tx);
  }, { timeout: 30_000 });
}

async function updateTaskWithFence({ db = prisma, existing, data, notFoundCode = "AUTOMATION_TASK_NOT_FOUND" }) {
  const where = taskWriteWhere(existing);
  if (data.type !== undefined && data.type !== existing.type) throw identityConflict();
  // Editing via the server id preserves the original public id.
  if (data.clientId !== undefined) data.clientId = existing.clientId;
  const withdrawal = await require("./automation-withdrawal-service").withdrawTemplate(db, existing, data);
  // A second edit in the same millisecond must still invalidate the old CAS.
  if (existing?.updatedAt) data.updatedAt = new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1));
  let result;
  try {
    result = await db.automationTask.updateMany({ where, data });
  } catch (err) {
    if (err?.code === "P2002") {
      throw automationTaskError("AUTOMATION_TASK_ID_CONFLICT", "Automation task id/clientId conflicts with another creator task", 409);
    }
    throw err;
  }
  if (Number(result?.count || 0) !== 1) {
    throw automationTaskError(notFoundCode, "Automation task is outside the current creator boundary or no longer exists", 409);
  }
  const item = await db.automationTask.findFirst({ where: { ...where, updatedAt: data.updatedAt } });
  if (!item) throw identityConflict();
  return { ok: true, item, withdrawal };
}

async function upsertTask({ agencyId, userId, input = {}, expectedCreatorId = null, expectedVersion, db = prisma }) {
  const requestedCreatorId = clean(input.creatorId || input.accountId, 100);
  const canonicalCreatorId = clean(expectedCreatorId || requestedCreatorId, 100);
  if (expectedCreatorId && requestedCreatorId && requestedCreatorId !== canonicalCreatorId) {
    throw automationTaskError("AUTOMATION_TASK_CREATOR_MISMATCH", "Automation task creator does not match the validated creator", 409);
  }
  if (canonicalCreatorId && typeof db.$transaction === "function") {
    return runTemplateWrite(db, agencyId, canonicalCreatorId, tx => upsertTask({ agencyId, userId, input, expectedCreatorId, expectedVersion, db: tx }));
  }
  if (canonicalCreatorId) await sharedRequireCreator(db, agencyId, canonicalCreatorId);

  const existing = await resolveTaskIdentity(db, { agencyId, creatorId: canonicalCreatorId || null,
    type: normalizeTaskType(input.type), id: input.id || input.taskId, clientId: input.clientId, creating: true });
  checkTemplateVersion(existing, expectedVersion);
  const canonicalInput = canonicalCreatorId
    ? { ...input, creatorId: canonicalCreatorId, accountId: canonicalCreatorId, clientId: input.clientId || input.id }
    : { ...input, clientId: input.clientId || input.id };
  const data = normalizeTaskInput(canonicalInput, { agencyId, userId });
  if (canonicalCreatorId) data.creatorId = canonicalCreatorId;
  if (data.metadata) delete data.metadata._templateRevision;
  const update = { ...data };
  delete update.agencyId;
  delete update.createdByUserId;

  if (existing) {
    return updateTaskWithFence({ db, existing, data: update, notFoundCode: "AUTOMATION_TEMPLATE_VERSION_CONFLICT" });
  }

  try {
    // A newly created server identity never accepts a legacy epoch-zero
    // snapshot that referred to a now-reused clientId only.
    if (["bump_online", "sfs_comment"].includes(data.type)) {
      data.metadata = { ...data.metadata, _templateRevision: 1 };
    }
    const item = await db.automationTask.create({ data: { ...data, clientId: data.clientId || null } });
    return { ok: true, item, withdrawal: { count: 0, reasons: [] } };
  } catch (err) {
    if (err?.code === "P2002") {
      throw automationTaskError("AUTOMATION_TASK_ID_CONFLICT", "Automation task id/clientId conflicts with another creator task", 409);
    }
    throw err;
  }
}

async function patchTask({ agencyId, userId, taskId, patch = {}, creatorId = null, db = prisma }) {
  const id = taskId;
  const cid = clean(creatorId, 100);
  if (cid && typeof db.$transaction === "function") {
    return runTemplateWrite(db, agencyId, cid, tx => patchTask({ agencyId, userId, taskId, patch, creatorId, db: tx }));
  }
  const existing = await resolveTaskIdentity(db, { agencyId, creatorId: cid || null, id });
  if (!existing) throw automationTaskError("AUTOMATION_TASK_NOT_FOUND", "Automation task not found", 404);
  if (existing.creatorId && (!cid || String(existing.creatorId) !== cid)) {
    throw automationTaskError("AUTOMATION_TASK_CREATOR_MISMATCH", "Creator-owned task requires its canonical creator boundary", 409);
  }
  if ((patch.type !== undefined && normalizeTaskType(patch.type) !== existing.type) ||
      [patch.id, patch.clientId].some(key => key !== undefined && key !== existing.id && key !== existing.clientId))
    throw identityConflict();
  const data = normalizeTaskInput(patch, { agencyId, userId, patch: true, existingType: existing.type });
  if (data.enabled === true || data.status === "active") normalizeConfiguredMoney(data.config ?? existing.config);
  delete data.agencyId;
  delete data.createdByUserId;
  if (existing.creatorId) {
    data.creatorId = String(existing.creatorId);
  } else if (patch.creatorId !== undefined || patch.accountId !== undefined) {
    const requested = clean(patch.creatorId || patch.accountId, 100);
    if (requested) await requireCreator(agencyId, requested);
    data.creatorId = requested || null;
  }
  return updateTaskWithFence({ db, existing, data, notFoundCode: "AUTOMATION_TASK_CREATOR_MISMATCH" });
}

async function trashTask({ agencyId, userId, taskId, creatorId = null, permanent = false, expectedVersion, db = prisma }) {
  const id = taskId;
  const cid = clean(creatorId, 100);
  if (cid && typeof db.$transaction === "function") {
    return runTemplateWrite(db, agencyId, cid, tx => trashTask({ agencyId, userId, taskId, creatorId, permanent, expectedVersion, db: tx }));
  }
  const existing = await resolveTaskIdentity(db, { agencyId, creatorId: cid || null, id });
  checkTemplateVersion(existing, expectedVersion);
  if (!existing) throw automationTaskError("AUTOMATION_TASK_NOT_FOUND", "Automation task not found", 404);
  if (existing.creatorId && (!cid || String(existing.creatorId) !== cid)) {
    throw automationTaskError("AUTOMATION_TASK_CREATOR_MISMATCH", "Creator-owned task is outside the requested creator boundary", 409);
  }
  if (permanent) {
    const where = taskWriteWhere(existing);
    const deleted = await db.automationTask.deleteMany({ where });
    if (Number(deleted?.count || 0) !== 1) throw automationTaskError("AUTOMATION_TASK_CREATOR_MISMATCH", "Automation task delete lost creator authority", 409);
    const withdrawal = await require("./automation-withdrawal-service").withdrawTemplate(db, existing, null);
    return { ok: true, deleted: true, withdrawal };
  }
  const deletedAt = new Date();
  const meta = toPlainObject(existing.metadata);
  return updateTaskWithFence({ db,
    existing,
    notFoundCode: "AUTOMATION_TASK_CREATOR_MISMATCH",
    data: {
      status: "deleted",
      enabled: false,
      deletedAt,
      updatedByUserId: userId || null,
      metadata: cleanJsonForPrisma({
        ...meta,
        trashedAt: deletedAt.toISOString(),
        purgeAfter: addDaysIso(deletedAt, BUMP_TRASH_RETENTION_DAYS),
        trashRetentionDays: BUMP_TRASH_RETENTION_DAYS,
      }),
    },
  });
}

async function restoreTask({ agencyId, userId, taskId, creatorId = null, expectedVersion, db = prisma }) {
  const id = taskId;
  const cid = clean(creatorId, 100);
  if (cid && typeof db.$transaction === "function") {
    return runTemplateWrite(db, agencyId, cid, tx => restoreTask({ agencyId, userId, taskId, creatorId, expectedVersion, db: tx }));
  }
  const existing = await resolveTaskIdentity(db, { agencyId, creatorId: cid || null, id });
  checkTemplateVersion(existing, expectedVersion);
  if (!existing) throw automationTaskError("AUTOMATION_TASK_NOT_FOUND", "Automation task not found", 404);
  normalizeConfiguredMoney(existing.config);
  if (existing.creatorId && (!cid || String(existing.creatorId) !== cid)) {
    throw automationTaskError("AUTOMATION_TASK_CREATOR_MISMATCH", "Creator-owned task is outside the requested creator boundary", 409);
  }
  const meta = { ...toPlainObject(existing.metadata) };
  delete meta.trashedAt;
  delete meta.purgeAfter;
  delete meta.trashRetentionDays;
  return updateTaskWithFence({ db,
    existing,
    notFoundCode: "AUTOMATION_TASK_CREATOR_MISMATCH",
    data: { enabled: false, status: "active", deletedAt: null, metadata: cleanJsonForPrisma(meta), updatedByUserId: userId || null },
  });
}

async function gcExpiredBumps({ agencyId, creatorId = null } = {}) {
  const cutoff = new Date(Date.now() - BUMP_TRASH_RETENTION_DAYS * DAY_MS);
  const where = {
    agencyId,
    type: "bump_online",
    deletedAt: { lte: cutoff },
    status: "deleted",
  };
  const id = clean(creatorId, 100);
  if (id) where.creatorId = id;
  const result = await prisma.automationTask.deleteMany({ where });
  return { ok: true, deleted: result.count, cutoff, trashRetentionDays: BUMP_TRASH_RETENTION_DAYS };
}

async function listBumps({ agencyId, creatorId, query = {} }) {
  // Trash maintenance has a scheduler owner; paged reads never mutate their snapshot.
  const result = await listTasks({ agencyId, query: { ...query, type: "bump_online", creatorId, includeDeleted: query.includeTrash ?? query.includeDeleted ?? true } });
  const includeTrash = query.includeTrash !== "false" && query.includeTrash !== false;
  const statRowsByTemplate = await loadBumpStatsByTemplate({ agencyId, creatorId, tasks: result.items || [] });
  const items = result.items.map((task) => {
    const keys = statTemplateKeysForTask(task);
    const rows = keys.flatMap((key) => statRowsByTemplate.get(key) || []);
    return taskToBumpWithStats(task, rows);
  }).filter((item) => includeTrash || !item.trashedAt);
  return { ok: true, accountId: String(creatorId || ""), items, count: result.count, nextOffset: result.nextOffset, hasMore: result.hasMore, snapshotRevision: result.snapshotRevision, source: "server" };
}

async function saveBump({ agencyId, userId, accountId, input = {} }) {
  const canonicalAccountId = clean(accountId, 100);
  const taskInput = normalizeBumpToTask({ ...(input || {}), creatorId: canonicalAccountId, accountId: canonicalAccountId }, canonicalAccountId);
  await assertReusableBumpMediaAllowed({ agencyId, creatorId: canonicalAccountId, media: taskInput.config?.media, db: prisma });
  const result = await upsertTask({ agencyId, userId,
    input: { ...taskInput, id: input.id || taskInput.id, clientId: input.clientId || taskInput.clientId },
    expectedCreatorId: canonicalAccountId });
  return { ok: true, accountId: String(accountId || taskInput.creatorId || ""), withdrawal: result.withdrawal, item: taskToBump(result.item), task: result.item };
}

async function trashBump({ agencyId, userId, accountId, bumpId, permanent = false, restore = false }) {
  const id = bumpId;
  const canonicalAccountId = clean(accountId, 100);
  const task = await resolveTaskIdentity(prisma, { agencyId, creatorId: canonicalAccountId, id, type: "bump_online" });
  if (!task) {
    const err = new Error("Bump template not found");
    err.status = 404;
    err.code = "BUMP_NOT_FOUND";
    throw err;
  }
  if (restore) {
    const cfg = toPlainObject(task.config);
    await assertReusableBumpMediaAllowed({ agencyId, creatorId: canonicalAccountId, media: cfg.media || cfg.mediaFiles, db: prisma });
  }
  const expectedVersion = { id: task.id, updatedAt: task.updatedAt.toISOString() };
  const result = restore
    ? await restoreTask({ agencyId, userId, taskId: task.id, creatorId: canonicalAccountId, expectedVersion })
    : await trashTask({ agencyId, userId, taskId: task.id, creatorId: canonicalAccountId, permanent, expectedVersion });
  const items = accountId ? (await listBumps({ agencyId, creatorId: accountId, query: { includeTrash: true } })).items : [];
  return { ok: true, accountId: String(accountId || task.creatorId || ""), withdrawal: result.withdrawal, item: result.item ? taskToBump(result.item) : null, items };
}

function normalizeSfsCommentToTask(input = {}, accountId = null) {
  requireUsdCurrency(input.currency, { allowMissing: true });
  const id = clean(input.id || input.clientId, 120);
  const config = sfsContent(input);
  const title = templateTitle("sfsTemplate", input.title);
  const { enabled } = validateAutomationPatch("sfsTemplate", input.enabled === undefined ? {} : { enabled: input.enabled });
  const trashedAt = input.trashedAt || input.deletedAt || null;
  return {
    id: id || undefined,
    clientId: id || undefined,
    creatorId: accountId || input.creatorId || input.accountId || null,
    type: "sfs_comment",
    title,
    enabled: enabled && !trashedAt,
    status: trashedAt ? "deleted" : (enabled ? "active" : "paused"),
    config,
    triggers: {},
    rules: sfsRules(input),
    stats: input.stats || {},
    metadata: cleanJsonForPrisma({
      ...(toPlainObject(input.metadata)),
      sfsCommentTemplate: true,
      mediaDisabled: true,
      priceDisabled: true,
      createdAt: input.createdAt || null,
      updatedAt: input.updatedAt || null,
      trashedAt,
      purgeAfter: input.purgeAfter || (trashedAt ? addDaysIso(trashedAt, BUMP_TRASH_RETENTION_DAYS) : null),
      trashRetentionDays: BUMP_TRASH_RETENTION_DAYS,
    }),
  };
}

function taskToSfsComment(task = {}) {
  const cfg = toPlainObject(task.config);
  const rules = toPlainObject(task.rules);
  const meta = toPlainObject(task.metadata);
  const trashedAt = meta.trashedAt || (task.status === "deleted" && task.deletedAt ? task.deletedAt.toISOString() : null);
  return {
    schemaVersion: cfg.schemaVersion || 1,
    id: task.clientId || task.id,
    serverId: task.id,
    accountId: task.creatorId || "",
    creatorId: task.creatorId || "",
    templateType: "sfs_comment",
    enabled: task.enabled !== false && task.status !== "deleted",
    title: task.title ?? "SFS comment",
    commentText: cfg.commentText || cfg.messageText || "",
    messageText: cfg.commentText || cfg.messageText || "",
    text: cfg.commentText || cfg.messageText || "",
    media: [],
    price: 0,
    dailyUseLimit: rules.dailyUseLimit ?? sfsDefaults.dailyUseLimit,
    weight: rules.weight ?? sfsDefaults.weight,
    rules: {
      ...rules,
      dailyUseLimit: rules.dailyUseLimit ?? sfsDefaults.dailyUseLimit,
      weight: rules.weight ?? sfsDefaults.weight,
      forbidSameTemplateBackToBack: rules.forbidSameTemplateBackToBack ?? sfsDefaults.forbidSameTemplateBackToBack,
    },
    stats: toPlainObject(task.stats),
    trashedAt,
    purgeAfter: meta.purgeAfter || null,
    createdAt: task.createdAt ? task.createdAt.toISOString() : (meta.createdAt || null),
    updatedAt: task.updatedAt ? task.updatedAt.toISOString() : (meta.updatedAt || null),
  };
}

async function listSfsComments({ agencyId, creatorId, query = {} }) {
  const result = await listTasks({ agencyId, query: { ...query, type: "sfs_comment", creatorId, includeDeleted: query.includeTrash ?? query.includeDeleted ?? true } });
  const includeTrash = query.includeTrash !== "false" && query.includeTrash !== false;
  const items = result.items.map(taskToSfsComment).filter((item) => includeTrash || !item.trashedAt);
  return { ok: true, accountId: String(creatorId || ""), creatorId: String(creatorId || ""), items, count: result.count, nextOffset: result.nextOffset, hasMore: result.hasMore, snapshotRevision: result.snapshotRevision, source: "server" };
}

async function saveSfsComment({ agencyId, userId, accountId, input = {} }) {
  const canonicalAccountId = clean(accountId, 100);
  const taskInput = normalizeSfsCommentToTask({ ...(input || {}), creatorId: canonicalAccountId, accountId: canonicalAccountId }, canonicalAccountId);
  const result = await upsertTask({ agencyId, userId,
    input: { ...taskInput, id: input.id || taskInput.id, clientId: input.clientId || taskInput.clientId },
    expectedCreatorId: canonicalAccountId });
  return { ok: true, accountId: String(accountId || taskInput.creatorId || ""), withdrawal: result.withdrawal, item: taskToSfsComment(result.item), task: result.item };
}

async function trashSfsComment({ agencyId, userId, accountId, templateId, permanent = false, restore = false }) {
  const id = templateId;
  const canonicalAccountId = clean(accountId, 100);
  const task = await resolveTaskIdentity(prisma, { agencyId, creatorId: canonicalAccountId, id, type: "sfs_comment" });
  if (!task) {
    const err = new Error("SFS comment template not found");
    err.status = 404;
    err.code = "SFS_COMMENT_NOT_FOUND";
    throw err;
  }
  if (restore) {
    const cfg = toPlainObject(task.config);
    await assertReusableBumpMediaAllowed({ agencyId, creatorId: canonicalAccountId, media: cfg.media || cfg.mediaFiles, db: prisma });
  }
  const expectedVersion = { id: task.id, updatedAt: task.updatedAt.toISOString() };
  const result = restore
    ? await restoreTask({ agencyId, userId, taskId: task.id, creatorId: canonicalAccountId, expectedVersion })
    : await trashTask({ agencyId, userId, taskId: task.id, creatorId: canonicalAccountId, permanent, expectedVersion });
  const items = accountId ? (await listSfsComments({ agencyId, creatorId: accountId, query: { includeTrash: true } })).items : [];
  return { ok: true, accountId: String(accountId || task.creatorId || ""), withdrawal: result.withdrawal, item: result.item ? taskToSfsComment(result.item) : null, items };
}

// =============================================================================
// SFS Hunter v19.36 — server-owned target queue / forever ledger
// =============================================================================
const SFS_TYPE = "sfs_hunter";
const SFS_ACTION_TARGET = "sfs_comment_target";
const SFS_ACTION_UNFOLLOW = "sfs_unfollow_due";
const SFS_ACTION_USED_MARKER = "sfs_used_marker";
const SFS_ACTION_COMMENT_LIKE = "sfs_comment_like";
const SFS_DEFAULTS = Object.freeze({
  enabled: false,
  dailyLimit: 20,
  maxDailyLimit: 100,
  wallScanPosts: 40,
  maxPinnedPosts: 5,
  commentsMode: "all_pinned",
  actionDelayMinSec: 10,
  actionDelayMaxSec: 30,
  commentDelayMinSec: 15,
  commentDelayMaxSec: 45,
  unfollowMinMinutes: 3,
  unfollowMaxMinutes: 10,
  onlyFreeTargets: true,
  requirePinnedPosts: true,
  skipIfCommentExists: true,
  useTargetForever: true,
  huntingEnabled: true,
  commentLikesEnabled: true,
  commentLikesPerPost: 8,
  commentLikesDailyCap: 800,
});


function activityModuleFromType(type = "", meta = {}) {
  const t = clean(type, 100).toLowerCase();
  const m = clean(meta.module || meta.scope || "", 60).toLowerCase();
  if (m) return m;
  if (t.startsWith("sfs_")) return "sfs";
  if (t.startsWith("hidden_")) return "hidden";
  if (t.startsWith("follow_back")) return "follow_back";
  if (t.startsWith("bump_")) return "bump";
  if (t.includes("hidden")) return "hidden";
  if (t.includes("sfs")) return "sfs";
  if (t.includes("follow")) return "follow_back";
  if (t.includes("bump")) return "bump";
  return "automation";
}

function activityActionFromType(type = "", meta = {}) {
  const action = clean(meta.action || meta.event || "", 80);
  if (action) return action;
  const t = clean(type, 100).toLowerCase();
  if (t.startsWith("bump_")) return t.slice(5);
  if (t.startsWith("hidden_")) return t.slice(7);
  if (t.startsWith("sfs_")) return t.slice(4);
  if (t.startsWith("follow_back_")) return t.slice("follow_back_".length);
  return t || "activity";
}

function activityTitle({ module = "automation", action = "activity", meta = {}, fanId = null } = {}) {
  const fan = clean(meta.fanUsername || meta.username || meta.handle || meta.fanName || meta.name || fanId || "", 100);
  const target = clean(meta.targetUsername || meta.targetName || meta.targetUserId || "", 100);
  if (module === "bump" || module === "hidden") {
    if (action === "sent") return fan ? `sent to @${fan.replace(/^@+/, "")}` : "bump sent";
    if (action === "replied") return fan ? `@${fan.replace(/^@+/, "")} replied` : "fan replied";
    if (action === "bought") return fan ? `@${fan.replace(/^@+/, "")} bought` : "bump bought";
    if (action === "canceled") return fan ? `canceled for @${fan.replace(/^@+/, "")}` : "bump canceled";
    if (action === "failed") return fan ? `failed for @${fan.replace(/^@+/, "")}` : "bump failed";
    if (action === "skipped") return fan ? `skipped @${fan.replace(/^@+/, "")}` : "bump skipped";
  }
  if (module === "sfs") {
    if (action === "comment_sent") return target ? `commented @${target.replace(/^@+/, "")}` : "SFS comment sent";
    if (action === "already_commented") return target ? `already commented @${target.replace(/^@+/, "")}` : "SFS comment exists";
    if (action === "likes_sent") return target ? `liked comments @${target.replace(/^@+/, "")}` : "SFS likes sent";
    if (action === "skipped") return target ? `skipped @${target.replace(/^@+/, "")}` : "SFS skipped";
    if (action === "unfollowed") return target ? `unfollowed @${target.replace(/^@+/, "")}` : "SFS unfollowed";
  }
  if (module === "follow_back") {
    if (action === "done" || action === "followed") return fan ? `followed @${fan.replace(/^@+/, "")}` : "follow-back done";
    if (action === "skipped") return fan ? `skipped @${fan.replace(/^@+/, "")}` : "follow-back skipped";
    if (action === "failed") return fan ? `failed @${fan.replace(/^@+/, "")}` : "follow-back failed";
  }
  return meta.title || meta.label || `${module}.${action}`;
}

function activityResultText({ module = "automation", action = "activity", status = "info", amountCents = 0, meta = {} } = {}) {
  const reason = clean(meta.reason || meta.code || meta.error || meta.finalStatus || "", 120);
  if (module === "bump" || module === "hidden") {
    if (action === "replied") return meta.replyTimeText || "replied";
    if (action === "bought") return `bought $${Math.round(Number(amountCents || meta.amountCents || 0) / 100)}`;
    if (action === "sent") return "sent";
    if (action === "canceled") return "canceled";
    if (status === "failed" || action === "failed") return reason || "failed";
  }
  if (module === "sfs") {
    if (action === "comment_sent") return `${Number(meta.commentsSent || 1)} comment${Number(meta.commentsSent || 1) === 1 ? "" : "s"}`;
    if (action === "already_commented") return `${Number(meta.existingComments || 1)} existed`;
    if (action === "likes_sent") return `${Number(meta.likedComments || meta.likesSent || 0)} likes`;
    if (action === "unfollowed") return "unfollowed";
    if (action === "skipped") return reason || "skipped";
  }
  if (module === "follow_back") {
    if (action === "done" || action === "followed") return "followed";
    if (action === "skipped") return reason || "skipped";
    if (action === "failed") return reason || "failed";
  }
  return reason || status || action || "activity";
}

function automationActivityFromEvent(row = {}) {
  const meta = toPlainObject(row.metadata || {});
  const module = activityModuleFromType(row.type, meta);
  const action = activityActionFromType(row.type, meta);
  const status = clean(row.status || meta.status || "info", 40) || "info";
  return {
    id: row.id,
    createdAt: row.createdAt,
    ts: row.createdAt,
    module,
    action,
    status,
    creatorId: row.creatorId || row.accountId || meta.creatorId || meta.accountId || null,
    accountId: row.accountId || row.creatorId || meta.accountId || meta.creatorId || null,
    fanId: row.fanId || meta.fanId || null,
    fanUsername: meta.fanUsername || meta.username || meta.handle || null,
    targetUserId: meta.targetUserId || null,
    targetUsername: meta.targetUsername || null,
    templateId: meta.templateId || meta.bumpId || row.taskId || null,
    deliveryId: meta.deliveryId || null,
    jobId: row.jobId || meta.jobId || null,
    messageId: row.messageId || meta.messageId || null,
    postId: meta.postId || null,
    commentId: meta.commentId || null,
    amountCents: Number(row.amountCents || meta.amountCents || 0) || 0,
    reason: meta.reason || meta.code || meta.error || null,
    title: activityTitle({ module, action, meta, fanId: row.fanId }),
    result: activityResultText({ module, action, status, amountCents: row.amountCents, meta }),
    meta,
  };
}

function automationActivityFromDelivery(row = {}) {
  const meta = toPlainObject(row.result || {});
  const trigger = clean(row.trigger || meta.triggerKey || "", 80);
  const module = trigger === "hiddenOnlineSignal" || String(trigger).toLowerCase().includes("hidden") ? "hidden" : "bump";
  const status = clean(row.status || "scheduled", 40).toLowerCase();
  let action = status;
  if (["pending_reply", "sent", "checking_reply"].includes(status)) action = "sent";
  if (status === "online_queued" || status === "scheduled") action = "queued";
  const createdAt = row.sentAt || row.updatedAt || row.createdAt;
  const m = { ...meta, fanUsername: meta.fanUsername || meta.username || row.fanId, templateId: row.contentCollectionId, deliveryId: row.id, reason: meta.finalStatus || row.error || null };
  return {
    id: `delivery:${row.id}`,
    createdAt,
    ts: createdAt,
    module,
    action,
    status: status === "failed" ? "failed" : status === "skipped" ? "skipped" : "info",
    creatorId: row.creatorId,
    accountId: row.creatorId,
    fanId: row.fanId,
    fanUsername: m.fanUsername,
    templateId: row.contentCollectionId,
    deliveryId: row.id,
    messageId: row.messageId,
    amountCents: Number(row.priceCents || 0) || 0,
    reason: row.error || meta.error || meta.reason || null,
    title: activityTitle({ module, action, meta: m, fanId: row.fanId }),
    result: activityResultText({ module, action, status, amountCents: row.priceCents, meta: m }),
    meta: m,
  };
}

async function listActivity({ agencyId, query = {} }) {
  const creatorId = clean(query.creatorId || query.accountId, 100);
  const moduleFilter = clean(query.module, 60).toLowerCase();
  const take = parseLimit(query.limit, 60, 200);
  const sinceHours = clampInt(query.sinceHours, 72, 1, 24 * 30);
  const cacheKey = `${agencyId}:${creatorId || "all"}:${moduleFilter || "all"}:${take}:${sinceHours}`;
  const cached = activityCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < ACTIVITY_CACHE_TTL_MS) {
    return { ...cached.value, cached: true, cacheTtlMs: ACTIVITY_CACHE_TTL_MS };
  }
  const since = new Date(Date.now() - sinceHours * 60 * 60 * 1000);
  const eventWhere = { agencyId, createdAt: { gte: since } };
  if (creatorId) eventWhere.OR = [{ creatorId }, { accountId: creatorId }];
  const auditWhere = { agencyId, action: { startsWith: "automation." }, createdAt: { gte: since } };
  if (creatorId) auditWhere.OR = [
    { targetId: creatorId },
    { metadata: { path: ["creatorId"], equals: creatorId } },
  ];
  const [events, deliveries, audits] = await Promise.all([
    prisma.automationEvent.findMany({ where: eventWhere, orderBy: { createdAt: "desc" }, take: Math.min(60, take) }).catch(() => []),
    prisma.automationDelivery.findMany({ where: { agencyId, originKind: "AUTOMATION", ...(creatorId ? { creatorId } : {}), OR: [{ updatedAt: { gte: since } }, { sentAt: { gte: since } }, { createdAt: { gte: since } }] }, orderBy: { updatedAt: "desc" }, take: Math.min(120, Math.ceil(take * 2)) }).catch(() => []),
    prisma.auditLog.findMany({ where: auditWhere, orderBy: { createdAt: "desc" }, take: Math.min(120, Math.ceil(take * 1.5)) }).catch(() => []),
  ]);
  const rows = [];
  for (const row of events || []) rows.push(automationActivityFromEvent(row));
  for (const row of deliveries || []) rows.push(automationActivityFromDelivery(row));
  for (const row of audits || []) {
    const meta = toPlainObject(row.metadata);
    rows.push({
      id: `audit:${row.id}`, createdAt: row.createdAt, ts: row.createdAt, module: meta.moduleKey || "automation",
      action: String(row.action || "automation.event").replace(/^automation\./, ""), status: "info",
      creatorId: meta.creatorId || row.targetId || null, accountId: meta.creatorId || row.targetId || null,
      title: String(row.action || "Automation action"), result: meta.details?.action || meta.details?.path || "Recorded by backend", meta,
    });
  }
  const seen = new Set();
  const out = [];
  for (const row of rows.sort((a, b) => (Date.parse(b.ts || b.createdAt || 0) || 0) - (Date.parse(a.ts || a.createdAt || 0) || 0))) {
    if (!row?.id) continue;
    if (moduleFilter && String(row.module || "") !== moduleFilter) continue;
    const key = `${row.module}:${row.action}:${row.deliveryId || row.jobId || row.commentId || row.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(row);
    if (out.length >= take) break;
  }
  const value = { ok: true, items: out, count: out.length, source: "automation_activity_v1" };
  activityCache.set(cacheKey, { ts: Date.now(), value });
  if (activityCache.size > 250) {
    const cutoff = Date.now() - ACTIVITY_CACHE_TTL_MS * 2;
    for (const [key, rec] of activityCache) {
      if (!rec || rec.ts < cutoff || activityCache.size > 300) activityCache.delete(key);
    }
  }
  return value;
}

async function logEvent({ agencyId, userId, input = {} }) {
  eventsCache.clear();
  activityCache.clear();

  const item = await prisma.automationEvent.create({
    data: {
      agencyId,
      taskId: optional(input.taskId, 120),
      jobId: optional(input.jobId, 120),
      creatorId: optional(input.creatorId || input.accountId, 100),
      accountId: optional(input.accountId || input.creatorId, 100),
      fanId: optional(input.fanId || input.userId, 100),
      dialogId: optional(input.dialogId, 100),
      type: clean(input.type || input.eventType || "automation_event", 80) || "automation_event",
      status: EVENT_STATUSES.has(clean(input.status, 40)) ? clean(input.status, 40) : "info",
      messageId: optional(input.messageId, 120),
      amountCents: clampInt(input.amountCents, 0, 0),
      metadata: compactJson(input.metadata || input.result || {}, 4000),
      createdByUserId: userId || null,
    },
  });
  return { ok: true, item };
}

async function listEvents({ agencyId, query = {} }) {
  const where = { agencyId };
  const type = clean(query.type, 80);
  const creatorId = clean(query.creatorId || query.accountId, 100);
  const fanId = clean(query.fanId || query.userId, 100);
  if (type) where.type = type;
  if (creatorId) where.creatorId = creatorId;
  if (fanId) where.fanId = fanId;
  const take = parseLimit(query.limit, 100, 500);
  const skip = parseOffset(query.offset);
  const cacheKey = `${agencyId}:${type || "all"}:${creatorId || "all"}:${fanId || "all"}:${take}:${skip}`;
  const cached = eventsCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < EVENTS_CACHE_TTL_MS) {
    return { ...cached.value, cached: true, cacheTtlMs: EVENTS_CACHE_TTL_MS };
  }
  const [items, count] = await Promise.all([
    prisma.automationEvent.findMany({ where, orderBy: { createdAt: "desc" }, take, skip }),
    prisma.automationEvent.count({ where }),
  ]);
  const value = { ok: true, items, count, nextOffset: skip + items.length, hasMore: skip + items.length < count };
  eventsCache.set(cacheKey, { ts: Date.now(), value });
  if (eventsCache.size > 250) {
    const cutoff = Date.now() - EVENTS_CACHE_TTL_MS * 2;
    for (const [key, rec] of eventsCache) {
      if (!rec || rec.ts < cutoff || eventsCache.size > 300) eventsCache.delete(key);
    }
  }
  return value;
}

module.exports = {
  resolveTaskIdentity, checkTemplateVersion,
  listTasks,
  upsertTask,
  patchTask,
  trashTask,
  restoreTask,
  listBumps,
  saveBump,
  trashBump,
  listSfsComments,
  saveSfsComment,
  trashSfsComment,
  gcExpiredBumps,
  logEvent,
  listEvents,
  listActivity,
  taskToBump,
  taskToSfsComment, normalizeBumpToTask, normalizeSfsCommentToTask, assertReusableBumpMediaAllowed,
};
