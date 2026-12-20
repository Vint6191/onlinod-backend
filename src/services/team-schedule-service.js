"use strict";
const { runDbTransaction } = require("./db-transaction-service");


const prisma = require("../prisma");
const { resolveRange, rangeForClient } = require("./range-service");
const { audit: writeAudit } = require("./audit-service");
const { runRootCommit, joinCommit, currentCommitContext } = require("./db-commit-kernel");
async function audit(input) {
  if (currentCommitContext()?.tx !== input.db) throw error("TEAM_SCHEDULE_AUDIT_CONTEXT_REQUIRED", "Schedule audit must join its command", 500);
  return writeAudit({ ...input, required: true });
}
function scheduleMutation(work) {
  return async input => {
    const db = input.db || prisma;
    const execute = context => work({ ...input, db: context.tx });
    if (input.commitContext) {
      if (input.commitContext.tx !== db) throw error("DB_COMMIT_CONTEXT_SCOPE_MISMATCH", "Schedule client/context mismatch", 500);
      return joinCommit(input.commitContext, { isolationLevel: "Serializable", agencyId: input.agencyId }, execute);
    }
    return runRootCommit(db, execute, { profile: "TEAM_MANAGEMENT", authority: { kind: "TEAM_MANAGEMENT", agencyId: input.agencyId, userId: input.actorUserId }, conflictCode: "TEAM_SCHEDULE_RETRY" });
  };
}
const { isOwner, normalizeAssignedCreators } = require("./team-access-control");
const { assertManagementCommitAuthority, lockAgencyLifecycle } = require("./management-commit-authority-service");
const { parseWorkspaceRegion } = require("./workspace-region");
const { getRetentionSettings } = require("./retention-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { retainedDetailFrom, latestAvailableFrom, clampRangeToAvailableFrom, coverageState } = require("./team-historical-range-authority-service");
const { supportsScheduleScaleRead, buildScheduleScaleRead } = require("./team-schedule-scale-read-service");
const { phase2CoverageStatus, FAMILY: PHASE2_COVERAGE_FAMILY, GENERATION: PHASE2_COVERAGE_GENERATION } = require("./phase2-work-coverage-authority-service");

const MAX_OPEN_COVERAGE_MS = 12 * 60 * 60 * 1000;
const MAX_SHIFT_MS = 36 * 60 * 60 * 1000;
const MIN_SHIFT_MS = 15 * 60 * 1000;
const HANDOFF_WINDOW_MS = 30 * 60 * 1000;

function clean(value, max = 180) {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, max) : null;
}

function error(code, message, status = 400, extra = {}) {
  return Object.assign(new Error(message), { code, status, ...extra });
}

function uniqueIds(value, max = 200) {
  const input = Array.isArray(value) ? value : [];
  return Array.from(new Set(input.map((item) => clean(item, 180)).filter(Boolean))).slice(0, max);
}

function validTimezone(value) {
  const zone = clean(value, 100) || "UTC";
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone }).format(new Date(0));
    return zone;
  } catch {
    throw error("TEAM_SCHEDULE_INVALID_TIMEZONE", "A valid IANA timezone is required");
  }
}

function date(value, field) {
  const result = value instanceof Date ? new Date(value.getTime()) : new Date(String(value || ""));
  if (!Number.isFinite(result.getTime())) throw error("TEAM_SCHEDULE_INVALID_DATE", `${field} must be a valid ISO date-time`);
  return result;
}

function validateShiftWindow(startsAtValue, endsAtValue) {
  const startsAt = date(startsAtValue, "startsAt");
  const endsAt = date(endsAtValue, "endsAt");
  const durationMs = endsAt.getTime() - startsAt.getTime();
  if (durationMs < MIN_SHIFT_MS) throw error("TEAM_SCHEDULE_SHIFT_TOO_SHORT", "A shift must be at least 15 minutes");
  if (durationMs > MAX_SHIFT_MS) throw error("TEAM_SCHEDULE_SHIFT_TOO_LONG", "A shift cannot exceed 36 hours");
  return { startsAt, endsAt };
}

function creatorScopeWhere(allowedCreatorIds) {
  if (!Array.isArray(allowedCreatorIds)) return {};
  const ids = uniqueIds(allowedCreatorIds, Infinity);
  return { creatorId: { in: ids.length ? ids : ["__none__"] } };
}

function creatorAllowed(creatorId, allowedCreatorIds) {
  if (!Array.isArray(allowedCreatorIds)) return true;
  return new Set(uniqueIds(allowedCreatorIds, Infinity)).has(String(creatorId));
}

async function findAllById(model, args = {}, pageSize = 5000) {
  const rows = [];
  let cursorId = null;
  for (;;) {
    const page = await model.findMany({
      ...args,
      orderBy: { id: "asc" },
      take: pageSize,
      ...(cursorId ? { cursor: { id: cursorId }, skip: 1 } : {}),
    });
    if (!page.length) break;
    rows.push(...page);
    cursorId = String(page[page.length - 1].id || "");
    if (!cursorId || page.length < pageSize) break;
  }
  return rows;
}

function memberName(member) {
  return member?.displayName || member?.user?.name || member?.user?.email || null;
}

function creatorName(creator, fallback = null) {
  return creator?.displayName || creator?.username || fallback || "Creator";
}

function interval(startMs, endMs) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return null;
  return { startMs, endMs };
}

function unionSeconds(intervals) {
  const sorted = (Array.isArray(intervals) ? intervals : []).filter(Boolean).sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  if (!sorted.length) return 0;
  let start = sorted[0].startMs;
  let end = sorted[0].endMs;
  let total = 0;
  for (const item of sorted.slice(1)) {
    if (item.startMs <= end) end = Math.max(end, item.endMs);
    else {
      total += Math.max(0, end - start);
      start = item.startMs;
      end = item.endMs;
    }
  }
  total += Math.max(0, end - start);
  return Math.round(total / 1000);
}

function median(values) {
  const rows = (Array.isArray(values) ? values : []).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  if (!rows.length) return null;
  const mid = Math.floor(rows.length / 2);
  return rows.length % 2 ? rows[mid] : (rows[mid - 1] + rows[mid]) / 2;
}

function effectiveCoverageEnd(row, nowMs) {
  const startMs = new Date(row.startedAt).getTime();
  if (!Number.isFinite(startMs)) return { endMs: NaN, activeNow: false, staleOpen: false };
  if (row.endedAt) return { endMs: new Date(row.endedAt).getTime(), activeNow: false, staleOpen: false };
  const ageMs = Math.max(0, nowMs - startMs);
  const staleOpen = ageMs > MAX_OPEN_COVERAGE_MS;
  return {
    endMs: Math.min(nowMs, startMs + MAX_OPEN_COVERAGE_MS),
    activeNow: !staleOpen && nowMs >= startMs,
    staleOpen,
  };
}

function clipCoverageSession(row, range, nowMs) {
  const rawStart = new Date(row.startedAt).getTime();
  const effective = effectiveCoverageEnd(row, nowMs);
  if (!Number.isFinite(rawStart) || !Number.isFinite(effective.endMs)) return null;
  const rangeStart = range.startAt ? range.startAt.getTime() : rawStart;
  const rangeEnd = range.endAt ? range.endAt.getTime() : nowMs;
  const startMs = Math.max(rawStart, rangeStart);
  const endMs = Math.min(Math.max(effective.endMs, rawStart), rangeEnd);
  if (endMs <= startMs) return null;
  return {
    startMs,
    endMs,
    seconds: Math.max(0, Math.round((endMs - startMs) / 1000)),
    activeNow: effective.activeNow,
    staleOpen: effective.staleOpen,
  };
}

function rangeOverlapWhere(range, fieldStart = "startedAt", fieldEnd = "endedAt") {
  if (!range.startAt) return { [fieldStart]: { lte: range.endAt } };
  return {
    [fieldStart]: { lte: range.endAt },
    OR: [{ [fieldEnd]: null }, { [fieldEnd]: { gte: range.startAt } }],
  };
}

function normalizeAssignedScope(member) {
  if (isOwner(member)) return null;
  const normalized = normalizeAssignedCreators(member?.assignedCreators);
  return normalized.mode === "all" ? null : normalized.creatorIds;
}

function memberAllowsCurrentCreator(member, creatorId) {
  const id = String(creatorId || "").trim();
  if (!member || !id) return false;
  const scope = normalizeAssignedScope(member);
  return scope === null || scope.includes(id);
}

function filterShiftCurrentCreatorLinks(row) {
  const creators = (row?.creators || []).filter((link) =>
    memberAllowsCurrentCreator(row?.member, link?.creatorRefId || link?.creator?.id),
  );
  return creators.length ? { ...row, creators } : null;
}

function intersectScope(a, b) {
  if (!Array.isArray(a)) return Array.isArray(b) ? [...b] : null;
  if (!Array.isArray(b)) return [...a];
  const set = new Set(b.map(String));
  return a.filter((id) => set.has(String(id)));
}

async function loadScheduleRegion(agencyId, db) {
  let rows;
  try {
    rows = await db.workspaceSetting.findMany({
      where: { agencyId, key: { in: ["timezone", "timeFormat", "dateFormat"] } },
      select: { key: true, value: true },
    });
    if (!Array.isArray(rows)) throw error("TEAM_SCHEDULE_REGION_UNAVAILABLE", "Invalid regional settings response");
  } catch {
    throw error("TEAM_SCHEDULE_REGION_UNAVAILABLE", "Workspace regional settings could not be loaded. Retry before scheduling.", 503);
  }
  const { timezone, timeFormat, dateFormat, invalidFields } = parseWorkspaceRegion(rows);
  if (invalidFields.length) {
    throw error("TEAM_SCHEDULE_REGION_INVALID", "Invalid " + invalidFields.join(", ") + ". Correct regional settings in Settings → Workspace.", 422);
  }
  return { workspaceTimezone: timezone, dateFormat, timeFormat };
}

async function loadScheduleContext({ agencyId, allowedCreatorIds = null, canManageSchedule = false, db = prisma }) {
  const creatorWhere = { agencyId, deletedAt: null,
    ...(Array.isArray(allowedCreatorIds) ? { id: { in: uniqueIds(allowedCreatorIds, Infinity) } } : {}) };
  const [region, creators, members] = await Promise.all([
    loadScheduleRegion(agencyId, db),
    findAllById(db.creatorAccount, {
      where: creatorWhere,
      select: { id: true, displayName: true, username: true, avatarUrl: true },
    }),
    findAllById(db.agencyMember, {
      where: { agencyId, deletedAt: null, deactivatedAt: null, user: { is: { disabledAt: null } } },
      select: {
        id: true, displayName: true, role: true, roleKey: true, assignedCreators: true,
        user: { select: { name: true, email: true, disabledAt: true } },
        teamFunctions: { select: { functionKey: true }, orderBy: { functionKey: "asc" } },
      },
    }),
  ]);
  const actorScope = Array.isArray(allowedCreatorIds) ? uniqueIds(allowedCreatorIds, Infinity) : null;
  const safeMembers = members.map((row) => {
    const targetScope = normalizeAssignedScope(row);
    const visibleScope = intersectScope(targetScope, actorScope);
    return {
      id: String(row.id),
      name: memberName(row) || String(row.id),
      roleKey: row.roleKey || null,
      functions: (row.teamFunctions || []).map((item) => String(item.functionKey)),
      // Never disclose creator ids outside the acting member's own scope. "all"
      // is only safe when the acting member is also unscoped.
      assignedCreators: visibleScope == null ? "all" : uniqueIds(visibleScope, Infinity),
    };
  });
  return {
    canManageSchedule: Boolean(canManageSchedule),
    ...region,
    creators: creators.map((row) => ({
      id: String(row.id),
      name: creatorName(row, row.id),
      username: row.username || null,
      avatarUrl: row.avatarUrl || null,
    })).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
    members: safeMembers.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id)),
  };
}

function plannedShiftWhere(range, allowedCreatorIds) {
  const where = range.startAt
    ? { startsAt: { lte: range.endAt }, endsAt: { gte: range.startAt } }
    : { startsAt: { lte: range.endAt } };
  where.member = { is: { deletedAt: null, deactivatedAt: null, user: { is: { disabledAt: null } } } };
  // Historical creatorId is attribution only. Current schedule eligibility is
  // represented by creatorRefId *and* a live Creator relation. The explicit
  // relation predicate is defensive against pre-cutover soft-retirement rows.
  if (Array.isArray(allowedCreatorIds)) {
    const ids = uniqueIds(allowedCreatorIds, Infinity);
    where.creators = { some: { creatorRefId: { in: ids.length ? ids : ["__none__"] }, creator: { is: { deletedAt: null } } } };
  } else {
    where.creators = { some: { creatorRefId: { not: null }, creator: { is: { deletedAt: null } } } };
  }
  return where;
}

function responseRangeWhere(range, allowedCreatorIds) {
  const where = { replyAt: { lte: range.endAt }, ...creatorScopeWhere(allowedCreatorIds) };
  if (range.startAt) where.replyAt.gte = range.startAt;
  return where;
}

function memberCreatorKey(memberId, creatorId) {
  return `${String(memberId || "")}\u001f${String(creatorId || "")}`;
}

function indexRowsByMemberCreator(rows) {
  const map = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    const key = memberCreatorKey(row.memberId, row.creatorId);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  return map;
}

function rowsForShift(index, memberId, creatorIds) {
  const out = [];
  for (const creatorId of creatorIds) {
    const rows = index.get(memberCreatorKey(memberId, creatorId));
    if (rows?.length) out.push(...rows);
  }
  return out;
}

function matchShiftActual(shift, actualSessionIndex, responseCaseIndex, nowMs) {
  const startMs = new Date(shift.startsAt).getTime();
  const endMs = new Date(shift.endsAt).getTime();
  // Never use historical creatorId as current operational input. creatorRefId
  // is the live edge; lifecycle retirement removes it from current reads.
  const creatorIds = new Set((shift.creators || []).map((link) => String(link.creatorRefId || link.creator?.id || "")).filter(Boolean));
  const candidateSessions = rowsForShift(actualSessionIndex, shift.memberId, creatorIds);
  const relevant = candidateSessions.filter((session) => session._startMs < endMs && session._endMs > startMs);
  const presenceIntervals = relevant.map((session) => interval(Math.max(startMs, session._startMs), Math.min(endMs, session._endMs))).filter(Boolean);
  const actualPresenceSeconds = unionSeconds(presenceIntervals);
  const plannedSeconds = Math.max(0, Math.round((endMs - startMs) / 1000));
  const firstActualMs = relevant.length ? Math.min(...relevant.map((row) => Math.max(startMs, row._startMs))) : null;
  const lastActualMs = relevant.length ? Math.max(...relevant.map((row) => Math.min(endMs, row._endMs))) : null;
  const candidateResponses = rowsForShift(responseCaseIndex, shift.memberId, creatorIds);
  const responseRows = candidateResponses.filter((row) => {
    const replyAt = new Date(row.replyAt).getTime();
    return Number.isFinite(replyAt) && replyAt >= startMs && replyAt <= endMs;
  });
  const slaEligible = responseRows.filter((row) => row.slaEligible === true);
  const responseSeconds = slaEligible.map((row) => Number(row.wallClockSeconds)).filter(Number.isFinite).map((value) => Math.max(0, value));
  const sla15Passes = slaEligible.filter((row) => row.sla15Pass === true).length;
  const cancelled = String(shift.status || "PLANNED").toUpperCase() === "CANCELLED";
  let fulfillment = "UPCOMING";
  if (cancelled) fulfillment = "CANCELLED";
  else if (nowMs < startMs) fulfillment = "UPCOMING";
  else if (nowMs >= startMs && nowMs < endMs) fulfillment = actualPresenceSeconds > 0 ? "LIVE" : "NOT_STARTED";
  else if (actualPresenceSeconds <= 0) fulfillment = "MISSED";
  else if (plannedSeconds > 0 && actualPresenceSeconds / plannedSeconds >= 0.8) fulfillment = "COVERED";
  else fulfillment = "PARTIAL";

  return {
    plannedSeconds,
    actualPresenceSeconds,
    gapSeconds: Math.max(0, plannedSeconds - actualPresenceSeconds),
    firstActualAt: firstActualMs == null ? null : new Date(firstActualMs).toISOString(),
    lastActualAt: lastActualMs == null ? null : new Date(lastActualMs).toISOString(),
    lateStartSeconds: firstActualMs == null ? null : Math.max(0, Math.round((firstActualMs - startMs) / 1000)),
    earlyEndSeconds: lastActualMs == null || nowMs < endMs ? null : Math.max(0, Math.round((endMs - lastActualMs) / 1000)),
    sessionsCount: relevant.length,
    fulfillment,
    responseSamples: slaEligible.length,
    medianResponseSeconds: median(responseSeconds),
    sla15Pct: slaEligible.length ? (sla15Passes / slaEligible.length) * 100 : null,
  };
}

async function buildTeamSchedule({ agencyId, rangeKey = "7d", allowedCreatorIds = null, canManageSchedule = false, now = new Date(), db = prisma } = {}) {
  const authorityNow = await dbAuthorityNow({ db, fallbackNow: now });
  const range = resolveRange(rangeKey, authorityNow);
  const [retentionPolicy, projectionCoverage, dialogGenerationStatus, responseRepairStatus] = await Promise.all([
    getRetentionSettings({ db }),
    db.teamProjectionCoverage.findUnique({ where: { agencyId } }),
    phase2CoverageStatus({ db, agencyId, family: PHASE2_COVERAGE_FAMILY.TEAM_DIALOG_PROJECTION, generation: PHASE2_COVERAGE_GENERATION.TEAM_DIALOG_PROJECTION }),
    phase2CoverageStatus({ db, agencyId, family: PHASE2_COVERAGE_FAMILY.TEAM_RESPONSE_RANGE_REPAIR, generation: PHASE2_COVERAGE_GENERATION.TEAM_RESPONSE_RANGE_REPAIR }),
  ]);
  // Actual53/F53-08: the physical TeamResponseCase model already maps to the
  // current projection generation. Historical coverage is not authority to
  // fail-open into a legacy/unversioned reader; freshness is reported
  // separately from generation selection.
  const currentResponseGeneration = true;
  const responseProjectionFresh = dialogGenerationStatus?.currentReady === true
    && responseRepairStatus?.currentReady === true;
  const responseProjectionAuthority = {
    state: responseProjectionFresh
      ? "CURRENT_FRESH"
      : (dialogGenerationStatus?.semanticState === "UNKNOWN" || responseRepairStatus?.semanticState === "UNKNOWN")
        ? "UNKNOWN"
        : (dialogGenerationStatus?.historicalReady === true && responseRepairStatus?.historicalReady === true)
          ? "CURRENT_STALE"
          : "TRANSITION",
    fresh: responseProjectionFresh,
    historicalReady: dialogGenerationStatus?.historicalReady === true && responseRepairStatus?.historicalReady === true,
    dialogOutstanding: Number(dialogGenerationStatus?.live?.outstandingCount || 0),
    responseOutstanding: Number(responseRepairStatus?.live?.outstandingCount || 0),
    generation: "team_response_v2",
  };
  if (retentionPolicy?.ok !== true) throw error("TEAM_RETENTION_POLICY_UNAVAILABLE", "Team retention policy is unavailable", 503);
  if (!projectionCoverage) throw error("TEAM_PROJECTION_COVERAGE_UNAVAILABLE", "Team projection coverage is unavailable", 503);
  const detailDays = Number(retentionPolicy.settings?.teamCanonicalDetailDays || 180);
  const detailRetainedFrom = retainedDetailFrom({ authorityNow, detailDays });
  const detailAvailableFrom = latestAvailableFrom(
    projectionCoverage.responseCoverageFrom,
    projectionCoverage.dialogCoverageFrom,
    detailRetainedFrom,
  );
  const retainedRange = clampRangeToAvailableFrom(range, detailAvailableFrom);
  const queryRange = retainedRange || { ...range, startAt: new Date(0), endAt: new Date(0) };
  // Schedule planning must include future work. Keep observations and coverage
  // on the historical range; expanding that shared range would fabricate future
  // coverage and distort performance. Explicit previous-year views stay historical.
  const upcomingDays = range.key === "24h" ? 1 : /^\d+d$/.test(range.key) ? Number(range.key.slice(0, -1)) : 30;
  const planningRange = range.key === "prev_year" ? queryRange : {
    ...range,
    startAt: retainedRange?.startAt || authorityNow,
    endAt: new Date(authorityNow.getTime() + upcomingDays * 86400000),
  };
  const scheduleCoverage = { ...coverageState(range, detailAvailableFrom), source: "bounded_team_schedule_detail_v1" };
  const nowMs = authorityNow.getTime();
  const scopedCreatorIds = Array.isArray(allowedCreatorIds) ? uniqueIds(allowedCreatorIds, Infinity) : null;
  const includeCreatorWhere = Array.isArray(scopedCreatorIds)
    ? {
        where: { creatorRefId: { in: scopedCreatorIds.length ? scopedCreatorIds : ["__none__"] }, creator: { is: { deletedAt: null } } },
        select: { creatorId: true, creatorRefId: true, creator: { select: { id: true, displayName: true, username: true, avatarUrl: true } } },
      }
    : {
        where: { creatorRefId: { not: null }, creator: { is: { deletedAt: null } } },
        select: { creatorId: true, creatorRefId: true, creator: { select: { id: true, displayName: true, username: true, avatarUrl: true } } },
      };

  if (supportsScheduleScaleRead(db)) {
    const context = await loadScheduleContext({ agencyId, allowedCreatorIds, canManageSchedule, db });
    const scaled = await buildScheduleScaleRead({ db, agencyId, queryRange, planningRange, authorityNow, allowedCreatorIds, context, includeCreatorWhere, currentResponseGeneration });
    return {
      ok: true,
      asOf: authorityNow.toISOString(),
      range: rangeForClient(range),
      planningRange: rangeForClient(planningRange),
      retainedRange: retainedRange ? rangeForClient(retainedRange) : null,
      historicalCoverage: scheduleCoverage,
      creatorScope: Array.isArray(allowedCreatorIds) ? uniqueIds(allowedCreatorIds, Infinity) : "all",
      context,
      summary: scaled.summary,
      shifts: scaled.shifts,
      creators: scaled.creators,
      members: scaled.members,
      handoffs: scaled.handoffs,
      overlaps: scaled.overlaps,
      detailCoverage: scaled.detailCoverage,
      projectionAuthority: responseProjectionAuthority,
      source: "team_shift_scale_sql_v2",
    };
  }

  const [coverageRows, shifts, responseCases, context] = await Promise.all([
    findAllById(db.teamCoverageSession, {
      where: {
        agencyId, ...rangeOverlapWhere(queryRange), ...creatorScopeWhere(allowedCreatorIds),
        creator: { is: { deletedAt: null } },
        member: { is: { deletedAt: null, deactivatedAt: null, user: { is: { disabledAt: null } } } },
      },
      include: {
        member: { select: { id: true, displayName: true, roleKey: true, user: { select: { name: true, email: true } } } },
        creator: { select: { id: true, displayName: true, username: true, avatarUrl: true } },
      },
    }),
    findAllById(db.teamShift, {
      where: { agencyId, ...plannedShiftWhere(planningRange, allowedCreatorIds) },
      include: {
        member: { select: { id: true, displayName: true, role: true, roleKey: true, assignedCreators: true, user: { select: { name: true, email: true } } } },
        creators: includeCreatorWhere,
      },
    }),
    db.teamResponseCase?.findMany
      ? findAllById(db.teamResponseCase, {
          where: {
            agencyId, ...responseRangeWhere(queryRange, allowedCreatorIds),
            creator: { is: { deletedAt: null } },
            member: { is: { deletedAt: null, deactivatedAt: null, user: { is: { disabledAt: null } } } },
            ...(currentResponseGeneration ? { derivationVersion: "team_response_v2", projectionState: { in: ["FULL", "INCOMPLETE_HISTORY"] } } : {}),
          },
          select: { id: true, creatorId: true, memberId: true, replyAt: true, slaEligible: true, sla15Pass: true, wallClockSeconds: true, projectionState: true, derivationVersion: true },
        })
      : Promise.resolve([]),
    loadScheduleContext({ agencyId, allowedCreatorIds, canManageSchedule, db }),
  ]);

  const byCreator = new Map();
  const memberTotals = new Map();
  const actualSessions = [];
  let openSessions = 0;
  let staleOpenSessions = 0;

  for (const row of coverageRows) {
    const clipped = clipCoverageSession(row, queryRange, nowMs);
    if (!clipped) continue;
    const creatorId = String(row.creatorId);
    if (!byCreator.has(creatorId)) byCreator.set(creatorId, { creator: row.creator, sessions: [], intervals: [] });
    const normalized = {
      id: String(row.id),
      creatorId,
      memberId: String(row.memberId),
      memberName: memberName(row.member),
      roleKey: row.member?.roleKey || null,
      coverageId: row.coverageId,
      deviceId: row.deviceId || null,
      startedAt: new Date(row.startedAt).toISOString(),
      endedAt: row.endedAt ? new Date(row.endedAt).toISOString() : null,
      durationSeconds: clipped.seconds,
      startReason: row.startReason || null,
      endReason: row.endReason || null,
      activeNow: clipped.activeNow,
      staleOpen: clipped.staleOpen,
      source: row.source,
      _startMs: clipped.startMs,
      _endMs: clipped.endMs,
    };
    actualSessions.push(normalized);
    const group = byCreator.get(creatorId);
    group.sessions.push(normalized);
    group.intervals.push({ startMs: clipped.startMs, endMs: clipped.endMs });
    if (clipped.activeNow) openSessions += 1;
    if (clipped.staleOpen) staleOpenSessions += 1;

    const memberKey = String(row.memberId);
    const prev = memberTotals.get(memberKey) || { memberId: memberKey, memberName: memberName(row.member), coverageSeconds: 0, sessions: 0, creators: new Set(), activeNow: false, staleOpenSessions: 0 };
    prev.coverageSeconds += clipped.seconds;
    prev.sessions += 1;
    prev.creators.add(creatorId);
    prev.activeNow = prev.activeNow || clipped.activeNow;
    if (clipped.staleOpen) prev.staleOpenSessions += 1;
    memberTotals.set(memberKey, prev);
  }

  const handoffs = [];
  const overlaps = [];
  const creators = [];
  for (const [creatorId, group] of byCreator) {
    group.sessions.sort((a, b) => a._startMs - b._startMs || a._endMs - b._endMs);
    let creatorHandoffs = 0;
    let creatorOverlaps = 0;
    for (let i = 1; i < group.sessions.length; i += 1) {
      const previous = group.sessions[i - 1];
      const next = group.sessions[i];
      if (previous.memberId === next.memberId) continue;
      const gapMs = next._startMs - previous._endMs;
      const base = {
        creatorId,
        creatorName: creatorName(group.creator, creatorId),
        fromMemberId: previous.memberId,
        fromMemberName: previous.memberName,
        toMemberId: next.memberId,
        toMemberName: next.memberName,
        at: new Date(next._startMs).toISOString(),
        gapSeconds: Math.round(gapMs / 1000),
      };
      if (gapMs >= 0 && gapMs <= HANDOFF_WINDOW_MS) {
        creatorHandoffs += 1;
        handoffs.push(base);
      } else if (gapMs < 0) {
        creatorOverlaps += 1;
        overlaps.push({ ...base, overlapSeconds: Math.round(Math.abs(gapMs) / 1000) });
      }
    }
    const uniqueMembers = new Set(group.sessions.map((row) => row.memberId));
    creators.push({
      creatorId,
      creatorName: creatorName(group.creator, creatorId),
      creatorUsername: group.creator?.username || null,
      creatorAvatarUrl: group.creator?.avatarUrl || null,
      coveredSeconds: unionSeconds(group.intervals),
      sessionSeconds: group.sessions.reduce((sum, row) => sum + row.durationSeconds, 0),
      sessionsCount: group.sessions.length,
      membersCount: uniqueMembers.size,
      handoffs: creatorHandoffs,
      overlaps: creatorOverlaps,
      activeNow: group.sessions.some((row) => row.activeNow),
      staleOpenSessions: group.sessions.filter((row) => row.staleOpen).length,
      sessions: group.sessions.slice().reverse().slice(0, 100).map(({ _startMs, _endMs, ...row }) => row),
    });
  }

  // R9: build one bounded lookup index once. A shift now touches only rows for its
  // member+creator set instead of filtering the entire detail arrays for every shift.
  const actualSessionIndex = indexRowsByMemberCreator(actualSessions);
  const responseCaseIndex = indexRowsByMemberCreator(responseCases || []);

  const operationalShifts = shifts.map(filterShiftCurrentCreatorLinks).filter(Boolean);
  operationalShifts.sort((a, b) => new Date(a.startsAt).getTime() - new Date(b.startsAt).getTime() || String(a.id).localeCompare(String(b.id)));
  const plannedShifts = operationalShifts.map((row) => {
    const visibleCreators = (row.creators || []).map((link) => ({
      id: String(link.creatorRefId || link.creator?.id || ""),
      name: creatorName(link.creator, link.creatorRefId),
      username: link.creator?.username || null,
      avatarUrl: link.creator?.avatarUrl || null,
    })).filter((item) => item.id);
    const enriched = matchShiftActual({ ...row, creators: row.creators }, actualSessionIndex, responseCaseIndex, nowMs);
    return {
      id: String(row.id),
      revision: Number(row.revision || 1),
      memberId: String(row.memberId),
      memberName: memberName(row.member) || String(row.memberId),
      roleKey: row.member?.roleKey || null,
      creatorIds: visibleCreators.map((item) => item.id),
      creators: visibleCreators,
      startsAt: new Date(row.startsAt).toISOString(),
      endsAt: new Date(row.endsAt).toISOString(),
      timezone: row.timezone || "UTC",
      status: String(row.status || "PLANNED").toUpperCase(),
      note: row.note || null,
      createdAt: new Date(row.createdAt).toISOString(),
      updatedAt: new Date(row.updatedAt).toISOString(),
      cancelledAt: row.cancelledAt ? new Date(row.cancelledAt).toISOString() : null,
      ...enriched,
    };
  });

  creators.sort((a, b) => Number(b.activeNow) - Number(a.activeNow) || b.coveredSeconds - a.coveredSeconds || a.creatorName.localeCompare(b.creatorName));
  handoffs.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  overlaps.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());

  const members = Array.from(memberTotals.values()).map((row) => ({
    memberId: row.memberId,
    memberName: row.memberName,
    coverageSeconds: row.coverageSeconds,
    sessionsCount: row.sessions,
    creatorsCount: row.creators.size,
    activeNow: row.activeNow,
    staleOpenSessions: row.staleOpenSessions,
  })).sort((a, b) => Number(b.activeNow) - Number(a.activeNow) || b.coverageSeconds - a.coverageSeconds);

  const nonCancelled = plannedShifts.filter((row) => row.status !== "CANCELLED");
  const completed = nonCancelled.filter((row) => new Date(row.endsAt).getTime() <= nowMs);
  const startedShifts = nonCancelled.filter((row) => new Date(row.startsAt).getTime() <= nowMs);
  const totalPlannedSeconds = startedShifts.reduce((sum, row) => sum + row.plannedSeconds, 0);
  const totalActualAgainstPlanSeconds = startedShifts.reduce((sum, row) => sum + Math.min(row.plannedSeconds, row.actualPresenceSeconds), 0);
  const missedShifts = completed.filter((row) => row.fulfillment === "MISSED").length;

  return {
    ok: true,
    asOf: authorityNow.toISOString(),
    range: rangeForClient(range),
    planningRange: rangeForClient(planningRange),
    retainedRange: retainedRange ? rangeForClient(retainedRange) : null,
    historicalCoverage: scheduleCoverage,
    creatorScope: Array.isArray(allowedCreatorIds) ? uniqueIds(allowedCreatorIds, Infinity) : "all",
    context,
    summary: {
      plannedShifts: nonCancelled.length,
      livePlannedShifts: nonCancelled.filter((row) => row.fulfillment === "LIVE" || row.fulfillment === "NOT_STARTED").length,
      completedShifts: completed.length,
      missedShifts,
      creatorsCovered: creators.length,
      membersWithCoverage: members.length,
      sessions: actualSessions.length,
      openSessions,
      staleOpenSessions,
      handoffs: handoffs.length,
      overlaps: overlaps.length,
      coveredSeconds: creators.reduce((sum, row) => sum + row.coveredSeconds, 0),
      plannedSeconds: totalPlannedSeconds,
      actualAgainstPlanSeconds: totalActualAgainstPlanSeconds,
      planCoveragePct: totalPlannedSeconds > 0 ? (totalActualAgainstPlanSeconds / totalPlannedSeconds) * 100 : null,
    },
    shifts: plannedShifts,
    creators,
    members,
    handoffs: handoffs.slice(0, 100),
    overlaps: overlaps.slice(0, 100),
    projectionAuthority: responseProjectionAuthority,
    source: "team_shift_plus_coverage_v1",
  };
}

async function assertShiftTargets({ agencyId, memberId, creatorIds, actorAllowedCreatorIds = null, db = prisma }) {
  const targetMemberId = clean(memberId, 180);
  if (!targetMemberId) throw error("TEAM_SCHEDULE_MEMBER_REQUIRED", "memberId is required");
  const ids = uniqueIds(creatorIds, 100);
  if (!ids.length) throw error("TEAM_SCHEDULE_CREATORS_REQUIRED", "At least one creator is required");

  if (Array.isArray(actorAllowedCreatorIds)) {
    const allowed = new Set(uniqueIds(actorAllowedCreatorIds, Infinity));
    const forbidden = ids.filter((id) => !allowed.has(id));
    if (forbidden.length) throw error("TEAM_SCHEDULE_CREATOR_FORBIDDEN", "Creator is outside your assigned scope", 403, { creatorIds: forbidden });
  }

  const [member, creators] = await Promise.all([
    db.agencyMember.findFirst({
      where: { id: targetMemberId, agencyId, deletedAt: null, deactivatedAt: null, user: { is: { disabledAt: null } } },
      select: { id: true, role: true, roleKey: true, assignedCreators: true, displayName: true, user: { select: { name: true, email: true, disabledAt: true } } },
    }),
    db.creatorAccount.findMany({ where: { agencyId, deletedAt: null, id: { in: ids } }, select: { id: true }, take: 1000 }),
  ]);
  if (!member) throw error("TEAM_SCHEDULE_MEMBER_NOT_FOUND", "Active team member was not found", 404);
  const found = new Set(creators.map((row) => String(row.id)));
  const unknown = ids.filter((id) => !found.has(id));
  if (unknown.length) throw error("TEAM_SCHEDULE_CREATOR_NOT_FOUND", "One or more creators were not found", 404, { creatorIds: unknown });

  const targetScope = normalizeAssignedScope(member);
  if (Array.isArray(targetScope)) {
    const allowed = new Set(targetScope.map(String));
    const outsideTargetScope = ids.filter((id) => !allowed.has(id));
    if (outsideTargetScope.length) throw error("TEAM_SCHEDULE_MEMBER_CREATOR_FORBIDDEN", "Shift includes a creator not assigned to this member", 409, { creatorIds: outsideTargetScope });
  }
  return { member, creatorIds: ids };
}

function actorFence(actorMember, actorMemberId, actorUserId) {
  if (actorMember?.id && actorMember?.userId) return actorMember;
  return { id: actorMemberId || null, userId: actorUserId || null, accessEpoch: actorMember?.accessEpoch ?? null };
}

function intersectCreatorScopes(current, admitted) {
  if (!Array.isArray(admitted)) return current;
  const allowed = new Set(admitted.map(String));
  return Array.isArray(current) ? current.filter(id => allowed.has(String(id))) : [...allowed];
}

function requiredRevision(value) {
  const revision = Number(value);
  if (!Number.isInteger(revision) || revision < 1) {
    throw error("TEAM_SCHEDULE_EXPECTED_REVISION_REQUIRED", "expectedRevision is required; refresh the schedule and retry", 400);
  }
  return revision;
}

async function lockShiftForUpdate({ tx, agencyId, shiftId }) {
  if (typeof tx?.$queryRawUnsafe === "function") {
    const rows = await tx.$queryRawUnsafe(
      `SELECT "id" FROM "TeamShift" WHERE "id" = $1 AND "agencyId" = $2 FOR UPDATE`,
      String(shiftId),
      String(agencyId),
    );
    if (!Array.isArray(rows) || !rows.length) throw error("TEAM_SCHEDULE_SHIFT_NOT_FOUND", "Shift was not found", 404);
  }
  const row = await tx.teamShift.findFirst({
    where: { id: shiftId, agencyId },
    include: { creators: { select: { creatorId: true, creatorRefId: true } } },
  });
  if (!row) throw error("TEAM_SCHEDULE_SHIFT_NOT_FOUND", "Shift was not found", 404);
  return row;
}

async function createTeamShift({ agencyId, actorUserId, actorMemberId, actorMember = null, actorAllowedCreatorIds = null, input, db = prisma }) {
  const window = validateShiftWindow(input?.startsAt, input?.endsAt);
  const timezone = validTimezone(input?.timezone || "UTC");
  const note = clean(input?.note, 500);
  const admittedActor = actorFence(actorMember, actorMemberId, actorUserId);
  const requestedCreatorIds = uniqueIds(input?.creatorIds, 100);
  const row = await runDbTransaction(db, async (tx) => {
    const commit = await assertManagementCommitAuthority({
      tx, agencyId, actorMember: admittedActor, permissionKey: "workspace.manage_schedule", creatorIds: requestedCreatorIds,
    });
    const targets = await assertShiftTargets({
      agencyId, memberId: input?.memberId, creatorIds: requestedCreatorIds,
      actorAllowedCreatorIds: intersectCreatorScopes(normalizeAssignedScope(commit.member), actorAllowedCreatorIds), db: tx,
    });
    await require("./product-billing-context-service").assertProductBillingTargets({ db: tx, agencyId, creatorIds: targets.creatorIds });
    return tx.teamShift.create({
      data: {
        agencyId, memberId: targets.member.id, startsAt: window.startsAt, endsAt: window.endsAt, timezone,
        status: "PLANNED", note, createdByUserId: actorUserId || null, updatedByUserId: actorUserId || null,
        creators: { create: targets.creatorIds.map((creatorId) => ({ creatorId, creatorRefId: creatorId })) },
      },
      include: { creators: { select: { creatorId: true } } },
    });
  }, { isolationLevel: "Serializable" });
  await audit({
    agencyId, actorUserId, action: "team.schedule.shift_created", targetType: "team_shift", targetId: row.id,
    metadata: { actorMemberId, memberId: row.memberId, startsAt: row.startsAt, endsAt: row.endsAt, timezone: row.timezone, creatorIds: row.creators.map((item) => item.creatorId), revision: row.revision }, db,
  });
  return { ok: true, shiftId: row.id, revision: Number(row.revision || 1) };
}

async function updateTeamShift({ agencyId, shiftId, actorUserId, actorMemberId, actorMember = null, actorAllowedCreatorIds = null, expectedRevision, input, db = prisma }) {
  if (input?.timeEditVersion !== 1) throw error("TEAM_SCHEDULE_WRITER_UPDATE_REQUIRED", "Update NOD and reopen the schedule before editing", 426);
  const id = clean(shiftId, 180);
  const expected = requiredRevision(expectedRevision);
  const admittedActor = actorFence(actorMember, actorMemberId, actorUserId);
  const mutation = await runDbTransaction(db, async (tx) => {
    await lockAgencyLifecycle({ tx, agencyId });
    if (require("./product-billing-context-service").inProductBilling(agencyId)) {
      const observed = await tx.teamShift.findFirst({ where: { id, agencyId }, include: { creators: true } });
      if (!observed) throw error("TEAM_SCHEDULE_SHIFT_NOT_FOUND", "Shift was not found", 404);
      const prefixIds = uniqueIds([...(observed.creators || []).map(row => row.creatorRefId).filter(Boolean),
        ...(typeof input !== "undefined" && Array.isArray(input?.creatorIds) ? input.creatorIds : [])], Infinity);
      await assertManagementCommitAuthority({ tx, agencyId, actorMember: admittedActor,
        permissionKey: "workspace.manage_schedule", creatorIds: prefixIds, agencyAlreadyLocked: true });
    }
    const existing = await lockShiftForUpdate({ tx, agencyId, shiftId: id });
    const currentRevision = Number(existing.revision || 1);
    if (currentRevision !== expected) {
      throw error("STALE_COMMAND_TARGET", "Shift changed since you opened it; refresh and retry", 409, { expectedRevision: expected, currentRevision });
    }
    if (String(existing.status || "").toUpperCase() === "CANCELLED") {
      throw error("TEAM_SCHEDULE_SHIFT_CANCELLED", "Cancelled shifts are immutable", 409);
    }
    const memberId = input?.memberId ?? existing.memberId;
    const creatorIds = input?.creatorIds ?? existing.creators.map((row) => row.creatorRefId).filter(Boolean);
    const window = validateShiftWindow(input?.startsAt ?? existing.startsAt, input?.endsAt ?? existing.endsAt);
    const timezone = validTimezone(input?.timezone ?? existing.timezone ?? "UTC");
    const note = input && Object.prototype.hasOwnProperty.call(input, "note") ? clean(input.note, 500) : existing.note;
    const requestedCreatorIds = uniqueIds(creatorIds, 100);
    const commit = await assertManagementCommitAuthority({
      tx, agencyId, actorMember: admittedActor, permissionKey: "workspace.manage_schedule", creatorIds: requestedCreatorIds,
    });
    const targets = await assertShiftTargets({
      agencyId, memberId, creatorIds: requestedCreatorIds,
      actorAllowedCreatorIds: intersectCreatorScopes(normalizeAssignedScope(commit.member), actorAllowedCreatorIds), db: tx,
    });
    await require("./product-billing-context-service").assertProductBillingTargets({ db: tx, agencyId, creatorIds: [...new Set([...requestedCreatorIds, ...existing.creators.map(row => row.creatorRefId).filter(Boolean)])] });
    await tx.teamShiftCreator.deleteMany({ where: { shiftId: id } });
    if (targets.creatorIds.length) {
      await tx.teamShiftCreator.createMany({ data: targets.creatorIds.map((creatorId) => ({ shiftId: id, creatorId, creatorRefId: creatorId })), skipDuplicates: true });
    }
    const updated = await tx.teamShift.update({
      where: { id },
      data: { memberId: targets.member.id, startsAt: window.startsAt, endsAt: window.endsAt, timezone, note, updatedByUserId: actorUserId || null, revision: { increment: 1 } },
    });
    return { existing, updated, creatorIds: targets.creatorIds };
  }, { isolationLevel: "Serializable" });
  await audit({
    agencyId, actorUserId, action: "team.schedule.shift_updated", targetType: "team_shift", targetId: id,
    metadata: {
      actorMemberId, expectedRevision: expected, committedRevision: mutation.updated.revision,
      before: { memberId: mutation.existing.memberId, startsAt: mutation.existing.startsAt, endsAt: mutation.existing.endsAt, timezone: mutation.existing.timezone, creatorIds: mutation.existing.creators.map((row) => row.creatorId) },
      after: { memberId: mutation.updated.memberId, startsAt: mutation.updated.startsAt, endsAt: mutation.updated.endsAt, timezone: mutation.updated.timezone, creatorIds: mutation.creatorIds },
    }, db,
  });
  return { ok: true, shiftId: id, revision: Number(mutation.updated.revision) };
}

async function cancelTeamShift({ agencyId, shiftId, actorUserId, actorMemberId, actorMember = null, actorAllowedCreatorIds = null, expectedRevision, reason = null, db = prisma }) {
  const id = clean(shiftId, 180);
  const expected = requiredRevision(expectedRevision);
  const admittedActor = actorFence(actorMember, actorMemberId, actorUserId);
  const cancellationReason = clean(reason, 500);
  const now = new Date();
  const mutation = await runDbTransaction(db, async (tx) => {
    await lockAgencyLifecycle({ tx, agencyId });
    if (require("./product-billing-context-service").inProductBilling(agencyId)) {
      const observed = await tx.teamShift.findFirst({ where: { id, agencyId }, include: { creators: true } });
      if (!observed) throw error("TEAM_SCHEDULE_SHIFT_NOT_FOUND", "Shift was not found", 404);
      const prefixIds = uniqueIds((observed.creators || []).map(row => row.creatorRefId).filter(Boolean), Infinity);
      await assertManagementCommitAuthority({ tx, agencyId, actorMember: admittedActor,
        permissionKey: "workspace.manage_schedule", creatorIds: prefixIds, agencyAlreadyLocked: true });
    }
    const existing = await lockShiftForUpdate({ tx, agencyId, shiftId: id });
    const currentRevision = Number(existing.revision || 1);
    if (currentRevision !== expected) {
      throw error("STALE_COMMAND_TARGET", "Shift changed since you opened it; refresh and retry", 409, { expectedRevision: expected, currentRevision });
    }
    if (String(existing.status || "").toUpperCase() === "CANCELLED") return { existing, updated: existing, alreadyCancelled: true };
    const creatorIds = (existing.creators || []).map((row) => row.creatorRefId).filter(Boolean).map(String);
    await assertManagementCommitAuthority({
      tx, agencyId, actorMember: admittedActor, permissionKey: "workspace.manage_schedule", creatorIds,
    });
    await require("./product-billing-context-service").assertProductBillingTargets({ db: tx, agencyId, creatorIds });
    const updated = await tx.teamShift.update({
      where: { id },
      data: { status: "CANCELLED", cancelledAt: now, cancelledByUserId: actorUserId || null, updatedByUserId: actorUserId || null, revision: { increment: 1 } },
    });
    return { existing, updated, alreadyCancelled: false };
  }, { isolationLevel: "Serializable" });
  if (!mutation.alreadyCancelled) {
    await audit({
      agencyId, actorUserId, action: "team.schedule.shift_cancelled", targetType: "team_shift", targetId: id,
      metadata: { actorMemberId, memberId: mutation.existing.memberId, reason: cancellationReason, expectedRevision: expected, committedRevision: mutation.updated.revision }, db,
    });
  }
  return { ok: true, shiftId: id, revision: Number(mutation.updated.revision || expected), alreadyCancelled: mutation.alreadyCancelled };
}

module.exports = {
  indexRowsByMemberCreator,
  matchShiftActual,
  MAX_OPEN_COVERAGE_MS,
  MAX_SHIFT_MS,
  MIN_SHIFT_MS,
  HANDOFF_WINDOW_MS,
  buildTeamSchedule,
  createTeamShift: scheduleMutation(createTeamShift),
  updateTeamShift: scheduleMutation(updateTeamShift),
  cancelTeamShift: scheduleMutation(cancelTeamShift),
  unionSeconds,
  clipCoverageSession,
  validateShiftWindow,
  validTimezone,
};
