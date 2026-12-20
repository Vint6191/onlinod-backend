"use strict";
const { currentCommitContext } = require("./db-commit-kernel");
const { runDbTransaction, lockDbAdvisoryXact } = require("./db-transaction-service");
const { lockAutomationWriteCommitFence } = require("./automation-write-commit-fence-service");
const { queueDailyQuotaTimezoneChange } = require("./automation-daily-quota-service");

const { effectiveBillingState, liveEntitlementEnd, scopedEntitlement } = require("./billing-state-service");

const bcrypt = require("bcryptjs");
const { sessionRevision, readActiveSessions } = require("./account-security-state");
const { digest } = require("./team-command-contract");
const prisma = require("../prisma");
const { publicUser, issuePasswordReset } = require("./auth-service");
const { acquireAuthorizationUserLock, withAuthorizationUserLock } = require("./authorization-session-authority-service");
const { audit } = require("./audit-service");
const { canUsePermission, isOwner } = require("./team-access-control");
const { encryptTelegramCredentials, decryptTelegramCredentials } = require("./telegram-mtproto-credentials");
const { SETTINGS_KEY: TELEGRAM_CUSTOM_REMINDERS_KEY, normalizeTelegramCustomReminders, reprojectCustomReminderSchedule } = require("./custom-order-reminders");
const { assertTelegramProviderCapabilityCanRetire } = require("./telegram-provider-capability-control-authority-service");
const { publicProviderConfig, recentOrders } = require("./billing-nowpayments-service");
const { readCommercialPolicy } = require("./billing-commercial-policy-service");
const { catalogForClient, configuredPrices } = require("./billing-catalog-service");
const { publicEntitlement } = require("./billing-entitlement-service");
const { getWalletState, readRolling30dRevenueBatch, pricingPreviewFromRevenue } = require("./billing-wallet-service");
const { lockCustomExecutionDefaults, lockAgencyPipelineLifecycle } = require("./custom-content-pipeline-authority-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const { assertManagementCommitAuthority } = require("./management-commit-authority-service");
const { WORK_CLASS: PHASE2_WORK_CLASS, bumpDomainDependency, publishDomainWork } = require("./domain-work-authority-service");
const { telegramLifecycleState: currentTelegramLifecycleState, isActiveTelegramAccount, isRetiringTelegramAccount, lockTelegramAccountLifecycleRow } = require("./telegram-account-reference-authority-service");

const WORKSPACE_SETTING_DEFAULTS = Object.freeze({
  timezone: "UTC",
  timeFormat: "24h",
  dateFormat: "DD.MM.YYYY",
  vaultUploadRecipient: "",
});
const TIME_FORMATS = new Set(["12h", "24h"]);
const DATE_FORMATS = new Set(["DD.MM.YYYY", "MM.DD.YYYY", "YYYY-MM-DD"]);

function clean(value, max = 240) {
  const text = String(value ?? "").trim();
  return text ? text.slice(0, max) : "";
}

const { parseWorkspaceRegion, isValidTimezone } = require("./workspace-region");

function normalizeWorkspacePreferences(raw, region = parseWorkspaceRegion(raw)) {
  const { timezone, timeFormat, dateFormat } = region;
  const vaultUploadRecipient = clean(raw?.vaultUploadRecipient, 100).replace(/^@+/, "");
  return { timezone, timeFormat, dateFormat, vaultUploadRecipient };
}

function invalidWorkspaceField(field, code, message) {
  return Object.assign(new Error(message), { field, code, status: 400 });
}

function sessionPublic(row, currentSessionId) {
  const deviceId = clean(row.deviceId, 160) || null;
  return {
    id: String(row.id),
    deviceId,
    client: clean(row.client, 80) || null,
    userAgent: clean(row.userAgent, 500) || null,
    createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : null,
    lastUsedAt: row.lastUsedAt ? new Date(row.lastUsedAt).toISOString() : null,
    expiresAt: row.expiresAt ? new Date(row.expiresAt).toISOString() : null,
    rememberDevice: row.rememberDevice === true,
    isThisDevice: !!currentSessionId && String(row.id) === String(currentSessionId),
  };
}

function dateMs(value) {
  const time = value ? new Date(value).getTime() : 0;
  return Number.isFinite(time) ? time : 0;
}

function newestDate(...values) {
  let best = null;
  let bestMs = 0;
  for (const value of values) {
    const ms = dateMs(value);
    if (ms <= bestMs) continue;
    bestMs = ms;
    best = value;
  }
  return best ? new Date(best).toISOString() : null;
}

function oldestDate(values) {
  let best = null;
  let bestMs = Number.POSITIVE_INFINITY;
  for (const value of values) {
    const ms = dateMs(value);
    if (!ms || ms >= bestMs) continue;
    bestMs = ms;
    best = value;
  }
  return best ? new Date(best).toISOString() : null;
}

function accountDevicesFromSessions({ sessions, workerDevices, currentDeviceId }) {
  const workerById = new Map((Array.isArray(workerDevices) ? workerDevices : []).map((row) => [clean(row.id, 160), row]));
  const groups = new Map();
  for (const session of Array.isArray(sessions) ? sessions : []) {
    const id = clean(session.deviceId, 160);
    if (!id) continue; // Pre-device-binding sessions stay visible in the legacy session list only.
    const rows = groups.get(id) || [];
    rows.push(session);
    groups.set(id, rows);
  }

  const devices = [];
  for (const [id, rows] of groups.entries()) {
    rows.sort((left, right) => dateMs(right.lastUsedAt || right.createdAt) - dateMs(left.lastUsedAt || left.createdAt));
    const latest = rows[0] || {};
    const worker = workerById.get(id) || null;
    const expiresAt = newestDate(...rows.map((row) => row.expiresAt));
    const lastActiveAt = newestDate(worker?.lastSeenAt, ...rows.map((row) => row.lastUsedAt || row.createdAt));
    devices.push({
      deviceId: id,
      deviceName: clean(worker?.deviceName, 160) || null,
      platform: clean(worker?.platform, 80) || null,
      appVersion: clean(worker?.appVersion, 80) || null,
      client: clean(latest.client, 80) || null,
      userAgent: clean(latest.userAgent, 500) || null,
      firstLoginAt: oldestDate(rows.map((row) => row.createdAt)),
      lastActiveAt,
      expiresAt,
      rememberDevice: rows.some((row) => row.rememberDevice === true),
      activeSessionCount: rows.length,
      revision: sessionRevision(rows),
      isThisDevice: !!currentDeviceId && id === currentDeviceId,
    });
  }

  devices.sort((left, right) => {
    if (left.isThisDevice !== right.isThisDevice) return left.isThisDevice ? -1 : 1;
    return dateMs(right.lastActiveAt) - dateMs(left.lastActiveAt);
  });
  return devices;
}

async function getAccountSettings({ userId, currentDeviceId = null, db = null }) {
  const client = db || prisma;
  const now = await dbAuthorityNow({ db: client, fallbackNow: new Date() });
  const [user, sessions, workerDevices] = await Promise.all([
    client.user.findUnique({ where: { id: userId } }),
    readActiveSessions(client, userId, now),
    client.workerDevice?.findMany
      ? client.workerDevice.findMany({
        where: { userId },
        select: { id: true, deviceName: true, platform: true, appVersion: true, lastSeenAt: true },
        take: 1000,
      })
      : Promise.resolve([]),
  ]);
  if (!user) return null;
  const normalizedDeviceId = clean(currentDeviceId, 160) || null;
  const currentSession = normalizedDeviceId
    ? sessions.find((row) => clean(row.deviceId, 160) === normalizedDeviceId) || null
    : null;
  return {
    user: publicUser(user),
    currentDeviceId: normalizedDeviceId,
    otherDevicesRevision: sessionRevision(sessions.filter(row => row.deviceId !== normalizedDeviceId)),
    devices: accountDevicesFromSessions({ sessions, workerDevices, currentDeviceId: normalizedDeviceId }),
    // Kept for backward-compatible desktop builds. New UI is device-oriented.
    sessions: sessions.map((row) => ({ ...sessionPublic(row, currentSession?.id || null), revision: sessionRevision(row.deviceId ? sessions.filter(r => r.deviceId === row.deviceId) : [row]) })),
  };
}

async function lockEligibleAccountUser(db, userId) {
  await acquireAuthorizationUserLock(db, { userId });
  if (typeof db.$queryRawUnsafe === "function") {
    await db.$queryRawUnsafe('SELECT "id" FROM "User" WHERE "id"=$1 FOR UPDATE', String(userId));
  }
  const current = await db.user.findUnique({ where: { id: userId } });
  if (!current || current.disabledAt) {
    throw Object.assign(new Error("Account is no longer operationally active"), { code: "SETTINGS_ACCOUNT_INACTIVE", status: 403 });
  }
  return current;
}

async function updateAccountProfile({ agencyId, userId, name, expectedName = undefined, db = null }) {
  const client = db || prisma;
  const nextName = clean(name, 80);
  if (!nextName) {
    const err = new Error("Display name is required");
    err.code = "SETTINGS_NAME_REQUIRED";
    throw err;
  }
  const { before, user } = await runDbTransaction(client, async (tx) => {
    const before = await lockEligibleAccountUser(tx, userId);
    if (expectedName !== undefined && (before.name || null) !== expectedName) throw Object.assign(new Error("Profile changed; refresh before editing"), { code: "SETTINGS_PROFILE_VERSION_CONFLICT", status: 409 });
    const user = await tx.user.update({ where: { id: userId }, data: { name: nextName } });
    return { before, user };
  });
  await audit({ agencyId, actorUserId: userId, action: "settings.account.profile_updated", targetType: "user", targetId: userId, metadata: { beforeName: before.name || null, afterName: nextName }, db: client });
  return publicUser(user);
}

async function updateAccountAvatar({ agencyId, userId, avatarUrl, db = null }) {
  const client = db || prisma;
  const value = clean(avatarUrl, 2000) || null;
  const user = await runDbTransaction(client, async (tx) => {
    await lockEligibleAccountUser(tx, userId);
    return tx.user.update({ where: { id: userId }, data: { avatarUrl: value } });
  });
  await audit({ agencyId, actorUserId: userId, action: value ? "settings.account.avatar_updated" : "settings.account.avatar_removed", targetType: "user", targetId: userId, metadata: { avatarConfigured: !!value }, db: client });
  return publicUser(user);
}

async function changeAccountPassword({ agencyId, userId, currentPassword, newPassword, currentDeviceId = null, db = null }) {
  const client = db || prisma;
  const current = String(currentPassword || "");
  const next = String(newPassword || "");
  if (next.length < 8 || next.length > 200) {
    const err = new Error("New password must contain between 8 and 200 characters");
    err.code = "SETTINGS_PASSWORD_INVALID";
    throw err;
  }
  const user = await client.user.findUnique({ where: { id: userId } });
  if (!user || !(await bcrypt.compare(current, user.passwordHash))) {
    const err = new Error("Current password is incorrect");
    err.code = "SETTINGS_CURRENT_PASSWORD_INVALID";
    throw err;
  }
  const passwordHash = await bcrypt.hash(next, 12);
  const deviceId = clean(currentDeviceId, 160);
  await runDbTransaction(client, async (tx) => {
    const locked = await lockEligibleAccountUser(tx, userId);
    // bcrypt is deliberately outside the transaction. Bind its successful
    // verification to the exact hash observed there: another password change
    // or reset cannot be overwritten using a formerly valid password.
    if (locked.passwordHash !== user.passwordHash) {
      throw Object.assign(new Error("Password changed while this request was being verified; sign in again"), { code: "SETTINGS_PASSWORD_CHANGED", status: 409 });
    }
    const now = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
    await tx.user.update({ where: { id: userId }, data: { passwordHash } });
    await tx.refreshSession.updateMany({
      where: {
        userId,
        revokedAt: null,
        expiresAt: { gt: now },
        ...(deviceId ? { OR: [{ deviceId: { not: deviceId } }, { deviceId: null }] } : {}),
      },
      data: { revokedAt: now },
    });
  });
  await audit({ agencyId, actorUserId: userId, action: "settings.account.password_changed", targetType: "user", targetId: userId, metadata: { preservedCurrentDevice: !!deviceId }, db: client });
  return { ok: true };
}

async function requestAccountPasswordReset({ userId, db = null }) {
  const client = db || prisma;
  const user = await client.user.findUnique({ where: { id: userId } });
  if (!user) return { ok: true, emailSent: false };
  const reset = await issuePasswordReset(user);
  return {
    ok: true,
    emailSent: reset.emailResult?.ok === true && !reset.emailResult?.skipped,
  };
}

async function logoutAccountDevice({ agencyId, userId, targetDeviceId, currentDeviceId = null, db = null }) {
  const client = db || prisma;
  const target = clean(targetDeviceId, 160);
  if (!target) {
    const err = new Error("Device id is required");
    err.code = "SETTINGS_DEVICE_REQUIRED";
    throw err;
  }
  const result = await withAuthorizationUserLock({ db: client, userId, work: async (tx) => {
    const now = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
    return tx.refreshSession.updateMany({
      // Account-level device logout is intentionally not scoped to the current
      // agency. PostgreSQL time is the cross-replica liveness authority.
      where: { userId, deviceId: target, revokedAt: null, expiresAt: { gt: now } },
      data: { revokedAt: now },
    });
  } });
  if (!result.count) {
    const err = new Error("Device has no active account session");
    err.code = "SETTINGS_DEVICE_NOT_ACTIVE";
    err.status = 404;
    throw err;
  }
  const normalizedCurrent = clean(currentDeviceId, 160) || null;
  const currentDeviceLoggedOut = !!normalizedCurrent && target === normalizedCurrent;
  await audit({
    agencyId,
    actorUserId: userId,
    action: "settings.account.device_logged_out",
    targetType: "auth_device",
    targetId: target,
    metadata: { revokedSessionCount: result.count, currentDeviceLoggedOut },
    db: client,
  });
  return { ok: true, deviceId: target, revokedSessionCount: result.count, currentDeviceLoggedOut };
}

async function logoutOtherAccountDevices({ agencyId, userId, currentDeviceId, db = null }) {
  const client = db || prisma;
  const current = clean(currentDeviceId, 160);
  if (!current) {
    const err = new Error("Current device id is required");
    err.code = "SETTINGS_CURRENT_DEVICE_REQUIRED";
    throw err;
  }
  const mutation = await withAuthorizationUserLock({ db: client, userId, work: async (tx) => {
    const now = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
    const active = await tx.refreshSession.findMany({
      where: { userId, revokedAt: null, expiresAt: { gt: now }, OR: [{ deviceId: { not: current } }, { deviceId: null }] },
      select: { deviceId: true },
    });
    const result = await tx.refreshSession.updateMany({
      where: { userId, revokedAt: null, expiresAt: { gt: now }, OR: [{ deviceId: { not: current } }, { deviceId: null }] },
      data: { revokedAt: now },
    });
    return { active, result };
  } });
  const active = mutation.active;
  const result = mutation.result;
  const loggedOutDeviceIds = Array.from(new Set(active.map((row) => clean(row.deviceId, 160)).filter(Boolean))).sort();
  await audit({
    agencyId,
    actorUserId: userId,
    action: "settings.account.other_devices_logged_out",
    targetType: "user",
    targetId: userId,
    metadata: { currentDeviceId: current, revokedSessionCount: result.count, loggedOutDeviceIds },
    db: client,
  });
  return { ok: true, revokedSessionCount: result.count, loggedOutDeviceCount: loggedOutDeviceIds.length };
}

// Backward-compatible session endpoints from Settings V12. If the selected
// refresh session is device-bound, revoke the entire logical device so old
// desktop builds get the same immediate isolation semantics as the new UI.
async function revokeAccountSession({ agencyId, userId, sessionId, currentDeviceId = null, db = null }) {
  const client = db || prisma;
  const session = await client.refreshSession.findFirst({ where: { id: clean(sessionId, 180), userId, revokedAt: null } });
  if (!session) {
    const err = new Error("Session not found");
    err.code = "SETTINGS_SESSION_NOT_FOUND";
    throw err;
  }
  const targetDeviceId = clean(session.deviceId, 160);
  if (targetDeviceId) {
    const result = await logoutAccountDevice({ agencyId, userId, targetDeviceId, currentDeviceId, db: client });
    return { ok: true, currentDeviceRevoked: result.currentDeviceLoggedOut };
  }
  await withAuthorizationUserLock({ db: client, userId, work: async (tx) => tx.refreshSession.updateMany({
    where: { id: session.id, userId, revokedAt: null },
    data: { revokedAt: new Date() },
  }) });
  await audit({ agencyId, actorUserId: userId, action: "settings.account.session_revoked", targetType: "refresh_session", targetId: session.id, metadata: { deviceId: null, client: session.client || null, currentDeviceRevoked: false }, db: client });
  return { ok: true, currentDeviceRevoked: false };
}

async function revokeOtherAccountSessions({ agencyId, userId, currentDeviceId, db = null }) {
  const result = await logoutOtherAccountDevices({ agencyId, userId, currentDeviceId, db });
  return { ok: true, revokedCount: result.revokedSessionCount };
}

async function canManageWorkspaceSettings(member, db = null) {
  return canUsePermission({ member, key: "workspace.manage_settings", db: db || prisma });
}

async function getWorkspaceSettings({ agencyId, member, db = null }) {
  const client = db || prisma;
  // One PostgreSQL statement takes one MVCC snapshot, also inside a command
  // transaction. Two independent reads could issue a digest for a version
  // that never existed (old agency name, new preferences).
  const [snapshot] = await client.$queryRawUnsafe(
    `SELECT a."id", a."name", a."plan", a."status", a."billingSupportHold",
            a."deletedAt", a."trialEndsAt", a."currentPeriodEnd",
            (SELECT jsonb_object_agg(w."key", w."value")
               FROM "WorkspaceSetting" w
              WHERE w."agencyId" = a."id"
                AND w."key" IN ('timezone', 'timeFormat', 'dateFormat', 'vaultUploadRecipient')) AS prefs
       FROM "Agency" a WHERE a."id" = $1::text`,
    agencyId,
  );
  const { prefs, ...fields } = snapshot || {};
  const agency = snapshot ? fields : null;
  const region = parseWorkspaceRegion(prefs);
  const preferences = normalizeWorkspacePreferences(prefs, region);
  const identity = [agency?.name || null, preferences];
  // Preserve existing valid revisions. An invalid stored value must not have
  // the same CAS token as a deliberate repair to the displayed default.
  if (region.invalidFields.length) identity.push(region.invalidFields.map(key => [key, prefs[key]]));
  return {
    agency,
    preferences,
    ...(region.invalidFields.length ? { invalidFields: region.invalidFields } : {}),
    revision: digest(identity),
    canManage: await canManageWorkspaceSettings(member, client),
  };
}

async function updateWorkspaceSettings({ agencyId, actorUserId, member, patch, expectedRevision = null, db = null }) {
  const client = db || prisma;
  if (!(await canManageWorkspaceSettings(member, client))) {
    const err = new Error("You do not have permission to edit workspace settings");
    err.code = "SETTINGS_WORKSPACE_FORBIDDEN";
    err.status = 403;
    throw err;
  }

  // Validate the complete patch before the first database write so a malformed
  // timezone/date-format can never leave the workspace half-updated.
  const input = patch && typeof patch === "object" && !Array.isArray(patch) ? patch : {};
  const values = {};
  let nextName;
  if (Object.prototype.hasOwnProperty.call(input, "name")) {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) throw invalidWorkspaceField("name", "SETTINGS_WORKSPACE_NAME_REQUIRED", "Workspace name is required");
    if (name.length > 120) throw invalidWorkspaceField("name", "SETTINGS_WORKSPACE_NAME_TOO_LONG", "Workspace name must be at most 120 characters");
    nextName = name;
  }
  if (Object.hasOwn(input, "timezone")) {
    if (!isValidTimezone(input.timezone))
      throw invalidWorkspaceField("timezone", "SETTINGS_TIMEZONE_INVALID", "Timezone must be a valid IANA timezone");
    values.timezone = input.timezone.trim();
  }
  if (Object.hasOwn(input, "timeFormat")) {
    if (!TIME_FORMATS.has(input.timeFormat))
      throw invalidWorkspaceField("timeFormat", "SETTINGS_TIME_FORMAT_INVALID", "Unsupported time format");
    values.timeFormat = input.timeFormat;
  }
  if (Object.hasOwn(input, "dateFormat")) {
    if (!DATE_FORMATS.has(input.dateFormat))
      throw invalidWorkspaceField("dateFormat", "SETTINGS_DATE_FORMAT_INVALID", "Unsupported date format");
    values.dateFormat = input.dateFormat;
  }
  if (Object.hasOwn(input, "vaultUploadRecipient")) {
    const raw = typeof input.vaultUploadRecipient === "string" ? input.vaultUploadRecipient.trim() : null;
    const value = raw?.replace(/^@+/, "") ?? "";
    if (raw === null || input.vaultUploadRecipient.length > 100 || (raw && !/^(?:[A-Za-z0-9_]{3,64}|[1-9]\d{0,39})$/.test(value)))
      throw invalidWorkspaceField("vaultUploadRecipient", "SETTINGS_VAULT_UPLOAD_RECIPIENT_INVALID", "Vault upload recipient must be an OnlyFans username or numeric user ID");
    values.vaultUploadRecipient = value;
  }

  const before = await getWorkspaceSettings({ agencyId, member, db: client });
  const persist = async (tx) => {
    await lockDbAdvisoryXact({ db: tx, key: `workspace-settings:${agencyId}` });
    if (expectedRevision && (await getWorkspaceSettings({ db: tx, agencyId, member })).revision !== expectedRevision) throw Object.assign(new Error("Workspace changed; refresh before editing"), { code: "SETTINGS_WORKSPACE_VERSION_CONFLICT", status: 409 });
    await assertManagementCommitAuthority({
      tx, agencyId, actorMember: member, permissionKey: "workspace.manage_settings",
    });
    if (Object.prototype.hasOwnProperty.call(values, "timezone")) {
      // A quota period retains its established boundaries. Publish the next zone
      // under the same workspace fence that excludes every model's write grant.
      await lockAutomationWriteCommitFence({ db: tx, agencyId });
      await queueDailyQuotaTimezoneChange({ db: tx, agencyId, timezone: values.timezone });
    }
    if (Object.prototype.hasOwnProperty.call(values, "vaultUploadRecipient")) {
      // Workspace relay recipient is part of the immutable per-submission execution
      // profile. Publish it through the same transaction fence used by first pinning
      // so a later profile commit cannot observe a stale pre-update recipient.
      await lockCustomExecutionDefaults({ db: tx, agencyId });
    }
    if (nextName !== undefined) {
      await tx.agency.update({ where: { id: agencyId }, data: { name: nextName } });
    }
    for (const [key, value] of Object.entries(values)) {
      await tx.workspaceSetting.upsert({
        where: { agencyId_key: { agencyId, key } },
        create: { agencyId, key, value },
        update: { value },
      });
    }
  };
  await runDbTransaction(client, persist);

  const after = await getWorkspaceSettings({ agencyId, member, db: client });
  await audit({
    agencyId,
    actorUserId,
    action: "settings.workspace.updated",
    targetType: "agency",
    targetId: agencyId,
    metadata: {
      before: { name: before.agency?.name || null, ...before.preferences },
      after: { name: after.agency?.name || null, ...after.preferences },
    },
    db: client,
  });
  return after;
}

function billingLine(creator, pricing, now, policy) {
  const profile = creator?.billingProfile || null;
  const excluded = profile?.billingExcluded === true;
  const preview = pricing || null;
  const prices = configuredPrices(profile, policy);
  const core = excluded ? 0 : Math.max(0, Number(preview?.corePriceCents ?? prices.corePriceCents));
  const aiEnabled = !excluded && profile?.aiChatterEnabled === true;
  const outreachEnabled = !excluded && profile?.outreachEnabled === true;
  const ai = aiEnabled ? Math.max(0, Number(preview?.aiChatterPriceCents ?? prices.aiChatterPriceCents)) : 0;
  const outreach = outreachEnabled ? Math.max(0, Number(preview?.outreachPriceCents ?? prices.outreachPriceCents)) : 0;
  return {
    creatorId: String(creator.id),
    controlRevision: require("./billing-control-command-service").billingControlRevision(creator, policy, publicProviderConfig().testMode === true),
    creatorName: creator.displayName || creator.username || String(creator.id),
    creatorUsername: creator.username || null,
    tier: String(preview?.tier || profile?.tier || "STARTER"),
    tierMode: String(profile?.tierMode || "AUTO"),
    pricingSource: preview?.pricingSource || "AUTO_30D",
    pricingAvailable: preview?.available === true,
    pricingErrorCode: preview?.errorCode || null,
    revenue30dCents: preview?.revenue30dCents == null ? null : Number(preview.revenue30dCents),
    revenueCapturedAt: preview?.revenueCapturedAt ? new Date(preview.revenueCapturedAt).toISOString() : null,
    revenueSource: preview?.revenueSource || null,
    revenueReason: preview?.revenueReason || null,
    corePriceCents: core,
    aiChatterEnabled: aiEnabled,
    aiChatterPriceCents: prices.aiChatterPriceCents,
    outreachEnabled,
    outreachPriceCents: prices.outreachPriceCents,
    billingExcluded: excluded,
    lineTotalCents: core + ai + outreach,
    estimatedNextChargeCents: excluded || preview?.available !== true ? null : Math.max(0, Number(preview.totalCents || 0)),
    entitlement: publicEntitlement(creator?.billingEntitlement || null, now),
  };
}


function canManageTelegram(member) {
  const role = String(member?.role || "").trim().toUpperCase();
  const roleKey = String(member?.roleKey || "").trim().toLowerCase();
  return role === "OWNER" || role === "ADMIN" || roleKey === "owner" || roleKey === "admin";
}

function ensureTelegramManager(member) {
  if (canManageTelegram(member)) return;
  const err = new Error("Only the agency owner or administrator can manage Telegram MTProto credentials");
  err.code = "SETTINGS_TELEGRAM_OWNER_ADMIN_ONLY";
  err.status = 403;
  throw err;
}


function telegramLifecycleState(row) {
  return currentTelegramLifecycleState(row) || "UNKNOWN";
}

function publicTelegramAccount(row, sessionReady = false, now = new Date()) {
  const lifecycleState = telegramLifecycleState(row);
  const drainCompleted = lifecycleState === "RETIRING" && !!row?.retirementDrainCompletedAt;
  const runtimeOwnerLive = lifecycleState === "RETIRING" && !!(row?.runtimeClaimUntil && new Date(row.runtimeClaimUntil).getTime() > new Date(now).getTime());
  return {
    id: String(row.id),
    apiId: Number(row.apiId),
    sessionReady: sessionReady === true,
    lifecycleState,
    retirementRequestedAt: row?.retirementRequestedAt ? new Date(row.retirementRequestedAt).toISOString() : null,
    drainRequired: lifecycleState === "RETIRING" && !drainCompleted,
    drainCompleted,
    forceRetireAvailable: lifecycleState === "RETIRING" && !drainCompleted && !runtimeOwnerLive,
  };
}

async function assertTelegramAccountNoBusinessBlockers({ agencyId, accountId, db }) {
  // Single provider-capability authority owns retirement classification.  Do not reintroduce
  // kind-specific blockers here: precommit work may be rebindable while unknown external
  // outcomes, exact cancellation follow-ups and current source/thread capability remain pinned.
  return assertTelegramProviderCapabilityCanRetire({ agencyId, accountId, db });
}

async function getTelegramMtprotoSettings({ agencyId, member, db = null }) {
  if (!canManageTelegram(member)) return { available: false, reason: "OWNER_OR_ADMIN_ONLY", accounts: [], reminders: normalizeTelegramCustomReminders(null) };
  const client = db || prisma;
  const { ACCOUNT_LIMIT, publicAccount, readReminderState, fail } = require("./telegram-control-state");
  const now = await dbAuthorityNow({ db: client, fallbackNow: new Date() });
  const [rows, reminderState] = await Promise.all([
    client.agencyTelegramMtprotoAccount.findMany({ where: { agencyId }, orderBy: { id: "asc" }, take: ACCOUNT_LIMIT + 1 }),
    readReminderState(client, agencyId),
  ]);
  if (rows.length > ACCOUNT_LIMIT) throw fail("TELEGRAM_CONTROL_ACCOUNT_LIMIT", "Telegram connection list exceeds its supported bound", 503);
  return { available: true, accounts: rows.map(row => publicAccount(row, now)), ...reminderState };
}

async function updateTelegramCustomReminderSettings({ agencyId, member, reminders, db = null }) {
  ensureTelegramManager(member);
  const client = db || prisma;
  const normalized = normalizeTelegramCustomReminders(reminders);

  // Workspace policy + dependency revision + durable fanout publication are one short
  // transaction. Per-order schedule reprojection is executed later in bounded units.
  const apply = async (tx) => {
    await assertManagementCommitAuthority({ tx, agencyId, actorMember: member, ownerOrAdmin: true });
    await tx.workspaceSetting.upsert({
      where: { agencyId_key: { agencyId, key: TELEGRAM_CUSTOM_REMINDERS_KEY } },
      create: { agencyId, key: TELEGRAM_CUSTOM_REMINDERS_KEY, value: normalized },
      update: { value: normalized },
    });
    // Policy publication is a short authoritative commit. Reprojection of potentially thousands
    // of current orders is durable bounded fanout, not work performed while this management TX
    // holds settings/member locks. Physical begin always revalidates current policy, so OFF is
    // effective immediately even while the fanout is catching up.
    const policyRevision = await bumpDomainDependency({
      db: tx, agencyId, dependencyKind: "REMINDER_POLICY", dependencyKey: String(agencyId), fallbackNow: new Date(),
    });
    await publishDomainWork({
      db: tx, agencyId, workClass: PHASE2_WORK_CLASS.DEPENDENCY_FANOUT,
      objectType: "ReminderPolicy", objectId: String(agencyId), parentObjectId: String(agencyId),
      partitionKey: String(agencyId), dependencyKind: "REMINDER_POLICY", dependencyKey: String(agencyId),
      dependencyRevision: policyRevision, fallbackNow: new Date(),
    });
    await audit({
      agencyId,
      actorUserId: member?.userId || null,
      action: "settings.telegram.custom_reminders_updated",
      targetType: "agency",
      targetId: agencyId,
      metadata: { contentEnabled: normalized.content.enabled, callEnabled: normalized.call.enabled, physicalEnabled: normalized.physical.enabled },
      db: tx,
    });
    return normalized;
  };
  return runDbTransaction(client, apply);
}

function telegramInputError(message, code) {
  const err = new Error(message);
  err.code = code;
  err.status = 400;
  return err;
}

async function addTelegramMtprotoAccount({ agencyId, member, apiId, apiHash, session, db = null }) {
  ensureTelegramManager(member);
  const numericApiId = Number(apiId);
  if (!Number.isSafeInteger(numericApiId) || numericApiId <= 0 || numericApiId > 2147483647) {
    throw telegramInputError("API ID must be a positive integer", "SETTINGS_TELEGRAM_API_ID_INVALID");
  }
  const cleanApiHash = String(apiHash || "").trim();
  if (!/^[a-fA-F0-9]{32}$/.test(cleanApiHash)) {
    throw telegramInputError("API hash must contain 32 hexadecimal characters", "SETTINGS_TELEGRAM_API_HASH_INVALID");
  }
  const cleanSession = String(session || "").trim();
  if (cleanSession.length > 262144) {
    throw telegramInputError("MTProto session must be smaller than 256 KB", "SETTINGS_TELEGRAM_SESSION_INVALID");
  }
  const client = db || prisma;
  let encrypted;
  try {
    encrypted = encryptTelegramCredentials({ apiHash: cleanApiHash, session: cleanSession });
  } catch (_) {
    const err = new Error("Secure Telegram credential storage is unavailable");
    err.code = "SETTINGS_TELEGRAM_STORAGE_UNAVAILABLE";
    err.status = 503;
    throw err;
  }
  const createAccount = async (tx) => {
    await assertManagementCommitAuthority({ tx, agencyId, actorMember: member, ownerOrAdmin: true });
    return tx.agencyTelegramMtprotoAccount.create({
      data: {
        agencyId,
        apiId: numericApiId,
        encryptedPayload: encrypted.encryptedPayload,
        iv: encrypted.iv,
        tag: encrypted.tag,
        algorithm: encrypted.algorithm,
        payloadVersion: encrypted.payloadVersion,
      },
      select: { id: true, apiId: true },
    });
  };
  const account = await runDbTransaction(client, createAccount, { isolationLevel: "Serializable" });
  return { available: true, account: publicTelegramAccount({ ...account, lifecycleState: "ACTIVE", retirementRequestedAt: null, retirementDrainCompletedAt: null }, Boolean(cleanSession)) };
}

async function scheduleTelegramAccountRetirementFanout({ tx, agencyId, accountId, now = new Date() }) {
  await publishDomainWork({
    db: tx,
    agencyId,
    workClass: PHASE2_WORK_CLASS.DEPENDENCY_FANOUT,
    objectType: "TelegramAccountRetirement",
    objectId: String(accountId),
    parentObjectId: String(accountId),
    partitionKey: `telegram-account:${String(accountId)}`,
    accountId: String(accountId),
    fallbackNow: now,
  });
}

async function removeTelegramMtprotoAccount({ agencyId, member, accountId, db = null, now = new Date() }) {
  ensureTelegramManager(member);
  const id = String(accountId || "").trim();
  if (!id || id.length > 180) throw telegramInputError("Telegram connection id is required", "SETTINGS_TELEGRAM_ACCOUNT_INVALID");
  const client = db || prisma;
  if (typeof client?.$transaction !== "function" && currentCommitContext()?.tx !== client) {
    throw Object.assign(new Error("Telegram connection retirement requires transactional storage"), { code: "SETTINGS_TELEGRAM_ACCOUNT_RETIRE_TRANSACTION_REQUIRED", status: 503 });
  }
  const existing = await client.agencyTelegramMtprotoAccount.findFirst({
    where: { id, agencyId },
    select: { id: true, apiId: true, lifecycleState: true, retirementRequestedAt: true, retirementDrainCompletedAt: true, runtimeClaimedByDeviceId: true, runtimeClaimUntil: true, runtimeClaimGeneration: true, runtimeDrainedGeneration: true },
  });
  if (!existing) {
    const err = new Error("Telegram connection not found"); err.code = "SETTINGS_TELEGRAM_ACCOUNT_NOT_FOUND"; err.status = 404; throw err;
  }

  // ACTIVE -> RETIRING is serialized with new TelegramDeliveryIntent reservation on the
  // same account row. The lifecycle row is locked with SELECT ... FOR UPDATE without publishing
  // a fake ACTIVE -> ACTIVE semantic change. A racing planner either commits first and is
  // observed here, or this transaction commits RETIRING first and the planner's ACTIVE fence fails.
  if (isActiveTelegramAccount(existing)) {
    const beginRetirement = async (tx) => {
      // Global lifecycle order starts at Agency. This serializes account retirement
      // with manager review/planning before either side can acquire CustomOrder / TelegramAccount
      // in opposite order, eliminating the normal REQUEST_REVISION <-> retirement deadlock.
      await lockAgencyPipelineLifecycle({ db: tx, agencyId });
      await assertManagementCommitAuthority({ tx, agencyId, actorMember: member, ownerOrAdmin: true, agencyAlreadyLocked: true });
      const locked = await lockTelegramAccountLifecycleRow({ agencyId, accountId: id, db: tx });
      if (!locked) throw Object.assign(new Error("Telegram connection not found"), { code: "SETTINGS_TELEGRAM_ACCOUNT_NOT_FOUND", status: 404 });
      if (!isActiveTelegramAccount(locked)) {
        if (isRetiringTelegramAccount(locked)) return { alreadyRetiring: true };
        throw Object.assign(new Error("Telegram connection retirement changed concurrently; retry"), { code: "SETTINGS_TELEGRAM_ACCOUNT_RETIRE_RACE", status: 409 });
      }

      // Must run after the account-row lock. A planner that won first has already created
      // its durable intent by the time this query can proceed.
      await assertTelegramAccountNoBusinessBlockers({ agencyId, accountId: id, db: tx });
      const current = await tx.agencyTelegramMtprotoAccount.findFirst({
        where: { id, agencyId },
        select: { runtimeClaimedByDeviceId: true, runtimeClaimGeneration: true, runtimeDrainedGeneration: true },
      });
      const claimGeneration = Math.max(0, Number(current?.runtimeClaimGeneration) || 0);
      const drainedGeneration = Math.max(0, Number(current?.runtimeDrainedGeneration) || 0);
      const latestRuntimeIsDurablyDrained = !current?.runtimeClaimedByDeviceId && claimGeneration === drainedGeneration;
      const changed = await tx.agencyTelegramMtprotoAccount.updateMany({
        where: { id, agencyId, lifecycleState: "ACTIVE", runtimeClaimGeneration: claimGeneration, runtimeDrainedGeneration: drainedGeneration },
        data: {
          lifecycleState: "RETIRING",
          retirementRequestedAt: now,
          // Only a drained release of the latest runtime generation proves the Desktop SQLite
          // outbox is empty. Merely having no live TTL/current owner is not such a proof.
          retirementDrainCompletedAt: latestRuntimeIsDurablyDrained ? now : null,
        },
      });
      if (Number(changed?.count || 0) !== 1) throw Object.assign(new Error("Telegram connection retirement changed concurrently; retry"), { code: "SETTINGS_TELEGRAM_ACCOUNT_RETIRE_RACE", status: 409 });
      return { alreadyRetiring: false };
    };
    await runDbTransaction(client, (tx) => beginRetirement(tx), { isolationLevel: "Serializable" });
  }

  const retire = async (tx) => {
    // Keep the same Agency-first order for the RETIRING -> RETIRED phase. Although
    // new work cannot bind a RETIRING account, blocker scans still lock CustomOrder rows.
    await lockAgencyPipelineLifecycle({ db: tx, agencyId });
    await assertManagementCommitAuthority({ tx, agencyId, actorMember: member, ownerOrAdmin: true, agencyAlreadyLocked: true });
    const current = await lockTelegramAccountLifecycleRow({ agencyId, accountId: id, db: tx });
    if (!current) return { ok: true, retired: true, lifecycleState: "RETIRED", drainRequired: false, drainCompleted: true, retirementRequestedAt: null };
    if (!isRetiringTelegramAccount(current)) throw Object.assign(new Error("Telegram connection is not in retirement state"), { code: "SETTINGS_TELEGRAM_ACCOUNT_RETIRE_STATE_INVALID", status: 409 });
    await assertTelegramAccountNoBusinessBlockers({ agencyId, accountId: id, db: tx });
    const drainCompleted = !!current.retirementDrainCompletedAt;
    const liveLease = !!current.runtimeClaimedByDeviceId || !!(current.runtimeClaimUntil && new Date(current.runtimeClaimUntil).getTime() > now.getTime());
    if (!drainCompleted || liveLease) {
      return {
        ok: true,
        retired: false,
        lifecycleState: "RETIRING",
        drainRequired: !drainCompleted,
        drainCompleted,
        retirementRequestedAt: current.retirementRequestedAt ? new Date(current.retirementRequestedAt).toISOString() : null,
      };
    }
    await scheduleTelegramAccountRetirementFanout({ tx, agencyId, accountId: id, now });
    return {
      ok: true,
      retired: false,
      lifecycleState: "RETIRING",
      drainRequired: false,
      drainCompleted: true,
      detachPending: true,
      retirementRequestedAt: current.retirementRequestedAt ? new Date(current.retirementRequestedAt).toISOString() : null,
    };
  };
  return runDbTransaction(client, (tx) => retire(tx), { isolationLevel: "Serializable" });
}

async function forceRetireLostTelegramMtprotoAccount({ agencyId, member, accountId, reason, acknowledgeLostObservations = false, db = null, now = new Date() }) {
  ensureTelegramManager(member);
  const id = clean(accountId, 180);
  const why = clean(reason, 1000);
  if (!id) throw telegramInputError("Telegram connection id is required", "SETTINGS_TELEGRAM_ACCOUNT_INVALID");
  if (acknowledgeLostObservations !== true) throw Object.assign(new Error("Explicit acknowledgement of possible lost local Telegram observations is required"), { code: "SETTINGS_TELEGRAM_FORCE_RETIRE_ACK_REQUIRED", status: 400 });
  if (!why) throw Object.assign(new Error("A reason is required to force-retire a lost Telegram runtime"), { code: "SETTINGS_TELEGRAM_FORCE_RETIRE_REASON_REQUIRED", status: 400 });
  const client = db || prisma;
  if (typeof client?.$transaction !== "function" && currentCommitContext()?.tx !== client) throw Object.assign(new Error("Force retirement requires transactional storage"), { code: "SETTINGS_TELEGRAM_FORCE_RETIRE_TRANSACTION_REQUIRED", status: 503 });
  return runDbTransaction(client, async (tx) => {
    // Force retirement participates in the exact same Agency -> TelegramAccount ->
    // CustomOrder serialization order as normal retirement.
    await lockAgencyPipelineLifecycle({ db: tx, agencyId });
    await assertManagementCommitAuthority({ tx, agencyId, actorMember: member, ownerOrAdmin: true, agencyAlreadyLocked: true });
    const locked = await lockTelegramAccountLifecycleRow({ agencyId, accountId: id, db: tx });
    if (!locked) throw Object.assign(new Error("Telegram connection not found"), { code: "SETTINGS_TELEGRAM_ACCOUNT_NOT_FOUND", status: 404 });
    if (!isRetiringTelegramAccount(locked)) {
      throw Object.assign(new Error("Force retirement is only available after normal retirement has entered RETIRING"), { code: "SETTINGS_TELEGRAM_FORCE_RETIRE_STATE_INVALID", status: 409 });
    }
    const runtime = await tx.agencyTelegramMtprotoAccount.findFirst({
      where: { id, agencyId },
      select: { retirementDrainCompletedAt: true, runtimeClaimedByDeviceId: true, runtimeClaimUntil: true },
    });
    if (runtime?.retirementDrainCompletedAt) {
      throw Object.assign(new Error("Telegram runtime is already durably drained; finish normal removal instead"), { code: "SETTINGS_TELEGRAM_FORCE_RETIRE_NOT_REQUIRED", status: 409 });
    }
    if (runtime?.runtimeClaimUntil && new Date(runtime.runtimeClaimUntil).getTime() > new Date(now).getTime()) {
      throw Object.assign(new Error("The owning Telegram Desktop runtime is still live; wait for normal drain or lease expiry before force retirement"), { code: "SETTINGS_TELEGRAM_FORCE_RETIRE_RUNTIME_LIVE", status: 409 });
    }
    await assertTelegramAccountNoBusinessBlockers({ agencyId, accountId: id, db: tx });
    await audit({
      agencyId,
      actorUserId: member?.userId || null,
      action: "settings.telegram.account_force_retired_lost_runtime",
      targetType: "telegram_mtproto_account",
      targetId: id,
      metadata: { reason: why, acknowledgedPossibleLostLocalObservations: true },
      db: tx,
      required: true,
    });
    await scheduleTelegramAccountRetirementFanout({ tx, agencyId, accountId: id, now });
    return {
      ok: true,
      retired: false,
      forced: true,
      lifecycleState: "RETIRING",
      drainRequired: false,
      drainCompleted: false,
      detachPending: true,
      retirementRequestedAt: locked.retirementRequestedAt ? new Date(locked.retirementRequestedAt).toISOString() : null,
    };
  }, { isolationLevel: "Serializable" });
}

async function readTelegramMtprotoAccountSecret({ agencyId, accountId, db = null, requireActive = false }) {
  const id = clean(accountId, 180);
  if (!id) throw telegramInputError("Telegram connection id is required", "SETTINGS_TELEGRAM_ACCOUNT_INVALID");
  const client = db || prisma;
  const row = await client.agencyTelegramMtprotoAccount.findFirst({
    where: { id, agencyId },
    select: { id: true, apiId: true, encryptedPayload: true, iv: true, tag: true, algorithm: true, payloadVersion: true, lifecycleState: true, retirementRequestedAt: true, retirementDrainCompletedAt: true, runtimeClaimedByDeviceId: true, runtimeClaimUntil: true },
  });
  if (!row) {
    const err = new Error("Telegram connection not found");
    err.code = "SETTINGS_TELEGRAM_ACCOUNT_NOT_FOUND";
    err.status = 404;
    throw err;
  }
  if (requireActive && telegramLifecycleState(row) !== "ACTIVE") {
    const err = new Error("Telegram connection is retiring and cannot start or complete authorization");
    err.code = "SETTINGS_TELEGRAM_ACCOUNT_RETIRING";
    err.status = 409;
    throw err;
  }
  let credentials;
  try { credentials = decryptTelegramCredentials(row); }
  catch (_) {
    const err = new Error("Stored Telegram credentials cannot be decrypted");
    err.code = "SETTINGS_TELEGRAM_STORAGE_UNAVAILABLE";
    err.status = 503;
    throw err;
  }
  return { row, apiHash: String(credentials.apiHash || ""), session: String(credentials.session || "") };
}

async function issueTelegramMtprotoLocalMaterial({ agencyId, member, accountId, purpose, creatorId = null, submissionId = null, messageIds = null, intentId = null, orderId = null, deliveryClaimToken = null, deviceId = null, claimToken = null, db = null }) {
  const normalizedPurpose = clean(purpose, 40).toLowerCase();
  if (!new Set(["authorize", "messaging", "customs-source-read", "customs-delivery-write", "customs-delivery-read"]).has(normalizedPurpose)) {
    throw telegramInputError("Telegram local-material purpose is invalid", "SETTINGS_TELEGRAM_LOCAL_PURPOSE_INVALID");
  }
  const client = db || prisma;
  let customsSource = null;
  let customsDelivery = null;
  if (normalizedPurpose === "authorize") ensureTelegramManager(member);
  else {
    const { assertTelegramMessagingAccess, assertTelegramRuntimeLease } = require("./telegram-execution-runtime");
    if (normalizedPurpose === "messaging") {
      await assertTelegramMessagingAccess({ agencyId, member, accountId, creatorId, db: client });
    } else if (normalizedPurpose === "customs-source-read") {
      const { assertCustomSubmissionTelegramSourceAccess } = require("./custom-content-submissions-service");
      customsSource = await assertCustomSubmissionTelegramSourceAccess({ agencyId, member, submissionId, creatorId, accountId, messageIds, db: client });
    } else {
      const { assertTelegramDeliveryMaterialAccess, getTelegramOrderContext } = require("./telegram-delivery-authority-service");
      if (normalizedPurpose === "customs-delivery-write") {
        customsDelivery = await assertTelegramDeliveryMaterialAccess({ agencyId, member, intentId, creatorId, accountId, deviceId, deliveryClaimToken, db: client });
      } else {
        const context = await getTelegramOrderContext({ agencyId, member, orderId, db: client });
        const requested = Array.from(new Set((Array.isArray(messageIds) ? messageIds : []).map((value) => clean(value, 40)).filter(Boolean)));
        const allowed = new Set(context.telegramReferenceMessageIds.map(String));
        if (!requested.length || requested.some((id) => !allowed.has(id))) throw telegramInputError("Requested Telegram history messages are outside this Custom order", "CUSTOM_ORDER_TELEGRAM_HISTORY_MESSAGE_MISMATCH");
        if (String(context.creatorId) !== clean(creatorId, 180) || String(context.accountId) !== clean(accountId, 180)) throw telegramInputError("Custom Telegram history scope does not match the order", "CUSTOM_ORDER_TELEGRAM_HISTORY_SCOPE_MISMATCH");
        customsDelivery = { recipientTelegramUserId: context.telegramUserId };
      }
    }
    const runtime = await assertTelegramRuntimeLease({ agencyId, member, accountId, deviceId, claimToken, db: client });
    if (normalizedPurpose === "customs-delivery-write") {
      require("./telegram-send-pause").assertSendAllowed(runtime.account, runtime.authorityNow);
    }
  }
  const secret = await readTelegramMtprotoAccountSecret({ agencyId, accountId, db: client, requireActive: normalizedPurpose === "authorize" });
  if (!/^[a-fA-F0-9]{32}$/.test(secret.apiHash)) {
    const err = new Error("Stored Telegram API hash is invalid");
    err.code = "SETTINGS_TELEGRAM_API_HASH_INVALID";
    err.status = 409;
    throw err;
  }
  if (normalizedPurpose !== "authorize" && !secret.session.trim()) {
    const err = new Error("Telegram account has not been authorized yet");
    err.code = "SETTINGS_TELEGRAM_SESSION_REQUIRED";
    err.status = 409;
    throw err;
  }
  return {
    accountId: secret.row.id,
    apiId: secret.row.apiId,
    apiHash: secret.apiHash,
    session: normalizedPurpose === "authorize" ? "" : secret.session,
    ...(normalizedPurpose === "customs-source-read" ? { sourceTelegramUserId: String(customsSource?.telegramSourceUserId || "") } : {}),
    ...(normalizedPurpose === "customs-delivery-write" || normalizedPurpose === "customs-delivery-read" ? { deliveryTelegramUserId: String(customsDelivery?.recipientTelegramUserId || "") } : {}),
    ...(normalizedPurpose === "customs-delivery-write" ? {
      deliveryText: typeof customsDelivery?.row?.payload?.text === "string" ? customsDelivery.row.payload.text : null,
      deliveryReplyToMessageId: customsDelivery?.replyToMessageId == null ? null : String(customsDelivery.replyToMessageId),
    } : {}),
  };
}

async function storeTelegramMtprotoSession({ agencyId, member, accountId, session, db = null }) {
  ensureTelegramManager(member);
  const cleanSession = String(session || "").trim();
  if (!cleanSession || cleanSession.length > 262144) throw telegramInputError("MTProto session must be non-empty and smaller than 256 KB", "SETTINGS_TELEGRAM_SESSION_INVALID");
  const client = db || prisma;
  if (typeof client?.$transaction !== "function") throw Object.assign(new Error("Telegram session handoff requires transactional storage"), { code: "SETTINGS_TELEGRAM_SESSION_TRANSACTION_REQUIRED", status: 503 });
  return runDbTransaction(client, async (tx) => {
    await assertManagementCommitAuthority({ tx, agencyId, actorMember: member, ownerOrAdmin: true });
    const secret = await readTelegramMtprotoAccountSecret({ agencyId, accountId, db: tx, requireActive: true });
    let encrypted;
    try { encrypted = encryptTelegramCredentials({ apiHash: secret.apiHash, session: cleanSession }); }
    catch (_) { const err = new Error("Secure Telegram credential storage is unavailable"); err.code = "SETTINGS_TELEGRAM_STORAGE_UNAVAILABLE"; err.status = 503; throw err; }
    const changed = await tx.agencyTelegramMtprotoAccount.updateMany({
      where: { id: secret.row.id, agencyId, lifecycleState: "ACTIVE" },
      data: { encryptedPayload: encrypted.encryptedPayload, iv: encrypted.iv, tag: encrypted.tag, algorithm: encrypted.algorithm, payloadVersion: encrypted.payloadVersion },
    });
    if (Number(changed?.count || 0) !== 1) throw Object.assign(new Error("Telegram connection entered retirement before the session handoff committed"), { code: "SETTINGS_TELEGRAM_ACCOUNT_RETIRING", status: 409 });
    return publicTelegramAccount({ ...secret.row, lifecycleState: "ACTIVE" }, true);
  }, { isolationLevel: "Serializable" });
}


async function getBillingSettings({ agencyId, member, db = null }) {
  const client = db || prisma;
  if (!isOwner(member)) return { available: false, reason: "OWNER_ONLY" };
  const now = await dbAuthorityNow({ db: client, fallbackNow: new Date() });
  const providerBase = publicProviderConfig();
  const [agency, subscription, creators, orders, walletState, policy] = await Promise.all([
    client.agency.findUnique({ where: { id: agencyId }, select: { id: true, name: true, plan: true, status: true, billingSupportHold: true, deletedAt: true, trialEndsAt: true, currentPeriodEnd: true } }),
    client.agencySubscription.findFirst({ where: { agencyId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }] }),
    client.creatorAccount.findMany({
      where: { agencyId, deletedAt: null },
      include: { billingProfile: true, billingEntitlement: true },
      orderBy: { createdAt: "asc" },
    }),
    recentOrders({ agencyId, limit: 20, db: client }),
    getWalletState({ agencyId, testMode: providerBase.testMode === true, db: client, limit: 40 }),
    readCommercialPolicy({ db: client }),
  ]);
  const creatorIds = creators.map((creator) => creator.id);
  const revenueByCreator = await readRolling30dRevenueBatch({ db: client, creatorIds, now });
  const rows = creators.map((creator) => {
    const pricing = pricingPreviewFromRevenue({ profile: creator.billingProfile, revenue: revenueByCreator.get(String(creator.id)) || null, policy });
    return billingLine({ ...creator, billingEntitlement: scopedEntitlement(creator, agencyId) }, pricing, now, policy);
  });
  const monthlyTotalCents = rows.reduce((sum, row) => sum + row.lineTotalCents, 0);
  const activeRows = rows.filter((row) => row.entitlement.coreActive);
  const autoRenewRows = rows.filter((row) => row.entitlement.autoRenewEnabled && !row.billingExcluded);
  const thirtyDayHorizon = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000);
  const upcomingAutoRenewRows = autoRenewRows.filter((row) => {
    const renewalAt = row.entitlement.nextRenewalAt || row.entitlement.coreValidUntil;
    if (!renewalAt) return false;
    const date = new Date(renewalAt);
    return Number.isFinite(date.getTime()) && date <= thirtyDayHorizon;
  });
  const estimatedNext30DaysCents = upcomingAutoRenewRows.reduce((sum, row) => sum + Number(row.estimatedNextChargeCents || 0), 0);
  const pricingDataUnavailableCreators = upcomingAutoRenewRows.filter((row) => row.estimatedNextChargeCents == null).length;
  const maxEntitlementEnd = liveEntitlementEnd(creators, agencyId, now);
  const { status: effectiveStatus, billingMode } = effectiveBillingState({ agency, subscription, activeUntil: maxEntitlementEnd, now });
  const liveCheckoutBlockedByInternalTestMode = billingMode === "FREE_INTERNAL" && providerBase.environment === "live";

  return {
    available: true,
    agency: { ...agency, status: effectiveStatus, currentPeriodEnd: maxEntitlementEnd },
    subscription: subscription ? {
      id: subscription.id,
      status: effectiveStatus,
      effectiveStatus,
      billingMode,
      billingPeriod: "MONTHLY",
      corePricePerCreatorCents: policy.settings.starterPriceCents,
      trialEndsAt: agency.trialEndsAt,
      graceUntil: null,
      currentPeriodStart: subscription.currentPeriodStart,
      currentPeriodEnd: maxEntitlementEnd,
      effectiveCurrentPeriodEnd: maxEntitlementEnd ? maxEntitlementEnd.toISOString() : null,
    } : null,
    billedCreators: rows.filter((row) => !row.billingExcluded).length,
    activeEntitledCreators: activeRows.length,
    creatorsCount: rows.length,
    monthlyTotalCents,
    estimatedNext30DaysCents,
    pricingDataUnavailableCreators,
    wallet: walletState.wallet,
    walletTransactions: walletState.transactions,
    creators: rows,
    catalog: catalogForClient(policy),
    provider: {
      mode: billingMode,
      internalTestMode: billingMode === "FREE_INTERNAL",
      ...providerBase,
      checkoutAvailable: providerBase.checkoutAvailable && !liveCheckoutBlockedByInternalTestMode,
      liveCheckoutBlockedByInternalTestMode,
    },
    recentOrders: orders,
  };
}

module.exports = {
  lockEligibleAccountUser,
  WORKSPACE_SETTING_DEFAULTS,
  TIME_FORMATS,
  DATE_FORMATS,
  isValidTimezone,
  normalizeWorkspacePreferences,
  getAccountSettings,
  updateAccountProfile,
  updateAccountAvatar,
  changeAccountPassword,
  requestAccountPasswordReset,
  logoutAccountDevice,
  logoutOtherAccountDevices,
  revokeAccountSession,
  revokeOtherAccountSessions,
  canManageWorkspaceSettings,
  getWorkspaceSettings,
  updateWorkspaceSettings,
  getBillingSettings,
  getTelegramMtprotoSettings,
  updateTelegramCustomReminderSettings,
  addTelegramMtprotoAccount,
  removeTelegramMtprotoAccount,
  forceRetireLostTelegramMtprotoAccount,
  issueTelegramMtprotoLocalMaterial,
  storeTelegramMtprotoSession,
};
