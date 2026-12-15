"use strict";

const crypto = require("node:crypto");
const prisma = require("../prisma");
const { publishDesktopControlEvent } = require("./desktop-control-events");
const { assertManagementCommitAuthority, lockAgencyLifecycle } = require("./management-commit-authority-service");
const { lockTeamControlPlaneTopology, lockLiveTeamControlPlaneCreators } = require("./team-control-plane-authority-service");
const { lockAgencyLifecycleBarrier } = require("./agency-lifecycle-barrier-service");
const { lockDbAdvisoryXact } = require("./db-transaction-service");
const { assertTeamControlPlaneWriteAdmission } = require("./database-write-contract-service");
const { dbAuthorityNow } = require("./db-time-authority-service");
const {
  assertOperationalOwnerRemovalSafety,
  assertUserDisableOwnerSafety,
} = require("./team-operational-owner-authority-service");
const { audit: writeAudit } = require("./audit-service");
const { runRootCommit, joinCommit, currentCommitContext, deferCommitHint } = require("./db-commit-kernel");
const {
  revokeOwnerRootAccessForMember,
  requireOwnerCryptoCommitActor,
} = require("./client-e2e-keyring-service");
const {
  TEAM_FUNCTION_KEYS,
  PRESET_ROLES,
  PERMISSION_BY_KEY,
  PUBLIC_PERMISSION_KEYS,
  PUBLIC_PERMISSION_KEY_SET,
  memberRoleKey,
  isOwner,
  resolveRoleDefinition,
  resolveEffectivePermissions,
  canUsePermission,
  normalizeAssignedCreators,
  validateAssignedCreators,
  publicPermissionZones,
} = require("./team-access-control");

const TEAM_FUNCTION_SET = new Set(TEAM_FUNCTION_KEYS);
const PRESET_ROLE_KEYS = Object.freeze(Object.keys(PRESET_ROLES));
const PRESET_ROLE_SET = new Set(PRESET_ROLE_KEYS);

function sha256(value) {
  return crypto.createHash("sha256").update(String(value || "")).digest("hex");
}

function newToken(bytes = 24) {
  return crypto.randomBytes(bytes).toString("base64url");
}

function roleKeyToLegacy(roleKey) {
  const key = String(roleKey || "").trim().toLowerCase();
  if (key === "owner") return "OWNER";
  if (key === "manager" || key === "supervisor") return "MANAGER";
  return "OPERATOR";
}

function actorUserId(req) {
  return req?.auth?.userId || req?.user?.id || null;
}

function actorMemberId(req) {
  return req?.agencyMember?.id || req?.auth?.memberId || null;
}

function cleanFunctions(value) {
  const raw = Array.isArray(value) ? value : [];
  return Array.from(new Set(raw.map((key) => String(key || "").trim().toUpperCase()).filter((key) => TEAM_FUNCTION_SET.has(key))));
}


function actorScopeIds(member) {
  return normalizeAssignedCreators(member?.assignedCreators);
}

function assertActorCanGrantCreatorScope({ actorMember, targetMember = null, assignedCreators }) {
  if (isOwner(actorMember)) return;
  if (targetMember && isOwner(targetMember)) {
    const error = new Error("Only OWNER can manage an OWNER membership");
    error.code = "OWNER_MANAGEMENT_REQUIRED";
    error.status = 403;
    throw error;
  }
  const actorScope = actorScopeIds(actorMember);
  if (actorScope.mode === "all") return;

  const requested = normalizeAssignedCreators(assignedCreators);
  if (requested.mode === "all") {
    const error = new Error("You cannot grant all-creators access while your own creator access is scoped");
    error.code = "CREATOR_SCOPE_ESCALATION";
    error.status = 403;
    throw error;
  }
  const allowed = new Set(actorScope.creatorIds);
  const outside = requested.creatorIds.filter((id) => !allowed.has(id));
  if (outside.length) {
    const error = new Error("You cannot grant creator access outside your own scope");
    error.code = "CREATOR_SCOPE_ESCALATION";
    error.status = 403;
    error.details = { creatorIds: outside };
    throw error;
  }
}

// Delegation fence: a non-owner may only assign/configure operational powers
// they personally hold. The two claim permissions are intentionally exempt:
// they are self-scoped actions (claim/release own work), so a manager does not
// need to hold them in order to assign a normal Chatter role.
const SELF_SCOPED_PERMISSION_KEYS = new Set([
  "money.claim",
  "money.release_own_claim",
]);
const DELEGATED_PERMISSION_KEYS = Object.freeze(
  PUBLIC_PERMISSION_KEYS.filter((key) => !SELF_SCOPED_PERMISSION_KEYS.has(key))
);

async function serializableTeamTransaction(db, fn) {
  const context = currentCommitContext();
  if (!context || context.tx !== db) throw Object.assign(new Error("Team mutation requires its command context"), { code: "DB_COMMIT_CONTEXT_REQUIRED" });
  return joinCommit(context, { isolationLevel: "Serializable" }, async ({ tx }) => {
      // Rolling-release admission is wider than the steady-state topology mutex.
      // During DRAINING every Team control-plane writer must stop before its first
      // Role/Creator/User/Member lock, including invitation and role-metadata paths
      // that intentionally do not need Agency-wide topology serialization once ACTIVE.
      await assertTeamControlPlaneWriteAdmission(tx);
      return fn(tx);
  });
}

// The whole public command owns one transaction, including its preparatory
// reads, result shaping and mandatory audit. Admin callers join explicitly;
// inner Team operations never translate/retry a parent's transient error.
function teamMutation(work, { adminOnly = false } = {}) {
  return async function executeTeamMutation(input) {
    const db = input.db || prisma;
    const execute = (context) => work({ ...input, db: context.tx });
    if ((adminOnly || input.platformAdmin === true) && input.commitContext?.authority?.kind !== "ADMIN_COMMAND") {
      throw Object.assign(new Error("Platform member changes require their audited Admin command root"), { code: "TEAM_ADMIN_COMMIT_REQUIRED" });
    }
    if (input.commitContext) {
      if (input.commitContext.tx !== db) throw Object.assign(new Error("Team client/context mismatch"), { code: "DB_COMMIT_CONTEXT_SCOPE_MISMATCH" });
      return joinCommit(input.commitContext, { isolationLevel: "Serializable", agencyId: input.agencyId }, execute);
    }
    return runRootCommit(db, execute, {
      profile: "TEAM_MANAGEMENT",
      authority: { kind: "TEAM_MANAGEMENT", agencyId: input.agencyId, userId: input.actorUserId || null },
      conflictCode: "TEAM_CONTROL_PLANE_SERIALIZATION_CONFLICT",
      conflictMessage: "Team control-plane state changed concurrently; refresh and retry",
    });
  };
}

async function audit(input) {
  const context = currentCommitContext();
  if (!context || context.tx !== input.db) throw Object.assign(new Error("Team audit must join its mutation"), { code: "TEAM_AUDIT_TRANSACTION_REQUIRED" });
  return writeAudit({ ...input, required: true });
}

function requireLiveTeamActor(actor) {
  if (!actor || actor.deletedAt || actor.deactivatedAt) {
    const error = new Error("Team administration actor is no longer active");
    error.code = "TEAM_ACTOR_INACTIVE";
    error.status = 403;
    throw error;
  }
  return actor;
}

function teamCryptoProofError(code, message) {
  const error = new Error(message);
  error.code = code;
  error.status = 403;
  return error;
}

async function requireOwnerPossessionForCryptoDestructiveTeamMutation({
  tx,
  agencyId,
  actorUserId,
  liveActor,
  actorDeviceId,
  actorProof,
}) {
  // Preserve pre-E2E Team Administration semantics until an agency root exists.
  // Once AMK-backed crypto is initialized, any Team mutation that removes OWNER
  // authority is itself a destructive crypto operation because the same
  // Serializable transaction revokes that member's AMK wraps.
  const root = await tx.agencyCryptoRoot.findUnique({ where: { agencyId }, select: { agencyId: true } });
  if (!root) return null;
  if (!String(actorDeviceId || "").trim()) {
    throw teamCryptoProofError("CRYPTO_ACTOR_DEVICE_REQUIRED", "OWNER crypto-sensitive Team Administration requires a device-bound authentication token");
  }
  if (!String(actorProof || "").trim()) {
    throw teamCryptoProofError("CRYPTO_ACTOR_PROOF_REQUIRED", "OWNER crypto-sensitive Team Administration requires possession of the active Agency Master Key");
  }
  return requireOwnerCryptoCommitActor({
    db: tx,
    agencyId,
    userId: actorUserId,
    member: liveActor,
    deviceId: actorDeviceId,
    actorProof,
  });
}

function assertRoleConfigurationWithinActor({ actorMember, actorPermissions, role }) {
  if (isOwner(actorMember)) return;
  const escalated = DELEGATED_PERMISSION_KEYS.filter((permissionKey) =>
    role?.permissions?.[permissionKey] === true && actorPermissions?.[permissionKey] !== true
  );
  if (escalated.length) {
    const error = new Error("You cannot configure a role with administration privileges you do not have");
    error.code = "ROLE_CONFIGURATION_PRIVILEGE_ESCALATION";
    error.status = 403;
    error.details = { permissionKeys: escalated };
    throw error;
  }
}

async function assertActorCanAssignRole({ agencyId, actorMember, roleKey, db = prisma }) {
  const key = String(roleKey || "").trim().toLowerCase();
  if (isOwner(actorMember)) return;
  if (key === "owner") {
    const error = new Error("Only OWNER can assign the OWNER role");
    error.code = "OWNER_ROLE_CHANGE_REQUIRED";
    error.status = 403;
    throw error;
  }
  const [actorPermissions, targetRole] = await Promise.all([
    resolveEffectivePermissions({ member: actorMember, db }),
    resolveRoleDefinition({ agencyId, roleKey: key, db }),
  ]);
  const escalated = DELEGATED_PERMISSION_KEYS.filter((permissionKey) => targetRole.permissions?.[permissionKey] === true && actorPermissions?.[permissionKey] !== true);
  if (escalated.length) {
    const error = new Error("You cannot assign a role with administration privileges you do not have");
    error.code = "ROLE_PRIVILEGE_ESCALATION";
    error.status = 403;
    error.details = { permissionKeys: escalated };
    throw error;
  }
}

function assertActorCanManageMember({ actorMember, targetMember }) {
  if (isOwner(actorMember)) return;
  if (isOwner(targetMember)) {
    const error = new Error("Only OWNER can manage an OWNER membership");
    error.code = "OWNER_MANAGEMENT_REQUIRED";
    error.status = 403;
    throw error;
  }
  assertActorCanGrantCreatorScope({ actorMember, targetMember, assignedCreators: targetMember?.assignedCreators });
}

function canActorManageMember({ actorMember, targetMember }) {
  try {
    assertActorCanManageMember({ actorMember, targetMember });
    return true;
  } catch (_) {
    return false;
  }
}

function canActorManageCreatorScope({ actorMember, assignedCreators }) {
  try {
    assertActorCanGrantCreatorScope({ actorMember, assignedCreators });
    return true;
  } catch (_) {
    return false;
  }
}

function hasDirectPermissionOverrides(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  for (const item of Object.values(value)) {
    if (typeof item === "boolean") return true;
    if (item && typeof item === "object" && !Array.isArray(item) && hasDirectPermissionOverrides(item)) return true;
  }
  return false;
}

function memberStatus(member) {
  if (member?.deletedAt) return "removed";
  if (member?.deactivatedAt) return "deactivated";
  return "active";
}

function memberToClient(member) {
  const name = member.displayName || member.user?.name || member.user?.email || "member";
  return {
    id: member.id,
    userId: member.userId,
    displayName: member.displayName || null,
    name,
    email: member.user?.email || null,
    avatarUrl: member.user?.avatarUrl || null,
    initials: member.initials || String(name).trim().slice(0, 2).toUpperCase(),
    tone: member.tone || "amber",
    roleKey: memberRoleKey(member),
    legacyRole: member.role,
    accessEpoch: normalizedEpoch(member.accessEpoch),
    editRevision: Number(member.editRevision || 1),
    functions: cleanFunctions((member.teamFunctions || []).map((row) => row.functionKey)),
    creatorAccess: isOwner(member) ? { mode: "all", creatorIds: [] } : normalizeAssignedCreators(member.assignedCreators),
    assignedCreators: isOwner(member) ? "all" : (member.assignedCreators ?? []),
    commission: member.commission || { kind: "none" },
    status: memberStatus(member),
    deactivatedAt: member.deactivatedAt || null,
    deletedAt: member.deletedAt || null,
    createdAt: member.createdAt,
    updatedAt: member.updatedAt,
    lastLoginAt: member.user?.lastLoginAt || null,
    lastSeenLabel: member.lastSeenLabel || null,
    isTest: Boolean(member.isTest),
    hasDirectPermissionOverrides: hasDirectPermissionOverrides(member.permissions),
  };
}

function invitationStatus(inv, now = new Date()) {
  if (inv.claimedAt) return "claimed";
  if (inv.revokedAt) return "revoked";
  if (inv.expiresAt < now) return "expired";
  return "pending";
}

function invitationToClient(inv) {
  return {
    id: inv.id,
    email: inv.email,
    roleKey: inv.roleKey,
    displayName: inv.displayName,
    creatorAccess: normalizeAssignedCreators(inv.assignedCreators ?? []),
    assignedCreators: inv.assignedCreators ?? [],
    functions: cleanFunctions(inv.functions),
    commission: inv.commission || null,
    invitedBy: inv.invitedBy ? { id: inv.invitedBy.id, email: inv.invitedBy.email, name: inv.invitedBy.name } : null,
    expiresAt: inv.expiresAt,
    claimedAt: inv.claimedAt,
    revokedAt: inv.revokedAt,
    createdAt: inv.createdAt,
    status: invitationStatus(inv),
  };
}

function creatorToClient(creator) {
  return {
    id: creator.id,
    displayName: creator.displayName,
    username: creator.username || null,
    avatarUrl: creator.avatarUrl || null,
    status: creator.status,
  };
}

async function roleExists({ agencyId, roleKey, db = prisma }) {
  const key = String(roleKey || "").trim().toLowerCase();
  if (PRESET_ROLE_SET.has(key)) return true;
  if (!key) return false;
  return Boolean(await db.agencyCustomRole.findUnique({ where: { agencyId_key: { agencyId, key } }, select: { id: true } }));
}

async function ensureRoleExists({ agencyId, roleKey, db = prisma }) {
  if (!(await roleExists({ agencyId, roleKey, db }))) {
    const error = new Error(`Unknown roleKey: ${roleKey}`);
    error.code = "UNKNOWN_ROLE";
    error.status = 400;
    throw error;
  }
  return String(roleKey).trim().toLowerCase();
}

async function listRoles({ agencyId, members, db = prisma }) {
  const [customs, inviteGroups] = await Promise.all([
    db.agencyCustomRole.findMany({ where: { agencyId }, select: { key: true }, orderBy: { createdAt: "asc" }, take: 10000 }),
    db.agencyInvitation.groupBy({
      by: ["roleKey"],
      where: { agencyId, claimedAt: null, revokedAt: null, expiresAt: { gt: new Date() } },
      _count: { _all: true },
    }),
  ]);
  const keys = [...PRESET_ROLE_KEYS, ...customs.map((row) => row.key).filter((key) => !PRESET_ROLE_SET.has(key))];
  const counts = new Map();
  for (const member of members) {
    const key = memberRoleKey(member);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  const inviteCounts = new Map(inviteGroups.map((row) => [String(row.roleKey), Number(row._count?._all || 0)]));
  const roles = [];
  for (const key of keys) {
    const resolved = await resolveRoleDefinition({ agencyId, roleKey: key, db });
    const memberCount = counts.get(key) || 0;
    const pendingInvitationCount = inviteCounts.get(key) || 0;
    roles.push({
      ...resolved,
      memberCount,
      pendingInvitationCount,
      canDelete: resolved.custom && memberCount === 0 && pendingInvitationCount === 0,
    });
  }
  return roles;
}

async function teamAdminCapabilities({ member, db = prisma }) {
  const keys = [
    "workspace.view_team",
    "workspace.manage_members",
    "workspace.invite",
    "workspace.edit_roles",
    "workspace.view_audit",
  ];
  const entries = await Promise.all(keys.map(async (key) => [key, await canUsePermission({ member, key, db })]));
  return Object.fromEntries(entries);
}

async function getTeamAdministrationState({ agencyId, viewerMember, includeAudit = true, auditLimit = 40, db = prisma }) {
  const members = await db.agencyMember.findMany({
    where: { agencyId, deletedAt: null },
    include: {
      user: { select: { id: true, email: true, name: true, avatarUrl: true, lastLoginAt: true } },
      teamFunctions: { select: { functionKey: true } },
    },
    orderBy: [{ deactivatedAt: "asc" }, { createdAt: "asc" }],
    take: 10000,
  });
  const [rolesRaw, creators, invitations, capabilities, viewerPermissions] = await Promise.all([
    listRoles({ agencyId, members, db }),
    db.creatorAccount.findMany({
      where: {
        agencyId,
        deletedAt: null,
        ...(() => {
          const scope = normalizeAssignedCreators(viewerMember.assignedCreators);
          if (isOwner(viewerMember) || scope.mode === "all") return {};
          return { id: { in: scope.creatorIds } };
        })(),
      },
      select: { id: true, displayName: true, username: true, avatarUrl: true, status: true },
      orderBy: { displayName: "asc" },
      take: 10000,
    }),
    db.agencyInvitation.findMany({
      where: { agencyId },
      include: { invitedBy: { select: { id: true, email: true, name: true } } },
      orderBy: { createdAt: "desc" },
      take: 500,
    }),
    teamAdminCapabilities({ member: viewerMember, db }),
    resolveEffectivePermissions({ member: viewerMember, db }),
  ]);
  const roles = rolesRaw.map((role) => ({
    ...role,
    assignable: role.key !== "owner" && (isOwner(viewerMember) || !DELEGATED_PERMISSION_KEYS.some((permissionKey) =>
      role.permissions?.[permissionKey] === true && viewerPermissions?.[permissionKey] !== true
    )),
  }));

  let auditRows = [];
  if (includeAudit && capabilities["workspace.view_audit"] === true) {
    auditRows = await db.auditLog.findMany({
      where: { agencyId, action: { startsWith: "team." } },
      include: { actor: { select: { id: true, email: true, name: true, avatarUrl: true } } },
      orderBy: { createdAt: "desc" },
      take: Math.max(1, Math.min(200, Number(auditLimit) || 40)),
    });
  }

  const assignableRoleKeys = new Set(roles.filter((role) => role.assignable).map((role) => role.key));
  const viewerCreatorAccess = isOwner(viewerMember) ? { mode: "all", creatorIds: [] } : normalizeAssignedCreators(viewerMember.assignedCreators);

  return {
    ok: true,
    agencyId,
    meMemberId: viewerMember.id,
    viewerCreatorAccess,
    capabilities,
    members: members.map((member) => ({
      ...memberToClient(member),
      manageableByViewer: canActorManageMember({ actorMember: viewerMember, targetMember: member }),
    })),
    roles,
    creators: creators.map(creatorToClient),
    invitations: invitations.map((invitation) => {
      const client = invitationToClient(invitation);
      const scopeManageable = canActorManageCreatorScope({ actorMember: viewerMember, assignedCreators: invitation.assignedCreators ?? [] });
      return {
        ...client,
        reissuableByViewer: client.roleKey !== "owner" && scopeManageable && assignableRoleKeys.has(client.roleKey),
        revocableByViewer: scopeManageable,
      };
    }),
    permissionZones: publicPermissionZones(),
    functionKeys: [...TEAM_FUNCTION_KEYS],
    audit: auditRows.map((row) => ({
      id: row.id,
      action: row.action,
      targetType: row.targetType,
      targetId: row.targetId,
      metadata: row.metadata || {},
      createdAt: row.createdAt,
      actor: row.actor ? { id: row.actor.id, name: row.actor.name || row.actor.email || "member", email: row.actor.email, avatarUrl: row.actor.avatarUrl || null } : null,
    })),
  };
}

async function assertOwnerSafety({ agencyId, targetMember, nextRoleKey = null, removing = false, db = prisma }) {
  const currentlyOwner = isOwner(targetMember);
  if (!currentlyOwner && nextRoleKey === "owner") throw Object.assign(new Error("Use ownership transfer to replace the current OWNER"), { code: "OWNERSHIP_TRANSFER_REQUIRED", status: 409 });
  const remainsOwner = !removing && (nextRoleKey === null || String(nextRoleKey).toLowerCase() === "owner");
  if (!currentlyOwner || remainsOwner) return;
  return assertOperationalOwnerRemovalSafety({ db, agencyId, memberId: targetMember.id });
}



function normalizedEpoch(value, fallback = 1) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function publishMemberAccessEpoch({ agencyId, member, sourceDeviceId = null, requestId = null }) {
  if (!member?.id) return;
  const context = currentCommitContext();
  if (context) {
    const hint = { id: member.id, userId: member.userId || member.user?.id || null, accessEpoch: member.accessEpoch };
    deferCommitHint(context, `team-member:${agencyId}:${member.id}`, () => publishMemberAccessEpoch({ agencyId, member: hint, sourceDeviceId, requestId }));
    return;
  }
  try {
    publishDesktopControlEvent({
      type: "ACCESS_EPOCH_CHANGED",
      agencyId,
      accessEpoch: normalizedEpoch(member.accessEpoch),
      targetUserId: member.userId || member.user?.id || null,
      targetMemberId: member.id,
      sourceDeviceId,
      requestId,
    });
  } catch (error) {
    console.error("[team/control-access-epoch] failed:", error);
  }
}

function liveRoleMemberWhere({ agencyId, roleKey }) {
  const key = String(roleKey || "").trim().toLowerCase();
  const legacyRoles = key === "manager"
    ? ["ADMIN", "MANAGER"]
    : key === "chatter"
      ? ["OPERATOR"]
      : [];
  const roleMatchers = [{ roleKey: key }];
  if (legacyRoles.length) roleMatchers.push({ roleKey: null, role: { in: legacyRoles } });
  return {
    agencyId,
    deletedAt: null,
    deactivatedAt: null,
    OR: roleMatchers,
  };
}

function roleNotFoundError() {
  const error = new Error("Custom role not found");
  error.code = "ROLE_NOT_FOUND";
  error.status = 404;
  return error;
}

async function lockTeamRoleLifecycle({ tx, agencyId, roleKey, mode = "share", agencyAlreadyLocked = false }) {
  // Role lifecycle is role-local, not an Agency-row mutex. Standalone callers join
  // the shared Agency lifecycle barrier here. Team-control-plane callers already own
  // Agency -> topology and pass agencyAlreadyLocked=true, so Role is the next real
  // lock edge rather than a redundant topology -> Agency reacquisition.
  const key = String(roleKey || "").trim().toLowerCase();
  const write = mode === "update";
  let agencyBarrier = null;
  if (!agencyAlreadyLocked) {
    agencyBarrier = await lockAgencyLifecycleBarrier({ db: tx, agencyId, mode: "shared" });
    if (!agencyBarrier.row) {
      const error = new Error("Agency not found");
      error.code = "AGENCY_NOT_FOUND";
      error.status = 404;
      throw error;
    }
    if (agencyBarrier.row.deletedAt) {
      const error = new Error("Agency was deleted");
      error.code = "AGENCY_DELETED";
      error.status = 409;
      throw error;
    }
  }
  if (typeof tx?.$executeRawUnsafe === "function") {
    await lockDbAdvisoryXact({
      db: tx,
      key: `team-role-lifecycle:${String(agencyId)}:${key || "__missing__"}`,
      mode: write ? "exclusive" : "shared",
    });
  }

  if (!key || PRESET_ROLE_SET.has(key)) return { agencyId: String(agencyId), roleKey: key, preset: true };

  const rowLock = write ? "FOR UPDATE" : "FOR SHARE";
  if (typeof tx?.$queryRawUnsafe === "function") {
    const rows = await tx.$queryRawUnsafe(
      `SELECT "id" FROM "AgencyCustomRole" WHERE "agencyId" = $1 AND "key" = $2 ${rowLock}`,
      String(agencyId),
      key,
    );
    if (!Array.isArray(rows) || !rows.length) throw roleNotFoundError();
    return rows[0];
  }
  const row = await tx?.agencyCustomRole?.findUnique?.({ where: { agencyId_key: { agencyId, key } } });
  if (!row) throw roleNotFoundError();
  return row;
}

async function lockTeamRoleLifecycles({ tx, agencyId, roleKeys = [], mode = "share", agencyAlreadyLocked = false }) {
  const keys = Array.from(new Set((Array.isArray(roleKeys) ? roleKeys : [roleKeys])
    .map((value) => String(value || "").trim().toLowerCase())
    .filter(Boolean))).sort();
  const rows = [];
  for (const roleKey of keys) rows.push(await lockTeamRoleLifecycle({ tx, agencyId, roleKey, mode, agencyAlreadyLocked }));
  return rows;
}

async function bumpLiveRoleMemberAccessEpochs({ tx, agencyId, roleKey }) {
  // Role permissions/access are part of the effective authorization fact.
  // Mutate every affected member row in the SAME transaction as the role
  // definition so commit-time authorities that lock AgencyMember serialize
  // against role revocation instead of accepting a stale role snapshot.
  const where = liveRoleMemberWhere({ agencyId, roleKey });
  await tx.agencyMember.updateMany({
    where,
    data: { accessEpoch: { increment: 1 } },
  });
  return tx.agencyMember.findMany({
    where,
    select: { id: true, userId: true, accessEpoch: true },
  });
}

function publishRoleMemberAccessEpochs({ agencyId, roleKey, members, sourceDeviceId = null }) {
  const context = currentCommitContext();
  if (context) {
    // One hint slot per role, not per member. A large team must not exhaust the
    // kernel hint budget merely because its role affects more than 1024 members.
    deferCommitHint(context, `team-role:${agencyId}:${roleKey}`, () => publishRoleMemberAccessEpochs({ agencyId, roleKey, members, sourceDeviceId }));
    return;
  }
  for (const member of Array.isArray(members) ? members : []) {
    publishMemberAccessEpoch({ agencyId, member, sourceDeviceId });
  }
}

function assertMemberEditRevision(target, expectedRevision) {
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 1)
    throw Object.assign(new Error("Update NOD and reopen this member before editing"), { code: "TEAM_WRITER_UPDATE_REQUIRED", status: 426 });
  if (Number(target.editRevision || 1) !== expectedRevision)
    throw Object.assign(new Error("Member changed since this form was opened. Reload and review your changes."),
      { code: "MEMBER_EDIT_CONFLICT", status: 409, details: { expectedRevision, currentRevision: Number(target.editRevision || 1) } });
}
function creatorScopesEqual(a, b) {
  // An explicit empty assignment resolves a legacy NULL. PostgreSQL advances
  // the epoch for this write, so publish the same change to Desktop.
  if ((a == null) !== (b == null)) return false;
  const left = normalizeAssignedCreators(a), right = normalizeAssignedCreators(b);
  return left.mode === right.mode && (left.mode === "all" || JSON.stringify([...left.creatorIds].sort()) === JSON.stringify([...right.creatorIds].sort()));
}

async function updateMemberSettings({ agencyId, memberId, patch, actorMember, actorUserId: actorId, actorDeviceId = null, actorProof = null, db = prisma }) {
  const target = await db.agencyMember.findFirst({
    where: { id: memberId, agencyId, deletedAt: null },
    include: { user: true, teamFunctions: { select: { functionKey: true } } },
  });
  if (!target) {
    const error = new Error("Member not found in this agency");
    error.code = "MEMBER_NOT_FOUND";
    error.status = 404;
    throw error;
  }

  assertActorCanManageMember({ actorMember, targetMember: target });

  const nextRoleKey = patch.roleKey === undefined ? memberRoleKey(target) : await ensureRoleExists({ agencyId, roleKey: patch.roleKey, db });
  if ((nextRoleKey === "owner" || isOwner(target)) && !isOwner(actorMember)) {
    const error = new Error("Only OWNER can promote or demote an OWNER");
    error.code = "OWNER_ROLE_CHANGE_REQUIRED";
    error.status = 403;
    throw error;
  }
  await assertActorCanAssignRole({ agencyId, actorMember, roleKey: nextRoleKey, db });
  await assertOwnerSafety({ agencyId, targetMember: target, nextRoleKey, db });

  let creatorScope = null;
  if (nextRoleKey === "owner") {
    creatorScope = { ok: true, value: "all", normalized: { mode: "all", creatorIds: [] } };
  } else if (patch.assignedCreators !== undefined) {
    creatorScope = await validateAssignedCreators({ agencyId, assignedCreators: patch.assignedCreators, db });
    if (!creatorScope.ok) {
      const error = new Error(`Unknown creator scope: ${creatorScope.unknownCreatorIds.join(", ")}`);
      error.code = creatorScope.code;
      error.status = 400;
      error.details = { unknownCreatorIds: creatorScope.unknownCreatorIds };
      throw error;
    }
  }

  assertActorCanGrantCreatorScope({
    actorMember,
    targetMember: target,
    assignedCreators: creatorScope ? creatorScope.value : target.assignedCreators,
  });

  const nextFunctions = patch.functions === undefined ? null : cleanFunctions(patch.functions);
  const before = memberToClient(target);
  let authorityChanged = false;

  const updated = await serializableTeamTransaction(db, async (tx) => {
    // Every writer of AgencyMember current-authority state joins one narrow
    // Agency control-plane fence. This removes Member<->Member, Role<->Member
    // and Creator<->Member lock cycles without serializing ordinary chats,
    // Customs, Telegram business work, or read-only management checks.
    await lockTeamControlPlaneTopology({ tx, agencyId });

    const liveTarget = await tx.agencyMember.findFirst({ where: { id: target.id, agencyId, deletedAt: null } });
    if (!liveTarget) { const error = new Error("Member not found in this agency"); error.code = "MEMBER_NOT_FOUND"; error.status = 404; throw error; }
    assertMemberEditRevision(liveTarget, patch.expectedRevision);

    const liveNextRoleKey = patch.roleKey === undefined ? memberRoleKey(liveTarget) : nextRoleKey;
    if (patch.roleKey !== undefined) {
      // Role assignment must fence both the role being left and the role being
      // entered. Deterministic role-key ordering makes X->Y and Y->X safe.
      await lockTeamRoleLifecycles({
        tx,
        agencyId,
        roleKeys: [memberRoleKey(liveTarget), liveNextRoleKey],
        mode: "share",
        agencyAlreadyLocked: true,
      });
    }

    let committedCreatorScope = null;
    if (liveNextRoleKey === "owner") {
      committedCreatorScope = { ok: true, value: "all", normalized: { mode: "all", creatorIds: [] } };
    } else if (patch.assignedCreators !== undefined) {
      committedCreatorScope = await validateAssignedCreators({ agencyId, assignedCreators: patch.assignedCreators, db: tx });
      if (!committedCreatorScope.ok) {
        const error = new Error(`Creator scope changed while this request was in flight: ${committedCreatorScope.unknownCreatorIds.join(", ")}`);
        error.code = "MANAGEMENT_CREATOR_RETIRED";
        error.status = 409;
        error.details = { unknownCreatorIds: committedCreatorScope.unknownCreatorIds };
        throw error;
      }
    }

    const creatorCommitIds = committedCreatorScope?.normalized?.mode === "scoped" ? committedCreatorScope.normalized.creatorIds : [];
    const admission = await assertManagementCommitAuthority({
      tx,
      agencyId,
      actorMember,
      permissionKey: "workspace.manage_members",
      creatorIds: creatorCommitIds,
      agencyAlreadyLocked: true,
    });
    const liveActor = requireLiveTeamActor(admission.member);

    assertActorCanManageMember({ actorMember: liveActor, targetMember: liveTarget });
    if ((liveNextRoleKey === "owner" || isOwner(liveTarget)) && !isOwner(liveActor)) {
      const error = new Error("Only OWNER can promote or demote an OWNER");
      error.code = "OWNER_ROLE_CHANGE_REQUIRED";
      error.status = 403;
      throw error;
    }
    await assertActorCanAssignRole({ agencyId, actorMember: liveActor, roleKey: liveNextRoleKey, db: tx });
    await assertOwnerSafety({ agencyId, targetMember: liveTarget, nextRoleKey: liveNextRoleKey, db: tx });
    assertActorCanGrantCreatorScope({
      actorMember: liveActor,
      targetMember: liveTarget,
      assignedCreators: committedCreatorScope ? committedCreatorScope.value : liveTarget.assignedCreators,
    });

    const liveOwnerDemoted = isOwner(liveTarget) && liveNextRoleKey !== "owner";
    if (liveOwnerDemoted) {
      await requireOwnerPossessionForCryptoDestructiveTeamMutation({
        tx, agencyId, actorUserId: actorId, liveActor, actorDeviceId, actorProof,
      });
    }

    const priorFunctions = nextFunctions === null ? [] : await tx.teamMemberFunction.findMany({ where: { agencyId, memberId: target.id }, select: { functionKey: true } });
    const functionsChanged = nextFunctions !== null && JSON.stringify([...nextFunctions].sort()) !== JSON.stringify(priorFunctions.map(x => x.functionKey).sort());
    authorityChanged = liveNextRoleKey !== memberRoleKey(liveTarget) || Boolean(committedCreatorScope && !creatorScopesEqual(committedCreatorScope.value, liveTarget.assignedCreators));
    const nameChanged = patch.displayName !== undefined && (patch.displayName || null) !== (liveTarget.displayName || null);
    const row = await tx.agencyMember.update({
      where: { id: liveTarget.id },
      data: {
        ...(patch.displayName !== undefined ? { displayName: patch.displayName || null } : {}),
        ...(patch.roleKey !== undefined ? { roleKey: liveNextRoleKey, role: roleKeyToLegacy(liveNextRoleKey) } : {}),
        ...(committedCreatorScope ? { assignedCreators: committedCreatorScope.value } : {}),
        ...(authorityChanged ? { accessEpoch: { increment: 1 } } : {}),
        ...((authorityChanged || nameChanged || functionsChanged) ? { editRevision: { increment: 1 } } : {}),
      },
    });
    if (liveOwnerDemoted) {
      await revokeOwnerRootAccessForMember({ db: tx, agencyId, userId: liveTarget.userId, revokedAt: new Date() });
    }
    if (functionsChanged) {
      await tx.teamMemberFunction.deleteMany({ where: { agencyId, memberId: target.id } });
      if (nextFunctions.length) {
        await tx.teamMemberFunction.createMany({
          data: nextFunctions.map((functionKey) => ({ agencyId, memberId: target.id, functionKey })),
          skipDuplicates: true,
        });
      }
    }
    return tx.agencyMember.findUnique({
      where: { id: row.id },
      include: {
        user: { select: { id: true, email: true, name: true, avatarUrl: true, lastLoginAt: true } },
        teamFunctions: { select: { functionKey: true } },
      },
    });
  });

  const after = memberToClient(updated);
  if (authorityChanged) {
    // One durable Member.accessEpoch change is the correctness fact. Control
    // delivery is only a wakeup; do not amplify a broad revoke into one event
    // per Creator. Desktop recomputes the authoritative catalog from generations.
    publishMemberAccessEpoch({ agencyId, member: updated, sourceDeviceId: actorDeviceId });
  }
  await audit({
    agencyId,
    actorUserId: actorId,
    action: "team.member.updated",
    targetType: "agency_member",
    targetId: target.id,
    metadata: {
      actorMemberId: actorMember?.id || null,
      before: { roleKey: before.roleKey, functions: before.functions, creatorAccess: before.creatorAccess, displayName: before.name },
      after: { roleKey: after.roleKey, functions: after.functions, creatorAccess: after.creatorAccess, displayName: after.name },
    },
    db,
  });
  return after;
}

async function setMemberStatus({ agencyId, memberId, status, expectedRevision, actorMember, actorUserId: actorId, actorDeviceId = null, actorProof = null, db = prisma }) {
  const target = await db.agencyMember.findFirst({ where: { id: memberId, agencyId, deletedAt: null } });
  if (!target) {
    const error = new Error("Member not found");
    error.code = "MEMBER_NOT_FOUND";
    error.status = 404;
    throw error;
  }
  assertActorCanManageMember({ actorMember, targetMember: target });
  if (target.id === actorMember?.id && status === "deactivated") {
    const error = new Error("You cannot deactivate your own active membership");
    error.code = "CANNOT_DEACTIVATE_SELF";
    error.status = 409;
    throw error;
  }
  if (status === "deactivated") await assertOwnerSafety({ agencyId, targetMember: target, nextRoleKey: null, removing: true, db });

  let deactivatedAt = null;
  const statusMutation = await serializableTeamTransaction(db, async (tx) => {
    await lockTeamControlPlaneTopology({ tx, agencyId });
    const liveTarget = await tx.agencyMember.findFirst({ where: { id: target.id, agencyId, deletedAt: null } });
    if (!liveTarget) { const error = new Error("Member not found"); error.code = "MEMBER_NOT_FOUND"; error.status = 404; throw error; }
    assertMemberEditRevision(liveTarget, expectedRevision);

    if (status !== "deactivated") {
      // Reactivation makes this membership live for role-derived authorization.
      // Fence the assigned role before any User/Member row locks so a concurrent
      // role revoke cannot hold Role -> wait Member while we hold Member -> Role.
      await lockTeamRoleLifecycle({ tx, agencyId, roleKey: memberRoleKey(liveTarget), mode: "share", agencyAlreadyLocked: true });
    }

    const admission = await assertManagementCommitAuthority({
      tx, agencyId, actorMember, permissionKey: "workspace.manage_members", agencyAlreadyLocked: true,
    });
    const liveActor = requireLiveTeamActor(admission.member);
    assertActorCanManageMember({ actorMember: liveActor, targetMember: liveTarget });
    if (liveTarget.id === liveActor.id && status === "deactivated") { const error = new Error("You cannot deactivate your own active membership"); error.code = "CANNOT_DEACTIVATE_SELF"; error.status = 409; throw error; }
    if (status === "deactivated") await assertOwnerSafety({ agencyId, targetMember: liveTarget, nextRoleKey: null, removing: true, db: tx });
    if (status === "deactivated" && isOwner(liveTarget)) {
      await requireOwnerPossessionForCryptoDestructiveTeamMutation({
        tx, agencyId, actorUserId: actorId, liveActor, actorDeviceId, actorProof,
      });
    }
    if (Boolean(liveTarget.deactivatedAt) === (status === "deactivated")) { deactivatedAt = liveTarget.deactivatedAt; return liveTarget; }
    deactivatedAt = status === "deactivated" ? await dbAuthorityNow({ db: tx, fallbackNow: new Date() }) : null;
    const updatedMember = await tx.agencyMember.update({ where: { id: liveTarget.id }, data: { deactivatedAt, accessEpoch: { increment: 1 }, editRevision: { increment: 1 } } });
    if (status === "deactivated") {
      await revokeOwnerRootAccessForMember({ db: tx, agencyId, userId: liveTarget.userId, revokedAt: deactivatedAt });
      await tx.refreshSession.updateMany({
        where: { userId: liveTarget.userId, agencyId, revokedAt: null, expiresAt: { gt: deactivatedAt } },
        data: { revokedAt: deactivatedAt },
      });
    }
    return updatedMember || { ...liveTarget, deactivatedAt, accessEpoch: normalizedEpoch(liveTarget.accessEpoch) + 1 };
  });
  if (statusMutation.accessEpoch !== target.accessEpoch) publishMemberAccessEpoch({ agencyId, member: statusMutation || { ...target, accessEpoch: normalizedEpoch(target.accessEpoch) + 1 }, sourceDeviceId: actorDeviceId });
  await audit({
    agencyId,
    actorUserId: actorId,
    action: status === "deactivated" ? "team.member.deactivated" : "team.member.reactivated",
    targetType: "agency_member",
    targetId: target.id,
    metadata: { actorMemberId: actorMember?.id || null, roleKey: memberRoleKey(target) },
    db,
  });
  return { id: target.id, status, deactivatedAt };
}

async function removeMember({ agencyId, memberId, expectedRevision, actorMember = null, actorUserId: actorId = null, actorDeviceId = null, actorProof = null, platformAdmin = false, expectedAccessEpoch = null, publishEvents = true, db = prisma }) {
  const target = await db.agencyMember.findFirst({ where: { id: memberId, agencyId, deletedAt: null } });
  if (!target) {
    const error = new Error("Member not found");
    error.code = "MEMBER_NOT_FOUND";
    error.status = 404;
    throw error;
  }
  if (!platformAdmin) {
    assertActorCanManageMember({ actorMember, targetMember: target });
    if (target.id === actorMember?.id) {
      const error = new Error("You cannot remove your own membership");
      error.code = "CANNOT_REMOVE_SELF";
      error.status = 409;
      throw error;
    }
    await assertOwnerSafety({ agencyId, targetMember: target, nextRoleKey: null, removing: true, db });
  }

  let deletedAt = null;
  const removalMutation = await serializableTeamTransaction(db, async (tx) => {
    await lockTeamControlPlaneTopology({ tx, agencyId });

    let liveActor = null;
    if (!platformAdmin) {
      const admission = await assertManagementCommitAuthority({
        tx, agencyId, actorMember, permissionKey: "workspace.manage_members", agencyAlreadyLocked: true,
      });
      liveActor = requireLiveTeamActor(admission.member);
    }

    const liveTarget = await tx.agencyMember.findFirst({ where: { id: target.id, agencyId, deletedAt: null } });
    if (!liveTarget) { const error = new Error("Member not found"); error.code = "MEMBER_NOT_FOUND"; error.status = 404; throw error; }
    if (!platformAdmin) {
      assertActorCanManageMember({ actorMember: liveActor, targetMember: liveTarget });
      if (liveTarget.id === liveActor.id) { const error = new Error("You cannot remove your own membership"); error.code = "CANNOT_REMOVE_SELF"; error.status = 409; throw error; }
    }

    if (!platformAdmin) assertMemberEditRevision(liveTarget, expectedRevision);

    if (expectedAccessEpoch !== null && liveTarget.accessEpoch !== expectedAccessEpoch) throw Object.assign(new Error("Member access changed; reload"), {code:"MEMBER_REVISION_CONFLICT",status:409});

    // The Team control-plane fence now serializes every owner/member lifecycle
    // mutation, so a second owner-safety advisory root would only introduce a
    // competing lock order. Evaluate the invariant under this single topology.
    await assertOwnerSafety({ agencyId, targetMember: liveTarget, nextRoleKey: null, removing: true, db: tx });
    if (isOwner(liveTarget) && !platformAdmin) {
      await requireOwnerPossessionForCryptoDestructiveTeamMutation({ tx, agencyId, actorUserId: actorId, liveActor, actorDeviceId, actorProof });
    }
    deletedAt = await dbAuthorityNow({ db: tx, fallbackNow: new Date() });
    const updatedMember = await tx.agencyMember.update({ where: { id: liveTarget.id }, data: { deletedAt, deactivatedAt: deletedAt, accessEpoch: { increment: 1 }, editRevision: { increment: 1 } } });
    await revokeOwnerRootAccessForMember({ db: tx, agencyId, userId: liveTarget.userId, revokedAt: deletedAt });
    await tx.refreshSession.updateMany({ where: { userId: liveTarget.userId, agencyId, revokedAt: null, expiresAt: { gt: deletedAt } }, data: { revokedAt: deletedAt } });
    return updatedMember || { ...liveTarget, deletedAt, deactivatedAt: deletedAt, accessEpoch: normalizedEpoch(liveTarget.accessEpoch) + 1 };
  });

  if (publishEvents) publishMemberAccessEpoch({ agencyId, member: removalMutation || { ...target, accessEpoch: normalizedEpoch(target.accessEpoch) + 1 }, sourceDeviceId: actorDeviceId });
  await audit({
    agencyId,
    actorUserId: platformAdmin ? null : actorId,
    action: platformAdmin ? "team.member.removed_by_platform_admin" : "team.member.removed",
    targetType: "agency_member",
    targetId: target.id,
    metadata: { actorMemberId: platformAdmin ? null : actorMember?.id || null, roleKey: memberRoleKey(target), historicalAttributionPreserved: true, platformAdmin: Boolean(platformAdmin) },
    db,
  });
  return { id: target.id, deletedAt, accessEpoch: removalMutation?.accessEpoch || null };
}


async function updateMemberAccessByPlatformAdmin({
  agencyId,
  memberId,
  legacyRole = undefined,
  roleKey = undefined,
  permissions = undefined,
  actorDeviceId = null,
  expectedAccessEpoch = null,
  publishEvents = true,
  db = prisma,
} = {}) {
  const mutation = await serializableTeamTransaction(db, async (tx) => {
    await lockTeamControlPlaneTopology({ tx, agencyId });

    const before = await tx.agencyMember.findFirst({ where: { id: memberId, agencyId, deletedAt: null } });
    if (!before) {
      const error = new Error("Member not found");
      error.code = "MEMBER_NOT_FOUND";
      error.status = 404;
      throw error;
    }
    if (expectedAccessEpoch !== null && before.accessEpoch !== expectedAccessEpoch) throw Object.assign(new Error("Member access changed; reload"), {code:"MEMBER_REVISION_CONFLICT",status:409});
    const nextRoleKey = roleKey === undefined ? memberRoleKey(before) : String(roleKey || "").trim().toLowerCase();
    if (roleKey !== undefined) {
      // Platform-admin role writes obey the same Role -> Member suffix as normal
      // Team mutations. The Agency topology fence already owns owner-safety.
      await lockTeamRoleLifecycle({ tx, agencyId, roleKey: nextRoleKey, mode: "share", agencyAlreadyLocked: true });
      await assertOwnerSafety({ agencyId, targetMember: before, nextRoleKey, removing: false, db: tx });
    }
    if (typeof tx?.$queryRawUnsafe === "function") {
      await tx.$queryRawUnsafe(`SELECT "id" FROM "AgencyMember" WHERE "id"=$1 AND "agencyId"=$2 FOR UPDATE`, String(memberId), String(agencyId));
    }
    const ownerDemoted = isOwner(before) && nextRoleKey !== "owner";
    const data = { accessEpoch: { increment: 1 } };
    if (legacyRole !== undefined && (legacyRole === "OWNER") !== (nextRoleKey === "owner")) throw Object.assign(new Error("OWNER representations must agree"), {code:"OWNERSHIP_INVARIANT_CONFLICT",status:409});
    if (legacyRole !== undefined) data.role = legacyRole;
    if (roleKey !== undefined) data.roleKey = nextRoleKey;
    if (permissions !== undefined) data.permissions = permissions;
    const updated = await tx.agencyMember.update({ where: { id: before.id }, data });
    if (ownerDemoted) {
      await revokeOwnerRootAccessForMember({ db: tx, agencyId, userId: before.userId, revokedAt: new Date() });
    }
    return { before, updated };
  });
  if (publishEvents) publishMemberAccessEpoch({ agencyId, member: mutation.updated, sourceDeviceId: actorDeviceId });
  return mutation;
}

async function materializeInvitationMemberWithinTransaction({
  tx,
  agencyId,
  userId,
  roleKey,
  displayName = null,
  initials = null,
  tone = "amber",
  commission = null,
  assignedCreators = [],
  permissions = undefined,
} = {}) {
  if (!tx || !agencyId || !userId || !roleKey) {
    const error = new Error("Invitation membership lifecycle context is required");
    error.code = "INVITATION_MEMBER_LIFECYCLE_CONTEXT_REQUIRED";
    error.status = 500;
    throw error;
  }

  if (String(roleKey).trim().toLowerCase() === "owner") throw Object.assign(new Error("Ownership cannot be granted by invitation"), { code: "INVITE_OWNER_FORBIDDEN", status: 409 });

  // Caller must already hold the Team control-plane topology fence, the assigned
  // Role lifecycle lock, and every explicit Creator scope row in canonical order.
  // From there the materializer acquires User -> AgencyMember, so the DB scope
  // trigger is only a safety-net re-lock of already-held Creator SHARE rows rather
  // than the first Member -> Creator edge in the transaction.
  if (typeof tx.$queryRawUnsafe === "function") {
    const users = await tx.$queryRawUnsafe(
      `SELECT "id" FROM "User" WHERE "id"=$1 AND "disabledAt" IS NULL FOR SHARE`,
      String(userId),
    );
    if (!Array.isArray(users) || users.length !== 1) {
      const error = new Error("User is disabled or no longer exists");
      error.code = "USER_DISABLED";
      error.status = 403;
      throw error;
    }
    await tx.$queryRawUnsafe(
      `SELECT "id" FROM "AgencyMember" WHERE "agencyId"=$1 AND "userId"=$2 FOR UPDATE`,
      String(agencyId),
      String(userId),
    );
  } else if (tx.user?.findUnique) {
    const user = await tx.user.findUnique({ where: { id: userId }, select: { id: true, disabledAt: true } });
    if (!user || user.disabledAt) {
      const error = new Error("User is disabled or no longer exists");
      error.code = "USER_DISABLED";
      error.status = 403;
      throw error;
    }
  }

  const existing = await tx.agencyMember.findUnique({ where: { agencyId_userId: { agencyId, userId } } });
  if (existing && !existing.deletedAt) {
    const error = new Error(existing.deactivatedAt
      ? "Your membership is deactivated. A manager must reactivate it before you can sign in."
      : "You are already a member of this agency");
    error.status = 409;
    error.code = existing.deactivatedAt ? "MEMBER_DEACTIVATED" : "ALREADY_MEMBER";
    error.details = { memberId: existing.id };
    throw error;
  }

  if (existing?.deletedAt) {
    const member = await tx.agencyMember.update({
      where: { id: existing.id },
      data: {
        deletedAt: null,
        deactivatedAt: null,
        roleKey,
        role: roleKeyToLegacy(roleKey),
        displayName: displayName || existing.displayName || null,
        assignedCreators,
        accessEpoch: { increment: 1 },
        commission: commission ?? existing.commission ?? { kind: "none" },
        lastSeenLabel: "just rejoined",
        ...(permissions !== undefined ? { permissions } : {}),
      },
    });
    return { member, restored: true };
  }

  const member = await tx.agencyMember.create({
    data: {
      agencyId,
      userId,
      role: roleKeyToLegacy(roleKey),
      roleKey,
      displayName: displayName || null,
      initials: String(initials || displayName || "??").trim().slice(0, 2).toUpperCase(),
      tone,
      commission: commission || { kind: "none" },
      assignedCreators,
      lastSeenLabel: "just joined",
      ...(permissions !== undefined ? { permissions } : {}),
    },
  });
  return { member, restored: false };
}

function invitationUrl(rawToken) {
  const baseUrl = String(process.env.PUBLIC_BASE_URL || "").replace(/\/+$/, "");
  return baseUrl ? `${baseUrl}/invite/${rawToken}` : `/invite/${rawToken}`;
}

async function createInvitation({ agencyId, input, actorMember, actorUserId: actorId, invitationToken = null, db = prisma }) {
  const roleKey = await ensureRoleExists({ agencyId, roleKey: input.roleKey, db });
  if (roleKey === "owner") {
    const error = new Error("Cannot invite as owner. Transfer ownership after the member joins.");
    error.code = "CANNOT_INVITE_OWNER";
    error.status = 409;
    throw error;
  }
  await assertActorCanAssignRole({ agencyId, actorMember, roleKey, db });
  const creatorScope = await validateAssignedCreators({ agencyId, assignedCreators: input.assignedCreators ?? { mode: "scoped", creatorIds: [] }, db });
  if (!creatorScope.ok) {
    const error = new Error(`Unknown creator scope: ${creatorScope.unknownCreatorIds.join(", ")}`);
    error.code = creatorScope.code;
    error.status = 400;
    throw error;
  }
  assertActorCanGrantCreatorScope({ actorMember, assignedCreators: creatorScope.value });
  const functions = cleanFunctions(input.functions);
  const rawToken = invitationToken || newToken(24);
  const expiresInDays = Math.max(1, Math.min(60, Number(input.expiresInDays) || 14));
  const expiresAt = new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000);
  const createWithRoleFence = async (tx) => {
    await lockTeamRoleLifecycle({ tx, agencyId, roleKey, mode: "share" });
    const commit = await assertManagementCommitAuthority({
      tx, agencyId, actorMember, permissionKey: "workspace.invite",
      creatorIds: creatorScope.normalized?.mode === "scoped" ? creatorScope.normalized.creatorIds : [],
      agencyAlreadyLocked: true,
    });
    await assertActorCanAssignRole({ agencyId, actorMember: commit.member, roleKey, db: tx });
    assertActorCanGrantCreatorScope({ actorMember: commit.member, assignedCreators: creatorScope.value });
    const liveCreatorScope = await validateAssignedCreators({ agencyId, assignedCreators: creatorScope.value, db: tx });
    if (!liveCreatorScope.ok) {
      const error = new Error(`Unknown creator scope: ${liveCreatorScope.unknownCreatorIds.join(", ")}`);
      error.code = liveCreatorScope.code;
      error.status = 409;
      error.details = { unknownCreatorIds: liveCreatorScope.unknownCreatorIds };
      throw error;
    }
    return tx.agencyInvitation.create({
      data: {
        agencyId,
        tokenHash: sha256(rawToken),
        email: input.email || null,
        roleKey,
        displayName: input.displayName || null,
        assignedCreators: liveCreatorScope.value,
        functions,
        commission: input.commission || null,
        invitedByUserId: actorId,
        expiresAt,
      },
      include: { invitedBy: { select: { id: true, email: true, name: true } } },
    });
  };
  const created = await serializableTeamTransaction(db, createWithRoleFence);
  await audit({
    agencyId,
    actorUserId: actorId,
    action: "team.invitation.created",
    targetType: "agency_invitation",
    targetId: created.id,
    metadata: { actorMemberId: actorMember?.id || null, email: created.email, roleKey, functions, creatorAccess: normalizeAssignedCreators(created.assignedCreators), expiresAt },
    db,
  });
  return { invitation: invitationToClient(created), url: invitationUrl(rawToken), token: rawToken };
}

async function reissueInvitation({ agencyId, invitationId, expiresInDays = 14, actorMember, actorUserId: actorId, invitationToken = null, db = prisma }) {
  const inv = await db.agencyInvitation.findFirst({ where: { id: invitationId, agencyId } });
  if (!inv) {
    const error = new Error("Invitation not found");
    error.code = "INVITE_NOT_FOUND";
    error.status = 404;
    throw error;
  }
  if (inv.claimedAt) {
    const error = new Error("Claimed invitations cannot be reissued");
    error.code = "INVITE_CLAIMED";
    error.status = 409;
    throw error;
  }
  if (String(inv.roleKey || "").trim().toLowerCase() === "owner") {
    const error = new Error("Owner invitations are not allowed. Promote an active member instead.");
    error.code = "CANNOT_INVITE_OWNER";
    error.status = 409;
    throw error;
  }
  await assertActorCanAssignRole({ agencyId, actorMember, roleKey: inv.roleKey, db });
  assertActorCanGrantCreatorScope({ actorMember, assignedCreators: inv.assignedCreators });
  const rawToken = invitationToken || newToken(24);
  const days = Math.max(1, Math.min(60, Number(expiresInDays) || 14));
  const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
  const reissueWithRoleFence = async (tx) => {
    await lockTeamRoleLifecycle({ tx, agencyId, roleKey: inv.roleKey, mode: "share" });
    const commit = await assertManagementCommitAuthority({
      tx, agencyId, actorMember, permissionKey: "workspace.invite",
      creatorIds: normalizeAssignedCreators(inv.assignedCreators).mode === "scoped" ? normalizeAssignedCreators(inv.assignedCreators).creatorIds : [],
      agencyAlreadyLocked: true,
    });
    await assertActorCanAssignRole({ agencyId, actorMember: commit.member, roleKey: inv.roleKey, db: tx });
    assertActorCanGrantCreatorScope({ actorMember: commit.member, assignedCreators: inv.assignedCreators });
    const changed = await tx.agencyInvitation.updateMany({
      where: { id: inv.id, agencyId, claimedAt: null },
      data: { tokenHash: sha256(rawToken), revokedAt: null, expiresAt },
    });
    if (Number(changed?.count || 0) !== 1) {
      const current = await tx.agencyInvitation.findFirst({ where: { id: inv.id, agencyId } });
      if (!current) { const error = new Error("Invitation not found"); error.code = "INVITE_NOT_FOUND"; error.status = 404; throw error; }
      if (current.claimedAt) { const error = new Error("Claimed invitations cannot be reissued"); error.code = "INVITE_CLAIMED"; error.status = 409; throw error; }
      const error = new Error("Invitation changed while this request was in flight");
      error.code = "STALE_COMMAND_TARGET";
      error.status = 409;
      throw error;
    }
    return tx.agencyInvitation.findUnique({
      where: { id: inv.id },
      include: { invitedBy: { select: { id: true, email: true, name: true } } },
    });
  };
  const updated = await serializableTeamTransaction(db, reissueWithRoleFence);
  await audit({
    agencyId,
    actorUserId: actorId,
    action: "team.invitation.reissued",
    targetType: "agency_invitation",
    targetId: inv.id,
    metadata: { actorMemberId: actorMember?.id || null, email: inv.email, roleKey: inv.roleKey, expiresAt },
    db,
  });
  return { invitation: invitationToClient(updated), url: invitationUrl(rawToken), token: rawToken };
}

async function revokeInvitation({ agencyId, invitationId, actorMember, actorUserId: actorId, db = prisma }) {
  const inv = await db.agencyInvitation.findFirst({ where: { id: invitationId, agencyId } });
  if (!inv) {
    const error = new Error("Invitation not found");
    error.code = "INVITE_NOT_FOUND";
    error.status = 404;
    throw error;
  }
  if (inv.claimedAt) {
    const error = new Error("Claimed invitations cannot be revoked");
    error.code = "INVITE_CLAIMED";
    error.status = 409;
    throw error;
  }
  assertActorCanGrantCreatorScope({ actorMember, assignedCreators: inv.assignedCreators });
  const revokedAt = new Date();
  await serializableTeamTransaction(db, async (tx) => {
    await lockTeamRoleLifecycle({ tx, agencyId, roleKey: inv.roleKey, mode: "share" });
    const scope = normalizeAssignedCreators(inv.assignedCreators);
    const commit = await assertManagementCommitAuthority({
      tx, agencyId, actorMember, permissionKey: "workspace.invite",
      creatorIds: scope.mode === "scoped" ? scope.creatorIds : [],
      agencyAlreadyLocked: true,
    });
    assertActorCanGrantCreatorScope({ actorMember: commit.member, assignedCreators: inv.assignedCreators });
    const changed = await tx.agencyInvitation.updateMany({
      where: { id: inv.id, agencyId, claimedAt: null },
      data: { revokedAt },
    });
    if (Number(changed?.count || 0) !== 1) {
      const current = await tx.agencyInvitation.findFirst({ where: { id: inv.id, agencyId } });
      if (!current) { const error = new Error("Invitation not found"); error.code = "INVITE_NOT_FOUND"; error.status = 404; throw error; }
      if (current.claimedAt) { const error = new Error("Claimed invitations cannot be revoked"); error.code = "INVITE_CLAIMED"; error.status = 409; throw error; }
      const error = new Error("Invitation changed while this request was in flight");
      error.code = "STALE_COMMAND_TARGET";
      error.status = 409;
      throw error;
    }
  });
  await audit({
    agencyId,
    actorUserId: actorId,
    action: "team.invitation.revoked",
    targetType: "agency_invitation",
    targetId: inv.id,
    metadata: { actorMemberId: actorMember?.id || null, email: inv.email, roleKey: inv.roleKey },
    db,
  });
  return { id: inv.id, revokedAt };
}

async function createCustomRole({ agencyId, input, actorMember, actorUserId: actorId, db = prisma }) {
  const sourceKey = await ensureRoleExists({ agencyId, roleKey: input.basedOn || "chatter", db });
  if (sourceKey === "owner") {
    const error = new Error("Owner cannot be duplicated");
    error.code = "OWNER_ROLE_LOCKED";
    error.status = 409;
    throw error;
  }
  const source = await resolveRoleDefinition({ agencyId, roleKey: sourceKey, db });
  const actorPermissions = await resolveEffectivePermissions({ member: actorMember, db });
  assertRoleConfigurationWithinActor({ actorMember, actorPermissions, role: source });
  const slug = String(input.label || "custom")
    .trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 36) || "custom";
  const key = `custom_${slug}_${crypto.randomBytes(3).toString("hex")}`;
  const created = await serializableTeamTransaction(db, async (tx) => {
    await lockTeamRoleLifecycle({ tx, agencyId, roleKey: sourceKey, mode: "share" });
    const commit = await assertManagementCommitAuthority({
      tx, agencyId, actorMember, permissionKey: "workspace.edit_roles", agencyAlreadyLocked: true,
    });
    const liveSource = await resolveRoleDefinition({ agencyId, roleKey: sourceKey, db: tx });
    const liveActorPermissions = await resolveEffectivePermissions({ member: commit.member, db: tx });
    assertRoleConfigurationWithinActor({ actorMember: commit.member, actorPermissions: liveActorPermissions, role: liveSource });
    const role = await tx.agencyCustomRole.create({
      data: {
        agencyId,
        key,
        label: String(input.label).trim(),
        tone: input.tone || liveSource.tone || "amber",
        description: input.description || `Based on ${liveSource.label}`,
        access: liveSource.access,
        basedOn: sourceKey,
        createdByUserId: actorId,
      },
    });
    const explicit = Object.entries(liveSource.permissionDetails || {})
      .filter(([permissionKey, detail]) => PUBLIC_PERMISSION_KEY_SET.has(permissionKey) && detail.source !== "zone")
      .map(([subPermKey, detail]) => ({ agencyId, roleKey: key, subPermKey, value: detail.value === true }));
    if (explicit.length) await tx.agencySubPermissionOverride.createMany({ data: explicit, skipDuplicates: true });
    return role;
  });
  await audit({
    agencyId,
    actorUserId: actorId,
    action: "team.role.created",
    targetType: "team_role",
    targetId: key,
    metadata: { actorMemberId: actorMember?.id || null, label: created.label, basedOn: sourceKey },
    db,
  });
  return resolveRoleDefinition({ agencyId, roleKey: key, db });
}

async function updateRoleMetadata({ agencyId, roleKey, input, actorMember, actorUserId: actorId, db = prisma }) {
  const key = String(roleKey || "").trim().toLowerCase();
  if (PRESET_ROLE_SET.has(key)) {
    const error = new Error("Preset role metadata is locked");
    error.code = "PRESET_ROLE_METADATA_LOCKED";
    error.status = 409;
    throw error;
  }
  const existing = await db.agencyCustomRole.findUnique({ where: { agencyId_key: { agencyId, key } } });
  if (!existing) {
    const error = new Error("Custom role not found");
    error.code = "ROLE_NOT_FOUND";
    error.status = 404;
    throw error;
  }
  await serializableTeamTransaction(db, async (tx) => {
    await lockTeamRoleLifecycle({ tx, agencyId, roleKey: key, mode: "update" });
    await assertManagementCommitAuthority({
      tx, agencyId, actorMember, permissionKey: "workspace.edit_roles", agencyAlreadyLocked: true,
    });
    await tx.agencyCustomRole.update({
      where: { id: existing.id },
      data: {
        ...(input.label !== undefined ? { label: input.label } : {}),
        ...(input.description !== undefined ? { description: input.description || null } : {}),
        ...(input.tone !== undefined ? { tone: input.tone || null } : {}),
      },
    });
  });
  await audit({ agencyId, actorUserId: actorId, action: "team.role.updated", targetType: "team_role", targetId: key, metadata: { actorMemberId: actorMember?.id || null }, db });
  return resolveRoleDefinition({ agencyId, roleKey: key, db });
}

async function setRoleAccess({ agencyId, roleKey, zoneKey, levelKey, actorMember, actorUserId: actorId, actorDeviceId = null, db = prisma }) {
  const key = await ensureRoleExists({ agencyId, roleKey, db });
  if (key === "owner") {
    const error = new Error("Owner role is locked");
    error.code = "ROLE_LOCKED";
    error.status = 409;
    throw error;
  }
  const zones = new Map(publicPermissionZones().map((zone) => [zone.key, zone]));
  const zone = zones.get(String(zoneKey || ""));
  if (!zone || !zone.levels.includes(String(levelKey || "").toLowerCase())) {
    const error = new Error("Unknown role zone or access level");
    error.code = "INVALID_ROLE_ACCESS";
    error.status = 400;
    throw error;
  }
  const level = String(levelKey).toLowerCase();
  const roleMutation = await serializableTeamTransaction(db, async (tx) => {
    await lockTeamControlPlaneTopology({ tx, agencyId });
    await lockTeamRoleLifecycle({ tx, agencyId, roleKey: key, mode: "update", agencyAlreadyLocked: true });
    const commit = await assertManagementCommitAuthority({
      tx, agencyId, actorMember, permissionKey: "workspace.edit_roles", agencyAlreadyLocked: true,
    });
    const actorPermissions = await resolveEffectivePermissions({ member: commit.member, db: tx });
    const custom = await tx.agencyCustomRole.findUnique({ where: { agencyId_key: { agencyId, key } } });
    if (custom) {
      await tx.agencyCustomRole.update({ where: { id: custom.id }, data: { access: { ...custom.access, [zone.key]: level } } });
    } else {
      const existing = await tx.agencyRoleOverride.findUnique({ where: { agencyId_roleKey: { agencyId, roleKey: key } } });
      await tx.agencyRoleOverride.upsert({
        where: { agencyId_roleKey: { agencyId, roleKey: key } },
        update: { access: { ...(existing?.access || {}), [zone.key]: level } },
        create: { agencyId, roleKey: key, access: { [zone.key]: level } },
      });
    }
    const nextRole = await resolveRoleDefinition({ agencyId, roleKey: key, db: tx });
    assertRoleConfigurationWithinActor({ actorMember: commit.member, actorPermissions, role: nextRole });
    const affectedMembers = await bumpLiveRoleMemberAccessEpochs({ tx, agencyId, roleKey: key });
    return { role: nextRole, affectedMembers };
  });
  publishRoleMemberAccessEpochs({ agencyId, roleKey: key, members: roleMutation.affectedMembers, sourceDeviceId: actorDeviceId });
  await audit({ agencyId, actorUserId: actorId, action: "team.role.access_changed", targetType: "team_role", targetId: key, metadata: { actorMemberId: actorMember?.id || null, zoneKey: zone.key, level }, db });
  return roleMutation.role;
}

async function setRolePermission({ agencyId, roleKey, permissionKey, value, actorMember, actorUserId: actorId, actorDeviceId = null, db = prisma }) {
  const key = await ensureRoleExists({ agencyId, roleKey, db });
  if (key === "owner") {
    const error = new Error("Owner role is locked");
    error.code = "ROLE_LOCKED";
    error.status = 409;
    throw error;
  }
  if (!PERMISSION_BY_KEY.has(permissionKey) || !PUBLIC_PERMISSION_KEY_SET.has(permissionKey)) {
    const error = new Error(`Permission is not editable in Team Administration: ${permissionKey}`);
    error.code = "PERMISSION_NOT_EDITABLE";
    error.status = 400;
    throw error;
  }
  const roleMutation = await serializableTeamTransaction(db, async (tx) => {
    await lockTeamControlPlaneTopology({ tx, agencyId });
    await lockTeamRoleLifecycle({ tx, agencyId, roleKey: key, mode: "update", agencyAlreadyLocked: true });
    const commit = await assertManagementCommitAuthority({
      tx, agencyId, actorMember, permissionKey: "workspace.edit_roles", agencyAlreadyLocked: true,
    });
    const actorPermissions = await resolveEffectivePermissions({ member: commit.member, db: tx });
    if (value === null) {
      await tx.agencySubPermissionOverride.deleteMany({ where: { agencyId, roleKey: key, subPermKey: permissionKey } });
    } else {
      await tx.agencySubPermissionOverride.upsert({
        where: { agencyId_roleKey_subPermKey: { agencyId, roleKey: key, subPermKey: permissionKey } },
        update: { value: Boolean(value) },
        create: { agencyId, roleKey: key, subPermKey: permissionKey, value: Boolean(value) },
      });
    }
    const nextRole = await resolveRoleDefinition({ agencyId, roleKey: key, db: tx });
    assertRoleConfigurationWithinActor({ actorMember: commit.member, actorPermissions, role: nextRole });
    const affectedMembers = await bumpLiveRoleMemberAccessEpochs({ tx, agencyId, roleKey: key });
    return { role: nextRole, affectedMembers };
  });
  publishRoleMemberAccessEpochs({ agencyId, roleKey: key, members: roleMutation.affectedMembers, sourceDeviceId: actorDeviceId });
  await audit({ agencyId, actorUserId: actorId, action: "team.role.permission_changed", targetType: "team_role", targetId: key, metadata: { actorMemberId: actorMember?.id || null, permissionKey, value }, db });
  return roleMutation.role;
}

async function resetRole({ agencyId, roleKey, actorMember, actorUserId: actorId, actorDeviceId = null, db = prisma }) {
  const key = await ensureRoleExists({ agencyId, roleKey, db });
  if (key === "owner") {
    const error = new Error("Owner role is locked");
    error.code = "ROLE_LOCKED";
    error.status = 409;
    throw error;
  }
  if (!PRESET_ROLE_SET.has(key)) {
    const error = new Error("Only preset roles can be reset; edit or delete custom roles instead");
    error.code = "CUSTOM_ROLE_RESET_UNSUPPORTED";
    error.status = 409;
    throw error;
  }
  const roleMutation = await serializableTeamTransaction(db, async (tx) => {
    await lockTeamControlPlaneTopology({ tx, agencyId });
    await lockTeamRoleLifecycle({ tx, agencyId, roleKey: key, mode: "update", agencyAlreadyLocked: true });
    const commit = await assertManagementCommitAuthority({
      tx, agencyId, actorMember, permissionKey: "workspace.edit_roles", agencyAlreadyLocked: true,
    });
    const actorPermissions = await resolveEffectivePermissions({ member: commit.member, db: tx });
    const publicAccessZones = publicPermissionZones().filter((zone) => zone.levels.length > 0).map((zone) => zone.key);
    const existingAccessOverride = await tx.agencyRoleOverride.findUnique({
      where: { agencyId_roleKey: { agencyId, roleKey: key } },
    });
    if (existingAccessOverride) {
      const preservedAccess = { ...(existingAccessOverride.access || {}) };
      for (const zoneKey of publicAccessZones) delete preservedAccess[zoneKey];
      if (Object.keys(preservedAccess).length) {
        await tx.agencyRoleOverride.update({ where: { id: existingAccessOverride.id }, data: { access: preservedAccess } });
      } else {
        await tx.agencyRoleOverride.delete({ where: { id: existingAccessOverride.id } });
      }
    }
    await tx.agencySubPermissionOverride.deleteMany({
      where: { agencyId, roleKey: key, subPermKey: { in: [...PUBLIC_PERMISSION_KEYS] } },
    });
    const nextRole = await resolveRoleDefinition({ agencyId, roleKey: key, db: tx });
    assertRoleConfigurationWithinActor({ actorMember: commit.member, actorPermissions, role: nextRole });
    const affectedMembers = await bumpLiveRoleMemberAccessEpochs({ tx, agencyId, roleKey: key });
    return { role: nextRole, affectedMembers };
  });
  publishRoleMemberAccessEpochs({ agencyId, roleKey: key, members: roleMutation.affectedMembers, sourceDeviceId: actorDeviceId });
  await audit({ agencyId, actorUserId: actorId, action: "team.role.reset", targetType: "team_role", targetId: key, metadata: { actorMemberId: actorMember?.id || null }, db });
  return roleMutation.role;
}

async function deleteCustomRole({ agencyId, roleKey, actorMember, actorUserId: actorId, db = prisma }) {
  const key = String(roleKey || "").trim().toLowerCase();
  if (PRESET_ROLE_SET.has(key)) {
    const error = new Error("Preset roles cannot be deleted");
    error.code = "NOT_A_CUSTOM_ROLE";
    error.status = 409;
    throw error;
  }
  const deletion = await serializableTeamTransaction(db, async (tx) => {
    const locked = await lockTeamRoleLifecycle({ tx, agencyId, roleKey: key, mode: "update" });
    await assertManagementCommitAuthority({
      tx, agencyId, actorMember, permissionKey: "workspace.edit_roles", agencyAlreadyLocked: true,
    });
    const custom = await tx.agencyCustomRole.findUnique({ where: { agencyId_key: { agencyId, key } } });
    if (!custom || (locked?.id && String(locked.id) !== String(custom.id))) throw roleNotFoundError();
    const [memberCount, inviteCount] = await Promise.all([
      tx.agencyMember.count({ where: { agencyId, deletedAt: null, roleKey: key } }),
      tx.agencyInvitation.count({ where: { agencyId, roleKey: key, claimedAt: null, revokedAt: null, expiresAt: { gt: new Date() } } }),
    ]);
    if (memberCount || inviteCount) {
      const error = new Error("Reassign members and revoke pending invitations before deleting this role");
      error.code = "ROLE_IN_USE";
      error.status = 409;
      error.details = { memberCount, inviteCount };
      throw error;
    }
    await tx.agencySubPermissionOverride.deleteMany({ where: { agencyId, roleKey: key } });
    await tx.agencyCustomRole.delete({ where: { id: custom.id } });
    return { key, label: custom.label };
  });
  await audit({ agencyId, actorUserId: actorId, action: "team.role.deleted", targetType: "team_role", targetId: key, metadata: { actorMemberId: actorMember?.id || null, label: deletion.label }, db });
  return { key };
}

module.exports = {
  TEAM_FUNCTION_KEYS,
  PRESET_ROLE_KEYS,
  roleKeyToLegacy,
  actorUserId,
  actorMemberId,
  cleanFunctions,
  lockTeamRoleLifecycle,
  assertActorCanGrantCreatorScope,
  assertActorCanManageMember,
  assertActorCanAssignRole,
  assertRoleConfigurationWithinActor,
  memberToClient,
  invitationToClient,
  invitationUrl,
  roleExists,
  ensureRoleExists,
  getTeamAdministrationState,
  updateMemberSettings: teamMutation(updateMemberSettings),
  setMemberStatus: teamMutation(setMemberStatus),
  removeMember: teamMutation(removeMember),
  updateMemberAccessByPlatformAdmin: teamMutation(updateMemberAccessByPlatformAdmin, { adminOnly: true }),
  assertUserDisableOwnerSafety,
  materializeInvitationMemberWithinTransaction,
  createInvitation: teamMutation(createInvitation),
  reissueInvitation: teamMutation(reissueInvitation),
  revokeInvitation: teamMutation(revokeInvitation),
  createCustomRole: teamMutation(createCustomRole),
  updateRoleMetadata: teamMutation(updateRoleMetadata),
  setRoleAccess: teamMutation(setRoleAccess),
  setRolePermission: teamMutation(setRolePermission),
  resetRole: teamMutation(resetRole),
  deleteCustomRole: teamMutation(deleteCustomRole),
  resolveEffectivePermissions,
};
