"use strict";

const { runRootCommit, currentCommitContext, joinCommit } = require("./db-commit-kernel");

const { canAccessCreator } = require("../middleware/automation-permissions");
const { assertManagementCommitAuthority, lockAgencyLifecycle } = require("./management-commit-authority-service");
const { canUsePermission } = require("./team-access-control");
const { lockDbAdvisoryXact } = require("./db-transaction-service");
const {
  reinitializeCreatorSessionInTransaction,
  revokeCreatorSessionInTransaction,
} = require("./creator-session-broker-service");
const { CREATOR_CONNECTION_STATES, creatorConnectionLockKey } = require("./creator-connection-authority");
const { authorizeCreatorAccountWrite } = require("./database-write-contract-service");
const {
  lockHumanCreatorMutation,
  assertHumanCreatorMutationAuthorityAfterLocks,
} = require("./creator-human-management-authority-service");


function clean(value, max = 4096) {
  const text = String(value ?? "").trim();
  return text.length > max ? text.slice(0, max) : text;
}

function normalizeUsername(value) {
  const text = clean(value, 120).replace(/^@+/, "").toLowerCase();
  return text || null;
}

const CREATOR_PROFILE_CLOCK_SKEW_MS = 5 * 60 * 1000;

function parseObservedAt(value, now = new Date()) {
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(String(value || ""));
  if (Number.isNaN(date.getTime())) {
    throw codedError("CREATOR_PROFILE_OBSERVED_AT_INVALID", "A valid platform profile observation timestamp is required", 400);
  }
  if (date.getTime() > now.getTime() + CREATOR_PROFILE_CLOCK_SKEW_MS) {
    throw codedError("CREATOR_PROFILE_OBSERVED_AT_FUTURE", "Platform profile observation is too far in the future", 409);
  }
  return date;
}

function profileAuthorityOrder({ observedAt, sourceDeviceId }) {
  return { at: observedAt.getTime(), device: clean(sourceDeviceId, 180) };
}

function compareProfileAuthority(current, incoming) {
  const currentGeneration = Number(current.platformProfileConnectionGeneration || 0);
  const incomingGeneration = Number(incoming.connectionGeneration);
  if (currentGeneration !== incomingGeneration) return incomingGeneration > currentGeneration ? 1 : -1;
  const currentAt = current.platformProfileObservedAt ? new Date(current.platformProfileObservedAt) : null;
  if (!currentAt || Number.isNaN(currentAt.getTime())) return 1;
  const a = profileAuthorityOrder({ observedAt: currentAt, sourceDeviceId: current.platformProfileSourceDeviceId || "" });
  const b = profileAuthorityOrder({ observedAt: incoming.observedAt, sourceDeviceId: incoming.sourceDeviceId });
  if (b.at !== a.at) return b.at > a.at ? 1 : -1;
  if (b.device === a.device) return 0;
  return b.device > a.device ? 1 : -1;
}

function codedError(code, message, status = 409, extra = null) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  if (extra && typeof extra === "object") Object.assign(error, extra);
  return error;
}

function creatorUniqueViolation(error) {
  return String(error?.code || "") === "P2002";
}

async function runSerializable(db, work) {
  const active = currentCommitContext();
  if (active && active.tx === db) return joinCommit(active, { isolationLevel: "Serializable" }, ({ tx }) => work(tx));
  return runRootCommit(db, (context) => work(context.tx), {
    profile: "SECRET_WRITE", authority: { kind: "CREATOR_ENROLLMENT" },
    conflictCode: "CREATOR_CONNECTION_CONCURRENT_CHANGE",
    conflictMessage: "Creator connection authority changed concurrently; refresh and retry",
  });
}

async function runProfileObservation(db, work) {
  // A profile observation changes non-key metadata, not session authority. Its
  // creator row and live actor/billing rows are locked explicitly; the database
  // unique index arbitrates concurrent username claims. ReadCommitted reads the
  // current observation after a lock wait instead of retaining an earlier SSI
  // snapshot shared with unrelated creator/session work.
  const active = currentCommitContext();
  if (active && active.tx === db) return joinCommit(active, { isolationLevel: "ReadCommitted" }, ({ tx }) => work(tx));
  return runRootCommit(db, ({ tx }) => work(tx), {
    profile: "COMMAND", authority: { kind: "CREATOR_PROFILE_OBSERVATION" },
    conflictCode: "CREATOR_CONNECTION_CONCURRENT_CHANGE",
    conflictMessage: "Creator profile authority changed concurrently; refresh and retry",
  });
}

function translateConnectionManagementError(error) {
  const code = String(error?.code || "");
  if (code === "MANAGEMENT_PERMISSION_REVOKED") return codedError("CREATOR_MANAGEMENT_FORBIDDEN", "Creator management permission is required", 403, { cause: error });
  if (code === "MANAGEMENT_ACCESS_REVOKED" || code === "MANAGEMENT_USER_DISABLED") return codedError("CREATOR_CONNECTION_MEMBER_INACTIVE", "Agency membership is no longer active", 403, { cause: error });
  if (code === "MANAGEMENT_CREATOR_SCOPE_REVOKED") return codedError("CREATOR_ACCESS_FORBIDDEN", "Creator access was revoked before connection commit", 403, { cause: error });
  if (code === "MANAGEMENT_CREATOR_RETIRED") return codedError("CREATOR_NOT_FOUND", "Creator not found", 404, { cause: error });
  return error;
}

async function lockHumanConnectionMutation(input) {
  try {
    return await lockHumanCreatorMutation(input);
  } catch (error) {
    throw translateConnectionManagementError(error);
  }
}

async function reassertHumanConnectionMutation(input) {
  try {
    return await assertHumanCreatorMutationAuthorityAfterLocks(input);
  } catch (error) {
    throw translateConnectionManagementError(error);
  }
}

async function requireLiveCreatorAccess({ tx, agencyId, creatorId, userId, actorMember }) {
  await lockAgencyLifecycle({ tx, agencyId });
  // Serialize observations and block lifecycle/identity changes, while allowing
  // FK checks and the KEY SHARE lifecycle fences used by scans, domain work and
  // provider waiters. FOR UPDATE here unnecessarily rejected those writers.
  await tx.$queryRawUnsafe('SELECT "id" FROM "CreatorAccount" WHERE "id"=$1 AND "agencyId"=$2 AND "deletedAt" IS NULL FOR NO KEY UPDATE', creatorId, agencyId);
  const member = await tx.agencyMember.findUnique({
    where: { agencyId_userId: { agencyId, userId } },
  });
  if (!member || member.deletedAt || member.deactivatedAt) {
    throw codedError("CREATOR_CONNECTION_MEMBER_INACTIVE", "Agency membership is no longer active", 403);
  }
  const creator = await tx.creatorAccount.findFirst({
    where: { id: creatorId, agencyId, deletedAt: null },
  });
  if (!creator) throw codedError("CREATOR_NOT_FOUND", "Creator not found", 404);
  try {
    await assertManagementCommitAuthority({ tx, agencyId, actorMember: actorMember || member,
      creatorIds: [creatorId], agencyAlreadyLocked: true, creatorRowsAlreadyLocked: true });
  } catch (error) { throw translateConnectionManagementError(error); }
  if (!canAccessCreator(member, creator.id)) {
    throw codedError("CREATOR_ACCESS_FORBIDDEN", "Creator access was revoked", 403);
  }
  return { member, creator };
}

async function createCreatorDraft({ db, agencyId, displayName, username, notes = null, beforeCreate = null, beforeCommit = null }) {
  const expectedUsername = normalizeUsername(username);
  const internalName = clean(displayName, 120);
  if (!expectedUsername || !internalName) throw codedError("CREATOR_ENROLLMENT_INPUT_INVALID", "Display name and expected OnlyFans username are required", 400);
  try {
    return await runSerializable(db, async (tx) => {
      if (typeof beforeCreate === "function") await beforeCreate(tx);
      await authorizeCreatorAccountWrite(tx);
      const creator = await tx.creatorAccount.create({
        data: {
          agencyId,
          displayName: internalName,
          username: expectedUsername,
          enrollmentExpectedUsername: expectedUsername,
          platformUsername: null,
          platformDisplayName: null,
          platformAvatarUrl: null,
          remoteId: null,
          status: "DRAFT",
          connectionState: CREATOR_CONNECTION_STATES.ENROLLMENT_REQUIRED,
          connectionGeneration: 0,
          connectionStartedAt: null,
          connectedSessionRevision: null,
          notes: clean(notes, 2000) || null,
        },
      });
      if (typeof beforeCommit === "function") await beforeCommit(tx, creator);
      return creator;
    });
  } catch (error) {
    if (creatorUniqueViolation(error)) throw codedError("CREATOR_ALREADY_EXISTS", "This OnlyFans username is already active in the agency", 409, { cause: error });
    throw error;
  }
}

async function beginCreatorConnection({ db, agencyId, creatorId, userId, actorMember, deviceId = null, expectedGeneration = undefined, expectedState = undefined }) {
  return runSerializable(db, async (tx) => {
    const { creator } = await lockHumanConnectionMutation({ tx, agencyId, creatorId, actorMember });
    await lockDbAdvisoryXact({ db: tx, key: creatorConnectionLockKey(agencyId, creatorId) });
    const state = String(creator.connectionState || CREATOR_CONNECTION_STATES.ENROLLMENT_REQUIRED);
    if ((expectedGeneration !== undefined && expectedGeneration !== Number(creator.connectionGeneration || 0)) ||
        (expectedState !== undefined && expectedState !== state))
      throw codedError("CREATOR_CONNECTION_VERSION_CONFLICT", "Creator connection changed. Refresh before connecting.");
    const hasImmutableIdentity = Boolean(clean(creator.remoteId, 160));

    if (hasImmutableIdentity && state === CREATOR_CONNECTION_STATES.CONNECTED) {
      return { creator, mode: "CONNECTED", connectionGeneration: Number(creator.connectionGeneration || 0), unchanged: true };
    }
    if (!hasImmutableIdentity && state === CREATOR_CONNECTION_STATES.CONNECTING) {
      return { creator, mode: "ENROLLMENT", connectionGeneration: Number(creator.connectionGeneration || 0), unchanged: true };
    }
    if (hasImmutableIdentity && state === CREATOR_CONNECTION_STATES.RECONNECTING) {
      return { creator, mode: "RECONNECT", connectionGeneration: Number(creator.connectionGeneration || 0), unchanged: true };
    }

    const firstEnrollment = !hasImmutableIdentity;
    const requiredState = firstEnrollment
      ? CREATOR_CONNECTION_STATES.ENROLLMENT_REQUIRED
      : CREATOR_CONNECTION_STATES.RECONNECT_REQUIRED;
    if (state !== requiredState) {
      throw codedError(
        "CREATOR_CONNECTION_STATE_CONFLICT",
        `Creator connection cannot begin from ${state}`,
        409,
        { currentConnectionState: state, connectionGeneration: Number(creator.connectionGeneration || 0) },
      );
    }
    if (firstEnrollment && !normalizeUsername(creator.enrollmentExpectedUsername || creator.username)) {
      throw codedError("CREATOR_ENROLLMENT_USERNAME_REQUIRED", "Expected enrollment username is required", 409);
    }

    const now = new Date();
    const nextGeneration = Number(creator.connectionGeneration || 0) + 1;
    const nextState = firstEnrollment ? CREATOR_CONNECTION_STATES.CONNECTING : CREATOR_CONNECTION_STATES.RECONNECTING;
    const updated = await tx.creatorAccount.update({
      where: { id: creator.id },
      data: {
        connectionState: nextState,
        connectionGeneration: nextGeneration,
        connectionStartedAt: now,
        connectedSessionRevision: null,
      },
    });

    // Reconnect is an explicit anti-resurrection boundary. If a previous
    // canonical row exists, invalidate its credential payload before a new
    // verified generation is allowed to publish. This also handles a DRAFT
    // generation restarted after an interrupted/revoked attempt.
    await reinitializeCreatorSessionInTransaction({
      db: tx,
      agencyId,
      creatorId: creator.id,
      actorUserId: userId,
      deviceId,
      connectionGeneration: nextGeneration,
      connectionStartedAt: now,
    });

    return {
      creator: updated,
      mode: firstEnrollment ? "ENROLLMENT" : "RECONNECT",
      connectionGeneration: nextGeneration,
      unchanged: false,
    };
  });
}

function assertCanonicalForConnection({ creator, canonical, remoteId, connectionGeneration }) {
  const generation = Number(connectionGeneration);
  if (!Number.isInteger(generation) || generation <= 0 || Number(creator.connectionGeneration) !== generation) {
    throw codedError("CREATOR_CONNECTION_GENERATION_STALE", "Creator connection generation is no longer current", 409, {
      currentConnectionGeneration: Number(creator.connectionGeneration || 0),
    });
  }
  const state = String(creator.connectionState || "");
  if (state !== CREATOR_CONNECTION_STATES.CONNECTING && state !== CREATOR_CONNECTION_STATES.RECONNECTING) {
    throw codedError("CREATOR_CONNECTION_STATE_CONFLICT", `Creator is not awaiting connection completion (${state || "UNKNOWN"})`, 409, {
      currentConnectionState: state,
    });
  }
  if (!canonical
    || canonical.status !== "ACTIVE"
    || Number(canonical.connectionGeneration || 0) !== generation
    || Number(canonical.revision) <= 0
    || Number(canonical.payloadVersion) !== 1
    || canonical.portableReady !== true
    || String(canonical.platformUserId || "") !== String(remoteId)
    || !clean(canonical.credentialHash, 128)
    || !clean(canonical.coherenceHash, 128)) {
    throw codedError("CREATOR_CANONICAL_SESSION_REQUIRED", "A verified canonical creator session from the current connection generation is required", 409);
  }
  const startedAt = creator.connectionStartedAt ? new Date(creator.connectionStartedAt) : null;
  const capturedAt = canonical.capturedAt ? new Date(canonical.capturedAt) : null;
  // Device capture clocks do not order connection generations. The explicit
  // generation and positive canonical revision above establish that boundary;
  // retain timestamp shape checks without comparing client and server clocks.
  if (!startedAt || Number.isNaN(startedAt.getTime()) || !capturedAt || Number.isNaN(capturedAt.getTime())) {
    throw codedError("CREATOR_CANONICAL_SESSION_STALE_GENERATION", "Canonical creator session or connection start timestamp is invalid", 409);
  }
}

async function completeCreatorConnection({
  db, agencyId, creatorId, userId, actorMember, connectionGeneration, remoteId, username, platformDisplayName = null, avatarUrl = null,
}) {
  const identity = clean(remoteId, 160);
  const observedUsername = normalizeUsername(username);
  if (!identity || !observedUsername) throw codedError("CREATOR_CONNECTION_IDENTITY_REQUIRED", "Verified OnlyFans id and username are required", 400);

  try {
    return await runSerializable(db, async (tx) => {
      const { creator } = await lockHumanConnectionMutation({ tx, agencyId, creatorId, actorMember });
      await lockDbAdvisoryXact({ db: tx, key: creatorConnectionLockKey(agencyId, creatorId) });
      const generation = Number(connectionGeneration);

      // Lost HTTP acknowledgement after a successful commit is idempotent.
      if (String(creator.connectionState || "") === CREATOR_CONNECTION_STATES.CONNECTED
        && Number(creator.connectionGeneration) === generation
        && String(creator.remoteId || "") === identity) {
        return { creator, unchanged: true, connectedNow: false };
      }

      const firstEnrollment = !clean(creator.remoteId, 160);
      if (firstEnrollment) {
        const expectedUsername = normalizeUsername(creator.enrollmentExpectedUsername || creator.username);
        if (!expectedUsername || expectedUsername !== observedUsername) {
          throw codedError("CREATOR_IDENTITY_MISMATCH", "The signed-in OnlyFans account does not match the enrollment username", 409, {
            expectedUsername,
            observedUsername,
          });
        }
      } else if (String(creator.remoteId) !== identity) {
        throw codedError("CREATOR_IDENTITY_MISMATCH", "Reconnect must prove the creator's immutable OnlyFans user id", 409);
      }

      const canonical = await tx.creatorSessionState.findUnique({ where: { creatorId: creator.id } });
      assertCanonicalForConnection({ creator, canonical, remoteId: identity, connectionGeneration: generation });

      const conflict = await tx.creatorAccount.findFirst({
        where: {
          agencyId,
          deletedAt: null,
          id: { not: creator.id },
          OR: [
            { remoteId: identity },
            { platformUsername: { equals: observedUsername, mode: "insensitive" } },
            { enrollmentExpectedUsername: { equals: observedUsername, mode: "insensitive" } },
            { username: { equals: observedUsername, mode: "insensitive" } },
          ],
        },
        select: { id: true },
      });
      if (conflict) {
        throw codedError("CREATOR_ALREADY_EXISTS", "This OnlyFans creator is already connected", 409, { creatorId: conflict.id });
      }

      const updated = await tx.creatorAccount.update({
        where: { id: creator.id },
        data: {
          remoteId: identity,
          username: observedUsername,
          enrollmentExpectedUsername: null,
          platformUsername: observedUsername,
          platformDisplayName: clean(platformDisplayName, 120) || null,
          platformAvatarUrl: clean(avatarUrl, 2000) || null,
          platformProfileObservedAt: canonical.capturedAt || null,
          platformProfileSourceDeviceId: clean(canonical.capturedByDeviceId, 180) || null,
          platformProfileConnectionGeneration: generation,
          avatarUrl: clean(avatarUrl, 2000) || creator.avatarUrl,
          ...(clean(avatarUrl, 2000) && clean(avatarUrl, 2000) !== creator.avatarUrl ? {avatarRevision:{increment:1}} : {}),
          status: "READY",
          connectionState: CREATOR_CONNECTION_STATES.CONNECTED,
          connectionStartedAt: null,
          connectedSessionRevision: Number(canonical.revision),
        },
      });
      await require("./audit-service").audit({ required: true, db: tx, agencyId, actorUserId: userId,
        action: "creator.connected", targetType: "creator", targetId: updated.id,
        metadata: { remoteId: updated.remoteId, connectionGeneration: generation,
          canonicalRevision: updated.connectedSessionRevision, source: "desktop_runtime" } });
      return { creator: updated, unchanged: false, connectedNow: true };
    });
  } catch (error) {
    if (creatorUniqueViolation(error)) {
      throw codedError("CREATOR_ALREADY_EXISTS", "This OnlyFans creator identity or username is already active in the agency", 409, { cause: error });
    }
    throw error;
  }
}

async function observeCreatorPlatformProfile({
  db, agencyId, creatorId, userId, actorMember = null, sourceDeviceId, connectionGeneration, observedAt,
  remoteId, username, platformDisplayName = null, avatarUrl = null, beforeCommit = null,
}) {
  const identity = clean(remoteId, 160);
  const observedUsername = normalizeUsername(username);
  const deviceId = clean(sourceDeviceId, 180);
  const generation = Number(connectionGeneration);
  const observationTime = parseObservedAt(observedAt);
  if (!identity || !observedUsername) throw codedError("CREATOR_PROFILE_IDENTITY_REQUIRED", "Verified OnlyFans id and username are required", 400);
  if (!deviceId) throw codedError("CREATOR_PROFILE_DEVICE_REQUIRED", "A device-bound platform profile observation is required", 400);
  if (!Number.isInteger(generation) || generation <= 0) throw codedError("CREATOR_PROFILE_GENERATION_INVALID", "A valid creator connection generation is required", 400);
  try {
    return await runProfileObservation(db, async (tx) => {
      const { creator } = await requireLiveCreatorAccess({ tx, agencyId, creatorId, userId, actorMember });
      // No session payload is read or written here. The creator row already
      // orders this observation with reconnect/revoke; acquiring the session
      // advisory lock would couple it to unrelated canonical-session saves.
      if (String(creator.remoteId || "") !== identity) {
        throw codedError("CREATOR_PROFILE_IDENTITY_MISMATCH", "Platform profile observation does not match the connected creator identity", 409);
      }
      const currentGeneration = Number(creator.connectionGeneration || 0);
      if (generation < currentGeneration) {
        return { creator, unchanged: true, staleNoop: true, reason: "STALE_CONNECTION_GENERATION" };
      }
      if (generation > currentGeneration) {
        throw codedError("CREATOR_PROFILE_GENERATION_MISMATCH", "Platform profile observation belongs to an unknown future connection generation", 409, {
          currentConnectionGeneration: currentGeneration,
          observedConnectionGeneration: generation,
        });
      }
      if (String(creator.connectionState || "") !== CREATOR_CONNECTION_STATES.CONNECTED) {
        throw codedError("CREATOR_PROFILE_CONNECTION_NOT_CURRENT", "Platform profile observations require the current connected generation", 409);
      }

      const authority = compareProfileAuthority(creator, {
        connectionGeneration: generation,
        observedAt: observationTime,
        sourceDeviceId: deviceId,
      });
      if (authority < 0) {
        return { creator, unchanged: true, staleNoop: true, reason: "STALE_PROFILE_OBSERVATION" };
      }
      if (authority === 0) {
        if (creator.platformUsername !== observedUsername ||
            (creator.platformDisplayName || null) !== (clean(platformDisplayName, 120) || null) ||
            (creator.platformAvatarUrl || null) !== (clean(avatarUrl, 2000) || null))
          throw codedError("CREATOR_PROFILE_OBSERVATION_CONFLICT", "Observation identity was reused with different profile data");
        return { creator, unchanged: true, staleNoop: false, reason: "DUPLICATE_PROFILE_OBSERVATION" };
      }

      const conflict = await tx.creatorAccount.findFirst({
        where: {
          agencyId,
          deletedAt: null,
          id: { not: creator.id },
          OR: [
            { platformUsername: { equals: observedUsername, mode: "insensitive" } },
            { enrollmentExpectedUsername: { equals: observedUsername, mode: "insensitive" } },
            { username: { equals: observedUsername, mode: "insensitive" } },
          ],
        },
        select: { id: true },
      });
      if (conflict) throw codedError("CREATOR_ALREADY_EXISTS", "This OnlyFans username is already active in the agency", 409, { creatorId: conflict.id });
      if (typeof beforeCommit === "function") await beforeCommit(tx, creator);
      // The access/member state may have changed while an external test hook or
      // future pre-commit work ran. Re-read inside the same transaction before
      // mutating the current projection.
      const { creator: liveCreator } = await requireLiveCreatorAccess({ tx, agencyId, creatorId, userId, actorMember });
      if (String(liveCreator.remoteId || "") !== identity || Number(liveCreator.connectionGeneration || 0) !== generation) {
        throw codedError("CREATOR_PROFILE_AUTHORITY_CHANGED", "Creator profile authority changed before commit", 409);
      }
      const nextAvatar = clean(avatarUrl, 2000) || null;
      await authorizeCreatorAccountWrite(tx);
      const updated = await tx.creatorAccount.update({
        where: { id: liveCreator.id },
        data: {
          username: observedUsername,
          platformUsername: observedUsername,
          platformDisplayName: clean(platformDisplayName, 120) || null,
          platformAvatarUrl: nextAvatar,
          platformProfileObservedAt: observationTime,
          platformProfileSourceDeviceId: deviceId,
          platformProfileConnectionGeneration: generation,
          ...(nextAvatar ? { avatarUrl: nextAvatar, ...(nextAvatar !== creator.avatarUrl ? {avatarRevision:{increment:1}} : {}) } : {}),
        },
      });
      return { creator: updated, unchanged: false, staleNoop: false, reason: null };
    });
  } catch (error) {
    if (creatorUniqueViolation(error)) throw codedError("CREATOR_ALREADY_EXISTS", "This OnlyFans username is already active in the agency", 409, { cause: error });
    const sqlState = error?.code === "P2010" ? error.meta?.code : error?.code;
    if (sqlState === "55P03") throw codedError("CREATOR_PROFILE_BUSY", "Creator profile is busy; retry the observation", 503,
      { cause: error, retryable: true, retryAfterMs: 1000 });
    throw error;
  }
}

async function revokeCreatorConnection({
  db, agencyId, creatorId, userId, actorMember, deviceId, baseRevision, requestId, reason, beforeRevoke = null,
}) {
  return runSerializable(db, async (tx) => {
    await lockHumanConnectionMutation({ tx, agencyId, creatorId, actorMember });
    await lockDbAdvisoryXact({ db: tx, key: creatorConnectionLockKey(agencyId, creatorId) });
    if (typeof beforeRevoke === "function") await beforeRevoke(tx);
    // Re-check actor authority immediately before the destructive broker mutation.
    await reassertHumanConnectionMutation({ tx, agencyId, creatorId, actorMember });
    return revokeCreatorSessionInTransaction({
      tx, agencyId, creatorId, actorUserId: userId, deviceId, baseRevision, requestId, reason,
    });
  });
}

module.exports = {
  createCreatorDraft,
  beginCreatorConnection,
  completeCreatorConnection,
  observeCreatorPlatformProfile,
  revokeCreatorConnection,
  normalizeUsername,
  CREATOR_CONNECTION_STATES,
};
