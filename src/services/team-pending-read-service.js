"use strict";

const prisma = require("../prisma");
const { runDbTransaction } = require("./db-transaction-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { phase2CoverageStatus, FAMILY: PHASE2_COVERAGE_FAMILY, GENERATION: PHASE2_COVERAGE_GENERATION } = require("./phase2-work-coverage-authority-service");
const { isOwner, normalizeAssignedCreators } = require("./team-access-control");

const CURRENT_PENDING_DERIVATION_VERSION = "team_pending_v2";
const CURRENT_PENDING_PROJECTION_STATES = Object.freeze(["FULL", "INCOMPLETE_HISTORY"]);

function currentPendingProjectionWhere() {
  return {
    derivationVersion: CURRENT_PENDING_DERIVATION_VERSION,
    projectionState: { in: [...CURRENT_PENDING_PROJECTION_STATES] },
  };
}


function clean(value, max = 180) {
  const s = String(value ?? "").trim();
  return s ? s.slice(0, max) : null;
}

function clampLimit(value, fallback = 100) {
  const n = Number(value);
  return Math.max(1, Math.min(500, Number.isFinite(n) ? Math.floor(n) : fallback));
}

function creatorScopeWhere(allowedCreatorIds) {
  if (!Array.isArray(allowedCreatorIds)) return {};
  const ids = Array.from(new Set(allowedCreatorIds.map(String).map((id) => id.trim()).filter(Boolean)));
  return { creatorId: { in: ids.length ? ids : ["__none__"] } };
}


function extraSourceDetail(row) {
  const extra = row?.extra && typeof row.extra === "object" && !Array.isArray(row.extra) ? row.extra : {};
  return clean(extra.sourceDetail, 120);
}

function pairKey(creatorId, fanId) {
  return `${clean(creatorId, 160) || ""}\u0000${clean(fanId, 160) || ""}`;
}

async function pendingIdentityMaps({ agencyId, rows, db = prisma }) {
  const creatorIds = Array.from(new Set((rows || []).map((row) => clean(row?.creatorId, 160)).filter(Boolean)));
  const pairs = [];
  const seenPairs = new Set();
  for (const row of rows || []) {
    const creatorId = clean(row?.creatorId, 160);
    const fanId = clean(row?.fanId || row?.dialogId, 160);
    const key = pairKey(creatorId, fanId);
    if (!creatorId || !fanId || seenPairs.has(key)) continue;
    seenPairs.add(key);
    pairs.push({ creatorId, fanId });
  }

  const [creators, fans] = await Promise.all([
    creatorIds.length && db.creatorAccount?.findMany
      ? db.creatorAccount.findMany({ where: { agencyId, id: { in: creatorIds }, deletedAt: null }, select: { id: true, displayName: true, username: true, avatarUrl: true } })
      : Promise.resolve([]),
    pairs.length && db.creatorFan?.findMany
      ? db.creatorFan.findMany({
        where: { agencyId, OR: pairs.map((pair) => ({ creatorId: pair.creatorId, onlyFansUserId: pair.fanId })) },
        select: {
          creatorId: true,
          onlyFansUserId: true,
          username: true,
          displayName: true,
          avatarUrl: true,
          identityObservedAt: true,
          identitySource: true,
          relationshipCurrent: true,
          valueCurrent: true,
          fieldIssueState: true,
        },
      })
      : Promise.resolve([]),
  ]);

  const creatorMap = new Map((creators || []).map((row) => [row.id, row]));
  const fanMap = new Map();
  for (const fan of fans || []) {
    fanMap.set(pairKey(fan.creatorId, fan.onlyFansUserId), {
      onlyFansUserId: clean(fan.onlyFansUserId, 180),
      displayName: clean(fan.displayName, 240),
      username: clean(fan.username, 160)?.replace(/^@+/, '') || null,
      avatarUrl: clean(fan.avatarUrl, 2000),
      observedAt: fan.identityObservedAt || null,
      source: clean(fan.identitySource, 80),
      relationship: fan.relationshipCurrent ? {
        fanSubscribesToCreator: fan.relationshipCurrent.fanSubscribesToCreator ?? null,
        fanSubscriptionActive: fan.relationshipCurrent.fanSubscriptionActive ?? null,
        fanSubscriptionType: clean(fan.relationshipCurrent.fanSubscriptionType, 100),
        fanSubscriptionExpiresAt: fan.relationshipCurrent.fanSubscriptionExpiresAt || null,
        creatorFollowsFan: fan.relationshipCurrent.creatorFollowsFan ?? null,
        creatorFollowExpiresAt: fan.relationshipCurrent.creatorFollowExpiresAt || null,
        canReceiveChatMessage: fan.relationshipCurrent.canReceiveChatMessage ?? null,
        blocked: fan.relationshipCurrent.blocked ?? null,
        restricted: fan.relationshipCurrent.restricted ?? null,
        performer: fan.relationshipCurrent.performer ?? null,
        lastSeenAt: fan.relationshipCurrent.lastSeenAt || null,
        subscribePriceCents: fan.relationshipCurrent.subscribePriceCents ?? null,
        observedAt: fan.relationshipCurrent.observedAt || null,
        source: clean(fan.relationshipCurrent.source, 80),
      } : null,
      value: fan.valueCurrent ? {
        platformReportedTotalSpendCents: fan.valueCurrent.platformReportedTotalSpendCents == null ? null : Number(fan.valueCurrent.platformReportedTotalSpendCents),
        messagesSpentCents: fan.valueCurrent.messagesSpentCents == null ? null : Number(fan.valueCurrent.messagesSpentCents),
        subscriptionsSpentCents: fan.valueCurrent.subscriptionsSpentCents == null ? null : Number(fan.valueCurrent.subscriptionsSpentCents),
        tipsSpentCents: fan.valueCurrent.tipsSpentCents == null ? null : Number(fan.valueCurrent.tipsSpentCents),
        postsSpentCents: fan.valueCurrent.postsSpentCents == null ? null : Number(fan.valueCurrent.postsSpentCents),
        streamsSpentCents: fan.valueCurrent.streamsSpentCents == null ? null : Number(fan.valueCurrent.streamsSpentCents),
        lastActivityAt: fan.valueCurrent.lastActivityAt || null,
        availability: clean(fan.valueCurrent.availability, 40),
        observedAt: require("./fan-value-field-authority").confirmedValueAt(fan.valueCurrent, fan.fieldIssueState),
        fieldAuthority: require("./fan-value-field-authority").valueFieldAuthority(fan.valueCurrent),
        source: clean(fan.valueCurrent.source, 80),
      } : null,
    });
  }
  return { creatorMap, fanMap };
}

function secondsSince(value, now) {
  if (!value) return null;
  const start = new Date(value).getTime();
  const end = now instanceof Date ? now.getTime() : new Date(now || Date.now()).getTime();
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  return Math.max(0, Math.floor((end - start) / 1000));
}

function summarizePendingRows(rows, { now = new Date() } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  let incomingMessages = 0;
  let unassignedDialogs = 0;
  let seenDialogs = 0;
  let incompleteHistoryDialogs = 0;
  let olderThan15m = 0;
  let olderThan60m = 0;
  let oldestPendingSeconds = null;
  let oldestPendingAt = null;

  for (const row of list) {
    incomingMessages += Math.max(1, Number(row?.incomingCount || 1));
    if (String(row?.projectionState || "FULL").toUpperCase() === "INCOMPLETE_HISTORY") incompleteHistoryDialogs += 1;
    if (row?.ownerMemberId) seenDialogs += 1;
    else unassignedDialogs += 1;
    const age = secondsSince(row?.firstIncomingAt, now);
    if (age !== null) {
      if (age >= 15 * 60) olderThan15m += 1;
      if (age >= 60 * 60) olderThan60m += 1;
      if (oldestPendingSeconds === null || age > oldestPendingSeconds) {
        oldestPendingSeconds = age;
        oldestPendingAt = row?.firstIncomingAt || null;
      }
    }
  }

  return {
    source: "team_pending_dialog_v1",
    pendingDialogs: list.length,
    pendingIncomingMessages: incomingMessages,
    unassignedDialogs,
    seenDialogs,
    incompleteHistoryDialogs,
    historyCompleteness: incompleteHistoryDialogs > 0 ? "PARTIAL" : "FULL",
    olderThan15m,
    olderThan60m,
    oldestPendingAt,
    oldestPendingSeconds,
  };
}

async function summarizePendingWhere({ where, now = new Date(), db = prisma, fallbackRows = [] } = {}) {
  if (!db.teamPendingDialogState?.count || !db.teamPendingDialogState?.aggregate) {
    return summarizePendingRows(fallbackRows, { now });
  }
  const nowDate = now instanceof Date ? now : new Date(now || Date.now());
  const cutoff15m = new Date(nowDate.getTime() - 15 * 60 * 1000);
  const cutoff60m = new Date(nowDate.getTime() - 60 * 60 * 1000);
  const hasOwnerFilter = Object.prototype.hasOwnProperty.call(where || {}, "ownerMemberId");
  const ownerFilter = hasOwnerFilter ? where.ownerMemberId : undefined;
  const [pendingDialogs, aggregate, rawUnassignedDialogs, rawSeenDialogs, incompleteHistoryDialogs, olderThan15m, olderThan60m] = await Promise.all([
    db.teamPendingDialogState.count({ where }),
    db.teamPendingDialogState.aggregate({ where, _sum: { incomingCount: true }, _min: { firstIncomingAt: true } }),
    hasOwnerFilter
      ? Promise.resolve(ownerFilter === null ? null : 0)
      : db.teamPendingDialogState.count({ where: { ...where, ownerMemberId: null } }),
    hasOwnerFilter
      ? Promise.resolve(ownerFilter === null ? 0 : null)
      : db.teamPendingDialogState.count({ where: { ...where, ownerMemberId: { not: null } } }),
    db.teamPendingDialogState.count({ where: { ...where, projectionState: "INCOMPLETE_HISTORY" } }),
    db.teamPendingDialogState.count({ where: { ...where, firstIncomingAt: { lte: cutoff15m } } }),
    db.teamPendingDialogState.count({ where: { ...where, firstIncomingAt: { lte: cutoff60m } } }),
  ]);
  // A member-specific read already constrains ownerMemberId. Do not override that
  // predicate while deriving seen/unassigned counters or a chatter card can show
  // a correct row list with team-wide summary counts. Reuse the exact pending
  // count for the known owner bucket instead.
  const unassignedDialogs = hasOwnerFilter
    ? (ownerFilter === null ? Number(pendingDialogs || 0) : 0)
    : Number(rawUnassignedDialogs || 0);
  const seenDialogs = hasOwnerFilter
    ? (ownerFilter === null ? 0 : Number(pendingDialogs || 0))
    : Number(rawSeenDialogs || 0);
  const oldestPendingAt = aggregate?._min?.firstIncomingAt || null;
  return {
    source: "team_pending_dialog_v1",
    pendingDialogs: Number(pendingDialogs || 0),
    pendingIncomingMessages: Number(aggregate?._sum?.incomingCount || 0),
    unassignedDialogs,
    seenDialogs,
    incompleteHistoryDialogs: Number(incompleteHistoryDialogs || 0),
    historyCompleteness: Number(incompleteHistoryDialogs || 0) > 0 ? "PARTIAL" : "FULL",
    olderThan15m: Number(olderThan15m || 0),
    olderThan60m: Number(olderThan60m || 0),
    oldestPendingAt,
    oldestPendingSeconds: secondsSince(oldestPendingAt, nowDate),
  };
}


function memberHasCurrentCreatorAccess(member, creatorId) {
  if (!member || member.deletedAt || member.deactivatedAt || member.user?.disabledAt) return false;
  if (isOwner(member)) return true;
  const normalized = normalizeAssignedCreators(member.assignedCreators);
  if (normalized.mode === "all") return true;
  return normalized.creatorIds.map(String).includes(String(creatorId || ""));
}

async function operationalOwnerMapForRows({ agencyId, rows, db = prisma }) {
  const ownerIds = Array.from(new Set((rows || []).map((row) => clean(row?.ownerMemberId, 160)).filter(Boolean)));
  if (!ownerIds.length || !db.agencyMember?.findMany) return new Map();
  const members = await db.agencyMember.findMany({
    where: {
      agencyId,
      id: { in: ownerIds },
      deletedAt: null,
      deactivatedAt: null,
      user: { is: { disabledAt: null } },
    },
    select: { id: true, role: true, roleKey: true, assignedCreators: true, deletedAt: true, deactivatedAt: true, user: { select: { disabledAt: true } } },
  });
  const membersById = new Map((members || []).map((member) => [String(member.id), member]));
  const result = new Map();
  for (const row of rows || []) {
    const ownerId = clean(row?.ownerMemberId, 160);
    if (!ownerId) continue;
    const member = membersById.get(ownerId);
    if (memberHasCurrentCreatorAccess(member, row?.creatorId)) result.set(String(row.id), ownerId);
  }
  return result;
}

function unknownOperationalPendingSummary({ now = new Date(), reason = "OPERATIONAL_OWNER_UNAVAILABLE" } = {}) {
  return {
    source: "team_pending_dialog_v2_operational",
    availability: "UNKNOWN",
    reason,
    pendingDialogs: null,
    pendingIncomingMessages: null,
    unassignedDialogs: null,
    seenDialogs: null,
    incompleteHistoryDialogs: null,
    historyCompleteness: "UNKNOWN",
    olderThan15m: null,
    olderThan60m: null,
    oldestPendingAt: null,
    oldestPendingSeconds: null,
    asOf: now,
  };
}

async function loadOperationalPendingRows({ agencyId, allowedCreatorIds = null, memberId = null, ownership = "all", limit = 100, db = prisma } = {}) {
  if (typeof db?.$queryRawUnsafe !== "function") return { available: false, rows: null };
  const creatorIds = Array.isArray(allowedCreatorIds)
    ? Array.from(new Set(allowedCreatorIds.map(String).map((id) => id.trim()).filter(Boolean)))
    : null;
  const targetMemberId = clean(memberId, 160);
  const unassignedOnly = !targetMemberId && String(ownership || "all").toLowerCase() === "unassigned";
  const take = clampLimit(limit);
  try {
    const rows = await db.$queryRawUnsafe(`
      SELECT o.*
        FROM "TeamOperationalPendingCurrent" o
       WHERE o."agencyId"=$1
         AND o."status"='PENDING'
         AND o."derivationVersion"=$2
         AND o."projectionState" IN ('FULL','INCOMPLETE_HISTORY')
         AND ($3::text[] IS NULL OR o."creatorId"=ANY($3::text[]))
         AND ($4::text IS NULL OR o."ownerMemberId"=$4)
         AND ($4::text IS NULL OR o."operationalOwnerMemberId"=$4)
         AND ($5::boolean=FALSE OR o."operationalOwnerMemberId" IS NULL)
       ORDER BY o."firstIncomingAt" ASC NULLS LAST,o."id" ASC
       LIMIT $6
    `, String(agencyId), CURRENT_PENDING_DERIVATION_VERSION, creatorIds, targetMemberId, unassignedOnly, take);
    return { available: true, rows: Array.isArray(rows) ? rows : [] };
  } catch (error) {
    return { available: false, rows: null, error };
  }
}

async function summarizeOperationalPending({ agencyId, allowedCreatorIds = null, memberId = null, ownership = "all", now = new Date(), db = prisma, fallbackRows = [] } = {}) {
  if (typeof db?.$queryRawUnsafe !== "function") {
    // Lightweight adapters do not have the SQL current-owner authority. We may
    // derive current ownership only when the caller supplied rows and Member/User
    // storage exists; otherwise fail semantically as UNKNOWN, never resurrect raw
    // historical ownerMemberId.
    if (!Array.isArray(fallbackRows) || !fallbackRows.length || !db?.agencyMember?.findMany) {
      return unknownOperationalPendingSummary({ now, reason: "POSTGRES_OPERATIONAL_OWNER_REQUIRED" });
    }
    const owners = await operationalOwnerMapForRows({ agencyId, rows: fallbackRows, db });
    const projected = fallbackRows.map((row) => ({ ...row, ownerMemberId: owners.get(String(row.id)) || null }));
    return { ...summarizePendingRows(projected, { now }), source: "team_pending_dialog_v2_operational_fallback", availability: "PARTIAL" };
  }
  const creatorIds = Array.isArray(allowedCreatorIds)
    ? Array.from(new Set(allowedCreatorIds.map(String).map((id) => id.trim()).filter(Boolean)))
    : null;
  const targetMemberId = clean(memberId, 160);
  const unassignedOnly = !targetMemberId && String(ownership || "all").toLowerCase() === "unassigned";
  const nowDate = now instanceof Date ? now : new Date(now || Date.now());
  try {
    const result = await db.$queryRawUnsafe(`
      WITH filtered AS (
        SELECT o.*
          FROM "TeamOperationalPendingCurrent" o
         WHERE o."agencyId"=$1
           AND o."status"='PENDING'
           AND o."derivationVersion"=$2
           AND o."projectionState" IN ('FULL','INCOMPLETE_HISTORY')
           AND ($3::text[] IS NULL OR o."creatorId"=ANY($3::text[]))
           AND ($4::text IS NULL OR o."ownerMemberId"=$4)
           AND ($4::text IS NULL OR o."operationalOwnerMemberId"=$4)
           AND ($5::boolean=FALSE OR o."operationalOwnerMemberId" IS NULL)
      )
      SELECT COUNT(*)::bigint AS pending_dialogs,
             COALESCE(SUM(GREATEST(1,"incomingCount")),0)::bigint AS pending_messages,
             COUNT(*) FILTER(WHERE "operationalOwnerMemberId" IS NULL)::bigint AS unassigned_dialogs,
             COUNT(*) FILTER(WHERE "operationalOwnerMemberId" IS NOT NULL)::bigint AS seen_dialogs,
             COUNT(*) FILTER(WHERE "projectionState"='INCOMPLETE_HISTORY')::bigint AS incomplete_history,
             COUNT(*) FILTER(WHERE "firstIncomingAt" <= $6)::bigint AS older_15m,
             COUNT(*) FILTER(WHERE "firstIncomingAt" <= $7)::bigint AS older_60m,
             MIN("firstIncomingAt") AS oldest_pending_at
        FROM filtered
    `, String(agencyId), CURRENT_PENDING_DERIVATION_VERSION, creatorIds, targetMemberId, unassignedOnly,
      new Date(nowDate.getTime() - 15 * 60 * 1000), new Date(nowDate.getTime() - 60 * 60 * 1000));
    const row = Array.isArray(result) ? result[0] : result;
    const oldestPendingAt = row?.oldest_pending_at || row?.oldestPendingAt || null;
    const incomplete = Number(row?.incomplete_history || row?.incompleteHistory || 0);
    return {
      source: "team_pending_dialog_v2_operational",
      availability: "FULL",
      pendingDialogs: Number(row?.pending_dialogs || row?.pendingDialogs || 0),
      pendingIncomingMessages: Number(row?.pending_messages || row?.pendingMessages || 0),
      unassignedDialogs: Number(row?.unassigned_dialogs || row?.unassignedDialogs || 0),
      seenDialogs: Number(row?.seen_dialogs || row?.seenDialogs || 0),
      incompleteHistoryDialogs: incomplete,
      historyCompleteness: incomplete > 0 ? "PARTIAL" : "FULL",
      olderThan15m: Number(row?.older_15m || row?.older15m || 0),
      olderThan60m: Number(row?.older_60m || row?.older60m || 0),
      oldestPendingAt,
      oldestPendingSeconds: secondsSince(oldestPendingAt, nowDate),
    };
  } catch (error) {
    return unknownOperationalPendingSummary({ now: nowDate, reason: clean(error?.code || error?.message, 160) || "OPERATIONAL_OWNER_SQL_FAILED" });
  }
}

async function memberNamesForRows({ agencyId, rows, db = prisma }) {
  const ids = new Set();
  for (const row of rows || []) {
    for (const value of [row?.ownerMemberId, row?.firstSeenMemberId, row?.lastSeenMemberId, row?.repliedByMemberId]) {
      const id = clean(value, 160);
      if (id) ids.add(id);
    }
  }
  if (!ids.size || !db.agencyMember?.findMany) return new Map();
  const members = await db.agencyMember.findMany({
    where: { agencyId, id: { in: Array.from(ids) }, deletedAt: null, deactivatedAt: null, user: { is: { disabledAt: null } } },
    select: { id: true, displayName: true, user: { select: { name: true, disabledAt: true } } },
  });
  return new Map((members || []).map((member) => [member.id, member.displayName || member.user?.name || null]));
}

async function pendingProjectionAuthority({ agencyId, db = prisma } = {}) {
  let status;
  try {
    status = await phase2CoverageStatus({
      db, agencyId, family: PHASE2_COVERAGE_FAMILY.TEAM_DIALOG_PROJECTION,
      generation: PHASE2_COVERAGE_GENERATION.TEAM_DIALOG_PROJECTION,
    });
  } catch (_) {
    status = { ready: false, historicalReady: false, currentReady: false, fresh: false, semanticState: "UNKNOWN", state: "UNAVAILABLE", live: null };
  }
  return {
    status,
    // Production Prisma maps this model to TeamPendingDialogStateCurrent. Never broaden
    // a current reader to legacy/unknown generations when coverage cannot be proven.
    where: currentPendingProjectionWhere(),
  };
}

async function pendingProjectionAuthorityWhere(options = {}) {
  const authority = await pendingProjectionAuthority(options);
  return authority.where;
}

async function listTeamPendingDialogs({
  agencyId,
  allowedCreatorIds = null,
  memberId = null,
  ownership = "all",
  limit = 100,
  now = new Date(),
  db = prisma,
} = {}) {
  const normalizedMemberId = clean(memberId, 160);
  const normalizedOwnership = clean(ownership, 32)?.toLowerCase() || "all";
  const projectionAuthority = await pendingProjectionAuthority({ agencyId, db });
  const generationWhere = projectionAuthority.where;
  const where = {
    agencyId,
    status: "PENDING",
    ...generationWhere,
    ...creatorScopeWhere(allowedCreatorIds),
    // Required Creator relation is historical storage; current reads additionally
    // require the referenced Creator to remain operational.
    creator: { is: { deletedAt: null } },
  };
  const requestedLimit = clampLimit(limit);
  // Production ownership filtering happens in the canonical SQL authority *before*
  // LIMIT. This avoids the old global-prefix-500 completeness bug.
  const operational = await loadOperationalPendingRows({
    agencyId, allowedCreatorIds, memberId: normalizedMemberId, ownership: normalizedOwnership,
    limit: requestedLimit, db,
  });
  let rows;
  let operationalOwners;
  let operationalReadUnavailable = false;
  if (operational.available) {
    rows = operational.rows || [];
    operationalOwners = new Map(rows.filter((row) => row.operationalOwnerMemberId).map((row) => [String(row.id), String(row.operationalOwnerMemberId)]));
  } else if (typeof db?.$queryRawUnsafe === "function") {
    // Production PostgreSQL was unable to evaluate current operational ownership.
    // Fail closed instead of resurrecting the old bounded historical-owner scan.
    rows = [];
    operationalOwners = new Map();
    operationalReadUnavailable = true;
  } else {
    // Adapter/test fallback derives eligibility from current Member/User storage. It
    // never treats historical ownerMemberId as current truth by itself.
    const candidates = await db.teamPendingDialogState.findMany({
      where,
      orderBy: [{ firstIncomingAt: "asc" }, { id: "asc" }],
      take: requestedLimit,
    });
    operationalOwners = await operationalOwnerMapForRows({ agencyId, rows: candidates, db });
    rows = candidates.filter((row) => {
      const owner = operationalOwners.get(String(row.id)) || null;
      if (normalizedMemberId) return owner === normalizedMemberId;
      if (normalizedOwnership === "unassigned") return owner === null;
      return true;
    }).slice(0, requestedLimit);
  }
  const [names, summary, identities] = await Promise.all([
    memberNamesForRows({ agencyId, rows, db }),
    summarizeOperationalPending({ agencyId, allowedCreatorIds, memberId: normalizedMemberId, ownership: normalizedOwnership, now, db, fallbackRows: rows }),
    pendingIdentityMaps({ agencyId, rows, db }),
  ]);
  return {
    ok: true,
    asOf: now,
    creatorScope: Array.isArray(allowedCreatorIds) ? allowedCreatorIds.map(String) : "all",
    projectionAuthority: {
      state: projectionAuthority.status?.semanticState || "UNKNOWN",
      historicalReady: projectionAuthority.status?.historicalReady === true,
      fresh: projectionAuthority.status?.fresh === true,
      outstandingCount: projectionAuthority.status?.live?.outstandingCount ?? null,
      generation: CURRENT_PENDING_DERIVATION_VERSION,
    },
    summary: operationalReadUnavailable
      ? unknownOperationalPendingSummary({ now, reason: "OPERATIONAL_OWNER_SQL_FAILED" })
      : summary,
    rows: (rows || []).map((row) => ({
      id: row.id,
      creatorId: row.creatorId,
      dialogId: row.dialogId,
      fanId: row.fanId || null,
      status: row.status,
      episodeKey: row.episodeKey || null,
      firstIncomingMessageId: row.firstIncomingMessageId || null,
      lastIncomingMessageId: row.lastIncomingMessageId || null,
      firstIncomingAt: row.firstIncomingAt,
      lastIncomingAt: row.lastIncomingAt,
      incomingCount: Math.max(1, Number(row.incomingCount || 1)),
      firstSeenAt: row.firstSeenAt || null,
      firstSeenMemberId: row.firstSeenMemberId || null,
      firstSeenMemberName: names.get(row.firstSeenMemberId) || null,
      lastSeenAt: row.lastSeenAt || null,
      lastSeenMemberId: row.lastSeenMemberId || null,
      lastSeenMemberName: names.get(row.lastSeenMemberId) || null,
      ownerMemberId: operationalOwners.get(String(row.id)) || null,
      ownerMemberName: names.get(operationalOwners.get(String(row.id))) || null,
      ownerAssignedAt: operationalOwners.has(String(row.id)) ? (row.ownerAssignedAt || null) : null,
      ownerReason: row.ownerMemberId && !operationalOwners.has(String(row.id)) ? "OPERATIONAL_OWNER_INELIGIBLE" : (row.ownerReason || null),
      ageSeconds: secondsSince(row.firstIncomingAt, now),
      creatorDisplayName: identities.creatorMap.get(row.creatorId)?.displayName || null,
      creatorUsername: identities.creatorMap.get(row.creatorId)?.username || null,
      creatorAvatarUrl: identities.creatorMap.get(row.creatorId)?.avatarUrl || null,
      platformIdentity: (() => {
        const identity = identities.fanMap.get(pairKey(row.creatorId, row.fanId || row.dialogId));
        return identity ? {
          onlyFansUserId: identity.onlyFansUserId || row.fanId || row.dialogId,
          username: identity.username || null,
          displayName: identity.displayName || null,
          avatarUrl: identity.avatarUrl || null,
          observedAt: identity.observedAt || null,
          source: identity.source || null,
        } : null;
      })(),
      relationship: identities.fanMap.get(pairKey(row.creatorId, row.fanId || row.dialogId))?.relationship || null,
      value: identities.fanMap.get(pairKey(row.creatorId, row.fanId || row.dialogId))?.value || null,
      fanDisplayName: identities.fanMap.get(pairKey(row.creatorId, row.fanId || row.dialogId))?.displayName || null,
      fanUsername: identities.fanMap.get(pairKey(row.creatorId, row.fanId || row.dialogId))?.username || null,
      fanAvatarUrl: identities.fanMap.get(pairKey(row.creatorId, row.fanId || row.dialogId))?.avatarUrl || null,
      derivationVersion: row.derivationVersion,
      projectionState: clean(row.projectionState, 64) || "UNKNOWN",
    })),
  };
}

module.exports = {
  CURRENT_PENDING_DERIVATION_VERSION, CURRENT_PENDING_PROJECTION_STATES, currentPendingProjectionWhere,
  pendingProjectionAuthority, pendingProjectionAuthorityWhere,
  creatorScopeWhere,
  secondsSince,
  summarizePendingRows,
  summarizePendingWhere,
  listTeamPendingDialogs,
  pendingIdentityMaps,
  memberHasCurrentCreatorAccess,
  operationalOwnerMapForRows,
  loadOperationalPendingRows,
  unknownOperationalPendingSummary,
  summarizeOperationalPending,
};
